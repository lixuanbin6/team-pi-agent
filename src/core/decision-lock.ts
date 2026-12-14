// decision-lock.ts — 工作区独占写入锁（统一决策阶段一·任务 3）
//
// 规格锚点："首版只支持同一台机器上每工作区一个决策写入服务……未取得锁、共享网络盘
// 或多机部署不启用"；"统一检查放在实际写入前"。
//
// 接口（不得改名）：
//   acquireDecisionLock(workspace): {ok:true;token:string}|{ok:false;reason:"held"|"multi-host";holder:string}
//   releaseDecisionLock(workspace, token): void   // token 不匹配不动
//   assertWriter(workspace, token): void          // 非当前持锁者 throw
//
// 判定顺序（宁拒勿放）：锁文件 host ≠ os.hostname() → "multi-host"（多机/共享盘保险丝，
// 先于一切判定）；host 一致而 pid 已死 → 视为遗留锁可领取（重启恢复）；否则 "held"。
// 进程存活检测 process.kill(pid, 0)：ESRCH=已死，EPERM=存活但无权（视为存活），成功=存活。
//
// 全局约束：本模块无任何模块级内存状态——锁的全部真相在 DECISION_DIR()/locks/ 落盘，
// 每次操作即读盘判定；测试经 beforeEach 重指临时目录即完全隔离。所有写入 tmp+rename
// 原子替换。现状陈述（终审修正，不虚构安全保证）：assertWriter 每次即读盘校验（锁存在、
// token 匹配、pid 存活、host 一致），但阶段一仅机制——本闸当前无任何生产调用方，
// decision-store/authz/resume 各写路径均直写落盘、尚未过闸，串行化目前仅由部署约束
// （单机每工作区一个决策写入服务）兜底。阶段二接线必带项：所有决策写路径落盘前必须过
// assertWriter——文件内容（而非进程内存里的自以为持锁）才是唯一真相。
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { DECISION_DIR } from "./paths";

// ---------- 类型（接口节已定，不得改名）----------
export type DecisionLockResult =
  | { ok: true; token: string }
  | { ok: false; reason: "held" | "multi-host"; holder: string };

interface LockContents {
  host: string;
  pid: number;
  token: string;
  holder: string;
  at: number;
}

// 控制者裁决：workspace 名经 encodeURIComponent 编码后再拼路径——含 / 或 .. 的名字被压成
// 单段安全文件名，不会经 mkdirSync/renameSync 逃出 DECISION_DIR（防路径穿越）；
// 读写共用本函数保证往返命中同一文件（参照 decision-accounts.ts 的 allowlistFile 先例）。
const lockFile = (workspace: string) => join(DECISION_DIR(), "locks", `${encodeURIComponent(workspace)}.lock`);

/** tmp+rename 原子替换：先写同目录临时文件，再 rename 覆盖（全局约束）。读方永不见半截文件 */
function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

/** 读锁文件原始 JSON：缺文件/半截 JSON/非对象 → null；字段结构不在这里校验（见 validLock） */
function readRawLock(workspace: string): Record<string, unknown> | null {
  if (!existsSync(lockFile(workspace))) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockFile(workspace), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** 结构完整合法的锁内容；残缺 → null（视为遗留锁，不可作拒他依据） */
function validLock(raw: Record<string, unknown> | null): LockContents | null {
  if (!raw) return null;
  const c = raw as Partial<LockContents>;
  const ok =
    typeof c.host === "string" && typeof c.pid === "number" &&
    typeof c.token === "string" && typeof c.holder === "string" && typeof c.at === "number";
  return ok ? (c as LockContents) : null;
}

/** 进程存活检测：signal 0 只探活不杀；ESRCH=已死；EPERM=存活但无权（视为存活） */
function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const selfHolder = () => `${hostname()}/${process.pid}`;

/** 取得工作区独占写入锁；未取得（含多机保险丝拒放）返回原因与持有者，绝不放行 */
export function acquireDecisionLock(workspace: string): DecisionLockResult {
  const raw = readRawLock(workspace);
  if (raw) {
    // 宁拒勿放：host 保险丝先于一切、先于结构校验——共享盘上字段残缺的锁文件，
    // 只要 host 可读且非本机，一律拒（不得因残缺而误判无锁放行领取）
    if (typeof raw.host === "string" && raw.host !== hostname()) {
      return { ok: false, reason: "multi-host", holder: typeof raw.holder === "string" ? raw.holder : "unknown" };
    }
    // host 一致（或不可读）：结构合法才看 pid 存活；残缺/已死 → 遗留锁可领取（重启恢复）
    const existing = validLock(raw);
    if (existing && pidAlive(existing.pid)) return { ok: false, reason: "held", holder: existing.holder };
  }
  const token = randomBytes(16).toString("hex");
  atomicWriteJson(lockFile(workspace), {
    host: hostname(),
    pid: process.pid,
    token,
    holder: selfHolder(),
    at: Date.now(),
  });
  // 落盘后回读校验：并发下最后写入者胜出，败者在此识破而非自以为持锁
  // （即便窗口内误判，assertWriter 以磁盘文件为准兜底：除 assertWriter 通过 → 决策文件落盘
  // 之间的毫秒级双启动竞态微窗（tmp+rename 约束排除 CAS，属计划强制残余风险）外必拦）
  const now = validLock(readRawLock(workspace));
  if (!now || now.token !== token) {
    return { ok: false, reason: "held", holder: now?.holder ?? "unknown" };
  }
  return { ok: true, token };
}

/** 释放锁：token 与锁文件不匹配 → 原样不动（不得踢掉他人的锁）；匹配 → 删除锁文件 */
export function releaseDecisionLock(workspace: string, token: string): void {
  const existing = validLock(readRawLock(workspace));
  if (!existing || existing.token !== token) return;
  try {
    unlinkSync(lockFile(workspace));
  } catch {
    // 锁文件已被并发移走（他人领取后重写）→ 目标已不存在，释放语义达成
  }
  // token 检查 → unlink 微窗自愈说明：极端双启动下 unlink 可能误删后到者的锁文件，
  // 但 assertWriter 每次即读盘——误认持锁者被拦在写入闸外、重新领取即可继续，系统自愈，
  // 与 acquire 微窗同属计划强制残余风险，不扩大。
}

/** 写入前统一检查：锁存在、token 匹配、pid 存活、host 一致，任一不满足即 throw；
 *  即读即判（不缓存任何状态）。现状陈述（终审修正）：阶段一仅机制，本闸当前无生产调用方，
 *  decision-store 各写路径尚未接线；阶段二接线必带项：所有决策写路径落盘前必须过 assertWriter。 */
export function assertWriter(workspace: string, token: string): void {
  const lock = validLock(readRawLock(workspace));
  if (!lock) throw new Error(`decision-lock: 工作区 ${workspace} 无有效写入锁，拒绝写入`);
  if (lock.host !== hostname()) throw new Error(`decision-lock: 锁属于其他主机 ${lock.host}，拒绝写入`);
  if (!pidAlive(lock.pid)) throw new Error(`decision-lock: 持锁进程 ${lock.pid} 已死，锁已失效，请重新取得锁`);
  if (lock.token !== token) throw new Error(`decision-lock: token 不匹配，当前持锁者是 ${lock.holder}，拒绝写入`);
}

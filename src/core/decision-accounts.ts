// decision-accounts.ts — 账号稳定编号与批准名单（统一决策阶段一·任务 1）
//
// 规格锚点：账号用稳定编号、不能用可变姓名；换名不换号；删除重建不得继承；
// 批准名单默认空，未配置即禁止批准。映射落 DECISION_DIR()/accounts.json，
// 名单落 DECISION_DIR()/allowlist/<workspace>.json（默认空文件视为空名单）。
//
// 全局约束：本模块无任何模块级内存状态——每次操作即读即写 DECISION_DIR()，
// 测试经 beforeEach 重指临时目录即可获得完全隔离；所有写入 tmp+rename 原子替换。
//
// 编号格式 "da-" + Date.now().toString(36) + "-" + 随机段：时间戳保趋势唯一，
// 随机段保证删除重建后绝不复用旧号（时钟回拨/同毫秒也不碰撞）。
// 注：简报写 serviceNow()，该函数属任务 2 的 decision-store（本任务尚不存在），
// 为不引入跨任务/反向依赖，此处直接用 Date.now()，语义等价（编号不可变性与
// 不复用由随机段保证，与时钟语义无关）。
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { DECISION_DIR } from "./paths";

interface AccountEntry {
  id: string;
  createdAt: number;
}

const accountsFile = () => join(DECISION_DIR(), "accounts.json");
// workspace 名经 encodeURIComponent 编码后再拼路径：含 / 或 .. 的名字被压成单段安全文件名，
// 不会经 mkdirSync/renameSync 逃出 DECISION_DIR（防路径穿越）；读写共用本函数保证往返命中同一文件。
const allowlistFile = (workspace: string) => join(DECISION_DIR(), "allowlist", `${encodeURIComponent(workspace)}.json`);

/** tmp+rename 原子替换：先写同目录临时文件，再 rename 覆盖（全局约束） */
function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

/** 读账号映射：文件缺失或半截 JSON → 按空映射处理（不抛错，宁空勿崩） */
function loadAccounts(): Record<string, AccountEntry> {
  try {
    const parsed = JSON.parse(readFileSync(accountsFile(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 读名单：缺文件/空文件/半截 JSON → 空名单（默认禁止批准） */
function loadAllowlist(workspace: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(allowlistFile(workspace), "utf8"));
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 为操作员分配不可变编号；已有映射则幂等返回原编号 */
export function assignAccountId(operator: string): string {
  const accounts = loadAccounts();
  const existing = accounts[operator];
  if (existing) return existing.id;
  const id = "da-" + Date.now().toString(36) + "-" + randomBytes(4).toString("hex");
  accounts[operator] = { id, createdAt: Date.now() };
  atomicWriteJson(accountsFile(), accounts);
  return id;
}

/** 换名不换号：oldName 不存在 → false；newName 已被占用 → false（防覆盖他人映射）；成功 → true */
export function rebindOperator(oldName: string, newName: string): boolean {
  const accounts = loadAccounts();
  const entry = accounts[oldName];
  if (!entry) return false;
  if (oldName === newName) return true;
  if (accounts[newName]) return false;
  delete accounts[oldName];
  accounts[newName] = entry;
  atomicWriteJson(accountsFile(), accounts);
  return true;
}

/** 删除账号映射；编号随映射一并失效，重建同名账号必得新号（不得继承）。
 * 阶段二任务 1（必带项⑤）联动清理：从所有工作区 allowlist 中移除该旧编号——
 * 残留旧编号虽过不了 approveItems 的存活核验（任务 4 裁决①兜底），但名单是
 * 批准语义的持久事实，必须一并清理；清理后 canApprove 对旧编号为 false。 */
export function removeAccount(operator: string): void {
  const accounts = loadAccounts();
  const entry = accounts[operator];
  if (!entry) return;
  delete accounts[operator];
  atomicWriteJson(accountsFile(), accounts);
  purgeAllowlistsOf(entry.id);
}

/** 遍历 allowlist/ 全部工作区名单滤除 accountId，其余编号原样保留（仅在有变化时写回）。
 * 文件名经 decodeURIComponent 还原 workspace 名，与 allowlistFile 的同一
 * encodeURIComponent 路径构造往返命中（阶段一已钉穿越防护）；解码失败的异名文件
 * 跳过不抛错（宁空勿崩）；目录缺失 → 无名单可清。 */
function purgeAllowlistsOf(accountId: string): void {
  let names: string[];
  try {
    names = readdirSync(join(DECISION_DIR(), "allowlist"));
  } catch {
    return; // allowlist/ 尚不存在 → 无名单可清
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue; // 跳过 tmp 中间文件
    let workspace: string;
    try {
      workspace = decodeURIComponent(name.replace(/\.json$/, ""));
    } catch {
      continue; // 非本模块写出的异名文件，跳过
    }
    const list = loadAllowlist(workspace);
    const rest = list.filter((x) => x !== accountId);
    if (rest.length !== list.length) setApproveAllowlist(workspace, rest);
  }
}

export function accountIdOf(operator: string): string | null {
  return loadAccounts()[operator]?.id ?? null;
}

/** 编号反查现存 operator：映射已删（账号被删）→ null。任务 4 裁决①签发核验的
 * 存活性反查用——approveItems 只持有编号 by，须先反查出现存 operator，再经
 * accountIdOf(operator) 复核映射值恰为 by，删除/换绑的旧编号即被拒之门外。 */
export function liveOperatorOfId(accountId: string): string | null {
  for (const [operator, entry] of Object.entries(loadAccounts())) {
    if (entry.id === accountId) return operator;
  }
  return null;
}

/** 名单默认空 → 任何编号都禁止批准；仅显式列入名单的编号放行 */
export function canApprove(workspace: string, accountId: string): boolean {
  return loadAllowlist(workspace).includes(accountId);
}

/** 读名单（阶段三·任务 2：GET /admin/decision-allowlist 透出）。缺文件/空文件/半截 JSON → 空名单
 * （宁空勿崩，与 canApprove 同一读取口径）；工作区名经同一 encodeURIComponent 路径构造往返命中。 */
export function getApproveAllowlist(workspace: string): string[] {
  return loadAllowlist(workspace);
}

export function setApproveAllowlist(workspace: string, accountIds: string[]): void {
  atomicWriteJson(allowlistFile(workspace), accountIds);
}

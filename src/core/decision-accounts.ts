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
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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

/** 删除账号映射；编号随映射一并失效，重建同名账号必得新号（不得继承） */
export function removeAccount(operator: string): void {
  const accounts = loadAccounts();
  if (!(operator in accounts)) return;
  delete accounts[operator];
  atomicWriteJson(accountsFile(), accounts);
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

export function setApproveAllowlist(workspace: string, accountIds: string[]): void {
  atomicWriteJson(allowlistFile(workspace), accountIds);
}

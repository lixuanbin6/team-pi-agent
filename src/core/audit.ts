// audit.ts — TEAM-DEPLOY A2：append-only 审计日志（WF_ROOT/audit.log，JSONL）。
// 记录 谁(operator)/动作/对象/时间，覆盖 advance（状态流转与人工闸确认）/prompt/渠道消息/providers 变更。
// 写失败不阻断主流程（审计是旁路），但错误必须可见（console.error）——不静默吞。
import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";
import { currentOperator } from "./auth";

export const AUDIT_FILE = join(WF_ROOT, "audit.log");

export interface AuditEntry { ts: string; operator: string; action: string; object: string; detail?: string }

/** 追加一条审计。operator 显式传入（频道消息等非请求上下文有自己的 actor 形态，如 channel:频道:userId） */
export function audit(operator: string, action: string, object: string, detail?: string): void {
  try {
    mkdirSync(WF_ROOT, { recursive: true });
    const e: AuditEntry = { ts: new Date().toISOString(), operator: String(operator).slice(0, 64), action: String(action).slice(0, 64), object: String(object).slice(0, 200) };
    if (detail !== undefined && detail !== "") e.detail = String(detail).slice(0, 500);
    appendFileSync(AUDIT_FILE, JSON.stringify(e) + "\n"); // JSON.stringify 转义换行，行完整性天然保证
  } catch (e) { console.error("[audit] 写入失败:", (e as Error).message); }
}

/** 请求上下文内审计：operator 取 currentOperator()（kernel 已注入） */
export function auditHere(action: string, object: string, detail?: string): void {
  audit(currentOperator(), action, object, detail);
}

/** 尾读（未来 UI/核验用；默认最近 200 条，新→旧） */
export function readAudit(tail = 200): AuditEntry[] {
  if (!existsSync(AUDIT_FILE)) return [];
  try {
    const lines = readFileSync(AUDIT_FILE, "utf8").split("\n").filter((x) => x.trim());
    const out: AuditEntry[] = [];
    for (const line of lines.slice(-tail).reverse()) {
      try { out.push(JSON.parse(line) as AuditEntry); } catch { /* 坏行跳过 */ }
    }
    return out;
  } catch { return []; }
}

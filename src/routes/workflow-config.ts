// workflow-config.ts — D-3 流程可配置路由：GET（读生效配置）/ PUT（写 workflow.json，结构校验）。
//   workflow.json 兼容两层：①每 stage 的 role/auto/gate/变体覆盖（既有能力）；②顶层 flows 流转图覆盖（D-3 新增）。
//   校验纪律：阶段键必须是内置 Stage；flows 键/目标同构；不合法整体 400 拒绝（坏配置不该炸断工单流水线）。
import { readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "../core/paths";
import { WORKFLOW, type Stage, type StageCfg } from "../core/workflow";
import { getUserByName } from "../core/user-store";
import { currentOperator } from "../core/auth";
import type { RouteTable } from "./types";

const WORKFLOW_FILE = () => join(WF_ROOT, "workflow.json");

const myRole = (): "admin" | "member" | "viewer" | null => {
  const op = currentOperator();
  return op && op !== "legacy" ? getUserByName(op)?.role ?? null : null;
};

const KNOWN_STAGES = Object.keys(WORKFLOW) as Stage[];

/** 结构校验：返回错误文案或 null（合法） */
function validate(cfg: unknown): string | null {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return "workflow 配置必须是对象";
  const obj = cfg as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "flows") {
      const f = v as Record<string, unknown>;
      if (!f || typeof f !== "object") return "flows 必须是对象";
      for (const [dir, table] of Object.entries(f)) {
        if (!["next", "prev"].includes(dir)) return `flows.${dir} 只允许 next|prev`;
        if (!table || typeof table !== "object") return `flows.${dir} 必须是 {阶段: [目标阶段]}`;
        for (const [from, targets] of Object.entries(table as Record<string, unknown>)) {
          if (!(KNOWN_STAGES as string[]).includes(from)) return `flows.${dir}.${from} 不是已知阶段（${KNOWN_STAGES.join("/")}）`;
          if (!Array.isArray(targets)) return `flows.${dir}.${from} 必须是数组`;
          for (const t of targets) {
            if (!(KNOWN_STAGES as string[]).includes(String(t))) return `flows.${dir}.${from} → ${String(t)} 目标不是已知阶段`;
          }
        }
      }
      continue;
    }
    if (!(KNOWN_STAGES as string[]).includes(k)) return `顶层键 ${k} 不是已知阶段（${KNOWN_STAGES.join("/")}）`;
    if (!v || typeof v !== "object" || Array.isArray(v)) return `阶段 ${k} 配置必须是对象`;
    const sc = v as Record<string, unknown>;
    if (sc.role !== undefined && typeof sc.role !== "string") return `阶段 ${k}.role 必须是字符串`;
    if (sc.auto !== undefined && typeof sc.auto !== "boolean") return `阶段 ${k}.auto 必须是布尔`;
    if (sc.gate !== undefined && sc.gate !== null && !["human", "review-pass", "test-pass"].includes(String(sc.gate))) {
      return `阶段 ${k}.gate 只允许 human|review-pass|test-pass（收到 ${String(sc.gate)}）`;
    }
  }
  return null;
}

export const workflowConfigRoutes = (): RouteTable => ({
  "GET /workflow": (): Response => {
    let cfg: unknown = WORKFLOW; // 内置缺省
    try { cfg = JSON.parse(readFileSync(WORKFLOW_FILE(), "utf8")); } catch { /* 无覆盖文件 = 内置 */ }
    return Response.json({ stages: KNOWN_STAGES, workflow: cfg, builtin: WORKFLOW });
  },
  "PUT /workflow": async (req: Request): Promise<Response> => {
    if (myRole() !== "admin") return Response.json({ error: "仅管理员可修改流程配置" }, { status: 403 });
    const body = await req.json().catch(() => null);
    const err = validate(body);
    if (err) return Response.json({ error: err }, { status: 400 });
    writeFileSync(WORKFLOW_FILE(), JSON.stringify(body, null, 2) + "\n");
    try { chmodSync(WORKFLOW_FILE(), 0o600); } catch { /* 不阻断 */ }
    return Response.json({ ok: true, note: "已生效（mtime 缓存自动失效）" });
  },
});

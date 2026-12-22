// yunxiao-exec.ts — 云效按清单执行器：payload 组装 + 逐项串行状态机（统一决策阶段三·任务 1）
//
// 接口节（已定签名，不得改名）：buildCreatePayload / buildUpdatePayload /
// executeApprovedBatch(recordId) → { done, failed, verify, skipped, remaining }。
//
// 执行四原则落点（全局约束钉死）：
//   先持久领取再发起——领取判定+落盘在一个 guardedWrite 临界区内原子完成，MCP 调用在锁外；
//   逐项串行——按 record.items 顺序、限 approval.itemIds，一次一项；
//   已成功跳过——终态 item 即使授权未 consumed 也跳过（阶段一裁决）；
//   失败停在该项——business 失败即 failed 停批；歧义（timeout/transport）→ verify 停批，
//   MVP 不查远端、绝不自动重发、绝不按同名猜测（审查重点③）。
// fn 幂等契约（阶段二终审）：guardedWrite 锁丢失会重跑 fn——fn 只做 setItemStatus（幂等
// 落盘），「是否发起」的判定以 item 领取状态为准（claimed 不再发起），MCP 调用不进重试。
// 并发单飞：第二个 run 遇首个未终态 claimed item 即停，该 item 及其后未处理项进 remaining
// （不二次发起）；路由层以 remaining 非空为 409 信号（任务 2）。
// 授权三闸并存：入口无 approval 即 throw；执行时逐项 checkActionAllowed（cancelled/过期/
// consumed 拒绝 → 停批进 remaining）；所有落盘经 guardedWrite。
// 进度暴露：每次状态变更 emit 既有 pi:decision 事件（routes/decisions.ts 同款帧形态）；
// 审计逐项写 kernel audit（action=yunxiao.batch.item，operator=批准账号编号，失败也记）。
import { emit } from "./bus";
import { spawnSync } from "node:child_process";
import { execGitlabMergeItem } from "./gitlab-exec";
import { gitlabCfgFromEnv } from "./gitlab";
import { audit } from "./audit";
import { deriveDecisionState } from "./decision-board";
import { loadDecisionRecord, serviceNow, setItemStatus, type DecisionItem, type DecisionItemStatus } from "./decision-store";
import { checkActionAllowed } from "./decision-authz";
import { guardedWrite } from "./decision-gate";
import { WF_ROOT } from "./paths";
import { resolveYunxiaoConfig, resolveYunxiaoStatusId } from "../yunxiao-team";
import { resolveYunxiaoTeamCfg } from "./secret-resolver";
import { YunxiaoMcpClient, } from "./yunxiao-mcp-client";

// ---------- SpaceConfig（执行器按记录工作区解析；测试直接构造传纯函数）----------
export interface SpaceConfig {
  orgId: string;
  spaceId: string;
  taskTypeId: string;
  defaultAssignee?: string;
  defaultCustomFields?: Record<string, string>;
}

/** env YUNXIAO_SPACE_CONFIG（钉死空间，扩展同源）> workspace.json yunxiao（resolveYunxiaoConfig）> 团队默认 */
function loadSpaceConfig(workspace: string): SpaceConfig {
  let env: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(process.env.YUNXIAO_SPACE_CONFIG ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) env = parsed as Record<string, unknown>;
  } catch { /* 坏配置按空处理，回落 workspace.json/团队默认 */ }
  const str = (v: unknown): string => (typeof v === "string" && v ? v : "");
  const resolved = resolveYunxiaoConfig(workspace, () => workspace, WF_ROOT);
  return {
    orgId: str(env.orgId) || resolved.orgId,
    spaceId: str(env.spaceId) || resolved.spaceId,
    taskTypeId: str(env.taskTypeId),
    defaultAssignee: str(env.defaultAssignee) || undefined,
    defaultCustomFields: env.defaultCustomFields && typeof env.defaultCustomFields === "object" && !Array.isArray(env.defaultCustomFields)
      ? (env.defaultCustomFields as Record<string, string>)
      : undefined,
  };
}

// ---------- payload 组装（纯函数，自扩展 yunxiao-write.ts:143-230 移植，兜底值锚定原实现）----------

/**
 * 创建工单 payload。兜底链与扩展逐字对齐：
 * - assignedTo：payload.assignedTo > cfg.defaultAssignee > env YUNXIAO_DEFAULT_ASSIGNEE > 空间管理员 shim
 *   （云效 create_work_item 必填 assignedTo；shim 值同扩展临时兜底，后续由配置正式化）
 * - customFieldValues：cfg.defaultCustomFields > shim（任务类型/优先级为该空间任务类型必填字段，
 *   键用字段 id、值用选项 identifier）
 * - 父子挂接键是 parentId（parentWorkItemId 会被 MCP schema zod 剥离导致挂接失败——扩展实测教训）
 */
export function buildCreatePayload(item: DecisionItem, cfg: SpaceConfig): Record<string, unknown> {
  const p = item.payload;
  const str = (v: unknown): string => (typeof v === "string" && v ? v : "");
  const subject = str(p.subject) || item.title;
  return {
    organizationId: cfg.orgId,
    spaceId: cfg.spaceId,
    subject,
    description: str(p.description),
    formatType: "MARKDOWN",
    workitemTypeId: cfg.taskTypeId,
    // D-2：默认经办人/任务类型字段团队设置化（resolveYunxiaoTeamCfg → DB team scope；FALLBACK 现值兜底）
    assignedTo: str(p.assignedTo) || str(cfg.defaultAssignee) || process.env.YUNXIAO_DEFAULT_ASSIGNEE || resolveYunxiaoTeamCfg().defaultAssignee,
    ...(str(p.parentWorkItemId) ? { parentId: str(p.parentWorkItemId) } : {}),
    customFieldValues: cfg.defaultCustomFields ?? (resolveYunxiaoTeamCfg().taskCustomFields as Record<string, string> | undefined) ?? { "e9fba0c0f74301ff43352b1ce5": "开发任务", "priority": "0153d2b926b781207ce1ffb0b8" },
  };
}

/**
 * 更新工单 payload：{ organizationId, workItemId, updateWorkItemFields }（扩展同形）。
 * - 计划开始/完成写自定义字段 79/80（格式 yyyy-MM-dd HH:mm:ss）
 * - 流转已完成（100014/"已完成"）自动补当日计划起止（字段 79/80 为该类型必填展示字段），显式传参优先
 */
export function buildUpdatePayload(item: DecisionItem, cfg: SpaceConfig): Record<string, unknown> {
  const p = item.payload;
  const str = (v: unknown): string => (typeof v === "string" && v ? v : "");
  const customFieldValues: Record<string, string> = {};
  if (str(p.plannedStartAt)) customFieldValues["79"] = str(p.plannedStartAt);
  if (str(p.plannedEndAt)) customFieldValues["80"] = str(p.plannedEndAt);
  // 状态名 → 云效状态 identifier（100010=处理中 / 100014=已完成 …）：云效 update_work_item
  // 要求 identifier，直接发中文名会 400 "status not existed"。未知名称由执行器先行 fail-closed。
  const rawStatus = str(p.status);
  const statusId = rawStatus ? (resolveYunxiaoStatusId(rawStatus) ?? rawStatus) : "";
  if (statusId === "100014") {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    customFieldValues["79"] ??= `${day} 00:00:00`;
    customFieldValues["80"] ??= `${day} 23:59:59`;
  }
  const fieldUpdates: Record<string, unknown> = {};
  if (statusId) fieldUpdates.status = statusId;
  if (str(p.assignedTo)) fieldUpdates.assignedTo = str(p.assignedTo);
  if (Object.keys(customFieldValues).length) fieldUpdates.customFieldValues = customFieldValues;
  return { organizationId: cfg.orgId, workItemId: str(p.workItemId), updateWorkItemFields: fieldUpdates };
}

/** 云效返回里提取任务标识：JSON 可解析且含 id/serialNumber 才返回，否则 ""（移植自扩展 extractWorkitemId）。
 *  修复循环#1 裁决：与扩展的差异——扩展的文本截断兜底只进审计（宁可有值不空）；kernel 侧
 *  externalRef 是重跑跳过的依据，必须是能唯一对应工单的编号，解析失败/无字段一律 "" →
 *  执行器转 verify 停批，截断原文只进 finishItem 的审计 note，绝不进 externalRef。 */
export function extractWorkitemId(text: string): string {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    return String(j?.id ?? (j?.workitem as Record<string, unknown> | undefined)?.id ?? j?.serialNumber ?? (j?.workitem as Record<string, unknown> | undefined)?.serialNumber ?? "");
  } catch {
    return ""; // 非 JSON 散文：解析不出唯一编号，不造垃圾编号
  }
}

// ---------- 逐项串行状态机 ----------

const TERMINAL: ReadonlySet<DecisionItemStatus> = new Set(["done", "failed", "verify", "skipped"]);
export interface BatchResult { done: string[]; failed: string[]; verify: string[]; skipped: string[]; remaining: string[] }

/** MCP 客户端按批次创建、finally close；测试经 __setBatchClientFactoryForTest 注入假客户端 */
type BatchMcpClient = Pick<YunxiaoMcpClient, "call" | "close">;
type ClientFactory = () => BatchMcpClient;
let makeClient: ClientFactory = () => new YunxiaoMcpClient();

/** 仅供测试注入假客户端（transport 注入；传 null 复位默认工厂）——生产禁止调用 */
export function __setBatchClientFactoryForTest(factory: ClientFactory | null): void {
  makeClient = factory ?? (() => new YunxiaoMcpClient());
}

/** 状态落盘（guardedWrite 包住）+ pi:decision 进度帧 + 逐项审计（失败也记，不把失败记成成功） */
function finishItem(recordId: string, item: DecisionItem, status: DecisionItemStatus, note: string, operator: string, externalRef?: string): void {
  guardedWrite(() => { setItemStatus(recordId, item.itemId, status, externalRef, note); });
  const fresh = loadDecisionStateOf(recordId);
  if (fresh) emit({ type: "pi:decision", id: recordId, state: deriveDecisionState(fresh, serviceNow()) });
  audit(operator, "yunxiao.batch.item", externalRef ?? item.itemId, `${item.title} → ${status}；${note}`);
}
// 注入句柄（gitlab-exec 同批次执行器复用逐项收尾：状态+note 持久化 + 决策帧 + 审计）
export const __finishItemForInject = finishItem;

function loadDecisionStateOf(recordId: string) {
  return loadDecisionRecord(recordId);
}

type ClaimOutcome =
  | { op: "skip" }
  | { op: "busy" }
  | { op: "halt"; reason: string }
  | { op: "claim"; kind: string };

function runGitLocal(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 120000 }); // 终审 I3：阻塞式 push 加超时兜底
  const out = (r.stdout ?? "") + (r.status === 0 ? "" : `\n${r.stderr ?? ""}`);
  return { ok: r.status === 0, stdout: out };
}

export async function executeApprovedBatch(recordId: string): Promise<BatchResult> {
  const record = loadDecisionRecord(recordId);
  if (!record) throw new Error(`executeApprovedBatch: 决策记录不存在：${recordId}`);
  if (!record.approval) throw new Error(`executeApprovedBatch: 记录 ${recordId} 无批准（approval），拒绝执行——授权仅来自 approveItems 显式动作，字句永不签发`);
  const order = record.items.filter((x) => record.approval!.itemIds.includes(x.itemId)).map((x) => x.itemId);
  const operator = record.approval.by;
  const cfg = loadSpaceConfig(record.workspace);
  const result: BatchResult = { done: [], failed: [], verify: [], skipped: [], remaining: [] };
  const client = makeClient();
  try {
    for (let i = 0; i < order.length; i++) {
      const itemId = order[i];
      // ① 观察+领取（原子）：claimed 不再发起（防双发起）；终态跳过；授权逐项核验
      const claim = guardedWrite<ClaimOutcome>(() => {
        const fresh = loadDecisionRecord(recordId);
        const it = fresh?.items.find((x) => x.itemId === itemId);
        if (!fresh || !it) return { op: "halt", reason: "记录或 item 已消失" };
        if (TERMINAL.has(it.status)) return { op: "skip" };
        if (it.status === "claimed") return { op: "busy" }; // 并发在跑/崩溃遗留：绝不二次发起
        const allowed = checkActionAllowed(fresh, itemId, { kind: it.kind });
        if (!allowed.allowed) return { op: "halt", reason: `授权不可用（${allowed.reason}）` };
        // 先持久领取（写失败即停，不发起）；fn 只做幂等 setItemStatus，满足 guardedWrite 重跑契约
        return setItemStatus(recordId, itemId, "claimed") ? { op: "claim", kind: it.kind } : { op: "halt", reason: "领取写盘失败" };
      });
      if (claim.op === "skip") { result.skipped.push(itemId); continue; }
      if (claim.op === "busy" || claim.op === "halt") {
        // 单飞冲突/授权不可用：本项起所有未终态项进 remaining，不发起任何调用
        const fresh = loadDecisionRecord(recordId);
        for (let j = i; j < order.length; j++) {
          const later = fresh?.items.find((x) => x.itemId === order[j]);
          if (later && TERMINAL.has(later.status)) result.skipped.push(order[j]);
          else result.remaining.push(order[j]);
        }
        break;
      }
      if (claim.op === "claim") {
        const fresh = loadDecisionRecord(recordId);
        if (fresh) emit({ type: "pi:decision", id: recordId, state: deriveDecisionState(fresh, serviceNow()) });
      }
      // ② 发起（领取已持久——四原则第一条；MCP 调用在锁外，不进重试）
      const it = loadDecisionRecord(recordId)?.items.find((x) => x.itemId === itemId);
      if (!it) { result.remaining.push(itemId); break; }
      if (it.kind === "gitlab.merge_request") {
        // GitLab 合并收尾（规格 §5.2）：漂移复检 → push → 建 MR → 自动合并 → 回写
        const st = await execGitlabMergeItem({ recordId, it, operator, finish: __finishItemForInject, runGit: runGitLocal, gitlab: gitlabCfgFromEnv(), worktreeCwd: "" });
        if (st === "done") result.done.push(itemId);
        else if (st === "verify") result.verify.push(itemId);
        else result.failed.push(itemId);
        break;
      }
      if (it.kind !== "yunxiao.create" && it.kind !== "yunxiao.update") {
        // 冻结清单里出现无法映射 MCP 工具的 kind：确定性失败（非歧义），failed 停批
        finishItem(recordId, it, "failed", `未知 kind：${it.kind}，无法映射 MCP 工具`, operator);
        result.failed.push(itemId);
        break;
      }
      // 状态名必须先能解析为云效 identifier（fail-closed）：未知名称不发起外部调用，直接 failed 停批
      if (it.kind === "yunxiao.update") {
        const rawStatus = typeof it.payload?.status === "string" ? it.payload.status.trim() : "";
        if (rawStatus && !resolveYunxiaoStatusId(rawStatus)) {
          finishItem(recordId, it, "failed", `未知云效状态名：${rawStatus}（可用：未开始/处理中/已完成/已阻塞，或直接传状态 id）`, operator);
          result.failed.push(itemId);
          break;
        }
      }
      const tool = it.kind === "yunxiao.create" ? "create_work_item" : "update_work_item";
      const args = it.kind === "yunxiao.create" ? buildCreatePayload(it, cfg) : buildUpdatePayload(it, cfg);
      const r = await client.call(tool, args);
      if (r.ok) {
        // update_work_item 成功返回只有 {"success":true,"message":"Work item updated successfully"}（无 id）：
        // 更新目标由冻结清单 payload.workItemId 唯一确定，externalRef 直接取它；create 仍从返回文本解析。
        const ref = it.kind === "yunxiao.update"
          ? (typeof it.payload?.workItemId === "string" && it.payload.workItemId) || extractWorkitemId(r.text)
          : extractWorkitemId(r.text);
        if (!ref) {
          // 返回成功但解析不出工单编号：不能唯一对应 → verify 停批（绝不猜）
          finishItem(recordId, it, "verify", `返回文本解析不出工单编号：${r.text.slice(0, 120)}`, operator);
          result.verify.push(itemId);
          break;
        }
        finishItem(recordId, it, "done", `成功，外部编号 ${ref}`, operator, ref);
        result.done.push(itemId);
        continue;
      }
      if (r.kind === "business") {
        // isError 真返回/协议层明确拒绝 = 云效明确拒绝，确定失败 → failed 停批
        finishItem(recordId, it, "failed", r.text, operator);
        result.failed.push(itemId);
        break;
      }
      // timeout/transport = 结果未知 → verify 停批；MVP 不查远端、绝不自动重发
      finishItem(recordId, it, "verify", `${r.kind}：${r.text}`, operator);
      result.verify.push(itemId);
      break;
    }
  } finally {
    client.close(); // 客户端按批次创建、finally close（接口节）
  }
  return result;
}

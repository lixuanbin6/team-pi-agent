// decision-store.ts — 决策记录落盘、原子提交、编号序列、服务时钟（统一决策阶段一·任务 2）
//
// 规格锚点："先保存再展示……通过原子替换一并保存答案与恢复标记"；"首个合法提交胜出，
// 重复提交同一答案返回原结果，冲突显示已处理"；"编号在绑定身份下唯一且不复用"。
//
// 存储布局：记录 DECISION_DIR()/records/<id>.json；编号序列 DECISION_DIR()/id-seq.json。
// 全局约束：本模块除测试时钟注入（接口明确要求的 setClock）外无任何内存状态——
// 决策数据每次操作即读即写 DECISION_DIR()，测试经 beforeEach 重指临时目录即完全隔离；
// 所有写入 tmp+rename 原子替换（整记录读改写，answers 与 resumeFlag 同文件一并落盘）。
//
// 提交判定顺序（submitAnswers）：not-found → 已有 answers（同值返回原结果 ok / 异值
// answered）→ cancelled → expired → 写入。同值去重先于期限核对，"重复提交同一答案
// 返回原结果"才能无条件成立（消息重投去重语义；已答后取消的记录同值重投仍返回原
// 结果——已成功项不回退）；取消判定（阶段二任务 1）先于 expired：cancelled 记录返回
// cancelled 而非 expired，不被期限掩盖。期限逐次按 serviceNow() 核对，不缓存时钟。
// 编号不复用：seq 先持久再写记录（两步间崩溃只烧号、绝不重用）；id-seq.json 意外
// 损坏时按 records/ 现存最大号恢复起点，同样守住"唯一且不复用"。
//
// 部署约束与撞车兜底（终审修复，控制者裁决方案②）：单机每工作区一个决策写入服务；锁按
// 工作区分，而 id-seq.json 与 records/ 全局共享——规格允许同机多服务并存（每工作区一个），
// 两服务并发 nextRecordId() 可同产 dc-N.json，rename 后写覆盖前写，前一记录静默消失（规格
// 把记录丢失列为停写触发器）。故 createDecisionRecord 写入前预检（目标号已有任何记录即跳号，
// 绝不覆盖他人文件）、落盘后回读校验（id 存在且 workspace/origin 与本次一致），不一致即
// 重取下一号有界重试，超限抛错——宁失败不静默。
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { DECISION_DIR } from "./paths";

// ---------- 类型（接口节已定，不得改名）----------
export type DecisionItemStatus = "pending" | "claimed" | "done" | "failed" | "verify" | "skipped";
export interface DecisionItem {
  itemId: string;
  kind: string;
  title: string;
  payload: Record<string, unknown>;
  status: DecisionItemStatus;
  externalRef?: string;
  note?: string; // 失败/结果原因上卡通道（规格修订 1：冻结纪律扩展为 status/externalRef/note）
}
export interface DecisionRecord {
  id: string;
  planVersion: number;
  workspace: string;
  accountId: string;
  origin: { task: string; session: string; step: string };
  source: "web" | "desktop" | "wecom" | "scheduler";
  deadlineAt: number;
  answers: { by: string; at: number; values: Record<string, string> } | null;
  approval: { by: string; at: number; itemIds: string[]; expiresAt: number } | null;
  items: DecisionItem[]; // 创建后冻结，仅 status/externalRef 可经 setItemStatus 变更
  resumeFlag: "none" | "paused" | "claimed" | "manual";
  // 取消元数据（阶段二任务 1，可选向后兼容：旧记录无此字段即未取消，依然合法）
  cancelled?: { by: string; at: number; reason: string };
  // 摘要（阶段二任务 5·控制者必带项，可选向后兼容）：ask 桥写入问题文本截断至 120 字符
  // （规格：列表/日志不记完整自由文本）；无此字段时决策列表由 items title 派生（decisions.ts summarize）
  summary?: string;
  // 结构化问题体（2026-12-17 AskDock 改造，可选向后兼容）：ask 桥写入完整 questions
  // （question/header/multiSelect/recommended/options{label,description,preview}）——
  // 刷新/重启后前端仍能渲染完整选项卡，不再依赖实时帧；旧记录无此字段走帧兜底不变。
  ask?: { questions: unknown[] };
}

// ---------- 服务时钟（逐次取值，不信任本地时钟单调；setClock 仅测试注入）----------
let clock: () => number = () => Date.now();
export const serviceNow = (): number => clock();
export function setClock(fn: () => number): void {
  clock = fn;
}

// ---------- 原子写与路径 ----------
const recordFile = (id: string) => join(DECISION_DIR(), "records", `${id}.json`);
const seqFile = () => join(DECISION_DIR(), "id-seq.json");

/** tmp+rename 原子替换：先写同目录临时文件，再 rename 覆盖（全局约束）。写失败即抛，不回成功 */
function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, file);
}

/** 读记录：文件缺失或半截 JSON → null，不抛错（宁空勿崩，按无记录处理转人工/待核实） */
export function loadDecisionRecord(id: string): DecisionRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(recordFile(id), "utf8"));
    return parsed && typeof parsed === "object" && typeof (parsed as DecisionRecord).id === "string"
      ? (parsed as DecisionRecord)
      : null;
  } catch {
    return null;
  }
}

// ---------- 编号序列："dc-" 前缀，持久唯一且不复用；序号自增不做 CAS（同工作区由独占锁串行）----------
const DC_SEQ_PATTERN = /^dc-(\d+)\.json$/;

/** id-seq.json 缺失或损坏时的恢复起点：现存记录的最大号（保证损坏也不重用旧号） */
function recoveredSeq(): number {
  try {
    let max = 0;
    for (const name of readdirSync(join(DECISION_DIR(), "records"))) {
      const m = DC_SEQ_PATTERN.exec(name);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return max;
  } catch {
    return 0;
  }
}

function nextRecordId(): string {
  let seq = recoveredSeq();
  try {
    const parsed = JSON.parse(readFileSync(seqFile(), "utf8"));
    if (parsed && typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0) {
      seq = Math.max(seq, parsed.seq);
    }
  } catch {
    // 缺失/半截 → 用恢复起点
  }
  seq += 1;
  // 先持久序号再写记录：两步之间崩溃只烧掉一个号，绝不重用（tmp+rename 保证原子）
  atomicWriteJson(seqFile(), { seq });
  return `dc-${seq}`;
}

// ---------- 记录创建 ----------
// 跨工作区同号撞车兜底见头注释"部署约束与撞车兜底"；上限 5 次，超限抛错（宁失败不静默）。
const ID_COLLISION_MAX_ATTEMPTS = 5;
const sameOrigin = (a: DecisionRecord["origin"], b: DecisionRecord["origin"]): boolean =>
  a.task === b.task && a.session === b.session && a.step === b.step;

export function createDecisionRecord(
  input: Omit<DecisionRecord, "id" | "answers" | "approval" | "resumeFlag">,
): DecisionRecord {
  const { id: _ignored, ...rest } = input as typeof input & { id?: unknown }; // 传入的 id 字段被忽略
  for (let attempt = 1; attempt <= ID_COLLISION_MAX_ATTEMPTS; attempt++) {
    const record: DecisionRecord = { ...rest, id: nextRecordId(), answers: null, approval: null, resumeFlag: "none" };
    // 写入前预检：目标号新建时必然应为空，已有任何记录即跳号重取，绝不覆盖他人文件
    if (loadDecisionRecord(record.id)) continue;
    atomicWriteJson(recordFile(record.id), record);
    // 落盘后回读校验：并发下后写者可能覆盖前写，回读不一致即同号撞车 → 重取下一号重试
    const back = loadDecisionRecord(record.id);
    if (back && back.id === record.id && back.workspace === record.workspace && sameOrigin(back.origin, record.origin)) {
      return record;
    }
  }
  throw new Error(
    `decision-store: 连续 ${ID_COLLISION_MAX_ATTEMPTS} 次 id 撞车（跨工作区共享 DECISION_DIR 的并发写入），` +
      `拒绝创建以防静默覆盖——请核查是否多服务并存或残留撞车文件`,
  );
}

// ---------- 原子提交：首个合法提交胜出 ----------
const sameValues = (a: Record<string, string>, b: Record<string, string>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => a[k] === b[k]);

export function submitAnswers(
  id: string,
  by: string,
  values: Record<string, string>,
): { ok: true } | { ok: false; reason: "answered" | "expired" | "not-found" | "cancelled" } {
  const record = loadDecisionRecord(id);
  if (!record) return { ok: false, reason: "not-found" };
  if (record.answers) {
    // 已有提交：同值 → 返回原结果（消息重投去重，不再写）；异值 → 冲突显示已处理
    return sameValues(record.answers.values, values) ? { ok: true } : { ok: false, reason: "answered" };
  }
  // 取消不继续（阶段二任务 1）：cancelled 记录拒绝新答案，且先于 expired（不被期限掩盖）
  if (record.cancelled) return { ok: false, reason: "cancelled" };
  // 期限逐次按服务时间核对（晚于 deadlineAt 才过期，恰好到期仍可提交）
  if (serviceNow() > record.deadlineAt) return { ok: false, reason: "expired" };
  record.answers = { by, at: serviceNow(), values };
  // 整记录单次原子替换：answers 与 resumeFlag 一并保存；写失败即抛，不回成功、不执行
  atomicWriteJson(recordFile(id), record);
  return { ok: true };
}

// ---------- 逐项状态：只改 status/externalRef，明细其余字段冻结 ----------
export function setItemStatus(id: string, itemId: string, status: DecisionItemStatus, externalRef?: string, note?: string): boolean {
  const record = loadDecisionRecord(id);
  if (!record) return false;
  const item = record.items.find((x) => x.itemId === itemId);
  if (!item) return false;
  item.status = status;
  if (externalRef !== undefined) item.externalRef = externalRef;
  if (note !== undefined) item.note = note;
  atomicWriteJson(recordFile(id), record);
  return true;
}

// ---------- 取消：终止决策（阶段二任务 1，接口节已定签名不得改名）----------
// 取消不继续：cancelDecision 后不再接受新答案（submitAnswers→cancelled）与新签发
// （setApproval→false；残留批准也被 checkActionAllowed 以 cancelled 拒绝）；
// 已成功项不回退（answers/approval/item status 原样保留，仅供审计与状态推导）。
// resumeFlag 同文件一并落盘为 "none"——记录退出恢复管线；重启扫描跳过 cancelled
// 记录，绝不把已取消记录复活为 paused（见 decision-resume.scanUnfinished）。
export function cancelDecision(id: string, by: string, reason: string): boolean {
  const record = loadDecisionRecord(id);
  if (!record) return false;
  if (record.cancelled) return true; // 幂等：保留首次取消的 {by,at,reason}，不覆写
  record.cancelled = { by, at: serviceNow(), reason };
  record.resumeFlag = "none";
  // 整记录单次原子替换（tmp+rename）：cancelled 与 resumeFlag 一并落盘；写失败即抛
  atomicWriteJson(recordFile(id), record);
  return true;
}

// ---------- 授权范围落盘（内容校验属 decision-authz，本层只持久化）----------
export function setApproval(id: string, approval: DecisionRecord["approval"]): boolean {
  const record = loadDecisionRecord(id);
  if (!record) return false;
  // 取消不继续（阶段二任务 1）：cancelled 记录不再接受新签发，false 且不落盘
  if (record.cancelled) return false;
  record.approval = approval;
  atomicWriteJson(recordFile(id), record);
  return true;
}

// ---------- 待恢复标记落盘 ----------
// 已取消记录拒绝（修复循环第 1 轮裁决）：取消为终态，不得重回暂停/领取状态——
// cancelDecision 落的 resumeFlag "none" 是终局标记，任何后续标记写回都被拒；
// 返回 false 不写入（与记录缺失同型幂等，不抛错）。
export function setResumeFlag(id: string, flag: DecisionRecord["resumeFlag"]): boolean {
  const record = loadDecisionRecord(id);
  if (!record) return false;
  if (record.cancelled) return false;
  record.resumeFlag = flag;
  atomicWriteJson(recordFile(id), record);
  return true;
}

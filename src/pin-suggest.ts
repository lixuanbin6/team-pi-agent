// pin-suggest.ts — pin 智能拆票（PLAN-FE-BE-WORKFLOW P2.3）：LLM 建议人确认，路由知识进上下文、权限进代码
//
// 分层（对齐风险项分类 parseClassification 的先例）：
//   纯函数 buildPinSuggestPrompt / parsePinSuggestion / normalizePinSuggestion —— 可单测；
//   IO 编排 classifyPinDescribe —— chatOnce 走 llm-client（现有 provider 配置通道）。
// 语义：POST /pin 带 describe → 只出建议（suggestOnly:true，不建票）；人工确认/修正后带
//   confirm:true + suggestion 重发 → 批量建票 + related[] 星型互联指向后端票（契约锚）。
// 云效子项号由人工创建后回填各票 id（票 id = 云效编号，本系统不代创建云效子项）。
import { listWorkspaces } from "./core/workspace";
import { projectTypeOf, type ProjectType } from "./core/workflow";
import { normalizeConsumers } from "./contract";
import { chatOnce } from "./llm-client";
// listWorkspaces/projectTypeOf 只在缺省 knownProjects 时用；类型校验一律走注入清单（可单测、不依赖 FS）

export interface PinTicketSuggestion { id: string; project: string; alias?: string; brief?: string; consumers?: string[] } // 所属端=project；消费端=consumers（可选，契约 consumers 同源命名；缺省建锚时自动推导为全部前端票所属端）
export interface PinSuggestion {
  type: "backend" | "frontend" | "fullstack";
  backend?: PinTicketSuggestion | null;   // 契约锚（fullstack/backend 必有；纯前端 null）
  frontends: PinTicketSuggestion[];       // 消费端（纯后端为空数组）
  reason?: string;
}

const SUGGEST_SYSTEM = "你是研发工单拆分助手。根据需求描述输出拆票建议的严格 JSON，不输出任何其他文字。";

/** 组分类 prompt：项目清单（name+type）进上下文——路由知识进上下文，权限/校验进代码 */
export function buildPinSuggestPrompt(describe: string, projects: { name: string; type: ProjectType }[]): string {
  const list = projects.map((p) => `- ${p.name}（${p.type}）`).join("\n");
  return `【需求描述】\n${describe}\n\n【可选项目清单】\n${list}\n\n【拆票规则】\n- 按需求涉及端拆票：后端改动 → 1 张后端票（契约锚）；每个前端仓的改动 → 1 张前端票；纯后端 frontends=[]，纯前端 backend=null，前后端都涉及 type=fullstack。\n- project 必须从上面清单里选，不许编造。\n- id 一律填 null 占位：云效子项号由人工创建后回填。\n- alias 用一句话概括该端要做什么（≤20 字）。\n- reason 用一句话解释为什么这样拆。\n\n【输出格式（严格 JSON，不要 markdown 代码块）】\n{"type":"backend|frontend|fullstack","backend":{"id":null,"project":"<后端项目名>","alias":"...","brief":"..."},"frontends":[{"id":null,"project":"<前端项目名>","alias":"...","brief":"..."}],"reason":"..."}`;
}

/** 从 LLM 回复里容错提取建议 JSON；形态不符/枚举非法返回 null（宁可拒绝不猜，对齐 parseClassification 原则） */
export function parsePinSuggestion(text: string): PinSuggestion | null {
  if (!text) return null;
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const raw = (fence?.[1] ?? text).trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let obj: any;
  try { obj = JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
  if (!obj || typeof obj !== "object") return null;
  const type = String(obj.type ?? "");
  if (!["backend", "frontend", "fullstack"].includes(type)) return null;
  const ticket = (x: any): PinTicketSuggestion | null => {
    if (!x || typeof x !== "object") return null;
    const project = String(x.project ?? "").trim();
    if (!project) return null;
    return { id: String(x.id ?? "").trim(), project, alias: String(x.alias ?? "").trim() || undefined, brief: String(x.brief ?? "").trim() || undefined, consumers: normalizeConsumers(x.consumers) };
  };
  const backend = obj.backend ? ticket(obj.backend) : null;
  if (obj.backend && !backend) return null; // backend 字段给了但形态不符 → 整体拒绝（不半猜）
  if (obj.frontends !== undefined && !Array.isArray(obj.frontends)) return null;
  const frontends = Array.isArray(obj.frontends) ? obj.frontends.map(ticket).filter((x: any): x is PinTicketSuggestion => Boolean(x)) : [];
  if (!backend && !frontends.length) return null;
  // 注意：id 缺省/为 null 在此层合法（LLM 按占位规则返回）；强制 id 校验在确认建票的 normalizePinSuggestion
  return { type: type as PinSuggestion["type"], backend, frontends, reason: String(obj.reason ?? "").trim() || undefined };
}

export interface NormalizeKnownProject { name: string; type: ProjectType }

/**
 * 确认建票前的强校验（权限进代码）：id 必填（云效子项号人工回填后才有值）、project 必须在已知工作区清单内、
 * 契约锚必须是后端项目、消费端必须是前端项目。knownProjects 可注入（单测）；缺省读 WF_ROOT 工作区清单。
 */
export function normalizePinSuggestion(raw: unknown, opts?: { knownProjects?: NormalizeKnownProject[] }): { ok: true; suggestion: PinSuggestion } | { ok: false; error: string } {
  const known = opts?.knownProjects ?? listWorkspaces().map((w) => ({ name: w.name, type: projectTypeOf(w.name) }));
  const byName = new Map(known.map((p) => [p.name.toLowerCase(), p]));
  const typeOf = (name: string): ProjectType => byName.get(name.toLowerCase())?.type ?? "backend";
  if (!raw || typeof raw !== "object") return { ok: false, error: "suggestion 缺失或不是对象" };
  const s = raw as Partial<PinSuggestion>;
  const backend = s.backend ?? null;
  const frontends = Array.isArray(s.frontends) ? s.frontends : [];
  if (!backend && !frontends.length) return { ok: false, error: "拆票建议至少需要一张票（backend 或 frontends）" };
  const checkProject = (t: { id?: string; project?: string }, role: string): string | null => {
    if (!t?.id || !String(t.id).trim()) return `${role}票缺 id——云效子项号请人工创建后回填再确认建票`;
    const p = byName.get(String(t.project ?? "").trim().toLowerCase());
    if (!p) return `${role}票 project「${t.project}」不在工作区清单（可用：${known.map((x) => x.name).join("、")}）`;
    return null;
  };
  if (backend) {
    const err = checkProject(backend, "后端");
    if (err) return { ok: false, error: err };
    if (typeOf(String(backend.project).trim()) !== "backend") return { ok: false, error: `契约锚必须是后端项目（type=backend）：${backend.project} 是前端项目` };
    if (!["backend", "fullstack"].includes(String(s.type ?? "fullstack"))) return { ok: false, error: `type=${s.type} 与含 backend 票矛盾` };
  }
  for (const [i, f] of frontends.entries()) {
    const err = checkProject(f, `前端[${i}]`);
    if (err) return { ok: false, error: err };
    if (typeOf(String(f.project ?? "").trim()) !== "frontend") return { ok: false, error: `消费端必须是前端项目（type=frontend）：${f.project} 是后端项目` };
  }
  const normFrontends = frontends.map((f) => ({ id: String(f.id).trim(), project: String(f.project).trim(), alias: f.alias?.trim() || undefined, brief: f.brief?.trim() || undefined, consumers: normalizeConsumers(f.consumers) })); // consumers 一律过归一：客户端传字符串/非法值不会原样落盘（前端 join 才不会崩）
  return {
    ok: true,
    suggestion: {
      type: (["backend", "frontend", "fullstack"].includes(String(s.type)) ? s.type : (backend ? "fullstack" : "frontend")) as PinSuggestion["type"],
      backend: backend ? { id: String(backend.id).trim(), project: String(backend.project).trim(), alias: backend.alias?.trim() || undefined, brief: backend.brief?.trim() || undefined, consumers: normalizeConsumers(backend.consumers) ?? normalizeConsumers(normFrontends.map((f) => f.project)) } : null,
      frontends: normFrontends,
      reason: s.reason?.trim() || undefined,
    },
  };
}

/** 确认建票：星型互联——backend.related = 全部前端；每个前端.related = [backend]（前端互不互联，全指向契约锚） */
export function starLink(state: { tickets: Record<string, { related?: string[]; updatedAt: string }> }, anchor: string, frontends: string[]): void {
  const now = new Date().toISOString();
  const a = state.tickets[anchor];
  if (a) {
    a.related = [...new Set([...(a.related ?? []), ...frontends])].filter((x) => x !== anchor);
    a.updatedAt = now;
  }
  for (const f of frontends) {
    const t = state.tickets[f];
    if (!t) continue;
    t.related = [...new Set([...(t.related ?? []), anchor])].filter((x) => x !== f);
    t.updatedAt = now;
  }
}

/** IO 编排：describe → LLM 建议或明确报错（调用方把错误如实回给 UI，不静默） */
export async function classifyPinDescribe(describe: string): Promise<{ suggestion?: PinSuggestion; error?: string }> {
  const projects = listWorkspaces().map((w) => ({ name: w.name, type: projectTypeOf(w.name) }));
  if (!projects.length) return { error: "当前 WF_ROOT 下没有可用项目工作区，无法拆票" };
  try {
    const text = await chatOnce({ prompt: buildPinSuggestPrompt(describe, projects), system: SUGGEST_SYSTEM, model: process.env.PIN_SUGGEST_MODEL, timeoutMs: 90_000 });
    const parsed = parsePinSuggestion(text);
    if (!parsed) return { error: "LLM 返回无法解析为拆票建议（JSON 缺失/形态不符），请重试或人工建票" };
    return { suggestion: parsed };
  } catch (e: any) {
    return { error: `LLM 调用失败：${e?.message ?? e}` };
  }
}

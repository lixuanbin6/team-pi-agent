// contract.ts — 前后端契约流转（PLAN-FE-BE-WORKFLOW P2）：定向契约注入 + 契约段解析/过滤
//
// 契约载体（拍板：markdown + 约定节）：后端票（契约锚）的 03-API设计.md 内「## API 契约」节。
// 节内端点两种形态都认（对齐 hlk-be-parent 现有 03 分册写法）：
//   ### GET /admin/{merchantId}/renewal_popup          （heading 式：方法可选 + 路径，路径可带反引号）
//   **接口：** `POST /api/v1/a/b`                       （加粗式：现有 03 分册的「接口：」行）
// 端点后跟属性行：- consumers: touch, mini-program（消费端标注，逗号/中文逗号分隔；缺省 = 全端可见 "*"）
//
// 分层：纯函数（解析/过滤/渲染，本文件上方）与 WF_ROOT 态 IO 助手（找文档/读产物，下方）；
// 纯函数零依赖可单测；IO 助手只依赖 tickets/workflow/paths 叶子模块（不 import agent，防成环）。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_DIR } from "./core/paths";
import { emit } from "./core/bus";
import { loadState, saveState, type Ticket } from "./core/tickets";
import { projectTypeOf } from "./core/workflow";
import { loadProjectAliases } from "./core/capabilities";

// ---------- 纯函数：解析 / 过滤 / 渲染 ----------

export interface ContractEndpoint { method: string; path: string; consumers: string[]; desc?: string }

// heading 式端点行：### [METHOD] /path（或 ####；路径带反引号/加粗都可）
const EP_HEADING = /^#{2,6}\s+(?:(GET|POST|PUT|DELETE|PATCH)\s+)?`?((?:\/|https?:\/\/)[^\s`|*]+)`?\s*:?_*\s*$/i;
// 加粗式端点行（现有 03 分册形态）：**接口：** `GET /path` / 接口：POST /path
const EP_BOLD = /^(?:[*_]{0,2}\s*)?(?:接口|endpoint|端点)\s*[:：]\s*(?:[*_]{0,2}\s*)?`?(?:(GET|POST|PUT|DELETE|PATCH)\s+)?((?:\/|https?:\/\/)[^\s`|*]+)/i;
const CONSUMERS_RE = /^\s*[-*]?\s*consumers?\s*[:：]\s*(\S.*)$/i;

/** 提取 03-API设计.md 的「## API 契约」节正文（到下一个二级标题或文末）；没有该节返回 null */
export function extractContractSection(md: string): string | null {
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+API\s*契约\s*$/.test(l.trim()));
  if (start < 0) return null;
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##(?!#)\s/.test(lines[i])) break; // 下一个二级标题 = 节结束（### 子节不算）
    out.push(lines[i]);
  }
  return out.join("\n");
}

/** 解析契约段为端点清单；无 consumers 标注的端点 = 全端可见（"*"，后端漏标注时不至于把前端饿死） */
export function parseContractEndpoints(section: string): ContractEndpoint[] {
  const eps: ContractEndpoint[] = [];
  let cur: ContractEndpoint | null = null;
  const push = () => {
    if (cur?.path) { if (!cur.consumers.length) cur.consumers = ["*"]; eps.push(cur); }
    cur = null;
  };
  for (const raw of section.split(/\r?\n/)) {
    const line = raw.trim();
    const m = EP_HEADING.exec(line) ?? EP_BOLD.exec(line);
    if (m) { push(); cur = { method: (m[1] ?? "ANY").toUpperCase(), path: m[2].replace(/[).,;：:]+$/, ""), consumers: [] }; continue; }
    const c = CONSUMERS_RE.exec(line);
    if (c && cur) { cur.consumers = c[1].split(/[，,]/).map((x) => x.trim().toLowerCase()).filter(Boolean); continue; }
    // 端点说明行（说明/描述/desc 开头的一行）挂到当前端点，注入时保留语义
    const d = /^\s*[-*]?\s*(?:说明|描述|desc)\s*[:：]\s*(\S.*)$/i.exec(line);
    if (d && cur && !cur.desc) cur.desc = d[1].trim();
  }
  push();
  return eps;
}

/** 生产路径的别名装配：从规范包 capabilities.json 的 projectAliases 读（引擎零硬编码规则，G-T1 出清后唯一别名来源）。
 * 纯函数区不直接依赖 IO——IO 装配层调用本 helper 取值后以 dataAliases 参数传入纯函数。 */
export function aliasesFor(project?: string): string[] | undefined {
  const pa = loadProjectAliases();
  const p = String(project ?? "").toLowerCase();
  return p && pa[p]?.length ? pa[p] : undefined;
}

/** 消费端别名：项目在契约 consumers 标注里的可见别名。
 * 出清（G-T1/产品原则 7）：不再硬编码任何团队前缀规则——额外别名由规范包数据声明
 * （capabilities.json 的 `projectAliases` 字段：{ "hlk-touch": ["touch"] } 形态），
 * 未声明时只认同名。契约里写短名的团队在规范包里声明一次，引擎零专名。 */
export function consumerAliases(project: string, dataAliases: string[] = []): string[] {
  const p = String(project ?? "").toLowerCase();
  if (!p) return [];
  const extra = dataAliases.map((x) => String(x).toLowerCase().trim()).filter(Boolean);
  return [...new Set([p, ...extra])];
}

/**
 * 消费端输入归一（批次 3 任务 3.2：拆票清单/fanout 子任务的可选结构化字段）。
 * 取值与契约端点 consumers 标注同源：小写、逗号/中文逗号分隔、"*" = 全端；
 * string[] 或分隔串都收，去空去重；给不出有效值返回 undefined（可选字段——不猜、不整体拒绝，旧数据无此字段行为不变）。
 */
export function normalizeConsumers(v: unknown): string[] | undefined {
  const parts = typeof v === "string" ? v.split(/[，,]/) : Array.isArray(v) ? v : [];
  const out = [...new Set(parts.map((x) => String(x ?? "").trim().toLowerCase()).filter(Boolean))];
  return out.length ? out : undefined;
}

/** 端点是否对本项目可见（consumers 含本项目别名，或未标注 = "*" 全端可见） */
export function endpointForProject(ep: ContractEndpoint, project?: string, dataAliases?: string[]): boolean {
  if (ep.consumers.includes("*")) return true;
  return consumerAliases(project ?? "", dataAliases).some((a) => ep.consumers.includes(a));
}

/** 定向过滤：只留 consumers 含本项目（或其数据声明别名）的端点 */
export function filterContract(eps: ContractEndpoint[], project?: string, dataAliases?: string[]): ContractEndpoint[] {
  return eps.filter((e) => endpointForProject(e, project, dataAliases));
}

/** 注入用渲染：保持契约形态（### 方法 路径 + consumers），前端 reviewer 与 fe-developer 看到的是同一形状 */
export function renderContractForInjection(eps: ContractEndpoint[]): string {
  return eps.map((e) => `### ${e.method} ${e.path}\n- consumers: ${e.consumers.join(", ")}${e.desc ? `\n- 说明: ${e.desc}` : ""}`).join("\n\n");
}

// ---------- 纯函数：路径模板与实际调用路径的对齐（P3 一致性机器闸的比对核心，一并放纯函数区） ----------

/** 契约模板段 → 正则：{param} / :param / ${expr} 段都视为单段通配 */
function pathToRegex(path: string): RegExp {
  const segs = path.split("?")[0].split("/").filter((s) => s !== "");
  const re = segs.map((s) => {
    if (/^\{.*\}$/.test(s) || /^:./.test(s) || /\$\{[^}]*\}/.test(s)) return "[^/]+";
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }).join("/");
  return new RegExp(`^/${re}/?$`, "i");
}

/** 实际调用路径归一：全 URL 摘 path、去 query、${...}/:param 段统一成 {P}（与契约模板同空间比较） */
export function normalizeCalledPath(p: string): string {
  let out = String(p ?? "").trim();
  const m = /^https?:\/\/[^/]+(\/.*)$/.exec(out);
  if (m) out = m[1];
  out = out.split("?")[0];
  out = out.split("/").map((s) => (/^\{.*\}$/.test(s) || /^:./.test(s) || /\$\{[^}]*\}/.test(s) ? "{P}" : s)).join("/");
  return out.startsWith("/") ? out : `/${out}`;
}

export function pathMatches(called: string, template: string): boolean {
  return pathToRegex(template).test(normalizeCalledPath(called));
}

// 静态资源/非 API 路径：扩展名黑名单 + 静态/前端路由目录前缀（前端仓里图片/页面路由/样式引用极多，别让噪声淹没真端点）
const ASSET_RE = /\.(png|jpe?g|gif|webp|svg|ico|css|scss|less|js|jsx|ts|tsx|vue|json|html?|htm|md|woff2?|ttf|eot|otf|mp3|mp4|map|wxml|wxss|zip|pdf|csv|xls|xlsx)([?#].*)?$/i;
const STATIC_DIR_RE = /^\/(docs|static|assets?|public|img|images|icons?|css|js|fonts|media|dist|build|pages|views|components|router|routes)\b/i;
const NOISE_RE = /^\/+$|^\/\//;        // 根路径、协议相对
const PATH_CHARS = "A-Za-z0-9_\\-.\\/:%?&=@,;~[\\]{}$"; // 含 query 常用字符：带 ?page=1 的字面量整体捕获，query 由 normalizeCalledPath 剥掉

/**
 * 从前端 diff/产物文本中提取实际调用的 API 路径（硬闸证据口径）。
 * 只认显式调用形态（宁漏报不误报，漏的由 reviewer 人眼兜底）：调用/url: 属性的字面量、全 URL、模板串 `${BASE}/api/x`；
 * 纯常量/字符串声明不算调用。排除：注释里的路径、测试/spec/mock 文件、静态资源、静态/路由目录、纯数字/无字母、协议相对、超长串。
 */
export interface ContractCall { path: string; file: string; line: number }

// 测试/spec/mock 文件：里面的 API 调用是测试夹具不是前端实现——带测试的前端票不许被系统性误判 FAIL
const TEST_MOCK_FILE_RE = /\.(?:test|spec|mock|stories)\.[cm]?[jt]sx?$/i;
const MOCK_DIR_RE = /(^|\/(?:mocks?|__mocks__|fixtures?|__fixtures__))(\/|$)/i;

/** 剔除行/块注释（长度不变、保留换行——匹配索引与行号剔除前后一一对应）；字符串感知：字符串里的 // 不误伤 */
function stripComments(code: string): string {
  const out = code.split("");
  const n = code.length;
  const blank = (from: number, to: number): void => { for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " "; };
  let i = 0;
  let inS: string | null = null; // ' " ` 三类字符串
  while (i < n) {
    const c = code[i];
    if (inS) {
      if (c === "\\") { i += 2; continue; } // 转义跳过（\" 不结束字符串）
      if (c === inS) inS = null;
      i++; continue;
    }
    if (c === "'" || c === '"' || c === "`") { inS = c; i++; continue; }
    if (c === "/" && code[i + 1] === "/") { const e = code.indexOf("\n", i); const to = e < 0 ? n : e; blank(i, to); i = to; continue; }
    if (c === "/" && code[i + 1] === "*") { const e = code.indexOf("*/", i + 2); const to = e < 0 ? n : e + 2; blank(i, to); i = to; continue; }
    i++;
  }
  return out.join("");
}

// 显式调用形态正则（CALL_NAME 词边界：api.get/request/fetch 算调用；useFetch 里的 Fetch 无词边界不误匹配）
const CALL_NAME = "(?:get|post|put|delete|patch|request|fetch|del)";
const CALL_RES = [
  new RegExp(`\\b(?:${CALL_NAME})\\s*\\(\\s*["'\`](\/[${PATH_CHARS}]+)["'\`]`, "gi"),       // 调用 + 字面量 path（含 ?query）
  new RegExp(`\\b(?:${CALL_NAME})\\s*\\(\\s*["'\`]https?:\/\/[^/"'\`\\s]+(\/[${PATH_CHARS}]+)["'\`]`, "gi"), // 调用 + 全 URL
  new RegExp(`\\b(?:${CALL_NAME})\\s*\\(\\s*\`[^\`]*?(\/[${PATH_CHARS}]+)\``, "gi"),        // 调用 + 模板串（${BASE} 拼接）
  new RegExp(`\\burl\\s*[:=]\\s*["'\`](\/[${PATH_CHARS}]+)["'\`]`, "gi"),                  // uni.request({ url: "/x" }) 形态
  new RegExp(`\\burl\\s*[:=]\\s*["'\`]https?:\/\/[^/"'\`\\s]+(\/[${PATH_CHARS}]+)["'\`]`, "gi"),
  new RegExp(`\\burl\\s*[:=]\\s*\`[^\`]*?(\/[${PATH_CHARS}]+)\``, "gi"),
];

/**
 * 带出处提取（硬闸 FAIL 依据的证据源）：口径与保守过滤同 extractApiPaths，
 * 额外记录每条路径首次出现的 file:line（同路径多处出现只留首个——依据列表不堆叠同一端点）。
 */
export function extractApiPathsWithSource(docs: { file: string; content: string }[]): ContractCall[] {
  const byPath = new Map<string, ContractCall>();
  const consider = (raw: string | undefined, file: string, line: number): void => {
    if (!raw || raw.length > 150) return;
    if (ASSET_RE.test(raw) || STATIC_DIR_RE.test(raw)) return;
    if (NOISE_RE.test(raw) || raw.includes("#")) return;
    if (!/[a-z]/i.test(raw)) return; // 纯数字/符号
    const p = normalizeCalledPath(raw);
    if (!byPath.has(p)) byPath.set(p, { path: p, file, line });
  };
  for (const doc of docs ?? []) {
    if (!doc?.content) continue;
    if (TEST_MOCK_FILE_RE.test(doc.file) || MOCK_DIR_RE.test(doc.file)) continue; // 测试/mock 里的调用是夹具不是实现证据
    const code = stripComments(doc.content); // 注释里的路径不是调用（剔除不改长度，行号照旧）
    for (const re of CALL_RES) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(code))) consider(m[1], doc.file, code.slice(0, m.index).split("\n").length);
    }
  }
  return [...byPath.values()];
}

/** 兼容保留：纯路径清单形态（顺序与去重语义不变） */
export function extractApiPaths(texts: string[]): string[] {
  return extractApiPathsWithSource((texts ?? []).map((content, i) => ({ file: String(i), content }))).map((c) => c.path);
}

/** 契约一致性比对：实际调用路径里未命中本端契约（consumers 含本项目的端点）的部分 */
export function contractConsistencyReport(called: string[], eps: ContractEndpoint[], project?: string, dataAliases?: string[]): { extras: string[]; allowed: number } {
  const allowed = filterContract(eps, project, dataAliases ?? aliasesFor(project));
  const extras = called.filter((p) => !allowed.some((e) => pathMatches(p, e.path)));
  return { extras, allowed: allowed.length };
}

/** 契约里最接近的端点（硬闸 FAIL 依据，供人复核定位「可能想调的是哪个」）：本端可见端点里按「/ 分段公共前缀」最长取 */
export function nearestContractEndpoint(called: string, eps: ContractEndpoint[], project?: string, dataAliases?: string[]): ContractEndpoint | undefined {
  const segs = normalizeCalledPath(called).split("/");
  let best: ContractEndpoint | undefined;
  let bestScore = 100; // 门槛=只共享前导空段+第一级业务段（如 /api）不算「接近」——那种提示没有定位价值
  for (const e of filterContract(eps, project, dataAliases ?? aliasesFor(project))) {
    const t = normalizeCalledPath(e.path).split("/");
    let n = 0;
    while (n < segs.length && n < t.length && segs[n] === t[n]) n++;
    // 同分段数平手时比首个差异段的字符公共前缀（touch/save vs touch/save-all 这类近亲路径才分得开）
    const a = segs[n] ?? "", b = t[n] ?? "";
    let c = 0;
    while (c < a.length && c < b.length && a[c] === b[c]) c++;
    const score = n * 100 + c;
    if (score > bestScore) { bestScore = score; best = e; }
  }
  return best;
}

// ---------- 硬机器闸判定（纯函数，P3 遗留升级）：机器能确定判定 → 改写 VERDICT；需要人判断 → 保持软附录 ----------

export interface ContractGateInput {
  /** 本端契约已就绪（锚有契约段且 consumers 含本端的端点非空——与 P2.2 定向注入的就绪语义一致） */
  contractReady: boolean;
  /** 未就绪时的附录文案（如「契约段已产出但 consumers 缺本端」）；缺省 = 锚无契约段的默认提示 */
  unreadyNote?: string;
  anchorId: string;
  /** diff 改动文件中提取的实际调用（带出处 file:line） */
  calls: ContractCall[];
  /** 锚契约段解析出的全部端点（最接近端点在本端可见端点里找） */
  eps: ContractEndpoint[];
  project?: string;
  /** 逃生口：工单上的人工确认标记（contractWaiver：有意新增端点、等后端补契约） */
  waiver?: boolean;
  /** 消费端数据别名（capabilities.json projectAliases；缺省走 aliasesFor 从规范包读）——纯函数注入用 */
  dataAliases?: string[];
}
export interface ContractGateResult { fail: boolean; extras: ContractCall[]; note: string }
/**
 * P3 契约一致性硬闸判定（纯函数）：
 * - 契约未就绪 → 不 FAIL（软附录提示留给 reviewer——机器没把握不许改写结论）；
 * - 没提取到调用 / 全部命中 → 不 FAIL；
 * - 契约已就绪 + 调用契约外端点 + 无逃生口 → FAIL，note 带逐条依据（端点、调用出处 file:line、契约里最接近的端点）与逃生口指引；
 * - 逃生口（contractWaiver）生效 → 不 FAIL，附录仍列出 extras 供 reviewer 复核与跟进。
 * fail=true 只表示「机器能确定 FAIL」；VERDICT 改写只在原本 PASS 时发生，由集成处（execStage）执行。
 */
export function contractGateDecision(input: ContractGateInput): ContractGateResult {
  if (!input.contractReady) {
    return { fail: false, extras: [], note: input.unreadyNote ?? "契约一致性附录：related 后端票无「## API 契约」段（契约未就绪）——请 reviewer 核对本票是否只做了页面骨架，接口调用诉求是否已与后端对齐；已擅自调用契约外端点则判 FAIL。" };
  }
  const called = [...new Set(input.calls.map((c) => c.path))];
  if (!called.length) {
    return { fail: false, extras: [], note: `契约一致性附录（契约锚 ${input.anchorId}）：diff 改动文件中未提取到 API 调用路径——视为纯页面骨架/样式改动，请 reviewer 结合实现复核。` };
  }
  const extras = contractConsistencyReport(called, input.eps, input.project, input.dataAliases).extras;
  if (!extras.length) {
    return { fail: false, extras: [], note: `契约一致性附录（契约锚 ${input.anchorId}）：实际调用路径 ${called.length} 条全部命中本端契约（consumers 含 ${input.project}），无超出契约的调用。` };
  }
  // extras 带回出处（calls 已按路径去重，一一对应）
  const extrasCalls = input.calls.filter((c) => extras.includes(c.path));
  const lines = extras.map((p) => {
    const src = [...new Set(extrasCalls.filter((c) => c.path === p).map((c) => `${c.file}:${c.line}`))].slice(0, 3).join("、");
    const near = nearestContractEndpoint(p, input.eps, input.project, input.dataAliases);
    return `- ${p}（调用出处：${src || "未知"}；契约中最接近的端点：${near ? `${near.method} ${near.path}` : "无（与本端可见端点均无相似段）"}）`;
  });
  if (input.waiver) {
    return {
      fail: false,
      extras: extrasCalls,
      note: `契约一致性附录（契约锚 ${input.anchorId}）：以下 ${extras.length} 条实际调用的 API 路径不在本端契约中，但本票带人工确认标记（contractWaiver：有意新增端点、等后端补契约）——机器闸不据此 FAIL；请 reviewer 复核新增理由与 P1 跟进项（后端补契约后回填）：\n${lines.join("\n")}`,
    };
  }
  return {
    fail: true,
    extras: extrasCalls,
    note: `契约一致性硬闸（契约锚 ${input.anchorId}）：以下 ${extras.length} 条实际调用的 API 路径不在本端契约（consumers 含 ${input.project}）中：\n${lines.join("\n")}\n[机器闸] 契约已就绪但实现调用了契约外端点（误用未声明端点，P0）——机器能确定判定，自动改写 VERDICT 为 FAIL。复核依据如上（端点 + 调用出处 file:line + 契约里最接近的端点）。逃生口：确认属「有意新增端点、等后端补契约」的，经 /meta 给本票设置 contractWaiver:true 确认标记后重新推进 done，机器闸不再据此 FAIL；否则回炉 developing 修正调用。`,
  };
}

// ---------- WF_ROOT 态 IO：找契约文档 / 定向注入 ----------

const CONTRACT_FILE_RE = /03-API/i;
const SKIP_DIR_RE = /^(node_modules|\.git|dist|target|build|\.idea)$/;
const MAX_DOC_FILES = 200;

function walkContractFiles(root: string, depth = 0, acc: { path: string; mtime: number }[] = []): { path: string; mtime: number }[] {
  if (depth > 5 || acc.length >= MAX_DOC_FILES || !existsSync(root)) return acc;
  let entries: any[] = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    if (acc.length >= MAX_DOC_FILES) break;
    const p = join(root, e.name);
    if (e.isDirectory()) { if (!SKIP_DIR_RE.test(e.name)) walkContractFiles(p, depth + 1, acc); continue; }
    if (e.isFile() && CONTRACT_FILE_RE.test(e.name)) {
      try { acc.push({ path: p, mtime: statSync(p).mtimeMs }); } catch { /* 读不到跳过 */ }
    }
  }
  return acc;
}

/**
 * 后端票（契约锚）的契约段定位：worktree docs/**／03-API设计.md（新改的优先）→ 产物 picked.md 兜底。
 * 返回第一个「有契约节且解析出端点」的来源；都没有 = 契约未产出。
 */
export async function findContractSection(t: Ticket): Promise<{ section: string; source: string } | null> {
  const cands: { path: string; mtime: number }[] = [];
  if (t.worktree && existsSync(t.worktree)) cands.push(...walkContractFiles(join(t.worktree, "docs")));
  cands.sort((a, b) => b.mtime - a.mtime);
  const pickedArt = join(ARTIFACT_DIR, t.id, "picked.md");
  if (existsSync(pickedArt)) cands.push({ path: pickedArt, mtime: 0 });
  for (const c of cands) {
    try {
      const section = extractContractSection(readFileSync(c.path, "utf8"));
      if (section && parseContractEndpoints(section).length) return { section, source: c.path };
    } catch { /* 单文件读失败不阻断 */ }
  }
  return null;
}

/** related[] 里指向本票的后端票（契约锚候选） */
function backendAnchorsOf(t: Ticket): Ticket[] {
  const s = loadState();
  return (t.related ?? []).map((r) => s.tickets[r]).filter((r): r is Ticket => Boolean(r) && projectTypeOf(r?.project) === "backend");
}

/**
 * 前端票的定向契约注入（P2.2）：经 related[] 拉契约锚的契约段，按本票 project 过滤 consumers。
 * ready=false 的三种形态（供 prompt 措辞区分，语义一致：先做页面骨架）：
 *   无后端关联 / 契约段未产出 / 契约段存在但无 consumers 含本端的端点。
 */
export async function contractInjectForTicket(id: string): Promise<{ ready: boolean; text: string }> {
  const s = loadState();
  const t = s.tickets[id];
  if (!t) return { ready: false, text: `（工单 ${id} 不存在，无契约可注入）` };
  const anchors = backendAnchorsOf(t);
  for (const b of anchors) {
    const found = await findContractSection(b);
    if (!found) continue;
    const eps = parseContractEndpoints(found.section);
    const mine = filterContract(eps, t.project, aliasesFor(t.project));
    if (!mine.length) {
      return { ready: false, text: `后端票 ${b.id} 的「## API 契约」段已产出（${found.source}），但没有任何端点 consumers 标注本端（${t.project}）——按契约未就绪处理：只做页面骨架，接口诉求先对齐后端票 ${b.id}。` };
    }
    return {
      ready: true,
      text: `契约来源：后端票 ${b.id}（${found.source}）。已按本端（${t.project}）过滤，以下仅含 consumers 标注本端的端点：\n\n${renderContractForInjection(mine)}\n\n以上是本票唯一可调用的接口清单；契约外端点禁止调用，新增诉求先与后端票 ${b.id} 对齐。`,
    };
  }
  const names = anchors.map((b) => b.id).join("、") || "无 related 后端票";
  return { ready: false, text: `契约未就绪：关联的后端票（${names}）尚未产出「## API 契约」段——可先做页面骨架、路由与交互态，等契约就绪后再补接口调用。` };
}

// ---------- P3：契约一致性机器闸 / contractStale 打标 / 部署就绪提醒 ----------

import { createHash } from "node:crypto";

// 一致性附录扫描的改动文件口径：只看代码形态文件（跳过文档/锁文件/产物目录——docs 里的契约副本会自证false positive）
const SCAN_EXT_RE = /\.(ts|tsx|js|jsx|vue|wxml|json)$/i;
const SKIP_PATH_RE = /(^|\/)(docs|dist|node_modules|package(-lock)?\.json|bun\.lockb?)\//i;
const MAX_SCAN_FILES = 60;
const MAX_FILE_CHARS = 100_000;

/** 读改动文件内容（上限 60 文件 × 100KB，带文件名——硬闸 file:line 依据的证据源） */
async function readChangedFileDocs(worktree: string | undefined, changes: { path: string; st: string }[]): Promise<{ file: string; content: string }[]> {
  if (!worktree || !existsSync(worktree)) return [];
  const docs: { file: string; content: string }[] = [];
  for (const c of changes ?? []) {
    if (docs.length >= MAX_SCAN_FILES) break;
    if (c.st === "D" || !SCAN_EXT_RE.test(c.path) || SKIP_PATH_RE.test(c.path)) continue;
    try {
      const p = join(worktree, c.path);
      if (!existsSync(p)) continue; // 改动清单里的新增文件可能已被删
      docs.push({ file: c.path, content: readFileSync(p, "utf8").slice(0, MAX_FILE_CHARS) });
    } catch { /* 单文件读失败不阻断 */ }
  }
  return docs;
}

/**
 * P3.1 前端 done 机器闸一致性判定（IO 装配 + 纯函数判定，硬闸升级见 contractGateDecision）：
 * 找契约锚 → 从 diff 改动文件提取实际调用（带出处）→ contractGateDecision 判定。
 * fail=true = 机器能确定 FAIL（集成处据此改写 VERDICT）；note 恒为附录正文（写进产物供人复核）。
 */
export async function contractConsistencyGate(t: Ticket, changes: { path: string; st: string }[]): Promise<ContractGateResult> {
  const anchors = backendAnchorsOf(t);
  let eps: ContractEndpoint[] | null = null;
  let anchorId = "";
  for (const b of anchors) {
    const found = await findContractSection(b);
    if (found) { eps = parseContractEndpoints(found.section); anchorId = b.id; break; }
  }
  if (!eps) {
    return contractGateDecision({ contractReady: false, anchorId: "", calls: [], eps: [], project: t.project });
  }
  // 契约段已产出但没有任何端点 consumers 标注本端：按 P2.2 定向注入的同一就绪语义处理（软提示，不 FAIL——不能把本端调用一网打尽）
  if (!filterContract(eps, t.project, aliasesFor(t.project)).length) {
    return contractGateDecision({
      contractReady: false,
      unreadyNote: `契约一致性附录（契约锚 ${anchorId}）：契约段已产出但没有任何端点 consumers 标注本端（${t.project}）——按契约未就绪处理；请 reviewer 核对本票是否只做了页面骨架、接口诉求是否已与后端票 ${anchorId} 对齐。`,
      anchorId, calls: [], eps, project: t.project,
    });
  }
  const docs = await readChangedFileDocs(t.worktree, changes);
  return contractGateDecision({
    contractReady: true,
    anchorId,
    calls: extractApiPathsWithSource(docs),
    eps,
    project: t.project,
    waiver: Boolean(t.contractWaiver),
  });
}

/** 兼容保留：v1 软附录形态（只取附录正文；判定改走 contractConsistencyGate） */
export async function contractConsistencyNote(t: Ticket, changes: { path: string; st: string }[]): Promise<string> {
  return (await contractConsistencyGate(t, changes)).note;
}


/** related[] 组的双向并集：锚.related ∪ {related 指向锚的票}（排除锚自身；/meta 单向关联也能被反向扫到） */
function consumerIdsOf(s: ReturnType<typeof loadState>, anchorId: string): string[] {
  const out = new Set<string>(s.tickets[anchorId]?.related ?? []);
  for (const [tid, t] of Object.entries(s.tickets)) {
    if (tid !== anchorId && t.related?.includes(anchorId)) out.add(tid);
  }
  return [...out];
}

/** 契约段指纹：只看端点/方法/consumers（说明文字改动不触发打标），格式归一后 sha1 */
function contractDigest(section: string): string {
  const canonical = JSON.stringify(parseContractEndpoints(section).map(({ method, path, consumers }) => ({ method, path, consumers })));
  return createHash("sha1").update(canonical).digest("hex").slice(0, 16);
}

/**
 * P3.2 契约变更打标（contractStale）：后端票（契约锚）产物落盘后比对契约段指纹，
 * 有变化 → related[] 的前端票全部打 contractStale 标记 + 事件流提示（v1 只打标不自动回炉）。
 * 首次落指纹（prev 为空）不算变更——那是契约首次产出，不是变更。
 * 返回 null = 非后端票/无契约段；changed=false = 指纹未变。
 */
export async function contractChangeHook(id: string): Promise<{ changed: boolean; staleMarked: string[] } | null> {
  const s = loadState();
  const t = s.tickets[id];
  if (!t || projectTypeOf(t.project) !== "backend") return null;
  const found = await findContractSection(t);
  if (!found) return null;
  const digest = contractDigest(found.section);
  const prev = t.contractDigest;
  if (prev === digest) return { changed: false, staleMarked: [] };
  t.contractDigest = digest;
  t.contractAt = new Date().toISOString();
  const staleMarked: string[] = [];
  if (prev) {
    // 消费端 = 正向（锚.related）∪ 反向（related 指向锚的前端票）——/meta related 是单向替换语义，
    // 前端票单向指锚时锚侧 related 为空，只扫正向会漏打标（星型/单向两种拓扑都要覆盖）
    const consumers = consumerIdsOf(s, id);
    for (const rid of consumers) {
      const r = s.tickets[rid];
      if (!r || projectTypeOf(r.project) !== "frontend") continue;
      r.contractStale = true;
      r.updatedAt = new Date().toISOString();
      staleMarked.push(rid);
      emit({ key: `${rid}:system`, type: "contract-stale", backend: id, ticket: rid, message: `⚠️ 契约已更新：后端票 ${id} 的「## API 契约」段有变化，请重读最新契约并核对已调用端点` });
    }
  }
  saveState(s);
  return { changed: true, staleMarked };
}

export interface RelatedTicketSummary { id: string; alias?: string; project?: string; stage: string; contractStale?: boolean; verdict?: "PASS" | "FAIL" }

/**
 * P3.3 部署就绪提醒的数据面：deployed 闸确认时把 related[] 组内各票状态汇总给 UI（软提醒不硬门，后端只出数据）。
 */
export function relatedSummaryOf(id: string): RelatedTicketSummary[] {
  const s = loadState();
  const t = s.tickets[id];
  if (!t) return [];
  return consumerIdsOf(s, id).map((rid) => {
    const r = s.tickets[rid];
    if (!r) return null;
    const arts = r.artifacts ?? {};
    const verdict = arts.done?.verdict ?? arts.testing?.verdict;
    return { id: rid, alias: r.alias, project: r.project, stage: r.stage, contractStale: r.contractStale || undefined, verdict } as RelatedTicketSummary;
  }).filter((x): x is RelatedTicketSummary => Boolean(x));
}

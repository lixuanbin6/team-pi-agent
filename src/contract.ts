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
import { loadState, type Ticket } from "./core/tickets";
import { projectTypeOf } from "./core/workflow";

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

/** 消费端别名：hlk-touch → ["hlk-touch","touch"]（契约里习惯写短名）；mini-program → ["mini-program"] */
export function consumerAliases(project: string): string[] {
  const p = String(project ?? "").toLowerCase();
  return p ? [...new Set([p, p.replace(/^hlk-/, "")])] : [];
}

/** 端点是否对本项目可见（consumers 含本项目别名，或未标注 = "*" 全端可见） */
export function endpointForProject(ep: ContractEndpoint, project?: string): boolean {
  if (ep.consumers.includes("*")) return true;
  return consumerAliases(project ?? "").some((a) => ep.consumers.includes(a));
}

/** 定向过滤：只留 consumers 含本项目的端点 */
export function filterContract(eps: ContractEndpoint[], project?: string): ContractEndpoint[] {
  return eps.filter((e) => endpointForProject(e, project));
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
 * 从前端 diff/产物文本中提取实际调用的 API 路径。
 * 覆盖：axios/fetch/request 的字符串字面量 "/api/x"（含 ?query）、全 URL "https://host/api/x"、
 * 模板串 `\${BASE}/api/x`（取闭反引号前的路径段，覆盖 uni.request url 拼接的常见形态）。
 * 保守过滤：静态资源扩展名、静态/路由目录、纯数字/无字母、协议相对、超长串——宁可漏报不可误报（漏的由 reviewer 人眼兜底）。
 */
export function extractApiPaths(texts: string[]): string[] {
  const LITERAL = new RegExp(`["'\`](\/[${PATH_CHARS}]+)["'\`]`, "g");
  const URLPATH = new RegExp(`["'\`]https?:\/\/[^/"'\`\s]+(\/[${PATH_CHARS}]+)["'\`]`, "g");
  const TEMPLATE = new RegExp(`\`[^\`]*?(\/[${PATH_CHARS}]+)\``, "g");
  const out = new Set<string>();
  const consider = (raw: string | undefined): void => {
    if (!raw || raw.length > 150) return;
    if (ASSET_RE.test(raw) || STATIC_DIR_RE.test(raw)) return;
    if (NOISE_RE.test(raw) || raw.includes("#")) return;
    if (!/[a-z]/i.test(raw)) return; // 纯数字/符号
    out.add(normalizeCalledPath(raw));
  };
  for (const text of texts ?? []) {
    if (!text) continue;
    for (const re of [LITERAL, URLPATH, TEMPLATE]) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) consider(m[1]);
    }
  }
  return [...out];
}

/** 契约一致性比对：实际调用路径里未命中本端契约（consumers 含本项目的端点）的部分 */
export function contractConsistencyReport(called: string[], eps: ContractEndpoint[], project?: string): { extras: string[]; allowed: number } {
  const allowed = filterContract(eps, project);
  const extras = called.filter((p) => !allowed.some((e) => pathMatches(p, e.path)));
  return { extras, allowed: allowed.length };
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
    const mine = filterContract(eps, t.project);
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

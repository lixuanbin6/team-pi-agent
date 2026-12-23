// inline-extensions.ts — 会话级 inline extension 工厂（自 core/agent.ts runRole 内联拆出，PLAN-v12 E 组工程收尾）
// 三个 pi SDK 原生 tool_call 拦截器：ask-gate（工具级 ask 闸门）/ read-dedup（read 去重守卫）/ dbx-guard（DBX 防线）。
// 零 agent 依赖：ask 卡走 ask-gate（pendingAsks/makeAskId），SSE 走 bus，DBX 判定走 security（纯函数）——不 import agent.ts（防成环）。
import { dbxCallBlocked, nacosCallBlocked, type DbxPolicy } from "../security";
import { emit } from "./bus";
import { pendingAsks, makeAskId, isChannelSession, CHANNEL_ASK_DENIED_HINT, CHANNEL_ASK_STOP_HINT } from "./ask-gate";
import { audit } from "./audit";
import { capabilityExec } from "./capabilities";
import { enqueueForRunner, onlineRunnerFor, runnerOnlineById, type RemoteCallResult } from "./runner-hub";
import { getProjectRunner } from "./projects-registry";
import { loadState } from "./tickets";

// ponytail: 工具级 ask 闸门（借鉴 Managed Agents permission_policy: always_ask）——tools 里 {name, ask:true} 的工具调用前弹 ask_user 卡
export function askGateExtension(key: string, askTools: Set<string>) {
  return { name: "ask-gate", hidden: true, factory: (pi: any) => {
    pi.on("tool_call", async (event: any) => {
      if (!askTools.has(event.toolName)) return;
      // CC-5 频道会话分流：企微里用户看不到授权卡，挂起等人应答会让会话永久 busy——直接按拒绝处理（不建卡、不进 pending 表）
      if (isChannelSession(key)) return { block: true, reason: CHANNEL_ASK_DENIED_HINT };
      const answer = await new Promise<string>((resolve) => {
        const askId = makeAskId("askgate");
        // C2: ask 卡带上下文——工具入参截断 200 字 + 到期时间戳（UI 显示参数与倒计时，超时不静默）
        const askDetail = (() => { try { return JSON.stringify((event as any).input ?? (event as any).args ?? {}); } catch { return "{}"; } })().slice(0, 200);
        const askExpiresAt = Date.now() + 90_000;
        const timer = setTimeout(() => { if (pendingAsks.delete(askId)) emit({ key, type: "ask", id: askId, event: "expired", expiresAt: askExpiresAt }); resolve("__timeout__"); }, 90_000);
        pendingAsks.set(askId, { key, question: `放行工具调用 ${event.toolName}？`, options: ["允许", "拒绝"], resolve: (v: string) => resolve(v), timer });
        emit({ key, type: "ask", id: askId, event: "new", question: `放行工具调用 ${event.toolName}？`, options: ["允许", "拒绝"], detail: askDetail, expiresAt: askExpiresAt });
      });
      if (answer === "允许") return;
      return { block: true, reason: answer === "__timeout__" ? "用户 90 秒未应答，工具被拒。停止该操作，把需要确认的内容写成文字问用户。" : "用户拒绝了本次工具调用。不要重试同一操作，改为文字向用户说明。" };
    });
  } };
}

// ponytail: read 去重守卫——规范/文档/SKILL 同路径重复 read 直接 block 并告知已读过（实测全仓重复读 212 次，长会话注意力挤出后的机械重读烧 token+往返）
// 升级路径：若误伤多，改白名单（只拦 docs/ 与 skills）或按 mtime 失效
export function readDedupExtension() {
  return { name: "read-dedup", hidden: true, factory: (pi: any) => {
    const seenDocs = new Set<string>(); // 会话内已读过的规范/文档路径
    pi.on("tool_call", (event: any) => {
      if (event.toolName !== "read") return;
      const raw = String(event.input?.path ?? "");
      const norm = raw.replace(/^\.\//, "").replace(/\\/g, "/");
      if (!/(^|\/)(docs\/|skills\/|AGENTS\.md|CLAUDE\.md|README\.md|规范)/.test(norm) && !norm.endsWith("SKILL.md")) return;
      if (seenDocs.has(norm)) {
        return { block: true, reason: `本会话已读过 ${raw}（内容未变，全文就在上文）。直接引用已有内容继续，不要再 read；仅当怀疑文件已变更时才重读并说明变化点。` };
      }
      seenDocs.add(norm);
    });
  } };
}

// ponytail: DBX 防线——仅 role.dbx 配置了的角色生效（riskbot 等出报告角色）。判定逻辑在 security.ts（纯函数+单测）。
//   拦两类：写 SQL（含 WITH…DELETE / 注释伪装 / 多语句）与禁用连接（生产库；只传不透明 connection_id 也拒）
export function dbxGuardExtension(policy: DbxPolicy) {
  return { name: "dbx-guard", hidden: true, factory: (pi: any) => {
    pi.on("tool_call", (event: any) => {
      const blocked = dbxCallBlocked(event.toolName, event.input ?? event.args ?? {}, policy);
      if (!blocked) return;
      return { block: true, reason: `ROLE_BOUNDARY: ${blocked}。本角色只能对测试库执行 SELECT/EXPLAIN——把需要写操作的步骤写进报告交给人工执行，不要换写法重试。` };
    });
  } };
}

// ponytail: NACOS 防线（G1-C 遗留）——readOnly 角色生效（roles.json readOnly:true 是唯一角色标记，不新造分类）。
// nacos_call 透传网关只放行只读白名单（判定在 security.ts 纯函数+单测），publish_config 等写类硬拒；
// 查询（get_config 等）保持可用，非只读角色行为不变。
export function nacosGuardExtension() {
  return { name: "nacos-guard", hidden: true, factory: (pi: any) => {
    pi.on("tool_call", (event: any) => {
      const blocked = nacosCallBlocked(event.toolName, event.input ?? event.args ?? {});
      if (!blocked) return;
      return { block: true, reason: `ROLE_BOUNDARY: ${blocked}。把需要写 nacos 的步骤写进报告交给人工执行，不要换写法重试。` };
    });
  } };
}
// 装配开关：只有 readOnly 角色挂 nacos-guard（analyst/reviewer/ops/tester/logbot 等）
export function nacosGuardForRole(role: { readOnly?: boolean }) {
  return role.readOnly ? [nacosGuardExtension()] : [];
}

// ===== runnerRouteGuardExtension — 模式 C：工具执行位置路由（H1 结构化拒绝 → H2 真实远程执行）=====
// 触发：capabilities.json 里 exec:"runner" 的工具（本机生态：bash/read/edit/worktree/浏览器/codegraph/内网 ES/dbx/nacos）。
//   · 无在线 runner / 无人声明该能力 → block 并告知模型「需要本机 runner，启动本机代理后重试」——模型可理解、
//     可停止打转、可告知用户（HLKCRM-5219 的失败模式修复：不宁多循环不 ENOENT）。
//   · 有在线 runner（H2）→ enqueueForRunner 入队 → await 远程结果 → block+reason 把真实结果交给模型
//     （agent 循环原地等待，工具调用本来就是同步语义；结果文本即模型所见内容，成功/失败前缀显式标注）。
//   · 超时/离线/队列满 → reject 被接住 → 结构化错误文案（模型可重试/可向用户说明）。
//   · exec:"cloud"/未注册工具 → 不拦（零行为变化）。
// SDK 约束记录：tool_call 拦截器只能 block+reason（pi SDK 原生机制），reason 文本以 isError 结果呈现给模型——
//   内容真实但标记为错误态；要真正的成功态结果需换成自定义工具包装（v2 候选，当前架构下不引入）。
// 依赖注入可选（单测用假 execOf/onlineRunnerFor/enqueueForRunner）；生产缺省直读 capabilities 注册表（mtime 缓存）
// 与 runner-hub 在线查询/内存队列。注意工具名别名：会话里 bash/write 实际以 safe_bash/safe_write 在册（同 tool-alignment 口径），
// 拦截前先归一（不归一则 safe_bash 调用绕过拦截）；入队用归一名（代理按归一名声明能力）。
export interface RunnerRouteDeps {
  execOf?: (toolName: string) => "cloud" | "runner" | undefined;
  onlineRunnerFor?: (capability: string) => { name: string; id: string } | null;
  enqueueForRunner?: (call: { tool: string; args?: unknown; timeoutMs?: number; pinnedRunnerId?: string }) => Promise<RemoteCallResult>;
  /**
   * 会话 key → 工单 project（模式 C 本机模式路由：默认读 state.json tickets[key 前缀].project）。
   * 单测注入替身；频道会话（wecom:*）与全局对话查不到 project → 返回 undefined。
   */
  projectOf?: (key: string) => string | undefined;
  /** project → 注册表归属（默认读 projects-registry.json）；未登记 → undefined */
  runnerForProject?: (project: string) => { runnerId: string; runnerName?: string } | undefined;
  /** 按 id 查 runner 在线状态（默认 runnerOnlineById 直读 runners.json） */
  pinnedRunnerOnline?: (runnerId: string) => { online: boolean; capabilities: string[]; name?: string } | null;
}
const runnerToolAlias = (name: string) => (name === "safe_bash" ? "bash" : name === "safe_write" ? "write" : name);

/** 本机生态工具集（与 runner-agent CORE_CAPABILITIES 同源口径）：项目归属 runner 后无需逐个 exec 声明即路由 */
const LOCAL_ROUTE_TOOLS = new Set(["bash", "read", "grep", "find", "ls", "edit", "write"]);

/** 生产缺省：工单 project 从 state.json 查（key 形如 "TKT-1:dev"，前缀是工单 id） */
const defaultProjectOf = (key: string): string | undefined => {
  const id = String(key ?? "").split(":")[0];
  if (!id) return undefined;
  try { return loadState().tickets[id]?.project; } catch { return undefined; }
};
/** 生产缺省：项目归属从 projects-registry.json 查 */
const defaultRunnerForProject = (project: string) => {
  const p = getProjectRunner(project);
  return p ? { runnerId: p.runnerId } : undefined;
};

/** 远程结果 → 模型可读文本（block reason 即工具结果全文；成功/失败前缀显式标注，不靠 isError 猜） */
function formatRemoteOutcome(toolName: string, r: RemoteCallResult): string {
  if (r.ok) {
    const body = typeof r.result === "string" ? r.result : r.result === undefined ? "" : JSON.stringify(r.result, null, 2);
    return `[runner 远程执行成功] 工具 ${toolName} 已在成员本机执行，结果如下：\n${body}${r.truncated ? "\n…（结果过长已截断）" : ""}`;
  }
  return `[runner 远程执行失败] 工具 ${toolName} 在本机执行未成功：${r.error ?? "未知错误"}。不要盲目重试同一写法——分析原因或向用户说明。`;
}

export function runnerRouteGuardExtension(key: string, deps: RunnerRouteDeps = {}) {
  return { name: "runner-route-guard", hidden: true, factory: (pi: any) => {
    pi.on("tool_call", async (event: any) => {
      const declared = runnerToolAlias(String(event.toolName ?? ""));
      const exec = deps.execOf ? deps.execOf(declared) : capabilityExec(declared);
      const isLocalTool = LOCAL_ROUTE_TOOLS.has(declared);
      if (exec !== "runner" && !isLocalTool) return; // 云端工具/未注册工具 → 不拦（零行为变化）
      // 模式 C 本机模式：工单 project 登记了 runner 归属 → 该 runner 是「本项目的执行节点」。
      //   本机生态工具（bash/read/…）无需逐个 exec:"runner" 声明——云端没有项目文件，本地执行必然失败；
      //   project 未登记归属 → 本机工具照常云端执行（既有项目零行为变化）。
      const projectOf = deps.projectOf ?? defaultProjectOf;
      const project = projectOf(key);
      const pinned = project ? (deps.runnerForProject ?? defaultRunnerForProject)(project) : undefined;
      if (exec !== "runner" && !(pinned && isLocalTool)) return;
      const args = (event.input ?? event.args ?? {}) as Record<string, unknown>;
      const rawTimeout = args.timeoutMs;
      const timeoutMs = typeof rawTimeout === "number" && Number.isFinite(rawTimeout) ? rawTimeout : undefined;
      // 归属路由：v1 项目（登记 runnerId）钉定执行节点；v2 团队项目（无 runnerId）按能力广播（W 批次：
      // 项目=团队资产，任何就绪终端可执行——repo 自行 clone、worktree 自建）
      if (pinned?.runnerId) {
        const st = deps.pinnedRunnerOnline ? deps.pinnedRunnerOnline(pinned.runnerId) : runnerOnlineById(pinned.runnerId);
        if (!st || !st.online) {
          audit(key, "runner.route.block", declared, `项目 ${project} 归属 runner=${pinned.runnerId} 当前离线`);
          return { block: true, reason: `项目 ${project} 登记在本机模式（执行节点 runner=${pinned.runnerId}），但该 runner 当前离线或未注册——启动对应本机代理后重试。不要换写法反复重试，向用户说明即可。` };
        }
        if (!st.capabilities.includes(declared)) {
          audit(key, "runner.route.block", declared, `项目 ${project} 归属 runner=${pinned.runnerId} 未声明能力 ${declared}`);
          return { block: true, reason: `工具 ${event.toolName} 需要本机 runner 执行，但项目 ${project} 归属的 runner（${pinned.runnerId}）能力清单不含 ${declared}（代理未声明该工具）。不要换写法反复重试，向用户说明即可。` };
        }
        audit(key, "runner.route.dispatch", declared, `项目归属路由 project=${project} → runner=${st.name ?? pinned.runnerId}；远程下发执行`);
        try {
          const r = await (deps.enqueueForRunner ?? enqueueForRunner)({ tool: declared, args, timeoutMs, pinnedRunnerId: pinned.runnerId });
          audit(key, "runner.route.result", declared, `ok=${r.ok}${r.ok ? `；truncated=${r.truncated === true}` : `；error=${(r.error ?? "").slice(0, 120)}`}`);
          return { block: true, reason: formatRemoteOutcome(event.toolName, r) };
        } catch (e) {
          const err = e as Error & { code?: string };
          audit(key, "runner.route.error", declared, `${err.code ?? "unknown"}: ${err.message?.slice(0, 160)}`);
          return { block: true, reason: `[runner 远程执行未完成] 工具 ${event.toolName}：${err.message ?? err}。可重试一次；连续失败则停下，向用户说明（本机代理可能已离线）。` };
        }
      }
      // 既有广播路由：无在线 runner / 无人声明该能力 → block 并告知模型「需要本机 runner，启动本机代理后重试」
      const runner = deps.onlineRunnerFor ? deps.onlineRunnerFor(declared) : onlineRunnerFor(declared);
      if (!runner) {
        audit(key, "runner.route.block", declared, `工具 ${event.toolName}：无在线 runner 或无人声明该能力`);
        return { block: true, reason: `工具 ${event.toolName} 需要本机 runner 执行（当前无在线 runner 或无人声明该能力；启动本机代理后重试）。不要换写法反复重试——把该步骤标记为待本机执行，并向用户明确说明。` };
      }
      // H2：真实入队下发（阻塞等待——工具调用同步语义，云端只等，执行卡点在代理侧）
      audit(key, "runner.route.dispatch", declared, `在线 runner=${runner.name}；远程下发执行`);
      try {
        const r = await (deps.enqueueForRunner ?? enqueueForRunner)({ tool: declared, args, timeoutMs });
        audit(key, "runner.route.result", declared, `ok=${r.ok}${r.ok ? `；truncated=${r.truncated === true}` : `；error=${(r.error ?? "").slice(0, 120)}`}`);
        return { block: true, reason: formatRemoteOutcome(event.toolName, r) };
      } catch (e) {
        const err = e as Error & { code?: string };
        audit(key, "runner.route.error", declared, `${err.code ?? "unknown"}: ${err.message?.slice(0, 160)}`);
        return { block: true, reason: `[runner 远程执行未完成] 工具 ${event.toolName}：${err.message ?? err}。可重试一次；连续失败则停下，向用户说明（本机代理可能已离线）。` };
      }
    });
  } };
}

// ===== loopGuardExtension — 工具防循环熔断+授权（统一决策阶段三增补，用户批准设计）=====
// 触发：同一会话内同一 name+归一化 args 连续 N 次（默认 3，TEAM_PI_TOOL_LOOP_LIMIT 可调）
// → 第 N 次调用不执行、挂起并弹卡让用户决策（禁止静默拒绝——2026-12-16 走查发现的桌面端
//   ACP 护栏缺口：拒绝/拦截必须有用户处理入口，且授权后必须能原地继续）：
//   「允许重试一次」本轮放行，再失败再熔断再问（每轮授权都由用户显式给出）；
//   「本会话放行」该调用加入会话白名单，不再熔断（会话结束即失效）；
//   「放弃」isError 停止汇报。
// 挂起超时（默认 10min，TEAM_PI_TOOL_AUTH_TIMEOUT_MS 可调）→ block"等待授权超时"；
//   卡保持待答——用户事后批准仍写入授权缓存（一次性/本会话），agent 重发同一调用即可继续。
// 换键（不同 name 或 args）即清零连续计数；对内置/扩展/自定义工具全部生效（tool_call 统一层）。
// 审计：触发熔断写 audit（action tool.loop.block）。
const stableStringify = (v: unknown): string =>
  JSON.stringify(v, (_k, val) => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      return Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return val;
  });

export function loopGuardExtension(
  key: string,
  opts?: { limit?: number; authTimeoutMs?: number },
) {
  const limit = opts?.limit ?? (Number(process.env.TEAM_PI_TOOL_LOOP_LIMIT) || 3);
  const authTimeoutMs = opts?.authTimeoutMs ?? (Number(process.env.TEAM_PI_TOOL_AUTH_TIMEOUT_MS) || 600_000);
  let lastKey: string | null = null;
  let failStreak = 0;
  const sessionAllow = new Set<string>();
  const oneShot = new Set<string>();
  return { name: "tool-loop-guard", hidden: true, factory: (pi: any) => {
    pi.on("tool_call", async (event: any) => {
      const k = `${event.toolName}:${stableStringify(event.input ?? event.args ?? {})}`;
      if (sessionAllow.has(k)) return;
      if (oneShot.has(k)) { oneShot.delete(k); failStreak = 0; lastKey = k; return; }
      failStreak = lastKey === k ? failStreak + 1 : 1;
      lastKey = k;
      if (failStreak < limit) return;
      // CC-5 频道会话分流：企微里用户看不到授权卡，挂起等人授权会让会话永久 busy——审计行照写（文案不写「挂起等待用户授权」）、
      // tool-loop-blocked 事件照发不动，但不弹卡、不进 pendingAsks，直接停止本次调用（熔断计数照常累加）。
      const channel = isChannelSession(key);
      audit(key, "tool.loop.block", event.toolName, `同一调用连续 ${failStreak} 次，${channel ? "频道会话无法弹卡授权，已直接停止" : "挂起等待用户授权"}`);
      emit({ key, type: "tool-loop-blocked", tool: event.toolName, attempts: failStreak });
      if (channel) return { block: true, reason: CHANNEL_ASK_STOP_HINT };
      const answer = await new Promise<string>((resolve) => {
        const askId = makeAskId("loopguard");
        const argsSummary = (() => { try { return JSON.stringify(event.input ?? event.args ?? {}).slice(0, 200); } catch { return "{}"; } })();
        const question = `工具 ${event.toolName} 的同一调用已连续 ${failStreak} 次失败/被拒——是否继续？`;
        let settled = false;
        const timer = setTimeout(() => { settled = true; resolve("__timeout__"); }, authTimeoutMs); // 超时不删卡：卡保持待答，迟到批准仍写入授权缓存（one-shot/白名单）
        pendingAsks.set(askId, { key, question, options: ["允许重试一次", "本会话放行", "放弃"], resolve: (v: string) => {
          if (settled) {
            // 迟到决策（agent 已收到超时停止）：授权缓存仍生效——一次性/白名单，供 agent 重发时放行
            if (v === "本会话放行") sessionAllow.add(k);
            if (v === "允许重试一次") oneShot.add(k);
            return;
          }
          if (v === "本会话放行") { sessionAllow.add(k); failStreak = 0; lastKey = null; }
          else if (v === "允许重试一次") { failStreak = limit - 1; } // 重试再失败立即再熔断再问（每轮授权都由用户显式给出）
          settled = true;
          resolve(v);
        }, timer });
        emit({ key, type: "ask", id: askId, event: "new", question, options: ["允许重试一次", "本会话放行", "放弃"], detail: argsSummary });
      });
      if (answer === "允许重试一次") { lastKey = k; return; } // 本轮放行；failStreak 已被置 limit-1——再失败立即再熔断再问
      if (answer === "本会话放行") { lastKey = k; return; } // 已入白名单
      return { block: true, reason: answer === "__timeout__"
        ? `同一调用已连续 ${failStreak} 次失败/被拒，等待授权超时已停止。批准卡仍在待确认列表——用户批准后重试同一调用即可继续；再次被拒请直接向用户说明。`
        : `用户放弃了该操作——停止执行，向用户汇报当前状态与已完成的部分。` };
    });
  } };
}

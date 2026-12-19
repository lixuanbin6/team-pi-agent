// extension-ui.ts — PC-1（docs/PLAN-PLUGIN-CAPABILITY.md 任务 4.2）：无界面会话的扩展界面通道
//
// 内核经 SDK 无界面方式建会话（runRole → DefaultResourceLoader(noExtensions:true) → createAgentSession），
// SDK 只在 TUI/RPC 模式做「扩展绑定」——不绑则 ctx.ui 是 noOpUIContext（setStatus/notify 空函数、
// confirm 恒 false）、session_start 等生命周期事件不触发。本文件把绑定与 SDK 半公开接口的依赖集中在此，
// **SDK 升级需回归**（0.84→1.8 曾大改绑定路径；回归闸门 = scripts/run-integration.sh ext-bind）。
//
// 通道映射（对齐现有机制，不新造轮子）：
//   notify           → SSE 总线 plugin-notify 帧（前端 toast）
//   setStatus        → 会话内状态行（pluginStatusOf 查询）+ plugin-status 帧（前端解析 tokens/s 出胶囊）
//   confirm / select → 现有提问卡通道（pendingAsks 表 + ask 帧，与 ask_user / ask-gate 同一往返），90 秒超时
//   其余 TUI 专属面（setWidget/setFooter/editor/custom…）→ 空/回退实现，形状对齐 SDK noOpUIContext，插件不崩
//   onError          → 扩展处理错误不再静默：console + plugin-notify(error) 帧（加载失败可见化的第一步）
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { emit } from "./bus";
import { ekey } from "./history"; // 帧的线标识：与正文帧同口径（含 #seq）
import { pendingAsks, makeAskId, isChannelSession } from "./ask-gate";

const ASK_TIMEOUT_MS = 90_000; // 与 ask_user / ask-gate 同一档（90 秒无人应答即放弃）

// —— 会话状态行：setStatus(key,text) 的最新值按会话留存，同键覆盖；text=undefined 清除 ——
const pluginStatus = new Map<string, Map<string, string>>();
export function pluginStatusOf(key: string): Record<string, string> {
  const m = pluginStatus.get(key);
  return m ? Object.fromEntries(m) : {};
}
export function clearPluginStatus(key: string): void { pluginStatus.delete(key); }

// confirm/select → 提问卡：与 ask_user/ask-gate 共用一张 pendingAsks 表与 ask 帧（UI 无感新增）
// emitKey 与 key 分离：状态/事件帧必须用「带 #seq 的线标识」发出，否则会话线重开后（curSeq>1）UI 按 #N 匹配不上、帧被丢弃（2026-12-11 实测）
function askViaCard(key: string, question: string, options: string[], emitKey = ekey(key)): Promise<string | undefined> {
  // 频道会话（企微）分流：用户看不到提问卡，建卡挂起只会白等 90 秒——直接按未确认返回（confirm=false / select=undefined，与超时语义一致）
  if (isChannelSession(key)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const askId = makeAskId("plugin");
    const expiresAt = Date.now() + ASK_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (pendingAsks.delete(askId)) emit({ key: emitKey, type: "ask", id: askId, event: "expired", expiresAt });
      resolve(undefined); // 超时：confirm 视为拒绝、select 视为未选（与 noOp 语义一致，不静默放行）
    }, ASK_TIMEOUT_MS);
    pendingAsks.set(askId, { key, question, options, resolve: (v: string) => resolve(v), timer });
    emit({ key: emitKey, type: "ask", id: askId, event: "new", question, options, expiresAt });
  });
}

// 每会话一份 uiContext（闭包持有会话 key；形状对齐 SDK ExtensionUIContext，TUI 专属面为空实现）
export function buildExtensionUIContext(key: string) {
  const emitKey = ekey(key); // 帧一律按线标识发出（会话线重开时常量不同，调用方无需也无法传错）
  return {
    select: (title: string, options: string[]) => askViaCard(key, title, options),
    confirm: async (title: string, message: string) =>
      (await askViaCard(key, message ? `${title}\n${message}` : title, ["确认", "取消"])) === "确认",
    input: async () => undefined, // 提问卡暂无自由输入位（PC-1 保持最小；ask_user 的自定义输入卡后续可接）
    notify: (message: string, level?: "info" | "warning" | "error") => {
      emit({ key: emitKey, type: "plugin-notify", message: String(message ?? ""), level: level ?? "info" });
    },
    setStatus: (statusKey: string, text: string | undefined) => {
      const m = pluginStatus.get(key) ?? new Map<string, string>();
      if (text === undefined) m.delete(statusKey); else m.set(statusKey, String(text));
      pluginStatus.set(key, m);
      emit({ key: emitKey, type: "plugin-status", statusKey: String(statusKey), text: text === undefined ? "" : String(text) });
    },
    // 以下为 TUI/RPC 专属面：无界面会话没有对应物，空实现防插件崩（与 SDK noOpUIContext 同形状）
    onTerminalInput: () => () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    // theme：部分插件（pi-token-speed 等）在 setStatus 前会取 theme.fg 上色——给恒等 shim，色码不在网页端有意义
    theme: { fg: (_color: string, text: string) => text } as any,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "UI not available" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
}

// 会话建好后调用一次（runRole 内）：绑定后 session_start 等生命周期事件触发、ctx.ui 到达 kernel 通道。
// mode 取 "rpc"——无终端但有交互语义（pi 对 print 模式另有阉割），扩展侧 ctx.mode==="rpc"、hasUI===true。
// commandContextActions：命令处理器里的会话级动作（ctx.newSession 等）。会话生命周期归 kernel 管，
// 一律诚实拒绝（{cancelled:true}）；waitForIdle 用真身——/plan 类命令执行完要等模型回合结束。
export async function bindSessionExtensions(key: string, session: AgentSession): Promise<void> {
  const emitKey = ekey(key);
  clearPluginStatus(key);
  await session.bindExtensions({
    uiContext: buildExtensionUIContext(key) as any,
    mode: "rpc",
    commandContextActions: {
      waitForIdle: () => session.waitForIdle(),
      newSession: async () => ({ cancelled: true }),
      fork: async () => ({ cancelled: true }),
      navigateTree: async () => ({ cancelled: true }),
      switchSession: async () => ({ cancelled: true }),
      reload: async () => {}, // kernel 管资源装配（resourceLoader 自建）；不做 pi 侧 reload
    },
    onError: (error: any) => {
      // 扩展处理错误可见化：此前 loadErrors 收集后无人消费、失败静默；这里先打通「看得见」
      const path = String(error?.extensionPath ?? "").split("/").pop() ?? "";
      const msg = String(error?.error ?? error?.message ?? error ?? "extension error");
      console.error(`[extensions] key=${key} ${path ? `${path}: ` : ""}${msg}`);
      emit({ key: emitKey, type: "plugin-notify", message: `插件错误：${path ? `${path} ` : ""}${msg}`.slice(0, 300), level: "error" });
    },
  });
}

// ---------- 斜杠命令（PC-1 任务 4.3）----------
// 列表取自 runner.getRegisteredCommands()（非公开路径，与绑定同属「SDK 升级需回归」面）。
// hasArgs：探 getArgumentCompletions("")——返回 null/undefined = 无参补全（TUI 自动补全同判定），报错按未知处理。
export interface ExtCommandInfo { name: string; description?: string; hasArgs: boolean }
export function listExtensionCommands(session: AgentSession): ExtCommandInfo[] {
  const runner = (session as any)?._extensionRunner;
  const cmds = typeof runner?.getRegisteredCommands === "function" ? runner.getRegisteredCommands() : [];
  return (cmds as any[]).map((c) => {
    let hasArgs = false;
    try { const probe = c?.getArgumentCompletions?.(""); hasArgs = probe != null; } catch { hasArgs = false; }
    return { name: String(c?.invocationName ?? c?.name ?? ""), description: c?.description ? String(c.description) : undefined, hasArgs };
  }).filter((c) => c.name);
}

// "/name args..." → {name, args}；非斜杠或裸 "/" 返回 null
export function parseSlash(text: string): { name: string; args: string } | null {
  const t = String(text ?? "").trim();
  if (!t.startsWith("/") || t.length < 2) return null;
  const sp = t.indexOf(" ");
  return sp === -1 ? { name: t.slice(1), args: "" } : { name: t.slice(1, sp), args: t.slice(sp + 1).trim() };
}

// 执行扩展命令：经 session.prompt 派发（pi 原生：命令即时执行、自管模型交互，不占模型上下文输入）。
// 命令不存在返回 false（调用方给人话提示，避免 prompt 把 "/cmd" 当普通文本发给模型）。
export async function runExtensionCommand(session: AgentSession, name: string, args: string): Promise<boolean> {
  const known = listExtensionCommands(session).some((c) => c.name === name);
  if (!known) return false;
  await session.prompt(`/${name}${args ? ` ${args}` : ""}`);
  return true;
}

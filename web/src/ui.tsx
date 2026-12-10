// 共享类型 + 弹层原语（App 与 panels 共用）
import { api, base } from "./api";
import type { Ticket } from "./model";
export type Role = { displayName: string; description?: string; general?: boolean; tools: (string | { name: string; ask?: boolean })[]; cwd: string; readOnly: boolean; model: string; systemPrompt?: string; bashDenylist?: string[] };

export type Task = { name: string; cron: string; role: string; prompt: string; enabled: boolean; once?: boolean; title?: string; assignee?: string; planStart?: string; planEnd?: string; status?: string; nextRunAt?: string | null; lastRun?: { at: string; reply: string; ok: boolean }; history?: { at: string; ok: boolean; reply: string; catchUp?: boolean }[] };
// F3（任务 2.1）：逐次执行记录（GET /schedule/history 返回，页面「最近执行」展开）
export type ExecRecord = { task: string; plannedAt: string; startedAt: string; endedAt: string; ok: boolean; error?: string; catchUp?: boolean };

export type Mcp = { name: string; path: string; enabled: boolean; env?: string; envReady: boolean };

export type Provider = { name: string; hasKey: boolean; baseUrl?: string; api: "openai-completions" | "openai-responses" | "anthropic-messages"; custom?: boolean; models: { id: string; name: string; reasoning: boolean; contextWindow?: number; maxTokens?: number }[]; lastTest?: { at: string; total: number; passed: number; models: { id: string; ok: boolean; ms?: number; error?: string }[] } };
// F3：厂商预设（GET /providers/presets）——新建供应商表单自动填模板
export type ProviderPreset = { name: string; baseUrl: string; api: Provider["api"]; models: string[]; evidence: string };

export type ModelGroup = { provider: string; models: { id: string; name: string; reasoning: boolean; levels: string[]; contextWindow?: number; maxTokens?: number }[] };

export type Workspace = { current: string; list: { name: string; kind: "project" | "agent" }[] };

export type State = { tickets: Record<string, Ticket>; busy?: string[] };

export type Conv = { id: string; role: string; seq: number; project?: string; channel?: string; pinned?: boolean; title?: string; count: number; updatedAt: string; preview: string };


// —— 弹层基座（任务6）：内容节点一律 createElement/textContent（不拼 innerHTML，修复 uiPick 选项 HTML 注入）；
// 全局 Esc 可关、Tab 焦点圈禁不逃逸、关闭后焦点归还触发处；多层叠加时只有最上层响应 Esc/Tab ——
// U2 防丢输入：含输入框的弹窗（uiPrompt / 带搜索的 uiPick）点遮罩不关（opts.lock），ESC 仍关 ——
function modalShell(onClose: () => void, opts?: { lock?: boolean }): { overlay: HTMLDivElement; modal: HTMLDivElement; cleanup: () => void } {
  const prevFocus = document.activeElement as HTMLElement | null;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  const modal = document.createElement("div");
  modal.className = "modal confirm-modal";
  overlay.appendChild(modal);
  const topmost = () => { const all = document.querySelectorAll(".modal-overlay"); return all[all.length - 1] === overlay; };
  const onKey = (e: KeyboardEvent) => {
    if (!topmost()) return;
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
    else if (e.key === "Tab") {
      const els = Array.from(modal.querySelectorAll<HTMLElement>("button, input, select, [tabindex]")).filter((el) => !el.hasAttribute("disabled"));
      if (!els.length) return;
      const first = els[0] as HTMLElement, last = els[els.length - 1] as HTMLElement;
      const cur = document.activeElement;
      if (!cur || !modal.contains(cur) || (!e.shiftKey && cur === last)) { e.preventDefault(); (els.find((el) => el.tagName === "INPUT") ?? first).focus(); }
      else if (e.shiftKey && cur === first) { e.preventDefault(); last.focus(); }
    }
  };
  document.addEventListener("keydown", onKey, true); // capture：先于页面快捷键（R/数字切页）触发，Esc 不会被抢走
  const cleanup = () => { document.removeEventListener("keydown", onKey, true); overlay.remove(); prevFocus?.focus?.(); };
  overlay.addEventListener("click", (e) => { if (e.target === overlay && topmost() && !opts?.lock) onClose(); }); // 点遮罩关（不落在 modal 内就不算）；lock=true 防丢输入不关（ESC 仍关）
  return { overlay, modal, cleanup };
}

function msgEl(message: string): HTMLDivElement {
  const m = document.createElement("div");
  m.className = "confirm-msg";
  m.textContent = message; // textContent：含 <img onerror> 类字符的别名/消息原样显示，不再注入 HTML
  return m;
}

function btn(text: string, className: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.className = className;
  b.textContent = text;
  b.addEventListener("click", onClick);
  return b;
}

export function uiConfirm(message: string, opts?: { danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const { overlay, modal, cleanup } = modalShell(() => done(false));
    function done(v: boolean) { if (settled) return; settled = true; cleanup(); resolve(v); }
    const btns = document.createElement("div");
    btns.className = "confirm-btns";
    btns.append(
      btn("取消", "confirm-cancel", () => done(false)),
      btn(opts?.danger ? "移除" : "确定", opts?.danger ? "confirm-ok danger" : "confirm-ok", () => done(true)),
    );
    modal.append(msgEl(message), btns);
    document.body.appendChild(overlay);
    (btns.querySelector(".confirm-ok") as HTMLElement | null)?.focus();
  });
}

// 深色输入弹层（替代浏览器原生 prompt）

export function uiPrompt(message: string, defaultValue = ""): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const { overlay, modal, cleanup } = modalShell(() => done(null), { lock: true }); // U2：含输入框，点遮罩不关防丢输入
    function done(v: string | null) { if (settled) return; settled = true; cleanup(); resolve(v); }
    const input = document.createElement("input");
    input.className = "confirm-input";
    input.value = defaultValue; // 属性赋值而非 HTML 拼接：引号/尖括号原样进值
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") done(input.value); }); // Esc 由基座统一接管
    const btns = document.createElement("div");
    btns.className = "confirm-btns";
    btns.append(btn("取消", "confirm-cancel", () => done(null)), btn("确定", "confirm-ok", () => done(input.value)));
    modal.append(msgEl(message), input, btns);
    document.body.appendChild(overlay);
    input.focus(); input.select();
  });
}

// 深色选择弹层（替代手敲 prompt——选项来自数据，不让用户背工单号）

export function uiPick(message: string, options: { value: string; label: string }[]): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    // U2：选项多时带搜索输入框——lock 防丢输入；无搜索（≤8 项）保持点遮罩即关
    const { overlay, modal, cleanup } = modalShell(() => done(null), { lock: options.length > 8 });
    function done(v: string | null) { if (settled) return; settled = true; cleanup(); resolve(v); }
    let shown = options;
    const list = document.createElement("div");
    list.className = "confirm-list";
    list.setAttribute("role", "listbox");
    const render = () => {
      list.replaceChildren();
      if (!shown.length) { const none = document.createElement("div"); none.className = "confirm-none"; none.textContent = "无匹配项"; list.appendChild(none); return; }
      for (const o of shown) {
        const b = document.createElement("button");
        b.className = "confirm-opt"; b.type = "button"; b.textContent = o.label; // textContent：别名含 HTML 原样显示（修注入）
        b.addEventListener("click", () => done(o.value));
        list.appendChild(b);
      }
    };
    let search: HTMLInputElement | null = null;
    if (options.length > 8) { // 任务6：选项超过 ~8 个时给搜索过滤
      search = document.createElement("input");
      search.className = "confirm-input confirm-search";
      search.placeholder = `搜索过滤（共 ${options.length} 项）…`;
      search.addEventListener("input", () => {
        const q = search!.value.trim().toLowerCase();
        shown = q ? options.filter((o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q)) : options;
        render();
      });
      search.addEventListener("keydown", (e) => { if (e.key === "ArrowDown") { e.preventDefault(); (list.querySelector("button") as HTMLElement | null)?.focus(); } });
    }
    list.addEventListener("keydown", (e) => { // ↑↓ 在选项间移动焦点（Enter 原生触发点击）
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const opts = Array.from(list.querySelectorAll<HTMLElement>("button.confirm-opt"));
      const i = opts.indexOf(document.activeElement as HTMLElement);
      if (i < 0) return;
      e.preventDefault();
      opts[(i + (e.key === "ArrowDown" ? 1 : opts.length - 1)) % opts.length]?.focus();
    });
    const btns = document.createElement("div");
    btns.className = "confirm-btns";
    btns.append(btn("取消", "confirm-cancel", () => done(null)));
    modal.append(msgEl(message));
    if (search) modal.append(search);
    modal.append(list, btns);
    render();
    document.body.appendChild(overlay);
    (search ?? (list.querySelector("button") as HTMLElement | null))?.focus(); // 点选项即选（原 select+确定 两步收为一步，Esc/遮罩/取消=取消）
  });
}

// 本机目录选择弹层：像 Hermes 的 folder picker——面包屑 + 目录列表，不靠手敲路径

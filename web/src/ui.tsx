// 共享类型 + 弹层原语（App 与 panels 共用）
import { api, base } from "./api";
import type { Ticket } from "./model";
export type Role = { displayName: string; description?: string; general?: boolean; tools: (string | { name: string; ask?: boolean })[]; cwd: string; readOnly: boolean; model: string; systemPrompt?: string; bashDenylist?: string[] };

export type Task = { name: string; cron: string; role: string; prompt: string; enabled: boolean; title?: string; assignee?: string; planStart?: string; planEnd?: string; status?: string; lastRun?: { at: string; reply: string; ok: boolean } };

export type Mcp = { name: string; path: string; enabled: boolean; env?: string; envReady: boolean };

export type Provider = { name: string; hasKey: boolean; baseUrl?: string; api: "openai-completions" | "openai-responses" | "anthropic-messages"; custom?: boolean; models: { id: string; name: string; reasoning: boolean; contextWindow?: number; maxTokens?: number }[] };

export type ModelGroup = { provider: string; models: { id: string; name: string; reasoning: boolean; levels: string[]; contextWindow?: number; maxTokens?: number }[] };

export type Workspace = { current: string; list: { name: string; kind: "project" | "agent" }[] };

export type State = { tickets: Record<string, Ticket>; busy?: string[] };

export type Conv = { id: string; role: string; seq: number; project?: string; channel?: string; pinned?: boolean; title?: string; count: number; updatedAt: string; preview: string };


export function uiConfirm(message: string, opts?: { danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal confirm-modal"><div class="confirm-msg">${message}</div>
      <div class="confirm-btns"><button class="confirm-cancel">取消</button><button class="confirm-ok ${opts?.danger ? "danger" : ""}">${opts?.danger ? "移除" : "确定"}</button></div></div>`;
    const done = (v: boolean) => { overlay.remove(); resolve(v); };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(false); });
    overlay.querySelector(".confirm-cancel")!.addEventListener("click", () => done(false));
    overlay.querySelector(".confirm-ok")!.addEventListener("click", () => done(true));
    document.body.appendChild(overlay);
    (overlay.querySelector(".confirm-ok") as HTMLButtonElement).focus();
  });
}

// 深色输入弹层（替代浏览器原生 prompt）

export function uiPrompt(message: string, defaultValue = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal confirm-modal"><div class="confirm-msg">${message}</div>
      <input class="confirm-input" value="${defaultValue.replace(/"/g, "&quot;")}"/>
      <div class="confirm-btns"><button class="confirm-cancel">取消</button><button class="confirm-ok">确定</button></div></div>`;
    const done = (v: string | null) => { overlay.remove(); resolve(v); };
    const input = overlay.querySelector(".confirm-input") as HTMLInputElement;
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(null); });
    overlay.querySelector(".confirm-cancel")!.addEventListener("click", () => done(null));
    overlay.querySelector(".confirm-ok")!.addEventListener("click", () => done(input.value));
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") done(input.value); if (e.key === "Escape") done(null); });
    document.body.appendChild(overlay);
    input.focus(); input.select();
  });
}

// 深色选择弹层（替代手敲 prompt——选项来自数据，不让用户背工单号）

export function uiPick(message: string, options: { value: string; label: string }[]): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `<div class="modal confirm-modal"><div class="confirm-msg">${message}</div>
      <select class="confirm-input">${options.map((o) => `<option value="${o.value}">${o.label}</option>`).join("")}</select>
      <div class="confirm-btns"><button class="confirm-cancel">取消</button><button class="confirm-ok">确定</button></div></div>`;
    const done = (v: string | null) => { overlay.remove(); resolve(v); };
    const sel = overlay.querySelector("select") as HTMLSelectElement;
    overlay.addEventListener("click", (e) => { if (e.target === overlay) done(null); });
    overlay.querySelector(".confirm-cancel")!.addEventListener("click", () => done(null));
    overlay.querySelector(".confirm-ok")!.addEventListener("click", () => done(sel.value));
    document.body.appendChild(overlay);
    (overlay.querySelector(".confirm-ok") as HTMLButtonElement).focus();
  });
}

// 本机目录选择弹层：像 Hermes 的 folder picker——面包屑 + 目录列表，不靠手敲路径

// preload.ts — 桥层：contextBridge 暴露客户端能力 + WebView fetch 全局注入 desk 标识（对话即任务包）
//   注入头 x-desk-runner: <runnerId> —— 中心 /prompt 见到此头不再跑中心循环，而是把消息组成
//   task-package 派回发起对话的这台机器（对话在哪发生，循环就在哪跑）。
import { contextBridge, ipcRenderer } from "electron";

// ---------- WebView fetch 全局注入（在页面 JS 之前执行）----------
// 看板（中心 /ui/）在 WebView 里运行，其 api() 调用经此处包装：带 x-desk-runner 头。
// runnerId 经桥从主进程取（注册后缓存；未注册时不注入——纯浏览器等价行为）。
let deskRunnerId = "";
ipcRenderer.on("desk:runner-id", (_e, id: string) => { deskRunnerId = String(id ?? ""); });
ipcRenderer.invoke("desk:getRunnerId").then((id) => { deskRunnerId = String(id ?? ""); }).catch(() => {});

try {
  const origFetch = window.fetch.bind(window);
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (!deskRunnerId) return origFetch(input, init);
    try {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!/\/prompt(\?|$)/.test(url)) return origFetch(input, init); // 只拦对话入口，其余原样
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set("x-desk-runner", deskRunnerId);
      if (init?.body) return origFetch(url, { ...init, headers });
      if (input instanceof Request) return origFetch(new Request(input, { headers }));
      return origFetch(input, { ...init, headers });
    } catch { return origFetch(input, init); }
  }) as typeof window.fetch;
} catch { /* 注入失败=行为退回纯浏览器——不影响功能 */ }

contextBridge.exposeInMainWorld("desk", {
  getState: () => ipcRenderer.invoke("desk:getState"),
  connect: (cfg: { center: string; name?: string; password?: string; token?: string }) => ipcRenderer.invoke("desk:connect", cfg),
  openBoard: () => ipcRenderer.invoke("desk:openBoard"),
  onState: (cb: (s: unknown) => void) => { ipcRenderer.on("desk:state", (_e, s) => cb(s)); },
  getVersion: () => ipcRenderer.invoke("desk:getVersion"),
  checkUpdate: () => ipcRenderer.invoke("desk:checkUpdate"),
  getManifest: () => ipcRenderer.invoke("desk:getManifest"),
  downloadFile: (url: string) => ipcRenderer.invoke("desk:downloadFile", url),
  browseLocal: (dir?: string) => ipcRenderer.invoke("desk:browseLocal", dir),
  createProjectDir: (input: { name: string; localPath?: string }) => ipcRenderer.invoke("desk:createProjectDir", input),
  getModelKey: () => ipcRenderer.invoke("desk:getModelKey"),
  setModelKey: (key: string) => ipcRenderer.invoke("desk:setModelKey", key),
  runLocalTask: (input: { instruction: string; worktree?: string }) => ipcRenderer.invoke("desk:runLocalTask", input),
  onProgress: (cb: (m: string) => void) => { ipcRenderer.on("task:progress", (_e, m) => cb(m)); },
  onUiCommand: (cb: (cmd: string) => void) => { ipcRenderer.on("desk:ui-command", (_e, c) => cb(c)); },
  prepareProject: (name: string) => ipcRenderer.invoke("desk:prepareProject", name),
  listProjects: () => ipcRenderer.invoke("desk:listProjects"),
});

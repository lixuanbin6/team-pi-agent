// preload.ts — 安全桥：渲染进程只拿状态与三个动作（contextIsolation 下白名单暴露）
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("desk", {
  getState: () => ipcRenderer.invoke("desk:getState"),
  connect: (cfg: { center: string; name?: string; password?: string; token?: string }) => ipcRenderer.invoke("desk:connect", cfg),
  openBoard: () => ipcRenderer.invoke("desk:openBoard"),
  onState: (cb: (s: unknown) => void) => { ipcRenderer.on("desk:state", (_e, s) => cb(s)); },
});

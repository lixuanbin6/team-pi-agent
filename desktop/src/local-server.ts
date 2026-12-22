// local-server.ts — Pi Desk 本地优先层（D-4 架构升级）：127.0.0.1 同构镜像 = 静态看板 + 缓存读（0ms）+ 写转发 + SSE 透传。
//   看板代码零改动：WebView 加载 http://127.0.0.1:<port>/ui/（与云端同构），api() 的读全部命中本地缓存，
//   写（提单/审批/推进）即时转发中心（中心唯一真相源）；SSE 从中心透传给看板（实时推送不轮询）。
import * as http from "node:http";
import * as path from "node:path";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";

export interface LocalServerHandle { port: number; close: () => void; refreshNow: () => void }

export function startLocalServer(opts: {
  centerUrl: string; token: string; uiDir: string;
  onLog?: (m: string) => void;
}): LocalServerHandle {
  const { centerUrl, token, uiDir } = opts;
  const log = opts.onLog ?? (() => {});
  // 缓存白名单：读密集的 GET（0ms 本地命中），后台轮询 + SSE 触发节流刷新
  const CACHE_PATHS = ["/state", "/workspaces", "/roles", "/capabilities"];
  const cache = new Map<string, { body: string; at: number }>();
  const CACHE_TTL = 4000; // 4s 兜底轮询窗口（SSE 事件触发即时刷新）
  let cacheStateAt = 0;
  async function refreshCache(p: string): Promise<void> {
    try {
      const res = await fetch(`${centerUrl}${p}`, { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      cache.set(p, { body: await res.text(), at: Date.now() });
    } catch { /* 离线保留旧快照 */ }
  }
  async function refreshAll(): Promise<void> {
    await Promise.all(CACHE_PATHS.map((p) => refreshCache(p)));
    cacheStateAt = Date.now();
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const authHeaders = { authorization: `Bearer ${token}` };
    try {
      // ---- SSE 透传（/events：中心推送直通看板）----
      if (p === "/events") {
        const ac = new AbortController();
        res.on("close", () => ac.abort());
        const upstream = await fetch(`${centerUrl}/events?token=${encodeURIComponent(token)}`, { signal: ac.signal });
        res.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") ?? "text/event-stream",
          "cache-control": "no-cache",
        });
        const reader = upstream.body!.getReader();
        void (async () => {
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              res.write(value);
              // 事件流顺带喂缓存：state 类事件触发后台刷新（节流 500ms）
              if (cacheStateAt + 500 < Date.now()) void refreshAll();
            }
          } catch { /* 断连静默 */ }
        })();
        return;
      }
      // ---- 本机直连端点（D-4 正确实现）：数据源就在本机，绝不出网绕圈 ----
      // 目录浏览：readdirSync 直读（1ms 级），响应与中心 /projects/browse 同形（看板零改动）
      if (p === "/local/browse") {
        const raw = url.searchParams.get("path") || "~";
        const dir = raw === "~" ? homedir() : raw.startsWith("~/") ? path.join(homedir(), raw.slice(2)) : raw;
        try {
          const dirents = readdirSync(dir, { withFileTypes: true });
          const entries = dirents
            .filter((d) => d.isDirectory())
            .map((d) => ({ dir: true, name: d.name }))
            .sort((a, b) => a.name.localeCompare(b.name));
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ ok: true, path: dir, entries }));
        } catch (e) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `目录不可读：${(e as Error).message}` }));
        }
        return;
      }
      // 建项目目录：本地直接 mkdir + workspace.json（不再经中心下发确认卡——本机操作本机可见，无需二次确认）
      if (p === "/local/create-project-dir" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { name?: string; localPath?: string };
        const name = String(body.name ?? "").trim();
        if (!/^[a-zA-Z0-9][\w.-]*$/.test(name)) { res.writeHead(400, { "content-type": "application/json" }); res.end(JSON.stringify({ error: "项目名非法" })); return; }
        const dir = (body.localPath ?? "").trim() || path.join(homedir(), "pi-projects", name);
        try {
          mkdirSync(dir, { recursive: true });
          const ws = JSON.stringify({ name, mode: "runner", ...( (body.localPath ?? "").trim() ? { localPath: dir } : {} ) }, null, 2);
          writeFileSync(path.join(dir, "workspace.json"), ws);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, dir, workspace: path.join(dir, "workspace.json") }));
        } catch (e) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: (e as Error).message }));
        }
        return;
      }
      // ---- 读缓存（0ms）：看板主数据源（/state /workspaces /roles /capabilities）----
      if (CACHE_PATHS.includes(p)) {
        const hit = cache.get(p);
        if (!hit) await refreshCache(p);
        const body = cache.get(p)?.body ?? "{}";
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(body);
        return;
      }
      // ---- 静态看板（同构 /ui/*）----
      if (p === "/ui" || p.startsWith("/ui/")) {
        const rel = p === "/ui" ? "index.html" : p.slice("/ui/".length);
        const file = path.join(uiDir, rel === "" ? "index.html" : rel);
        try {
          const data = require("node:fs").readFileSync(file);
          const ext = path.extname(file);
          const mime = ext === ".html" ? "text/html" : ext === ".js" ? "text/javascript" : ext === ".css" ? "text/css" : "application/octet-stream";
          res.writeHead(200, { "content-type": `${mime}; charset=utf-8` });
          res.end(data);
        } catch {
          res.writeHead(404); res.end("not found");
        }
        return;
      }
      // ---- 其余：写操作/其他读 → 转发中心（带 token）----
      const body = await new Promise<Buffer | undefined>((resolve) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => resolve(chunks.length ? Buffer.concat(chunks) : undefined));
        req.on("error", () => resolve(undefined));
      });
      const upstream = await fetch(centerUrl + (p + url.search), {
        method: req.method,
        headers: { ...Object.fromEntries(Object.entries(req.headers).filter(([k]) => !["host", "content-length"].includes(k))), ...authHeaders },
        body,
      });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (e) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `本地网关：${(e as Error).message}` }));
    }
  });

  // ---- 后台同步：启动即拉全量 + 每 4s 兜底轮询 + SSE 事件触发节流刷新 ----
  void refreshAll();
  const poll = setInterval(() => void refreshAll(), 4000);

  // 监听 127.0.0.1 随机端口（0 = 系统分配）
  server.listen(0, "127.0.0.1", () => {
    const port = (server.address() as { port: number }).port;
    log(`[pi-desk] 本地服务 http://127.0.0.1:${port}/ui/（缓存读 0ms · 写转发 · SSE 透传）`);
    (server as unknown as { _port: number })._port = port;
  });

  return {
    get port() { return (server as unknown as { _port: number })._port ?? 0; },
    close: () => { clearInterval(poll); server.close(); },
    refreshNow: () => void refreshAll(),
  } as LocalServerHandle;
}

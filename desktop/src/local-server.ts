// local-server.ts — Pi Desk 本地优先层（D-4 架构升级）：127.0.0.1 同构镜像 = 静态看板 + 缓存读（0ms）+ 写转发 + SSE 透传。
//   看板代码零改动：WebView 加载 http://127.0.0.1:<port>/ui/（与云端同构），api() 的读全部命中本地缓存，
//   写（提单/审批/推进）即时转发中心（中心唯一真相源）；SSE 从中心透传给看板（实时推送不轮询）。
import * as http from "node:http";
import * as path from "node:path";

export interface LocalServerHandle { port: number; close: () => void; refreshNow: () => void }

export function startLocalServer(opts: {
  centerUrl: string; token: string; uiDir: string;
  onLog?: (m: string) => void;
}): LocalServerHandle {
  const { centerUrl, token, uiDir } = opts;
  const log = opts.onLog ?? (() => {});
  let cacheState = "{}";          // /state 快照（后台轮询刷新）
  let cacheStateAt = 0;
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
              if (cacheStateAt + 500 < Date.now()) void refreshState();
            }
          } catch { /* 断连静默 */ }
        })();
        return;
      }
      // ---- 读缓存（0ms）：/state 是看板主数据源 ----
      if (p === "/state") {
        if (!cacheStateAt) await refreshState();
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(cacheState);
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

  // ---- 后台同步：/state 全量快照（启动即拉 + 每 5s 兜底轮询 + SSE 事件触发节流刷新）----
  async function refreshState(): Promise<void> {
    try {
      const res = await fetch(`${centerUrl}/state`, { headers: { authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      cacheState = await res.text();
      cacheStateAt = Date.now();
    } catch { /* 离线：保留上次快照（offline-first——看板照常渲染旧数据） */ }
  }
  void refreshState();
  const poll = setInterval(() => void refreshState(), 5000);

  // 监听 127.0.0.1 随机端口（0 = 系统分配）
  server.listen(0, "127.0.0.1", () => {
    const port = (server.address() as { port: number }).port;
    log(`[pi-desk] 本地服务 http://127.0.0.1:${port}/ui/（缓存读 0ms · 写转发 · SSE 透传）`);
    (server as unknown as { _port: number })._port = port;
  });

  return {
    get port() { return (server as unknown as { _port: number })._port ?? 0; },
    close: () => { clearInterval(poll); server.close(); },
    refreshNow: () => void refreshState(),
  } as LocalServerHandle;
}

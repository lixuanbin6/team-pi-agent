#!/usr/bin/env bun
// zai-proxy.ts — 智谱 API 本机转发代理（家里宽带 IP 出站，绕开云服务器数据中心 IP 被智谱限流）
// 用法：bun zai-proxy.ts [listenPort]  （缺省 9801）
// 云端经 SSH -R 隧道访问：kernel baseUrl = http://127.0.0.1:<tunnelPort>/api/coding/paas/v4
const LISTEN = Number(process.argv[2] ?? 9801);
const UPSTREAM = "https://api.z.ai";

Bun.serve({
  port: LISTEN,
  hostname: "127.0.0.1",
  async fetch(req) {
    const inbound = new URL(req.url);
    const upstream = UPSTREAM + inbound.pathname + inbound.search;
    const headers = new Headers(req.headers);
    headers.delete("host");
    headers.delete("content-length");
    try {
      const res = await fetch(upstream, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
      });
      const out = new Headers(res.headers);
      out.delete("content-encoding"); // bun fetch 已解压
      out.delete("content-length");
      out.delete("transfer-encoding");
      return new Response(res.body, { status: res.status, headers: out });
    } catch (e) {
      return Response.json({ proxyError: (e as Error).message }, { status: 502 });
    }
  },
});
console.log(`[zai-proxy] 127.0.0.1:${LISTEN} → ${UPSTREAM}`);

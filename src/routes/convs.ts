// convs.ts — v11 独立会话路由（5 条；/history /prompt /queue /stop 复用，id 传 c- 会话号）。
// 删除语义（2026-12-14）：c-* 与 wecom:* 都可删——列表本来就把 wecom:* 展示出来，删除却只认 c- 导致 UI 报 400（实测错配）。
// wecom:* 额外两件事：销毁内存会话（否则历史文件删了、内存旧上下文仍在，下一条消息等于没删）+ 落审计（删的是别的用户在频道里的会话，操作留痕）。
import type { RouteTable } from "./types";
import { getConv, isConvId, createConv, listConvs, patchConv, trashConv } from "../core/conv-store";
import { auditHere } from "../core/audit";
import { disposeSessionsByPrefix } from "../core/agent";

export const convsRoutes = (deps?: { disposeByPrefix?: (prefix: string) => number }): RouteTable => {
  const disposeByPrefix = deps?.disposeByPrefix ?? disposeSessionsByPrefix; // 测试注入点
  return {
  "GET /convs": (req) => {
    const u = new URL(req.url);
    const id = u.searchParams.get("id");
    if (id) {
      if (!isConvId(id)) return Response.json({ error: "非会话 id（c- 前缀）" }, { status: 400 });
      const c = getConv(id);
      return c ? Response.json(c) : Response.json({ error: `会话 ${id} 不存在` }, { status: 404 });
    }
    return Response.json(listConvs());
  },
  "POST /convs": async (req) => {
    try {
      const { role, project } = await req.json().catch(() => ({}));
      if (!role) return Response.json({ error: "role 必填" }, { status: 400 });
      return Response.json(createConv(String(role), project ? String(project) : undefined));
    } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
  },
  "PATCH /convs": async (req) => {
    try {
      const { id, title, pinned, role, project } = await req.json();
      if (!isConvId(id)) return Response.json({ error: "id 必填（c- 前缀）" }, { status: 400 });
      return Response.json(patchConv(id, {
        ...(title !== undefined ? { title: String(title) } : {}),
        ...(pinned !== undefined ? { pinned: Boolean(pinned) } : {}),
        ...(role !== undefined ? { role: String(role) } : {}),
        ...(project !== undefined ? { project: String(project) } : {}), // ""=清除，跟随当前工作区
      }));
    } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
  },
  "DELETE /convs": async (req) => {
    try {
      const { id } = await req.json();
      if (typeof id !== "string" || !id.trim()) return Response.json({ error: "id 必填" }, { status: 400 });
      // 可删除范围 = 会话表里实际存在的两类：c-* 独立会话与 wecom:* 频道会话（列表同源，删得着才展示）
      if (!isConvId(id) && !id.startsWith("wecom:")) return Response.json({ error: "id 必填（c- 或 wecom: 前缀）" }, { status: 400 });
      if (!getConv(id)) return Response.json({ error: `会话 ${id} 不存在` }, { status: 404 });
      if (id.startsWith("wecom:")) {
        const killed = disposeByPrefix(`${id}:`); // 内存会话一并销毁（含角色/线变体）：否则历史文件删了、内存旧上下文仍在，该用户下一条消息等于没删
        auditHere("convs.delete-channel", id, `删除企微频道会话（历史移入回收站；销毁内存会话 ${killed} 条；该用户下一条消息将开启新会话）`);
      }
      return Response.json(trashConv(id));
    } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
  },
};
};

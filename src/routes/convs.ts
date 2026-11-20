// convs.ts — v11 独立会话路由（5 条；/history /prompt /queue /stop 复用，id 传 c- 会话号）
import { isConvId, createConv, listConvs, patchConv, trashConv, getConv } from "../core/conv-store";
import type { RouteTable } from "./types";

export const convsRoutes = (): RouteTable => ({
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
      if (!isConvId(id)) return Response.json({ error: "id 必填（c- 前缀）" }, { status: 400 });
      return Response.json(trashConv(id));
    } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
  },
});

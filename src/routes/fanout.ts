// fanout.ts — POST /fanout 拆并发子任务；GET /fanout 看进度/列表
import { fanout, fanoutStatus, fanoutList, type FanoutOpts } from "../core/fanout";
import type { RouteTable } from "./types";

export const fanoutRoutes = (): RouteTable => ({
  "POST /fanout": async (req) => {
    try {
      const body = await req.json() as FanoutOpts;
      return Response.json(await fanout(body));
    } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
  },
  "GET /fanout": (req) => {
    try {
      const u = new URL(req.url);
      const parent = u.searchParams.get("parent");
      if (parent) return Response.json(fanoutStatus(parent));
      return Response.json(fanoutList());
    } catch (e: any) { return Response.json({ error: e.message }, { status: 404 }); }
  },
});

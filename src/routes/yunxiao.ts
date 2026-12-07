// yunxiao.ts — P0-b 写路由·云效域（children/yxsync/discard/confirm）
// 纯移动自 kernel.ts routes 表；kernel 状态（SSE 总线/子项缓存/状态回写）经 deps 注入
import type { RouteTable } from "./types";
import { WF_ROOT } from "../core/paths";
import { getCurrentWorkspace } from "../core/workspace";
import { isYunxiaoTicketId, resolveYunxiaoConfig, yunxiaoApiBase, yunxiaoSearchUrl, yunxiaoWorkitemUrl } from "../yunxiao-team";

export interface YunxiaoDeps {
  emit: (event: object) => void;
  yxChildCache: Map<string, { at: number; items: { serial: string; subject: string; status: string; assignee: string; url: string }[] }>;
  syncYunxiaoStatus: (id: string, statusName: string) => Promise<{ ok: boolean; message: string }>;
  /** 按 id 取本地工单（children 接口手里只有编号，要先找到它属于哪个工作区） */
  ticketOf: (id: string) => { project?: string } | undefined;
}

export const yunxiaoRoutes = (d: YunxiaoDeps): RouteTable => ({
"GET /yunxiao/children": async (req) => {
  const serial = new URL(req.url).searchParams.get("id") ?? "";
  if (!isYunxiaoTicketId(serial)) return Response.json({ items: [] });
  // 按工单所属工作区解析空间（不看进程级 env：那由最后建会话的工作区决定，多工作区会串）。
  // searchUrl 不进缓存：它取决于解析结果，而缓存键只有编号。
  const yx = resolveYunxiaoConfig(d.ticketOf(serial)?.project, getCurrentWorkspace, WF_ROOT);
  const searchUrl = yunxiaoSearchUrl(yx.spaceId, serial);
  const cached = d.yxChildCache.get(serial);
  if (cached && Date.now() - cached.at < 5 * 60_000) return Response.json({ items: cached.items, searchUrl });
  const tok = process.env.YUNXIAO_ACCESS_TOKEN ?? "";
  const space = yx.spaceId;
  const H = { "x-yunxiao-token": tok, "content-type": "application/json" };
  const base = yunxiaoApiBase(yx.orgId);
  const cond = (sn: string) => JSON.stringify({ conditionGroups: [[{ className: "string", fieldIdentifier: "serialNumber", format: "input", operator: "CONTAINS", toValue: null, value: [sn] }]] });
  try {
    // 全局搜索定位工单：需求在 Req，开发/子任务在 Task——逐类试（分类型循环会 400 只对 relationRecords 成立）
    let parentId = "";
    for (const cat of ["Req", "Task"]) {
      const r: any = await (await fetch(`${base}/workitems:search`, { method: "POST", headers: H, body: JSON.stringify({ spaceId: space, category: cat, conditions: cond(serial) }) })).json();
      const found: any[] = Array.isArray(r) ? r : (r.workitems ?? r.items ?? []);
      parentId = found.find((x: any) => x.serialNumber === serial)?.id ?? "";
      if (parentId) break;
    }
    if (!parentId) return Response.json({ items: [], searchUrl });
    // ponytail: drill=1（子项下钻）只认 SUB——PARENT 会把爹当儿子带回来
    const relTypes = new URL(req.url).searchParams.has("drill") ? ["SUB"] : ["SUB", "PARENT", "ASSOCIATED"];
    const kids: Record<string, unknown>[] = [];
    for (const rt of relTypes) {
      const rels: any[] = await (await fetch(`${base}/workitems/${parentId}/relationRecords?relationType=${rt}`, { headers: H })).json();
      for (const rel of rels ?? []) {
        if (rel.resourceId === parentId || kids.some((k: any) => k._id === rel.resourceId)) continue;
        const w: any = await (await fetch(`${base}/workitems/${rel.resourceId}`, { headers: H })).json().then((x) => x?.workitem ?? x).catch(() => null);
        if (!w?.serialNumber) continue;
        kids.push({ _id: w.id, serial: w.serialNumber, subject: w.subject, status: w.status?.displayName ?? "", assignee: w.assignedTo?.name ?? "", url: yunxiaoWorkitemUrl(space, String(w.id)) });
      }
      if (kids.length) break; // SUB 命中即子项，不再兜底
    }
    const items = kids.map(({ _id, ...rest }) => rest);
    d.yxChildCache.set(serial, { at: Date.now(), items: items as any }); // ponytail: kids 展开类型宽于缓存声明（存量基线行为）
    return Response.json({ items, searchUrl });
  } catch (e: any) { return Response.json({ items: [], searchUrl, error: e.message }); }
},
// ponytail: 云效状态镜像回写端点——UI 下拉变更时调；同步 REST 回写云效（状态流转低风险，不走写闸门）
"POST /meta/yxsync": async (req) => {
  const { id, yxStatus } = await req.json();
  if (!id || !yxStatus) return Response.json({ error: "id 与 yxStatus 必填" }, { status: 400 });
  const r = await d.syncYunxiaoStatus(id, String(yxStatus));
  return Response.json(r, { status: r.ok ? 200 : 400 });
},
    "POST /yunxiao/discard": () => { delete process.env.YUNXIAO_WRITE_DRAFT; d.emit({ type: "yunxiao-draft", pending: false }); return Response.json({ ok: true }); },
    "POST /yunxiao/confirm": async (req) => {
      const { ok } = await req.json().catch(() => ({ ok: false }));
      if (!ok || !process.env.YUNXIAO_WRITE_DRAFT) return Response.json({ issued: false });
      delete process.env.YUNXIAO_WRITE_DRAFT;
      process.env.YUNXIAO_TOKEN_UNTIL = String(Date.now() + 10 * 60_000);
      d.emit({ type: "yunxiao-draft", pending: false });
      return Response.json({ issued: true, expiresInSec: 600 });
    },
});

// types.ts — 路由域公共类型（P0 拆分：路由文件不 import kernel，可变状态经 deps 注入防环）
export type Handler = (req: Request) => Promise<Response> | Response;
export type RouteTable = Record<string, Handler>;

// ---------- 动态参数路由（G7：GET /mcp/servers/:name/tools；路由表是精确键匹配，参数经 WeakMap 传递） ----------
const routeParams = new WeakMap<Request, Record<string, string>>();
/** kernel 解析出路径参数后挂到请求上（同一 Request 对象直通 handler，无克隆） */
export function withRouteParam(req: Request, key: string, value: string): Request {
  routeParams.set(req, { ...routeParams.get(req), [key]: value });
  return req;
}
/** handler 内取路径参数；非参数路由返回空串 */
export function routeParam(req: Request, key: string): string {
  return routeParams.get(req)?.[key] ?? "";
}

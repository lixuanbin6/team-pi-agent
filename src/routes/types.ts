// types.ts — 路由域公共类型（P0 拆分：路由文件不 import kernel，可变状态经 deps 注入防环）
export type Handler = (req: Request) => Promise<Response> | Response;
export type RouteTable = Record<string, Handler>;

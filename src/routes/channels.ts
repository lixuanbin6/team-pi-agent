// channels.ts — CU-2 频道域路由（读写 + 状态灯数据源 + 测试发送 + 单频道启停）。
// GET /channels 读侧在 meta.ts（只读元数据域）；本文件是动作面。旧路由名保留兼容别名（旧 UI/桌面壳平滑过渡）。
import { saveChannels, toggleChannel } from "../core/channels";
import { channelStatuses, pushToChannel } from "../channels/manager";
import type { RouteTable } from "./types";

export const channelsRoutes = (): RouteTable => ({
  "POST /channels/save": (req) => saveChannels(req),
  "POST /wecom-channels/save": (req) => saveChannels(req), // 兼容别名：dist 里旧面板/桌面壳仍打旧地址
  // 状态灯数据源：Adapter 四态回调 → manager statuses 表 → 这里轮询下发（相比接 SSE 总线侵入更小：
  // 不动 /events 帧结构与前端事件管线，面板 3s 轮询一次足够人眼可读）
  "GET /channels/status": () => Response.json({ statuses: channelStatuses() }),
  "POST /channels/test-send": async (req) => {
    try {
      const { name, chatId, text } = await req.json();
      if (!name || !chatId || !text) return Response.json({ error: "name/chatId/text 必填" }, { status: 400 });
      await pushToChannel(String(name), String(chatId), String(text)); // 不在线/不存在的频道此处抛错
      return Response.json({ ok: true });
    } catch (e: any) { return Response.json({ error: e.message }, { status: 400 }); }
  },
  "POST /channels/toggle": (req) => toggleChannel(req),
});

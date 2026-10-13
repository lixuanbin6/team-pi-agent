// mem0 记忆检索扩展：角色会话中查项目记忆（kernel 启动时已注入 6 条，此工具供会话中主动深查）。
// 配置经环境注入（kernel 拼 MEM0_SEARCH_CONFIG：url+scope）；未配置时静默跳过——记忆未启用的项目零影响。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TIMEOUT_MS = 5000;

interface MemCfg { url: string; scope: string }

const cfg = (): MemCfg | null => {
  try { return JSON.parse(process.env.MEM0_SEARCH_CONFIG ?? ""); } catch { return null; }
};

export default function mem0Search(pi: ExtensionAPI) {
  const c = cfg();
  if (!c) return; // 未配记忆 → 不注册工具

  pi.registerTool({
    name: "mem0_search",
    label: "查项目记忆",
    description: "检索本项目持久记忆（团队约定/纠偏/环境要点）。需要确认规范、找之前踩过的坑时用，每次任务最多查 2 次。不要用它替代读代码或工单内容。",
    parameters: Type.Object({
      query: Type.String({ description: "检索词（如：测试参数 nacos、分页规范）" }),
    }),
    execute: async (_id, params) => {
      try {
        const r = await fetch(`${c.url}/search`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: params.query, filters: { user_id: c.scope }, limit: 6 }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const j: any = await r.json();
        const hits = (j?.results ?? []).map((x: any) => `- ${String(x.memory ?? "").slice(0, 200)}`);
        return { content: [{ type: "text", text: hits.length ? hits.join("\n") : "（无相关记忆）" }] };
      } catch (e: any) {
        return { content: [{ type: "text", text: `记忆服务不可达：${e.message ?? e}` }] };
      }
    },
  });
}

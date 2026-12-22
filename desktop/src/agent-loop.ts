// agent-loop.ts — D-5 客户端本地 agent 循环：个人 key 直连智谱（不走中心——数据中心 IP 被限流），
//   本机 7 工具 tool-calling 多轮执行。v1 范围：纯本机编码回合（云效等公网工具仍走中心循环）。
//   循环纪律：最多 15 轮防失控；每轮工具结果截断复用 executeTool 的 truncateOutput。
import { executeTool, expandTilde } from "../../runner-client/agent";
import type { AgentEnv } from "../../runner-client/agent";
import { homedir } from "node:os";

const MAX_ROUNDS = 15;
const API_BASE = "https://api.z.ai/api/coding/paas/v4";

// 工具 schema（OpenAI 风格 tools——智谱兼容；executeTool 是唯一执行体）
const TOOLS = [
  { type: "function", function: { name: "ls", description: "列出目录条目", parameters: { type: "object", properties: { path: { type: "string", description: "目录路径（支持 ~）" } } } } },
  { type: "function", function: { name: "read", description: "读取文件内容", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "grep", description: "内容搜索（-rn 递归行号）", parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, ignoreCase: { type: "boolean" } }, required: ["pattern"] } } },
  { type: "function", function: { name: "find", description: "按文件名 glob 找文件", parameters: { type: "object", properties: { glob: { type: "string" }, path: { type: "string" } }, required: ["glob"] } } },
  { type: "function", function: { name: "bash", description: "执行 shell 命令（构建/测试/git 等；禁止 rm -rf / force push）", parameters: { type: "object", properties: { command: { type: "string" }, timeoutMs: { type: "number" } }, required: ["command"] } } },
  { type: "function", function: { name: "write", description: "写文件（整文件覆盖）", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
  { type: "function", function: { name: "edit", description: "精确文本替换（oldText 恰好出现一次）", parameters: { type: "object", properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } }, required: ["path", "oldText", "newText"] } } },
];

export interface LocalTaskResult { ok: boolean; summary: string; rounds: number }

export async function runLocalTask(input: {
  apiKey: string; instruction: string; worktree?: string; model?: string;
  onProgress?: (msg: string) => void;
}): Promise<LocalTaskResult> {
  const say = input.onProgress ?? (() => {});
  const env: AgentEnv = { ...process.env, ...(input.worktree ? { AGENT_CWD: input.worktree } : {}) };
  const cwd = input.worktree ? expandTilde(input.worktree) : homedir();

  const messages: { role: string; content: string | null; tool_calls?: any[]; tool_call_id?: string; name?: string }[] = [
    {
      role: "system",
      content: `你是团队开发智能体的本机执行器。当前工作目录：${cwd}。按用户指令完成开发任务，工具优先（ls/read/grep 先理解再动手）。完成后用一句话总结做了什么。`,
    },
    { role: "user", content: input.instruction },
  ];

  let rounds = 0;
  for (; rounds < MAX_ROUNDS; rounds++) {
    // 模型调用重试：智谱 1305 时段性过载是常态（本机/云端 alike）——指数退避重试覆盖分钟级窗口，
    // 不重试则任务必失败（「不卡流程」的底线：暂时性故障重试，确定性故障立即失败）。
    let res: Response | null = null;
    let resText = "";
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) {
        const wait = 20_000 * attempt;
        say(`模型过载/网络异常，${wait / 1000}s 后第 ${attempt + 1}/6 次重试…`);
        await new Promise((r) => setTimeout(r, wait));
      }
      let r: Response;
      try {
        r = await fetch(`${API_BASE}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${input.apiKey}` },
          body: JSON.stringify({ model: input.model ?? "glm-4.7-flash", messages, tools: TOOLS }),
        });
      } catch (e) { resText = `网络异常：${(e as Error).message}`; continue; } // 网络瞬断也重试
      if (r.ok) { res = r; break; }
      resText = await r.text();
      if (![429, 500, 502, 503].includes(r.status) && !resText.includes("1305")) break; // 确定性失败（4xx 等）不重试
    }
    if (!res) {
      return { ok: false, summary: `模型持续过载/失败：${resText.slice(0, 200)}`, rounds };
    }
    const data = (await res.json()) as any;
    const msg = data.choices?.[0]?.message;
    if (!msg) return { ok: false, summary: "模型响应无 message", rounds };

    const toolCalls = msg.tool_calls ?? [];
    if (!toolCalls.length) {
      const final = String(msg.content ?? "").trim() || "（模型未输出文本，任务完成）";
      say(final.slice(0, 200));
      return { ok: true, summary: final.slice(0, 2000), rounds: rounds + 1 };
    }

    messages.push({ role: "assistant", content: msg.content ?? null, tool_calls: toolCalls });
    for (const tc of toolCalls) {
      const name = tc.function?.name ?? "";
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function?.arguments ?? "{}"); } catch { /* 坏参按空处理 */ }
      say(`→ ${name} ${JSON.stringify(args).slice(0, 120)}`);
      const cwdAbs = expandTilde(input.worktree ?? "~");
      const abs = (v: unknown) => (typeof v === "string" && !v.startsWith("/") && !v.startsWith("~") ? require("node:path").join(cwdAbs, v) : v);
      if (args.path) args.path = abs(args.path);
      const outcome = await executeTool(name, args, env);
      const text = outcome.ok ? String(outcome.result ?? "").slice(0, 4000) : `错误：${outcome.error}`;
      say(`  ← ${outcome.ok ? "ok" : "fail"}（${text.length} 字节）`);
      messages.push({ role: "tool", tool_call_id: tc.id, name, content: text });
    }
  }
  return { ok: false, summary: `达到最大轮数（${MAX_ROUNDS}）仍未完成——任务过大，请拆分`, rounds };
}

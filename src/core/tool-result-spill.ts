// tool-result-spill.ts — CC-3 频道会话工具结果落盘（inline extension，tool_result 阶段改写）
// 为什么：频道会话（wecom:*）里工具返回的大 JSON/日志常驻上下文是会话膨胀的大头——一条 8KB+ 的
// 查询结果乘上多轮往返就把窗口挤满。处理：超过阈值只保留开头片段 + 落盘文件句柄，全文进
// artifacts/<会话键清洗>/tool-results/，需要后续内容时用 read/grep 按需取回。
// 只装配给频道会话（toolResultSpillForSession 按 isChannelSession 分流）；Web/工单/定时任务会话行为不变。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WF_ROOT } from "./paths";
import { isChannelSession } from "./ask-gate";
import { walKeySlug } from "../wal-log";

export const TOOL_RESULT_SPILL_BYTES = 8192; // 触发落盘的阈值；env CHANNEL_TOOL_SPILL_BYTES 可覆盖（每次处理事件时读，不在模块加载期固化）
export const TOOL_RESULT_KEEP_BYTES = 2048;  // 上下文里保留的前缀字节数

/** 本地时间戳 yyyyMMdd-HHmmss-SSS（文件名用，同秒内靠序号防重名） */
const stampOf = (d: Date) =>
  `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}` +
  `-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}` +
  `-${String(d.getMilliseconds()).padStart(3, "0")}`;

// 进程内自增序号：同会话同秒多次落盘防重名（不同会话目录本就不同，模块级计数是额外保险）
let spillSeq = 0;

export function toolResultSpillExtension(
  key: string,
  opts?: { thresholdBytes?: number; keepBytes?: number; spillDir?: string },
): { name: "tool-result-spill"; hidden: true; factory: (pi: any) => void } {
  return { name: "tool-result-spill", hidden: true, factory: (pi: any) => {
    pi.on("tool_result", (event: any) => {
      // 阈值每次事件读取：运行中改 env 立即生效，便于线上调整而不重启
      const threshold = opts?.thresholdBytes ?? (Number(process.env.CHANNEL_TOOL_SPILL_BYTES) || TOOL_RESULT_SPILL_BYTES);
      const keep = opts?.keepBytes ?? TOOL_RESULT_KEEP_BYTES;
      // 只处理纯文本结果：含图片/其他类型不动；structuredContent 存在不动（改了 content 会丢掉机器可读部分，SDK 语义）；isError 不影响——过大的错误结果同样落盘
      if (event.structuredContent !== undefined) return;
      if (!Array.isArray(event.content) || event.content.length === 0 || !event.content.every((c: any) => c?.type === "text")) return;
      const full = event.content.map((c: any) => String(c.text ?? "")).join("");
      if (Buffer.byteLength(full, "utf8") <= threshold) return;

      // 截断：先按码点边界截到不超过 keepBytes（不切坏多字节字符），再回退到最近一个换行处（头部找不到换行就保留码点截断）
      const buf = Buffer.from(full, "utf8");
      let end = Math.min(keep, buf.length);
      while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--; // 落在延续字节（10xxxxxx）上就退到本字符起始字节
      const head = buf.subarray(0, end).toString("utf8");
      const nl = head.lastIndexOf("\n");
      const kept = nl >= 0 ? head.slice(0, nl + 1) : head;

      // 落盘：artifacts/<会话键清洗>/tool-results/<时间戳>-<工具名>-<序号>.txt，头三行元信息 + 空行 + 原文
      const seq = ++spillSeq;
      const dir = opts?.spillDir ?? join(WF_ROOT, "artifacts", walKeySlug(key), "tool-results");
      const file = join(dir, `${stampOf(new Date())}-${event.toolName}-${seq}.txt`);
      const totalChars = full.length;
      const totalLines = (full.match(/\n/g)?.length ?? 0) + 1;
      try {
        mkdirSync(dir, { recursive: true });
        const args = (() => { try { return JSON.stringify(event.input ?? {}); } catch { return "{}"; } })().slice(0, 500);
        writeFileSync(file, `# tool: ${event.toolName}\n# args: ${args}\n# at: ${new Date().toISOString()}\n\n${full}`, "utf8");
      } catch (err) {
        // 写文件失败：不改写结果（原文照常进上下文），只留一行错误日志
        console.error(`[tool-result-spill] 会话 ${key} 工具 ${event.toolName} 落盘失败，结果原文照常进上下文：${err}`);
        return;
      }
      const note = `…（结果过长已截断：共 ${totalChars} 字符、${totalLines} 行。全文已保存：${file}。需要后面的内容请用 read 分段读取，或用 grep 在该文件中检索。）`;
      console.log(`[tool-result-spill] 会话 ${key} 工具 ${event.toolName} 结果 ${totalChars} 字符超阈值已落盘：${file}`);
      return { content: [{ type: "text", text: `${kept}\n\n${note}` }] };
    });
  } };
}

/** 装配分流：只有频道会话（wecom:*）挂工具结果落盘，其余会话返回空数组（行为不变） */
export const toolResultSpillForSession = (key: string): ReturnType<typeof toolResultSpillExtension>[] =>
  isChannelSession(key) ? [toolResultSpillExtension(key)] : [];

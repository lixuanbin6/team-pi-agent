// chunk.ts — CU-3 #4（BATCH-EXEC 批次 1 任务 1.1）：企微频道超长回复按 UTF-8 字节分片（纯函数，可单测）。
// 上限依据（仓库内考证，2026-12-10）：原实现 src/core/channels.ts 的 replyWithAttachments 与
// src/channels/reply-stream.ts 的 STREAM_TEXT_LIMIT 均为 String.slice(0, 4000)——按 UTF-16 码元
// （≈字符数）截断，docs/PLAN-CHANNEL-UPGRADE.md 与 docs/BATCH-EXEC-2026-12-10.md 也一致记作「4000 字」；
// 企微 SDK（@wecom/aibot-node-sdk）与仓库文档均未给出平台侧按字节计的上限依据。故沿用既有口径 4000，
// 但改按 UTF-8 字节计：4000 字节 ≤ 4000 字符（多字节字符只会让单片更短），旧口径下合法的单片必然仍合法
// ——纯 ASCII 时与旧行为逐字节一致（向后兼容），中文等场景单片更保守，不会超出已被真机验证的量级。
// 规则：不在多字节字符（码点）中间切断；优先在换行处断开（换行符留在上一片末尾），次选空格（空格留在
// 上一片末尾，保证拼接无损）；「📎文件:」行独占一片（不与正文同片、不在行中间切断，由渠道层转文件消息）。
// 硬不变量：各片按序拼接 === 原文（总字节不丢、无字符损坏）。
import { Buffer } from "node:buffer";

/** 单条消息正文上限（UTF-8 字节）。依据见文件头注释：沿用仓库既有 4000 口径，从字符数改为字节数 */
export const CHANNEL_TEXT_CHUNK_BYTES = 4000;

/** 「📎文件: <路径>」行（与 wecom-file-policy parseAttachmentLines 同口径）；该行独占一片，不并入正文 */
const ATTACH_LINE_RE = /^📎文件[:：]\s*\S/;

/** 单个超长行（无换行可断）的行内切分：窗口内优先最后一个空格（空格归上一片末尾），无空格则在码点边界硬切 */
function splitLongLine(line: string, maxBytes: number, eol: string): string[] {
  const segMax = maxBytes - Buffer.byteLength(eol, "utf8"); // 行尾换行跟随最后一段：切分窗口预留，保证末段 +eol 仍 ≤ maxBytes
  if (segMax <= 0) return [line + eol]; // 防御：窗口小到容纳不了换行符
  const segs: string[] = [];
  let cur = "";
  let curBytes = 0;
  const flush = () => { if (cur !== "") { segs.push(cur); cur = ""; curBytes = 0; } };
  for (const ch of Array.from(line)) { // 按码点遍历，天然不切进多字节字符
    const b = Buffer.byteLength(ch, "utf8");
    if (b > segMax) { flush(); segs.push(ch); continue; } // 防御：单码点超限独占一片（不切它，总字节不丢）
    if (curBytes + b > segMax) {
      const sp = cur.lastIndexOf(" "); // 次选空格：空格留在上一片末尾（拼接无损）
      if (sp > 0) {
        segs.push(cur.slice(0, sp + 1));
        cur = cur.slice(sp + 1);
        curBytes = Buffer.byteLength(cur, "utf8");
      } else {
        flush(); // 无空格：码点边界硬切
      }
    }
    cur += ch;
    curBytes += b;
  }
  flush();
  if (eol && segs.length) segs[segs.length - 1] += eol; // 行尾换行跟随最后一段，保证拼接无损
  return segs;
}

/**
 * 按 UTF-8 字节数把正文切成 ≤ maxBytes 的若干片。
 * - 不在多字节字符中间切断（按码点累积）；
 * - 优先在换行处断开（换行归上一片末尾），次选空格，最后码点边界硬切；
 * - 「📎文件:」行独占一片（不与正文同片、不在行中间切断）；
 * - 硬不变量：chunks.join("") === text（总字节不丢）。
 * 生产接线中正文已由 splitReplyAndFiles 剥离📎行，此处的📎行规则是纯函数层面的防御语义。
 */
export function chunkByBytes(text: string, maxBytes: number = CHANNEL_TEXT_CHUNK_BYTES): string[] {
  if (!text) return [];
  if (maxBytes <= 0) throw new Error(`maxBytes 必须为正数：${maxBytes}`);
  const chunks: string[] = [];
  let cur = "";
  let curBytes = 0;
  const flush = () => { if (cur !== "") { chunks.push(cur); cur = ""; curBytes = 0; } };
  const lines = text.split("\n"); // 行尾换行符重组时归上一行（eol），保证拼接无损
  for (let i = 0; i < lines.length; i++) {
    const isLast = i === lines.length - 1;
    const line = lines[i];
    const eol = isLast ? "" : "\n";
    if (ATTACH_LINE_RE.test(line)) { // 📎行：独占一片（片内容恰为该行本身；行尾换行并入下一片开头，保持拼接无损）
      flush();
      chunks.push(line);
      cur = eol;
      curBytes = eol.length;
      continue;
    }
    const lineBytes = Buffer.byteLength(line, "utf8") + eol.length;
    if (curBytes + lineBytes <= maxBytes) { // 优先行级贪心：能并进当前片就并入（换行处天然对齐）
      cur += line + eol;
      curBytes += lineBytes;
      continue;
    }
    flush(); // 本行放不进当前片：先收掉当前片（在换行处断开）
    if (lineBytes > maxBytes) { // 单行自身超限：行内按空格/码点边界切分
      chunks.push(...splitLongLine(line, maxBytes, eol));
      continue;
    }
    cur = line + eol; // 行放得下单片：作为新片起点继续累积
    curBytes = lineBytes;
  }
  flush();
  return chunks;
}

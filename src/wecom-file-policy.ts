// wecom-file-policy.ts — 企微文件回复的可发文件判定（纯函数，可单测）
// 背景：频道消息是不可信输入（群成员任意发言；日志类角色处理的日志里也有终端用户写入的内容）。
//   「发哪个文件」必须由代码判定，不能靠模型输出或用户文本里出现的路径决定。
// 规则（三条都满足才放行）：
//   1. real 路径（解完符号链接后）落在允许的根之下——根由调用方传入，不再写死个人目录；
//   2. real 路径仍在某个 docs/ 目录内（防线：根下的密钥、源码、.env 一律不出）；
//   3. 是普通文件、.md 结尾、不超过大小上限。
// 先 realpath 再判根：docs/ 下一个指向外部的软链，不解 realpath 就能绕过目录限制。
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface FilePolicy {
  /** 允许的根目录（绝对路径）。real 路径必须落在其中之一。 */
  roots: string[];
  /** 单文件上限（字节），默认 20MB（与企微临时素材限制对齐）。 */
  maxBytes?: number;
}

export type FileVerdict =
  | { ok: true; path: string; name: string }
  | { ok: false; reason: string };

/** 判定 filePath 在 policy 下是否可以发送。不抛异常：所有失败都归一为 { ok:false, reason }。 */
export function checkSendableFile(filePath: string, policy: FilePolicy): FileVerdict {
  try {
    if (!filePath || typeof filePath !== "string") return { ok: false, reason: "未提供文件路径" };
    const abs = resolve(filePath);
    if (!abs.endsWith(".md")) return { ok: false, reason: "仅支持 .md 文件" };
    // 先取真实路径：不存在的文件、环状软链在这里就被拒
    let real: string;
    try { real = realpathSync(abs); } catch { return { ok: false, reason: "文件不存在或不可读" }; }
    // 根也取真实路径（根本身可能是软链挂载点），两侧口径一致才不会误拒
    const roots = (policy.roots ?? []).map((r) => { try { return realpathSync(resolve(r)); } catch { return resolve(r); } });
    if (!roots.length) return { ok: false, reason: "未配置允许发送的目录" };
    const under = roots.some((root) => {
      const rel = relative(root, real);
      return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
    });
    if (!under) return { ok: false, reason: "文件不在允许发送的目录内" };
    // real 路径必须仍在 docs/ 目录内（用路径段判断，避免 "mydocs/" 误命中）
    const segs = real.split(sep);
    if (!segs.slice(1, -1).includes("docs")) return { ok: false, reason: "只允许发送 docs/ 目录下的文件" };
    const st = statSync(real);
    if (!st.isFile()) return { ok: false, reason: "路径不是文件" };
    const max = policy.maxBytes ?? 20 * 1024 * 1024;
    if (st.size > max) return { ok: false, reason: `文件过大（${(st.size / 1048576).toFixed(1)}MB > ${(max / 1048576).toFixed(0)}MB）` };
    return { ok: true, path: real, name: segs[segs.length - 1] };
  } catch (e: any) {
    return { ok: false, reason: `文件不可读：${e?.message ?? e}` };
  }
}

/**
 * 从模型回复里解析「📎文件: <绝对路径>」行。
 * 只认回复正文里模型显式写出的行——不从用户消息、也不从正文叙述里猜路径。
 * 返回去重后的路径（最多 maxFiles 个）。
 */
export function parseAttachmentLines(text: string, maxFiles = 3): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    const m = /^📎文件[:：]\s*(.+)$/.exec(line);
    if (!m) continue;
    const p = m[1].trim();
    if (!p || seen.has(p)) continue;
    seen.add(p); out.push(p);
    if (out.length >= maxFiles) break;
  }
  return out;
}

/** 把回复拆成「正文」与「文件路径」两段：正文里的 📎文件: 行会被摘掉。 */
export function splitReplyAndFiles(text: string, maxFiles = 3): { body: string; files: string[] } {
  const files = parseAttachmentLines(text, maxFiles);
  const body = String(text ?? "").split("\n").filter((l) => !/^📎文件[:：]\s*\S/.test(l.trim())).join("\n").trim();
  return { body, files };
}

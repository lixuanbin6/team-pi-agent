// chunk.test.ts — CU-3 #4（批次 1 任务 1.1）：chunkByBytes 纯函数单测。
// 覆盖：ASCII/中文/emoji 混合在边界上的切分、无字符损坏、总字节不丢（拼接 === 原文）、
// 换行优先/空格次选断点、📎文件行独占成片、单片上限不超。
import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { chunkByBytes, CHANNEL_TEXT_CHUNK_BYTES } from "./chunk";

const LIMIT = CHANNEL_TEXT_CHUNK_BYTES;

// 硬不变量：所有片按序拼接 === 原文（总字节不丢），且各片可被 UTF-8 严格解码（无字符损坏）
function expectLossless(text: string, chunks: string[], maxBytes = LIMIT): void {
  expect(chunks.join("")).toBe(text);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const c of chunks) {
    expect(() => decoder.decode(Buffer.from(c, "utf8"))).not.toThrow();
    expect(Buffer.byteLength(c, "utf8")).toBeLessThanOrEqual(maxBytes);
  }
  expect(chunks.length).toBeGreaterThan(0);
}

describe("chunkByBytes：基础行为", () => {
  test("空串 → 空片数组；短文本 → 单片原文", () => {
    expect(chunkByBytes("")).toEqual([]);
    expect(chunkByBytes("hello")).toEqual(["hello"]);
    expect(chunkByBytes("你好，世界")).toEqual(["你好，世界"]);
  });

  test("上限常量为 4000 字节（沿用仓库既有口径，字符数改字节数，见 chunk.ts 头注释）", () => {
    expect(LIMIT).toBe(4000);
  });

  test("纯 ASCII 边界：4000 字节单片，4001 字节切两片（码点边界硬切）", () => {
    expect(chunkByBytes("a".repeat(4000))).toEqual(["a".repeat(4000)]);
    const chunks = chunkByBytes("a".repeat(4001));
    expect(chunks).toEqual(["a".repeat(4000), "a"]);
    expectLossless("a".repeat(4001), chunks);
  });

  test("5000 字中文：分 ≥2 片按序，每片 ≤4000 字节，拼接后与原文一致", () => {
    const text = "汉".repeat(5000); // 15000 字节
    const chunks = chunkByBytes(text);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expectLossless(text, chunks);
    // 不在多字节字符中间切断：每片解回字符数 = 字节数/3（纯 CJK）
    for (const c of chunks) expect(c.length * 3).toBe(Buffer.byteLength(c, "utf8"));
  });

  test("多字节字符不被切断：3998 字节 ASCII + 1 个汉字（3 字节放不下）落到下一片", () => {
    const text = "a".repeat(3998) + "汉";
    const chunks = chunkByBytes(text);
    expect(chunks[0]).toBe("a".repeat(3998));
    expect(chunks[1]).toBe("汉");
    expectLossless(text, chunks);
  });

  test("emoji（4 字节码点）在边界上整字落片，无 U+FFFD 损坏", () => {
    const text = "a".repeat(1332) + "👍".repeat(1334); // 1332 + 4×1334 = 6668 字节
    const chunks = chunkByBytes(text);
    expectLossless(text, chunks);
    expect(chunks.join("")).not.toContain("\uFFFD");
    expect(chunks[0].endsWith("👍")).toBe(true); // 首片以完整 emoji 结尾
    expect(chunks[1].startsWith("👍")).toBe(true);
  });

  test("中文+emoji+ASCII 混合长文：总量与不变量成立", () => {
    const seg = "结论如下：✅ 通过；❌ 失败——详见 docs/a.md\n";
    const text = (seg + "数据 12345、指标👍。").repeat(200); // 数千字节混合
    const chunks = chunkByBytes(text);
    expect(chunks.length).toBeGreaterThan(1);
    expectLossless(text, chunks);
  });
});

describe("chunkByBytes：断点选择", () => {
  test("优先换行处断开：窗口内最后换行处收片，换行符留在上一片末尾", () => {
    const text = "a".repeat(2000) + "\n" + "b".repeat(3000);
    const chunks = chunkByBytes(text);
    expect(chunks[0]).toBe("a".repeat(2000) + "\n");
    expect(chunks[1]).toBe("b".repeat(3000));
    expectLossless(text, chunks);
  });

  test("无换行时次选空格：空格留在上一片末尾（拼接无损）", () => {
    const text = "a".repeat(2500) + " " + "b".repeat(2500);
    const chunks = chunkByBytes(text);
    expect(chunks[0]).toBe("a".repeat(2500) + " ");
    expect(chunks[1]).toBe("b".repeat(2500));
    expectLossless(text, chunks);
  });

  test("超长单行无空格：码点边界硬切成多片", () => {
    const text = "x".repeat(9000);
    const chunks = chunkByBytes(text);
    expect(chunks).toEqual(["x".repeat(4000), "x".repeat(4000), "x".repeat(1000)]);
    expectLossless(text, chunks);
  });

  test("超长单行含空格：优先空格断开", () => {
    const text = "word ".repeat(1600).trimEnd(); // 8000 字符无换行、每 5 字符一个空格
    const chunks = chunkByBytes(text);
    expectLossless(text, chunks);
    expect(chunks.length).toBe(2); // 8000 字符 → 2 片
    expect(chunks[0].endsWith(" ")).toBe(true);
  });
});

describe("chunkByBytes：📎文件行处理", () => {
  test("📎行独占一片：不并入正文片、不在行中间切断，正文在前在后均成立", () => {
    const fp = "📎文件: /home/u/repo/docs/report.md";
    const text = `结论一段\n${fp}\n结论二段`;
    const chunks = chunkByBytes(text);
    expect(chunks).toContain(fp);
    expect(chunks[0]).toBe("结论一段\n");
    expect(chunks[1]).toBe(fp);
    expect(chunks[2]).toBe("\n结论二段");
    expectLossless(text, chunks);
    expect(chunks.filter((c) => c.includes("📎")).length).toBe(1); // 只出现一次
  });

  test("📎行不因正文超限被切断：正文恰在📎行中间到达上限时，📎行整行挪到下一片", () => {
    const fp = "📎文件: /home/u/repo/docs/a.md";
    const text = "汉".repeat(1366) + "\n" + fp; // 1366×3=4098 字节 → 正文片超限，📎行独占
    const chunks = chunkByBytes(text);
    expect(chunks.some((c) => c === fp)).toBe(true);
    expect(chunks.some((c) => c.includes("📎") && !c.startsWith("📎"))).toBe(false);
    expectLossless(text, chunks);
  });
});

describe("chunkByBytes：自定义小窗口（边界规则同构验证）", () => {
  test("maxBytes=10：换行/空格/码点边界规则一致", () => {
    expectLossless("aaaa\nbbbbbb", chunkByBytes("aaaa\nbbbbbb", 10), 10);
    const noNl = chunkByBytes("aa bb cc dd ee", 10); // 空格次选
    expectLossless("aa bb cc dd ee", noNl, 10);
    const hard = chunkByBytes("abcdefghijk", 10); // 无空格硬切
    expect(hard).toEqual(["abcdefghij", "k"]);
    expectLossless("abcdefghijk", hard, 10);
  });
});

describe("replyChunks：最终整段发送路径接线（core/channels）", () => {
  test("5000 字中文：多次发送、按序、各片拼接后等于原文", async () => {
    const { replyChunks } = await import("../core/channels");
    const sent: string[] = [];
    await replyChunks("汉".repeat(5000), async (p: any) => { sent.push(p); });
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent.join("")).toBe("汉".repeat(5000));
    for (const s of sent) expect(Buffer.byteLength(s, "utf8")).toBeLessThanOrEqual(4000);
  });

  test("短文仍走单次发送（行为不变）", async () => {
    const { replyChunks } = await import("../core/channels");
    const sent: string[] = [];
    await replyChunks("正常长度的回复", async (p: any) => { sent.push(p); });
    expect(sent).toEqual(["正常长度的回复"]);
  });

  test("单片发送失败不阻塞后续片（记日志不抛错），其余片照常按序送达", async () => {
    const { replyChunks } = await import("../core/channels");
    const sent: string[] = [];
    let call = 0;
    await replyChunks("a".repeat(9000), async (p: any) => { // 3 片；仅第 2 片失败
      if (call++ === 1) throw new Error("passive dead");
      sent.push(p);
    });
    expect(sent.length).toBe(2); // 第 2 片丢，第 3 片仍发
    expect(sent[0]).toBe("a".repeat(4000));
    expect(sent[1]).toBe("a".repeat(1000));
  });
});

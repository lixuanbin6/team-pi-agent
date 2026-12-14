// convs.test.ts — DELETE /convs 的删除范围扩展（2026-12-14）：c-* 与 wecom:* 都可删（此前 wecom 会话在
// 列表里展示、删除却 400「id 必填（c- 前缀）」，UI 报错）；wecom 删除额外销毁内存会话（按前缀，含角色/线变体）
// 并落审计。隔离：bunfig preload 已把 WF_ROOT 指向临时目录；disposeSession 用注入 spy，不碰真会话表。
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createConv, upsertChannelConv, CONVS_FILE } from "../core/conv-store";
import { histFile, writeHist } from "../core/history";
import { HIST_DIR } from "../core/paths";
import { AUDIT_FILE } from "../core/audit";
import { convsRoutes } from "./convs";

const rt = (disposed: string[]) => convsRoutes({ disposeByPrefix: (prefix) => { disposed.push(prefix); return 1; } });

const del = async (rt: ReturnType<typeof convsRoutes>, body: Record<string, unknown>) =>
  await rt["DELETE /convs"](new Request("http://x/convs", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

const seedHistory = (key: string, role: string) => {
  mkdirSync(HIST_DIR, { recursive: true });
  const f = histFile(`${key}:${role}`, 1);
  writeHist(`${key}:${role}`, 1, { msgs: [{ at: new Date().toISOString(), role: "user", who: "用户", text: "hi" }] });
  return f;
};

const trashFiles = () => readdirSync(join(HIST_DIR, "trash")).filter((x) => x.endsWith(".json"));

describe("DELETE /convs：删除范围扩展到 wecom:* 频道会话", () => {
  test("c-* 独立会话：行为不变（条目移除、历史进回收站）", async () => {
    const c = createConv("assistant");
    const f = seedHistory(c.id, "assistant");
    const disposed: string[] = [];
    const res = await del(rt(disposed), { id: c.id });
    expect(res.status).toBe(200);
    expect(!existsSync(f)).toBe(true); // 历史进回收站
    expect(trashFiles().some((x) => x.includes(c.id))).toBe(true);
    expect(disposed).toEqual([]); // c-* 不销毁内存会话（无角色变体问题）
    expect(JSON.parse(readFileSync(CONVS_FILE, "utf8"))[c.id]).toBeUndefined();
  });

  test("wecom:* 频道会话：可删 + 销毁内存会话（按 id: 前缀，覆盖角色/线变体）+ 落审计", async () => {
    const w = upsertChannelConv("测试日志查询机器人", "logbot", undefined, { id: "woq4TEST", group: false });
    const f = seedHistory(w.id, "logbot"); // 内存 key 形态 wecom:bot:userId:logbot
    const disposed: string[] = [];
    const res = await del(rt(disposed), { id: w.id });
    expect(res.status).toBe(200);
    expect(JSON.parse(readFileSync(CONVS_FILE, "utf8"))[w.id]).toBeUndefined();
    expect(!existsSync(f)).toBe(true);
    expect(trashFiles().some((x) => x.includes("woq4TEST"))).toBe(true);
    expect(disposed).toEqual([`${w.id}:`]); // 按前缀销毁（id: 全变体）
    const audit = readFileSync(AUDIT_FILE, "utf8");
    expect(audit).toContain("convs.delete-channel");
  });

  test("不存在的会话 → 404；非法前缀 → 400", async () => {
    const disposed: string[] = [];
    const rt0 = rt(disposed);
    const miss = await del(rt0, { id: "wecom:机器人:ghost" });
    expect(miss.status).toBe(404);
    const bad = await del(rt0, { id: "HLKCRM-123:developer" }); // 工单会话 key：不在本路由职责内
    expect(bad.status).toBe(400);
    const noId = await del(rt0, {});
    expect(noId.status).toBe(400);
    expect(disposed).toEqual([]);
  });
});

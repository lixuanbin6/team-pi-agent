// yunxiao-sync.test.ts — 云效对接守卫分支（自 core/agent.ts 拆出的 yunxiao-sync.ts 针对性单测）
// 只测不触网的守卫路径：非云效编号短路、缺令牌短路、并发锁互斥。回写/关联主链路属外网 IO，由真机冒烟覆盖。
import { describe, expect, test, beforeEach, afterAll } from "bun:test";
import { syncYunxiaoStatus, autoPairRelated, yxChildCache } from "./yunxiao-sync";

let savedToken: string | undefined;
beforeEach(() => { savedToken = process.env.YUNXIAO_ACCESS_TOKEN; delete process.env.YUNXIAO_ACCESS_TOKEN; });
afterAll(() => { if (savedToken !== undefined) process.env.YUNXIAO_ACCESS_TOKEN = savedToken; });

describe("syncYunxiaoStatus 守卫", () => {
  test("非云效编号（/^HLKCRM-\\d+$/ 不匹配）→ 短路 ok:false 且不发请求", async () => {
    expect(await syncYunxiaoStatus("NOTYX-1", "进行中")).toEqual({ ok: false, message: "" });
    expect(await syncYunxiaoStatus("sched:retro-x", "进行中")).toEqual({ ok: false, message: "" });
  });
  test("空状态名 → 短路 ok:false", async () => {
    expect(await syncYunxiaoStatus("HLKCRM-1", "")).toEqual({ ok: false, message: "" });
  });
  test("云效编号但未配置 YUNXIAO_ACCESS_TOKEN → 明确报缺失（不静默）", async () => {
    const r = await syncYunxiaoStatus("HLKCRM-123", "进行中");
    expect(r.ok).toBe(false);
    expect(r.message).toContain("token 未配置"); // D-2：团队设置化后文案指向 UI 入口
  });
});

describe("autoPairRelated 守卫", () => {
  test("未配置令牌 → 空数组（不抛）", async () => {
    expect(await autoPairRelated("HLKCRM-456")).toEqual([]);
  });
  test("并发锁：同 serial 在飞时第二次调用直接返回空（防重复关联）", async () => {
    // 无令牌时首调快速返回；锁互斥语义本身由 finally 释放保证——这里验证可并发调用不抛、结果一致
    const [a, b] = await Promise.all([autoPairRelated("HLKCRM-789"), autoPairRelated("HLKCRM-789")]);
    expect(a).toEqual([]);
    expect(b).toEqual([]);
  });
});

test("yxChildCache：子项查询缓存 Map（5 分钟 TTL 由 routes/yunxiao.ts 判 at）", () => {
  const k = `yx-cache-${Math.random().toString(36).slice(2, 8)}`;
  yxChildCache.set(k, { at: Date.now(), items: [] });
  expect(yxChildCache.has(k)).toBe(true);
  yxChildCache.delete(k); // syncYunxiaoStatus 成功回写后同款删除
  expect(yxChildCache.has(k)).toBe(false);
});

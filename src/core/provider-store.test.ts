// provider-store.test.ts — BATCH-EXEC 任务 3.5：saveProviderTestResult 原子写（临时文件 + rename），
// 且两次不同供应商的保存不互覆 lastTest。纪律同 provider-presets.test.ts：不写真实 models-store.json——
// 用新增的 file 参数注入临时文件（与 scheduler.appendExecRecord 同款测试注入口）。
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveProviderTestResult, listProviders, type ProviderTestResult } from "./provider-store";
import { MODELS_FILE } from "./paths";

const RESULT = (at: string): ProviderTestResult => ({
  at, total: 2, passed: 2, models: [{ id: "m1", ok: true, ms: 100 }, { id: "m2", ok: true, ms: 200 }],
});

describe("saveProviderTestResult：临时文件 + rename 原子写，不互覆 lastTest", () => {
  const dir = mkdtempSync(join(tmpdir(), "prov-store-"));
  const file = join(dir, "models-store.json");
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("首次保存：rename 落盘建文件，无 .tmp 残留", () => {
    saveProviderTestResult("prov-a", RESULT("2026-12-11T01:00:00.000Z"), file);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(file + ".tmp")).toBe(false); // rename 后临时文件不残留
    const store = JSON.parse(readFileSync(file, "utf8"));
    expect(store["prov-a"].lastTest.at).toBe("2026-12-11T01:00:00.000Z");
    expect(store["prov-a"].lastTest.passed).toBe(2);
  });

  test("两次不同供应商的保存不互覆：后保存保留先保存的 lastTest", () => {
    saveProviderTestResult("prov-b", RESULT("2026-12-11T02:00:00.000Z"), file);
    const store = JSON.parse(readFileSync(file, "utf8"));
    expect(store["prov-a"].lastTest.at).toBe("2026-12-11T01:00:00.000Z"); // 先保存的仍在
    expect(store["prov-b"].lastTest.at).toBe("2026-12-11T02:00:00.000Z"); // 后保存的已写入
  });

  test("同供应商再保存：只更新自己的 lastTest，其他供应商不受影响", () => {
    saveProviderTestResult("prov-a", RESULT("2026-12-11T03:00:00.000Z"), file);
    const store = JSON.parse(readFileSync(file, "utf8"));
    expect(store["prov-a"].lastTest.at).toBe("2026-12-11T03:00:00.000Z");
    expect(store["prov-b"].lastTest.at).toBe("2026-12-11T02:00:00.000Z");
  });

  test("整包读改写不丢供应商既有字段（models 等非 lastTest 字段保全）", () => {
    const store = JSON.parse(readFileSync(file, "utf8"));
    store["prov-a"].models = [{ id: "m1", name: "m1", reasoning: false }];
    writeFileSync(file, JSON.stringify(store));
    saveProviderTestResult("prov-a", RESULT("2026-12-11T04:00:00.000Z"), file);
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(after["prov-a"].models).toEqual([{ id: "m1", name: "m1", reasoning: false }]);
    expect(after["prov-a"].lastTest.at).toBe("2026-12-11T04:00:00.000Z");
    expect(after["prov-b"].lastTest.at).toBe("2026-12-11T02:00:00.000Z");
  });

  test("缺省 file 参数 = MODELS_FILE（隔离 AGENT_DIR 下读写，防默认路径断裂回归）", () => {
    saveProviderTestResult("default-path-probe", RESULT("2026-12-11T05:00:00.000Z"));
    // 经 listProviders 读回（真读路径容错口径），确认默认路径仍指向隔离 AGENT_DIR
    const listed = listProviders().find((p) => p.name === "default-path-probe");
    expect(listed?.lastTest?.at).toBe("2026-12-11T05:00:00.000Z");
    // 自清理：同进程其他测试文件共用隔离 AGENT_DIR 的 models-store.json，只摘除本测试条目
    const store = JSON.parse(readFileSync(MODELS_FILE, "utf8"));
    delete store["default-path-probe"];
    writeFileSync(MODELS_FILE, JSON.stringify(store));
  });
});

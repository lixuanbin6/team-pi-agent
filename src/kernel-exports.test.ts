import { expect, test } from "bun:test";
import { listProviders, normalizeHistory } from "./kernel";

test("provider listing never leaks key material", () => {
  const raw = JSON.stringify(listProviders());
  expect(raw).not.toMatch(/[a-f0-9.-]{24,}/); // models-store 的 baseUrl 域名会命中——只查 key 形态
  expect(raw).not.toContain('"key"');
  expect(raw).not.toContain("apiKey");
});

test("legacy history migration keeps complete alternating turns", () => {
  const at = "2026-08-27T00:00:00.000Z";
  const rows = normalizeHistory([
    { at, role: "analyst", who: "assistant", text: "启动回复" },
    { at, role: "analyst", who: "user", text: "问题一" },
    { at, role: "analyst", who: "user", text: "补充" },
    { at, role: "analyst", who: "assistant", text: "回答" },
    { at, role: "analyst", who: "user", text: "未回答" },
  ]);
  expect(rows.map((x) => x.who)).toEqual(["user", "assistant"]);
  expect(rows[0].text).toBe("问题一\n\n补充");
});

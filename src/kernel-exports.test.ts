import { expect, test } from "bun:test";
import { listProviders } from "./kernel";

test("provider listing never leaks key material", () => {
  const raw = JSON.stringify(listProviders());
  expect(raw).not.toMatch(/[a-f0-9.-]{24,}/); // models-store 的 baseUrl 域名会命中——只查 key 形态
  expect(raw).not.toContain('"key"');
  expect(raw).not.toContain("apiKey");
});

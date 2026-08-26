import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("production UI assets stay under /ui", () => {
  const html = readFileSync(new URL("../dist/ui/index.html", import.meta.url), "utf8");
  expect(html).toContain("/ui/assets/");
  expect(html).not.toContain('src="/assets/');
});

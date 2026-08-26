import { expect, test } from "bun:test";
import { contentType, uiFile } from "./static-ui";

test("serves known web asset MIME types", () => {
  expect(contentType("a.js")).toBe("text/javascript; charset=utf-8");
  expect(contentType("a.css")).toBe("text/css; charset=utf-8");
  expect(contentType("a.html")).toBe("text/html; charset=utf-8");
});

test("rejects UI path traversal", () => {
  expect(uiFile("/tmp/ui", "/ui/../../secret")).toBeNull();
  expect(uiFile("/tmp/ui", "/ui/assets/a.js")).toBe("/tmp/ui/assets/a.js");
});

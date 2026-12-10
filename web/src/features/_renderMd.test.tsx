// _renderMd.test.tsx — F3 知识库预览链接渲染：
// ① 外链（http/https）渲染为可点 <a>，新窗口打开（对齐前端既有 target=_blank + noreferrer 做法）
// ② 仓库内相对链接渲染为普通锚点（不强制新窗口） ③ 行内代码里的链接语法不被渲染
// （文件名 .test.tsx：web/vitest.config.ts 只收 .test.tsx，纯函数也走这套命名）
import { describe, test, expect } from "vitest";
import { renderMd } from "./_renderMd";

describe("renderMd 链接渲染（F3）", () => {
  test("外链 → target=_blank + noopener noreferrer（沿用前端既有打开方式）", () => {
    const html = renderMd("看 [文档](https://example.com/a) 说明");
    expect(html).toContain('<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">文档</a>');
    expect(html).toContain("<p class=\"kb-p\">看 ");
  });

  test("仓库内相对链接 → 普通锚点（不加 target）", () => {
    const html = renderMd("[设计](./design.md) 与 [索引](/docs/INDEX.md)");
    expect(html).toContain('<a href="./design.md">设计</a>');
    expect(html).toContain('<a href="/docs/INDEX.md">索引</a>');
    expect(html).not.toContain('target="_blank"');
  });

  test("行内代码里的链接语法不被渲染（code 替换先行保护）", () => {
    const html = renderMd("示例 `code [x](https://y.io)` 原样");
    expect(html).toContain("<code>code [x](https://y.io)</code>");
    expect(html).not.toContain("<a ");
  });

  test("粗体/标题等既有行为不受影响（回归）", () => {
    const html = renderMd("# 标题\n\n**加粗** 文本");
    expect(html).toContain("<strong>加粗</strong>");
    expect(html).toContain("kb-h");
  });

  test("XSS：javascript:/data:/vbscript: scheme 不生成 a 标签（原样纯文本）", () => {
    for (const evil of ["[x](javascript:alert(1))", "[x](data:text/html;base64,PHNjcmlwdD4=)", "[x](vbscript:msgbox)"] as const) {
      const html = renderMd(evil);
      expect(html).not.toContain("<a ");
      expect(html).not.toContain("href");
      expect(html).toContain(evil.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]!))); // 原样纯文本
    }
  });

  test("XSS：引号属性突破被转义（href 与链接文本）", () => {
    // href 里的双引号突破 → 转义为 &quot;，留在 href 值内，不产生 onmouseover 属性
    const hrefBreak = renderMd("[x](https://a.com/\"onmouseover=alert(1))");
    expect(hrefBreak).toContain("&quot;onmouseover=alert(1"); // 双引号已转义，留在 href 值内
    expect(hrefBreak).not.toContain('"onmouseover'); // 无裸引号突破属性
    expect(hrefBreak).toContain('<a href="https://a.com/&quot;onmouseover=alert(1" target="_blank"');
    // 链接文本里的引号 → 转义，不破坏结构
    const textBreak = renderMd("[a\"b='c'](https://x.io)");
    expect(textBreak).toContain("a&quot;b=&#39;c&#39;");
    expect(textBreak).toContain('<a href="https://x.io"');
  });
});

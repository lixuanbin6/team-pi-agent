// v8-P2 自 panels.tsx 拆出：mini md 渲染器（知识库文档弹层用）
export function renderMd(src: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = esc(src).split("\n");
  let html = "", inCode = false, inTable = false;
  const closeTable = () => { if (inTable) { html += "</tbody></table>"; inTable = false; } };
  // 行内格式：先抽出 code 占位（真保护，后续链接/粗体不会落到代码内容里），再链接 → 粗体 → 回填
  const inline = (s: string) => {
    const codes: string[] = [];
    // XSS 加固：esc 只转 &<> 不转引号，链接的 href/文本统一补引号转义，杜绝属性突破；
    // URL 白名单：仅 http(s) 渲染外链（target=_blank + noopener noreferrer）；以 / # ./ ../ 开头或不含
    // scheme 的相对路径渲染普通锚点；其余 scheme（javascript:/data:/vbscript: 等）不生成 a，原样纯文本
    const attr = (v: string) => v.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    const link = (_m: string, text: string, url: string) => {
      const t = attr(text), u = attr(url);
      if (/^https?:\/\//i.test(u)) return `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`;
      if (/^(?:\/|#|\.\/|\.\.\/)/.test(u) || !/^[a-z][a-z0-9+.-]*:/i.test(u)) return `<a href="${u}">${t}</a>`;
      return _m;
    };
    return s
      .replace(/`([^`]+)`/g, (_m, c: string) => `\u0000${codes.push(c) - 1}\u0000`)
      .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, link)
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\u0000(\d+)\u0000/g, (_m, i: string) => `<code>${codes[Number(i)]}</code>`);
  };
  for (const line of lines) {
    if (line.startsWith("```")) { closeTable(); html += inCode ? "</code></pre>" : "<pre class=\"kb-code\"><code>"; inCode = !inCode; continue; }
    if (inCode) { html += line + "\n"; continue; }
    if (/^\|.*\|$/.test(line)) {
      const cells = line.split("|").slice(1, -1).map((c) => c.trim());
      if (/^[\s:-]+$/.test(line.replace(/\|/g, ""))) continue; // 分隔行
      if (!inTable) { html += '<table class="kb-table"><thead><tr>' + cells.map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>"; inTable = true; continue; }
      html += "<tr>" + cells.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>"; continue;
    }
    closeTable();
    const h = /^(#{1,4})\s+(.*)/.exec(line);
    if (h) { html += `<h${h[1].length + 1} class="kb-h">${inline(h[2])}</h${h[1].length + 1}>`; continue; }
    if (/^[-*]\s+/.test(line)) { html += `<div class="kb-li">${inline(line.replace(/^[-*]\s+/, ""))}</div>`; continue; }
    if (line.startsWith(">")) { html += `<blockquote class="kb-quote">${inline(line.replace(/^>\s?/, ""))}</blockquote>`; continue; }
    if (line.trim()) html += `<p class="kb-p">${inline(line)}</p>`;
  }
  closeTable();
  return html;
}

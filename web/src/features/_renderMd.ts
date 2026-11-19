// v8-P2 自 panels.tsx 拆出：mini md 渲染器（知识库文档弹层用）
export function renderMd(src: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const lines = esc(src).split("\n");
  let html = "", inCode = false, inTable = false;
  const closeTable = () => { if (inTable) { html += "</tbody></table>"; inTable = false; } };
  const inline = (s: string) => s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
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

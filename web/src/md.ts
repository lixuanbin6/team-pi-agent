// ponytail: MD 渲染（marked + DOMPurify 消毒）——消息气泡与产物区共用；XSS 边界只此一处
import { marked } from "marked";
import DOMPurify from "dompurify";

marked.setOptions({ breaks: true, gfm: true });

// 计划卡：历史消息里的 PLAN:/STEP 行还原成 PlanCard 样式（SSE 内存态的卡在 done 后消失，持久态靠这里）
function planCardHtml(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let block: string[] = [];
  const flush = () => {
    if (!block.length) return;
    const title = (block.find((l) => /^PLAN:/i.test(l)) ?? "").replace(/^PLAN:\s*/i, "");
    const steps = block.filter((l) => /^STEP \d+/i.test(l)).map((l) => {
      const m = /^STEP (\d+)(\s*(done|doing)?)?\s*[\/／—-]*\s*(.*)$/i.exec(l);
      return { n: Number(m?.[1] ?? 0), text: m?.[4] ?? l, done: /done/i.test(m?.[2] ?? "") };
    });
    const doneCount = steps.filter((s) => s.done).length;
    out.push(`<div class="plan-card"><div class="plan-head">📋 ${title || "执行计划"}${doneCount ? `<span class="plan-progress">${doneCount}/${steps.length}</span>` : ""}</div>${steps.map((s) => `<div class="${s.done ? "plan-step done" : "plan-step"}"><i>${s.done ? "✓" : s.n}</i><span>${s.text}</span></div>`).join("")}</div>`);
    block = [];
  };
  for (const l of lines) {
    if (/^\s*(PLAN:|STEP \d+\b)/i.test(l)) block.push(l.trim());
    else { flush(); out.push(l); }
  }
  flush();
  return out.join("\n");
}

export function renderMd(text: string): string {
  // 含 PLAN/STEP 行的消息先抽成卡片（连续行一块），其余走普通 markdown
  const hasPlan = /^\s*(PLAN:|STEP \d+\b)/im.test(text) || /\n\s*(PLAN:|STEP \d+\b)/i.test(text);
  const html = marked.parse(hasPlan ? planCardHtml(text) : text, { async: false }) as string;
  // 每个代码块包一层 + 复制按钮（不塞原文进属性——委托时直接读相邻 pre 的 textContent，零转义/截断风险）
  const withCopy = html.replace(/<pre>/g, '<div class="code-wrap"><button class="copy-btn code-copy" data-copy-msg="已复制代码">复制</button><pre>');
  return DOMPurify.sanitize(withCopy, {
    ALLOWED_TAGS: ["p", "br", "strong", "em", "code", "pre", "ul", "ol", "li", "h1", "h2", "h3", "h4", "blockquote", "table", "thead", "tbody", "tr", "th", "td", "a", "hr", "button", "div"],
    ALLOWED_ATTR: ["href", "class", "data-copy-msg", "title"],
  });
}

// ponytail: MD 渲染（marked + DOMPurify 消毒）——消息气泡与产物区共用；XSS 边界只此一处
import { marked } from "marked";
import DOMPurify from "dompurify";
import { planCardHtml as planCardMarkup, parsePlanLines } from "./components/PlanCard";

marked.setOptions({ breaks: true, gfm: true });

// PLAN:/STEP 行（含 **加粗** / 中文冒号——模型常写 **STEP 1**，行首是 * 旧正则漏网）；m 标记让 hasPlan 逐行命中
const PLAN_LINE = /^\s*(?:\*\*)?\s*(?:PLAN[:：]|STEP \d+\b)/im;

// 计划卡：历史消息里的 PLAN:/STEP 行还原成 PlanCard（方向 2 · 工位仪表）。
// SSE 内存态的实时卡在 done 后 12s 消失，持久态靠这里；两路共用同一套类名，交接不可见。
function planCardHtml(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let block: string[] = [];
  const flush = () => {
    if (!block.length) return;
    const { title, steps } = parsePlanLines(block);
    // 卡后必须空一行：marked 的 HTML 块吃掉紧邻行，不加空行下一行 **加粗** 不再走 markdown
    out.push(planCardMarkup(title, steps), "");
    block = [];
  };
  for (const l of lines) {
    if (PLAN_LINE.test(l)) block.push(l.trim());
    else { flush(); out.push(l); }
  }
  flush();
  return out.join("\n");
}

export function renderMd(text: string): string {
  // 含 PLAN/STEP 行的消息先抽成卡片（连续行一块），其余走普通 markdown
  const hasPlan = PLAN_LINE.test(text);
  const html = marked.parse(hasPlan ? planCardHtml(text) : text, { async: false }) as string;
  // 每个代码块包一层 + 复制按钮（不塞原文进属性——委托时直接读相邻 pre 的 textContent，零转义/截断风险）
  const withCopy = html.replace(/<pre>/g, '<div class="code-wrap"><button class="copy-btn code-copy" data-copy-msg="已复制代码">复制</button><pre>');
  return DOMPurify.sanitize(withCopy, {
    ALLOWED_TAGS: ["p", "br", "strong", "em", "code", "pre", "ul", "ol", "li", "h1", "h2", "h3", "h4", "blockquote", "table", "thead", "tbody", "tr", "th", "td", "a", "hr", "button", "div", "span", "i"],
    ALLOWED_ATTR: ["href", "class", "data-copy-msg", "title", "style"],
  });
}

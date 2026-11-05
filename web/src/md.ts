// ponytail: MD 渲染（marked + DOMPurify 消毒）——消息气泡与产物区共用；XSS 边界只此一处
import { marked } from "marked";
import DOMPurify from "dompurify";

marked.setOptions({ breaks: true, gfm: true });

export function renderMd(text: string): string {
  return DOMPurify.sanitize(marked.parse(text, { async: false }), {
    ALLOWED_TAGS: ["p", "br", "strong", "em", "code", "pre", "ul", "ol", "li", "h1", "h2", "h3", "h4", "blockquote", "table", "thead", "tbody", "tr", "th", "td", "a", "hr"],
    ALLOWED_ATTR: ["href", "class"],
  });
}

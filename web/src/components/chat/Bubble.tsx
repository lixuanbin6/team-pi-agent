// v8-P4 Bubble：memo 包消息泡——history 追加/流式时已渲染消息不重跑 renderMd
import { memo } from "react";
import { renderMd } from "../../md";
import { stripMemoryBlock } from "../../lib";

export const Bubble = memo(function Bubble({ m }: { m: any }) {
  if (m.who === "system") return <div className="sys-note">{m.text}</div>;
  return (
    <div className={m.who === "你" || m.who === "user" ? "message mine" : "message"}>
      <strong>{m.who === "user" ? "你" : m.who}</strong>
      {m.image && <img src={m.image} className="msg-img"/>}
      {m.who === "user"
        ? <pre>{stripMemoryBlock(m.text)}</pre>
        : <div className="md-wrap">
            <div className="md-body" dangerouslySetInnerHTML={{ __html: renderMd(stripMemoryBlock(m.text)) }}/>
            <button className="copy-btn msg-copy" data-copy-msg="已复制全文" title="复制全文">复制</button>
          </div>}
    </div>
  );
});

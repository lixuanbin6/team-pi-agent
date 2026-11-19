// v8-P4 Bubble：memo 包消息泡——history 追加/流式时已渲染消息不重跑 renderMd
import { memo } from "react";
import { renderMd } from "../../md";
import { stripMemoryBlock } from "../../lib";
import { stripPlanFromText } from "../PlanCard";

export const Bubble = memo(function Bubble({ m, hidePlan }: { m: any; hidePlan?: boolean }) {
  if (m.who === "system") return <div className="sys-note">{m.text}</div>;
  const raw = stripMemoryBlock(m.text ?? "");
  const body = hidePlan ? stripPlanFromText(raw) : raw;
  if (hidePlan && !body.trim() && !m.image) return null; // 整条只有 PLAN 块：卡已在下方，不渲染空气泡
  return (
    <div className={m.who === "你" || m.who === "user" ? "message mine" : "message"}>
      <strong>{m.who === "user" ? "你" : m.who}</strong>
      {m.image && <img src={m.image} className="msg-img"/>}
      {m.who === "user"
        ? <pre>{body}</pre>
        : <div className="md-wrap">
            <div className="md-body" dangerouslySetInnerHTML={{ __html: renderMd(body) }}/>
            <button className="copy-btn msg-copy" data-copy-msg="已复制全文" title="复制全文">复制</button>
          </div>}
    </div>
  );
});

// ProcessCard.tsx — U2 统一过程卡基座（tone 图标块 + 标题 + 右侧 meta + chevron + 折叠弱化 opacity-55）
// 应用三处：对话页工具调用展示（MessageList live/proc）→ 工单产物卡（stage-art）→ PLAN 卡（plan-card 加 pcard 类）
// 基座用原生 <details>（无 JS 状态也有无障碍语义）；collapsed（未展开）整卡 opacity .55 弱化，hover 恢复
import { useEffect, useRef, type ReactNode } from "react";
import { Ico } from "./icons";

export type PCardTone = "accent" | "info" | "success" | "warn" | "danger" | "neutral";

const TONE_ICON: Partial<Record<PCardTone, string>> = {
  info: "tool",
  success: "knowledge",
  danger: "close",
};

export function ProcessCard({
  tone = "neutral",
  icon,
  title,
  meta,
  right,
  open,
  onToggle,
  defaultOpen,
  children,
  className = "",
}: {
  tone?: PCardTone;
  icon?: string;            // Ico 图标名；缺省按 tone 取（info→tool / success→doc / danger→close）
  title: ReactNode;
  meta?: ReactNode;         // 头部标题旁的小字 meta（时间等）
  right?: ReactNode;        // 头部右侧自由插槽（徽章/进度 pill）
  open?: boolean;           // 受控展开（配合 onToggle）
  onToggle?: (open: boolean) => void;
  defaultOpen?: boolean;    // 非受控初始态
  children?: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  // 非受控模式下同步 defaultOpen 变化（live 区 busy→有 liveText 时展开），不改用户手动开合之外的态
  useEffect(() => {
    if (open === undefined && defaultOpen !== undefined && ref.current) ref.current.open = defaultOpen;
  }, [defaultOpen, open]);
  const ic = icon ?? TONE_ICON[tone] ?? "chev";
  return (
    <details
      ref={ref}
      className={`pcard pcard-${tone}${className ? ` ${className}` : ""}`}
      open={open}
      onToggle={(e) => onToggle?.((e.target as HTMLDetailsElement).open)}
    >
      <summary className="pcard-head">
        <span className={`pcard-ic tone-${tone}`} aria-hidden="true"><Ico name={ic} size={13} /></span>
        <span className="pcard-title">{title}{meta != null && <em className="pcard-meta">{meta}</em>}</span>
        {right != null && <span className="pcard-right">{right}</span>}
        <i className="pcard-chev" aria-hidden="true" />
      </summary>
      <div className="pcard-body">{children}</div>
    </details>
  );
}

// StageTrack.tsx — 签名细节：七阶段流水线微图（unslop 方向性强化）
// 已过的格子实心、当前格是全屏唯一琥珀亮灯（带阶段短名）、未到的格子发丝线——一眼读出"这台机器走到哪一格"
import { STAGES, type Stage } from "../model";

const SHORT: Record<Stage, string> = { picked: "需求", confirmed: "确认", developing: "开发", done: "审查", cased: "Case", testing: "测试", deployed: "部署" };

export function StageTrack({ stage }: { stage: Stage }) {
  const idx = STAGES.indexOf(stage);
  return <span className="stage-track" role="img" title={`流水线 ${idx + 1}/${STAGES.length} · ${SHORT[stage]}`}>
    {STAGES.map((st, i) => <i key={st} className={i < idx ? "seg done" : i === idx ? "seg cur" : "seg"}>{i === idx ? SHORT[st] : ""}</i>)}
  </span>;
}

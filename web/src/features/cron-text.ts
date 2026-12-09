// cron-text.ts — 治理批次2（F2-1）：cron 人话翻译，仅 UI 展示层。
// 覆盖常用形态（步进/固定时刻/工作日区间/周列表/月日年），复杂或越界形态返回 null，调用方回退显示原文。
// 匹配/校验语义以 src/core/scheduler.ts 的 cronMatches/validateCron 为准——这里不引入第二套判定，只做翻译。

const WD = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const pad2 = (n: number) => String(n).padStart(2, "0");
const at = (h: number, m: number) => `${pad2(h)}:${pad2(m)}`;
const isNum = (x: string) => /^\d{1,2}$/.test(x);
// 「每 X 单位」：X=1 省数字（每分钟/每小时），否则「每 N 单位」；带周前缀时直接连写（每周五每 2 小时）
const everyN = (n: number, unit: string, prefix = "") => (n === 1 ? `${prefix}每${unit}` : `${prefix}每 ${n} ${unit}`);

// 周字段 → 文案；无法翻译（越界/混合语法）返回 null
function dowText(dw: string): string | null {
  if (dw === "*") return "每天";
  const names: string[] = [];
  for (const p of dw.split(",")) {
    const range = /^(\d)-(\d)$/.exec(p);
    if (range) {
      const a = Number(range[1]), b = Number(range[2]);
      if (a < 0 || b > 7 || a > b) return null;
      if (a === 1 && b === 5) { names.push("周一至周五"); continue; } // 1-5 = 工作日（压缩写法不展开）
      names.push(`${WD[a % 7]}至${WD[b % 7]}`); // 区间一律压缩：2-4 → 周二至周四
    } else {
      if (!/^\d$/.test(p)) return null;
      const v = Number(p);
      if (v > 7) return null;
      names.push(WD[v % 7]);
    }
  }
  const uniq = [...new Set(names)];
  if (uniq.length === 2 && uniq.includes("周六") && uniq.includes("周日")) return "周末（周六、周日）";
  if (uniq.length === 1 && uniq[0] === "周一至周五") return "工作日（周一至周五）";
  return `每${uniq.join("、")}`; // WD 本身带「周」字：每+周五=每周五，每+周一、三、五=每周一、三、五
}

export function cronToText(cron: string): string | null {
  const f = String(cron ?? "").trim().split(/\s+/).filter(Boolean);
  if (f.length !== 5) return null;
  const [mi, hh, dd, mm, dw] = f;
  // 日/月只认 * 或单个数字（列表/区间日属复杂形态 → 原文）
  if (!(dd === "*" || isNum(dd)) || !(mm === "*" || isNum(mm))) return null;
  const day = isNum(dd) ? Number(dd) : 0;
  const mon = isNum(mm) ? Number(mm) : 0;
  if (day > 31 || mon > 12) return null;
  // 日/月与周同时限定是 vixie 的 OR 语义，人话容易误导 → 原文
  if ((day || mon) && dw !== "*") return null;
  const dow = dowText(dw);
  if (!dow) return null;
  const pre = dow === "每天" ? "" : dow;

  const mStep = /^\*\/([1-9]\d*)$/.exec(mi);
  const mNum = isNum(mi) ? Number(mi) : -1;
  const hStep = /^\*\/([1-9]\d*)$/.exec(hh);
  const hNum = isNum(hh) ? Number(hh) : -1;
  const hRange = /^(\d{1,2})-(\d{1,2})$/.exec(hh);

  // 分钟步进：*/N（时为 * 或固定时/时段）
  if (mStep) {
    const n = Number(mStep[1]);
    if (hh === "*" && !day && !mon) return everyN(n, "分钟", pre);
    if (hNum >= 0 && hNum <= 23 && !day && !mon) return `${dow} ${hNum} 点起每 ${n} 分钟`;
    if (hRange && !day && !mon) {
      const a = Number(hRange[1]), b = Number(hRange[2]);
      if (a <= 23 && b <= 23 && a <= b) return `${dow} ${pad2(a)}–${pad2(b)} 点每 ${n} 分钟`;
    }
    return null;
  }
  // 小时步进：分固定，时 */N
  if (hStep) {
    const n = Number(hStep[1]);
    if (mNum >= 0 && mNum <= 59 && !day && !mon) return mNum === 0 ? everyN(n, "小时", pre) : `${everyN(n, "小时", pre)}（第 ${pad2(mNum)} 分）`;
    return null;
  }
  // 时为 *：每分钟 / 每小时（第 N 分）
  if (hh === "*" && !day && !mon) {
    if (mi === "*") return dow === "每天" ? "每分钟" : `${dow}每小时`;
    if (mNum >= 0 && mNum <= 59) return mNum === 0 ? `${pre}每小时` : `${pre}每小时第 ${pad2(mNum)} 分`;
    return null;
  }
  // 固定时刻（时+分都是数字）
  if (mNum >= 0 && mNum <= 59 && hNum >= 0 && hNum <= 23) {
    const t = at(hNum, mNum);
    if (mon && day) return `每年 ${mon} 月 ${day} 日 ${t}`;
    if (day) return `每月 ${day} 日 ${t}`;
    return `${dow} ${t}`;
  }
  return null;
}

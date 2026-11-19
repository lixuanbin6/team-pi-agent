// export-md.ts — v11 M3：会话导出 Markdown（纯前端 blob 下载；系统注入不导出）
export function exportChatMd(title: string, msgs: { who: string; text: string; image?: string }[]) {
  const lines = [`# ${title || "会话"}`, "", `> 导出时间：${new Date().toLocaleString()} · 共 ${msgs.filter((m) => m.who !== "system").length} 条消息`, ""];
  for (const m of msgs) {
    if (m.who === "system") continue;
    const who = m.who === "你" || m.who === "user" ? "用户" : m.who;
    lines.push(`## ${who}`, "", m.image ? `${m.text}\n\n（附带图片 1 张）` : m.text, "");
  }
  const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${(title || "会话").replace(/[^\w\u4e00-\u9fa5-]+/g, "_").slice(0, 40)}.md`;
  a.click();
  URL.revokeObjectURL(a.href);
}

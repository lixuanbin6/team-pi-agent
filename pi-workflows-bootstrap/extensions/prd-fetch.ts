// PRD 只读抓取：白名单域名（云效工单里出现的 PRD 分享页），纯 fetch 无写路径依赖
// 升级：wapi-shares 双栏页的「高保真原型」整包嵌在 <iframe srcdoc='...'> 属性里，
//       这里还原成 HTML 落盘到 .prd/，正文照旧返回全文。
// ponytail: 单域名白名单，新 PRD 站点出现时往 ALLOWED_HOSTS 加一行
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const ALLOWED_HOSTS = ["wapi-shares.pages.dev", "docs.qq.com"];
const MAX_CHARS = 120_000;

// 粗 HTML→文本：去 script/style/标签、解常见实体。PRD 是静态页，够用
function htmlToText(html: string): string {
	return html
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|tr|h[1-6]|li)>/gi, "\n")
		.replace(/<\/(td|th)>/gi, "\t")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

// 还原 srcdoc 里的原型 HTML：内层引号全是 &quot;/&#39;，属性边界即第一个真实引号
function extractProtos(html: string): string[] {
	const out: string[] = [];
	for (const m of html.matchAll(/srcdoc='([^']*)'/g)) {
		out.push(m[1]
			.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
			.replace(/&#39;/g, "'").replace(/&amp;/g, "&"));
	}
	return out;
}

export default function prdFetch(pi: ExtensionAPI) {
	pi.registerTool({
		name: "prd_fetch",
		label: "PRD 网页读取",
		description: "读取 PRD 分享页全文+内嵌原型（只读，白名单域名：" + ALLOWED_HOSTS.join("、") + "）。传工单描述里的 PRD URL。返回正文全文；wapi-shares 双栏页会同时把可交互原型 HTML 写到 .prd/ 目录（纯抓取，不需要浏览器）。",
		parameters: Type.Object({
			url: Type.String({ description: "PRD 页面 URL" }),
		}),
		async execute(_id, params) {
			let host: string;
			try { host = new URL(params.url).hostname; } catch { return { content: [{ type: "text", text: "URL 不合法" }], isError: true }; }
			if (!ALLOWED_HOSTS.includes(host)) {
				return { content: [{ type: "text", text: `域名 ${host} 不在白名单（${ALLOWED_HOSTS.join("、")}）。如需新增站点，改 pi-workflows/_shared/extensions/prd-fetch.ts 的 ALLOWED_HOSTS（MR 评审）。` }], isError: true };
			}
			try {
				const r = await fetch(params.url, { signal: AbortSignal.timeout(30_000) });
				if (!r.ok) return { content: [{ type: "text", text: `HTTP ${r.status}` }], isError: true };
				const ct = r.headers.get("content-type") ?? "";
				const raw = await r.text();
				const text = ct.includes("html") ? htmlToText(raw) : raw;

				// 原型还原落盘（失败不影响正文返回）
				const notes: string[] = [];
				if (ct.includes("html")) {
					try {
						const protos = extractProtos(raw);
						if (protos.length) {
							const fs = await import("node:fs");
							const path = await import("node:path");
							const dir = path.resolve(".prd");
							fs.mkdirSync(dir, { recursive: true });
							const names: string[] = [];
							protos.forEach((p, i) => {
								const name = i === 0 ? "prototype.html" : `prototype-${i}.html`;
								fs.writeFileSync(path.join(dir, name), p, "utf8");
								names.push(`.prd/${name}(${Math.round(p.length / 1024)}KB)`);
							});
							notes.push(`内嵌原型已还原：${names.join("、")}。人在浏览器打开可走查交互；要分析原型 DOM 直接 read 该文件（页签 data-tab、按钮、表格都在静态 HTML 里）。`);
						}
					} catch { notes.push("原型还原失败（只读盘不可写？），正文不受影响。"); }
				}

				const suffix = notes.length ? `\n\n---\n${notes.join("\n")}` : "";
				return { content: [{ type: "text", text: text.slice(0, MAX_CHARS) + suffix }] };
			} catch (e) {
				return { content: [{ type: "text", text: `抓取失败: ${e instanceof Error ? e.message : e}` }], isError: true };
			}
		},
	});
}

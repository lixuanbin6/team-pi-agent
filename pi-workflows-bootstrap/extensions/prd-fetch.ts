// PRD 只读抓取：白名单域名（云效工单里出现的 PRD 分享页），纯 fetch 无写路径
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

export default function prdFetch(pi: ExtensionAPI) {
	pi.registerTool({
		name: "prd_fetch",
		label: "PRD 网页读取",
		description: "读取 PRD 分享页全文（只读，白名单域名：" + ALLOWED_HOSTS.join("、") + "）。传工单描述里的 PRD URL。",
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
				return { content: [{ type: "text", text: text.slice(0, MAX_CHARS) }] };
			} catch (e) {
				return { content: [{ type: "text", text: `抓取失败: ${e instanceof Error ? e.message : e}` }], isError: true };
			}
		},
	});
}

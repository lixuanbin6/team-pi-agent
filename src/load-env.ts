// load-env.ts — 内核启动最早期加载 WF_ROOT/.env（必须在其他模块之前执行）
//
// 为什么存在：kernel 由 launchd（com.team-pi-agent.kernel）常驻拉起，launchd 环境不会
// 自动 source ~/.pi/workspaces/.env——2026-12-10 发现 elastic-test/prod 扩展因
// ELASTIC_TEST_MCP_CMD/SCRIPT 缺失而整体不注册（G1 去硬编码默认值后的回归），
// testlog_search_trace 等工具从 tester/logbot 角色中消失。
//
// 语义：只注入「当前进程尚不存在」的变量（process.env[k] ??= v）——
// launchd plist / 手动 export / TEAM_PI_* 的显式配置优先级永远更高。
// 格式：KEY=VALUE 行，支持单/双引号包裹与行内 # 注释；空行与 # 开头跳过。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { WF_ROOT } from "./core/paths";

// 两处候选：WF_ROOT/.env（新惯例，隔离测试天然隔离）+ 其父目录 .env（存量惯例，
// ELASTIC_*/PI_DEV_REPO 等机器侧变量在 ~/.pi/workspaces/.env）。都注入、都不覆盖。
const envFiles = [join(dirname(WF_ROOT), ".env"), join(WF_ROOT, ".env")];
let totalInjected = 0;
for (const envFile of envFiles) {
	if (!existsSync(envFile)) continue;
	try {
		const lines = readFileSync(envFile, "utf8").split(/\r?\n/);
		let injected = 0;
		for (const raw of lines) {
			const line = raw.trim();
			if (!line || line.startsWith("#")) continue;
			const eq = line.indexOf("=");
			if (eq <= 0) continue;
			const key = line.slice(0, eq).trim();
			let value = line.slice(eq + 1).trim();
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
			if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))))
				value = value.slice(1, -1);
			if (process.env[key] === undefined) {
				process.env[key] = value;
				injected++;
				totalInjected++;
			}
		}
		if (injected > 0) console.log(`[load-env] ${envFile} 注入 ${injected} 个变量（不覆盖已有）`);
	} catch (e) {
		console.error(`[load-env] ${envFile} 解析失败（忽略，不影响启动）:`, e instanceof Error ? e.message : String(e));
	}
}
if (totalInjected > 0) console.log(`[load-env] 共注入 ${totalInjected} 个变量`);

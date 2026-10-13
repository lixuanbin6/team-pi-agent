import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn, type ChildProcess } from "node:child_process";

type SubAgentResult = { ok: boolean; output: string; error?: string };

async function runSubAgent(
	cwd: string,
	prompt: string,
	tools: string,
	maxMinutes: number,
	signal: AbortSignal,
): Promise<SubAgentResult> {
	const piBin = process.env.PI_BIN || "/Users/lixb/.local/bin/pi-bin";
	const nodeBin = process.execPath;
	const scriptPath = piBin;
	const args = [
		scriptPath,
		"-a", "--no-session",
		"--provider", process.env.PI_PROVIDER || "zai",
		"--model", process.env.PI_MODEL || "glm-5.2",
		"--thinking", "high",
		"--tools", tools,
		"-p", prompt,
	];

	return new Promise((resolve) => {
		const child: ChildProcess = spawn(nodeBin, args, {
			cwd,
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env },
			shell: false,
		});

		const stdout: string[] = [];
		const stderr: string[] = [];
		let timed = false;

		const timer = setTimeout(() => {
			timed = true;
			child.kill("SIGTERM");
		}, maxMinutes * 60_000);

		signal.addEventListener("abort", () => {
			child.kill("SIGTERM");
		});

		child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk.toString()));
		child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));

		child.on("close", (code) => {
			clearTimeout(timer);
			const output = stdout.join("");
			if (timed || code !== 0) {
				resolve({ ok: false, output, error: stderr.join("") || `exit ${code}` });
			} else {
				resolve({ ok: true, output });
			}
		});

		child.on("error", (err) => {
			clearTimeout(timer);
			resolve({ ok: false, output: "", error: err.message });
		});
	});
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "spawn_subagent",
		label: "Spawn Sub-Agent",
		description:
			"Run a sub-agent with a self-contained prompt in a child Pi process. Returns the full output. Use for parallel task execution from a plan. Each sub-agent gets its own session and zero context — the prompt must be fully self-contained.",
		parameters: Type.Object({
			prompt: Type.String({
				description: "Self-contained prompt for the sub-agent. Include file paths, patterns to follow, and constraints.",
			}),
			tools: Type.Optional(Type.String({
				description: "Comma-separated tool allowlist (default: read,write,edit,bash,grep,find,ls)",
			})),
			cwd: Type.Optional(Type.String({
				description: "Working directory for the sub-agent (default: current cwd)",
			})),
			timeout_minutes: Type.Optional(Type.Number({
				description: "Max minutes before killing the sub-agent (default: 10)",
			})),
		}),
		async execute(toolCallId, params, signal) {
			const dir = params.cwd || process.cwd();
			const toolList = params.tools || "read,write,edit,bash,grep,find,ls";
			const maxMinutes = params.timeout_minutes || 10;

			pi.setStatus?.("subagent", `Running sub-agent in ${dir}...`);

			const result = await runSubAgent(dir, params.prompt, toolList, maxMinutes, signal);

			pi.setStatus?.("subagent", "");

			const maxOutput = 20_000;
			const truncated = result.output.length > maxOutput;
			const text = truncated ? result.output.slice(0, maxOutput) + "\n[TRUNCATED]" : result.output;

			return {
				content: [
					{ type: "text", text: result.ok ? text : `SUB-AGENT FAILED: ${result.error}\n\nPartial output:\n${text}` },
				],
				details: { ok: result.ok, truncated },
				isError: !result.ok,
			};
		},
	});

	pi.registerCommand("plan", {
		description: "Generate a task plan and dispatch to sub-agents",
		handler: async (args, ctx) => {
			if (!args) {
				ctx.ui.notify("Usage: /plan <requirement description>", "warn");
				return;
			}
			ctx.ui.notify(`Plan mode: describe the plan for "${args}", then use spawn_subagent tool to dispatch.`, "info");
			await pi.sendMessage(`Generate a development plan for: ${args}\n\nUse the /plan prompt template format. After generating the plan, ask me before dispatching sub-agents.`);
		},
	});
}

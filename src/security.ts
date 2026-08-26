import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

type BashPolicy = { bashAllowlist?: string[]; bashDenylist?: string[] };
const prefix = (pattern: string) => pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;

export function commandAllowed(command: string, policy: BashPolicy): boolean {
  const cmd = command.trim();
  if ((policy.bashDenylist ?? []).some((p) => cmd.includes(prefix(p)))) return false;
  if (!policy.bashAllowlist?.length) return true;
  // ponytail: reviewer/ops 不需要管道或命令组合；出现 shell 元字符一律拒绝，避免 allowlist 前缀绕过
  if (/[;&|`$<>\n]/.test(cmd)) return false;
  return policy.bashAllowlist.some((p) => cmd.startsWith(prefix(p)));
}

export function createSafeBash(cwd: string, policy: BashPolicy) {
  const base = createBashToolDefinition(cwd);
  const safe: any = {
    ...base,
    name: "safe_bash",
    label: "Safe Bash",
    description: `${base.description} Commands are restricted by the active role policy.`,
    async execute(id: string, params: { command: string; timeout?: number }, signal: AbortSignal | undefined, onUpdate: any, ctx: any) {
      if (!commandAllowed(params.command, policy)) return {
        content: [{ type: "text", text: `ROLE_BOUNDARY: bash command rejected: ${params.command}` }],
        details: {}, isError: true,
      };
      return base.execute(id, params, signal, onUpdate, ctx);
    },
  };
  return safe;
}

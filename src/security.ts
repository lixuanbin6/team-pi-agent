import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

type BashPolicy = { bashAllowlist?: string[]; bashDenylist?: string[] };

// ponytail: 模式形如 "python3 *es_query*"——按 * 切段，段间按序子串匹配（首段锚开头，末段锚结尾）
function matchesPattern(cmd: string, pattern: string): boolean {
  const parts = pattern.split("*").filter(Boolean);
  if (!parts.length) return true;
  let rest = cmd;
  if (!rest.startsWith(parts[0])) return false;
  rest = rest.slice(parts[0].length);
  for (let i = 1; i < parts.length; i++) {
    const idx = rest.indexOf(parts[i]);
    if (idx < 0) return false;
    rest = rest.slice(idx + parts[i].length);
  }
  return pattern.endsWith("*") || rest.length === 0;
}

export function commandAllowed(command: string, policy: BashPolicy): boolean {
  const cmd = command.trim();
  // ponytail: denylist 用子串语义（段全部出现即拒），防 "mvn x && git push" 绕过
  if ((policy.bashDenylist ?? []).some((p) => p.split("*").filter(Boolean).every((seg) => cmd.includes(seg)))) return false;
  if (!policy.bashAllowlist?.length) return true;
  // ponytail: 白名单角色不需要管道/组合；shell 元字符一律拒，避免前缀伪装绕过
  if (/[;&|`$<>\n]/.test(cmd)) return false;
  return policy.bashAllowlist.some((p) => matchesPattern(cmd, p));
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

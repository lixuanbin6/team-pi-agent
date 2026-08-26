// smoke.ts — 验证 AgentSession SDK + GLM 跑通。成功即地基成立。
// ponytail: createAgentSession 是官方入口，默认读 ~/.pi/agent（auth/models/settings 全继承）。
import { createAgentSession } from "@earendil-works/pi-coding-agent";

const { session } = await createAgentSession({ cwd: "/tmp" });
const seen: string[] = [];
session.subscribe((e: any) => { if (e?.type) seen.push(e.type); });

await session.prompt("Reply with exactly: OK");
await session.waitForIdle();
console.log("events:", [...new Set(seen)].join(","));
session.dispose();
process.exit(0);

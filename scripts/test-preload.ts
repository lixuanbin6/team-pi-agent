// scripts/test-preload.ts — bun test 的 preload（见 bunfig.toml）
//
// 作用：在任何测试文件被求值之前，把 PI_WORKFLOWS_ROOT / TEAM_PI_AGENT_DIR 指到临时目录，
// 并放入让 core/workflow.ts 能加载的最小夹具。
//
// 为什么需要：core/paths 在【模块加载期】读取 PI_WORKFLOWS_ROOT 并固化成常量；core/workflow.ts 在
// 模块加载期读 workflow.json / roles.json。`bun test` 全量运行时多个测试文件共享一个进程，谁先导入
// 这些模块，路径就按当时的环境变量定下来——之后别的测试文件再设 env 已经晚了。
// 2026-12-07 实际发生：bus.test.ts 自己设了 env，但另一个文件先导入了 paths，emit 把 11 行测试事件
// 写进了生产台账 ~/.pi/workspaces/pi-workflows/events/。而在此之前，fanout.test.ts 等单测一直是
// 靠【读生产的 roles.json / workflow.json】才能通过——「不写生产」成立，「不依赖生产」并不成立。
//
// 规则：只在变量【未设置】时才设。集成测试启动器（scripts/run-integration.sh）显式设置了这两个变量
// 并要求路径里带特定标记，这里绝不覆盖它。
//
// 临时目录：os.tmpdir() 下 mkdtemp（TMPDIR 指向 .ekko-tmp 时就在仓库内的 .ekko-tmp/ 下，已 gitignore）。
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.PI_WORKFLOWS_ROOT || !process.env.TEAM_PI_AGENT_DIR) {
  const iso = mkdtempSync(join(tmpdir(), "team-pi-agent-test-"));
  const wf = process.env.PI_WORKFLOWS_ROOT ?? join(iso, "wf");
  const agent = process.env.TEAM_PI_AGENT_DIR ?? join(iso, "agent");
  process.env.PI_WORKFLOWS_ROOT = wf;
  process.env.TEAM_PI_AGENT_DIR = agent;
  mkdirSync(wf, { recursive: true });
  mkdirSync(agent, { recursive: true });
  // core/workflow.ts 加载期要读这两个文件（只 JSON.parse，不校验内容）。放最小结构，不放任何真实角色数据。
  // 角色名 explorer：fanout 的默认角色，fanout.test.ts 的入口守卫需要它存在。
  writeFileSync(join(wf, "workflow.json"), JSON.stringify({
    picked: { role: "explorer", auto: true }, confirmed: { gate: "human" }, developing: { role: "explorer", auto: false },
    done: { role: "explorer", auto: true, gate: "review-pass" }, cased: { role: "explorer", auto: true },
    testing: { role: "explorer", auto: true, gate: "test-pass" }, deployed: { gate: "human" },
  }));
  writeFileSync(join(wf, "roles.json"), JSON.stringify({
    explorer: { displayName: "explorer", cwd: "$repo", readOnly: true, model: "fake/m:low", systemPrompt: "test fixture", tools: [] },
  }));
  console.log(`[test-preload] 未设置隔离目录，已指向临时目录 ${iso}`);
}

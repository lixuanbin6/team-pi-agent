// runner-agent.e2e.test.ts — 模式 C H2+H3 端到端（关键链路）：中心入队 → 代理 poll 领取 → 本机执行 → result 回传 → 中心 resolve
// 隔离：测试进程内起 Bun.serve 挂真实 runnerRoutes（hub 函数全真，runners.json 指向 tmp）；
//   两个代理子进程（bun src/runner-agent.ts）：一个信任模式（AUTO_APPROVE=1）跑 read/bash，一个无确认跳过
//   （stdin ignore → 非交互默认拒绝）验证确认卡拒绝路径。队列与路由均在同进程内存，HTTP 只过协议层。
import { describe, expect, test, afterAll } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runnerRoutes } from "./routes/runner";
import { listRunners, enqueueForRunner, __resetRunnerQueueForTest, type RemoteCallResult } from "./core/runner-hub";

const DIR = mkdtempSync(join(tmpdir(), "runner-e2e-"));
const RUNNERS_FILE = join(DIR, "runners.json");
const READ_TARGET = join(DIR, "e2e-target.txt");
writeFileSync(READ_TARGET, "e2e 文件内容 OK\n");

// hub 全真：路由表 + 内存队列 + runners.json（tmp）。runnersFile() 是函数式取值，直接改 env 即隔离。
process.env.TEAM_PI_RUNNERS_FILE = RUNNERS_FILE;

const routes = runnerRoutes();
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const key = `${req.method} ${new URL(req.url).pathname}`;
    const handler = routes[key as keyof typeof routes];
    if (!handler) return new Response("not found", { status: 404 });
    return handler(req);
  },
});
const CENTER = `http://127.0.0.1:${server.port}`;

const childEnv = (name: string, over: Record<string, string>) => ({
  ...process.env,
  TEAM_PI_CENTER_URL: CENTER,
  AGENT_RUNNER_NAME: name,
  AGENT_RUNNER_STATE_FILE: join(DIR, `agent-state-${name}.json`), // 一代理一状态文件（同机双代理不串身份）
  AGENT_RUNNER_POLL_MS: "150",
  ...over,
});
const children: ChildProcess[] = [];
const spawnAgent = (name: string, over: Record<string, string> = {}) => {
  const child = spawn(process.execPath, [join(import.meta.dir, "../runner-client/agent.ts")], {
    env: childEnv(name, over),
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  child.stdout?.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr?.on("data", (d: Buffer) => { out += d.toString(); });
  child.on("exit", (_c: number | null) => { void _c; });
  (child as ChildProcess & { __log: () => string }).__log = () => out;
  return child;
};

const withTimeout = <T>(p: Promise<T>, ms = 15_000, label = ""): Promise<T> =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`E2E 超时（${label}）`)), ms)).then(() => { throw new Error(`E2E 超时（${label}）`); })]);

async function waitForOnline(name: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (listRunners().some((r) => r.name === name && r.online)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  for (const c of children) console.error(`[child ${c.pid}] ${(c as ChildProcess & { __log: () => string }).__log()}`);
  throw new Error(`E2E 超时：代理 ${name} 未注册/上线`);
}

afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  server.stop(true);
  __resetRunnerQueueForTest();
  delete process.env.TEAM_PI_RUNNERS_FILE;
  rmSync(DIR, { recursive: true, force: true });
});

describe("端到端：中心工具调用 → 代理执行 → 结果回传", () => {
  test("信任模式代理：read 真实读临时文件回传内容 + bash echo 回传输出（全链路 HTTP）", async () => {
    spawnAgent("e2e-auto", { AGENT_RUNNER_AUTO_APPROVE: "1" });
    await waitForOnline("e2e-auto");

    // ① read：云端入队 → 代理 poll 领取 → 真实读 tmp 文件 → result 回传 → enqueue promise resolve
    const readRes: RemoteCallResult = await withTimeout(
      enqueueForRunner({ callId: "e2e-read-1", tool: "read", args: { path: READ_TARGET } }),
      15_000, "read 全链路",
    );
    expect(readRes.ok).toBe(true);
    expect(readRes.result).toContain("e2e 文件内容 OK");

    // ② bash：确认卡走信任模式，echo 输出原样回传（exit=0）
    const bashRes: RemoteCallResult = await withTimeout(
      enqueueForRunner({ callId: "e2e-bash-1", tool: "bash", args: { command: "echo e2e-bash-ok" } }),
      15_000, "bash 全链路",
    );
    expect(bashRes.ok).toBe(true);
    expect(String(bashRes.result)).toContain("e2e-bash-ok");

    // ③ 能力不匹配不下发：代理未声明的能力不会被该代理领取（最终超时 reject，这里只验证不被领取后仍挂起）
    //    （不单独跑 120s 超时；未声明能力的拒绝语义已在 queue/guard 单测覆盖）
  }, 30_000);

  test("poll 即心跳 + 确认卡拒绝路径：无 AUTO_APPROVE 且 stdin 不可交互 → write 被拒，云端拿到「用户拒绝执行」", async () => {
    // 双代理在线断言（poll 即心跳：代理从未发过 heartbeat 请求，在线状态完全由 poll/result 维持）
    spawnAgent("e2e-ask"); // 不带 AUTO_APPROVE；stdio ignore → 确认卡安全默认拒绝
    await waitForOnline("e2e-ask");
    await new Promise((r) => setTimeout(r, 400)); // 等至少一轮空 poll
    const online = listRunners().filter((r) => r.name.startsWith("e2e-") && r.online).map((r) => r.name);
    expect(online).toContain("e2e-auto");
    expect(online).toContain("e2e-ask");

    // 广播队列下信任代理也声明 write 会抢先领走——先终止它（不再 poll 即不再领调用），
    // 让 write 只可能被 e2e-ask（非信任模式）承接。中心在线判定有 90s 窗口，但死进程不再 poll 就领不到。
    children[0]?.kill("SIGKILL"); // children[0] = e2e-auto
    await new Promise((r) => setTimeout(r, 200)); // 等它退出，避免竞态
    const denyRes: RemoteCallResult = await withTimeout(
      enqueueForRunner({ callId: "e2e-deny-1", tool: "write", args: { path: join(DIR, "never.txt"), content: "x" } }),
      15_000, "确认拒绝全链路",
    );
    expect(denyRes.ok).toBe(false);
    expect(denyRes.error).toBe("用户拒绝执行");
    expect(existsSync(join(DIR, "never.txt"))).toBe(false); // 文件确实没被写
  }, 30_000);
});

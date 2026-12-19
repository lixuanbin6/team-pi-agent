# 频道会话上下文治理（第 0 步 + 第 1 步）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 企微频道会话按任务自动换线（代码摘录交接），大工具结果落盘不进上下文，频道里的提问不再挂起。

**架构：** 换线判定与交接摘录是纯函数（`channel-line.ts`），由频道消息处理器在入站时调用，复用 `/new` 的开线动作；工具结果落盘是一个只装配给频道会话的 pi 内联扩展（`tool_result` 钩子）；提问不挂起是在挂起提问的唯一入口按会话键分流。

**技术栈：** bun + TypeScript，pi SDK 1.8.0（`tool_result` 事件），bun:test；集成测试走 `src/unattended.integration.test.ts` 的假模型 + 假 adapter。

**规格：** `docs/PLAN-CHANNEL-CONTEXT.md`（本计划实现其中 CC-5、CC-1、CC-1b、CC-3；CC-2、CC-4 属第 2 步，不在本计划内）。

## 全局约束

- 实施分支基于已含交接稿拦截修复的 `7daef21`（分支 `feature/channel-context` 已满足）。
- 不新增依赖，不改 pi 引擎；只在 worktree `/Users/lixb/workspace/team-pi-agent/.worktrees/feature-channel-context` 里改，不碰主检出。
- 切线与落盘只对频道会话生效：会话键以 `wecom:` 开头。Web 会话、工单会话、定时任务会话行为不变。
- 配置项与默认值（env，每次使用时读取，不在模块加载期固化）：`CHANNEL_TASK_TTL_MS=1800000`、`CHANNEL_TASK_MAX_MSGS=60`、`CHANNEL_TASK_MAX_TOKENS=60000`、`CHANNEL_TOOL_SPILL_BYTES=8192`；落盘保留前 2048 字节；交接带最近 3 组问答、每个回答截到 2000 字。
- 代码风格随仓库：Tab 缩进、双引号、中文注释；每个任务 TDD（先写失败的测试）并以 commit 结束；提交前 `bun x biome check .` 与 `bun x tsc --noEmit -p tsconfig.json` 通过。
- 不要在工作副本跑 `bun run build:web`。

## 审查重点

1. 隔夜或内核重启后的第一条消息：换线判定只认历史文件里落盘的时间，不认内存里的活跃时间——否则重启后永远不换线。（任务 2、任务 3）
2. 机器人正忙（流式中）或队列里有排队消息时到达的消息：不得换线，否则排队消息会投到已释放的会话。（任务 3）
3. 用户手动 `/new` 或角色配置变更开的新线：第一条消息不得带交接前缀。（任务 4）
4. 落盘截断不能切在多字节字符中间；带 `structuredContent` 的工具结果不能被改写。（任务 5）
5. 频道里会挂起的不止 `ask_user`：工具级放行闸与循环守卫同样不能等。（任务 1）

---

### 任务 1：频道会话里的提问不挂起（CC-5）

**文件：**
- 修改：`src/core/ask-gate.ts`（`createAskUserTool` 的 `execute` 开头）
- 修改：`src/core/inline-extensions.ts`（`askGateExtension`、`loopGuardExtension` 的 `tool_call` 处理器开头）
- 测试：`src/core/ask-gate.test.ts`、`src/core/inline-extensions.test.ts`

- [ ] **步骤 1：在 `src/core/ask-gate.test.ts` 写失败的测试**

```ts
test("频道会话：ask_user 不建卡、不挂起，立即返回改写回复正文的提示", async () => {
  const before = pendingAsks.size;
  const r: any = await createAskUserTool("wecom:测试频道:u1:assistant").execute("c1", { question: "走哪个方案？" });
  expect(pendingAsks.size).toBe(before);
  expect(r.isError).toBeFalsy();
  expect(r.content[0].text).toBe(CHANNEL_ASK_INLINE_HINT);
});
```

在 `src/core/inline-extensions.test.ts` 写失败的测试（沿用文件里的 `captureHandler`）：

```ts
test("频道会话：工具级放行闸不弹卡，直接拒绝并说明", async () => {
  const ask = captureHandler(askGateExtension("wecom:测试频道:u1:assistant", new Set(["bash"])));
  const before = pendingAsks.size;
  const r = await ask({ toolName: "bash", input: { command: "ls" } });
  expect(pendingAsks.size).toBe(before);
  expect(r).toEqual({ block: true, reason: CHANNEL_ASK_DENIED_HINT });
});
test("频道会话：循环守卫不弹卡，直接停止并说明", async () => {
  const loop = captureHandler(loopGuardExtension("wecom:测试频道:u1:assistant", { limit: 2, authTimeoutMs: 60_000 }));
  await loop({ toolName: "prodlog_search", input: { q: "same" } });
  const before = pendingAsks.size;
  const r = await loop({ toolName: "prodlog_search", input: { q: "same" } });
  expect(pendingAsks.size).toBe(before);
  expect(r).toEqual({ block: true, reason: CHANNEL_ASK_STOP_HINT });
});
```

- [ ] **步骤 2：运行测试确认失败**

运行：`bun test src/core/ask-gate.test.ts src/core/inline-extensions.test.ts`
预期：新增 3 例 FAIL（`CHANNEL_ASK_*` 未导出；频道会话下仍建卡挂起——挂起用例会卡到超时，设 `--timeout 3000` 让它快速失败）。

- [ ] **步骤 3：在 `src/core/ask-gate.ts` 实现分流入口与文案**

导出：

```ts
/** 频道会话（企微）判定：会话键以 wecom: 开头。频道里用户看不到提问卡，任何挂起式提问都不等待 */
export const isChannelSession = (key: string | undefined): boolean => Boolean(key?.startsWith("wecom:"));
export const CHANNEL_ASK_INLINE_HINT = "当前是企微频道会话，用户看不到提问卡，本次提问不会等待回答。请把需要确认的问题直接写进回复正文并结束本轮，用户会在下一条消息里回答。";
export const CHANNEL_ASK_DENIED_HINT = "当前是企微频道会话，无法弹卡授权工具调用，本次调用按拒绝处理。请停止该操作，把需要用户确认的内容写进回复正文。";
export const CHANNEL_ASK_STOP_HINT = "当前是企微频道会话，无法弹卡授权。同一调用已连续失败，停止重试，向用户汇报当前进展、卡点和需要用户确认的问题。";
```

在 `createAskUserTool` 的 `execute` 第一行加：

```ts
if (isChannelSession(sessionKey)) return { content: [{ type: "text", text: CHANNEL_ASK_INLINE_HINT }], details: { question: params.question ?? null, questions: params.questions ?? null } };
```

放在生成 askId、建决策记录之前——频道里不建卡、不落决策记录、不进 pending 表。

- [ ] **步骤 4：在 `src/core/inline-extensions.ts` 的两个处理器开头分流**

`askGateExtension`：`if (!askTools.has(event.toolName)) return;` 之后加 `if (isChannelSession(key)) return { block: true, reason: CHANNEL_ASK_DENIED_HINT };`
`loopGuardExtension`：在 `audit(key, "tool.loop.block", …)` 之前加同一判定，返回 `{ block: true, reason: CHANNEL_ASK_STOP_HINT }`（熔断计数照常累加，只是不弹卡、不写审计行「挂起等待用户授权」）。

- [ ] **步骤 5：运行测试确认通过**

运行：`bun test src/core/ask-gate.test.ts src/core/inline-extensions.test.ts`
预期：全部 PASS（Web 会话的 ask 用例不变）。

- [ ] **步骤 6：Commit**

```bash
git add src/core/ask-gate.ts src/core/ask-gate.test.ts src/core/inline-extensions.ts src/core/inline-extensions.test.ts
git commit -m "fix(channels): 频道会话里的提问不挂起——ask_user/工具放行/循环守卫按会话键分流，杜绝排队死锁"
```

---

### 任务 2：换线判定（纯函数，CC-1）

**文件：**
- 创建：`src/core/channel-line.ts`
- 测试：`src/core/channel-line.test.ts`

- [ ] **步骤 1：写失败的测试 `src/core/channel-line.test.ts`**

```ts
describe("channelLineConfig：env 覆盖与默认值", () => {
  test("默认：30 分钟 / 60 条 / 6 万 token；env 可覆盖", () => {
    const { ttlMs, maxMsgs, maxTokens } = channelLineConfig();
    expect([ttlMs, maxMsgs, maxTokens]).toEqual([1_800_000, 60, 60_000]);
    process.env.CHANNEL_TASK_TTL_MS = "1000"; process.env.CHANNEL_TASK_MAX_MSGS = "5"; process.env.CHANNEL_TASK_MAX_TOKENS = "700";
    expect(channelLineConfig()).toEqual({ ttlMs: 1000, maxMsgs: 5, maxTokens: 700 });
    delete process.env.CHANNEL_TASK_TTL_MS; delete process.env.CHANNEL_TASK_MAX_MSGS; delete process.env.CHANNEL_TASK_MAX_TOKENS;
  });
});
describe("shouldRotateChannelLine", () => {
  const now = Date.parse("2026-12-19T10:00:00.000Z");
  test("空闲超过 TTL → ttl；TTL 内 → 不换", () => {
    expect(shouldRotateChannelLine({ lastMsgAt: now - 1_800_001, msgCount: 1, estTokens: 1, now })).toBe("ttl");
    expect(shouldRotateChannelLine({ lastMsgAt: now - 1_799_999, msgCount: 1, estTokens: 1, now })).toBeNull();
  });
  test("消息数或估算 token 超预算 → budget", () => {
    expect(shouldRotateChannelLine({ lastMsgAt: now, msgCount: 61, estTokens: 1, now })).toBe("budget");
    expect(shouldRotateChannelLine({ lastMsgAt: now, msgCount: 1, estTokens: 60_001, now })).toBe("budget");
  });
  test("空线（没有消息时间）→ 不换：首次对话、刚被 /new 或角色变更开出的线都不换", () => {
    expect(shouldRotateChannelLine({ lastMsgAt: null, msgCount: 0, estTokens: 0, now })).toBeNull();
  });
});
describe("lastMsgAtOf / estimateHistTokens", () => {
  test("取最后一条消息的落盘时间；坏时间 → null", () => {
    expect(lastMsgAtOf([{ at: "2026-12-19T09:00:00.000Z", role: "user", who: "user", text: "x" }, { at: "2026-12-19T09:30:00.000Z", role: "prodlogbot", who: "assistant", text: "y" }])).toBe(Date.parse("2026-12-19T09:30:00.000Z"));
    expect(lastMsgAtOf([])).toBeNull();
    expect(lastMsgAtOf([{ at: "不是时间", role: "user", who: "user", text: "x" }])).toBeNull();
  });
  test("估算随文本增长：6000 个汉字 > 3000 token", () => {
    expect(estimateHistTokens([{ at: "", role: "user", who: "user", text: "汉".repeat(6000) }])).toBeGreaterThan(3000);
  });
});
```

- [ ] **步骤 2：运行确认失败**

运行：`bun test src/core/channel-line.test.ts`
预期：FAIL，报错模块不存在。

- [ ] **步骤 3：实现 `src/core/channel-line.ts`**

导出：

```ts
export interface ChannelLineConfig { ttlMs: number; maxMsgs: number; maxTokens: number }
export function channelLineConfig(): ChannelLineConfig; // 每次调用读 env，非法或缺失用默认值
export function shouldRotateChannelLine(input: { lastMsgAt: number | null; msgCount: number; estTokens: number; now: number; cfg?: ChannelLineConfig }): "ttl" | "budget" | null;
export function lastMsgAtOf(msgs: HistMsg[]): number | null; // 最后一条消息的 at（ISO）→ 毫秒；解析不了 → null
export function estimateHistTokens(msgs: HistMsg[]): number; // 把瘦历史映射成会话消息形状后交给 auto-compact.ts 的 estimateContextTokensCjk
```

规则：`lastMsgAt` 为 null → 一律 null；`now - lastMsgAt > cfg.ttlMs` → `"ttl"`；`msgCount > cfg.maxMsgs || estTokens > cfg.maxTokens` → `"budget"`；否则 null。

- [ ] **步骤 4：运行确认通过**

运行：`bun test src/core/channel-line.test.ts`
预期：全部 PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/core/channel-line.ts src/core/channel-line.test.ts
git commit -m "feat(channels): 频道会话换线判定（纯函数）——空闲 TTL 与单线预算，判定依据只认落盘时间"
```

---

### 任务 3：入站时自动换线（CC-1）

**文件：**
- 修改：`src/core/history.ts`（`HistFile` 增加可选字段 `carryFrom?: number`）
- 修改：`src/core/channels.ts`（`/new` 分支抽成 `openNewLine`；入站处理里加 `maybeRotateChannelLine`）
- 测试：`src/unattended.integration.test.ts`

- [ ] **步骤 1：写失败的集成测试（加在「B4：企微处理器」describe 末尾）**

```ts
test("频道会话按任务自动换线：空闲超过 TTL → 开新线并释放旧会话；TTL 内不换（2026-12-19 CC-1）", async () => {
  const { maxSeqInDir } = await import("./core/history");
  const key = "wecom:换线频道:u-rot:assistant";
  await drive(channels.makeChannelHandler(), "第一条", "换线频道", "u-rot");
  const first = agent.sessions.get(key);
  process.env.CHANNEL_TASK_TTL_MS = "600000";
  try {
    await drive(channels.makeChannelHandler(), "紧接着", "换线频道", "u-rot"); // TTL 内：不换线
    expect(agent.sessions.get(key)).toBe(first);
    expect(maxSeqInDir(key)).toBe(1);
    process.env.CHANNEL_TASK_TTL_MS = "1";
    await sleep(1100); // 超过 TTL
    const replies = (await drive(channels.makeChannelHandler(), "隔了一会儿", "换线频道", "u-rot")).join("|");
    expect(replies).toContain("回复:"); // 新线照常回复
    expect(agent.sessions.get(key)).not.toBe(first); // 旧会话已释放，新线建了新会话
    expect(maxSeqInDir(key)).toBe(2);
  } finally { delete process.env.CHANNEL_TASK_TTL_MS; }
}, 30_000);

test("机器人正忙时到达的消息不触发换线：照常排队，队列清空后仍在原线（2026-12-19 CC-1）", async () => {
  const { maxSeqInDir } = await import("./core/history");
  const key = "wecom:忙线频道:u-busy:assistant";
  process.env.CHANNEL_TASK_TTL_MS = "1";
  try {
    const p = drive(channels.makeChannelHandler(), "HANG 慢任务", "忙线频道", "u-busy");
    await sleep(300);
    expect(agent.sessions.get(key)?.agent.state.isStreaming).toBe(true);
    await drive(channels.makeChannelHandler(), "排队的那条", "忙线频道", "u-busy");
    expect(agent.pendingQueue(key)).toHaveLength(1);
    hangs.shift()!.release("慢任务完成");
    await p;
    await sleep(1500); // 等 drain 交付排队消息
    expect(agent.pendingQueue(key)).toHaveLength(0);
    expect(maxSeqInDir(key)).toBe(1);
  } finally { delete process.env.CHANNEL_TASK_TTL_MS; }
}, 30_000);
```

- [ ] **步骤 2：运行确认失败**

运行：`bash scripts/run-integration.sh unattended`
预期：两个新用例 FAIL（第一例 `maxSeqInDir` 仍为 1；第二例因尚无换线逻辑而 PASS 也算——它锁的是不变量），其余通过。

- [ ] **步骤 3：`src/core/history.ts` 给 `HistFile` 加字段**

`carryFrom?: number`——本线由自动换线开启时，记上一条线的 seq；手动 `/new`、角色变更开线不设。

- [ ] **步骤 4：`src/core/channels.ts` 抽出开线动作并接入换线**

导出：

```ts
/** 开新线（/new 与自动换线共用）：写空历史、seq+1、置为当前线；会话空闲时释放旧会话 */
export function openNewLine(key: string, opts?: { carryFrom?: number }): number;
/** 入站时的换线判定：仅频道会话；忙碌（流式中/有排队/队列暂停）不换；返回是否换了与原因 */
export function maybeRotateChannelLine(key: string): { rotated: boolean; reason: "ttl" | "budget" | null };
```

`/new` 分支改为调用 `openNewLine(key0)`（行为不变：不设 `carryFrom`）。
`maybeRotateChannelLine`：读当前线 `readHistFile(histFile(key, curSeq(key)))` 的 `msgs`，调任务 2 的三个函数得 `reason`；`reason` 为 null 或 `key` 不以 `wecom:` 开头 → 不换；`sessions.get(key)?.agent.state.isStreaming || pendingQueue(key).length > 0 || isQueuePaused(key)` → 不换；否则 `const prev = curSeq(key); const next = openNewLine(key, { carryFrom: prev }); console.log(...)`。
在处理器里 `await runRole(tid, roleName)` 之前调用 `maybeRotateChannelLine(key)`（放在「角色配置变更开新线」那段之后——刚开出的空线不会被再次换线）。

- [ ] **步骤 5：运行确认通过**

运行：`bash scripts/run-integration.sh unattended`
预期：全部 PASS。

- [ ] **步骤 6：Commit**

```bash
git add src/core/history.ts src/core/channels.ts src/unattended.integration.test.ts
git commit -m "feat(channels): 频道会话按任务自动换线——空闲或超预算时复用 /new 开线，忙碌与排队时不换"
```

---

### 任务 4：交接用代码摘录（CC-1b）

**文件：**
- 修改：`src/core/channel-line.ts`（新增 `buildCarryOverPrefix`、`carryOverPrefixFor`）
- 修改：`src/core/channels.ts`（换线后的第一条消息带前缀）
- 测试：`src/core/channel-line.test.ts`、`src/unattended.integration.test.ts`

- [ ] **步骤 1：写失败的单元测试**

```ts
describe("buildCarryOverPrefix", () => {
  const m = (who: string, text: string, at = "2026-12-19T09:00:00.000Z"): HistMsg => ({ at, role: "r", who, text });
  test("只取用户问题与该轮最终回答：跳过进度播报、系统注入、计划卡；最多 3 组，按时间正序", () => {
    const out = buildCarryOverPrefix([
      m("system", "📎 已注入工单身份"), m("user", "问题一"), m("assistant", "进度播报"), m("assistant", "最终回答一"),
      m("user", "问题二"), m("assistant", "最终回答二"), m("user", "问题三"), m("assistant", "最终回答三"),
      m("user", "问题四"), m("assistant", "最终回答四"),
    ]);
    expect(out).toContain("<previous-task>");
    expect(out.indexOf("问题二")).toBeLessThan(out.indexOf("问题三"));
    expect(out).not.toContain("问题一"); expect(out).not.toContain("进度播报"); expect(out).not.toContain("已注入工单身份");
    expect(out.match(/\[问\]/g)).toHaveLength(3);
  });
  test("回答截到 2000 字；空历史 → 空串", () => {
    expect(buildCarryOverPrefix([m("user", "问"), m("assistant", "长".repeat(5000))])).not.toContain("长".repeat(2001));
    expect(buildCarryOverPrefix([])).toBe("");
  });
});
```

- [ ] **步骤 2：运行确认失败**

运行：`bun test src/core/channel-line.test.ts`
预期：新用例 FAIL（函数不存在）。

- [ ] **步骤 3：实现**

```ts
export function buildCarryOverPrefix(prevMsgs: HistMsg[], opts?: { pairs?: number; maxAnswerChars?: number }): string; // 默认 3 / 2000
```

输出格式（固定文案）：

```
<previous-task>
以下是上一个任务（同一会话上一条对话线）的最后 N 组问答原文，仅供接续理解；与本条消息无关的内容不要主动提起：
[问] <用户原文（截 2000 字）>
[答] <该轮最后一条 assistant 文本（截 2000 字）>
…
</previous-task>

```

配对规则：从末尾往前走，遇到的第一条 assistant 文本即该轮最终回答，再往前的第一条 user 文本是该轮问题；两者之间与之外的 assistant（进度播报）、system、plan 一律不取；没有回答的问题跳过。

- [ ] **步骤 4：写失败的集成测试并接线**

集成测试（`unattended.integration.test.ts`，fakeLLM 里加一个数组 `seenPrompts` 记录每次请求最后一条 user 文本）：

```ts
test("自动换线后的第一条消息带交接前缀，之后不带；手动 /new 后不带（2026-12-19 CC-1b）", async () => {
  const key = "wecom:交接频道:u-carry:assistant";
  await drive(channels.makeChannelHandler(), "旧任务的问题", "交接频道", "u-carry");
  process.env.CHANNEL_TASK_TTL_MS = "1";
  try {
    await sleep(1100);
    await drive(channels.makeChannelHandler(), "新任务第一条", "交接频道", "u-carry");
    const first = seenPrompts.at(-1)!;
    expect(first).toContain("<previous-task>"); expect(first).toContain("旧任务的问题"); expect(first).toContain("回复:旧任务的问题");
    process.env.CHANNEL_TASK_TTL_MS = "600000"; // 后续消息不要再触发换线
    await drive(channels.makeChannelHandler(), "新任务第二条", "交接频道", "u-carry");
    expect(seenPrompts.at(-1)).not.toContain("<previous-task>");
  } finally { delete process.env.CHANNEL_TASK_TTL_MS; }
  await drive(channels.makeChannelHandler(), "/new", "交接频道", "u-carry");
  await drive(channels.makeChannelHandler(), "手动开线后第一条", "交接频道", "u-carry");
  expect(seenPrompts.at(-1)).not.toContain("<previous-task>");
}, 30_000);
```

`channel-line.ts` 再导出：

```ts
/** 当前线是否需要交接前缀：本线由自动换线开启（carryFrom 已记）且还没有用户消息 */
export function carryOverPrefixFor(key: string): string;
```

实现：读当前线 `readHistFile(histFile(key, curSeq(key)))`；`carryFrom` 未设或 `msgs` 里已有 `who === "user"` → 返回空串；否则 `buildCarryOverPrefix(loadHist(key, hf.carryFrom))`。
`src/core/channels.ts` 处理器里，在 `appendHist(key, "user", …)` 之前计算 `const carry = carryOverPrefixFor(key);`，prompt 文本改为 `${carry}${memReinject}${promptText}`。

- [ ] **步骤 5：运行确认通过**

运行：`bun test src/core/channel-line.test.ts && bash scripts/run-integration.sh unattended`
预期：全部 PASS。

- [ ] **步骤 6：Commit**

```bash
git add src/core/channel-line.ts src/core/channel-line.test.ts src/core/channels.ts src/unattended.integration.test.ts
git commit -m "feat(channels): 自动换线带代码摘录的交接前缀（上一线最近 3 组问答原文），仅首条消息、仅自动换线"
```

---

### 任务 5：工具结果落盘（CC-3）

**文件：**
- 创建：`src/core/tool-result-spill.ts`
- 修改：`src/core/agent.ts`（`extensionFactories` 里按会话装配）
- 测试：`src/core/tool-result-spill.test.ts`

- [ ] **步骤 1：写失败的测试 `src/core/tool-result-spill.test.ts`**

```ts
function capture(ext: { factory: (pi: any) => void }) { let h: (e: any) => any = () => undefined; ext.factory({ on: (_ev: string, f: (e: any) => any) => { h = f; } }); return h; }
const big = ("日志行".repeat(10) + "\n").repeat(1500); // 约 13.5 万字节

test("超过阈值：只留前 2048 字节（行边界、不切坏多字节字符）+ 说明；全文落盘与原文一致", async () => {
  const dir = mkdtempSync(join(tmpdir(), "spill-"));
  const h = capture(toolResultSpillExtension("wecom:测试频道:u1:assistant", { spillDir: dir }));
  const r: any = await h({ toolCallId: "t1", toolName: "testlog_search", input: { q: "x" }, content: [{ type: "text", text: big }], isError: false });
  const kept = r.content[0].text;
  expect(Buffer.byteLength(kept.split("\n\n…（结果过长已截断")[0], "utf8")).toBeLessThanOrEqual(2048);
  expect(kept).toContain("全文已保存：");
  const file = kept.match(/全文已保存：(.+?)。/)![1];
  expect(readFileSync(file, "utf8").endsWith(big)).toBe(true);
  expect(() => new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(kept, "utf8"))).not.toThrow();
});
test("不超过阈值 / 含图片 / 带 structuredContent / 非频道会话 → 不动", async () => {
  const h = capture(toolResultSpillExtension("wecom:测试频道:u1:assistant", { spillDir: mkdtempSync(join(tmpdir(), "spill-")) }));
  expect(await h({ toolCallId: "t", toolName: "read", input: {}, content: [{ type: "text", text: "短结果" }], isError: false })).toBeUndefined();
  expect(await h({ toolCallId: "t", toolName: "x", input: {}, content: [{ type: "image", data: "…", mimeType: "image/png" }], isError: false })).toBeUndefined();
  expect(await h({ toolCallId: "t", toolName: "x", input: {}, content: [{ type: "text", text: big }], structuredContent: { ok: true }, isError: false })).toBeUndefined();
  expect(toolResultSpillForSession("HLKCRM-1:developer")).toEqual([]);
  expect(toolResultSpillForSession("wecom:测试频道:u1:assistant")).toHaveLength(1);
});
```

- [ ] **步骤 2：运行确认失败**

运行：`bun test src/core/tool-result-spill.test.ts`
预期：FAIL，报错模块不存在。

- [ ] **步骤 3：实现 `src/core/tool-result-spill.ts`**

导出：

```ts
export const TOOL_RESULT_SPILL_BYTES = 8192;   // env CHANNEL_TOOL_SPILL_BYTES 可覆盖，每次调用读
export const TOOL_RESULT_KEEP_BYTES = 2048;
export function toolResultSpillExtension(key: string, opts?: { thresholdBytes?: number; keepBytes?: number; spillDir?: string }): { name: "tool-result-spill"; hidden: true; factory: (pi: any) => void };
export const toolResultSpillForSession = (key: string): ReturnType<typeof toolResultSpillExtension>[];
```

处理器（`pi.on("tool_result", …)`）规则：只处理 `content` 全为 text 的结果；文本合计 UTF-8 字节数 > 阈值才处理；`structuredContent` 存在时不动。落盘目录默认 `join(WF_ROOT, "artifacts", <会话键清洗>, "tool-results")`（清洗沿用 `src/wal-log.ts` 的会话键清洗，未导出就导出复用）；文件名 `<yyyyMMdd-HHmmss-SSS>-<toolName>-<序号>.txt`，文件头三行 `# tool: …`、`# args: <入参 JSON 截 500 字>`、`# at: <ISO 时间>`，空一行后接原文。返回 `{ content: [{ type: "text", text: <前 keepBytes 字节的内容 + 说明> }] }`。

截断与说明（固定文案）：先按码点边界截到不超过 keepBytes，再回退到最近一个换行处；说明追加在后面：

```

…（结果过长已截断：共 ${totalChars} 字符、${totalLines} 行。全文已保存：${file}。需要后面的内容请用 read 分段读取，或用 grep 在该文件中检索。）
```

落盘成功后 `console.log` 一行（含会话键、工具名、字符数、文件路径）；写文件失败时不改写结果（原文照常进上下文），并 `console.error` 一行。

- [ ] **步骤 4：在 `src/core/agent.ts` 装配**

`extensionFactories` 数组里、`...nacosGuardForRole(role),` 之后加一行 `...toolResultSpillForSession(key),`（import 自 `./tool-result-spill`）。

- [ ] **步骤 5：运行确认通过**

运行：`bun test src/core/tool-result-spill.test.ts && bun x tsc --noEmit -p tsconfig.json`
预期：全部 PASS，tsc 无报错。

- [ ] **步骤 6：Commit**

```bash
git add src/core/tool-result-spill.ts src/core/tool-result-spill.test.ts src/core/agent.ts
git commit -m "feat(channels): 频道会话工具结果落盘——超过 8KB 只留前 2KB 与文件句柄，全文进 artifacts"
```

---

### 任务 6：全量闸门与设计稿状态

**文件：**
- 修改：`docs/PLAN-CHANNEL-CONTEXT.md`（头部状态）

- [ ] **步骤 1：跑全量闸门**

运行：`bash scripts/verify.sh`
预期：末尾 `verify 汇总` 为「全部通过」。

- [ ] **步骤 2：更新设计稿状态**

把头部状态行改为：`状态：CC-5 / CC-1 / CC-1b / CC-3 已实现（分支 feature/channel-context），待合并上线；CC-2、CC-4 属第 2 步，按上线一周后的观察决定。` 并补一行本计划的路径。

- [ ] **步骤 3：Commit**

```bash
git add docs/PLAN-CHANNEL-CONTEXT.md
git commit -m "docs(plan): 频道会话上下文治理——第 0/1 步已实现，更新状态"
```

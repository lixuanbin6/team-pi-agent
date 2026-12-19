# 企微频道多人使用（群聊分线 + 排队位次提示）实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 subagent-driven-development（推荐）或 executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 群聊里每个人有自己独立的会话线与队列；等待并发槽位时把排位发到企微会话里；并发上限按团队规模调高。

**架构：** 入站消息增加「会话隔离维度」`threadId`（群=群 chatid@发送人，私聊=发送人），会话键、队列、会话页分组改用它，发送目标仍用 `chatId`。并发池排队时触发一次性的钩子，频道处理器据此发一条位次提示。并发上限是部署配置，不改代码。

**技术栈：** bun + TypeScript，bun:test；集成测试走 `src/unattended.integration.test.ts` 的假模型 + 假 adapter。

**规格：** `docs/PLAN-CHANNEL-CONTEXT.md`「多人使用」一节（任务 3 写入）。

## 全局约束

- 基于 main 的 `b53be37`（已含频道会话上下文治理第 0/1 步）。
- 不新增依赖，不改 pi 引擎。
- 私聊行为不变：`threadId` 对私聊等于发送人 userid，会话键与现状逐字节一致。
- 主动发送的目标一律仍用 `chatId`（群=群 chatid，私聊=userid），`threadId` 只用于会话键、队列、会话页分组。
- 群聊 `threadId` 的分隔符固定为 `@`：`<群 chatid>@<发送者 userid>`（不要用 `#`，`#` 已被会话线的 seq 标识占用）。
- 位次提示每轮最多发一次；位次为并发池给出的 1 起的队列位置。
- 代码风格随所在文件现状；每个任务 TDD 并以 commit 结束；提交前 `bun x biome check .` 与 `bun x tsc --noEmit -p tsconfig.json` 通过。
- 不要在工作副本跑 `bun run build:web`。

## 审查重点

1. 旧的群聊会话（按群 chatid 建键）不迁移、不丢失：新键与旧键不同，旧线留在历史目录和会话页。（任务 1）
2. `threadId` 缺省（mock 等适配器）时回落到 `chatId`，现有测试与其它渠道不受影响。（任务 1）
3. 适配器归一里的图片消息路径与纯文本路径都要带 `threadId`。（任务 1）
4. 位次提示只在真的排队时发：有空闲槽位直接开跑时不发；钩子在回合结束后必须注销，不能泄漏。（任务 2）
5. 提示发送失败不能影响本轮处理。（任务 2）

---

### 任务 1：群聊按人分线

**文件：**
- 修改：`src/channels/types.ts`（`InboundMessage` 增加可选字段）
- 修改：`src/wecom-inbound.ts`（新增 `inboundThreadId`）
- 修改：`src/channels/wecom-adapter.ts`（归一时填 `threadId`）
- 修改：`src/core/channels.ts`（会话键、指令限频、会话页分组改用隔离维度）
- 测试：`src/wecom-inbound.test.ts`、`src/channels/wecom-adapter.test.ts`、`src/unattended.integration.test.ts`

- [ ] **步骤 1：写失败的测试**

`src/wecom-inbound.test.ts`：

```ts
test("inboundThreadId：群聊=群id@发送人，私聊=发送人，取不到返回空串", () => {
  expect(inboundThreadId({ chattype: "group", chatid: "g1", from: { userid: "uA" } } as any)).toBe("g1@uA");
  expect(inboundThreadId({ chattype: "single", from: { userid: "uA" } } as any)).toBe("uA");
  expect(inboundThreadId({ chattype: "group", from: { userid: "uA" } } as any)).toBe("");
});
```

`src/channels/wecom-adapter.test.ts`：在现有的「进站归一」用例里补断言——群聊帧归一出的消息 `threadId` 为 `<chatid>@<userid>`，单聊帧的 `threadId` 等于 `userId`。

`src/unattended.integration.test.ts`：给 `drive` 加第 6 个可选参数 `userId`（默认等于 `chatId`），构造的消息带 `threadId: chatKind === "group" ? `${chatId}@${userId}` : userId`。新增用例：

```ts
test("群聊按人分线：群里 A 的任务没跑完，B 的消息照常处理、不排队（2026-12-19 多人使用）", async () => {
  const name = "多人群频道";
  const keyA = "wecom:多人群频道:g1@uA:assistant";
  const keyB = "wecom:多人群频道:g1@uB:assistant";
  const pA = drive(channels.makeChannelHandler(), "HANG 慢任务", name, "g1", "group", "uA");
  await sleep(300);
  expect(agent.sessions.get(keyA)?.agent.state.isStreaming).toBe(true);
  const rb = (await drive(channels.makeChannelHandler(), "B 的问题", name, "g1", "group", "uB")).join("|");
  expect(rb).toContain("回复:");
  expect(rb).not.toContain("已排队");
  expect(agent.sessions.get(keyB)).toBeDefined();
  expect(agent.sessions.get(keyB)).not.toBe(agent.sessions.get(keyA));
  hangs.shift()!.release("A 完成");
  await pA;
}, 30_000);
```

- [ ] **步骤 2：运行确认失败**

运行：`bun test src/wecom-inbound.test.ts src/channels/wecom-adapter.test.ts && bash scripts/run-integration.sh unattended`
预期：新增用例 FAIL（函数/字段不存在；B 收到「已排队」）。

- [ ] **步骤 3：实现**

`src/channels/types.ts` 的 `InboundMessage` 增加：

```ts
/** 会话隔离维度（会话键、队列、会话页分组用它）：群聊=群 chatid@发送者 userid，私聊=发送者 userid。发送目标仍用 chatId。缺省回落到 chatId */
threadId?: string;
```

`src/wecom-inbound.ts` 导出：

```ts
/** 会话隔离维度：群聊按「群内每个人」隔离，私聊按人。取不到返回空串 */
export function inboundThreadId(b: InboundBody): string;
```

`src/channels/wecom-adapter.ts`：两处 `cb({ … })` 都带 `threadId: inboundThreadId(b)`。
`src/core/channels.ts`：处理器开头取 `const scope = msg.threadId || msg.chatId;`；`tid0`、`tid` 改用 `scope`；指令限频 `cmdThrottle.should(scope, cmd.command)`；`upsertChannelConv` 的 `{ id: scope, group }`；别名 `频道 · ${cfg.name} · ${scope}`。`reply()`、`pushMessage` 仍用 `msg.chatId`；审计的 object 仍用 `msg.chatId`。

- [ ] **步骤 4：运行确认通过**

运行：`bun test src/wecom-inbound.test.ts src/channels/wecom-adapter.test.ts && bash scripts/run-integration.sh unattended`
预期：全部 PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/channels/types.ts src/wecom-inbound.ts src/channels/wecom-adapter.ts src/core/channels.ts src/wecom-inbound.test.ts src/channels/wecom-adapter.test.ts src/unattended.integration.test.ts
git commit -m "feat(channels): 群聊按人分线——会话键/队列/会话页用 threadId（群id@发送人），发送目标仍用群 chatid"
```

---

### 任务 2：并发槽排队的位次提示发到企微

**文件：**
- 修改：`src/core/agent.ts`（并发池 `onQueue` 增加钩子登记）
- 修改：`src/core/channels.ts`（等槽位期间登记一次性钩子）
- 测试：`src/unattended.integration.test.ts`

- [ ] **步骤 1：写失败的集成测试**

```ts
test("并发槽排队的位次提示会发到企微：两个任务占满槽位后，第三条消息收到「排在第 1 位」（2026-12-19 多人使用）", async () => {
  const h = channels.makeChannelHandler();
  const p1 = drive(h, "HANG 一", "排位频道", "q1");
  const p2 = drive(h, "HANG 二", "排位频道", "q2");
  await sleep(300);
  const r3 = (await drive(h, "第三条", "排位频道", "q3")).join("|");
  expect(r3).toContain("排在第 1 位");
  expect(r3).toContain("回复:");
  hangs.shift()!.release("完成");
  hangs.shift()!.release("完成");
  await Promise.all([p1, p2]);
}, 60_000);
```

- [ ] **步骤 2：运行确认失败**

运行：`bash scripts/run-integration.sh unattended`
预期：新用例 FAIL（收不到「排在第 1 位」）。

- [ ] **步骤 3：实现**

`src/core/agent.ts` 导出：

```ts
/** 并发槽排队回调登记：渠道里看不到 UI 的排位，用它在会话里发位次提示。返回取消函数 */
export function onSlotQueue(cb: (key: string, position: number) => void): () => void;
```

并发池的 `onQueue` 在原有 `emit` 之后逐个调用已登记的回调（回调抛错不得影响其它回调和池）。

`src/core/channels.ts`：在调用 `withAgentSlot` 之前登记回调——`k === key` 且本轮尚未提示过时，`reply(`[${cfg.name}] ⏳ 目前任务较多，你排在第 ${position} 位，马上轮到`)`（发送失败吞掉）；`withAgentSlot` 用 `try/finally` 包住，`finally` 里注销回调。

- [ ] **步骤 4：运行确认通过**

运行：`bash scripts/run-integration.sh unattended && bun test`
预期：全部 PASS。

- [ ] **步骤 5：Commit**

```bash
git add src/core/agent.ts src/core/channels.ts src/unattended.integration.test.ts
git commit -m "feat(channels): 等并发槽位时把排位发到企微会话（每轮一次）"
```

---

### 任务 3：设计稿补「多人使用」一节 + 全量闸门

**文件：**
- 修改：`docs/PLAN-CHANNEL-CONTEXT.md`

- [ ] **步骤 1：跑全量闸门**

运行：`bash scripts/verify.sh`
预期：末尾「全部通过」。

- [ ] **步骤 2：写文档**

在 `docs/PLAN-CHANNEL-CONTEXT.md` 末尾加一节「## 9. 多人使用（2026-12-19）」，三条：群聊按人分线（`threadId` = 群 chatid@发送人，发送目标仍用群 chatid；旧的按群会话线不迁移）；等并发槽位时发一次位次提示；并发上限 `AGENT_MAX_CONCURRENT` 是部署配置（`~/.pi/workspaces/.env`，重启生效），按团队规模调，`docs/PLAN-TEAM-DEPLOY.md` 建议 6–8，默认 2。

- [ ] **步骤 3：Commit**

```bash
git add docs/PLAN-CHANNEL-CONTEXT.md
git commit -m "docs(plan): 频道会话上下文治理补「多人使用」一节（群聊分线、位次提示、并发上限）"
```

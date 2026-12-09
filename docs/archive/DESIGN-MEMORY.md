# pi-agent 项目级记忆（mem0）设计

> 状态：待实现。前置讨论结论：mem0 OSS 已部署（自托管），只做项目级隔离；配置全部走 WebUI，不写死代码。

## 目标

1. 每个项目的 agent 会话自动带上该项目的历史纠偏/约定（跨会话、跨工单）。
2. 记忆读写按项目严格隔离，新项目零代码接入。
3. 记忆的开关、mem0 地址、scope 全部在 WebUI 配置。
4. 可在 UI 里查看/删除脏记忆（现有全局记忆的噪声问题是本设计的直接动因）。

## 非目标（明确不做）

- 每 session / 每 role 独立 scope（会话历史已有 history/ 管；角色共享项目约定）。
- 组织树 / 多租户建模（scope 是字符串，将来拼 `org:x/proj:y` 即可）。
- 自动蒸馏会话总结（垃圾进垃圾出，已验证过）。
- `_shared` 跨项目公共记忆（第二个项目接入时再加，scope 机制天然支持）。

## 配置模型（两层，无新文件格式）

**全局** `~/.pi/workspaces/pi-workflows/memory.json`（每个部署一份）：

```json
{ "url": "http://127.0.0.1:8050" }
```

**项目** `projects/<name>/workspace.json` 增加一节：

```json
{ "memory": { "enabled": true, "scope": "" } }
```

- `scope` 留空 = 取项目 `name`（workspace.json 已有唯一 name，`kernel.ts:29` 的 `projectConfigFile` 已按它加载）。可覆盖为任意字符串。
- `enabled:false` 或无 `memory` 节 = 该项目完全无记忆（读写全跳过）。
- 全局无 memory.json / url 不可达 = 记忆功能整体禁用，**静默降级**，不影响会话（记忆是增强，不是依赖）。

## 隔离规则

mem0 的 `user_id` 即 scope。**读写同一处解析，kernel 其他代码不感知 scope**：

```ts
// scope 解析唯一入口
const memScope = (p: { name: string; memory?: { scope?: string } }) => p.memory?.scope?.trim() || p.name;
```

泄漏防线：search/add 永远传 `memScope()` 的结果，不经过 prompt、不经过 LLM 传参。

## kernel 挂点（src/kernel.ts，共 2 个）

### 读：会话冷启动注入（`kernel.ts:351` 的 `!hadContext` 分支）

首个 prompt 发出前 search 一次，拼进首条消息。**每会话一次，不做每轮检索**（每轮挂记忆检索是给 GLM 工具循环喂料，已有教训）。

```ts
if (!hadContext) {
  const mc = memCfgOf(currentWorkspace);          // null = 禁用
  let memBlock = "";
  if (mc) {
    const hits = await memSearch(mc, `${role.name} 项目约定 工作流 纠偏`, 6).catch(() => [] as string[]);
    if (hits.length) memBlock = `<memory-context>\n${hits.map(h => `- ${h}`).join("\n")}\n</memory-context>\n\n`;
  }
  await withAgentSlot(mProvider, () => session!.prompt(`${memBlock}${role.systemPrompt}...`));
}
```

- 复用 `<memory-context>` 标签——history 展示已有剥离逻辑（`kernel.ts:784`），注入内容不会刷屏对话记录，零新代码。

### 写：assistant 回复后按信号落盘（`kernel.ts:327` `message_end` 订阅块内）

```ts
// message_end && assistant && text 时，fire-and-forget，不 await 不阻塞回合
const mc = memCfgOf(currentWorkspace);
const userText = lastUserTextFromHist(key);       // 从已有 history 取最后一条 user 消息
if (mc && userText && /记住|以后(都|别)|别再|纠正|注意[:：]|约定/.test(userText)) {
  memAdd(mc, userText, text).catch(() => {});     // 失败静默
}
```

- **门禁在代码不在 prompt**：只有用户消息含明确记忆信号才写。禁止每轮自动抽取——这是全局记忆被"test-cleanup/两仓库已提交"污染的根因。
- 抽取交给 mem0 add 自带的 custom_prompt（限「只存事实/纠偏，禁止存任务进度」），kernel 不写第二个 extractor。
- mem0 自带 ADD/UPDATE/DELETE 去重，同 scope 内不会膨胀。

### mem0 适配器（kernel 内 3 个函数，endpoint 契约只活在这里）

```ts
// POST {url}/v2/memories/search/  {query, filters:{AND:[{user_id:scope}]}, limit} → {results:[{memory,id}]}
// POST {url}/v2/memies/add/ 错字自检：{messages, filters:{AND:[{user_id:scope}]}, metadata:{ticket}}
// DELETE {url}/v2/memories/{id}/
// 统一 AbortSignal.timeout(3000)；非 2xx / 超时 → 抛错，调用方静默
```

> 以部署的 mem0 OSS server 实际路由为准实现；形状对不上只改这 3 个函数。

## HTTP API（kernel.ts 路由表，`kernel.ts:1066` 附近加 5 条）

| 路由 | 体/参 | 行为 |
|---|---|---|
| `GET /memory/config` | — | `{url, enabled, scope, resolvedScope}` 合并全局+当前项目 |
| `PUT /memory/global` | `{url}` | 写 memory.json（url 空串=删功能） |
| `PUT /memory/project` | `{enabled, scope}` | 写当前 workspace.json 的 memory 节；改动后 `reloadSessions()`（对齐 MCP 开关语义） |
| `GET /memory/list?q=` | q 可空 | memSearch 最多 20 条：`[{id, memory, scope}]` |
| `DELETE /memory/item?id=` | — | 按 id 删单条脏记忆 |

路由 handler 均需 try/catch → 400 JSON（kernel 既有约定）。`/memory/list`、`/memory/item` 在 url 未配置时返回 400「未配置 mem0 地址」。

## WebUI（web/src/App.tsx:506 MCP 页顶部一张卡片）

复用现有 `row-card` / `switch` / `pill` 样式，零新 CSS：

```
◇ 项目记忆                                    [switch on]
  mem0 地址 [http://127.0.0.1:8050]（全局，失焦保存）
  scope [留空=项目名]                          [pill 已启用/未启用]
  [查看记忆] → 展开列表（每条 + 删除钮，hover 泛红，对齐 UI 约定）
```

- 开关/输入框失焦即 PUT，成功后刷新 pill 状态。
- 「查看记忆」调 `GET /memory/list?q=`，空态一行说明「该项目暂无记忆」。

## 测试与验证

**单元**（`src/memory.test.ts`，仿 `mcp-config.test.ts` 临时目录模式，`bun test`）：

1. scope 解析：有 scope 用 scope；空/缺省用项目 name。
2. 配置合并：全局无 memory.json → memCfgOf 返回 null；项目 enabled:false → null。
3. 写门禁：信号 regex 命中/不命中各一组用例（"记住分页口径" 命中；"已提交" 不命中）。
4. 注入块格式：hits → `<memory-context>` 块；空 hits → 空串。
5. 路由：PUT /memory/project 落盘 workspace.json（临时 WF_ROOT）。

**E2E 手工清单**：

1. `bun run dev` + 打开 MCP 页，填 url、开开关 → pill 变已启用。
2. 对话页发「记住：本项目 Oracle 分页必须用 FETCH NEXT」→ `curl {url}/v2/memories/?user_id=hlk-be-parent` 能查到。
3. 发无关消息（"帮我看看这个报错"）→ 不产生新记忆。
4. 新建会话（/clear）→ agent 首答能复述该约定（`<memory-context>` 已注入且 UI 不显示原文）。
5. MCP 页「查看记忆」删掉该条 → 再次新建会话不再提及。

## 实施任务（小步，每步可验证）

1. mem 适配器 + 配置读写纯函数（`src/kernel.ts` 顶部或 `src/memory.ts`）+ 单测 1/2/3。
2. 读挂点接入 `!hadContext` 分支 + 单测 4。
3. 写挂点接入 `message_end`。
4. 5 条 `/memory/*` 路由 + 单测 5。
5. WebUI 卡片（App.tsx MCP 页）。
6. E2E 手工清单过一遍。

## 风险 / 取舍

- mem0 server 路由版本差异 → 收敛在 3 个适配函数里，改一处。
- 注入占上下文 → 上限 6 条 × 200 字符截断，约 1.5KB，可忽略。
- 写噪声残留 → 门禁 regex 偏保守（宁可漏写不误写）；漏的让用户说"记住 xxx"补，脏的 UI 删。
- mem0 服务宕机 → 全链路静默降级，会话不受影响。

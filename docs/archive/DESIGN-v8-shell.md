# team-pi-agent v8：壳重构（如果想动）

> 前提：v7（可观测/闭环）不依赖重构壳。这份是「决定动壳」时的设计，不是开工令。
> 成功标准不是像 Wa-PiAgent，是：**新页面 ≤80 行、Chat 单文件 ≤200 行、tsc 0 错、9800 每个阶段都能独立上线**。

## 0. 什么时候才值得动

同时满足再开，否则去做 v7：

1. 11 个既有 TS 错开始挡新功能（App.tsx 4 + TicketList 2 + roles-panel 5）
2. `Chat.tsx`（351 行）改一次崩一次——SSE / plan-card / 队列 / ask / 产物全在一根函数里
3. 要上的功能在现结构下写不下去：diff 卡、虚拟滚动、看板实时刷新（SSE 只挂在 Chat，Board 听不到）

只满足「想要 Wa-PiAgent 那种 8 主题 / 381 个测试 / 2000 行 MessageList」→ 不动。

## 1. 不变式（重构不碰）

| 不变式 | 出处 |
|---|---|
| kernel 是产品，壳只展示触发 | DESIGN.md D5 |
| 路由无 `/api` 前缀；内核直读 `dist/ui` | 现契约 |
| 暗色 `#1a1a1a` + amber + IBM Plex Mono；移动 ≤700px；44×44px | 设计基调 |
| plan-card 12s 卸载交接、分页 PER=50 | 已验收 |
| 中文硬编码，不上 i18next | 单人工具 |
| 不停 9800 灰度：每阶段独立可上线 | 运维约束 |

## 2. 目标结构（严格三层，不是 Wa-PiAgent 的 30 个 store）

```
web/src/
  app/                    # 装配：路由表 + Provider + 全局 SSE
    App.tsx               # ≤80 行，只剩切页和兜底
    sse.ts                # 单例 EventSource → zustand bus
  stores/                 # 4 个切片，不搞 30 个
    ticket.ts             # tickets / selected / busy / project
    chat.ts               # active 会话的 history/plan/live/queue/ask
    ui.ts                 # tab / sidebar / toasts / seen
    config.ts             # roles / providers / settings
  features/               # 按域，一域一夹
    board/
    chat/
    memory/
    knowledge/
    providers/
    schedule/
    mcp/
    skills/
    roles/
    wecom/
  components/             # 跨域哑组件（Modal / Toasts / PlanCard / StageTrack / icons）
  lib/                    # api / md / format / plan-parse
  styles/
    tokens.css            # 变量唯一来源
    base.css
    <feature>.css         # 跟 feature 走也行，二选一
```

**不上**：react-router、tanstack-query、shadcn、tailwind、i18next、IndexedDB（localStorage 够）。

## 3. 四个 store 的形状

```ts
// stores/ticket.ts —— 看板与对话共享的唯一事实
{ tickets, selected, busy: string[], project,
  load(), select(id), refresh() }

// stores/chat.ts —— 只存当前打开的会话，不缓存全部历史
{ active: { id, role, seq } | null,
  history: Msg[], plan, live: { text, think, tool },
  queue, ask, busyMap,
  open(conv), send(text, img?), steer(msgId), stop() }

// stores/ui.ts
{ tab, sidebarCollapsed, seen: Record<string, string>, toast() }

// stores/config.ts
{ roles, providers, groups: ModelGroup[], loadConfig() }
```

替换 `AppContext` 七项穿透。`useApp()` 保留为聚合 hook（`useTickets() + useUi()`），组件改动最小。

## 4. SSE 上移（这是重构的最大收益，不是组件化）

现状：`Chat.tsx` 自己 `new EventSource`，Board 收不到 tool/done/plan，只能靠 3s 轮询 `/state`。

目标：`app/sse.ts` 单例，App 挂载即连，事件按 `key` 分发进 store：

```
delta/thinking/tool/plan/done/error → chat store（按 activeKey 过滤）
queue / yunxiao-draft / ask          → chat + 全局 toast
state-dirty                          → ticket.load()（看板实时）
```

Board 因此去掉 `setInterval` 轮询 `/state` 的部分路径——这是「指挥台」该有的样子，Wa-PiAgent 也没做（它没有工单状态机）。

## 5. Chat 拆法（351 行 → 5 个文件，每个 ≤200 行）

```
features/chat/
  ChatPage.tsx      # 三栏布局，~60 行
  ConvPanel.tsx     # 会话列表/搜索/钉/删/回收站
  MessageList.tsx   # memo 消息 + stage-arts + PlanCard + live-block
  Composer.tsx      # 输入/模型/思考/粘贴图/队列操作
  useStream.ts      # 只做事件→store 的映射（sse.ts 已在 App）
```

消息渲染**不换** marked+DOMPurify，只加 memo：

```tsx
const Bubble = memo(({ who, text }: Msg) =>
  who === "user"
    ? <pre>{text}</pre>
    : <div className="md-body" dangerouslySetInnerHTML={{ __html: renderMd(text) }}/>
);
```

结构化块继续走 PlanCard 模式（数据→组件，不走 innerHTML）。v7 的 DiffCard / 事件过程以后以同模式加，不预建 Block 系统。

历史 `history.map` 超过 100 条再开 `react-virtuoso`（一个开关，不默认上）。

## 6. panels.tsx 拆法（403 行六页合体 → 六个 feature）

`Schedule / MemoryPanel / KnowledgePanel / McpPanel / Providers / SkillsPanel` 各自一夹，自带 fetch + view。`roles-panel.tsx`、`wecom-channel-panel.tsx` 同收。这是**最先动手**的部分：零 SSE 依赖、零状态机耦合，拆完就能上 9800。

## 7. 样式

`style.css` 868 行拆 `tokens.css` + `base.css` + 按域。变量名保持现有 `--bg / --amber / --muted` 体系，不引入 Tailwind 刻度。出多主题 = 违规。

## 8. 测试（三条命脉，不追 381 个文件）

vitest + Testing Library，只锁：

1. **advance 门控**：human 闸门 `confirm:false` 拒绝；FAIL 不前移（kernel 已有 bun test，补 UI 侧按钮 disabled）
2. **SSE 收敛**：同 key 乱序 delta/done 不串会话（现在靠 `activeKey` ref，易碎）
3. **记忆分页 / 搜索回第一页**（上周 9802 验过的路径固化）

Playwright 一条冒烟：建单 → picked → confirmed → 对话发 PLAN/STEP → 见卡。跑 9802 不跑 9800。

## 9. 迁移（绞杀者，不 rewrite）

| 阶段 | 动作 | 上线判据 | 量 |
|---|---|---|---|
| P0 | tsc 清零 + vitest 装 + api 路径常量对齐 `routeKeys()` | `tsc --noEmit` 0 | 1 天 |
| P1 | SSE 上移 App 单例，Chat/Board 共吃 | Board 收到 done 不轮询就刷新 | ~80 行 |
| P2 | 拆 panels.tsx 六页 | 每页 ≤120 行，9800 功能等价 | 2 天 |
| P3 | zustand 4 店替 AppContext | `useApp()` 签名不变 | 1 天 |
| P4 | 拆 Chat 五件 | ChatPage ≤80，MessageList ≤200 | 2–3 天 |
| P5 | 样式拆 tokens；>100 条开 virtuoso 开关 | 移动 375px 不溢出回归 | 1 天 |

每阶段一个 commit 合 main，重启 9800（launchd kickstart）。回滚 = revert 该 commit，旧产物 hash 还在 git 里。

**不做 web-next 平行目录**——双壳必漂移。

## 10. 明确不做

- Wa-PiAgent 式 30 store / 2027 行 MessageList / 8 主题 / 桌宠 / 导出聊天图
- react-markdown 替换 marked（XSS 边界刚在 md.ts 收敛过，别再开）
- 消息块组件化全集（PlanCard 模式按需加）
- 多用户 / 实时协作 / 权限
- Electron 壳（TODO-v6.2 另算，不混进这次）

## 11. 与 v7 的关系

v7 O1 事件台账、O2 DiffCard 是**壳重构的受益者**，不是前置。顺序建议：P0–P2 先行（不动 Chat），v7 O 线落在新结构上；P4 拆 Chat 时顺手把 v7 的「本轮过程」挂进 MessageList。

壳重构的价值排序：**SSE 全局化 > panels 拆分 > Chat 拆分 > zustand > 样式**。前三项不做重构也值得单独做。

## 12. 实施记录（feat/v7-v8，2026-11）

> 绞杀者不是 rewrite：本节记录实际落了什么、和第 2 节目标结构的偏差、以及为什么。

### 12.1 已落

| 阶段 | 实际产物 | 验证 |
|---|---|---|
| P0 | v7 commit 已清 11 个 TS 基线 | `tsc --noEmit` 0 |
| P1 | `web/src/lib/sse.ts` 单例（startSSE / onSSE / onSseDown，3s 重连）；App 挂载即连；Chat 只订阅；Board done/yunxiao-sync 轻拉 `/state` | 9802 浏览器无断线横幅；Board 不再只能 5s 轮询听 done |
| P2 | `panels.tsx` 六页拆 `web/src/features/{schedule,memory,knowledge,mcp,providers,skills}.tsx`；`panels.tsx` 只剩 re-export（App 导入面不变）；`_renderMd.ts` 归 knowledge | tsc 0；记忆 6/6 页、知识库弹层照旧 |
| P3 | `bun add zustand@5.1`；`stores/{ui,ticket,config,chat}.ts` 四店；App.tsx 吃店；`AppContext` 仍是唯一 `useApp()` 出口，签名不变 | Board/Chat/roles-panel 零改动兼容 |
| P4 | `Chat.tsx` 变容器；`components/chat/{ConvPanel,MessageList,Composer,Bubble,useStream,stream-shared}`；`Bubble = memo(...)` 包 renderMd | 对话页历史/plan-card/队列/ask/角色栏全在；9802 实测 8 泡 6 计划卡 |
| P5 | `styles/tokens.css` 唯一变量源；`style.css` `@import` 引入；暗色 `#1a1a1a` / amber / IBM Plex 不变 | 产物 CSS 67.26 kB，移动 375 未回归溢出 |

`tsc 0 / bun test 31 绿 / build:web ✓`（`index-CpK7UAbK.js` / `index-srESAEYY.css`）。9802 内核直读 `dist/ui`，改产物不需重启。

### 12.2 与第 2 节目标结构的偏差（有意为之）

| 设计原文 | 实施 | 为什么 |
|---|---|---|
| `app/App.tsx ≤80 行` | `App.tsx` ~210 行（闸门条/快捷键/工作区选择仍在） | 这三块是「装配」不是「切页」；硬拆会把胶水搬进 store，反而难读 |
| `app/sse.ts` | `lib/sse.ts` | 与 `api.ts` 同层；没有额外 `app/` 目录 |
| `features/board/` `features/chat/` 按域夹 | Board 留 `components/`；六页平铺 `features/*.tsx` | 绞杀者：panels 拆文件即可，不重建目录树 |
| chat store 存 history/plan/live | chat store 只存 `busyMap`/`sseDown`；流式态仍在 Chat 容器 | 把 history 搬进 zustand 等于 rewrite Chat；P4 的收益在拆组件不在换状态容器 |
| `ChatPage.tsx` | `Chat.tsx` 原名保留为容器 | 对外导出名不变，App/测试不用改 |
| style.css 拆 base.css + 按域 | 只抽 `tokens.css` | 868 行 CSS 一次拆完风险大于收益；变量唯一源已达成 |
| vitest 锁 SSE 收敛 / 记忆分页 | 沿用 bun test 31 | 本轮不加测试栈；9802 浏览器回归覆盖同路径 |

### 12.3 Board 轮询

保留 5s `/state` 兑底 + SSE done/yunxiao-sync 即时轻拉。设计第 4 节「去掉 setInterval」没做绝——SSE 断线期间（C8 横幅）看板不能瞎。后续若要再减轮询，把 interval 拉长到 15s 即可，不必现在。

### 12.4 后续（未做，不阻塞合并）

- `roles-panel.tsx` / `wecom-channel-panel.tsx` 收进 `features/`（纯搬家）
- style.css 按域拆文件
- virtuoso 开关（>100 条 history 再开）
- vitest SSE 乱序用例
- 合 main 后 `launchctl kickstart -k gui/$(id -u)/com.team-pi-agent.kernel` 上 9800（用户决定时机）

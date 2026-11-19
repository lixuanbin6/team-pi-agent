# team-pi-agent 设计 v9：复杂任务拆分并发（fan-out）

> 触发：用户要「执行复杂任务，拆分不影响的子任务并发执行」。
> D8 已拍板不做 DAG 引擎。本文是实现：**不引引擎，把已有积木拼起来**——独立工单 × worktree 隔离 × `withAgentSlot` 并发闸。

## 1. 形态

```
父工单 FAN-DEMO（可选，分组/汇聚视图）
  ├── FAN-A  explorer  独立会话  独立 history
  ├── FAN-B  explorer  独立会话  独立 history
  └── FAN-C  developer 独立 worktree + feature 分支
```

- 子任务 = **独立工单**（不是会话内 subagent）：D3 产物即交接、不共享会话
- 互不影响 = 写角色各钉 **独立 worktree**（v5 并行保护）；只读角色共享 repo 可跑，但要强隔离就建 worktree
- 并发 = `POST /fanout` 一次把 N 条 prompt 塞进 `withAgentSlot`；实际并行度 = `AGENT_MAX_CONCURRENT`（生产 4 / 默认 2），超限排队（SSE `queue` 事件）
- 汇聚 = `GET /fanout?parent=X` 看 x/y；每个子票自己的 done SSE 照发
- **没有的东西**：子任务间依赖边、条件分支、失败重试编排、可视化拖拽。要依赖关系请拆成先后两次 fan-out，或走工单阶段机

## 2. API

### POST /fanout

```jsonc
{
  "parent": "HLKCRM-4000",      // 可选。__global__/wecom: 拒绝
  "role": "explorer",           // 默认 explorer（只读，全阶段可用）
  "run": true,                  // 默认 false：只建票+related，不发起模型
  "project": "hlk-be-parent",   // 默认父工单 project 或当前工作区
  "items": [                    // 1-12 条
    { "id": "HLKCRM-4001", "alias": "导出", "prompt": "实现用户导出 Excel" },
    { "id": "HLKCRM-4002", "prompt": "实现导入校验" }   // 无 id 自动 fan-<stamp>-<n>
  ]
}
```

响应：`{ parent, children: [{id, role, started, worktree?, error?}], slots }`

写角色（developer 等）：
- 自动 `ensureWorktree`（幂等，共享逻辑在 [src/core/worktree.ts](../src/core/worktree.ts)）
- 阶段门控预检：角色绑定阶段 ≠ 当前 stage → 该子票 error，不挡兄弟
- 想并发开发：先把子票 advance 到 developing，再 fanout `role: "developer"`

只读角色（explorer/analyst/reviewer）：
- 没钉 worktree 时先 pin 共享 repo（同 scheduler.runTask）
- cwd=$worktree 的只读角色不再被「未钉 worktree」拦住

### GET /fanout?parent=X

```jsonc
{
  "parent": { ... },
  "slots": { "slots": { "used": 2, "max": 4 }, "waiters": 0 },
  "children": [{ "id": "FAN-A", "busy": false, "streaming": false, "started": true, "replyHead": "ok" }],
  "done": 2, "total": 2
}
```

### GET /fanout（无参）

列出所有 fanRole 子票，按 fanParent 分组。

## 3. 实现

| 文件 | 职责 |
|---|---|
| [src/core/fanout.ts](../src/core/fanout.ts) | 建票/related/门控/worktree/launch；不碰 HTTP |
| [src/core/worktree.ts](../src/core/worktree.ts) | `ensureWorktree`（从 /worktree 路由抽出，两处共用） |
| [src/routes/fanout.ts](../src/routes/fanout.ts) | POST/GET 薄壳 |
| [src/routes/tickets.ts](../src/routes/tickets.ts) | `/worktree` 改调 ensureWorktree（行为不变） |

launch 与 `channels.runTask` 同构：`runRole` 建会话 → `appendHist` → `withAgentSlot(session.prompt)` fire-and-forget。
首条消息注入身份：`【并行子任务】工单 X（父任务 Y，兄弟：…）。只处理本子任务；其他工单号/文件与本任务无关，不要读写。`

related 双向：父↔每个子。看板 ⛓ 徽章照常显示。

## 4. 不做什么（D8 落地口径）

- 不做 DAG 引擎 / 节点类层次 / 拓扑排序
- 不做会话内 spawn-subagent 工具（写操作必须过工单+worktree+阶段门控）
- 不做失败自动重试编排（单票重试用既有 repair / 再发一条 prompt）
- 不做 UI 编排器；看板 related 徽章 + `GET /fanout` 够用
- 子任务数量上限 12：更多说明该先分层，而不是一把梭

## 5. 已知边界

- 只读角色共享 repo 时，pi SessionManager 若按 cwd 恢复可能带出同 cwd 旧历史——要强隔离给子票建 worktree，或分批用不同 role
- 父工单不做「全部 done 自动 advance」：阶段机还是人推（D4）
- 云效号别自动造：子任务要进云效就传真实 id，本地拆分用 `fan-*` / `FAN-*`

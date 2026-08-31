# team-pi-agent 设计 v5：多工单并行开发（per-ticket worktree 自动化）

> 承接 DESIGN.md（架构/状态机）、v3（迭代中心化）、v4（Harness 补强）。
> 触发问题：HLKCRM-3808 与 3809 两个工单的 worktree 钉在**同一个 repo checkout**（projects/hlk-be-parent/repo，main 分支）——并行开发必然互踩（同分支、同工作副本、未提交改动互相污染）。

## 0. 现状盘点（已具备 70%）

| 组件 | 现状 |
|---|---|
| git worktree 机制 | ✅ git 原生支持，hlk 团队规范已有分支约定（`feature/v<version>_<feature>_<author>`，APPEND_SYSTEM.md） |
| 工单 ↔ worktree 绑定 | ✅ `pinWorktree(id, path)` + state.json 持久化 |
| UI 选 worktree | ✅ 卡片右键/⌗ 目录浏览器（手动） |
| E2E 先例 | ✅ 3809 实跑用过 `/tmp/pi-hlk-3809-wt` + `feature/tier-commission` |
| **缺口** | ❌ worktree 要**人肉建**；没有"从工单一键创建"；默认 pin 兜底到共享 repo（并行互踩根源） |

## 1. 设计原则

- **worktree = 工单的隔离执行环境**：每个进入 developing 的工单必须有独立 worktree + feature 分支
- **创建自动化，合并人工**：建 worktree/分支是机械操作（agent 可做），push/MR 保持 human-only（不破坏 D 系决策）
- **默认拒绝共享**：developer 角色召唤时若 worktree 未钉或指向共享 repo 根 → 拒绝并提示创建

## 2. 内核改动（`POST /worktree` 端点，~30 行）

```
POST /worktree { id, name? }
  → 校验工单存在、有 project
  → 从 project repo 建分支 feature/wip_<ticketId>（基于 repo 默认分支）
  → git worktree add <WF_ROOT>/projects/<project>/worktrees/<ticketId> -b <branch>
  → pinWorktree(id, worktreePath)
  → 返回 { worktree, branch }
```

- 位置：`projects/<project>/worktrees/<ticketId>/`（跟项目走，不是 /tmp——重启不丢、路径可预测）
- 分支名：`feature/wip_HLKCRM-3808`（开发期临时名；进 confirmed 出正式版号后再按团队规范改名/MR 重命名——不自动猜版本号）
- 幂等：已有该工单的 worktree → 直接返回现有路径
- 拒绝：工单 stage 已 deployed（合并完成后 worktree 应走删除流程）

## 3. 角色与门控接线

- **developer 门控加一条**（kernel runRole）：`readOnly=false` 且 `worktree` 缺失或等于共享 repo 根 → throw"并行保护：请先 POST /worktree 创建独立工作区"
- **UI**：看板卡片在 developing 且 worktree 为共享 repo 时显示「⚠ 共享工作区」徽标 + 点击一键创建
- **default pin 行为修改**：`/pin` 兜底到共享 repo 仅对**只读角色所在阶段**（picked）成立；developer 召唤前必须显式 worktree

## 4. 合并与清理（人工）

- 开发完成 → 用户在 worktree 里自己 push + 建 MR（或让 agent 准备 patch 摘要）
- MR 合并后 → 看板卡片 × 或右键「清理 worktree」→ `git worktree remove` + 删分支（confirm 弹窗）
- 不做自动合并/自动删分支（保护已验证成果）

## 5. 并行可视化（顺带，纯 UI）

- 会话列表按工单分组显示当前分支：`HLKCRM-3808 [feature/wip_HLKCRM-3808]`
- 看板 developing 列卡片显示分支名徽标——一眼看出哪些工单正在并行

## 6. 实施顺序

| # | 项 | 量 |
|---|---|---|
| 1 | `POST /worktree` 端点 + developer 门控拒绝共享 | ~40 行 |
| 2 | 看板「⚠ 共享工作区」徽标 + 一键创建按钮 | ~20 行 |
| 3 | 卡片分支徽标 + 会话列表分支显示 | ~10 行 |
| 4 | 「清理 worktree」右键项 | ~15 行 |

## 7. 明确不做

- 自动 push/MR/合并（human-only 维持）
- 自动版本号命名（团队规范 feature/v<version>_... 由人定版本）
- 跨项目 worktree 池/复用（一个工单一个 worktree，用完即删）
- UI 里做完整 git 客户端（只做创建/清理两个动作）

## 8. 验收

- 3808/3809 同时各自 `POST /worktree` → 两个独立目录、两个分支、互不可见对方未提交改动
- developer 召唤时 cwd 钉到各自 worktree
- `git worktree list` 两条记录；合并清理后归零

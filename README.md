# Team Pi Agent — 使用说明

工单状态机驱动的团队智能体平台。设计文档见 [docs/DESIGN.md](docs/DESIGN.md)。

## 启动

```bash
cd ~/workspace/team-pi-agent
bun run build:web      # 前端构建（改了 web/ 才需要）
bun run dev            # kernel + WebUI，默认 :9800
```

打开 **http://localhost:9800/ui/**

依赖：bun ≥1.4、pi（`~/.pi/agent`）、GLM 密钥已配在 `auth.json`。

## WebUI 六个页面

| 页面 | 干什么 |
|---|---|
| **工作流** | 看板按 6 阶段分列工单：新建（编号+worktree 路径）→ 点卡选中 → 推进到下一阶段。带 ⏎ 的按钮是人工闸门（confirmed/deployed），点了才算确认 |
| **对话** | 左侧始终显示历史会话（即使未选工单），支持打开旧会话、创建独立新时间线和删除单条会话；可切供应商/模型与该模型支持的思考档位。思考、工具和模型通过 SSE 实时显示；运行中可继续发消息排队 |
| **定时任务** | 新建/编辑/删除/启停/立即运行；防同名任务重入并保留最近 10 次执行历史 |
| **MCP** | 当前工作区的 extension 连接器：连接测试、启停（启停会销毁旧会话重载） |
| **供应商** | 新增供应商时选择 API 格式（Anthropic Messages / Chat Completions / Responses），手动添加至少一个初始模型或从 OpenAI 兼容 `/v1/models` 自动获取；支持密钥配置、连接测试与模型刷新；读写 pi 的 `auth.json`、`models.json`、`models-store.json` 真源 |
| **技能** | 当前工作区技能列表与启停；共享技能和工作区专属技能合并显示，切换后重建会话 |

**顶栏 ⌗ 选择器**：切换工作区（projects/* 项目 / agents/* 智能体）。切换后 MCP、会话全部跟着切。

## 一个工单的完整流程

```
新建工单（编号 + worktree）
  → picked：分析师（只读，读文档/代码出设计）
  → 确认需求 ⏎（人工闸门）
  → developing：开发者（可写，钉死在 worktree，禁 git push）
  → 提交审查 → reviewer 自动跑（白名单 mvn/git diff，输出 VERDICT）
      PASS → done；FAIL → 弹回 developing 修
  → 生成 Case（分析师）
  → 确认部署 ⏎（人工闸门，生产动作永远人拍板）
```

- 每阶段产物落 `pi-workflows/artifacts/<工单>/`，中断后从状态继续——**断点续跑不丢上下文**
- FAIL 弹回后改完再点"提交审查"即可

## 角色与边界（roles.json）

| 角色 | 模式 | 工具 | 什么时候可用 |
|---|---|---|---|
| 分析师 | 只读 | read/grep/find/ls/腾讯文档 | picked、cased + 任意 |
| 探索者 | 只读 | read/grep/find/ls | 任意 |
| 开发者 | 可写 | + edit/write/bash（禁 push/reset） | 仅 developing |
| 审查者 | 只读 | + bash（白名单 mvn/git diff/log） | 仅 done（自动触发） |
| 运维 | 只读 | + bash（白名单 es_query） | 任意 |

bash 是进程级拦截（safe_bash）：越权命令返回 `ROLE_BOUNDARY: rejected`，不是 prompt 约束。

改角色/流程：编辑 `~/.pi/workspaces/pi-workflows/` 下 `roles.json`/`workflow.json`，走 git MR。

## API（curl 同权）

```bash
curl localhost:9800/state                          # 全部工单状态
curl -X POST localhost:9800/pin -d '{"id":"HLKCRM-100","worktree":"/path/wt"}' -H 'content-type: application/json'
curl -X POST localhost:9800/advance -d '{"id":"HLKCRM-100","to":"confirmed","confirm":true}' -H 'content-type: application/json'
curl -X POST localhost:9800/prompt -d '{"id":"HLKCRM-100","role":"analyst","message":"分析这个需求"}' -H 'content-type: application/json'
curl -X POST localhost:9800/schedule/run -d '{"name":"ticket-watch"}' -H 'content-type: application/json'
```

## 常见问题

- **页面 404/旧样式** → 重跑 `bun run build:web` 再重启
- **运行中再次发送** → 消息通过 `steer` 排队，本轮完成后自动送达
- **模型请求失败** → HTTP 502 + UI 错误提示；供应商限流不会再表现为空回复
- **写角色被拒绝召唤** → 工单不在对应阶段（如 picked 想用开发者）；先推进阶段
- **端口冲突** → `TEAM_PI_PORT=xxx bun run dev`

## 开发与验证

改了代码之后，一条命令跑完全部闸门（类型检查、单测、三套集成测试、路由快照）：

```bash
bash scripts/verify.sh        # CI 跑的就是这个脚本
bash scripts/verify.sh --web  # 另外把前端构建到 .ekko-tmp/verify-ui（不写 dist/）
```

- 直接 `bun test` 只跑单测；三套集成测试在非隔离目录下显示为 skip。它们会往数据目录写配置并启动内核，
  只能经 `scripts/run-integration.sh <exec-stage|watchdog|unattended>` 在隔离目录里运行。
- **不要在工作副本里随手跑 `bun run build:web`**：它的输出目录 `dist/ui` 就是正在运行的内核对外服务的界面，
  而且构建会先清空这个目录。要验证前端能否打包，用 `bash scripts/verify.sh --web`。
- `scripts/snapshot-routes.ts --check` 比对路由清单与内核导出面；增删路由或导出后先跑一次不带 `--check` 的命令更新基线。

## 目录

```
~/workspace/team-pi-agent/     # 本项目：kernel + WebUI
  src/kernel.ts                # 全部后端逻辑（状态机/角色/调度/MCP/供应商）
  web/                         # React 前端
~/.pi/workspaces/pi-workflows/ # 团队规范仓库（roles/workflow/prompts/skills）
~/.pi/agent/                   # pi 引擎配置（auth.json 密钥 / models 模型）
```

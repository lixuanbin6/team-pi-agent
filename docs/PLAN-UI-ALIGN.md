# WebUI 设计对齐计划：对齐 WaPi 设计语言（PLAN-UI-ALIGN）

> 状态：**U1/U2/U3 已落地**（2026-12-09 六计划批次执行：U1 c0b547d / U2 9fe20e0 / U3 21a4d4c+5675df8；12-10 新构建已部署 a15fd76）。遗留：MiSans 字体本地化、缓存率胶囊数据源、fill-muted 建名——见 `docs/BATCH-EXEC-2026-12-10.md`。
> 参照源：Wa-PiAgent `packages/frontend/src/styles.css`（token 实现）+ `DESIGN.md`（决策理由）；调研报告见会话记录 2026-12-09。
> 定位：独立于 PLAN-FE-BE-WORKFLOW，但 FE-BE 的新 UI（需求聚合卡/契约可视化）应按本计划对齐后的风格实现。

## 1. 对齐原则

- **视觉语言全面采用，信息架构只借不搬**：team-pi 是工单流水线（11 页），WaPi 是会话中心——布局骨架不照搬，设计语言全盘吸收
- **CSS variables 单一真相源**，不引入 Tailwind（现有原生 CSS 架构保留，变量层渐进替换）
- **渐进替换**：不清空现有 style.css，每批 verify --web + 功能回归
- 所有新 UI（FE-BE 聚合卡等）直接按对齐后风格实现，避免二次返工

## 2. 设计 token 体系（U1 建设内容）

| Token 组 | 规范（源自 WaPi） |
|---|---|
| 画布 | 暖灰渐变 `#F5F5F7→#F0F0F3`（永不纯白做底）；卡片面 `#FFFFFF`（全页唯一纯白）；次级面/悬停 `#FAFAFA` |
| 文字三级 | `#1D1D1F / #6E6E73 / #A1A1A6` |
| 边框 | hairline `#E5E5EA` / strong；禁用填充 fill-muted |
| 强调色 | 6 选一 accent（green `#4BA26F` 默认/blue/purple/yellow/orange/red），brand 与 accent 同源，全页占比 <10% |
| 语义色 | success `#34A853`/warning `#B45309`/danger `#DC2626`/info `#3B82F6`，**各带 -soft 浅底变体**；主色只上文字/小面积 |
| 字体 | UI 字体本地化（MiSans 类，SF Pro/PingFang 兜底）+ JetBrains Mono 代码；字阶 display 26/22·800、title 14·700、body 14·lh1.55、caption 11.5、label-caps 11·700·+0.6px 大写、mono 12；**层级靠字重对比不靠字号跳** |
| 圆角 | 8/12/16/20/pill 阶梯；气泡非对称圆角（14 4 14 14 指向感） |
| 阴影 | 仅三档多层低透明度叠加（0.03-0.08）；聚焦光环 `0 0 0 3px accent-soft` 代替边框加粗 |
| 暗色主题 | `:root[data-theme="dark"]`（iOS 系深色盘），语义色换亮版；`color-scheme` 同步 |
| 动效 | 缓动 cubic-bezier(0.4,0,0.2,1)；indeterminate 进度用呼吸脉冲不用往返滑块；`prefers-reduced-motion` 全局降级 |

## 3. 分期

### U1：token 基建（1-2 天）
- style.css 建 `:root` variables 体系（上表全量）；现有硬编码色值渐进替换
- 暗色主题切换（顶栏月亮钮 + localStorage 持久化）
- 验收：全站视觉统一切换无漏网纯白/刺眼色；暗色下全部页面可读

### U2：组件语言（1-2 天）
- 按钮体系：主 CTA（brand 底白字 pill+hover 微抬）/ 幽灵（surface+hairline）/ 危险软（danger-soft 底 danger 字，不打红底整块）
- 卡片三件套 `surface + hairline + rounded-lg`；徽章 pill chip 语义 soft 底
- ConfirmDialog：danger=true 确认钮红底白字；**Modal 防丢输入**（点遮罩不关、ESC 关）——对齐第一批弹层统一的遗留增强
- **ProcessCard 统一基座**：tone 图标块 + 标题 + 右侧 meta + chevron + 历史折叠弱化（opacity-55）——应用到对话工具调用、工单产物卡、PLAN 卡
- Toast 风格对齐：顶部居中、实色语义底、3s 自灭（现有分级+定时逻辑保留，仅视觉对齐）
- 验收：全站按钮/卡片/弹窗风格一致；工具调用与产物卡有统一基座

### U3：交互升级（1-2 天）
- **TokenCapsules 上下文胶囊条**：对话页顶栏——本轮输入/占用%（细进度条）/缓存率胶囊（<90% 转 danger-soft）；stats 未到先占骨架防跳变（现状文本显示升级）
- **需求聚合卡**（FE-BE 方案的 UI 实现）：按 DelegateCard 三表达——行级状态 + done/error/running 聚合计数 + 实时计时器；「已中断」第三终态
- **设置中心聚合导航**：11 tab → 高频 3 页（工作流/对话/会话）+ 设置中心（左窄导航 + 右 section，active 态 accent-soft；MCP/供应商/技能/角色/频道/记忆/知识库/定时任务 8 页聚合）
- **Cmd/Ctrl+K 命令面板**：切页/建票/跳工单，↑↓/↩ 导航，kbd 胶囊提示（与既有 1-9/R 快捷键体系并存，速查卡同步）
- 验收：高频动线（看板→工单→对话）零 learning cost；命令面板覆盖全部切页动作

## 4. 风险

- style.css 现存 72KB，渐进替换期间新旧混用需盯视觉一致性（每批截图对比）
- 设置中心聚合会改路由/导航结构，涉及既有快捷键与速查卡调整——U3 最后做
- 字体本地化需引入 woff2 资源（或先用系统字体栈，MiSans 后补）

## 5. 实施顺序建议

U1 → U2 可与 PLAN-AGENT-GOVERNANCE 快赢批并行（前者纯 web/、后者 src/+配置，无文件冲突）；U3 建议在 FE-BE P1（聚合卡）前完成或同步实现。

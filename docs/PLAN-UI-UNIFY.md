# PLAN-UI-UNIFY · 全应用视觉统一改造（dir-2 Linear 深底琥珀）

> 2026-12-19 · 状态：**一期 + 二期全部实施完成**（分支 feat/ui-unify-dir2_lixb，独立分支不合 main；12 commits：一期 9 + 二期 3；每批 build/typecheck/vitest 217/ui-guard 全绿；待用户在 dev server 验收）
> 决策记录：新设计语言 = dir-2「Linear 深底 + 琥珀单强调」（`design-demos/dir-2.html`）；范围 = 整个 WebUI；主题 = 保留亮暗双主题；**深度 = 全面改版，分两期**（一期换肤+视觉语言，二期核心页面按 dir-2 骨架重排）；旧变量别名与过时 fallback = 一次性清除；`design-demos/` 档案与 `src/static-ui.ts` 不动。
> dir-2 稿性质说明：该稿是 v12 改进项的汇报长页，全应用可复用的是其**视觉语言**与**结构组件**（健康状态条/左索引+右详情/闸门卡/时间线检查项），不是照搬汇报页本身。

---

## 1 · 背景与现状结论

项目已有完整令牌体系（`web/src/styles/tokens.css`，PLAN-UI-ALIGN U1 产物），CSS 层 token 采用度高（provider-form 40 处、mcp.css 30 处 var(-- 引用）。因此**换装的主要工作不是重构，而是：换令牌值 + 清理三类偏离项**。

盘点发现的三类偏离项：

| # | 问题 | 规模 | 分布 |
|---|---|---|---|
| A | 内联 `style={{}}` | ~80 处 | mcp.tsx×28、DeployedSummary×8、ConvsPage×8、TicketList×5、ReqGroups×5、roles-panel×4、agents.tsx×4、其余 10 文件各 1-3 |
| B | 过时 fallback 旧值（`var(--token, 旧配色)`） | ~26 处 | style.css×11、provider-form.css×6、schedule.css×4、mcp.css×3、agents.css×2 |
| C | 新旧变量别名双轨 | ~12 个旧名 | tokens.css 别名（--text-bright/--muted/--faint/--warn/--amber/--text-dim…）+ 全库引用 |

## 2 · 新设计语言规格（dir-2 · Linear 深底琥珀）

### 2.1 与现状的真实差异

dir-2 深色盘与现有暗色主题**高度同构**（`#1a1a1a` 底 / `#2a2a2a` 卡 / `#3a3a3a` 线 / 四级文字 #f5f5f5→#969696 完全一致）。真正变化集中在四点：

1. **强调色：品牌绿 → 琥珀**，并贯彻「单强调原则」——琥珀只给「需要人动手」的元素（闸门按钮、确认操作、当前选中），普通交互（hover、链接、次按钮）一律中性灰
2. **语义色盘：换 Material 谱系**（与 dir-2 稿一致）
3. **组件规格**：状态用「6px 圆点 + 文字」代替彩色胶囊；列表行 44px；hover 只提亮背景不加边框；等宽字 + letter-spacing .06em 做标签
4. **字阶收敛**：dir-2 用 12 / 12.5 / 13 / 13.5 / 14 / 15.5 / 20 / 26px，现字阶（11 / 11.5 / 14 / 22 / 26）并入新阶

### 2.2 新令牌表（tokens.css 重写目标）

**暗色盘（主盘，取 dir-2 原值）：**

```css
:root[data-theme="dark"] {
  /* 画布/卡/线/文字 —— 与 dir-2.html 一致（现暗色盘已同构，微调即可） */
  --bg: #1a1a1a;  --bg-card: #252525;  --bg-secondary: #202020;
  --bg-hover: #333333;  --border: #3a3a3a;  --border-light: #333333;
  --text-1: #f5f5f5;  --text-2: #e0e0e0;  --text-3: #bdbdbd;  --text-4: #969696;

  /* 强调色：琥珀（dir-2 原值） */
  --accent: #ffb74d;
  --accent-hover: #ffc970;
  --accent-soft: rgba(255, 183, 77, 0.12);
  --text-on-accent: #1a1a1a;   /* 琥珀亮 → 深字，保证对比度 */

  /* 语义色：Material 谱系（dir-2 原值）+ soft 变体 */
  --success: #66bb6a;  --success-soft: rgba(102,187,106,.12);
  --warning: #ffb74d;  --warn-soft: rgba(255,183,77,.08);
  --info: #6ba3d6;     --info-soft: rgba(107,163,214,.12);
  --danger: #ef5350;   --danger-strong: #ef5350;  --danger-soft: rgba(239,83,80,.14);
  /* 消息气泡底、代码底、圆角、阴影、动效 token 结构不变，随新盘微调 */
}
```

**亮色盘（新增调校，暖纸白 + 深琥珀）：**

```css
:root {
  --bg: #f7f6f3;  --bg-card: #ffffff;  --bg-secondary: #f2f1ed;
  --bg-hover: #e9e7e2;  --border: #e2e0da;  --border-light: #eae8e3;
  --text-1: #1f1e1c;  --text-2: #3d3b38;  --text-3: #6e6b66;  --text-4: #a09d97;

  /* 深琥珀：#b45309 on #f7f6f3 ≈ 4.8:1，达 WCAG AA */
  --accent: #b45309;
  --accent-hover: #92400e;
  --accent-soft: rgba(180, 83, 9, 0.10);
  --text-on-accent: #ffffff;

  --success: #2e7d32;  --warning: #b45309;  --info: #1e6bb8;  --danger: #d32f2f;
}
```

**字体**：沿用已引入的 IBM Plex Sans + Noto Sans SC（UI）/ IBM Plex Mono（标签、代码、工单号），标签样式统一 `font-mono + 11-12px + letter-spacing .06em`。

**字阶（新）**：`--fs-caption: 12px`（原 11.5）/ `--fs-label: 11px` 保留给字母标签 / `--fs-body: 13.5px`（原 14，dir-2 密度）/ `--fs-title: 15.5px` / `--fs-display: 20px` / `--fs-display-2: 26px`。

**圆角**：收敛到 `8px`（sm/md 合并）+ `pill` + 气泡非对称保留；16/20 阶保留给弹层。

### 2.3 单强调原则的判定规则（迁移时逐处对照）

- **可以琥珀**：闸门/确认/批准类主按钮、当前选中项指示、需要人工介入的提醒
- **必须中性**：hover 态、普通链接、次按钮、非阻塞 badge、focus ring（focus ring 用 accent-soft 但不抢眼）

### 2.4 二期结构改版映射（dir-2 结构组件 → 现有功能）

| dir-2 结构组件 | 落到哪 | 现有对应物 | 改动性质 |
|---|---|---|---|
| 顶部健康状态条（闸门/队列/定时/代码 四盏灯） | App 壳顶部，全页常驻 | 无集中健康条（SSE 断连横幅 + 卡片上散落的 gate-badge） | **新组件**；健康数据先用现有可得信号（闸门状态/SSE/工单卡滞留），后端健康接口如缺则标注依赖 |
| 左索引列表（按阶段分组 row + 6px 状态点 + 耗时） | 工作流页（board）左栏 | `TicketList` / `ticket-track` | **重排**：从卡片流改为「分组索引 + 右详情」双栏 |
| 右详情区（闸门卡 + 阶段轨道 + 产物 + 时间线） | 工作流页（board）右栏 | `StageTrack` / artifacts 展开区 / `events-box` | **重排**：选中工单的详情集中在右栏 |
| 闸门卡（chk 三态检查项 ●/▲/✕ + 证据行 + act 操作行） | 工单详情的审查/发布闸门区块 | verdict-badge + 审查流确认 UI | **组件重做**（形态对齐 dir-2，逻辑不动） |
| 时间线检查项 / steps 七阶段轨道 | 工单详情 | `StageTrack`、`event-row` | **样式对齐**（●/▲/✕ 三态符号语言） |
| 密度规格（行高 44px、hover 只提亮、等宽标签） | chat / convs / settings 各页 | 现有列表与表格 | **换肤继承** + 密度对齐，不动布局 |

## 3 · 修改位置总表

| 文件 | 动作 |
|---|---|
| `web/src/styles/tokens.css` | **重写**为新盘（§2.2）；删除全部旧别名；亮盘暗盘同步 |
| `web/src/style.css` | 全局组件（按钮/输入/滚动条/浮层）对齐新规格；清 9 处过时 fallback；`ask-preview` 终端色 token 化为 `--code-terminal-bg/fg` |
| `web/src/features/*.css`（8 个） | 清过时 fallback（schedule×4、mcp×3、agents×2）；胶囊态样式改点状态 |
| `provider-form.css`、`wecom-channel-panel.css` | 清 fallback（6 处）；对齐新规格 |
| `web/src/features/mcp.tsx` | 28 处内联抽到 mcp.css 语义类；`fontSize:12/13` 归阶 |
| `DeployedSummary / ConvsPage / TicketList / ReqGroups / roles-panel / agents.tsx` 等 | 其余 ~54 处内联同上处理 |
| `web/src/theme.ts`、`web/index.html` | theme-color 同步新盘（#f7f6f3 / #1a1a1a） |
| `web/src/components/icons.tsx` | 不动（currentColor 自适应） |
| **二期** `web/src/components/Board.tsx` + `TicketList.tsx` + `StageTrack.tsx` | 工作流页重排为左索引+右详情；闸门卡组件重做（§2.4） |
| **二期** `web/src/App.tsx` | 壳顶部新增健康状态条组件 |
| **二期** `ProcessCard / PlanCard / AskCard` 等 | 对齐新密度与三态符号语言 |
| `design-demos/`、`src/static-ui.ts` | **不动** |

## 4 · 分期执行计划

> 每期/每阶段独立提交、可单独回滚；阶段内先跑 `bun run build` + 现有 Vitest 保证零回归。**一期结束即是一份可交付的完整成果**（已换装、已清理），二期在其上叠结构改版。

### 一期 · 换肤 + 视觉语言 + 清理（地基）

**阶段 0 · 令牌重写**
- tokens.css 按新盘重写（暗盘主 + 亮盘新调），旧别名暂留一轮（阶段 2 删）
- 全局 CSS 因大量 `var(--` 引用，**换值即自动完成 ~70% 换装**
- 验收：亮/暗两主题主要页面截图走查；`--text-3 on --bg` 对比度 ≥ 4.5:1（亮盘 4.8:1 ✓、暗盘 #bdbdbd on #1a1a1a ≈ 9:1 ✓）

**阶段 1 · 全局层对齐新规格**
- style.css：按钮/输入/焦点环/滚动条/浮层对齐 §2.2；胶囊态→点状态的全局类；等宽标签类 `.mono-label`
- index.html / theme.ts 的 theme-color 同步
- 验收：登录页、看板、聊天、设置四页截图对比 dir-2 稿

**阶段 2 · 清理三类偏离项（量大，按组件分批）**
- 批次① mcp.tsx（28 处内联→mcp.css）→ 批次② ConvsPage+DeployedSummary（16 处）→ 批次③ TicketList+ReqGroups+roles-panel+agents（18 处）→ 批次④ 散点文件（~18 处）
- 同批完成：旧名→新名全库替换（codemod 一次性）、删除过时 fallback、删 tokens.css 旧别名
- 验收：`grep -r "style={{" web/src | wc -l` 从 82 降至 ≤5（仅确需动态值处，需注释豁免原因）；`grep -rE "#[0-9a-f]{3,8}" web/src --include=*.css` 仅剩 tokens.css 与豁免注释处

**阶段 3 · 一期 QA 与防回潮**
- 亮/暗双主题全页面截图走查（含键盘 focus 环、hover 态）
- 对比度抽查：正文/次要文字/琥珀按钮字色，全部 ≥ 4.5:1（大字 ≥ 3:1）
- 防回潮：CI 加一条 grep 检查脚本（禁止 *.css 新增 tokens.css 之外的裸 hex；禁止新别名）+ `style={{` 数量阈值告警
- 验收：全部页面截图归档到 `design-demos/screenshots/unify-phase1/`

### 二期 · 核心页面结构改版（在一期成果上叠）

**批次 A · 工作流页重排（最大单项，独立验收）**
- Board 页改为「左索引（按阶段分组+状态点+耗时）+ 右详情（闸门卡+阶段轨道+产物+事件时间线）」双栏
- 闸门卡组件按 §2.4 重做（chk 三态 + act 操作行）；功能逻辑不动，仅呈现层
- 验收：现有 Board 相关 Vitest 全绿；工单推进/审查/发布全流程手工走查；截图对稿

**批次 B · 健康状态条**
- App 壳顶部新组件；先用现有可得信号（闸门/工单滞留/SSE），缺数据的灯位标注「待后端」
- 验收：断连/闸门阻塞时对应灯位可见变化；不遮挡现有断连横幅逻辑

**批次 C · 密度对齐扫尾**
- chat/convs/settings 列表行高、hover、等宽标签对齐 §2.2 密度规格
- 验收：全页面截图归档 `design-demos/screenshots/unify-final/`，与 dir-2 稿并排对照

## 5 · 不做的事（反目标）

- **功能与信息分区不推翻**：4 个主 Tab（工作流/对话/会话/设置）与设置的 11 个分区保持不变；二期改的是工作流页的**呈现骨架**（卡片流→左索引+右详情），工单推进/审查/发布等业务逻辑一行不动
- 不动 `design-demos/` 档案、不动 Electron 壳（`electron/main.cjs`）配色
- 不引入新 CSS 框架/依赖，不加新字体文件（IBM Plex 已引入）
- 内联样式中确需动态值（如进度百分比宽度）保留，但需 token 化颜色部分
- 二期健康状态条不伪造数据：后端暂无的健康信号只做占位灯位，不假装在线

---

**风险**：① 亮盘是新调校（dir-2 稿只有暗盘），阶段 0 需要额外截图校色；② mcp.tsx 批次最大，单独成批便于回滚；③ 单强调原则替换涉及视觉判断，每批完成后截图给用户过目再进下一批；④ 二期 Board 重排是最大风险点——现有 Board 相关测试须全绿 + 全流程手工走查后才算过；⑤ 二期健康状态条部分信号依赖后端接口，缺失时做占位灯位并在批次 B 验收中注明。

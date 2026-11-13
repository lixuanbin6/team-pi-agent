# unslop 审计 — 记忆 / 知识库 / 共享 UI 壳

> 依据 `skill://unslop/references/signs.md`，逐组列屏上可见的 slop 迹象。
> 素材：`/tmp/pi-shots-unslop/{memory,knowledge,board}.png` 1440×900 + `web/src/style.css` + `web/src/panels.tsx` + `web/src/App.tsx` NAV。
> 判级：**Heavy slop**（迹象跨色彩、字型、图标、文案、破坏性操作、布局多组，且两屏都没有「记得住的一刻」）。走完整流程：先方向、后九遍修正。功能、内容与分区顺序不推翻。

## 1. 色彩与语义

| # | 迹象 | 位置 |
|---|---|---|
| C1 | 选中态与警告同色：分类/功能 chip 选中用 `--warn` 琥珀，侧栏 active 也是琥珀左边+底色 | memory 截图 chips、侧栏「记忆」 |
| C2 | 同一 switch 控件两种语义色：频道处 `.switch.on` 用 info 蓝，记忆处 `.switch.on` 用 warning 琥珀 | style.css L124 vs L295 |
| C3 | 破坏性操作常驻全红：每条记忆右侧「删除」红字红框，20 行 20 个红钮 | memory 列表 `.mem-item .danger-btn` |
| C4 | 同屏三语义色打架：蓝 notice + 琥珀 switch/选中 + 绿「已启用」pill | memory 上半屏 |
| C5 | 无紫蓝渐变、无发光、无 radial washes（这项不犯规，但也没有「一个亮元素」，两屏都是均匀灰卡） | 全部 |

## 2. 字型与标签

| # | 迹象 | 位置 |
|---|---|---|
| T1 | 全大写 + 宽字距字段标签：`MEM0 地址`、`SCOPE` `text-transform:uppercase; letter-spacing:.6px` | memory 配置卡 `.mem-fields label` |
| T2 | 页面标题字重不算 800/900（不算重灾），但标题/副题/正文三级拉不开，靠字号硬分 | 两页页头 |
| T3 | 域标签、路径、pill 全是 11px 灰底小方块，一屏几十个同权重 pill，没有主次 | knowledge 行卡 |

## 3. 图标

| # | 迹象 | 位置 |
|---|---|---|
| I1 | NAV 用杂锦 unicode 当图标：◫ ⌁ ◷ ◇ ◉ ▣ ⊕ ✦ ⇄；「记忆」和「角色」都是 ◉ | App.tsx NAV |
| I2 | notice 图标也是 unicode：记忆 ◉、知识库 ▣，和 NAV 撞 | panels.tsx |
| I3 | 知识库折叠节 `summary::before` 内容 "▸"/"▾" | style.css L563 |

## 4. 间距（不在 4px 阶）

| # | 迹象 | 位置 |
|---|---|---|
| S1 | `.page` padding 22/28、`.list` gap 9、`.row-card` gap 13 padding 14、`.create-bar` mb 18 — 全是任意值 | style.css |
| S2 | 同一搜索框两种宽度：记忆页撑满 900，知识库 inline maxWidth 420 | 两页 create-bar |
| S3 | 知识库行卡四行信息（名/描述/域/路径）行高松，一屏只放得下 7 条，密度低于工作流列表 | knowledge 截图 |

## 5. 文案

| # | 迹象 | 位置 |
|---|---|---|
| W1 | 占位符啰嗦：「搜索记忆...」「搜索功能/路径...」「手动添加: 如「本项目 SQL 结论写云效工单评论」」— unslop 要求短词（Search） | 两页输入框 |
| W2 | notice 长句说明书：「会话冷启动注入; 对话里含…自动沉淀，也可在下方手动添加，按项目 scope 隔离。」 | memory notice |
| W3 | 知识库 notice 同病：「功能知识索引 → 点条目列文件 → 点文件看全文…索引随 pi-workflows MR 评审。」 | knowledge notice |

## 6. 破坏性操作

| # | 迹象 | 位置 |
|---|---|---|
| D1 | 删除钮常驻全红（见 C3）。已有 `uiConfirm(danger:true)` 二次确认，但视觉先行，20 行红成一片 | memory 列表 |

## 7. 动效

| # | 迹象 | 位置 |
|---|---|---|
| M1 | 无 hover:scale、无 animate-pulse、无 transition-all（这项过关） | — |
| M2 | 页面载入无编排，列表无进出节奏；可点目标部分 <36px（kb 域小按钮、pager） | knowledge 域 pill |

## 8. 布局与「这一刻」

| # | 迹象 | 位置 |
|---|---|---|
| L1 | NAV 10 项不收敛，数字键 1-9、频道无键；侧栏 240px 里 9 项+频道挤 | App.tsx NAV |
| L2 | 记忆页纵向两卡堆叠，右满 900，1440 宽下右侧大片空；配置和库没有主次 | memory 截图 |
| L3 | 知识库是「折叠节 + 大 row-card」，信息组织靠折叠，不靠扫描结构 | knowledge 截图 |
| L4 | 两屏都没有 unslop 要求的「一个亮元素 / 记得住的一刻」——记忆没有沉淀瞬间的形状，知识库没有索引的形状 | 全部 |
| L5 | 原生 date input `mm/dd/yyyy`、Kernel :9810 绿点、右上工作区分叉 #+▾+×，属于 UI 壳噪音（本轮范围边缘，方向稿里一并收拾） | board 截图 |

## 9. 不算 slop 但要立住的

- 云效风列表是近期有意选择，重构是演进不是羞辱（spec 约束）。
- IBM Plex Sans/Mono 可留可换，需给理由。
- 深色是习惯，spec 允许一个亮色骨架参与比较。

## 方向五行（unslop Direction，先于动手）

- **Product**：team-pi-agent 的记忆与知识库——开发者给智能体存规约、查项目知识的内部工具。
- **Character**：克制、确证、可检索（calm, exact, a little warm）。
- **World**：终端夜班 + 档案索引卡（night shifts and archive cabinets），不是营销站。
- **Moments**：① 记忆添加/分类的那一下（沉淀瞬间）② 知识库 `_index.md` 的功能索引被扫读的形状。
- **Signature**：把 45 个功能索引做成一眼可扫的目录（索引行/目录卡/字索引），而不是折叠列表 + 均匀灰卡。

## 九遍修正将落在（选定方向后执行，此处只立清单）

1. 间距上 4px 阶；2. 文案改短（Search / 添加 / 删除）；3. 大写标签改 sentence case；4. unicode 图标换线性 Ico 或去图标；5. 选中态与警告分色（选中=墨/accent，警告才是琥珀）；6. 删除改安静文本，确认时才红；7. notice 收成一行或折叠；8. 知识库索引化（一屏可见密度对齐工作流）；9. 每屏立一个亮元素（索引形状 / 沉淀瞬间）。

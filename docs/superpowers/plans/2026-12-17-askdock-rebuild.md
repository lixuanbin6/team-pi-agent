# AskDock 一次到位改造（2026-12-17）

**Status**: Shipped（2026-12-17 全量交付，内核 1232/前端 215 测试全绿，实访目检通过）  **Owner**: Alex  **决策**: 方案 B 全量（P0+P1+P2），用户拍板「一次改好，不再分期观察」

## 背景
- 现状卡样式丑、机制与 wa 不一致（用户原话）
- 数据层已对齐（useAskFeed=决策派生+双检+dismiss，dock 挂 MessageList/Composer 之间）
- 真正差距：①ask_user 协议扁平（question 字符串）②选项不落盘（刷新丢选项）③AskCard 视觉无 wa 设计语言 ④无推荐项/键盘流/回执留痕 ⑤批准无风险分级 ⑥Composer 阻塞计入 stale 卡

## 交付清单
### 内核（TDD 先红后绿）
- [x] T1 ask-gate 协议升级：`questions[]` 结构化（question/header/multiSelect/recommended/options{label,description,preview}），老 `question+options` 自动包装兼容；占位判定适配任一子问题；落盘存 questions；SSE 帧透传；多问答案格式化+details.answers 结构化
- [x] T2 DecisionRecord 加可选 `ask:{questions}`（向后兼容）；createDecisionRecord 透传
- [x] T3 GET /decisions(:列表/:id) 投影带 questions（修刷新丢选项）
### 前端
- [x] T4 ask-protocol.ts：wa 纯函数移植（initDrafts/patch/buildReply）
- [x] T5 AskCard 重写：wa 视觉（token 类）+ recommended 高亮 + preview 暗色块 + notes + 键盘流（1-4/Enter/Esc）
- [x] T6 AskList 改造：折叠态 QuickBar 内嵌 chip（wa 核心）+ 展开/折叠 localStorage 持久化 + 回执留痕条 + 免打扰（无动画）
- [x] T7 批准面板风险分级：update 流转=单击；create=显示写入项；删除类=输入工单号确认
- [x] T8 Composer 阻塞排除 stale/expired
- [x] T9 CSS 全套重写（.ask-* 对齐 tokens.css）
### 验收
- [x] T10 bun test 全绿 + vitest 全绿 + tsc + build:web + kickstart + curl 验证 + push
- [x] T11 一次性验收清单给用户

## 明确不做（本轮）
- 不改 wa 源仓库；不引入 i18n（文案内联中文）；不做消息流 toolCall 化（决策记录仍是真值源）

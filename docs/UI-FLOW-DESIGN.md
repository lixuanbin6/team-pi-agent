# team-pi-agent WebUI 流程友好化设计（一版）

> 目标：把"跑流程"从猜 API 变成看点板。基于 3809 实跑发现的 3 个体验断点，最小改动。

## 断点 → 修法

| 断点（3809 实跑踩到） | 现状 | 修法 |
|---|---|---|
| 1. 点"提交审查/生成 Case"后按钮无反馈，fetch 挂几分钟，人不知道是死了还是在跑 | busy 只在 `/state` 轮询时可见（且 UI 根本没轮询） | Board 挂 `setInterval` 轮询 `/state`（5s）；卡片 `⟳ 执行中` + 按钮 disabled 已有样式钩子，接上真数据 |
| 2. 人工闸门（确认需求⏎/确认部署⏎）与普通按钮长得一样，`⏎` 符号没人懂 | `confirm:true` 静默传参 | 闸门按钮点击弹 `confirm()` 对话框，写明"人工闸门：确认后进入 X 阶段"；拒绝则不调 API |
| 3. 阶段产物（done 审查报告/cased 用例矩阵）在磁盘上，UI 看不到 | 无 `/artifacts` 端点 | `GET /artifacts?id=` 返回 `{stage: {at, verdict, ref, reply}}`（state.json 里已有，只差端点）；看板卡片显示 verdict 徽章（PASS 绿/FAIL 红），点开 modal 看 reply 全文 |

## 不做（YAGNI）

- 流程图/向导式分步 UI——看板列即流程，六列从左到右就是链路
- WebSocket 推送——5s 轮询 `/state` 够用（SSE `/events` 已有，busy 变化不值得双通道）
- 产物 markdown 渲染——`<pre>` 显示原文，和对话页一致

## 验证（3809 隔离内核 19810 全流程走 UI）

1. picked→点"确认需求"→弹闸门确认→confirmed
2. confirmed→开始开发→developing；卡片出现 ⟳（轮询期间）
3. 提交审查→按钮灰+⟳→reviewer 完成→done + PASS 徽章
4. 点徽章→modal 看审查报告全文
5. 生成 Case→cased；确认部署→闸门弹窗→deployed

改动：kernel +1 端点（~5 行），App.tsx Board 组件（~30 行），style.css verdict 徽章（~10 行）。

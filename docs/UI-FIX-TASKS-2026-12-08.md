# WebUI 交互优化任务（第一批：清单 #1-#6）

## 规格摘要
**来源**：2026-12-08 UX 交互评估报告（实测 127.0.0.1:9800/ui/ 六页 + 源码走查）
**范围**：仅 web/ 前端交互层，不改 src/ 后端、不改架构
**技术栈**：React 19 + zustand + vite，原生 CSS（style.css），不引入新 UI 库

## ⚠️ 部署红线（必须遵守）
- kernel 正在 9800 端口服务生产工单，**禁止运行会清空 `dist/ui/` 的构建脚本**（README 已警告）
- 构建验证一律输出到临时目录（如 `bunx vite build --outDir /tmp/ui-build-test`）
- 最终部署用**原子替换**：构建到临时目录 → `mv dist/ui dist/ui.bak-<日期>` → 新目录就位；验证通过后可删除备份

## 开发任务

### [ ] 任务 1：首屏/切页加载态（清单 #1）
**现状**：`App.refresh` 拉取 /state /roles /workspaces 期间，页面直出「暂无工单」空态（`web/src/components/TicketList.tsx` 末尾 empty 分支、`Board.tsx` 看板列同款）
**改法**：加 loaded 标志，首拉完成前显示骨架条或「加载中…」，空态文案只在加载完成后出现
**验收**：首屏与切页不闪现「暂无工单」；API 失败时有错误提示而非空态

### [ ] 任务 2：断连横幅全局化（清单 #2）
**现状**：`sseDown` 横幅仅渲染在 `Chat.tsx`；看板/配置页轮询全部 `apiSafe(silent)`，kernel 重启后看板静默冻结
**改法**：横幅提升到 App 根组件全局渲染，任意页面 SSE 断开即显示，恢复后消失
**验收**：在看板页模拟断连（或等 kernel 不通时）能看到横幅；恢复后自动消失

### [ ] 任务 3：Toast 改进（清单 #4）
**现状**：`Toasts.tsx` error 不自动消失；`notify` 默认 level="error"，连错几条顶满右下角，普通提示也变红
**改法**：error 30s 自动消失（可点击保留/展开）；notify 默认级别改 info
**验收**：普通操作提示不再是红色；error toast 30s 后自动消失

### [ ] 任务 4：全局手动刷新（清单 #5）
**现状**：header 无刷新按钮、无快捷键，外部变更只能靠切页触发
**改法**：header 加刷新按钮 + `R` 快捷键（输入框/textarea 聚焦时不触发）
**验收**：点击按钮或按 R 触发全局 refresh；在输入框打字按 R 无副作用

### [ ] 任务 5：工单行 date 输入减噪（清单 #6）
**现状**：每行固定渲染两个原生 `type="date"`（`TicketList.tsx` plan-input），未设日期的行全是空控件，误触即写库
**改法**：默认显示「--」，点击弹 date picker，选完即收；已设日期显示日期值，可清除
**验收**：列表行无空 date 控件；设置/清除日期功能正常，不误写库

### [ ] 任务 6：弹层原语统一（清单 #3，含安全隐患修复）
**现状**：三套弹层并存——`ui.tsx` 的 uiConfirm/uiPrompt/uiPick 用 innerHTML 拼接（**uiPick 选项未转义，别名可注入 HTML**）、`Modal.tsx`、页内表单；Esc 仅 uiPrompt 生效、无焦点圈禁
**改法**：
1. uiPick/uiConfirm/uiPrompt 选项文本改为文本节点赋值（textContent），修复 HTML 注入
2. 统一弹层行为：全局 Esc 可关、焦点圈禁（Tab 不逃逸）、关闭后焦点归还
3. uiPick 选项超过 ~8 个时显示搜索框过滤
**验收**：含 `<img onerror>` 类特殊字符的选项原样显示不被执行；所有弹窗 Esc 可关、Tab 焦点不逃逸

## 质量要求
- [ ] `tsc` 类型检查通过（如项目配置了）
- [ ] 临时目录 vite build 通过
- [ ] 不改变现有 API 调用逻辑与后端契约
- [ ] 中文文案风格与现有一致

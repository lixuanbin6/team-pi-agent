#!/usr/bin/env bash
# check-native-dialogs.sh — UI 纪律闸门：web/src 禁用浏览器原生 prompt/confirm/alert。
# 背景：2026-12-13 会话重命名漏网一处原生 prompt（亮色系统样式破坏暗色设计语言），全局扫描后补齐并加本闸门防复发。
# 统一出口：web/src/ui.tsx 的 uiConfirm / uiPrompt / uiPick（暗色弹窗，与应用设计语言一致）。
# 命中即列出位置并退出 1；白名单：ui* 原语自身、测试文件、常见误匹配词（showConfirm/confirmCard/askConfirm）。
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

hits=$(grep -rn -E "\b(prompt|confirm|alert)\s*\(" web/src --include="*.tsx" --include="*.ts" 2>/dev/null \
  | grep -vE "uiPrompt|uiConfirm|uiPick|\.test\.|\.(d\.ts)|^\S+:\s*//|\s// " \
  | grep -vE "showConfirm|confirmCard|askConfirm|onConfirm=|confirmText" || true)

if [ -n "$hits" ]; then
  echo "✘ 发现浏览器原生 prompt/confirm/alert 调用（必须改用 web/src/ui.tsx 的 uiConfirm/uiPrompt/uiPick）："
  echo "$hits"
  exit 1
fi
echo "无原生弹窗调用 ✓"
exit 0

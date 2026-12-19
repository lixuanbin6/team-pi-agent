#!/usr/bin/env bash
# ui-guard.sh — UI 统一改造防回潮闸门（PLAN-UI-UNIFY 阶段3）
#
# 三条规则（违反任一条即退出 1）：
#   R1  裸 hex 颜色只允许出现在 web/src/styles/tokens.css（设计令牌单一真相源）
#   R2  旧别名 CSS 变量禁止回归：--text-bright/--muted/--faint/--text-dim/--warn、--amber、--error
#       （阶段2批次⓪已全库淘汰，引用应一律使用 --text-1..4/--warning/--danger）
#   R3  tsx 内联 style={{ 总量 ≤ 5（当前 5 处均为注释豁免的动态计算值；
#       新增内联样式应改用全局工具类 .mt-*/.mb-*/.btn-row 或组件语义类）
#
# 用法：scripts/ui-guard.sh   （已挂入 verify.sh --web 链路，也可单独跑）
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/web/src"

FAIL=0

# R1 裸 hex：排除 tokens.css 与注释豁免行（行内含 "ui-guard:allow-hex"）
BAD_HEX=$(grep -rE "#[0-9a-fA-F]{3,8}\b" --include="*.css" . \
  | grep -v "styles/tokens.css" \
  | grep -v "ui-guard:allow-hex" || true)
if [ -n "$BAD_HEX" ]; then
  echo "✗ R1 裸 hex 出现在 tokens.css 之外（应改用令牌，或在行尾加 ui-guard:allow-hex 豁免）："
  echo "$BAD_HEX" | head -10
  FAIL=1
fi

# R2 旧别名（词边界：--warn 不误伤 --warn-soft/--warn-border；引用形式 var(--warn) / var(--warn,）
BAD_ALIAS=$(grep -rEo "var\(--(text-bright|muted|faint|text-dim|warn|amber|error|text-secondary|text-tertiary)[),]" --include="*.css" --include="*.tsx" . || true)
if [ -n "$BAD_ALIAS" ]; then
  echo "✗ R2 旧别名变量回归（用 --text-1..4/--warning/--danger）："
  echo "$BAD_ALIAS" | head -10
  FAIL=1
fi

# R3 内联样式阈值
COUNT=$(grep -rc 'style={{' --include="*.tsx" . 2>/dev/null | awk -F: '{s+=$2} END {print s+0}')
if [ "$COUNT" -gt 5 ]; then
  echo "✗ R3 内联 style={{ 总量 $COUNT > 5（新样式请用全局工具类 .mt-*/.mb-*/.btn-row 或组件语义类；确需动态值加豁免注释并说明）"
  grep -rc 'style={{' --include="*.tsx" . 2>/dev/null | grep -v ":0" | sort -t: -k2 -rn
  FAIL=1
fi

if [ "$FAIL" -eq 0 ]; then
  echo "✓ ui-guard 通过：裸 hex 0（tokens.css 之外）/ 旧别名 0 / 内联 style $COUNT ≤ 5"
fi
exit $FAIL

#!/usr/bin/env bash
# bootstrap 同步纪律的机械化：diff pi-workflows-bootstrap/ vs 运行时 ~/.pi/workspaces/pi-workflows/
# 用法：sync-bootstrap.sh          # 只列差异
#       sync-bootstrap.sh --fix    # 运行时 → bootstrap 单向覆盖（运行时是权威，bootstrap 是首装源）
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BOOT="$ROOT/pi-workflows-bootstrap"
RUN="$HOME/.pi/workspaces/pi-workflows"
# ponytail: 扩展在运行时实际住 _shared/extensions/（bootstrap 同构），roles/workflow 在根
PAIRS=("roles.json:roles.json" "workflow.json:workflow.json" "extensions:_shared/extensions")

diffs=0
for pair in "${PAIRS[@]}"; do
  b="${pair%%:*}"; r="${pair##*:}"
  if [ -d "$BOOT/$b" ]; then
    while IFS= read -r f; do
      rel="${f#"$BOOT/$b"/}"
      run="$RUN/$r/$rel"
      # G1：runtime 无副本 = 仓库单源扩展（如 global-mcp.ts 内核从 bootstrap 直载），不算差异；--fix 也不该拿不存在的文件 cp（曾报 cp 错）
      if [ ! -e "$run" ]; then
        echo "SKIP: $b/$rel（runtime 无副本，仓库单源）"
        continue
      fi
      if ! diff -q "$f" "$run" >/dev/null 2>&1; then
        echo "DIFF: $b/$rel"
        diffs=$((diffs + 1))
        # --fix 方向 = 运行时 → bootstrap（运行时是权威；曾因方向写反把运行时新角色/补丁覆盖回旧版）
        [ "${1:-}" = "--fix" ] && cp "$run" "$f" && echo "  → copied to bootstrap"
      fi
    done < <(find "$BOOT/$b" -type f -not -path "*/node_modules/*")
  else
    if ! diff -q "$BOOT/$b" "$RUN/$r" >/dev/null 2>&1; then
      echo "DIFF: $b"
      diffs=$((diffs + 1))
      [ "${1:-}" = "--fix" ] && cp "$RUN/$r" "$BOOT/$b" && echo "  → copied to bootstrap"
    fi
  fi
done
[ "$diffs" -eq 0 ] && echo "bootstrap 与运行时一致" || { echo "共 $diffs 处差异"; [ "${1:-}" != "--fix" ] && echo "(--fix 可单向覆盖 runtime ← bootstrap)"; }
exit $diffs

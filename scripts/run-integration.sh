#!/usr/bin/env bash
# 集成测试启动器：造隔离目录 → 选空闲端口 → 跑指定集成测试 → 清理。
# 用法：scripts/run-integration.sh [exec-stage|watchdog|unattended] [-- <bun test 参数>]   （默认 exec-stage）
# 测试本体拒绝在非隔离目录下运行（PI_WORKFLOWS_ROOT 必须含各自的标记），这里是唯一合法入口。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUN="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
MODE="${1:-exec-stage}"
case "$MODE" in
  exec-stage) TEST_FILE="$ROOT/src/exec-stage.integration.test.ts"; ISO_TAG="exec-stage-it" ;;
  watchdog)   TEST_FILE="$ROOT/src/watchdog.integration.test.ts";   ISO_TAG="watchdog-it" ;;
  unattended) TEST_FILE="$ROOT/src/unattended.integration.test.ts"; ISO_TAG="unattended-it" ;;
  *) echo "unknown mode: $MODE (exec-stage | watchdog | unattended)" >&2; exit 2 ;;
esac
if [ $# -gt 0 ]; then shift; fi
ISO="$(mktemp -d "$ROOT/.ekko-tmp/$ISO_TAG-XXXXXX")"
trap 'kill ${KERNEL_PID:-0} 2>/dev/null || true; rm -rf "$ISO"' EXIT
mkdir -p "$ISO/wf" "$ISO/agent"
# 选一个空闲端口（避免撞上生产 9800 与其他测试）
PORT="$($BUN -e 'const s=Bun.serve({port:0,hostname:"127.0.0.1",fetch:()=>new Response("x")});console.log(s.port!);s.stop(true)')"
TIMEOUT="${INTEGRATION_TIMEOUT:-420}"
export PI_WORKFLOWS_ROOT="$ISO/wf" TEAM_PI_AGENT_DIR="$ISO/agent" TEAM_PI_PORT="$PORT"
# 超时保护：测试卡死时连带把内核子进程一起收掉（内核由测试进程 spawn，随进程组退出）
# macOS 无 GNU timeout，用 perl 实现
exec perl -e 'alarm shift; exec @ARGV' "$TIMEOUT" "$BUN" test "$TEST_FILE" "$@"

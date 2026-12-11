#!/usr/bin/env bash
# 集成测试启动器：造隔离目录 → 选空闲端口 → 跑指定集成测试 → 清理。
# 用法：scripts/run-integration.sh [exec-stage|watchdog|unattended|backfill|extensions|ext-bind|auto-compact|guard-chain] [-- <bun test 参数>]   （默认 exec-stage）
# 测试本体在非隔离目录下显示为 skip（见各测试文件头），这里是让它们真正运行的唯一入口。
#
# 清理不放在本脚本的 trap 里：下面以 it-runner.pl 结束运行，而清理必须发生在测试进程退出【之后】，
# 所以由 it-runner.pl 在 END 块里做（它同时负责超时保护）。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUN="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
MODE="${1:-exec-stage}"
case "$MODE" in
  exec-stage) TEST_FILE="$ROOT/src/exec-stage.integration.test.ts"; ISO_TAG="exec-stage-it" ;;
  watchdog)   TEST_FILE="$ROOT/src/watchdog.integration.test.ts";   ISO_TAG="watchdog-it" ;;
  unattended) TEST_FILE="$ROOT/src/unattended.integration.test.ts"; ISO_TAG="unattended-it" ;;
  backfill)   TEST_FILE="$ROOT/src/session-backfill.integration.test.ts"; ISO_TAG="backfill-it" ;;
  extensions) TEST_FILE="$ROOT/src/extensions-load.integration.test.ts"; ISO_TAG="extensions-it" ;;
  ext-bind)   TEST_FILE="$ROOT/src/extension-binding.integration.test.ts"; ISO_TAG="ext-bind-it" ;;
  auto-compact) TEST_FILE="$ROOT/src/auto-compact.integration.test.ts"; ISO_TAG="compact-it" ;;
  guard-chain) TEST_FILE="$ROOT/src/guard-chain.integration.test.ts"; ISO_TAG="guard-chain-it" ;;
  *) echo "unknown mode: $MODE (exec-stage | watchdog | unattended | backfill | extensions | ext-bind | auto-compact | guard-chain)" >&2; exit 2 ;;
esac
if [ $# -gt 0 ]; then shift; fi
mkdir -p "$ROOT/.ekko-tmp"
ISO="$(mktemp -d "$ROOT/.ekko-tmp/$ISO_TAG-XXXXXX")"
# 建目录之后、交给 it-runner 之前如果出错（选端口失败等），目录也得清掉
trap 'rm -rf "$ISO"' EXIT
mkdir -p "$ISO/wf" "$ISO/agent"
# 选一个空闲端口（避免撞上生产 9800 与其他测试）
PORT="$($BUN -e 'const s=Bun.serve({port:0,hostname:"127.0.0.1",fetch:()=>new Response("x")});console.log(s.port!);s.stop(true)')"
TIMEOUT="${INTEGRATION_TIMEOUT:-420}"
export PI_WORKFLOWS_ROOT="$ISO/wf" TEAM_PI_AGENT_DIR="$ISO/agent" TEAM_PI_PORT="$PORT"
# 交给 it-runner.pl：超时保护 + 退出前清理。trap 在 bash 退出时触发，而此时 runner 已经自己清过目录，
# 再 rm -f 一次是空操作，无害。
perl "$ROOT/scripts/it-runner.pl" "$TIMEOUT" "$ISO" "$BUN" test "$TEST_FILE" "$@"

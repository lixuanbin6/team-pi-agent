#!/usr/bin/env bash
# verify.sh — 一条命令跑完全部工程闸门。CI 与本机跑的是同一个脚本，避免「本机过了 CI 挂」。
#
# 用法：scripts/verify.sh [--web] [--no-integration] [--smoke]
#   --web             额外跑前端组件测试（vitest）+ 构建到临时目录（验证 web/ 能打包；不写 dist/，见下）
#   --no-integration  跳过四套集成测试（只想快速看单测/类型时用）
#   --smoke           全部闸门过后追加真实 GLM 冒烟（bun run src/smoke.ts，继承 ~/.pi/agent 凭据；
#                     生产依赖升级合并前必跑——dependabot 政策的自动化载体，CI 无凭据不跑）
#
# 退出码：0 = 全部通过；1 = 有步骤失败。所有步骤都会跑完再退出（一次看全问题），
# 某一步失败不会被后面的步骤掩盖——每步的退出码单独记录并打印。
#
# 不做的事（有意）：
#   * 不跑 `npm run build:web`。它的 outDir 是仓库里的 dist/ui，而生产内核按请求读盘服务这个目录——
#     在工作副本里跑它等于直接改线上界面（emptyOutDir 还会先清空）。--web 用隔离的 outDir。
#   * 不启动、不重启任何服务；不读写生产目录 ~/.pi。集成测试经 run-integration.sh 在隔离目录运行。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUN="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
cd "$ROOT"

DO_WEB=0
DO_INTEGRATION=1
DO_SMOKE=0
for arg in "$@"; do
  case "$arg" in
    --web) DO_WEB=1 ;;
    --no-integration) DO_INTEGRATION=0 ;;
    --smoke) DO_SMOKE=1 ;;
    -h|--help) sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
  esac
done

FAILED=()
step() {
  # step <名称> <命令…>：打印名称、执行、记录失败。不 set -e：失败后继续跑后面的步骤。
  local name="$1"; shift
  printf '\n▶ %s\n' "$name"
  local rc=0
  "$@" || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '✔ %s\n' "$name"
  else
    printf '✘ %s (exit %s)\n' "$name" "$rc" >&2
    FAILED+=("$name")
  fi
  return 0
}

# 显式拒绝在「指向生产的 PI_WORKFLOWS_ROOT」下运行：单测里有若干文件导入 core/*，
# 它们按这个常量解析数据目录——一旦指向真实目录，测试就可能写穿生产数据。
if [ -n "${PI_WORKFLOWS_ROOT:-}" ] && [ "${PI_WORKFLOWS_ROOT}" != "${PI_WORKFLOWS_ROOT#"$HOME"/.pi/}" ]; then
  echo "拒绝运行：PI_WORKFLOWS_ROOT 指向生产目录 ($PI_WORKFLOWS_ROOT)。先 unset 它。" >&2
  exit 2
fi

echo "verify: root=$ROOT  bun=$("$BUN" --version)  integration=$DO_INTEGRATION  web=$DO_WEB"

# 个人技能仓库备份对账（源目录不存在则跳过，CI 环境无 ~/.pi/agent 不受影响）
step "personal-skills 对账（用户技能目录 vs 仓库镜像）" "$ROOT/scripts/sync-personal-skills.sh" --check
step "lint (biome check：正确性/可疑模式门禁，规则范围见 biome.json)" "$BUN" x biome check .
step "typecheck (tsc --noEmit，含 src/ 与 web/)" "$BUN" x tsc --noEmit -p tsconfig.json
step "unit tests (bun test；集成测试在非隔离目录下显示为 skip)" "$BUN" test

if [ "$DO_INTEGRATION" -eq 1 ]; then
  # 四套集成测试各自在独立的隔离目录 + 随机端口下运行，互不影响，也不碰生产。
  step "integration: exec-stage (B1 审查闸门 / C2 git 异步 / A3 文件根)" bash scripts/run-integration.sh exec-stage
  step "integration: watchdog (B2 工具结束后的看门狗预算)" bash scripts/run-integration.sh watchdog
  step "integration: unattended (B4 企微处理器 / B5 角色变更 / C1 一次性任务)" bash scripts/run-integration.sh unattended
  step "integration: guard-chain (任务 3.4：runRole 调用上下文 × nacos-guard 真装配，无引擎替身)" bash scripts/run-integration.sh guard-chain
  # PC-1 4.4：扩展绑定冒烟——session_start/notify/setStatus/confirm+官方示例 notify/custom-footer（SDK 升级必跑）
  step "integration: extension-bind (PC-1 4.4：扩展绑定 + 官方示例 notify/custom-footer 冒烟)" bash scripts/run-integration.sh ext-bind
fi

# 路由清单 + kernel 导出面快照：防止重构时路由被重复键静默覆盖、或桌面壳引用的导出消失。
# 只读，但它 import kernel → workflow.ts 在模块加载期读 WF_ROOT 下的 workflow.json/roles.json——
# CI 的 runner 上没有 ~/.pi，所以给这一步一个隔离根 + 最小夹具（结构与 scripts/test-preload.ts 相同）。
SNAP_ISO="$(mktemp -d "$ROOT/.ekko-tmp/snapshot-it-XXXXXX")"
mkdir -p "$SNAP_ISO/wf" "$SNAP_ISO/agent"
cat > "$SNAP_ISO/wf/workflow.json" <<'JSON'
{"picked":{"role":"explorer","auto":true},"confirmed":{"gate":"human"},"developing":{"role":"explorer","auto":false},"done":{"role":"explorer","auto":true,"gate":"review-pass"},"cased":{"role":"explorer","auto":true},"testing":{"role":"explorer","auto":true,"gate":"test-pass"},"deployed":{"gate":"human"}}
JSON
cat > "$SNAP_ISO/wf/roles.json" <<'JSON'
{"explorer":{"displayName":"explorer","cwd":"$repo","readOnly":true,"model":"fake/m:low","systemPrompt":"fixture","tools":[]}}
JSON
step "route snapshot (scripts/snapshot-routes.ts --check)" env PI_WORKFLOWS_ROOT="$SNAP_ISO/wf" TEAM_PI_AGENT_DIR="$SNAP_ISO/agent" "$BUN" scripts/snapshot-routes.ts --check
rm -rf "$SNAP_ISO"

# Bootstrap 双拷贝对账（G-S1 / INDEX 悬而未决项落地）：pi-workflows-bootstrap（首装源）与运行时（权威）的漂移检查。
# 本地才跑：CI runner 无 ~/.pi 运行时目录，自动跳过。只读模式，退出码 = 差异数，>0 即闸门红——
# 提示先跑 scripts/sync-bootstrap.sh --fix（收编运行时手工改动）或 --promote（发布仓库批次改动）。
if [ -d "${HOME}/.pi/workspaces/pi-workflows" ]; then
  step "bootstrap sync check (双拷贝漂移对账，只读)" bash scripts/sync-bootstrap.sh
else
  echo "▶ bootstrap sync check：跳过（本机无运行时目录，CI 场景）"
fi

if [ "$DO_WEB" -eq 1 ]; then
  WEB_OUT="$ROOT/.ekko-tmp/verify-ui"
  rm -rf "$WEB_OUT"; mkdir -p "$WEB_OUT"
  # outDir 相对 vite 的 root（web/），所以是 ../.ekko-tmp/…；emptyOutDir 只清这个临时目录
  step "web build (输出到 .ekko-tmp/verify-ui，不碰 dist/ui)" "$BUN" x vite build --config web/vite.config.ts --outDir ../.ekko-tmp/verify-ui --emptyOutDir
  # 前端组件测试（vitest + happy-dom，PLAN-v12 E 组）：web/src 的 .test.tsx；
  # bun test 不吃这些文件（见根 bunfig.toml pathIgnorePatterns），两套 runner 各管各的后缀。
  step "web tests (vitest run: 组件渲染测试，见 web/vitest.config.ts)" "$BUN" run test:web
  # UI 纪律（G-R1 弹窗体系防复发）：web 界面禁用浏览器原生 prompt/confirm/alert，统一走 ui.tsx 原语
  step "web native-dialog check (禁浏览器原生弹窗)" bash scripts/check-native-dialogs.sh
  # UI 统一防回潮（PLAN-UI-UNIFY 阶段3）：裸 hex/旧别名/内联样式阈值
  step "ui-guard (裸 hex 0/旧别名 0/内联 ≤5)" bash scripts/ui-guard.sh
fi

if [ "$DO_SMOKE" -eq 1 ]; then
  # 冒烟放在最后：全闸门过完才发真实请求。cwd=/tmp、不碰工作区，只验证「SDK+凭据+模型链」活链路。
  step "smoke (真实 GLM 往返，继承 ~/.pi/agent 凭据)" "$BUN" run src/smoke.ts
fi

echo
echo "================ verify 汇总 ================"
if [ "${#FAILED[@]}" -eq 0 ]; then
  echo "全部通过"
  exit 0
fi
# ${FAILED[@]+…} 写法：macOS 自带 bash 3.2 在 set -u 下展开空数组会报 unbound variable
for f in ${FAILED[@]+"${FAILED[@]}"}; do echo "  - $f"; done
exit 1

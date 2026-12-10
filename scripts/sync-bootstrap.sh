#!/usr/bin/env bash
# bootstrap 同步纪律的机械化：比对 pi-workflows-bootstrap/（首装源）与运行时 ~/.pi/workspaces/pi-workflows/（权威）
# 方向语义（2026-11-23 / 2026-12-10 两次事故教训：方向写反会把运行时旧副本整体盖回仓库、丢掉整批未发布改动）：
#   --fix     = 运行时 → 仓库   收编运行时上的手工改动（运行时是权威，仓库是首装源）
#   --promote = 仓库 → 运行时   把仓库里的批次改动发布到运行时（覆盖前把运行时旧文件快照到备份目录）
# 防丢失守卫：覆盖 roles.json / workflow.json 前做语义比对，若「目标侧有、源侧无」的角色/节，
#   默认 REFUSE 该文件且不改内容（退出码 3），加 --force 才放行。extensions 逐文件纯 cp，不做语义守卫。
# 用法：sync-bootstrap.sh                      # 只读，列差异（退出码 = 差异数）
#       sync-bootstrap.sh --fix [--force]      # 运行时 → 仓库
#       sync-bootstrap.sh --promote [--force]  # 仓库 → 运行时
# 目录可用环境变量覆盖（测试用）：PI_WORKFLOWS_DIR / PI_BOOTSTRAP_DIR / PI_BACKUP_DIR
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="${PI_WORKFLOWS_DIR:-$HOME/.pi/workspaces/pi-workflows}"
BOOT="${PI_BOOTSTRAP_DIR:-$ROOT/pi-workflows-bootstrap}"
BACKUP_DIR="${PI_BACKUP_DIR:-$HOME/.pi/backups/pi-workflows}"
# ponytail: 扩展在运行时实际住 _shared/extensions/（bootstrap 同构），roles/workflow 在根
PAIRS=("roles.json:roles.json" "workflow.json:workflow.json" "extensions:_shared/extensions")

MODE=""
FORCE=false
for a in "$@"; do
  case "$a" in
    --fix) MODE="fix" ;;
    --promote) MODE="promote" ;;
    --force) FORCE=true ;;
    *) echo "未知参数 $a，忽略（支持 --fix / --promote / --force）" >&2 ;;
  esac
done
SRC_LABEL="运行时"; DST_LABEL="仓库" # --fix：源=运行时，目标=仓库
if [ "$MODE" = "promote" ]; then SRC_LABEL="仓库"; DST_LABEL="运行时"; fi

# 语义守卫（bun）：首行 __STATS__ src=N dst=M，随后每行一个「目标侧有、源侧无」的项；
# 源侧 JSON 解析失败 → __STATS__ parse-error-source；目标侧解析失败 → __STATS__ parse-error-target
json_guard() { # $1=src $2=dst $3=roles|workflow
  PI_G_SRC="$1" PI_G_DST="$2" PI_G_KIND="$3" bun -e '(() => {
    const fs = require("fs");
    const read = p => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return undefined; } };
    // 角色名两种形态都认：顶层扁平 {analyst:{...}} 或包一层 {roles:{...}}
    const roleNames = o => { const r = o && typeof o === "object" ? o.roles : null; return Object.keys(r && typeof r === "object" && !Array.isArray(r) ? r : o); };
    // 节路径 = 任意层级对象路径，且该对象含 role 或 prompt 键（如 developing.frontend、done.risk）
    const sections = (o, p = "", acc = []) => { for (const k in o) { const v = o[k], np = p ? p + "." + k : k; if (v && typeof v === "object" && !Array.isArray(v)) { if ("role" in v || "prompt" in v) acc.push(np); sections(v, np, acc); } } return acc; };
    const s = read(process.env.PI_G_SRC), d = read(process.env.PI_G_DST);
    if (d === undefined) { console.log("__STATS__ parse-error-target"); return; }
    if (s === undefined) { console.log("__STATS__ parse-error-source"); return; }
    const items = process.env.PI_G_KIND === "roles" ? roleNames : sections;
    const sv = new Set(items(s)), dv = items(d);
    console.log("__STATS__ src=" + sv.size + " dst=" + dv.length);
    dv.filter(x => !sv.has(x)).forEach(x => console.log(x));
  })()'
}

diffs=0; fixed=0; refused=0
backup_ts=""; backup_root=""

snapshot() { # $1=将被覆盖的运行时旧文件 $2=运行时内相对路径
  [ -e "$1" ] || return 0
  if [ -z "$backup_ts" ]; then
    backup_ts="$(date +%Y%m%d-%H%M%S)"
    backup_root="$BACKUP_DIR/$backup_ts"
    mkdir -p "$backup_root"
  fi
  local sub; sub="$(dirname "$2")"; [ "$sub" = "." ] && sub=""
  mkdir -p "$backup_root/$sub"
  cp -p "$1" "$backup_root/$sub/"
  echo "  → 已快照运行时旧文件到 $backup_root/$2"
}

# 单文件（roles.json / workflow.json）同步，覆盖前过防丢失守卫
sync_pair() { # $1=bootstrap相对路径 $2=运行时相对路径
  local b="$1" r="$2" src dst kind="" line stats mlist s_n d_n unit
  src="$RUN/$r"; dst="$BOOT/$b"
  if [ "$MODE" = "promote" ]; then src="$BOOT/$b"; dst="$RUN/$r"; fi
  if [ ! -e "$src" ]; then
    echo "DIFF: $b"; diffs=$((diffs + 1))
    [ -n "$MODE" ] && echo "  → WARN: 源侧文件缺失（$src），跳过覆盖"
    return
  fi
  if diff -q "$src" "$dst" >/dev/null 2>&1; then return; fi
  echo "DIFF: $b"; diffs=$((diffs + 1))
  [ -z "$MODE" ] && return

  case "$b" in roles.json) kind="roles" ;; workflow.json) kind="workflow" ;; esac
  if [ -n "$kind" ]; then
    unit="角色"; [ "$kind" = "workflow" ] && unit="节"
    stats=""; mlist=""
    while IFS= read -r line; do
      case "$line" in
        "__STATS__ "*) stats="${line#__STATS__ }" ;;
        *) [ -n "$mlist" ] && mlist="$mlist、"; mlist="$mlist$line" ;;
      esac
    done < <(json_guard "$src" "$dst" "$kind")
    if [ "$stats" = "parse-error-source" ]; then
      echo "REFUSE $b：源侧 $src JSON 解析失败，无法做语义守卫比对，拒绝覆盖（修复源侧 JSON 或加 --force）"
      refused=$((refused + 1)); return
    fi
    if [ -z "$stats" ]; then
      # fail-closed：守卫本身异常（bun 不可用/崩溃等）时拒绝覆盖，绝不静默放行
      if [ "$FORCE" = true ]; then
        echo "  (--force 放行守卫：守卫执行异常，未做语义校验)"
      else
        echo "REFUSE $b：语义守卫执行异常（无统计输出），拒绝覆盖；确认强制请加 --force"
        refused=$((refused + 1)); return
      fi
    fi
    [ "$stats" = "parse-error-target" ] && echo "  (WARN: 目标侧 $dst JSON 解析失败，跳过语义守卫)"
    if [ -n "$mlist" ]; then
      if [ "$FORCE" = true ]; then
        echo "  (--force 放行守卫：忽略${SRC_LABEL}缺失的 $mlist)"
      else
        s_n="${stats#src=}"; s_n="${s_n%% *}"; d_n="${stats##*dst=}"
        echo "REFUSE $b：${SRC_LABEL}缺${unit} $mlist（${DST_LABEL} $d_n ${unit} / ${SRC_LABEL} $s_n ${unit}）——源侧副本疑似过期；确认要以源侧为准请加 --force"
        refused=$((refused + 1)); return
      fi
    fi
  fi
  [ "$MODE" = "promote" ] && snapshot "$dst" "$r"
  cp "$src" "$dst"
  fixed=$((fixed + 1))
  echo "  → copied（${SRC_LABEL} → ${DST_LABEL}）"
}

# extensions 目录：逐文件比对，只做纯文件 cp，不涉及 JSON 语义
sync_dir() { # $1=bootstrap相对路径 $2=运行时相对路径
  local b="$1" r="$2" f rel run_file
  while IFS= read -r f; do
    rel="${f#"$BOOT/$b"/}"
    run_file="$RUN/$r/$rel"
    # runtime 无副本 = 仓库单源扩展（如 global-mcp.ts 内核从 bootstrap 直载），不算差异；两个方向都不该 cp（曾报 cp 错）
    if [ ! -e "$run_file" ]; then
      echo "SKIP: $b/$rel（runtime 无副本，仓库单源）"
      continue
    fi
    if diff -q "$f" "$run_file" >/dev/null 2>&1; then continue; fi
    echo "DIFF: $b/$rel"; diffs=$((diffs + 1))
    [ -z "$MODE" ] && continue
    if [ "$MODE" = "promote" ]; then
      snapshot "$run_file" "$r/$rel"
      cp "$f" "$run_file"
    else
      cp "$run_file" "$f"
    fi
    fixed=$((fixed + 1))
    echo "  → copied（${SRC_LABEL} → ${DST_LABEL}）"
  done < <(find "$BOOT/$b" -type f -not -path "*/node_modules/*")
}

for pair in "${PAIRS[@]}"; do
  b="${pair%%:*}"; r="${pair##*:}"
  if [ -d "$BOOT/$b" ]; then sync_dir "$b" "$r"; else sync_pair "$b" "$r"; fi
done

if [ "$refused" -gt 0 ]; then
  echo "共 $refused 个文件被防丢失守卫拦截、未被改动（确认以源侧为准请加 --force 重跑）"
elif [ "$diffs" -eq 0 ]; then
  echo "bootstrap 与运行时一致"
elif [ -n "$MODE" ] && [ "$fixed" -eq "$diffs" ]; then
  echo "已同步 $fixed 处差异（${SRC_LABEL} → ${DST_LABEL}）"
else
  echo "共 $((diffs - fixed)) 处差异未处理"
  if [ -z "$MODE" ]; then
    echo "(--fix = 运行时 → 仓库，收编运行时手工改动；--promote = 仓库 → 运行时，发布仓库批次改动)"
  fi
fi
if [ "$MODE" = "promote" ]; then
  echo "提示：workflow.json 需重启内核才生效；roles.json 变更会使企微频道会话在下一条消息时重建"
fi

if [ "$refused" -gt 0 ]; then exit 3; fi
if [ "$diffs" -eq 0 ] || { [ -n "$MODE" ] && [ "$fixed" -eq "$diffs" ]; }; then exit 0; fi
exit "$diffs"

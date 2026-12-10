#!/usr/bin/env bash
# sync-bootstrap.sh 冒烟测试：全部走 PI_BOOTSTRAP_DIR / PI_WORKFLOWS_DIR / PI_BACKUP_DIR 临时目录，绝不触碰真实 ~/.pi 与仓库 bootstrap。
# 运行：bash scripts/sync-bootstrap.test.sh
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SH="$SCRIPT_DIR/sync-bootstrap.sh"
TMP="$(mktemp -d /tmp/synctest.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
CUR_ROOT=""; CUR_BOOT=""; CUR_RUN=""; CUR_BAK=""
ok()  { echo "PASS: $1"; pass=$((pass + 1)); }
bad() { echo "FAIL: $1"; fail=$((fail + 1)); }
check() { [ "$2" -eq 0 ] && ok "$1" || bad "$1"; }

fresh() { # $1=场景名：建好 boot/run/backups 并设置全局 CUR_*（不用命令替换，避免子 shell 丢全局）
  CUR_ROOT="$TMP/$1"
  CUR_BOOT="$CUR_ROOT/boot"; CUR_RUN="$CUR_ROOT/run"; CUR_BAK="$CUR_ROOT/backups"
  rm -rf "$CUR_ROOT"
  mkdir -p "$CUR_BOOT/extensions" "$CUR_RUN/_shared/extensions" "$CUR_BAK"
}
runsh() { # $@=脚本参数；环境变量指向当前场景临时目录；设置全局 OUT/RC
  [ -n "$CUR_BOOT" ] && [ -d "$CUR_BOOT" ] || { echo "FATAL: CUR_* 未初始化"; exit 9; }
  OUT="$(PI_BOOTSTRAP_DIR="$CUR_BOOT" PI_WORKFLOWS_DIR="$CUR_RUN" PI_BACKUP_DIR="$CUR_BAK" bash "$SH" "$@" 2>&1)"; RC=$?
}

# 固定数据
ROLES_BASE='{"analyst":{"prompt":"a"},"reviewer":{"prompt":"r"},"logbot":{"prompt":"l"}}'
ROLES_RICH='{"analyst":{"prompt":"a2"},"reviewer":{"prompt":"r"},"logbot":{"prompt":"l"},"fe-developer":{"prompt":"fe"}}'
ROLES_HOTFIX='{"analyst":{"prompt":"a"},"reviewer":{"prompt":"r"},"logbot":{"prompt":"l"},"hotfix-agent":{"prompt":"h"}}' # 运行时多出的角色（手工改动）
WF_FULL='{"picked":{"prompt":"p"},"developing":{"prompt":"d","frontend":{"prompt":"df"},"light":{"prompt":"dl"}},"done":{"prompt":"x","frontend":{"prompt":"donete"},"risk":{"role":"qa"}},"testing":{"role":"tester"}}'
WF_OLD='{"picked":{"prompt":"p"},"developing":{"prompt":"d","light":{"prompt":"dl"}},"done":{"prompt":"x","risk":{"role":"qa"}},"testing":{"role":"tester"}}'

put_std() { # 按当前 CUR_* 写标准差异夹具：boot=富集版，run=旧版
  echo "$ROLES_RICH" > "$CUR_BOOT/roles.json"; echo "$WF_FULL" > "$CUR_BOOT/workflow.json"
  echo "$ROLES_BASE" > "$CUR_RUN/roles.json";  echo "$WF_OLD"  > "$CUR_RUN/workflow.json"
  echo "ext-a" > "$CUR_BOOT/extensions/a.ts";  echo "ext-a" > "$CUR_RUN/_shared/extensions/a.ts"
}

echo "== 场景① 两边一致 → 「一致」+ 退出 0 =="
fresh s1
echo "$ROLES_BASE" > "$CUR_BOOT/roles.json"; echo "$ROLES_BASE" > "$CUR_RUN/roles.json"
echo "$WF_OLD"     > "$CUR_BOOT/workflow.json"; echo "$WF_OLD" > "$CUR_RUN/workflow.json"
echo "ext-a" > "$CUR_BOOT/extensions/a.ts"; echo "ext-a" > "$CUR_RUN/_shared/extensions/a.ts"
runsh
echo "$OUT" | grep -q "bootstrap 与运行时一致"; check "①输出含「一致」" $?
[ "$RC" -eq 0 ]; check "①退出码 0（实际 $RC）" $?

echo "== 场景② 运行时 roles 缺 fe-developer → --fix REFUSE + 退出 3 + 仓库文件不变 =="
fresh s2; put_std
cp "$CUR_BOOT/roles.json" "$CUR_ROOT/boot-roles-before.json"
runsh --fix
echo "$OUT" | grep -q "REFUSE roles.json"; check "②输出 REFUSE roles.json" $?
echo "$OUT" | grep -q "运行时缺角色 fe-developer"; check "②列出缺失角色 fe-developer" $?
echo "$OUT" | grep -q "仓库 4 角色 / 运行时 3 角色"; check "②两侧角色计数正确" $?
[ "$RC" -eq 3 ]; check "②退出码 3（实际 $RC）" $?
diff -q "$CUR_ROOT/boot-roles-before.json" "$CUR_BOOT/roles.json" >/dev/null; check "②仓库 roles.json 内容未变" $?

echo "== 场景③ 同数据 --fix --force → 覆盖成功 + 退出 0 =="
fresh s3; put_std
runsh --fix --force
[ "$RC" -eq 0 ]; check "③退出码 0（实际 $RC）" $?
diff -q "$CUR_BOOT/roles.json" "$CUR_RUN/roles.json" >/dev/null; check "③仓库 roles.json 已被运行时覆盖" $?
if grep -q fe-developer "$CUR_BOOT/roles.json"; then bad "③fe-developer 不应还在仓库（--force 明确放行丢弃）"; else ok "③fe-developer 已按 --force 语义从仓库移除"; fi

echo "== 场景④ 仓库比运行时多内容 → --promote 覆盖运行时 + 备份 + 提示行 =="
fresh s4; put_std
echo "ext-v1" > "$CUR_BOOT/extensions/a.ts"; echo "ext-v0" > "$CUR_RUN/_shared/extensions/a.ts"
echo "repo-only" > "$CUR_BOOT/extensions/b.ts"
runsh --promote
grep -q fe-developer "$CUR_RUN/roles.json"; check "④运行时 roles.json 已被仓库覆盖" $?
grep -q '"frontend"' "$CUR_RUN/workflow.json"; check "④运行时 workflow.json 已被仓库覆盖" $?
grep -q "ext-v1" "$CUR_RUN/_shared/extensions/a.ts"; check "④extensions 已覆盖（运行时已有副本的文件）" $?
echo "$OUT" | grep -q "SKIP: extensions/b.ts"; check "④仓库单源 b.ts 打印 SKIP" $?
ls "$CUR_BAK"/*/roles.json >/dev/null 2>&1; check "④备份目录存在旧 roles.json" $?
grep -q '"prompt":"a"' "$CUR_BAK"/*/roles.json; check "④备份内容是覆盖前的旧文件" $?
ls "$CUR_BAK"/*/_shared/extensions/a.ts >/dev/null 2>&1; check "④备份目录含旧扩展文件" $?
echo "$OUT" | grep -q "提示：workflow.json 需重启内核才生效"; check "④末尾打印提示行" $?
[ "$RC" -eq 0 ]; check "④退出码 0（实际 $RC）" $?

echo "== 场景⑤ 运行时 workflow 缺 developing.frontend 节 → --fix REFUSE workflow.json =="
fresh s5
echo "$ROLES_BASE" > "$CUR_BOOT/roles.json"; echo "$ROLES_BASE" > "$CUR_RUN/roles.json"
echo "$WF_FULL"    > "$CUR_BOOT/workflow.json"; echo "$WF_OLD" > "$CUR_RUN/workflow.json"
runsh --fix
echo "$OUT" | grep -q "REFUSE workflow.json"; check "⑤输出 REFUSE workflow.json" $?
echo "$OUT" | grep -q "缺节 developing.frontend、done.frontend"; check "⑤列出缺失节路径" $?
[ "$RC" -eq 3 ]; check "⑤退出码 3（实际 $RC）" $?

echo "== 附加⑥ promote 方向守卫：运行时多 hotfix-agent、仓库没有 → REFUSE + 退出 3 + 运行时不变 =="
fresh s6
echo "$ROLES_HOTFIX" > "$CUR_RUN/roles.json"; echo "$ROLES_BASE" > "$CUR_BOOT/roles.json"
echo "$WF_OLD" > "$CUR_RUN/workflow.json"; echo "$WF_OLD" > "$CUR_BOOT/workflow.json"
runsh --promote
echo "$OUT" | grep -q "REFUSE roles.json：仓库缺角色 hotfix-agent"; check "⑥promote 方向守卫生效" $?
[ "$RC" -eq 3 ]; check "⑥退出码 3（实际 $RC）" $?
grep -q hotfix-agent "$CUR_RUN/roles.json"; check "⑥运行时文件未被改动" $?

echo "== 附加⑦ 只读模式有差异 → 退出码=差异数 =="
fresh s7; put_std
echo "x1" > "$CUR_BOOT/extensions/a.ts"; echo "x0" > "$CUR_RUN/_shared/extensions/a.ts"
runsh   # roles.json + workflow.json + a.ts = 3 处差异
[ "$RC" -eq 3 ]; check "⑦退出码=3（实际 $RC）" $?
echo "$OUT" | grep -q "共 3 处差异未处理"; check "⑦汇总行正确" $?
echo "$OUT" | grep -q -- "--fix = 运行时 → 仓库"; check "⑦提示方向语义（修正后的文案）" $?

echo
echo "结果：$pass 通过 / $fail 失败（临时目录 $TMP 已清理）"
exit "$fail"

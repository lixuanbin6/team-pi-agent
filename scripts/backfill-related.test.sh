#!/usr/bin/env bash
# backfill-related.ts 自测：全部走临时目录，绝不触碰真实 ~/.pi（脚本自身也有 ~/.pi 硬护栏）。
# 场景：造数据 → dry-run 输出计划且不写盘 → --apply 后 related 被补且同目录有带时间戳备份 → 护栏/坏输入拒绝。
# 运行：bash scripts/backfill-related.test.sh
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d /tmp/backfill-test.XXXXXX)"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok()  { echo "PASS: $1"; pass=$((pass + 1)); }
bad() { echo "FAIL: $1"; fail=$((fail + 1)); }
check() { [ "$2" -eq 0 ] && ok "$1" || bad "$1"; }

fresh() { # $1=场景名：建数据目录 + 写标准夹具 state.json（内容同时存 $TMP/<场景>-before.json 备查）
  CUR="$TMP/$1"; rm -rf "$CUR"; mkdir -p "$CUR"
  UP="2026-06-01T00:00:00.000Z"
  cat > "$CUR/state.json" <<EOF
{"tickets":{
  "FAN-P":{"id":"FAN-P","stage":"developing","project":"hlk-be","updatedAt":"$UP"},
  "fan-1":{"id":"fan-1","stage":"picked","project":"hlk-be","fanParent":"FAN-P","updatedAt":"$UP"},
  "fan-2":{"id":"fan-2","stage":"picked","project":"hlk-touch","fanParent":"FAN-P","updatedAt":"$UP"},
  "HLKCRM-5001":{"id":"HLKCRM-5001","stage":"picked","project":"hlk-be","updatedAt":"$UP"},
  "HLKCRM-5001-touch":{"id":"HLKCRM-5001-touch","stage":"picked","project":"hlk-touch","updatedAt":"$UP"},
  "HLKCRM-6000":{"id":"HLKCRM-6000","stage":"picked","project":"hlk-be","updatedAt":"$UP"},
  "HLKCRM-6001":{"id":"HLKCRM-6001","stage":"picked","project":"hlk-be","updatedAt":"$UP"},
  "A-LINKED":{"id":"A-LINKED","stage":"picked","related":["B-LINKED"],"updatedAt":"$UP"},
  "B-LINKED":{"id":"B-LINKED","stage":"picked","related":["A-LINKED"],"updatedAt":"$UP"}
}}
EOF
  cp "$CUR/state.json" "$TMP/$1-before.json"
}

echo "== 场景① dry-run：输出计划、不写盘 =="
fresh s1
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$CUR" 2>&1)"; RC=$?
[ "$RC" -eq 0 ]; check "①退出码 0（实际 $RC）" $?
echo "$OUT" | grep -q "规则=fanParent 锚=FAN-P"; check "①fanout 组（锚=FAN-P）" $?
echo "$OUT" | grep -q "规则=prefix 锚=HLKCRM-5001"; check "①前缀组（锚=HLKCRM-5001）" $?
echo "$OUT" | grep -q "补 related: fan-1 → \[FAN-P\]"; check "①子票补向父票" $?
echo "$OUT" | grep -q "补 related: HLKCRM-5001-touch → \[HLKCRM-5001\]"; check "①扩展号补向基号" $?
echo "$OUT" | grep -q "HLKCRM-6000"; RC=$?; [ "$RC" -eq 1 ]; check "①纯数字相邻（6000/6001）不进计划" $?
echo "$OUT" | grep -q "dry-run 结束"; check "①声明 dry-run 未写" $?
ls "$CUR" | grep -q "bak-related"; RC=$?; [ "$RC" -eq 1 ]; check "①dry-run 不产生备份" $?
diff -q "$TMP/s1-before.json" "$CUR/state.json" >/dev/null; check "①state.json 内容未变" $?

echo "== 场景② --apply：写盘 + 同目录带时间戳备份 =="
fresh s2
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$CUR" --apply 2>&1)"; RC=$?
[ "$RC" -eq 0 ]; check "②退出码 0（实际 $RC）" $?
BAK="$(ls "$CUR"/state.json.bak-related-* 2>/dev/null | head -1)"
[ -n "$BAK" ]; check "②同目录生成带时间戳备份" $?
diff -q "$TMP/s2-before.json" "$BAK" >/dev/null; check "②备份 = 写前原文件快照" $?
diff -q "$CUR/state.json" "$BAK" >/dev/null; RC=$?; [ "$RC" -eq 1 ]; check "②写后文件与备份不同（确已变更）" $?
bun -e '
  const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const t = s.tickets;
  const assert = (c, m) => { if (!c) { console.error("FAIL " + m); process.exit(1); } };
  assert(JSON.stringify(t["FAN-P"].related) === JSON.stringify(["fan-1","fan-2"]), "父票 related=双子");
  assert(JSON.stringify(t["fan-1"].related) === JSON.stringify(["FAN-P"]), "子1 → 父");
  assert(JSON.stringify(t["fan-2"].related) === JSON.stringify(["FAN-P"]), "子2 → 父");
  assert(!t["fan-1"].related.includes("fan-2") && !t["fan-2"].related.includes("fan-1"), "子票互不互联（星型）");
  assert(JSON.stringify(t["HLKCRM-5001"].related) === JSON.stringify(["HLKCRM-5001-touch"]), "基号 → 扩展号");
  assert(JSON.stringify(t["HLKCRM-5001-touch"].related) === JSON.stringify(["HLKCRM-5001"]), "扩展号 → 基号");
  assert(!t["HLKCRM-6000"].related && !t["HLKCRM-6001"].related, "纯数字相邻不动");
  assert(JSON.stringify(t["A-LINKED"].related) === JSON.stringify(["B-LINKED"]), "已带 related 的票不动");
  assert(Date.parse(t["FAN-P"].updatedAt) > Date.parse("2026-06-01T00:00:00.000Z"), "补关联刷新 updatedAt");
  console.log("OK");
' "$CUR/state.json" >/dev/null 2>&1; check "②写后 related 形态正确（星型/只动目标票/刷新时间）" $?
[ -e "$CUR/state.json.tmp-backfill" ]; RC=$?; [ "$RC" -eq 1 ]; check "②无残留 tmp 文件（原子替换）" $?

echo "== 场景③ 安全护栏：~/.pi 下路径拒绝（含路径穿越归一） =="
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$HOME/.pi/workspaces/pi-workflows" 2>&1)"; RC=$?
[ "$RC" -eq 3 ]; check "③退出码 3（实际 $RC）" $?
echo "$OUT" | grep -q "禁止读写真实运行时"; check "③提示禁入 ~/.pi" $?
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$HOME/.pi/workspaces/pi-workflows/../pi-workflows" 2>&1)"; RC=$?
[ "$RC" -eq 3 ]; check "③路径穿越归一后仍拒绝（实际 $RC）" $?
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$HOME/.pi/workspaces/pi-workflows" --apply 2>&1)"; RC=$?
[ "$RC" -eq 3 ]; check "③--apply 同样被拒（实际 $RC）" $?

# 符号链接绕过：ln -s ~/.pi 后传链接路径，realpath 归一后必须识破（先决条件：本机存在 ~/.pi；不读其内容）
if [ -d "$HOME/.pi" ]; then
  ln -sfn "$HOME/.pi" "$TMP/pi-link"
  OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$TMP/pi-link/workspaces/pi-workflows" --apply 2>&1)"; RC=$?
  [ "$RC" -eq 3 ]; check "③符号链接绕过被识破（ln -s ~/.pi 后传链接内路径，实际 $RC）" $?
  echo "$OUT" | grep -q "真实路径"; check "③拒入提示含解析后的真实路径" $?
  ln -sfn "$HOME/.pi/workspaces/pi-workflows" "$TMP/pi-link-direct"
  OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$TMP/pi-link-direct" 2>&1)"; RC=$?
  [ "$RC" -eq 3 ]; check "③直达链接（指向 ~/.pi/…/pi-workflows）同样被拒（实际 $RC）" $?
else
  echo "SKIP: 本机无 ~/.pi，符号链接用例跳过"
fi

echo "== 场景④ 坏输入拒绝 =="
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$TMP/no-such-dir" 2>&1)"; RC=$?
[ "$RC" -eq 2 ]; check "④目录不存在退出码 2（实际 $RC）" $?
bun "$SCRIPT_DIR/backfill-related.ts" >/dev/null 2>&1; RC=$?
[ "$RC" -eq 2 ]; check "④缺参数退出码 2（实际 $RC）" $?
fresh s4; rm "$CUR/state.json"
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$CUR" 2>&1)"; RC=$?
[ "$RC" -eq 1 ]; check "④缺 state.json 退出码 1（实际 $RC）" $?
fresh s5; echo "{broken" > "$CUR/state.json"
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$CUR" --apply 2>&1)"; RC=$?
[ "$RC" -eq 1 ]; check "④损坏 JSON 退出码 1 且 --apply 也不写（实际 $RC）" $?

echo "== 场景⑤ 无可补项：全部已带 related → 提示 + 退出 0 =="
fresh s5b
UP="2026-06-01T00:00:00.000Z"
cat > "$CUR/state.json" <<EOF
{"tickets":{
  "P1":{"id":"P1","stage":"picked","related":["C1"],"updatedAt":"$UP"},
  "C1":{"id":"C1","stage":"picked","fanParent":"P1","related":["P1"],"updatedAt":"$UP"}
}}
EOF
OUT="$(bun "$SCRIPT_DIR/backfill-related.ts" "$CUR" 2>&1)"; RC=$?
[ "$RC" -eq 0 ]; check "⑤退出码 0（实际 $RC）" $?
echo "$OUT" | grep -q "没有可补的组"; check "⑤提示无可补项" $?

echo
echo "通过 $pass / 失败 $fail"
[ "$fail" -eq 0 ] || exit 1

#!/usr/bin/env bash
# sync-personal-skills.sh — 个人技能仓库备份的镜像/对账工具。
#
# 背景：~/.pi/agent/skills/ 下的自建技能沉淀了大量踩坑经验，但该目录不在版本控制内。
# personal-skills/ 是仓库内的备份镜像（git 管理）。本脚本单向同步：用户技能目录 = 真源，仓库 = 副本。
#
# 用法：
#   scripts/sync-personal-skills.sh           镜像：用户目录 → personal-skills/（覆盖仓库副本）
#   scripts/sync-personal-skills.sh --check   只对账不写：有差异退出 1（供 verify.sh 当闸门）
#
# 细节：
#   * 技能源若是软链（如 log-routing 实际指向 ops-agent 运行时目录），先解析到真实路径再操作，
#     避免把软链结构拷进仓库或产生循环——这是 2026-12-17 实际踩过的坑。
#   * 源目录不存在则跳过（CI 环境没有 ~/.pi/agent，不因此失败）。
#   * .DS_Store 一律排除。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$HOME/.pi/agent/skills"
DST="$ROOT/personal-skills"
# 全量清单：新技能加入备份时在此登记
SKILLS=(lixb-perspective hlk-service-run jenkins-publish log-routing yunxiao-defect-pull)

CHECK=0
[ "${1:-}" = "--check" ] || [ "${1:-}" = "-c" ] && CHECK=1

resolve_src() {
  # resolve_src <name> — 输出解析后的真实源路径；源不存在输出空串
  local p="$SRC/$1"
  [ -e "$p" ] || return 0
  if [ -L "$p" ]; then
    local t
    t="$(readlink "$p")"
    case "$t" in
      /*) echo "$t" ;;
      *) echo "$(dirname "$p")/$t" ;;
    esac
  else
    echo "$p"
  fi
}

DRIFT=0
for s in "${SKILLS[@]}"; do
  real="$(resolve_src "$s")"
  if [ -z "$real" ]; then
    [ "$CHECK" -eq 1 ] || echo "⚠ 跳过 $s：源目录不存在（$SRC/$s）"
    continue
  fi
  if [ "$CHECK" -eq 1 ]; then
    if ! diff -r --exclude .DS_Store "$real" "$DST/$s" >/dev/null 2>&1; then
      echo "✘ $s 与仓库副本有差异（真源: $real）"
      DRIFT=1
    fi
  else
    mkdir -p "$DST"
    rm -rf "$DST/$s"
    cp -R "$real" "$DST/$s"
    find "$DST/$s" -name .DS_Store -delete
    echo "✔ $s 已镜像（真源: $real）"
  fi
done

if [ "$CHECK" -eq 1 ]; then
  if [ "$DRIFT" -eq 0 ]; then
    echo "✔ 全部个人技能与仓库副本一致"
  else
    echo "存在漂移：运行 scripts/sync-personal-skills.sh 重新镜像，或 git diff personal-skills/ 查看改动。" >&2
    exit 1
  fi
fi

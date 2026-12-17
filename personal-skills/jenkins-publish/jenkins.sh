#!/usr/bin/env bash
# jenkins.sh - Jenkins 发布工具(jenkins-dev.meiguanjia.net)
# 凭据: $HOME/.config/jenkins-dev.conf (JENKINS_URL/JENKINS_USER/JENKINS_TOKEN,勿入 git)
#
# 用法:
#   jenkins.sh params <job>                        查看参数定义
#   jenkins.sh build <job> [k=v ...] [--wait[=秒]]  触发构建(参数化;--wait 等到出结果)
#   jenkins.sh status <job> [build#]                状态(缺省最近一次)
#   jenkins.sh wait <job> <build#> [timeout_s]      等待构建结束(默认 1800s)
#   jenkins.sh console <job> [build#] [tail_lines]  控制台日志(缺省最近一次,尾部 50 行)
set -euo pipefail

CONF="$HOME/.config/jenkins-dev.conf"
[ -f "$CONF" ] || { echo "缺少配置文件: $CONF"; exit 1; }
# shellcheck disable=SC1090
. "$CONF"
AUTH="$JENKINS_USER:$JENKINS_TOKEN"
BASE="${JENKINS_URL%/}"

crumb_header() {
  curl -s --max-time 10 -u "$AUTH" "$BASE/crumbIssuer/api/json" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);c=d.get('data') or d;print(c.get('crumbFieldName','Jenkins-Crumb')+':'+c.get('crumb',''))" 2>/dev/null || true
}

get_build_field() { # $1=job $2=build# $3=python表达式(变量 d)
  curl -s --max-time 10 -u "$AUTH" "$BASE/job/$1/${2:-lastBuild}/api/json" \
    | python3 -c "import sys,json;d=json.load(sys.stdin);$3" 2>/dev/null || true
}

cmd="${1:-help}"; [ $# -gt 0 ] && shift

case "$cmd" in
  params)
    job="$1"
    curl -s --max-time 15 -u "$AUTH" "$BASE/job/$job/api/json" \
      | python3 -c 'import sys,json
d=json.load(sys.stdin)
for a in d.get("actions",[]):
    for p in (a.get("parameterDefinitions") or []):
        if not p: continue
        dv=(p.get("defaultParameterValue") or {}).get("value")
        print(" -",p.get("name"),"default=",repr(dv))'
    ;;

  build)
    job="$1"; shift
    do_wait=0; timeout=1800
    pargs=()
    while [ $# -gt 0 ]; do
      case "$1" in
        --wait) do_wait=1 ;;
        --wait=*) do_wait=1; timeout="${1#--wait=}" ;;
        *) pargs+=("$1") ;;
      esac
      shift
    done
    data_args=()
    for kv in "${pargs[@]+${pargs[@]}}"; do data_args+=(--data-urlencode "$kv"); done
    url="$BASE/job/$job/buildWithParameters"
    [ ${#data_args[@]} -eq 0 ] && url="$BASE/job/$job/build"
    cb=$(crumb_header)
    cb_args=()
    [ -n "$cb" ] && cb_args+=(-H "$cb")
    loc=$(curl -s -D - -o /dev/null --max-time 20 -u "$AUTH" "${cb_args[@]+${cb_args[@]}}" -X POST "$url" \
            "${data_args[@]+${data_args[@]}}" | grep -i '^location:' | tr -d '\r' | awk '{print $2}')
    [ -n "$loc" ] || { echo "触发失败(检查权限/参数)"; exit 1; }
    echo "已入队: $loc"
    num=""; i=0
    while [ $i -lt 90 ]; do
      num=$(curl -s --max-time 10 -u "$AUTH" "${loc}api/json" \
              | python3 -c "import sys,json;d=json.load(sys.stdin);e=d.get('executable') or {};print(e.get('number') or '')" 2>/dev/null || true)
      [ -n "$num" ] && break
      i=$((i+1)); sleep 2
    done
    if [ -n "$num" ]; then
      echo "构建号: #$num  $BASE/job/$job/$num/"
      if [ "$do_wait" = "1" ]; then "$0" wait "$job" "$num" "$timeout"; exit $?; fi
    else
      echo "排队中,尚未分配构建号: $BASE/job/$job/ (稍后用 status 命令查询)"
    fi
    ;;

  status)
    job="$1"; num="${2:-lastBuild}"
    get_build_field "$job" "$num" "print('building=',d.get('building'),' result=',d.get('result'),' url=',d.get('url'))"
    ;;

  wait)
    job="$1"; num="$2"; timeout="${3:-1800}"
    end=$(( $(date +%s) + timeout ))
    while [ "$(date +%s)" -lt "$end" ]; do
      r=$(get_build_field "$job" "$num" "print('BUILDING' if d.get('building') else (d.get('result') or 'PENDING'))")
      case "$r" in
        BUILDING|PENDING) sleep 10 ;;
        *) echo "结果: $r"; echo "日志: $BASE/job/$job/$num/console"; if [ "$r" = "SUCCESS" ]; then exit 0; else exit 1; fi ;;
      esac
    done
    echo "等待超时(${timeout}s),构建可能仍在进行: $BASE/job/$job/$num/"
    exit 2
    ;;

  console)
    job="$1"; num="${2:-lastBuild}"; lines="${3:-50}"
    curl -s --max-time 15 -u "$AUTH" "$BASE/job/$job/$num/logText/progressiveText" | tail -n "$lines"
    ;;

  *)
    grep '^#' "$0" | head -12
    ;;
esac

---
name: jenkins-publish
description: 通过 Jenkins REST API 触发/跟踪构建发布(jenkins-dev.meiguanjia.net)。Use when 用户要求"发布/部署/发一下"某个 Jenkins job,或查构建状态、拉控制台日志。凭据已在本地配置好,无需再向用户索要。
---

# jenkins-publish

工具脚本:本目录 `jenkins.sh`,凭据读 `~/.config/jenkins-dev.conf`(git 外,chmod 600)。

## 命令

```bash
S=~/.pi/agent/skills/jenkins-publish/jenkins.sh
$S params <job>                          # 查看参数定义
$S build <job> branch=main env=prestg-hlk --wait   # 触发并等到出结果
$S status <job> [build#]                 # 查状态
$S wait <job> <build#> [timeout_s]       # 等构建结束(默认1800s)
$S console <job> [build#] [tail行数]      # 控制台日志尾部
```

## 已知 job(hlk-monitor 相关)

| job | 用途 | 参数 |
|---|---|---|
| hlk-prestg_hlk-monitor-frontend | monitor 前端 → prestg | branch(main)/env |
| hlk-prestg_hlk-service-monitor | monitor 后端 jar → prestg | branch(main)/env |

env 取值:`prestg-hlk`=测试环境,**`prestg2-hlk`=测试环境2**(用户说"测试环境2"时用这个,别用默认值)。

## 踩坑记录

1. **branch 参数值必须带 `origin/` 前缀**(git-parameter 插件校验,直接传 `main` 会 HTTP 400)。合法值查法:
   ```bash
   CRUMB=$(curl -su "USER:TOKEN" "$J/crumbIssuer/api/json" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('crumbRequestField','Jenkins-Crumb')+':'+d['crumb'])")
   curl -su "USER:TOKEN" -H "$CRUMB" -X POST \
     "$J/job/<job>/descriptorByName/net.uaznia.lukanus.hudson.plugins.gitparameter.GitParameterDefinition/fillValueItems?param=branch&filter="
   ```
2. crumb 字段名在该实例是 `crumbRequestField`(非 `crumbFieldName`),crumb 是顶层字段(非嵌套 data)。

## 纪律

1. 触发**生产** job 前必须先向用户二次确认;prestg/测试类可直接执行。
2. 构建的是**远端分支代码**——本地未提交改动不在发布内容里,发布含本地改动需求时先提交推送。
3. `--wait` 内部每 10s 轮询,外层命令注意给足超时;排队久时用 `status` 查。
4. 触发后若 403/触发失败,先 `params` 确认参数名,再查凭据是否过期。

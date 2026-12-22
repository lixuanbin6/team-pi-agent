---
name: hlk-service-run
description: 启动/重启/停止 HLK 后端微服务（本机开发）。Use when 用户要求"启动 service-customer"、"重启服务"、"起服务"。
---

# HLK 服务启动

本机起服务 = 编译 + `mvn spring-boot:run`（连测试环境 nacos/Oracle）。host 是 macOS，**默认 JDK 不是 8**——必须先 export JAVA_HOME，否则编译直接挂。

## worktree 红线（先读这节）

- **worktree 里必须显式传 worktree 路径**：`hlk-restart <worktree绝对路径> <模块名>`。
  原因：worktree 的 `.git` 是文件不是目录，脚本 `[ -d .git ]` 判假，无参调用会**静默回落主仓库** `/Users/lixb/workspace/hlk-be-parent` 起旧代码（主仓库 checkout 常年版本错位，起服务大概率炸 ClassNotFoundException）。
  直接在 worktree cwd 跑 `hlk-restart <模块名>` 同样中招。
- 起不来且报 `ClassNotFoundException: xxx`（实体/XML 错位）：是 ~/.m2 里上游模块 jar 过旧（`package` 不 install），先 `mvn -q clean install -DskipTests -pl <模块> -am` 再起。
- **启动不要拉配置**：不传任何 `-Dspring.cloud.nacos.config.server-addr` 覆盖，默认去 bootstrap.yml 里的 nacos（develop.meiguanjia.net:80）拉配置。两个参数足矣：
  `mvn -pl <模块> spring-boot:run "-Dspring-boot.run.jvmArguments=-Dspring.cloud.nacos.username=$HLK_NACOS_USER -Dspring.cloud.nacos.password=$HLK_NACOS_PASSWORD"`
  注意：hlk-restart 脚本内置了 `-Dspring.cloud.nacos.config.server-addr=10.9.105.20:8848`（dev 库）——从 worktree 手动起服务时别抄这叐。
- 本地服务**不需要鉴权**：直接 `curl http://127.0.0.1:<port>/<merchantId>/<接口路径>` 即可，无需登录 token。

## 固定命令

```bash
export JAVA_HOME=/Library/Java/JavaVirtualMachines/jdk-1.8.jdk/Contents/Home

# 编译（改了代码先编译；-q 静默，-o 有本地仓库时加速）
mvn -q clean package -DskipTests -pl <模块名> -am

# 启动（前台阻塞，用 run_in_background；日志同屏看）
mvn -pl <模块名> spring-boot:run -Dspring-boot.run.jvmArguments="-Dspring.cloud.nacos.username=$HLK_NACOS_USER -Dspring.cloud.nacos.password=$HLK_NACOS_PASSWORD"

# 跑测试（需连测试库/真实 Nacos 的用例必须带这两个 -D，如 SqlRender/JobHandler 类）
mvn test -pl <模块名> -am "-Dspring.cloud.nacos.username=$HLK_NACOS_USER" "-Dspring.cloud.nacos.password=$HLK_NACOS_PASSWORD"
```

- `-pl` 模块名 = 仓库目录名（service-customer、service-mall…）；跨模块改动加 `-am` 带依赖。
- nacos 账号密码是启动参数（测试环境配置中心鉴权），不要省略。
- 端口在各模块 `src/main/resources/bootstrap.yml`（service-customer=9300）。

## 流程

0. **一条命令**（推荐）：`hlk-restart <模块名> [端口]` = 编译+停旧+启动+等就绪全包。agent 改码后跑这一个即可，不存在"忘了重启"。
1. **改代码后**：`mvn -q clean package -DskipTests -pl <模块> -am` —— BUILD SUCCESS 才继续。
2. **启动**：`mvn -pl <模块> spring-boot:run ...` 后台跑，等日志出现 `Tomcat started on port` / `Started *Application`。
3. **验证**：`curl -s -m 5 http://127.0.0.1:<port>/actuator/health` 或按接口路径探测。
4. **重启** = 停旧进程（`lsof -tiTCP:<port> -sTCP:LISTEN | xargs kill`）再走 2。
5. **停止**：同 4 的 kill，不要 kill -9 除非卡死。

## 三条铁律（密码轮换后以此为准，mem0 旧条目 123456 已失效）

1. 服务启动必须加 `-Dspring.cloud.nacos.username=$HLK_NACOS_USER -Dspring.cloud.nacos.password=$HLK_NACOS_PASSWORD`。
2. 跑测试（mvn test 连测试库的用例）必须加同上两个 -D 参数。
3. `hlk-restart` 内置 `-Dspring.cloud.nacos.config.server-addr=10.9.105.20:8848` 指向 **dev 库**；要连测试库用 bootstrap 默认 develop.meiguanjia.net:80 + 账号见环境变量 $HLK_NACOS_USER/$HLK_NACOS_PASSWORD（D-2 安全清理，原明文已移除）。

## 注意

- nacos 密码含 `!`，放双引号内即可，勿用单引号外壳拼接。
- 同端口已有进程 = 启动失败报 port in use，先走 4 停旧。
- 测试环境数据库/中间件勿动；本服务只读本机代码。

## 已知坑（会话实录）

| 坑 | 处理 |
|---|---|
| worktree 里 `hlk-restart <模块名>` 静默回落主仓库旧代码（`.git` 是文件，`[ -d .git ]` 判假） | 显式传路径：`hlk-restart <worktree绝对路径> <模块名>` |
| 启动报 `ClassNotFoundException`（如 InitImportTask）：~/.m2 上游 jar 过旧 | 先 `mvn -q clean install -DskipTests -pl <模块> -am` 再起 |
| 连错库（dev vs 测试）：数据对不上、复现单查不到 | 见上「worktree 红线」第 3 条，选对 nacos 地址与账号 |
| `mvn -pl X -am spring-boot:run` 对非 Boot 模块失败 | 本脚本已拆两步（package 后 spring-boot:run） |
| 改 Mapper XML/SQL 后服务需重启才生效 | 同本脚本，改完即 hlk-restart |
| Jenkins 测试环境同款：`mvn -B -f <jenkins路径>/pom.xml clean package -DskipTests -pl <模块> -am` | 本地用 hlk-restart 即可，Jenkins 只在 CI |



> ⚠️ 安全（2026-12-22）：nacos 账号/密码已从本文档移除（D-2 安全清理）——从本机 shell 环境变量 `HLK_NACOS_USER` / `HLK_NACOS_PASSWORD` 读取（配置在 ~/.zshrc 或启动前 export）。
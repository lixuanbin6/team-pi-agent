# team-pi-runner-client — team-pi-agent 本机工具代理

> 云端 kernel（team-pi-agent 服务端）的**本机工具代理**：注册到中心 → 轮询领任务 → 在你本机执行工具调用（读文件/跑命令/起服务/访问内网）→ 结果回传。
> 瘦客户端、零依赖、无状态——kernel 升级只升云端，代理不用动。

## 启动（两条 env + 一条命令）

```bash
TEAM_PI_CENTER_URL=http://<中心地址>:9800 \
AGENT_RUNNER_NAME=<本机名> \
AGENT_RUNNER_OPERATOR_TOKEN=<管理员发的 operator token（首次注册用）> \
bun run agent.ts
```

| env | 必填 | 说明 |
|---|---|---|
| `TEAM_PI_CENTER_URL` | ✅ | 中心 kernel 地址 |
| `AGENT_RUNNER_NAME` | 缺省 hostname | runner 名（重复注册自动复用身份） |
| `AGENT_RUNNER_OPERATOR_TOKEN` | 首次注册需要 | operator token（注册端点在鉴权闸后；复注册允许 runner token 自证） |
| `AGENT_RUNNER_AUTO_APPROVE` | 可选 | =1 信任模式跳过写操作确认卡（CI/e2e 用） |
| `AGENT_RUNNER_NETS` | 可选 | 可达内网网段声明（如 `10.9.0.0/16,10.19.0.0/16`） |

## 安全模型

- **写操作确认卡**：`edit`/`write`/`bash` 执行前终端 y/N 确认（非交互环境默认拒绝——安全兜底）；`AGENT_RUNNER_AUTO_APPROVE=1` 跳过
- **能力声明路由**：代理只声明真有的能力，中心按声明派发——没声明的不下发
- **公网凭据零落地**：模型 key 等团队/个人凭据不经过代理（代理只执行工具调用）

## 协议（runner-protocol v1，与中心 runner-hub 配对）

| 端点 | 方法 | 说明 |
|---|---|---|
| `/runner/register` | POST | 注册：`{name, capabilities, nets?}` → `{runnerId, token}`（同名复注册 = 保 id 换 token） |
| `/runner/poll` | POST | 领任务+心跳：`{runnerId}` → `{ok, intervalMs, calls:[{callId,tool,args}]}`（单批≤4） |
| `/runner/result` | POST | 回传结果：`{runnerId, callId, ok, result?, error?, truncated?}` |
| `GET /runners` | GET | 看板：在线 runner 清单（脱敏） |

错误码：401（token 失效→自动重注册）/ 403（租约归属不符）/ 404（callId 已超时或已回传）。
队列瞬态：中心重启丢队列 = 调用方拿超时错误可重试；代理断连指数退避（2s→5min）+ 401 自动重注册。

## 本仓库与主仓库的关系

- 主仓库（team-pi-agent）：中心 kernel + 看板 + 配置体系（服务端）
- 本仓库：客户端代理（协议消费端）——**独立发版**，协议兼容 v1 即可
- e2e 联合测试在主仓库 `src/runner-agent.e2e.test.ts`（真实双进程 HTTP 全链路）

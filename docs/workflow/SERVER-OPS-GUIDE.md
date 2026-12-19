# 服务器操作手册 — 阿里云轻量应用服务器（team-pi-agent 云端部署）

> 交付日期：2026-12-19 ｜ 服务器：Ubuntu-zrpy（华南1 深圳）
> 用途：team-pi-agent kernel 云端部署的连接与运维操作手册
> ⚠️ 安全：SSH 密码已在沟通中暴露，**请尽早修改**（见 §6）

---

## 1. 服务器信息

| 项 | 值 |
|---|---|
| 公网 IP | `8.135.68.145` |
| 实例 ID | `7575af3dbbe04bb88b7b9abc76b7ca2a` |
| 规格 | 通用型 2 vCPU / 4 GiB / 50 GiB ESSD |
| 系统 | Ubuntu 24.04.2 LTS |
| 地域 | 华南1（深圳） |
| 登录用户 | `root`（密码 `Lxb900601`，**已暴露，见 §6）** |
| 有效期 | 2027-12-19 |

**入口**：阿里云控制台 → 轻量应用服务器 → Ubuntu-zrpy → 「远程连接」（Workbench 网页终端，免登录直进 admin/root shell）；或本机 `ssh root@8.135.68.145`。

---

## 2. 部署形态与服务速查

| 项 | 路径/值 |
|---|---|
| kernel 代码 | `/opt/team-pi-agent`（main 分支，git bundle 方式同步） |
| kernel 运行时 | systemd 服务 `team-pi-kernel`，监听 `0.0.0.0:9800`（公网可访问，token 鉴权） |
| systemd 单元 | `/etc/systemd/system/team-pi-kernel.service` |
| 运行时数据 | `/root/.pi/workspaces/pi-workflows/`（382 条记忆 + 工单状态 + 角色卡 + capabilities/deploy 配置 + skills/prompts） |
| kernel 密钥 | `/root/.pi/agent/auth.json`（GLM 等） |
| Jenkins 凭据 | `/root/.config/jenkins-dev.conf` |
| 记忆 GC 报告 | `/root/.pi/workspaces/pi-workflows/artifacts/memory-cleanup/` |
| 记忆合并备份 | 同目录 `*-merge-*.jsonl` |
| 服务器密钥对（WireGuard） | `/etc/wireguard/cloude_private.key` / `cloude_public.key`（**公钥**：`8Ij3N/QkomVQACPJ7+8wF57VKeqZRN0US/qr1QNA8ys=`，待 Server 端加 peer 后启用） |

**访问**：浏览器 `http://8.135.68.145:9800/ui/` + Bearer Token `3101e2056a141b1492a83d3e15c87a558272723b5c7767ef`（用户名 lixb）。

---

## 3. 常用操作命令（SSH 登录后执行）

### kernel 状态 / 日志 / 重启

```bash
systemctl status team-pi-kernel          # 运行状态
journalctl -u team-pi-kernel -f          # 实时日志（Ctrl+C 退出）
journalctl -u team-pi-kernel --since "1 hour ago" -p err --no-pager   # 近 1 小时错误
systemctl restart team-pi-kernel         # 重启（改代码/配置后执行）
```

### 更新代码（本机打好 git bundle 传上来后）

```bash
cd /opt/team-pi-agent
git fetch /tmp/team-pi-new.bundle main && git reset --hard FETCH_HEAD
systemctl restart team-pi-kernel
```

### 记忆健康 / GC

```bash
bun scripts/north-star.ts                # 记忆健康指标（总量/重复组/零召回占比）
bun scripts/memory-merge.ts              # 存量合并 dry-run（加 --apply 执行，备份先行）
cat /root/.pi/workspaces/pi-workflows/artifacts/memory-cleanup/*gc-report*.json | tail -20   # GC 报告
```

### WireGuard（待 Server 端加 peer 后启用）

```bash
wg show                                  # 隧道状态（handshake/流量）
wg-quick up wg0                          # 拉起隧道
ping -c 2 10.99.0.1                      # 验证 VPN 网关连通
```

---

## 4. 团队成员接入（每人一条）

在 `/root/.pi/workspaces/pi-workflows/operators.json` 追加（文件 600 权限）：

```json
{"name":"成员名","token":"openssl rand -hex 24 生成的随机值"}
```

追加后 `systemctl restart team-pi-kernel` 生效。成员浏览器打开 `http://8.135.68.145:9800/ui/` 登录页贴 token 即可。

---

## 5. 当前部署状态（2026-12-19）

| 能力 | 状态 |
|---|---|
| 工单流水线全功能（7 阶段+机器闸） | ✅ |
| 发布编排（deployed 弹窗选环境） | ✅ 配置已就绪（environments：开发/测试/预生产） |
| 能力矩阵（42 能力） | ✅ |
| bug 档 / 契约闸 | ✅ |
| 智能体工作区管理面 | ✅ |
| **记忆（mem0）** | ⚠️ **降级**：mem0 server 未在云上部署（127.0.0.1:8050 不可达），记忆查询自动跳过不炸——需部署 mem0 基础设施后恢复 |
| **对话智能路由** | ⏸ 灰度默认关（`DISPATCH_ENABLED=1` 开启） |
| WireGuard 隧道 | ⏸ 云侧密钥已生成，**待 Server 端加 peer** |

---

## 6. 安全收尾清单（建议尽快）

- [ ] **修改 root 密码**：`passwd root`（当前密码已在沟通中暴露）
- [ ] （可选）改用 SSH 密钥登录并禁用密码：控制台「密钥对」创建绑定 → `/etc/ssh/sshd_config` 设 `PasswordAuthentication no` → `systemctl restart ssh`
- [ ] 22 端口源限制：防火墙规则的源从 `0.0.0.0/0` 改为常用出口 IP（或部署完成后直接删除 22 规则，运维走 Workbench）
- [ ] token 轮换：确认泄漏时改 operators.json 的 token 并重启 kernel

---

## 7. 已知限制（云上 vs 本机）

| 项 | 说明 |
|---|---|
| mem0 记忆 | 云上未部署 mem0 server（qdrant + mem0_server.py），记忆注入自动跳过——恢复需部署该基础设施 |
| WireGuard 内网能力 | 待 Server 端加 peer（见 §2 密钥对行）——加完 risk 排查/ES/nacos/dbx 能力恢复 |
| HTTPS | 当前 HTTP 明文（token 过公网可见），加域名 + Caddy 反代可升级 |
| 自动安全更新 | 首次启动的 unattended-upgrade 会占 apt 锁十几分钟，期间 apt 安装需等待 |

#!/usr/bin/env bash
# team-pi runner 一键安装+常驻（macOS / Linux）
# 用法：curl -fsSL __CENTER__/runner/setup.sh | bash -s -- <你的token>
# 效果：装 bun（如缺）→ 下载代理 → 写配置 → 常驻后台（开机自启+崩溃自动重启）→ 上线即用
set -e
CENTER="__CENTER__"
TOKEN="${1:-}"
if [ -z "$TOKEN" ]; then
  echo "用法：curl -fsSL $CENTER/runner/setup.sh | bash -s -- <你的token>"
  echo "（token 向管理员索取）"
  exit 1
fi
export PATH="$HOME/.bun/bin:$PATH"
if ! command -v bun >/dev/null 2>&1; then
  echo "① 安装 bun 运行时..."
  curl -fsSL https://bun.sh/install | bash
fi
if ! command -v bun >/dev/null 2>&1; then
  echo "❌ bun 安装后仍不可用（PATH 未生效？重开终端再试）" >&2
  exit 1
fi
echo "② 下载 runner-agent（零依赖单文件）..."
mkdir -p "$HOME/.pi-runner"
chmod 700 "$HOME/.pi-runner"
curl -fsSL "$CENTER/runner/download/agent.ts" -o "$HOME/.pi-runner/agent.ts"
NAME=$(hostname -s 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9_-' '-' | sed 's/^-*//' | cut -c1-32)
[ -n "$NAME" ] || NAME="my-runner"
echo "③ 写配置（center + name=$NAME + token，600 权限）..."
printf '{"TEAM_PI_CENTER_URL":"%s","AGENT_RUNNER_NAME":"%s","AGENT_RUNNER_OPERATOR_TOKEN":"%s"}\n' "$CENTER" "$NAME" "$TOKEN" > "$HOME/.pi-runner/config.json"
chmod 600 "$HOME/.pi-runner/config.json"
echo "④ 配置常驻服务（开机自启+崩溃自动重启）..."
BUN_BIN=$(command -v bun)
if [ "$(uname -s)" = "Darwin" ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  PLIST="$HOME/Library/LaunchAgents/net.meiguanjia.pi-runner.plist"
  cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>net.meiguanjia.pi-runner</string>
  <key>ProgramArguments</key><array><string>$BUN_BIN</string><string>$HOME/.pi-runner/agent.ts</string></array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/local/sbin:$HOME/.bun/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
    <key>AGENT_RUNNER_POLL_MS</key><string>5000</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$HOME/.pi-runner/agent.log</string>
  <key>StandardErrorPath</key><string>$HOME/.pi-runner/agent.log</string>
</dict></plist>
PLIST_EOF
  launchctl unload "$PLIST" 2>/dev/null || true
  launchctl load "$PLIST"
  echo "✅ macOS LaunchAgent 已加载（开机自启+KeepAlive）"
elif command -v systemctl >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/pi-runner.service" <<UNIT_EOF
[Unit]
Description=team-pi runner agent
After=network-online.target
[Service]
ExecStart=$BUN_BIN $HOME/.pi-runner/agent.ts
Restart=always
RestartSec=3
[Install]
WantedBy=default.target
UNIT_EOF
  systemctl --user daemon-reload
  systemctl --user enable --now pi-runner.service
  echo "✅ systemd user service 已启用（开机自启+Restart=always）"
else
  nohup "$BUN_BIN" "$HOME/.pi-runner/agent.ts" > "$HOME/.pi-runner/agent.log" 2>&1 &
  echo "✅ 已后台启动（nohup；无 launchd/systemd 可用）"
fi
echo ""
echo "━━━ 安装完成 ━━━"
echo "执行器名：$NAME"
echo "看板：$CENTER/ui/ （登录后 /runners 应显示 $NAME 在线）"
echo "日志：tail -f ~/.pi-runner/agent.log"
echo "卸载：rm -rf ~/.pi-runner ~/Library/LaunchAgents/net.meiguanjia.pi-runner.plist（或 systemd --user disable pi-runner）"

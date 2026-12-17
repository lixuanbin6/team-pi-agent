#!/bin/bash
# app:build:win —— 打 Windows 包 + 修 PE CheckSum + 出 zip。bun compile 的 PE 校验和字段是垃圾值，Windows 上会触发 NSIS integrity 假报
set -e
# 固定以仓库根为工作目录：electron-builder 的 output(dist/app) 与后续 ditto/shasum 相对路径都以根解析，
# 原先 cd 进 scripts/ 时产物路径靠侥幸对上，现显式归位（版本号读取也依赖根下的 package.json）
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="$HOME/.bun/bin:$PATH"
# 版本号单一来源：package.json（electron-builder 按 ${productName}-Setup-${version} 命名产物，同一来源）
APP_VERSION="$(bun -e "console.log(require('./package.json').version)")"
EXE="dist/app/Team Pi-Setup-$APP_VERSION.exe"
echo "打包版本: $APP_VERSION → $EXE"
export ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
export ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
bun run build:web
bun run build:kernel:win
# 显式用本地二进制：裸调 electron-builder 只在经 bun run（自动注入 node_modules/.bin 到 PATH）时才能找到
"$ROOT/node_modules/.bin/electron-builder" --win --x64
export EXE_PATH="$EXE"
python3 - <<'EOF'
import os, struct
p = os.environ['EXE_PATH']
data = bytearray(open(p, 'rb').read())
pe = struct.unpack('<I', data[0x3c:0x40])[0]
off = pe + 24 + 64
s = 0
n = len(data)
for i in range(0, n - 1, 2):
    if off <= i < off + 4:
        continue
    w = data[i] | (data[i + 1] << 8)
    s += w
    s = (s & 0xFFFF) + (s >> 16)
s = (s & 0xFFFF) + (s >> 16)
struct.pack_into('<I', data, off, (s + n) & 0xFFFFFFFF)
open(p, 'wb').write(data)
print('PE CheckSum fixed')
EOF
rm -f dist/app/Team-Pi-Setup-win64.zip
ditto -c -k --keepParent "$EXE" "dist/app/Team-Pi-Setup-win64.zip"
echo "=== 校验和（发给用户对照）==="
shasum -a 256 "$EXE" dist/app/Team-Pi-Setup-win64.zip

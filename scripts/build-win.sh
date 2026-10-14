#!/bin/bash
# app:build:win —— 打 Windows 包 + 修 PE CheckSum + 出 zip。bun compile 的 PE 校验和字段是垃圾值，Windows 上会触发 NSIS integrity 假报
set -e
cd "$(dirname "$0")"
export PATH="$HOME/.bun/bin:$PATH"
export ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
export ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
bun run build:web
bun run build:kernel:win
electron-builder --win --x64
python3 - <<'EOF'
import struct
p = 'dist/app/Team Pi-Setup-1.0.0.exe'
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
ditto -c -k --keepParent "dist/app/Team Pi-Setup-1.0.0.exe" "dist/app/Team-Pi-Setup-win64.zip"
echo "=== 校验和（发给用户对照）==="
shasum -a 256 "dist/app/Team Pi-Setup-1.0.0.exe" dist/app/Team-Pi-Setup-win64.zip

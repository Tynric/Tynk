#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_NAME="Tynk"
APP_VERSION="${TYNK_VERSION:-2.6.0}"
if ! [[ "${TYNK_BUILD:-26000}" =~ ^[1-9][0-9]*$ ]]; then
  echo 'Invalid TYNK_BUILD / 构建号无效' >&2
  exit 1
fi
APP_BUNDLE="${1:-/Applications/${APP_NAME}.app}"
CONTENTS_DIR="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
HELPERS_DIR="$CONTENTS_DIR/Helpers"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

echo "🎨 正在生成 macOS 客户端图标..."
TMP_ICON_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_ICON_DIR"' EXIT
ICONSET_DIR="$TMP_ICON_DIR/AppIcon.iconset"
mkdir -p "$ICONSET_DIR"

ICON_SRC="$SCRIPT_DIR/icon.png"
if [ ! -f "$ICON_SRC" ]; then
  echo "❌ 找不到图标源文件: $ICON_SRC"
  exit 1
fi

sips -z 16 16     "$ICON_SRC" --out "$ICONSET_DIR/icon_16x16.png" >/dev/null
sips -z 32 32     "$ICON_SRC" --out "$ICONSET_DIR/icon_16x16@2x.png" >/dev/null
sips -z 32 32     "$ICON_SRC" --out "$ICONSET_DIR/icon_32x32.png" >/dev/null
sips -z 64 64     "$ICON_SRC" --out "$ICONSET_DIR/icon_32x32@2x.png" >/dev/null
sips -z 128 128   "$ICON_SRC" --out "$ICONSET_DIR/icon_128x128.png" >/dev/null
sips -z 256 256   "$ICON_SRC" --out "$ICONSET_DIR/icon_128x128@2x.png" >/dev/null
sips -z 256 256   "$ICON_SRC" --out "$ICONSET_DIR/icon_256x256.png" >/dev/null
sips -z 512 512   "$ICON_SRC" --out "$ICONSET_DIR/icon_256x256@2x.png" >/dev/null
sips -z 512 512   "$ICON_SRC" --out "$ICONSET_DIR/icon_512x512.png" >/dev/null
sips -z 1024 1024 "$ICON_SRC" --out "$ICONSET_DIR/icon_512x512@2x.png" >/dev/null

mkdir -p "$MACOS_DIR" "$HELPERS_DIR" "$RESOURCES_DIR"
node - "$ICONSET_DIR" "$RESOURCES_DIR/AppIcon.icns" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [iconset, output] = process.argv.slice(2);
const formats = {
  icp4: '16x16', icp5: '32x32', icp6: '32x32@2x',
  ic07: '128x128', ic08: '256x256', ic09: '512x512',
  ic11: '16x16@2x', ic12: '32x32@2x', ic13: '128x128@2x',
  ic14: '256x256@2x', ic10: '512x512@2x',
};
const chunks = Object.entries(formats).map(([type, size]) => {
  const png = fs.readFileSync(path.join(iconset, `icon_${size}.png`));
  const header = Buffer.alloc(8);
  header.write(type);
  header.writeUInt32BE(header.length + png.length, 4);
  return Buffer.concat([header, png]);
});
const header = Buffer.alloc(8);
header.write('icns');
header.writeUInt32BE(header.length + chunks.reduce((sum, chunk) => sum + chunk.length, 0), 4);
fs.writeFileSync(output, Buffer.concat([header, ...chunks]));
NODE

echo "🔨 正在编译原生 macOS 客户端..."
clang -O2 -fobjc-arc -framework Cocoa -framework WebKit -framework UserNotifications "$SCRIPT_DIR/main.m" -o "$MACOS_DIR/AIRoundtable"

if [ -f "$SCRIPT_DIR/muse-login.m" ]; then
  echo "🔐 正在编译 Muse 独立无痕登录组件..."
  clang -O2 -fobjc-arc -framework Cocoa -framework WebKit "$SCRIPT_DIR/muse-login.m" -o "$HELPERS_DIR/muse-login"
  chmod 755 "$HELPERS_DIR/muse-login"
fi

cat > "$CONTENTS_DIR/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleExecutable</key>
  <string>AIRoundtable</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.roundtable.desktop</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${TYNK_BUILD:-26000}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

echo "✅ 原生 macOS 客户端已安装到：$APP_BUNDLE"

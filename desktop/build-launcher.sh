#!/bin/bash
set -euo pipefail
target="$1/Contents"
mkdir -p "$target/MacOS" "$target/Resources"
cp "$2/Contents/Resources/AppIcon.icns" "$target/Resources/"
clang -O2 -fobjc-arc -framework Cocoa "$(dirname "$0")/launcher.m" -o "$target/MacOS/StartTynk"
cat > "$target/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>StartTynk</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>com.roundtable.launcher</string>
  <key>CFBundleName</key><string>Tynk</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${TYNK_VERSION:-1.0.0}</string>
  <key>CFBundleVersion</key><string>${TYNK_BUILD:-10000}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
EOF
/usr/bin/codesign --sign - "$1"

#!/bin/bash
set -e

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(which node || echo /usr/local/bin/node)"
PLIST_PATH="$HOME/Library/LaunchAgents/com.roundtable.mcp-hub.plist"
LOG_DIR="$PROJECT_DIR/data/logs"

mkdir -p "$LOG_DIR"
mkdir -p "$HOME/Library/LaunchAgents"

echo "🔨 正在编译生产版本..."
cd "$PROJECT_DIR"
npm run build

cat > "$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.roundtable.mcp-hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$PROJECT_DIR/server/dist/index.js</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$PROJECT_DIR/server</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_DIR/hub.out.log</string>
  <key>StandardErrorPath</key>
  <string>$LOG_DIR/hub.err.log</string>
</dict>
</plist>
EOF

launchctl unload "$PLIST_PATH" 2>/dev/null || true
launchctl load "$PLIST_PATH"

echo ""
echo "✅ AI Roundtable MCP Hub 已安装为 macOS 开机自启后台服务！"
echo "   • 网页工作台：http://127.0.0.1:4321"
echo "   • MCP 本地地址：http://127.0.0.1:4321/mcp"
echo "   • 访问密钥文件：$PROJECT_DIR/data/access-token.txt"
echo "   • 日志目录：$LOG_DIR"
echo ""
echo "如需卸载，请运行：bash \"$PROJECT_DIR/scripts/uninstall-autostart.sh\""

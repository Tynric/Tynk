#!/bin/bash
PLIST_PATH="$HOME/Library/LaunchAgents/com.roundtable.mcp-hub.plist"
launchctl unload "$PLIST_PATH" 2>/dev/null || true
rm -f "$PLIST_PATH"
echo "✅ 已停止并卸载 AI Roundtable MCP Hub 开机自启服务。"

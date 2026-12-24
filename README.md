# Tynk

**Zero-API Multi-Agent Collaboration Workspace for macOS**  
无需配置任何大模型 API Key，把你本机与云端的多个 AI Agent 拉进同一个工作台，分工协作、交叉审查、共享真实项目目录与交付产物。

[Download macOS Installer (Apple Silicon)](https://github.com/Tynric/Tynk/releases/latest) · [Release Notes](https://github.com/Tynric/Tynk/releases)

---

## Highlights

- **Standalone macOS App (`.dmg`)**：内嵌 Node.js 24 运行时与原生 WKWebView 桌面端，拖入 `Applications` 双击即用，无需提前安装 Node.js，数据自动保存在 `~/Library/Application Support/Tynk/data`。
- **One-Click Local CLI Integration**：自动探测本机已安装的 **Codex CLI、Claude Code、Gemini CLI、Qwen Code、Kimi Code、Grok、Antigravity、Cursor**，一键写入 MCP 配置并拉入指定项目。
- **Muse Cloud Direct & Multi-Account Mesh**：内置独立无痕登录窗直连 Meta Muse 云端（Noise_XX 加密通道），支持多账号额度查看、一键 Peer Mesh 互联与安全审批策略管理。
- **Isolated Multi-Account Gemini CLI**：通过 `GEMINI_CLI_HOME` 为多个 Google 账号独立隔离登录态，互不干扰。
- **Guided Collaboration & Swarm**：支持包工头负责制、多模型交叉复核（`/council`）、团队任务预算、Git Worktree 隔离交付与一键回滚。
- **Security Hardened by Default**：默认仅监听 `127.0.0.1`，严格同站 CORS 与回环校验、沙箱化文件预览、符号链接越权拦截、单文件短期签名链接与子进程凭据剥离。

---

## Install on macOS

1. 前往 [Releases](https://github.com/Tynric/Tynk/releases/latest) 下载 `Tynk-2.6.0-mac-arm64.dmg`。
2. 打开 `.dmg`，将 `Tynk.app` 拖入 **Applications（应用程序）**。
3. 首次打开（当前版本为 ad-hoc 签名）：在应用程序中**右键点击 `Tynk.app` → 打开 → 仍要打开**，或在终端执行：
   ```bash
   xattr -dr com.apple.quarantine /Applications/Tynk.app
   ```

> Windows 客户端目前处于内部测试阶段，暂未发布公开安装包。

---

## Local Development

```bash
npm install
npm run dev
```

- **Web UI (dev)**：`http://localhost:5173`
- **Local Hub & MCP**：`http://127.0.0.1:4321/mcp`
- **Build macOS `.dmg`**：`npm run pack:mac`
- **Run tests**：
  ```bash
  npm run test:security
  npm run test:cli-import
  npm run verify:collaboration
  ```

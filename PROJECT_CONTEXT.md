# Tynk · 项目开发上下文

## 核心定位
零 API Key 的多 Agent 协同工作台（本地 Hub + 原生 macOS 桌面端 + MCP / Muse Cloud / Gemini 多账号）：
- **零 API 接入**：支持本机 CLI（Claude Code、Codex CLI、Gemini CLI、Qwen Code、Kimi Code、Grok、Antigravity）、Meta Muse 云端直连（Noise_XX 加密通道 + 多账号一键互联 + 审批守护）、独立隔离 Gemini Google 多账号，以及任意 OpenAI 兼容 API 模型。
- **按项目自由组队**：左侧项目列表支持多成员协同、指定项目负责人（包工头）、团队任务板、项目地图、公用资料夹、工作树交付与独立复核。
- **省 Token 真实目录协作**：项目按需绑定本机文件夹，通过 `list_project_files` / `read_project_file` / `write_project_file` 与文件变更预览高效协作。
- **默认安全隔离**：默认仅绑定 `127.0.0.1:4321`，支持本机免密与受控远端安全访问。

## 构建与打包
- 本地开发：`npm run dev`
- 全量构建：`npm run build`
- macOS 独立安装包（`.dmg`）：`npm run pack:mac`
- 安全回归：`npm run test:security`
- CLI 发现与导入回归：`npm run test:cli-import`
- 全量协作回归：`npm run verify:collaboration`

## UI 与国际化规范
- **双语支持**：所有新增或修改的界面文案统一通过 `web/src/i18n.ts` 的 `useI18n().tr(en, zh)` / `t(en, zh)` 提供英文与简体中文。
- **极简原生风格**：保持界面克制干净，优先使用状态灯、清晰图标和简短操作提示。
- **延迟创建原则**：新建对话、新建项目、新建子任务在草稿画布完成，发送首条消息后再落盘。

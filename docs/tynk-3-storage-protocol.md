# Tynk 3.0 存储、同步与恢复协议（A0）

## 1. 写入口盘点与唯一写入方

所有核心工作区状态统一收敛至 `WorkspaceStore`（底层经 `WorkspaceStorage` 抽象落盘到 `data/tynk.sqlite`），禁止业务模块绕过存储接口直接写状态文件。

| 数据类别 | 写入口（HTTP / MCP / 后台 / CLI 回调） | 唯一写入方 | 落盘载体 | 纳入状态备份 |
| --- | --- | --- | --- | --- |
| 项目与分支（Rooms / Threads / Memory / Compact / Landing） | HTTP `/api/rooms*`, `/api/rooms/:id/threads`, `/api/rooms/:id/command`; MCP `thread_action`; 后台分支解锁 `advanceThread` | `WorkspaceStore` | `data/tynk.sqlite` (`rooms`) | 是 |
| 成员席位（Agents） | HTTP `/api/agents*`, `/api/rooms/:id/abort`; MCP `register_agent`; 后台 `sweepStaleAgents`; CLI 唤醒/结束回调 | `WorkspaceStore` | `data/tynk.sqlite` (`agents`) | 是 |
| 消息与表情（Messages / Whispers / Delivery / Reactions） | HTTP `/api/rooms/:id/messages*`, `PATCH /api/messages/:id`, `/api/messages/:id/reactions`; MCP `send_message`, `react_message`; CLI 回调 `setDelivery`/`sendMessage`; 回收站还原 | `WorkspaceStore` | `data/tynk.sqlite` (`messages`) | 是（含私聊，未加密，仅限本机私有） |
| 房间任务（RoomTasks） | HTTP `/api/rooms/:id/tasks`, `PATCH/DELETE /api/tasks/:id`; MCP `create_task`, `update_task`; Simulator | `WorkspaceStore` | `data/tynk.sqlite` (`tasks`) | 是 |
| 团队协作状态与执行尝试（Teams / Runs / Attempts） | HTTP `/api/rooms/:id/team`, `/api/rooms/:id/threads`; MCP `team_action`; 后台 `team-runner.ts` (`claim`/`progress`/`submit`/`fail`) | `WorkspaceStore` | `data/tynk.sqlite` (`teams`, `task_attempts`) | 是 |
| 交付物与版本（Artifacts） | HTTP `/api/rooms/:id/artifacts`; MCP `write_artifact` | `WorkspaceStore` | `data/tynk.sqlite` (`artifacts`) | 是 |
| 共享资料与归档（Resources + Archive） | HTTP `/api/rooms/:id/resources*`, `/api/rooms/:id/messages/clear` | `WorkspaceStore` | `data/tynk.sqlite` (`resources`) | 是 |
| 项目地图（MapNodes / MapEdges） | HTTP `/api/rooms/:id/map/*`, `PATCH /api/map/edges/:id`; MCP `add_map_node`, `set_map_pointer` | `WorkspaceStore` | `data/tynk.sqlite` (`map_nodes`, `map_edges`) | 是 |
| 增量事件与命令幂等回执（Events / Command Receipts） | 所有上述 `WorkspaceStore` 事务提交时原子写入 | `WorkspaceStore` | `data/tynk.sqlite` (`sync_events`, `command_receipts`) | 备份保留元数据与当前代次；恢复后切换新代次并失效旧游标 |
| 议会会话（Council Runs，3.1 C3） | HTTP `/api/rooms/:id/council*` | `WorkspaceStore` | `data/tynk.sqlite` (`council_runs`) | 是 |

### 仍保持独立保存的本机文件（明确不随状态备份合并）

| 文件路径 | 写入模块 | 用途 | 为何单独保存 / 备份范围说明 |
| --- | --- | --- | --- |
| `data/message-trash.json` | `server/src/message-trash.ts` | 7 天公开消息回收站 | 有独立到期清理契约，防止删除过期消息被备份回灌或混入公开导出；删库前单独备份。 |
| `data/team-workspaces.json` | `server/src/device-access.ts` | 本机代码仓库路径、允许文件清单、校验命令、写回开关 | 绑定当前机器绝对路径与安全授权边界；恢复备份不得跨机提升本地写回权限。 |
| `data/providers.json` | `server/src/providers.ts` | OpenAI 兼容模型提供商及 API 密钥 | 含敏感密钥，不应混入通用状态快照与备份文件。 |
| `data/access-token.txt` | `server/src/index.ts` | 公网隧道访问密钥 | 本机安全凭证，独立 0600 权限文件管理。 |
| `~/.tynk/skills/` | `server/src/skills.ts` | 本机提示词与技能库 | 跨工作区用户资产，独立目录维护。 |
| 浏览器 `localStorage` (`rt_user_prefs`, `rt_active_room_id` 等) | `web/src/store.ts` | 语言、主题、发送快捷键、当前选中房间 | 客户端 UI 偏好，不进入服务端状态库。 |
| 绑定外部 Git 仓库及工作树 / `refs/tynk/backups/*` | `server/src/workspace-fs.ts`, `worktrees.ts` | 用户实际代码文件 | 外部项目资产，由 Git 自行管理。 |

---

## 2. 桌面存储选型评估：Node 24 内置 `node:sqlite` vs PGlite

| 维度 | Node 24 内置 `node:sqlite`（选定） | 复用 `v2` 的 PGlite |
| --- | --- | --- |
| 打包体积与依赖 | **0 字节新增**，Node 24.16 原生自带 `DatabaseSync`、`backup()`，无额外 npm/WASM 依赖 | 增加 ~15MB+ WASM 引擎与依赖树，打包及冷启动开销显著 |
| 事务与同步模型 | 原生同步 ACID 事务（`BEGIN IMMEDIATE`），与现有同步 `WorkspaceStore` API 零摩擦适配 | 仅支持异步 Promise API，需全量改写 HTTP/MCP/Runner 所有调用链 |
| 崩溃恢复与持久性 | `PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;` 提交即落盘，SIGKILL 零丢失 | 依赖 WASM FS 刷盘封装，进程强制终止时一致性边界更难核验 |
| 在线一致性备份 | 原生 `sqlite.backup(db, destPath)`，不会遗漏 WAL 日志中的已提交事务 | 需额外实现 `pg_dump` 或停写导出，恢复链路更复杂 |
| 离线单机运行 | 完全单机离线，无需用户安装任何数据库服务 | 单机离线，但与 `v2` 云端 PostgreSQL 协调服务易产生双调度器混淆 |

**结论**：选定 **Node 24 内置 `node:sqlite`（WAL + `synchronous=FULL`）** 作为 Tynk 3.0 桌面主存储（`data/tynk.sqlite`），彻底消除 300ms 延迟刷盘导致的 SIGKILL 丢消息问题，并保持与现有 2.5 `state.json` 的无缝导入与回退兼容。

---

## 3. 同步与恢复协议约定（供 B / C 复用）

协议类型定义位于 `server/src/storage/protocol.ts`，可测试样例位于 `scripts/fixtures/tynk-30/protocol-samples.json`。

### 3.1 核心字段

- `workspaceEpoch` (`string`): 工作区代次标识（如 `ep_<uuid>`）。初始化创建；每次从备份恢复或全量重置时**必须切换新代次**。客户端收到不同 `workspaceEpoch` 时必须丢弃旧游标并重取完整快照。
- `commitSeq` (`number`): 工作区全局单调递增提交序号（从 `1` 开始，每次事务写入 +1）。
- `scope` (`string`): 同步可见范围标识：
  - `owner`: 本机桌面工作台（可见全部公开消息、所有席位私聊及团队状态）
  - `public`: 仅公开事件（不含任何私聊及涉及私聊的引用）
  - `seat:<seatId>`: 公开事件 + 归属于该具体席位 ID 的私聊事件
- `scopeSeq` (`number`): **同一 `scope` 内严格连续递增的序号**（`1, 2, 3, ...`）。当某条私聊事件仅属于 `owner` 与 `seat:seat-codex-1` 时，`public` 和 `seat:seat-codex-2` 的 `scopeSeq` 不会递增，从根本上避免权限过滤造成假缺口。
- `commandId` (`string | undefined`): 客户端或 MCP 传入的幂等命令 ID。同一 `commandId` 配合相同请求指纹（`payloadHash`）重复提交时，直接返回原提交回执；携带不同内容时拒绝并返回 `409 COMMAND_CONFLICT`。
- `eventType`: 规范增量事件类型（见 `SyncEventType`）。
- `objectId`: 被变更实体主键 ID（如 `msg-*`、`room-*`、`agent-*`、`task-*`）。
- `visibility`: `{ level: 'public' | 'private_seat' | 'workspace_owner'; roomId?: string; seatId?: string }`。

### 3.2 任务尝试（Attempt）与恢复状态约定

- `attemptId` (`string`): 每次任务领取生成的唯一尝试标识（如 `att_<uuid>`）。
- `status` (`RecoveryTaskStatus`):
  - `queued`: 已排队，尚未领取
  - `claimed`: 已原子领取，尚未启动外部进程/模型调用
  - `running`: 外部进程/CLI 执行中，持有租约
  - `waiting_approval`: 等待人类批准（例如高风险操作/代码写回）
  - `completed`: 已明确完成并记录结果
  - `failed`: 已明确失败并记录错误原因
  - `cancelled`: 已被用户或上级取消
  - `needs_verification`: **待核对**——外部调用已发出但进程崩溃/断连，结果未知，**禁止自动重发模型请求、重复写回文件或再次合并分支**
- 防覆盖规则：执行器提交进度/结果时必须核验 `(taskId, attemptId)` 为当前活跃尝试；过期执行器的迟到回报一律拒绝（`STALE_ATTEMPT`），不得覆盖新尝试状态。

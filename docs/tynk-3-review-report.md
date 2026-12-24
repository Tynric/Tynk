# Tynk 3.0–3.5 架构升级交付与校核说明

> 本文档整理自 [tynk-3-agent-checklist.md](./tynk-3-agent-checklist.md) 的全部实现、测试与自查修复结果，可直接交由 Codex 或其他独立复核者做源码审查与命令复跑验证。

---

## 1. 升级范围与完成状态

| 阶段 / 编号 | 目标 | 状态 | 核心交付文件 |
| --- | --- | --- | --- |
| **D0** | 2.5 兼容样本、隔离基线与压测脚本 | 已完成 | `scripts/fixtures/tynk-25/*`, `scripts/test-durability.mjs` |
| **A0** | 写入口盘点、SQLite 选型、同步与恢复协议 | 已完成 | `docs/tynk-3-storage-protocol.md`, `server/src/storage/protocol.ts`, `scripts/fixtures/tynk-30/protocol-samples.json` |
| **A1** | 存储抽象、2.5 安全导入与消息事务试点 | 已完成 | `server/src/storage/types.ts`, `server/src/storage/sqlite-storage.ts`, `scripts/test-sqlite-storage.mjs` |
| **A2** | 全量写入口事务化、尝试互斥与隐私清理 | 已完成 | `server/src/store.ts`, `server/src/index.ts`, `server/src/mcp.ts` |
| **A3** | SQLite 一致性备份、双格式恢复与升级回退 | 已完成 | `scripts/tynk-launch.mjs`, `server/src/diagnostics.ts`, `web/src/components/StateBackup.tsx`, `scripts/test-backup-rollback.mjs` |
| **B0 → B1** | 纯函数增量合并引擎与零竞态增量 SSE | 已完成 | `web/src/sync/types.ts`, `web/src/sync/merge.ts`, `web/src/store.ts`, `server/src/index.ts`, `scripts/test-sync-engine.mjs`, `scripts/test-b1-c2-c3.mjs` |
| **C0 → C1** | 8 状态恢复决策表、策略判定、执行器与 UI 核对横幅 | 已完成 | `server/src/recovery/{decision-table.ts,index.ts}`, `server/src/team-runner.ts`, `web/src/components/RecoveryBanner.tsx`, `scripts/test-recovery.mjs`, `scripts/test-3x-ui-e2e.mjs` |
| **C2** | 可选后台运行、单实例保护与身份/目录校验 | 部分完成（后台/单实例/身份校验与 ObjC 完整编译链接已验，原生 `.app` 菜单栏真机点击待验证） | `scripts/tynk-launch.mjs`, `server/src/storage/data-lock.ts`, `desktop/main.m`, `desktop/launcher.m`, `server/src/index.ts` |
| **C3** | 服务端后台驱动分阶段 Council、关闭/取消分离与单步重试 | 已完成 | `server/src/commands.ts`, `web/src/components/Council.tsx`, `scripts/test-f08-council-server.mjs` |
| **3.2-A** | 统一 CLI / 模型适配接口与能力未知保护 | 已完成（`LocalCliAdapter` + `OpenAICompatAdapter` 注册至 `defaultAdapterRegistry`，`team-runner.ts` API 与非 Codex 本机 CLI 均已统一接入；`WarmCodex` 复用长连接保留专有路径） | `server/src/adapters/{types.ts,local-cli-adapter.ts,registry.ts}`, `server/src/team-runner.ts`, `scripts/test-adapters.mjs` |
| **3.2-B** | 动态增补成员与公开上下文交接（含前端面板） | 已完成（模块 + 真实 HTTP + Playwright UI 验收通过） | `server/src/handover.ts`, `web/src/components/MemberHandoverPanel.tsx`, `scripts/test-handover.mjs`, `scripts/test-f09-f10-e2e.mjs`, `scripts/test-3x-ui-e2e.mjs` |
| **3.3** | 只读工程工作台与严格工作树绑定（含前端面板） | 已完成（模块 + 真实 HTTP + Playwright UI 验收通过） | `server/src/workbench.ts`, `web/src/components/EngineeringWorkbench.tsx`, `web/src/components/{CompactOverview.tsx,TeamProgress.tsx}`, `scripts/test-workbench.mjs`, `scripts/test-f09-f10-e2e.mjs`, `scripts/test-3x-ui-e2e.mjs` |
| **3.4** | 跨设备只读视图、可撤销授权与单次版本审批（含设置卡片与 `?device_view=1`） | 已完成（模块 + 非本机真实 HTTP + Playwright 双设备上下文验收通过） | `server/src/trusted-devices.ts`, `web/src/components/{TrustedDevicesCard.tsx,DeviceCompanionView.tsx}`, `scripts/test-cross-device.mjs`, `scripts/test-f09-f10-e2e.mjs`, `scripts/test-3x-ui-e2e.mjs` |
| **3.5** | 长任务检查点/限额/接管与受审团队经验（含前端面板） | 已完成（模块 + 受控模拟执行器 HTTP + Playwright UI 验收通过） | `server/src/long-tasks.ts`, `web/src/components/LongTaskPanel.tsx`, `scripts/test-long-tasks.mjs`, `scripts/test-f09-f10-e2e.mjs`, `scripts/test-3x-ui-e2e.mjs` |

---

## 2. 关键基线对比（D0 合成样本，Node v24.16.0 / macOS arm64）

原始记录见 `scripts/fixtures/tynk-25/baseline-25.json` 与 `scripts/fixtures/tynk-30/verified-30.json`。

| 指标 | Tynk 2.5 基线（`state.json` + 全量快照 SSE） | Tynk 3.0+ 实测（`node:sqlite` WAL + 增量 SSE） | 变化 |
| --- | --- | --- | --- |
| 发送 20 条消息后立即 `SIGKILL` 丢失条数 | **20 / 20 丢失**（0 存活） | **0 / 20 丢失**（20 存活） | 崩溃零丢消息 |
| 断线重试（同 `commandId`）重复条数 | **1 条重复**，重连推全量快照 | **0 条重复**，重连走 `Last-Event-ID` 增量（0 次全量快照） | 幂等去重 + 游标续传 |
| 1 万条历史 + 新增 100 条：初始化后全量快照次数 | **43 次** | **0 次** | 消除 100% |
| 1 万条历史 + 新增 100 条：后续 SSE 流量 | **122,238,325 bytes (122.2 MB)** | **97,755 bytes (97.8 KB)** | **下降 99.92%（~1250×）** |
| 写入确认耗时 P95（含 `synchronous=FULL`） | **40.28 ms** | **3.56 ms** | **提速 ~11×** |

---

## 3. 核心架构与数据格式变化

### 3.1 桌面主存储（`data/tynk.sqlite`）
- 选用 **Node 24 内置 `node:sqlite`**（`DatabaseSync` + `WAL` + `synchronous=FULL` + 官方 `backup()`），零新增打包依赖、单机离线。
- 核心表：`workspace_meta`、`rooms`、`agents`、`messages`、`tasks`、`teams`、`artifacts`、`resources`、`map_nodes`、`map_edges`、`command_receipts`、`sync_scopes`、`sync_events`、`task_attempts`（含活跃状态部分唯一索引 `idx_task_attempts_one_active`）、`council_runs`。
- 独立扩展存储：
  - `data/tynk-long-tasks.sqlite`（3.5 长任务检查点与受审团队经验）
  - `data/trusted-devices.json`（3.4 可信设备令牌 SHA-256 哈希与单次审批挑战，权限 `0600`，不纳入工作区备份，默认 `publicExposureEnabled: false`）
  - 保留既有独立文件：`data/message-trash.json`、`data/team-workspaces.json`、`data/providers.json`、`data/access-token.txt`、`~/.tynk/skills/`、浏览器 `localStorage`。

### 3.2 迁移与回退契约
- **2.5 → 3.0 自动迁移**：检测 `data/state.json` 存在且 `data/tynk.sqlite` 不存在时：
  1. 校验 JSON 结构与 SHA-256；先保存原件至 `data/backups/pre-migrate-<ts>-<sha256>.json`；
  2. 导入临时库 `tynk.sqlite.importing-<uuid>` 并复读校验全部集合数量、ID、引用关系、`whisperSeatId` 归属与归档载荷；
  3. `PRAGMA wal_checkpoint(TRUNCATE)` 后原子重命名为 `data/tynk.sqlite`，并将原 `state.json` 重命名为 `state.json.migrated`（避免旧版 2.5 静默读取过时 JSON）；
  4. 任意一步失败立即中止并删除临时库，原 `state.json` 原封不动，绝不生成空库。
- **备份与离线恢复**：
  - 在线备份：`POST /api/backup` 调用 `sqlite.backup()` 生成 `data/backups/state-<ts>-<sha256>.sqlite`（不遗漏 WAL 提交）。
  - 离线恢复：`node tynk-launch.mjs --restore <备份文件名>`（兼容 `.sqlite`、`state-*.json`、`pre-migrate-*.json`），校验 SHA-256、恢复前先备份当前 live 数据、恢复后暂停所有项目/团队、取消活跃 `task_attempts`、清空旧游标与 `command_receipts`、轮换新 `workspaceEpoch`，并保持本机权限文件不变。
- **从 SQLite 安全降级回 2.5 JSON 引擎（F02）**：
  - 当目录中存在 `data/tynk.sqlite` 或存在 `data/state.json.migrated` 但缺少 `state.json` 时，**直接设置 `TYNK_STORAGE_ENGINE=json` 启动会被拒绝并给出明确降级指引**，防止静默启动空白工作区并覆盖/分裂数据。
  - 需先停止 Hub 后显式执行离线导出命令：`node tynk-launch.mjs --export-json`（在 `dataDir` 维护锁保护下在线备份 `tynk.sqlite` 至 `data/backups/pre-downgrade-*.sqlite`，导出校验后的完整 `state.json` 并将所有房间/团队置为 `paused: true`，WAL truncate 后将旧库移为 `tynk.sqlite.downgraded-<ts>`），随后再以 `TYNK_STORAGE_ENGINE=json` 启动。

### 3.3 新增 HTTP 接口一览
- 恢复与尝试：`GET /api/recovery/table`、`GET /api/attempts`、`POST /api/attempts/:attemptId/resolve`（同步更新 `team.tasks` 防止重复执行）
- 身份、后台开关与完全停止：`GET /api/health`（含 `pid`、`dataDir`、`keepRunningOnQuit`、`storageEngine`、`workspaceEpoch`）、`POST /api/system/keep-running`、`POST /api/system/shutdown`（本机且支持校验 `dataDir`）
- 服务端后台驱动 Council：`GET/POST /api/rooms/:roomId/council/runs`（支持 `autoRun` 服务端后台推进）、`GET /api/rooms/:roomId/council/runs/:runId`、`POST /api/rooms/:roomId/council/runs/:runId/cancel`、`POST /api/rooms/:roomId/council/runs/:runId/retry-step`（兼容 `POST /api/rooms/:roomId/command` `op: 'council'`）
- 适配器能力（3.2-A）：`GET /api/adapters`
- 动态换人与交接（3.2-B）：`POST /api/rooms/:roomId/handover`
- 工程工作台（3.3）：`GET /api/rooms/:roomId/workbench`、`GET /api/rooms/:roomId/workbench/file`
- 跨设备查看与审批（3.4）：`GET/POST /api/devices/grants`、`POST /api/devices/grants/:id/revoke`、`GET /api/devices/view`、`POST /api/devices/approvals`、`POST /api/devices/approvals/:approvalId`
- 长任务与团队经验（3.5）：`GET/POST /api/rooms/:roomId/long-tasks`、`POST /api/long-tasks/:id/{authorize-step,checkpoint,pause,resume,takeover,complete}`、`GET/POST /api/rooms/:roomId/experiences`、`POST /api/experiences/:id/{approve,revoke}`、`DELETE /api/experiences/:id`

---

## 4. 自查阶段已发现并修复的 8 个 Bug

1. **跨设备令牌鉴权与 CORS 拦截**（`server/src/index.ts`）：原全局 `/api/*` 中间件提前拦截了携带设备令牌的 `GET /api/devices/view` 与 `POST /api/devices/approvals/:id`；现已放行给 `TrustedDeviceManager.authenticate` 校验，并补齐 CORS 允许头（`X-Device-Token`、`X-Command-Id`、`Idempotency-Key`、`Last-Event-ID`）。
2. **3.2-B 交接未落盘与半截修改**（`server/src/handover.ts`、`server/src/store.ts`）：原原地修改 `team` 后调用 `teamAction` 被 `JSON.stringify(old) === JSON.stringify(p)` 短路跳过落盘；现改为先全量校验、再克隆修改并通过 `store.saveTeam()` 原子提交 SQLite + 广播。
3. **3.3 工作台文件预览私密数据防护**（`server/src/workbench.ts`）：当房间绑定仓库根目录时，拦截任何落入 Hub `data/` 目录（含符号链接 `realpath`）的读取请求。
4. **B1 慢连接溢出后无法发送 `resync_required`**（`server/src/index.ts`）：修复 `drainQueue` 在 `pendingQueue` 清空后跳出循环导致 `overflowed` 信号未下发的问题。
5. **非 `owner` 范围快照私聊过滤 & `seat:<id>` 公开事件扇出**（`server/src/store.ts`、`server/src/storage/sqlite-storage.ts`、`server/src/index.ts`）：新增 `getScopedSnapshot(scope)` 严格按可见性过滤初始快照，并将 `public` 事件扇出至对应房间各 `seat:<id>` 范围保持连续 `scopeSeq`。
6. **`checkAgentInbox` 的 `receivedAt` 未随事务落盘**（`server/src/store.ts`）：将 `receivedAt` 合并进 `setDelivery()` 同一 SQLite 事务提交。
7. **3.4 单次审批执行失败时凭据回滚**（`server/src/trusted-devices.ts`）：若 `store.teamAction` 抛出异常，回滚 `consumedAt` / `consumedByDeviceId` / `decision`。
8. **前端小缺口超时兜底 & Council 失败计数同步 & 懒挂载保护**（`web/src/store.ts`、`web/src/components/Council.tsx`、`web/src/components/EngineeringWorkbench.tsx`、`web/src/components/TeamProgress.tsx`）：乱序缺口 1.5s 未补齐自动 `resyncSnapshot()`；Council 调用计数与服务端对齐；工作台折叠面板改为展开时按需挂载并对返回结构做空值校验。

---

## 4.1 Codex 独立复核问题清单（F01–F10）修复与实测证据

详见原交接单 [tynk-3-fix-handoff.md](./tynk-3-fix-handoff.md)，以下 10 项已全部按优先级闭环修复：

| 编号 | 级别 | 修复前复现结果 | 修复措施 | 验证脚本与结果 |
| --- | --- | --- | --- | --- |
| **F01** | P0 | 导入 `store.ts` 时 eager 实例化默认单例，导致同级 `../data/state.json` 被迁移且 `message-trash.json` 被清扫 | `server/src/store.ts` 改为懒初始化 Proxy 单例（`getWorkspaceStore()`），`message-trash.ts` 显式透传 `dataDir` | `node scripts/test-f01-isolation.mjs` — **PASS**（哨兵文件字节零变化、零新增迁移/备份文件） |
| **F02** | P0 | SQLite 运行后直接 `TYNK_STORAGE_ENGINE=json` 启动静默进入空白默认工作区 | `store.ts` JSON 分支在存在 `tynk.sqlite` 或 `state.json.migrated` 缺 `state.json` 时明确报错拒绝；`sqlite-storage.ts` + `tynk-launch.mjs --export-json` 提供在线备份并导出暂停态 `state.json` | `node scripts/test-f02-downgrade.mjs` — **PASS**（直接降级拒启，显式导出保留 SQLite 新增数据并支持再次升回） |
| **F03** | P0 | 同 `dataDir` 不同端口（含符号链接别名）可并起双 Hub | 新增 `server/src/storage/data-lock.ts` 基于 `realpath(dataDir)/hub.lock.json` (`O_EXCL`) 互斥锁；`index.ts` 启动最前持锁（冲突直接退出码 3）；`tynk-launch.mjs` 启动/恢复/导出/停止统一检查锁 | `node scripts/test-f03-single-instance.mjs` — **PASS**（双端口、软链、在线 `--restore` 拒绝、独立目录并行、崩溃残锁回收、并发抢锁均通过） |
| **F04** | P0 | `beforeCommitHook` 抛 `ENOSPC` 时 `updateRoom` 等已先改内存留下幽灵状态 | 重构 `store.ts` 全部主要写路径（16+ 写方法与分支/任务辅助方法）为先构建候选副本、先 `commitStorage`、成功后再应用内存 | `node scripts/test-f04-atomic-writes.mjs` — **PASS**（16 类写入在 `ENOSPC` 下内存与 DB 均零幽灵变更） |
| **F05** | P0 | 清空公开消息或删除房间后，`command_receipts.result_json` 仍残留原文且旧 `commandId` 重试回放旧正文 | `command_receipts` 增加幂等 `room_id`/`object_id` 列；同事务按新列及 `json_extract` 兼容旧记录脱敏为 `{id, roomId, deleted: true, redacted: true}` 并保留幂等冲突校验 | `node scripts/test-f05-receipt-scrub.mjs` — **PASS**（SQLite 全表零残余正文，旧 `commandId` 重试不回放原文、不重复创建/唤醒，异参仍冲突） |
| **F06** | P0 | 私聊回复流式推送 `agent_stream` 未过滤，跨房同名席位与 `public` 订阅者均收到私聊原文 | `broadcastStream` 与 `cli-runner.ts`（含 API 与 CLI 路径、中断/取消帧）附带 `visibility`（私聊为 `private_seat`）；`index.ts` legacy 与 3.0 SSE 均按 `isVisibleToScope` 过滤 | `node scripts/test-f06-stream-privacy.mjs` — **PASS**（`owner` 与目标席位收到流，同名跨房席位/同房他席/`public` 在 3.0 与 legacy 及取消帧下均为 0 泄露） |
| **F07** | P1 | 菜单栏切换「退出后继续运行」当次不生效；「完全停止」未校验 `/api/health` 与 `/api/system/shutdown` 响应即退出 | `index.ts` 新增 `/api/system/keep-running` 并暴露 `health.keepRunningOnQuit`；`tynk-launch.mjs` 窗口退出时实时读取；`desktop/main.m` `stopHubAndQuit:` 先校验身份与 `dataDir`、校验 200+ok，失败弹双语告警 | `clang -fsyntax-only -fobjc-arc desktop/main.m desktop/launcher.m` — **PASS**（原生 `.app` GUI 手工点击标明待真机验证） |
| **F08** | P1 | Council 多阶段循环在 React 前端驱动，关闭/卸载窗口会 `abort` 后续阶段 | `server/src/commands.ts` 实现服务端后台状态机驱动（`runCouncilInBackground` + `activeCouncilRuns` + `POST .../retry-step`）；`Council.tsx` 仅创建、轮询、取消与单步重试，关闭弹窗不中断服务端运行 | `node scripts/test-f08-council-server.mjs` + `node scripts/test-upgrade.mjs` — **PASS**（关闭窗口继续完成、重开不重跑、取消立即中止、单步重试受 `maxCalls` 约束） |
| **F09** | P1 | `POST /api/attempts/:id/resolve` 仅改 `task_attempts`，未同步 `team.tasks`，确认完成后 `team-runner` 会再次派发 | `index.ts` resolve 路径同步更新 `team.tasks`（`mark_completed`/`cancel`/`mark_failed`/`retry`）并原子 `saveTeam`；如实注明 `cli-runner.ts`/`team-runner.ts` 本机 CLI 直连 `spawn` 尚未全量并入 Adapter | `node scripts/test-f09-f10-e2e.mjs` — **PASS**（确认完成与取消后等待超过 `team-runner` 2s 轮询周期零重复执行） |
| **F10** | P1 | 3.2–3.5 此前以模块单测为主，缺真实 HTTP/远端设备令牌/受控模拟执行器验证 | 新增 `POST /api/long-tasks/:id/authorize-step` 执行前预算与超时闸门；新增 `scripts/test-f09-f10-e2e.mjs` 实测 3.2-B/3.3/3.4（含 `X-Forwarded-For` + `X-Device-Token` 无主令牌）/3.5（受控模拟 CLI 执行器计数验证） | `node scripts/test-f09-f10-e2e.mjs` — **PASS** |

### 4.2 第二轮独立复核问题（R2-1 – R2-6）修复与实测证据

| 编号 | 级别 | 修复前复现结果 | 修复措施 | 验证脚本与结果 |
| --- | --- | --- | --- | --- |
| **R2-1** | P0 | `updateRoom(parent, { paused: true })` 在父提交后循环单独提交子分支，第 2 次写入注入 `ENOSPC` 后出现 `parent.paused=true` 但 `child.paused=false` 脑裂 | 重构 `store.ts` `updateRoom()`：递归收集父项目、全部未完成子/孙分支及对应 `teams` 状态变更，合并进**单次原子 `commitStorage` 事务**，提交成功后再应用内存并广播/唤醒等待者 | `node scripts/test-r2-1-pause-cascade.mjs` — **PASS**（单次提交、故障零脑裂、零预修改 `pausedByParent`） |
| **R2-2** | P0 | `POST /api/attempts/:id/resolve` 先 `finishTaskAttempt` 再 `saveTeam`，第二次写入遇 `ENOSPC` 后 `task_attempts` 已终态而 `team.tasks` 仍 `running`，无法重试 | 在 `StorageMutationBatch` 中新增 `finishAttempt` 并在 `sqlite-storage.ts` `commit()` 同事务内与 `upsertTeams` 一并提交；`store.ts` 新增 `resolveTaskAttempt()` 供接口直接调用 | `node scripts/test-r2-2-attempt-resolve-atomicity.mjs` — **PASS**（失败时双表同步回滚且可安全重试成功） |
| **R2-3** | P0 | 回收站恢复后再次永久删除，旧批量 `messages.restored` 同步事件（`object_id=roomId`）仍残留已删消息正文 | `store.ts` `restoreHistory()` 改为逐条发射 `message.created` (`objectId=m.id`) + `room.updated`（不含正文），且 `sqlite-storage.ts` 删除事务同时兼容脱敏历史 `messages.restored` 载荷 | `node scripts/test-r2-3-trash-restore-delete-scrub.mjs` — **PASS**（SQLite 全表零正文残留） |
| **R2-4** | P0 | `maxCalls=1` 的长任务在 5 路并发 `authorize-step` 下全部放行（实际执行 5 次） | `long-tasks.ts` `authorizeAutomatedStep()` 与 `recordCheckpoint()` 均改为 `BEGIN IMMEDIATE` 原子事务，通过持久化 `reservedSteps` 预占调用槽位并在 checkpoint 核销 | `node scripts/test-r2-4-long-task-concurrency.mjs` — **PASS**（5 路并发严格只放行 1 次，其余 409） |
| **R2-5** | P0 | `data-lock.ts` 与 `tynk-launch.mjs` 回收过期锁直接 `rmSync` 存在 TOCTOU 窗口，特定并发时序下双进程可同时持锁 | 改为先完整写临时文件再原子 `link(2)` 挂载（消除空文件读取窗），以 `.hub.lock.reclaim` 原子目录互斥锁包裹过期锁二次复查与回收，释放时校验 `pid + token` | `node scripts/test-r2-5-lock-race.mjs` — **PASS**（对抗暂停时序与 8 路并发严格仅 1 进程获锁） |
| **R2-6** | P1 | `--export-json` 自动生成的 `pre-downgrade-<ts>-<sha256>.sqlite` 被 `--restore` 文件名白名单拒绝 | 更新 `scripts/tynk-launch.mjs` `--restore` 校验正则允许 `state` 与 `pre-downgrade` 两种 `.sqlite` 备份前缀 | `node scripts/test-r2-6-restore-predowngrade.mjs` — **PASS**（标准 `--restore` 直接恢复并保持暂停态） |

---

## 5. 可复跑验收命令（全部已实测通过）

在源码根目录使用 Node 24（测试环境：`v24.16.0`）运行：

```sh
set -e
npm run build
npm run test:desktop
env -u TEST_DATABASE_URL npm run v2:test
node scripts/test-durability.mjs --strict
for name in sqlite-storage backup-rollback sync-engine recovery b1-c2-c3 adapters handover workbench cross-device long-tasks f01-isolation f02-downgrade f03-single-instance f04-atomic-writes f05-receipt-scrub f06-stream-privacy f08-council-server f09-f10-e2e 3x-ui-e2e r2-1-pause-cascade r2-2-attempt-resolve-atomicity r2-3-trash-restore-delete-scrub r2-4-long-task-concurrency r2-5-lock-race r2-6-restore-predowngrade
do
  node "scripts/test-$name.mjs"
done
clang -fsyntax-only -fobjc-arc desktop/main.m desktop/launcher.m
git diff --check
```

**实测结果**：
- `npm run build`：通过（server + web）
- `npm run test:desktop`：8 / 8 通过
- `env -u TEST_DATABASE_URL npm run v2:test`：15 / 15 通过
- `node scripts/test-durability.mjs --strict` + 25 个专项、F01–F10、Playwright 3.x UI E2E 及 R2-1–R2-6 回归脚本：26 / 26 全部通过（0 失败 / 0 跳过）
- `clang` 语法检查与 `/tmp` 完整 Mach-O `arm64` 链接测试 & `git diff --check`：通过

---

## 6. 未验证项与审查边界声明

- **模拟 CLI 声明**：所有测试均在临时隔离目录内使用合成数据、随机回环端口与模拟 CLI / 模拟模型运行，未调用任何真实付费模型，亦未验证真实厂商的远程 session resume。
- **macOS 原生打包外壳（部分完成 / 待真机 GUI 验证）**：`desktop/main.m`、`desktop/launcher.m` 已完成 F07 修改并在临时 `/tmp` 目录通过完整 `clang -fobjc-arc` 编译链接为 `arm64` 可执行文件，按要求未修改 `release/`、未重签打包 `.app`、未触碰运行中的本机服务或 LaunchAgent；菜单栏真实点击交互需在临时副本构建 `.app` 后手工确认。
- **3.2-A Adapter 说明**：`defaultAdapterRegistry` 已注册 `api-openai-compat` 及全部 7 种本机 CLI（`cli:codex` / `cli:claude-code` / `cli:gemini-cli` / `cli:antigravity` / `cli:grok` / `cli:qwen-code` / `cli:kimi-code`）；`team-runner.ts` 中 API 模型及全部非 Codex 本机 CLI 均经统一 Adapter 执行，`WarmCodex` 长连接池与群聊流式 `cli-runner.ts` 保留现有流式事件解析实现以兼容既有交互细节。

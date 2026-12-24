# Tynk 3.x 第二轮独立复核与修复交接单

2026-12-14 · macOS arm64 · Node.js 24.16.0

对照 [交付报告](./tynk-3-review-report.md) 和 [第一轮交接单](./tynk-3-fix-handoff.md)。本轮只复核，未修改产品源码。下列六项为补充测试发现，修复前建议继续保留现用版本。

## 复核结果

| 检查 | 本轮结果 |
| --- | --- |
| 构建、桌面回归、v2 协调服务 | 构建通过，桌面 8 个脚本通过，v2 15/15 |
| 报告第 5 节专项测试 | 20/20 通过，含 3.x Playwright 界面测试 |
| 持久化与增量同步 | 强制终止后保留 20/20 条，重连重复 0 条。1 万条历史加 100 条新消息，初始化后全量快照 0 次，后续 SSE 82,306 字节，写入 P95 为 3.65 ms |
| 静态检查 | Objective-C 语法检查及 git diff --check 通过 |
| 复核边界 | 独立临时副本、合成数据、模拟 CLI。未调用真实模型、未做 Mac 原生菜单点击或不同物理设备联网测试，未更新安装包 |

先前五个问题的原始场景均已通过。下面按影响排列，优先级为本轮建议。每项先在隔离副本中补一个会失败的回归测试，再修复对应路径。不要操作现用数据、常驻服务或已有发布包。

## R01 · P0 · F04 父项目已暂停，子分支仍未暂停

位置见 `server/src/store.ts:1324–1359` 的 `updateRoom()`。建议扩展 `scripts/test-f04-atomic-writes.mjs`。

**复现**　新建父项目，注册 Codex 席位，用 `threadAction` 创建一个未暂停的子分支。创建完毕后，利用现有钩子只让第二次提交失败。

```js
let commits = 0
const db = store.getStorage()
db.beforeCommitHook = () => {
  if (++commits === 2) throw new Error('ENOSPC')
}
try {
  store.updateRoom(parentId, { paused: true })
} finally {
  db.beforeCommitHook = undefined
}
```

捕获异常后比较内存与 `db.loadAll()`。实测父项目已暂停，子项目仍未暂停。子项目的 `thread.pausedByParent` 在内存为 true，在库中缺失。解除故障后再提交相同暂停请求，子项目仍未暂停。父级状态已经改变，重试不再进入父子联动分支。

- [ ] 构造整棵受影响子树的候选状态，包含嵌套 thread 字段。在同一事务提交后再更新内存并通知执行器。失败时不得显示整棵树已暂停。
- [ ] 验收暂停、恢复、多个子节点、三级分支、原本手动暂停的子节点。覆盖故障后重试和重启，检查执行器是否仍能收到任务。

## R02 · P0 · F09 人工确认任务完成时，写入失败会留下两种状态

位置见 `server/src/index.ts:360–430`、`server/src/storage/sqlite-storage.ts:1316–1353`、`server/src/store.ts:1049–1067`。建议扩展 `scripts/test-f09-f10-e2e.mjs`。

**复现**　复用脚本重启后的 `att-confirm-done` 样本。仅在一次性测试库上，用 SQLite 测试触发器拒绝对 teams 表的 INSERT 和 UPDATE，允许 task_attempts 写入。经原 HTTP 路径执行 mark_completed，再移除触发器并重试。

| 时点 | HTTP | 尝试记录 | 团队任务 |
| --- | --- | --- | --- |
| 核对前 | — | needs_verification | running |
| 团队写入失败 | 409 | completed | running |
| 解除故障后重试 | 409，尝试已不活跃 | completed | running |

`finishTaskAttempt()` 已独立提交，后续 `saveTeam()` 失败不能撤回前一笔。人工核对入口可能因此消失。

- [ ] 在同一事务内核验当前尝试、变更尝试和团队任务、写入事件及操作回执，提交成功后更新内存。拒绝旧尝试覆盖新一轮执行。
- [ ] 对完成、取消、失败、重试四种动作分别注入故障。失败后保留待核对状态，解除故障后能成功一次。重复提交不能重复派单，独立复核要求仍生效。

## R03 · P0 · F05 从回收站恢复后再永久清空，历史事件仍含正文

位置见 `server/src/store.ts:3607–3609,3714–3718` 和 `server/src/storage/sqlite-storage.ts:916–940`。建议扩展 `scripts/test-f05-receipt-scrub.mjs`。

**复现**　发送带唯一标记的公开消息并执行下列操作。使用只有一个项目、一个批次的合成工作区。

```js
store.clearRoomMessages(roomId, 'trash')
store.restoreMessageTrash(store.listMessageTrash()[0].id)
store.clearRoomMessages(roomId, false)
const replay = store.listSyncEventsAfter('owner', 0).events
```

实测消息与回收站均为空，但 replay 中的 `messages.restored` 仍含正文。数据库中 owner 和 public 各有一份。恢复事件以房间 ID 为 object_id，后续清理仅按消息 ID 匹配。第一轮修复的命令回执脱敏用例仍通过。

- [ ] 改为能按消息 ID 清理的恢复事件，或在永久删除时同步清理批量事件中的对应内容。兼容旧库现有事件，保持同步序号连续。
- [ ] 测试恢复后再删、部分删除、归档还原、七天到期和重启重连。活动库、公开及席位同步历史中均不能回放已永久删除的正文。单独保留的合法归档按用户选择处理。

## R04 · P0 · F10 长任务仅剩一次额度时，两个并发请求均可启动

位置见 `server/src/long-tasks.ts:150–184,219–221` 及 `scripts/test-f09-f10-e2e.mjs:481–510`。

**复现**　用原测试的 `runGuardedExecutorStep` 和模拟 CLI，将 `maxCalls` 设为 1，同时提交两次。

```js
await Promise.all([
  runGuardedExecutorStep(lt1.id, 'one'),
  runGuardedExecutorStep(lt1.id, 'two'),
])
```

实测模拟 CLI 启动 2 次。两个请求都通过了执行前检查，写检查点时才分别得到 200 和 409。后一次拒绝已经来不及阻止调用。该测试使用模拟执行器，未产生真实模型账单。

- [ ] 在授权事务内先预占额度，为每次执行分配唯一尝试 ID。检查点结算同一次尝试，重试不得重复扣减。区分未发出、已发出和结果未知。
- [ ] 验收上限为 1 时并发 2 次和 10 次，实际模拟 CLI 启动均不超过 1 次。加入授权后断线、暂停与人工接管。确认产品执行器和测试执行器使用同一套约束。

## R05 · P0 · F03 创建锁文件期间存在两个进程同时拿到锁的窗口

位置见 `server/src/storage/data-lock.ts:67–100` 和 `scripts/tynk-launch.mjs:47–70`。建议扩展 `scripts/test-f03-single-instance.mjs`。

**受控并发复现**　原双端口、软链接和常规并发启动测试均通过。本轮只在临时测试进程中拆分独占创建与写入两个时点。进程 A 以 wx 创建锁文件，保持文件描述符打开，在写入 JSON 前暂停。进程 B 调用真实 `acquireDataDirLock()`。B 读取空文件失败，将其删除并取得新锁。恢复 A 写入原描述符，A 也返回获取成功。两进程均持有成功返回值，磁盘锁只属于 B。复现的是锁函数的竞态，未让两个正式 Hub 同时写入数据库。

- [ ] 新锁元数据完整后再原子发布，或使用具备进程生命周期语义的系统锁。不能将读取失败直接视为持有进程已死亡。回收旧锁时避免删除其他进程刚建立的新锁。
- [ ] 让 Hub 和维护命令共用同一互斥规则，补测创建中断、异常退出后同时回收、导出与启动并发。任何时点最多一个持有方成功。

## R06 · P1 · F02 降级前自动备份不能用标准恢复命令直接恢复

位置见 `scripts/tynk-launch.mjs:141–176,282–292` 和 `scripts/test-f02-downgrade.mjs`。

**复现**　在临时安装目录创建合成 SQLite 工作区并关闭，运行 `node tynk-launch.mjs --export-json`，退出码 0。对输出的 `pre-downgrade-<时间>-<哈希>.sqlite` 原文件名执行 `node tynk-launch.mjs --restore <文件名>`，退出码 1，提示备份文件名无效。恢复正则仅接受 state 前缀的 SQLite 文件。备份文件仍然存在，未发现备份内容损坏。

- [ ] 统一导出与恢复的文件名规则，保留目录、SHA-256、版本及完整性校验。检查设置界面能否列出此类备份。
- [ ] 现有测试调用 TypeScript 导出辅助函数。增加真实启动器命令往返测试，核对降级后新增数据的恢复前备份、项目暂停、任务记录、会审记录和同步代次。

## 仍需确认的范围

- F06 的指定范围流式过滤测试已通过。当前快照及 SSE 的 scope 来自请求参数，不能据此推导已实现不受信任用户之间的权限隔离。继续明确可信桌面和受限设备的访问边界。
- F07 的原生停止流程从目标服务读取 dataDir 并原样回传。建议核对启动时预期的目录及实例身份，并测试端口被另一个 Hub 接替时是否拒绝误停。此项属于源码观察，尚未进行原生 GUI 复现。
- F08 的后台会审测试已通过。F10 的界面与模拟执行流程通过，真实厂商会话恢复、真实设备跨网及原生菜单点击仍未验证。

## 再次交付

请保留原有回归脚本，增加上述六组测试并更新交付报告。每项提供修复前后实测值、变更文件和独立复跑命令。先完成 R01–R05，再验证 R06 的实际备份恢复流程。用独立副本重跑原报告第 5 节，不要直接覆盖 2.5 正式环境。

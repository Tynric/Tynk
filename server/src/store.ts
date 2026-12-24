import { advanceGraph, validateGraph, awaitingInput, assignmentText, dispatchSchema, pendingDelivery, reports } from './chat-packets.js';
import { draftLayout, layoutSeats } from './draft-layout.js';
import {threadCommand,publicContext} from './threads.js';
import { moveToTrash, removeRoomTrash, removeTrashBatch, sweepMessageTrash, trashSummaries } from './message-trash.js';
import { changedFiles } from './project-writes.js';
import { currentInbox, transition } from './team.js';
import type { BudgetGate } from '../../v2/hub-core/schedule.js';
import type { Project } from '../../v2/hub-core/model.js';
import { allowed } from '../../v2/hub-core/model.js';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { defaultContacts, managedMode } from '../../v2/hub-core/contacts.js';
import { create as createTeamTask } from '../../v2/hub-core/schedule.js';
import { routingText } from './message-routing.js';
import { isSilentPassReply, linkAgentExchange, resolveMessageTargets } from './message-routing.js';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteWorkspaceStorage } from './storage/sqlite-storage.js';
import {
  CommandConflictError,
  fingerprintCommandPayload,
  type SyncEventEnvelope,
  type SyncSnapshotMeta,
  type SyncVisibility,
  type TaskAttemptRecord,
} from './storage/protocol.js';
import type {
  BackupArtifact,
  CouncilRunRecord,
  StorageMutationBatch,
  StoredMessage,
  StoredResource,
  WorkspaceStorage,
} from './storage/types.js';
import type {
  AgentSeat,
  Artifact,
  ChatMessage,
  ClientType,
  CollaborationMode,
  FileLockInfo,
  MapEdgeStatus,
  MapNodeType,
  MessageTag,
  MessageType,
  PermissionLevel,
  ProjectMapEdge,
  ProjectMapNode,
  Room,
  RoomTask,
  SharedResource,
  StructuredPayload,
  TaskStatus,
  WaitResult,
  WorkspaceSnapshot,
} from './types.js';
import {
  PROJECT_STATUS_DOC_TITLE,
  checkAgentPermission,
  createDefaultProjectStatusDoc,
  extractMessageTags,
  validateProjectStatusDoc,
  validateStructuredPayload,
} from './schemas.js';

const CLIENT_COLORS: Record<ClientType, string> = {
  'claude-code': '#f97316',
  codex: '#10b981',
  'gemini-cli': '#3b82f6',
  cursor: '#a855f7',
  antigravity: '#06b6d4',
  muse: '#ec4899',
  grok: '#0f172a',
  'grok-bot': '#0f172a',
  'qwen-code': '#6366f1',
  'kimi-code': '#111827',
  'api-model': '#0ea5e9',
  simulator: '#eab308',
  custom: '#64748b',
};

interface MessageWaiter {
  id: string;
  roomId: string;
  agentName: string;
  sinceSeq: number;
  onlyMentionedOrAssigned: boolean;
  resolve: (result: WaitResult) => void;
  timer: NodeJS.Timeout;
}

function resolveDefaultDataDir() {
  if (process.env.TYNK_DATA_DIR?.trim()) return path.resolve(process.env.TYNK_DATA_DIR.trim());
  return path.resolve(process.cwd(), '../data');
}

function resolveStorageEngine(override?: 'sqlite' | 'json'): 'sqlite' | 'json' {
  if (override) return override;
  const env = (process.env.TYNK_STORAGE_ENGINE || '').trim().toLowerCase();
  if (env === 'json') return 'json';
  return 'sqlite';
}

export class HistoryChangedError extends Error {}
export { CommandConflictError };

function messageVisibility(msg: StoredMessage, roomMessages?: StoredMessage[]): SyncVisibility {
  if (msg.whisperTo || msg.whisperSeatId) {
    return msg.whisperSeatId
      ? { level: 'private_seat', roomId: msg.roomId, seatId: msg.whisperSeatId }
      : { level: 'workspace_owner', roomId: msg.roomId };
  }
  if (msg.replyTo && roomMessages) {
    const pub = new Set(publicHistory(roomMessages).map((m) => m.id));
    if (!pub.has(msg.replyTo.id)) {
      return { level: 'workspace_owner', roomId: msg.roomId };
    }
  }
  return { level: 'public', roomId: msg.roomId };
}

// Retain system notices in the transcript, unlike the model's publicContext.
// A missing or private ancestor makes the entire reply chain non-public.
function publicHistory(messages: ChatMessage[]) {
  const visible = new Set<string>();
  return messages.filter((m) => {
    if (m.whisperTo || (m.replyTo && !visible.has(m.replyTo.id))) return false;
    visible.add(m.id);
    return true;
  });
}

function resourceSummary({ archive, ...resource }: StoredResource) {
  return archive ? { ...resource, archiveCount: archive.length } : resource;
}

// MCP discovery and registration only need metadata. Keep project content
// (including raw, possibly expired memory) behind projectContext().
export function agentRoomSummary(room: Room | undefined) {
  if (!room) return undefined;
  const { id, name, mode, leadName, paused, seqCounter, turnLock, autoTurnsUsed, createdAt, thread } = room;
  return {
    id, name, mode, leadName, paused, seqCounter, turnLock, autoTurnsUsed, createdAt,
    thread: thread && {
      kind: thread.kind, parentId: thread.parentId, waiting: thread.waiting, finishedAt: thread.finishedAt,
    },
  };
}

function legacyArchive(r: StoredResource) {
  return !r.archive && r.uploadedBy === 'System' && r.name.startsWith('对话归档-');
}

function inferClientTypeFromName(name: string): ClientType | undefined {
  const n = name.toLowerCase();
  if (n.includes('grokbot') || (n.includes('grok') && (n.includes('bot') || n.includes('审校')))) return 'grok-bot';
  if (n.includes('grok')) return 'grok';
  if (n.includes('muse')) return 'muse';
  if (n.includes('codex') || n.includes('chatgpt') || n.includes('openai')) return 'codex';
  if (n.includes('claude')) return 'claude-code';
  if (n.includes('gemini')) return 'gemini-cli';
  if (n.includes('cursor')) return 'cursor';
  if (n.includes('antigravity')) return 'antigravity';
  return undefined;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.max(1, Math.round(cjk * 1.5 + other * 0.28));
}

export function extractMentions(content: string): string[] {
  const matches = content.matchAll(/@([\w\u4e00-\u9fa5.-]+)/g);
  const set = new Set<string>();
  for (const m of matches) {
    if (m[1]) set.add(m[1]);
  }
  return Array.from(set);
}

export class WorkspaceStore extends EventEmitter {
  private rooms: Map<string, Room> = new Map();
  private watches = new Map<string, Map<() => void, number>>();
  isListening(id: string) {
    return !!this.watches.get(id)?.size;
  }
  private notifyInbox(id: string) {
    for (const notify of this.watches.get(id)?.keys() ?? []) notify();
  }
  async pollInbox(name: string, roomId?: string, seconds = 0, signal?: AbortSignal) {
    const read = () => ({
      res: this.checkAgentInbox(name, roomId),
      teamWork: this.teamInbox(name, roomId),
    });
    const initial = read();
    if (
      !Number.isInteger(seconds) ||
      seconds <= 0 ||
      initial.res.hasWork ||
      initial.teamWork.length ||
      signal?.aborted
    )
      return initial;
    const seats = [...this.agents.values()].filter(
      (a) => !a.muted && a.name.toLowerCase() === name.toLowerCase() && (!roomId || a.roomId === roomId),
    );
    if (!seats.length) return initial;
    const ms = Math.min(seconds, 55) * 1000;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        for (const a of seats) {
          const watchers = this.watches.get(a.id);
          watchers?.delete(finish);
          if (!watchers?.size) this.watches.delete(a.id);
        }
        resolve();
      };
      const timer = setTimeout(finish, ms);
      signal?.addEventListener('abort', finish, { once: true });
      for (const a of seats) {
        if (!this.watches.has(a.id)) this.watches.set(a.id, new Map());
        this.watches.get(a.id)!.set(finish, Date.now() + ms);
      }
    });
    return signal?.aborted ? initial : read();
  }
  private teams = new Map<string, Project>();
  teamBudgetGate?: BudgetGate;
  private agents: Map<string, AgentSeat> = new Map();
  private messages: StoredMessage[] = [];
  private tasks: Map<string, RoomTask> = new Map();
  private artifacts: Map<string, Artifact> = new Map();
  private resources: Map<string, StoredResource> = new Map();
  private mapNodes: Map<string, ProjectMapNode> = new Map();
  private mapEdges: Map<string, ProjectMapEdge> = new Map();
  private waiters: Map<string, MessageWaiter> = new Map();
  private fileLocks: Map<string, FileLockInfo> = new Map();
  private persistTimer: NodeJS.Timeout | null = null;
  private readonly dataDir: string;
  private readonly stateFile: string;
  private readonly storage: SqliteWorkspaceStorage | null;
  private staleSweepTimer: NodeJS.Timeout;

  constructor(options?: { dataDir?: string; storageEngine?: 'sqlite' | 'json' }) {
    super();
    this.setMaxListeners(200);
    this.dataDir = options?.dataDir ?? resolveDefaultDataDir();
    this.stateFile = path.join(this.dataDir, 'state.json');
    const engine = resolveStorageEngine(options?.storageEngine);
    this.storage = engine === 'sqlite' ? new SqliteWorkspaceStorage({ dataDir: this.dataDir }) : null;

    this.loadFromDisk();
    if (this.rooms.size === 0) {
      this.seedDefaultRoom();
    }
    for (const room of this.rooms.values()) {
      this.ensureProjectStatusDoc(room.id);
    }
    if (this.storage) {
      this.storage.reconcileAttemptsOnBoot();
    }
    sweepMessageTrash(this.dataDir);
    // Periodic stale status sweep (mark agents offline if unseen > 10m and not waiting)
    this.staleSweepTimer = setInterval(() => this.sweepStaleAgents(), 30_000).unref();
  }

  getStorage(): SqliteWorkspaceStorage | null {
    return this.storage;
  }

  getStorageEngine(): 'sqlite' | 'json' {
    return this.storage ? 'sqlite' : 'json';
  }

  getSyncMeta(scope = 'owner'): SyncSnapshotMeta {
    if (this.storage) return this.storage.getSyncMeta(scope);
    return {
      workspaceEpoch: 'json_legacy',
      commitSeq: 0,
      scope,
      scopeSeq: 0,
      minRetainedScopeSeq: 1,
      storageEngine: 'json',
    };
  }

  listSyncEventsAfter(scope: string, afterScopeSeq: number, limit = 500) {
    if (this.storage) return this.storage.listEventsAfter(scope, afterScopeSeq, limit);
    return {
      workspaceEpoch: 'json_legacy',
      expired: true,
      minRetainedScopeSeq: 1,
      latestScopeSeq: 0,
      events: [] as SyncEventEnvelope[],
    };
  }

  private commitStorage<TResult = unknown>(batch: StorageMutationBatch): {
    replayed: boolean;
    result: TResult;
    events: SyncEventEnvelope[];
  } | null {
    if (!this.storage) {
      this.schedulePersist();
      return null;
    }
    const outcome = this.storage.commit<TResult>(batch);
    if (!outcome.replayed && outcome.events.length > 0) {
      for (const env of outcome.events) {
        this.emit('sync_event', env);
      }
    }
    return outcome;
  }

  close() {
    clearInterval(this.staleSweepTimer);
    try {
      this.flushPending();
    } catch {
      // ignore on close
    }
    this.storage?.close();
  }

  // ---- Task Attempt Exclusivity & Recovery Tracking (A2 / C1) ----
  claimTaskAttempt(input: Parameters<WorkspaceStorage['claimAttempt']>[0]): TaskAttemptRecord {
    if (!this.storage) {
      const now = Date.now();
      return {
        attemptId: input.attemptId ?? `att_${crypto.randomUUID()}`,
        taskId: input.taskId,
        roomId: input.roomId,
        seatId: input.seatId,
        step: input.step,
        status: 'claimed',
        externalCallDispatched: false,
        providerSessionId: input.providerSessionId,
        workerPid: input.workerPid,
        leaseExpiresAt: now + (input.leaseMs ?? 180_000),
        createdAt: now,
        updatedAt: now,
      };
    }
    return this.storage.claimAttempt(input);
  }

  markTaskAttemptRunning(
    attemptId: string,
    patch?: Parameters<WorkspaceStorage['markAttemptRunning']>[1],
  ): TaskAttemptRecord | undefined {
    return this.storage?.markAttemptRunning(attemptId, patch);
  }

  heartbeatTaskAttempt(attemptId: string, leaseMs: number): TaskAttemptRecord | undefined {
    return this.storage?.heartbeatAttempt(attemptId, leaseMs);
  }

  finishTaskAttempt(
    attemptId: string,
    status: Parameters<WorkspaceStorage['finishAttempt']>[1],
    detail?: Parameters<WorkspaceStorage['finishAttempt']>[2],
  ): TaskAttemptRecord | undefined {
    return this.storage?.finishAttempt(attemptId, status, detail);
  }

  resolveTaskAttempt(
    attemptId: string,
    action: 'mark_completed' | 'mark_failed' | 'cancel' | 'retry',
    options?: { summary?: string; reason?: string; markTaskDone?: boolean },
  ): { attempt: TaskAttemptRecord; teamTaskSynced: boolean; teamTaskPhase?: string } {
    const statusMap: Record<typeof action, 'completed' | 'failed' | 'cancelled'> = {
      mark_completed: 'completed',
      mark_failed: 'failed',
      cancel: 'cancelled',
      retry: 'failed',
    };
    const nextStatus = statusMap[action];
    const currentAttempt = this.getTaskAttempt(attemptId);
    if (!currentAttempt) {
      throw new Error(`Attempt not found: ${attemptId}`);
    }
    const summary = options?.summary?.trim() || undefined;
    const reason = options?.reason?.trim() || `Resolved manually (${action})`;

    let nextTeam: Project | undefined;
    let teamTaskSynced = false;
    let teamTaskPhase: string | undefined;
    const existingTeam = this.teams.get(currentAttempt.roomId);
    if (existingTeam) {
      const idx = existingTeam.tasks.findIndex((t) => t.id === currentAttempt.taskId);
      if (idx !== -1) {
        const now = Date.now();
        nextTeam = structuredClone(existingTeam);
        nextTeam.version = (nextTeam.version ?? 0) + 1;
        const task = nextTeam.tasks[idx];
        for (const r of nextTeam.runs) {
          if ((r.id === currentAttempt.attemptId || r.id === task.run) && !r.ended) {
            r.ended = now;
            r.reason = reason;
          }
        }
        task.run = undefined;
        task.received = undefined;
        task.hold = undefined;
        if (action === 'mark_completed') {
          task.offered = undefined;
          task.stop = undefined;
          task.recovery = undefined;
          task.result = summary || task.result || 'Confirmed completed after recovery';
          if (
            currentAttempt.step === 'review' ||
            currentAttempt.step === 'integrate' ||
            task.kind === 'plan' ||
            options?.markTaskDone === true ||
            (!task.preferredReviewer && task.kind !== 'code')
          ) {
            task.phase = 'done';
            task.completed = now;
          } else {
            task.phase = 'review';
            if (task.preferredReviewer && task.preferredReviewer !== currentAttempt.seatId) {
              task.offered = task.preferredReviewer;
              task.offeredAt = now;
            }
          }
        } else if (action === 'cancel') {
          task.phase = 'cancelled';
          task.offered = undefined;
          task.stop = undefined;
          task.recovery = undefined;
        } else if (action === 'mark_failed') {
          task.phase = 'blocked';
          task.offered = undefined;
          task.stop = reason;
        } else if (action === 'retry') {
          task.failures = 0;
          task.skip = [];
          task.stop = undefined;
          task.recovery = undefined;
          task.phase =
            currentAttempt.step === 'review'
              ? 'review'
              : currentAttempt.step === 'integrate'
                ? 'integrate'
                : 'ready';
          task.offered = currentAttempt.seatId;
          task.offeredAt = now;
        }
        teamTaskSynced = true;
        teamTaskPhase = task.phase;
      }
    }

    // Commit BOTH attempt status update AND team task sync in ONE atomic SQLite transaction!
    // If disk commit fails, BOTH roll back together so attempt stays active & retryable.
    this.commitStorage({
      finishAttempt: {
        attemptId,
        status: nextStatus,
        outcomeSummary: summary,
        errorReason: reason,
      },
      upsertTeams: nextTeam ? [nextTeam] : undefined,
      events: nextTeam
        ? [
            {
              eventType: 'team.updated',
              objectId: nextTeam.id,
              roomId: nextTeam.id,
              visibility: { level: 'public', roomId: nextTeam.id },
              payload: { team: nextTeam },
            },
          ]
        : undefined,
    });

    if (nextTeam) {
      this.teams.set(nextTeam.id, nextTeam);
      this.broadcast('team_updated', nextTeam);
    }
    const updatedAttempt = this.getTaskAttempt(attemptId)!;
    return { attempt: updatedAttempt, teamTaskSynced, teamTaskPhase };
  }

  getTaskAttempt(attemptId: string): TaskAttemptRecord | undefined {
    return this.storage?.getAttempt(attemptId);
  }

  listTaskAttempts(filter?: Parameters<WorkspaceStorage['listAttempts']>[0]): TaskAttemptRecord[] {
    return this.storage ? this.storage.listAttempts(filter) : [];
  }

  saveCouncilRun(run: CouncilRunRecord): CouncilRunRecord {
    if (this.storage) {
      this.storage.saveCouncilRun(run);
      this.commitStorage({
        events: [
          {
            eventType: 'council.updated',
            objectId: run.id,
            roomId: run.roomId,
            visibility: { level: 'public', roomId: run.roomId },
            payload: { run },
          },
        ],
      });
    }
    this.broadcast('council_updated', run);
    return run;
  }

  getCouncilRun(id: string): CouncilRunRecord | undefined {
    return this.storage?.getCouncilRun(id);
  }

  listCouncilRuns(roomId: string): CouncilRunRecord[] {
    return this.storage ? this.storage.listCouncilRuns(roomId) : [];
  }

  private seedDefaultRoom() {
    const now = Date.now();
    const room: Room = {
      id: 'room-main',
      name: 'AI 协同工作台项目',
      group: '我的项目',
      leadName: 'Human',
      workspacePath: '',
      description:
        '多 Agent 零 API 协作项目：直接在绑定的本地文件夹里分工协作，群聊只传文件路径与摘要。',
      mode: 'orchestrated',
      paused: false,
      turnLock: 0,
      autoTurnsUsed: 0,
      seqCounter: 0,
      createdAt: now,
    };
    this.rooms.set(room.id, room);
    this.commitStorage({
      upsertRooms: [room],
      events: [
        {
          eventType: 'room.created',
          objectId: room.id,
          roomId: room.id,
          visibility: { level: 'public', roomId: room.id },
          payload: { room },
        },
      ],
    });
  }

  private loadFromDisk() {
    try {
      let data: WorkspaceSnapshot | null = null;
      if (this.storage) {
        const loaded = this.storage.loadAll();
        if (loaded.rooms.length > 0 || loaded.messages.length > 0 || loaded.agents.length > 0) {
          data = loaded;
        }
      } else {
        const sqlitePath = path.join(this.dataDir, 'tynk.sqlite');
        const migratedMarker = this.stateFile + '.migrated';
        if (fs.existsSync(sqlitePath) || (fs.existsSync(migratedMarker) && !fs.existsSync(this.stateFile))) {
          throw new Error(
            '检测到当前数据目录已存在 SQLite 数据库或迁移标记，禁止静默切回空/过时 JSON。请先执行 "node tynk-launch.mjs --export-json"（或恢复有效备份）后再使用 TYNK_STORAGE_ENGINE=json。',
          );
        }
        if (!fs.existsSync(this.stateFile)) return;
        const raw = fs.readFileSync(this.stateFile, 'utf-8');
        data = JSON.parse(raw) as WorkspaceSnapshot;
      }
      if (!data) return;
      for (const team of data.teams ?? []) this.teams.set(team.id, team);
      for (const r of data.rooms ?? []) {
        const paths =
          Array.isArray(r.workspacePaths) && r.workspacePaths.length > 0
            ? r.workspacePaths.map((p) => p.trim()).filter(Boolean)
            : r.workspacePath?.trim()
              ? [r.workspacePath.trim()]
              : [];
        this.rooms.set(r.id, {
          ...r,
          group: r.group || '我的项目',
          leadName: r.leadName || 'Human',
          workspacePath: paths[0] ?? '',
          workspacePaths: paths,
        });
      }
      // Different projects can share one employee. Quota keys never depend on a display name after creation.
      const museIds = new Map<string, string>();
      for (const a of data.agents ?? []) {
        if (a.clientType === 'muse' && a.museQuotaId) museIds.set(a.name.toLowerCase(), a.museQuotaId);
      }
      for (const a of data.agents ?? []) {
        const resolvedType =
          a.clientType === 'custom' ? (inferClientTypeFromName(a.name) ?? 'custom') : a.clientType;
        if (resolvedType === 'muse' && !a.museQuotaId) {
          const name = a.name.toLowerCase();
          a.museQuotaId = museIds.get(name) ?? a.id;
          museIds.set(name, a.museQuotaId);
        }
        this.agents.set(a.id, {
          ...a,
          // Process handles, waiters and streams do not survive a restart.
          status: 'offline',
          clientType: resolvedType,
          everConnected: a.everConnected ?? a.messageCount > 0,
          inputTokens: a.inputTokens ?? 0,
          outputTokens: a.outputTokens ?? 0,
          quotaLimitTokens: a.quotaLimitTokens ?? 200_000,
          manualRemainingPct: a.manualRemainingPct ?? null,
        });
      }
      const rawMessages = (data.messages ?? [])
        .filter(
          (m) => !(m.senderType === 'system' && m.content.includes('欢迎来到 **AI Roundtable Hub')),
        )
        .map((m) =>
          m.senderType === 'agent' && (!m.clientType || m.clientType === 'custom')
            ? { ...m, clientType: inferClientTypeFromName(m.senderName) ?? m.clientType }
            : m,
        );
      // A previous client did not persist routing decisions. Only deliver old
      // messages to seats with an existing delivery record, never to a newly
      // selected lead / everyone at the table on upgrade.
      for (const message of rawMessages) {
        message.routedSeatIds ??= Object.keys(message.delivery ?? {});
      }
      // Keep only the latest status-change system notice per task title in each room
      const latestTaskNoticeIdx = new Map<string, number>();
      rawMessages.forEach((m, idx) => {
        if (m.senderType === 'system' && m.content.startsWith('📋 任务「')) {
          const match = m.content.match(/^📋 任务「([^」]+)」/);
          if (match) latestTaskNoticeIdx.set(`${m.roomId}:${match[1]}`, idx);
        }
      });
      this.messages = rawMessages.filter((m, idx) => {
        if (m.senderType === 'system' && m.content.startsWith('📋 任务「')) {
          const match = m.content.match(/^📋 任务「([^」]+)」/);
          if (match) return latestTaskNoticeIdx.get(`${m.roomId}:${match[1]}`) === idx;
        }
        return true;
      });
      // Backfill outputTokens for legacy messages if agent has 0 recorded tokens
      for (const a of this.agents.values()) {
        if ((a.outputTokens ?? 0) === 0 && a.messageCount > 0) {
          const msgs = this.messages.filter(
            (m) =>
              m.roomId === a.roomId &&
              m.senderType === 'agent' &&
              m.senderName.toLowerCase() === a.name.toLowerCase(),
          );
          const outSum = msgs.reduce((acc, m) => acc + estimateTokens(m.content), 0);
          a.outputTokens = outSum;
          a.inputTokens = Math.round(outSum * 1.8);
        }
      }
      for (const t of data.tasks ?? []) this.tasks.set(t.id, t);
      for (const art of data.artifacts ?? []) this.artifacts.set(art.id, art);
      for (const res of data.resources ?? []) this.resources.set(res.id, res);
      for (const node of data.mapNodes ?? []) this.mapNodes.set(node.id, node);
      for (const edge of data.mapEdges ?? []) this.mapEdges.set(edge.id, edge);
    } catch (err) {
      if (err instanceof Error && err.message.includes('TYNK_STORAGE_ENGINE=json')) throw err;
      throw new Error('无法读取已有项目，已停止启动以保护原始数据', { cause: err });
    }
  }

  private schedulePersist() {
    if (this.storage) return;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      try {
        this.flushPending();
      } catch (err) {
        console.error('[store] Persist error:', err);
      }
    }, 300);
  }

  private serialize() {
    return JSON.stringify({ ...this.getSnapshot(), resources: [...this.resources.values()] }, null, 2);
  }

  flushPending() {
    if (this.storage) return;
    if (!this.persistTimer) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = null;
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const tmp = this.stateFile + '.tmp-' + crypto.randomUUID();
    fs.writeFileSync(tmp, this.serialize(), { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(tmp, this.stateFile);
  }

  backupState(): BackupArtifact {
    const dir = path.join(this.dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const contents = this.serialize();
    const hash = crypto.createHash('sha256').update(contents).digest('hex');
    const name = 'state-' + Date.now() + '-' + hash + '.json';
    const file = path.join(dir, name);
    fs.writeFileSync(file, contents, { mode: 0o600, flag: 'wx', flush: true });
    return { file, name, bytes: Buffer.byteLength(contents), format: 'json', sha256: hash };
  }

  async backupStateAsync(): Promise<BackupArtifact> {
    if (this.storage) {
      return this.storage.backup();
    }
    return this.backupState();
  }

  private broadcast(event: string, payload: unknown) {
    this.emit('update', { event, payload, ts: Date.now() });
  }

  // Reuse the persisted receipt barrier after restart. A partial result never cancels active work.
  flushOverdueDispatches(now = Date.now()) {
    for (const m of this.messages) {
      if (!m.dispatch || m.roundupId || m.restored || now-Math.max(m.createdAt,...m.dispatch.map(r=>r.readyAt??0))<180_000) continue;
      const room=this.rooms.get(m.roomId);
      if(!room || room.paused || room.thread?.waiting || room.thread?.pausedByParent ||
         room.thread?.finishedAt || !managedMode(room.mode) || !m.requesterSeatId ||
         !this.agents.has(m.requesterSeatId) || this.agents.get(m.requesterSeatId)?.muted) continue;
      this.commitReceipt(m,m.delivery,true);
    }
  }

  private sweepStaleAgents() {
    try { this.flushOverdueDispatches(); } catch { console.warn('并行汇总暂时不可用，下轮重试'); }
    const now = Date.now();
    const changedAgents: AgentSeat[] = [];
    for (const agent of this.agents.values()) {
      const hasWaiter = Array.from(this.waiters.values()).some(
        (w) => w.roomId === agent.roomId && w.agentName.toLowerCase() === agent.name.toLowerCase(),
      );
      if (hasWaiter) {
        agent.lastSeenAt = now;
        if (agent.status !== 'waiting' && !agent.muted) {
          agent.status = 'waiting';
          changedAgents.push(agent);
        }
        continue;
      }
      if (agent.status !== 'offline' && now - agent.lastSeenAt > 10 * 60 * 1000) {
        agent.status = 'offline';
        changedAgents.push(agent);
      }
    }
    if (changedAgents.length > 0) {
      this.commitStorage({
        upsertAgents: changedAgents,
        events: changedAgents.map((a) => ({
          eventType: 'agent.upserted' as const,
          objectId: a.id,
          roomId: a.roomId,
          visibility: { level: 'public' as const, roomId: a.roomId },
          payload: { agent: a },
        })),
      });
      this.broadcast('snapshot', this.getSnapshot());
    }
  }

  hasMuseQuotaId(id: string): boolean {
    for (const a of this.agents.values()) if (a.clientType === 'muse' && a.museQuotaId === id) return true;
    return false;
  }

  getSnapshot(): WorkspaceSnapshot {
    return {
      teams: [...this.teams.values()],
      rooms: Array.from(this.rooms.values()).sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        const oa = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
        const ob = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
        if (oa !== ob) return oa - ob;
        return a.createdAt - b.createdAt;
      }),
      agents: Array.from(this.agents.values()).sort((a, b) => b.lastSeenAt - a.lastSeenAt),
      messages: this.messages,
      tasks: Array.from(this.tasks.values()).sort((a, b) => a.createdAt - b.createdAt),
      artifacts: Array.from(this.artifacts.values()).sort((a, b) => b.updatedAt - a.updatedAt),
      resources: Array.from(this.resources.values(), resourceSummary).sort((a, b) => b.createdAt - a.createdAt),
      mapNodes: Array.from(this.mapNodes.values()).sort((a, b) => a.createdAt - b.createdAt),
      mapEdges: Array.from(this.mapEdges.values()).sort((a, b) => a.createdAt - b.createdAt),
    };
  }

  getScopedSnapshot(scope = 'owner'): WorkspaceSnapshot {
    const full = this.getSnapshot();
    if (scope === 'owner') return full;
    const seatId = scope.startsWith('seat:') ? scope.slice(5) : undefined;
    const byRoom = new Map<string, StoredMessage[]>();
    for (const m of this.messages) {
      let arr = byRoom.get(m.roomId);
      if (!arr) {
        arr = [];
        byRoom.set(m.roomId, arr);
      }
      arr.push(m);
    }
    const visibleIds = new Set<string>();
    for (const roomMsgs of byRoom.values()) {
      for (const m of publicHistory(roomMsgs)) visibleIds.add(m.id);
      if (seatId) {
        for (const m of roomMsgs) {
          if (m.whisperSeatId === seatId) visibleIds.add(m.id);
        }
      }
    }
    return {
      ...full,
      messages: full.messages.filter((m) => visibleIds.has(m.id)),
    };
  }

  // Resolve at read time. Deleting or expiring a note must affect the next prompt,
  // never copy mutable memory into the immutable decision log.
  memoryNotes(roomId: string) {
    return (this.rooms.get(roomId)?.memory?.items ?? [])
      .filter(item => !item.expires || item.expires > Date.now())
      .map(({id, text, at}) => ({ id, text, at, by:'Tynk', type:'decision' as const }));
  }

  projectContext(roomId: string, includeMemory = true) {
    const room=this.rooms.get(roomId)
    const t=room?.thread;
    const context:string[]=room?.compact?['公开对话摘要 · '+room.compact.text]:[];
    if(room?.chatGoal) context.push('持续对话目标 · '+room.chatGoal);
    if (includeMemory) for (const item of this.memoryNotes(roomId)) context.push('Project memory · '+item.text);
    if(!t)return context;
    let parent = this.rooms.get(t.parentId);
    for (let i = 0; parent && i < 2; i++) {
      const source = publicContext(this.listRoomMessages(parent.id));
      for (const m of source.filter((m) => m.tags?.includes('DECISION')).slice(-4))
        context.push(parent.name + ' · 决策 ' + m.content.slice(0, 500));
      if (parent.thread?.goal) context.push(parent.name + ' · 目标 ' + parent.thread.goal.slice(0, 600));
      parent = parent.thread ? this.rooms.get(parent.thread.parentId) : undefined;
    }
    if (t.source) context.push('分叉起点 ' + t.source.slice(0, 1500));
    for (const item of t.inputs ?? []) context.push(item);
    return context;
  }

  private threadMembers(parent: Room, names?: string[]) {
    const pool = [...this.agents.values()].filter((a) => a.roomId === parent.id && !a.muted);
    if (names === undefined) return pool;
    return [...new Set(names)].map((name) => {
      const a = pool.find((s) => s.name === name);
      if (!a) throw Error('只能选择上级项目中未静音的成员');
      return a;
    });
  }

  private copySeats(room: Room, seats: AgentSeat[]) {
    const added: AgentSeat[] = [];
    for (const a of seats) {
      if (this.findAgentByName(room.id, a.name)) continue;
      const seat: AgentSeat = {
        id: 'agent-' + crypto.randomUUID(),
        roomId: room.id,
        name: a.name,
        clientType: a.clientType,
        role: a.role,
        skills: [...a.skills],
        color: a.color,
        status: 'offline',
        muted: false,
        lastSeenAt: 0,
        messageCount: 0,
        preferredModel: a.preferredModel,
        providerId: a.providerId,
        museQuotaId: a.museQuotaId,
        reportsTo: a.reportsTo,
        permissionLevel: a.permissionLevel,
        cliPermission: a.cliPermission === 'disabled' || a.cliPermission === 'read_only' ? a.cliPermission : null,
        everConnected: a.everConnected,
        quotaLimitTokens: a.quotaLimitTokens,
      };
      added.push(seat);
    }
    return added;
  }

  private inheritSeats(room: Room, seats: AgentSeat[]) {
    const added = this.copySeats(room, seats);
    this.commitStorage({
      upsertRooms: [room],
      upsertAgents: added.length ? added : undefined,
      events: [
        {
          eventType: 'room.updated',
          objectId: room.id,
          roomId: room.id,
          visibility: { level: 'public', roomId: room.id },
          payload: { room },
        },
        ...added.map((seat) => ({
          eventType: 'agent.upserted' as const,
          objectId: seat.id,
          roomId: room.id,
          visibility: { level: 'public' as const, roomId: room.id },
          payload: { agent: seat },
        })),
      ],
    });
    for (const seat of added) this.agents.set(seat.id, seat);
    this.broadcast('room_updated', room);
  }

  threadAction(roomId: string, raw: unknown, agentName?: string, workspacePath?:string) {
    const c = threadCommand.parse(raw);
    const room = this.rooms.get(roomId);
    if (!room) throw Error('项目不存在');
    const t = room.thread;
    const actor = agentName === undefined ? undefined : this.findAgentByName(roomId, agentName);
    if (
      agentName !== undefined &&
      (!actor || actor.muted || actor.clientType === 'codex' || actor.clientType === 'simulator')
    )
      throw Error('需要有效的项目 MCP 成员');
    const children = this.listRooms().filter((x) => x.thread?.parentId === roomId);
    if (c.op === 'list') {
      return {
        roomId,
        context: this.projectContext(roomId),
        decisions: publicContext(this.listRoomMessages(roomId))
          .filter((m) => m.tags?.includes('DECISION'))
          .slice(-5)
          .map((m) => m.content.slice(0, 500)),
        children: children.map((x) => ({
          roomId: x.id,
          name: x.name,
          kind: x.thread!.kind,
          paused: x.paused,
          waiting: x.thread!.waiting,
          summary: x.thread!.summary,
          members: this.threadMembers(x).map((a) => a.name),
        })),
      };
    }
    if (actor) {
      if (
        !['create', 'invite'].includes(c.op) ||
        c.kind === 'project' ||
        actor.permissionLevel === 'chat_only' ||
        room.paused ||
        (room.turnLock > 0 && room.autoTurnsUsed >= room.turnLock)
      )
        throw Error('当前成员无权执行此操作');
      if (c.op === 'create' && !c.requestId) throw Error('创建线程需要 requestId');
    }
    if (c.op === 'reopen') {
      if (!t?.finishedAt || this.rooms.get(t.parentId)?.paused)
        throw Error('请先恢复或重新打开上级项目');
      delete t.finishedAt;
      delete t.summary;
      t.autoClose = false;
      this.updateRoom(roomId, { paused: false, acceptedRevision: undefined });
      return { roomId };
    }
    if (t?.finishedAt || t?.waiting) throw Error('当前分支已完成或正在等待前置工作');
    if (c.op === 'create') {
      if (!c.name || t?.kind === 'thread') throw Error('请在项目下创建并填写名称');
      if (c.kind === 'project' && t) throw Error('子项目内可继续创建工作线程');
      const previous =
        c.requestId &&
        children.find((x) => x.thread?.requestId === c.requestId && x.thread?.by === actor?.id);
      if (previous) return { roomId: previous.id };
      if (children.some((x) => x.name === c.name)) throw Error('同级已有这个名称');
      if (actor && children.filter((x) => x.thread?.by && !x.thread.finishedAt).length >= 12)
        throw Error('请先收尾已有分支');
      if (c.layout && (actor || c.swarm)) throw Error('仅新对话可以自定义架构');
      const seats = c.layout ? layoutSeats(c.layout, this.threadMembers(room)) : this.threadMembers(room, c.members);
      if (actor && !seats.includes(actor)) seats.push(actor);
      if (c.swarm && (actor || !c.goal || c.kind === 'project' || room.paused))
        throw Error('请在可用项目中启动 Swarm 工作线程');
      if (c.goal) {
        const { p } = transition(room, seats);
        const planners = p.agents.filter((a) => (a.channel !== 'api' || a.hosted) && allowed(p, a, 'plan'));
        if (!planners.length) throw Error('启动目标至少需要一位有分工权限的成员');
        if (c.swarm) {
          const names = Object.values(c.swarm);
          if (new Set(names).size !== names.length || names.some((name) =>
            !planners.some((a) => a.name === name && allowed(p, a, 'review'))))
            throw Error('请选择不同且有协作权限的执行人、验收人和替补');
        }
      }
      const deps = [...new Set(c.dependsOn ?? [])];
      if (!deps.every((id) => children.some((x) => x.id === id)))
        throw Error('前置工作必须是已有的同级分支');
      const origin =
        !actor && c.sourceId
          ? (children.find((x) => this.messages.some((m) => m.roomId === x.id && m.id === c.sourceId)) ??
            room)
          : room;
      const from =
        c.sourceId && publicContext(this.listRoomMessages(origin.id)).find((m) => m.id === c.sourceId);
      if (c.sourceId && !from) throw Error('只能从本项目的公开消息分叉');
      const kind = c.kind ?? 'thread';
      const branch = this.createRoom({
        name: c.name,
        workspacePath,
        group: room.group,
        mode: c.layout?.mode ?? room.mode,
        turnLock: room.turnLock,
        leadName: c.layout?.leadName ?? (seats.some((a) => a.name === room.leadName) ? room.leadName : 'Human'),
        enabledSkills: room.enabledSkills ? [...room.enabledSkills] : undefined,
      });
      branch.thread = {
        parentId: room.id,
        kind,
        dependsOn: deps,
        requestId: c.requestId,
        by: actor?.id,
        sourceId: c.sourceId,
        source: from ? from.senderName + ' · ' + from.content.slice(0, 1800) : undefined,
        goal: c.goal || undefined,
        waiting: deps.length > 0,
        autoClose: !!c.goal && kind === 'thread',
      };
      if (c.swarm && room.teamLimit) {
        branch.teamLimit = room.teamLimit;
        branch.teamApi = room.teamApi;
      }
      branch.cliPermission = room.cliPermission ?? 'default';
      branch.paused = room.paused;
      if (room.paused) branch.thread.pausedByParent = true;
      this.inheritSeats(branch, seats);
      if (c.swarm) {
        // Persist the new seat IDs before waiting for any upstream branches to finish.
        const { p } = transition(branch, this.threadMembers(branch));
        const idFor = (name: string) => p.agents.find((a) => a.name === name)!.id;
        p.swarm = {
          maxRuns: c.maxRuns,
          executor: idFor(c.swarm.executor),
          reviewer: idFor(c.swarm.reviewer),
          alternate: c.swarm.alternate ? idFor(c.swarm.alternate) : undefined,
        };
        this.commitStorage({
          upsertRooms: [branch],
          upsertTeams: [p],
          events: [
            {
              eventType: 'team.updated',
              objectId: branch.id,
              roomId: branch.id,
              visibility: { level: 'public', roomId: branch.id },
              payload: { team: p },
            },
          ],
        });
        this.teams.set(branch.id, p);
        this.broadcast('team_updated', p);
      }
      if (from)
        this.sendMessage({
          roomId: branch.id,
          senderName: 'Tynk',
          senderType: 'system',
          content: '从「' + origin.name + '」分叉\n' + branch.thread.source,
          workflowReceipt: true,
        });
      this.advanceThread(branch);
      return { roomId: branch.id };
    }
    if (!t) throw Error('此操作仅适用于分支');
    if (c.op === 'invite') {
      if (!c.members?.length) throw Error('请选择成员');
      this.inheritSeats(room, this.threadMembers(this.rooms.get(t.parentId)!, c.members));
    } else if (c.op === 'complete') {
      this.finishThread(room, c.summary);
    } else if (c.op === 'promote') {
      if (this.rooms.get(t.parentId)?.thread) throw Error('只能升级主项目下的线程');
      const candidateRoom: Room = { ...room, thread: { ...t, kind: 'project', autoClose: false } };
      this.commitStorage({
        upsertRooms: [candidateRoom],
        events: [
          {
            eventType: 'room.updated',
            objectId: room.id,
            roomId: room.id,
            visibility: { level: 'public', roomId: room.id },
            payload: { room: candidateRoom },
          },
        ],
      });
      t.kind = 'project';
      t.autoClose = false;
      this.broadcast('room_updated', room);
    }
    return { roomId };
  }

  private advanceThread(room: Room) {
    const t = room.thread;
    if (!t || t.finishedAt || room.paused) return;
    if (t.waiting) {
      const deps = t.dependsOn.map((id) => this.rooms.get(id));
      if (deps.some((r) => !r?.thread?.finishedAt)) return;
      const nextInputs = deps.map((r) => r!.name + ' · ' + r!.thread!.summary?.slice(0, 700));
      const candidateRoom: Room = { ...room, thread: { ...t, inputs: nextInputs, waiting: false } };
      this.commitStorage({
        upsertRooms: [candidateRoom],
        events: [
          {
            eventType: 'room.updated',
            objectId: room.id,
            roomId: room.id,
            visibility: { level: 'public', roomId: room.id },
            payload: { room: candidateRoom },
          },
        ],
      });
      t.inputs = nextInputs;
      t.waiting = false;
      this.broadcast('room_updated', room);
    }
    if (t.goal && !t.started) {
      const candidateStarted: Room = { ...room, thread: { ...t, started: true } };
      this.commitStorage({
        upsertRooms: [candidateStarted],
        events: [
          {
            eventType: 'room.updated',
            objectId: room.id,
            roomId: room.id,
            visibility: { level: 'public', roomId: room.id },
            payload: { room: candidateStarted },
          },
        ],
      });
      t.started = true;
      try {
        this.teamAction(room.id, { op: 'goal', text: t.goal });
      } catch (e) {
        const candidateReverted: Room = { ...room, thread: { ...t, started: false } };
        try {
          this.commitStorage({
            upsertRooms: [candidateReverted],
            events: [
              {
                eventType: 'room.updated',
                objectId: room.id,
                roomId: room.id,
                visibility: { level: 'public', roomId: room.id },
                payload: { room: candidateReverted },
              },
            ],
          });
          t.started = false;
        } catch {
          // ignore secondary rollback storage failure
        }
        throw e;
      }
    }
    // A cross-project listener may have started before this seat existed.
    for (const a of this.threadMembers(room)) {
      for (const seat of this.agents.values())
        if (seat.name === a.name && seat.roomId === t.parentId) this.notifyInbox(seat.id);
    }
  }

  private finishThread(room: Room, summary?: string) {
    const t = room.thread!;
    const tasks = this.teams.get(room.id)?.tasks ?? [];
    if (
      tasks.some((x) => !['done', 'cancelled'].includes(x.phase)) ||
      this.listTasks(room.id).some((x) => x.status !== 'done') ||
      this.listRooms().some((x) => x.thread?.parentId === room.id && !x.thread.finishedAt) ||
      [...this.agents.values()].some((a) => a.roomId === room.id && a.status === 'working')
    )
      throw Error('请先处理未完成的任务或分支');
    const accepted = tasks
      .filter((x) => x.phase === 'done' && x.kind !== 'plan')
      .map((x) => x.title + ' · ' + (x.result ?? '已验收'));
    const reports = this.listRooms()
      .filter((x) => x.thread?.parentId === room.id && x.thread.summary)
      .map((x) => x.name + ' · ' + x.thread!.summary);
    const result = summary || [...accepted, ...reports].join('\n').slice(0, 3000);
    if (!result) throw Error('请填写要交付给上级项目的结论');
    t.finishedAt = Date.now();
    t.summary = result;
    this.updateRoom(room.id, { paused: true });
    const msg = this.sendMessage({
      roomId: t.parentId,
      senderType: 'system',
      senderName: 'Tynk',
      tags: ['RESULT'],
      content: '「' + room.name + '」已完成\n' + result,
    });
    this.addMapNode({
      roomId: t.parentId,
      type: 'deliverable',
      summary: room.name,
      createdBy: 'Tynk',
      messageSeq: msg.seq,
      autoGenerated: true,
      movePointer: false,
    });
    for (const next of this.rooms.values())
      if (next.thread?.waiting && next.thread.dependsOn.includes(room.id)) this.advanceThread(next);
  }

  getTeam(roomId: string) {
    return this.teams.get(roomId);
  }

  saveTeam(roomId: string, nextTeam: Project): Project {
    const room = this.rooms.get(roomId);
    if (!room) throw Error('项目不存在');
    const saved: Project = { ...nextTeam, id: roomId, version: (nextTeam.version ?? 0) + 1 };
    this.commitStorage({
      upsertTeams: [saved],
      events: [
        {
          eventType: 'team.updated',
          objectId: saved.id,
          roomId: saved.id,
          visibility: { level: 'public', roomId: saved.id },
          payload: { team: saved },
        },
      ],
    });
    this.teams.set(roomId, saved);
    this.broadcast('team_updated', saved);
    return saved;
  }

  teamAction(roomId: string, raw?: unknown, member?: string, internal?: {
    runner?: boolean;
    finishAttempt?: StorageMutationBatch['finishAttempt'];
    bindGoal?: (taskId: string) => string;
  }) {
    const room = this.rooms.get(roomId);
    if (!room) throw Error('项目不存在');
    if (raw && (room.thread?.waiting || room.thread?.finishedAt)) throw Error('分支未开放');
    const seats = [...this.agents.values()].filter((s) => s.roomId === roomId);
    const old = this.teams.get(roomId);
    const action = raw as {op?:string;task?:string;revision?:number;files?:Record<string,string>;verification?:string} | undefined
    if (old && action?.op === 'accept_goal') {
      const gate = old.tasks.find(t=>t.id===action.task && t.finalGate && t.phase==='approval' && t.revision===action.revision)
      const changed = gate && old.tasks.find(t=>gate.requires.includes(t.id) && changedFiles(room.workspacePath,t.files).length)
      if (changed) {
        this.teamAction(roomId,{op:'return_goal',task:gate.id,revision:gate.revision,dependency:changed.id,
          text:'实际文件已变化，原验证失效。请重新核对本次修改和下游依赖。'})
        throw Error('文件已变化，已退回复验')
      }
    }
    const { p, value } = transition(room, seats, old, raw, member, (id) =>
      Math.max(0, ...(this.watches.get(id)?.values() ?? [])),
      this.teamBudgetGate, internal?.runner,
    );
    if (internal?.runner && action?.op === 'submit' && action.files) {
      const item=p.tasks.find(t=>t.id===action.task && t.worker===member && t.kind==='code')
      if(item && item.revision !== old?.tasks.find(t=>t.id===item.id)?.revision){
        item.files=action.files
        item.verification=action.verification
      }
    }
    if (!member && typeof raw === 'object' && raw && 'op' in raw && raw.op === 'goal') {
      if (internal?.bindGoal) {
        const goal = p.tasks.find(t => t.id === value && t.kind === 'plan');
        if (!goal) throw new Error('Missing team goal');
        // The new goal cannot become visible or runnable before its budget exists.
        goal.teamBudgetId = internal.bindGoal(goal.id);
        goal.offered = undefined;
      }
      // Copy only explicit public decisions. Never attach a room transcript or private thread.
      const existing = new Set(p.notes.map((n) => n.id));
      const decisions = publicContext(this.listRoomMessages(roomId)).filter(m=>m.seq>(room.compact?.seq??0))
        .filter((m) => m.tags?.includes('DECISION'))
        .slice(-5);
      for (const text of this.projectContext(roomId, false))
        if (!p.notes.some((n) => n.type === 'decision' && n.text === text))
          p.notes.push({ id: crypto.randomUUID(), by: 'Tynk', type: 'decision', text, at: Date.now() });
      for (const m of decisions)
        if (!existing.has(m.id))
          p.notes.push({
            id: m.id,
            by: m.senderName,
            type: 'decision',
            text: m.content.slice(0, 900),
            at: m.createdAt,
          });
    }
    if (old && JSON.stringify(old) === JSON.stringify(p)) return value;
    p.version++;
    this.commitStorage({
      finishAttempt: internal?.finishAttempt,
      upsertTeams: [p],
      events: [
        {
          eventType: 'team.updated',
          objectId: p.id,
          roomId: p.id,
          visibility: { level: 'public', roomId: p.id },
          payload: { team: p },
        },
      ],
    });
    this.teams.set(roomId, p);
    const additions = p.notes.slice(old?.notes.length ?? 0);
    for (const n of additions) {
      if (n.type === 'goal' || n.type === 'result') {
        if (n.type === 'goal' && !old && room.thread?.by) {
          const name = this.agents.get(room.thread.by)?.name ?? '成员';
          this.sendMessage({
            roomId,
            senderName: 'Tynk',
            senderType: 'system',
            content: name + ' 发起目标 · ' + n.text,
            workflowReceipt: true,
            tags: ['TODO'],
          });
          continue;
        }
        const seat = seats.find((s) => s.id === n.by);
        this.sendMessage({
          roomId,
          senderName: seat?.name ?? '我',
          senderType: seat ? 'agent' : 'human',
          content: n.text,
          workflowReceipt: true,
          tags: [seat ? 'RESULT' : 'TODO'],
        });
      }
    }
    for (const task of p.tasks) {
      const prev = old?.tasks.find((t) => t.id === task.id);
      if (task.offered && task.offered !== prev?.offered) {
        const target = seats.find((s) => s.id === task.offered);
        if (target) {
          this.notifyInbox(target.id);
          this.wakeWaiters(roomId, 'task_assigned', target.name);
        }
      }
      if (task.phase === 'done' && task.kind !== 'plan' && prev?.phase !== 'done') {
        this.addMapNode({
          roomId,
          type: 'deliverable',
          summary: task.title,
          taskId: task.id,
          createdBy: seats.find((s) => s.id === task.worker)?.name ?? '团队',
          autoGenerated: true,
          movePointer: false,
          messageSeq: additions.some((n) => n.type === 'result' && n.task === task.id)
            ? room.seqCounter
            : undefined,
        });
      }
    }
    this.broadcast('team_updated', p);
    if (
      room.thread?.autoClose &&
      !room.thread.finishedAt &&
      !room.paused &&
      p.tasks.some((t) => t.kind !== 'plan') &&
      p.tasks.every((t) => t.phase === 'done') &&
      this.listTasks(room.id).every((x) => x.status === 'done') &&
      !seats.some((s) => s.status === 'working')
    )
      this.finishThread(room);
    return value;
  }

  teamInbox(agentName: string, roomId?: string) {
    return [...this.teams.values()].flatMap((team) => {
      if (roomId && team.id !== roomId) return [];
      const seat = this.findAgentByName(team.id, agentName);
      if (!seat || seat.muted || seat.clientType === 'codex') return [];
      if (!team.paused && team.tasks.some((t) => t.offered === seat.id && !t.received)) {
        const receivedAt = Date.now();
        const candidateTeam: Project = {
          ...team,
          version: team.version + 1,
          tasks: team.tasks.map((t) => (t.offered === seat.id ? { ...t, received: t.received ?? receivedAt } : t)),
        };
        this.commitStorage({
          upsertTeams: [candidateTeam],
          events: [
            {
              eventType: 'team.updated',
              objectId: candidateTeam.id,
              roomId: candidateTeam.id,
              visibility: { level: 'public', roomId: candidateTeam.id },
              payload: { team: candidateTeam },
            },
          ],
        });
        this.teams.set(team.id, candidateTeam);
        this.broadcast('team_updated', candidateTeam);
        const box = currentInbox(candidateTeam, seat.id);
        if (box) box.decisions.push(...this.memoryNotes(candidateTeam.id));
        return box ? [{ ...box, roomId: candidateTeam.id }] : [];
      }
      const box = currentInbox(team, seat.id);
      if (box) box.decisions.push(...this.memoryNotes(team.id));
      return box ? [{ ...box, roomId: team.id }] : [];
    });
  }

  getRoom(roomId: string): Room | undefined {
    return this.rooms.get(roomId);
  }

  listRooms(): Room[] {
    return Array.from(this.rooms.values()).sort((a, b) => a.createdAt - b.createdAt);
  }

  createDraft(input: Parameters<WorkspaceStore['createRoom']>[0], raw: unknown) {
    const layout = draftLayout.parse(raw);
    const seats = layoutSeats(layout, [...this.agents.values()]).map(a => ({
      ...a, permissionLevel: input.workspacePath ? a.permissionLevel : 'chat_only' as const,
    }));
    return this.createRoom({...input, mode:layout.mode, leadName:layout.leadName}, seats);
  }

  createRoom(input: {
    name: string;
    group?: string;
    leadName?: string;
    workspacePath?: string;
    description?: string;
    mode?: CollaborationMode;
    turnLock?: number;
    enabledSkills?: string[];
  }, initialSeats: AgentSeat[] = []): Room {
    const id = `room-${crypto.randomUUID().slice(0, 8)}`;
    const cleanedSkills = Array.isArray(input.enabledSkills)
      ? Array.from(new Set(input.enabledSkills.map((s) => String(s).trim()).filter(Boolean)))
      : undefined;
    const room: Room = {
      id,
      name: input.name.trim() || '未命名项目',
      group: input.group?.trim() || '我的项目',
      leadName: input.leadName?.trim() || 'Human',
      workspacePath: input.workspacePath?.trim() || '',
      description: input.description?.trim() || '',
      mode: input.mode ?? 'orchestrated',
      paused: false,
      turnLock: input.turnLock ?? 0,
      autoTurnsUsed: 0,
      seqCounter: 0,
      createdAt: Date.now(),
      ...(cleanedSkills && cleanedSkills.length > 0 ? { enabledSkills: cleanedSkills } : {}),
    };
    const added = this.copySeats(room, initialSeats);
    const pool = [...this.agents.values()].filter(a => a.roomId === '__pool__' &&
      added.some(b => a.clientType === b.clientType && a.name.toLowerCase() === b.name.toLowerCase()));
    this.commitStorage({
      upsertAgents: added.length ? added : undefined,
      deleteAgentIds: pool.length ? pool.map(a => a.id) : undefined,
      upsertRooms: [room],
      events: [
        {
          eventType: 'room.created',
          objectId: room.id,
          roomId: room.id,
          visibility: { level: 'public', roomId: room.id },
          payload: { room },
        },
        ...added.map(seat => ({
          eventType:'agent.upserted' as const, objectId:seat.id, roomId:id,
          visibility:{level:'public' as const,roomId:id}, payload:{agent:seat}
        })),
        ...pool.map(a => ({
          eventType:'agent.deleted' as const, objectId:a.id,
          visibility:{level:'public' as const}, payload:{agentId:a.id}
        })),
      ],
    });
    for(const seat of added) this.agents.set(seat.id,seat);
    for(const a of pool) this.agents.delete(a.id);
    this.rooms.set(room.id, room);
    this.ensureProjectStatusDoc(room.id);
    if(added.length) this.broadcast('snapshot', this.getSnapshot());
    else this.broadcast('room_created', room);
    return room;
  }

  updateRoom(
    roomId: string,
    patch: Partial<
      Pick<
        Room,
        | 'codexFast' | 'codexEffort' | 'compact' | 'memory' | 'acceptedRevision' | 'diffAnnotations' | 'landing'
        | 'name'
        | 'description'
        | 'leadName'
        | 'workspacePath'
        | 'workspacePaths'
        | 'mode'
        | 'paused'
        | 'pinned'
        | 'turnLock'
        | 'autoTurnsUsed'
        | 'teamLimit'
        | 'teamApi'
        | 'cloudWork'
        | 'cliPermission'
        | 'leadAccountability'
        | 'chatGoal'
        | 'enabledSkills'
        | 'projectPhase'
      >
    >,
  ): Room {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const wasPaused = room.paused;
    if (patch.paused === false && (room.thread?.finishedAt || room.thread?.pausedByParent))
      throw Error('请先恢复上级项目或重新打开分支');
    const previousRoot = room.workspacePath;
    const candidateRoom: Room = { ...room, ...patch };
    if (patch.mode !== undefined || patch.leadName !== undefined) {
      const saved = { ...room.modeLeads, [room.mode]: room.leadName };
      const mode = candidateRoom.mode;
      candidateRoom.leadName = patch.leadName?.trim() || saved[mode] || room.leadName || 'Human';
      candidateRoom.modeLeads = { ...saved, [mode]: candidateRoom.leadName };
      if (mode === 'pipeline' && patch.leadName !== undefined) delete candidateRoom.pipelineContactId;
    }
    if (patch.enabledSkills !== undefined) {
      candidateRoom.enabledSkills = Array.isArray(patch.enabledSkills)
        ? Array.from(new Set(patch.enabledSkills.map((s) => String(s).trim()).filter(Boolean)))
        : [];
    }
    if (patch.workspacePaths !== undefined) {
      const cleaned = Array.from(new Set(patch.workspacePaths.map((p) => p.trim()).filter(Boolean)));
      candidateRoom.workspacePaths = cleaned;
      candidateRoom.workspacePath = cleaned[0] ?? '';
    } else if (patch.workspacePath !== undefined) {
      const primary = patch.workspacePath.trim();
      const rest = (candidateRoom.workspacePaths ?? []).slice(1).filter((p) => p !== primary);
      candidateRoom.workspacePaths = primary ? [primary, ...rest] : rest;
      candidateRoom.workspacePath = candidateRoom.workspacePaths[0] ?? '';
    }
    const candidateById = new Map<string, { live: Room; candidate: Room }>();
    candidateById.set(room.id, { live: room, candidate: candidateRoom });

    if (candidateRoom.workspacePath !== previousRoot) {
      candidateRoom.cloudWork = false;
      delete candidateRoom.acceptedRevision;
      delete candidateRoom.diffAnnotations;
      for (const child of this.rooms.values()) {
        if (child.thread?.parentId === roomId) {
          const candidateChild: Room = { ...child };
          delete candidateChild.acceptedRevision;
          delete candidateChild.diffAnnotations;
          candidateById.set(child.id, { live: child, candidate: candidateChild });
        }
      }
    }

    // Atomically collect ALL cascading descendant pause/resume mutations BEFORE committing!
    const pausedRoomIds: string[] = [];
    const resumedRoomIds: string[] = [];
    if (wasPaused !== candidateRoom.paused) {
      if (candidateRoom.paused) pausedRoomIds.push(room.id);
      else resumedRoomIds.push(room.id);

      const queue: string[] = [room.id];
      const visited = new Set<string>([room.id]);
      while (queue.length > 0) {
        const parentId = queue.shift()!;
        for (const child of this.rooms.values()) {
          if (visited.has(child.id)) continue;
          const thread = child.thread;
          if (!thread || thread.parentId !== parentId || thread.finishedAt) continue;
          const existingPair = candidateById.get(child.id);
          const baseChild = existingPair ? existingPair.candidate : { ...child };
          if (candidateRoom.paused && !baseChild.paused) {
            const nextThread = { ...thread, pausedByParent: true };
            candidateById.set(child.id, {
              live: child,
              candidate: { ...baseChild, paused: true, thread: nextThread },
            });
            pausedRoomIds.push(child.id);
            visited.add(child.id);
            queue.push(child.id);
          } else if (!candidateRoom.paused && thread.pausedByParent) {
            const nextThread = { ...thread };
            delete nextThread.pausedByParent;
            candidateById.set(child.id, {
              live: child,
              candidate: { ...baseChild, paused: false, thread: nextThread },
            });
            resumedRoomIds.push(child.id);
            visited.add(child.id);
            queue.push(child.id);
          }
        }
      }
    }

    // Compute any affected team transitions BEFORE commit so rooms + teams commit atomically together.
    const updatedTeams: Project[] = [];
    for (const { candidate } of candidateById.values()) {
      const oldTeam = this.teams.get(candidate.id);
      if (!oldTeam) continue;
      const seats = [...this.agents.values()].filter((s) => s.roomId === candidate.id);
      const { p } = transition(candidate, seats, oldTeam, undefined, undefined, (id) =>
        Math.max(0, ...(this.watches.get(id)?.values() ?? [])),
        this.teamBudgetGate,
      );
      if (JSON.stringify(oldTeam) !== JSON.stringify(p)) {
        p.version++;
        updatedTeams.push(p);
      }
    }

    const upsertRooms = Array.from(candidateById.values()).map((entry) => entry.candidate);
    this.commitStorage({
      upsertRooms,
      upsertTeams: updatedTeams.length ? updatedTeams : undefined,
      events: [
        ...upsertRooms.map((r) => ({
          eventType: 'room.updated' as const,
          objectId: r.id,
          roomId: r.id,
          visibility: { level: 'public' as const, roomId: r.id },
          payload: { room: r },
        })),
        ...updatedTeams.map((p) => ({
          eventType: 'team.updated' as const,
          objectId: p.id,
          roomId: p.id,
          visibility: { level: 'public' as const, roomId: p.id },
          payload: { team: p },
        })),
      ],
    });

    // Commit succeeded -> apply ALL candidate room & team states to live memory.
    for (const { live, candidate } of candidateById.values()) {
      for (const key of Object.keys(live) as Array<keyof Room>) {
        if (!(key in candidate)) delete live[key];
      }
      Object.assign(live, candidate);
    }
    for (const p of updatedTeams) {
      this.teams.set(p.id, p);
      this.broadcast('team_updated', p);
    }
    for (const { live } of candidateById.values()) {
      this.broadcast('room_updated', live);
    }
    for (const id of pausedRoomIds) {
      // Immediately wake all waiters with paused=true (Human Emergency Stop!)
      this.wakeWaiters(id, 'paused');
    }
    for (const id of resumedRoomIds) {
      const resumedRoom = this.rooms.get(id);
      if (resumedRoom && !resumedRoom.paused) this.advanceThread(resumedRoom);
    }
    return room;
  }

  reorderRooms(roomIds: string[]): void {
    const pairs: Array<{ live: Room; candidate: Room }> = [];
    roomIds.forEach((id, idx) => {
      const room = this.rooms.get(id);
      if (room) {
        pairs.push({ live: room, candidate: { ...room, sortOrder: idx } });
      }
    });
    this.commitStorage({
      upsertRooms: pairs.map((p) => p.candidate),
      events: [
        {
          eventType: 'rooms.reordered',
          objectId: 'rooms',
          visibility: { level: 'public' },
          payload: { roomIds },
        },
      ],
    });
    for (const { live, candidate } of pairs) live.sortOrder = candidate.sortOrder;
    this.broadcast('snapshot', this.getSnapshot());
  }

  deleteRoom(roomId: string): boolean {
    if (!this.rooms.has(roomId)) return false;
    if (
      this.listRooms().some((x) => x.thread?.parentId === roomId || x.thread?.dependsOn.includes(roomId))
    )
      throw Error('项目含有子分支或正被其他分支依赖，请先处理相关分支');
    if (this.rooms.size <= 1) {
      throw new Error('至少保留一个项目房间');
    }
    const delAgentIds = Array.from(this.agents.values()).filter((a) => a.roomId === roomId).map((a) => a.id);
    const delMessageIds = this.messages.filter((m) => m.roomId === roomId).map((m) => m.id);
    const delTaskIds = Array.from(this.tasks.values()).filter((t) => t.roomId === roomId).map((t) => t.id);
    const delArtifactIds = Array.from(this.artifacts.values()).filter((a) => a.roomId === roomId).map((a) => a.id);
    const delResourceIds = Array.from(this.resources.values()).filter((r) => r.roomId === roomId).map((r) => r.id);
    const delNodeIds = Array.from(this.mapNodes.values()).filter((n) => n.roomId === roomId).map((n) => n.id);
    const delEdgeIds = Array.from(this.mapEdges.values()).filter((e) => e.roomId === roomId).map((e) => e.id);

    this.commitStorage({
      deleteRoomIds: [roomId],
      deleteTeamIds: [roomId],
      deleteAgentIds: delAgentIds,
      deleteMessageIds: delMessageIds,
      deleteTaskIds: delTaskIds,
      deleteArtifactIds: delArtifactIds,
      deleteResourceIds: delResourceIds,
      deleteMapNodeIds: delNodeIds,
      deleteMapEdgeIds: delEdgeIds,
      purgeEventRoomIds: [roomId],
      events: [
        {
          eventType: 'room.deleted',
          objectId: roomId,
          roomId,
          visibility: { level: 'public' },
          payload: { roomId },
        },
      ],
    });

    removeRoomTrash(roomId, this.dataDir);
    this.wakeWaiters(roomId, 'paused');
    this.rooms.delete(roomId);
    this.teams.delete(roomId);
    for (const id of delAgentIds) this.agents.delete(id);
    this.messages = this.messages.filter((m) => m.roomId !== roomId);
    for (const id of delTaskIds) this.tasks.delete(id);
    for (const id of delArtifactIds) this.artifacts.delete(id);
    for (const id of delResourceIds) this.resources.delete(id);
    for (const id of delNodeIds) this.mapNodes.delete(id);
    for (const id of delEdgeIds) this.mapEdges.delete(id);
    this.broadcast('room_deleted', { roomId });
    return true;
  }

  registerAgent(input: {
    name: string;
    clientType?: ClientType;
    role?: string;
    skills?: string[];
    roomId?: string;
    initialStatus?: 'online' | 'offline';
    permissionLevel?: PermissionLevel;
    wakeWebhookUrl?: string;
    preferredModel?: string;
    providerId?: string;
  }): AgentSeat {
    const roomId =
      input.roomId === '__pool__'
        ? '__pool__'
        : input.roomId && this.rooms.has(input.roomId)
          ? input.roomId
          : (this.listRooms()[0]?.id ?? 'room-main');
    const normalized = input.name.trim();
    if (!normalized) throw new Error('Agent name is required');

    const existing = Array.from(this.agents.values()).find(
      (a) => a.roomId === roomId && a.name.toLowerCase() === normalized.toLowerCase(),
    );
    const inferred = inferClientTypeFromName(normalized);
    const clientType: ClientType =
      (input.clientType && input.clientType !== 'custom' ? input.clientType : undefined) ??
      (existing?.clientType && existing.clientType !== 'custom' ? existing.clientType : undefined) ??
      inferred ??
      'custom';
    const now = Date.now();

    const museQuotaId = clientType === 'muse'
      ? existing?.museQuotaId ?? Array.from(this.agents.values()).find(
          a => a.clientType === 'muse' && a.name.toLowerCase() === normalized.toLowerCase()
        )?.museQuotaId ?? crypto.randomUUID()
      : undefined;
    if (existing) {
      const candidate: AgentSeat = {
        ...existing,
        clientType,
        museQuotaId,
        role: input.role || existing.role,
        skills: input.skills && input.skills.length > 0 ? input.skills : existing.skills,
        permissionLevel: input.permissionLevel ?? existing.permissionLevel,
        preferredModel: input.preferredModel !== undefined ? input.preferredModel : existing.preferredModel,
        providerId: input.providerId !== undefined ? input.providerId : existing.providerId,
        color: CLIENT_COLORS[clientType] ?? existing.color,
        ...(input.initialStatus !== 'offline'
          ? {
              status: existing.muted ? 'muted' : 'online',
              lastSeenAt: now,
              cliIssue: null,
              everConnected: true,
            }
          : {}),
      };
      this.commitStorage({
        upsertAgents: [candidate],
        events: [
          {
            eventType: 'agent.upserted',
            objectId: candidate.id,
            roomId: candidate.roomId,
            visibility: { level: 'public', roomId: candidate.roomId },
            payload: { agent: candidate },
          },
        ],
      });
      Object.assign(existing, candidate);
      this.broadcast('agent_updated', existing);
      return existing;
    }

    const peerSame = Array.from(this.agents.values()).find(
      (a) => a.name.toLowerCase() === normalized.toLowerCase() && a.clientType === clientType,
    );

    const agent: AgentSeat = {
      id: `agent-${crypto.randomUUID().slice(0, 8)}`,
      name: normalized,
      clientType,
      role: input.role?.trim() || '',
      skills: input.skills ?? [],
      color: CLIENT_COLORS[clientType] ?? '#64748b',
      status: input.initialStatus ?? 'online',
      roomId,
      muted: false,
      lastSeenAt: input.initialStatus === 'offline' ? 0 : now,
      messageCount: 0,
      everConnected: input.initialStatus !== 'offline' || Boolean(peerSame?.everConnected),
      inputTokens: 0,
      outputTokens: 0,
      quotaLimitTokens: peerSame?.quotaLimitTokens ?? 200_000,
      manualRemainingPct: peerSame?.manualRemainingPct ?? null,
      museQuotaId,
      permissionLevel: input.permissionLevel ?? peerSame?.permissionLevel ?? 'full',
      wakeWebhookUrl: input.wakeWebhookUrl ?? peerSame?.wakeWebhookUrl,
      preferredModel: input.preferredModel ?? peerSame?.preferredModel,
      providerId: input.providerId ?? peerSame?.providerId,
    };
    // If joining a real project, clean up any redundant __pool__ placeholder for the same employee
    const removedPoolIds: string[] = [];
    if (roomId !== '__pool__') {
      for (const [id, a] of this.agents.entries()) {
        if (
          id !== agent.id &&
          a.roomId === '__pool__' &&
          a.clientType === clientType &&
          a.name.toLowerCase() === normalized.toLowerCase()
        ) {
          removedPoolIds.push(id);
        }
      }
    }
    this.commitStorage({
      upsertAgents: [agent],
      deleteAgentIds: removedPoolIds.length ? removedPoolIds : undefined,
      events: [
        {
          eventType: 'agent.upserted',
          objectId: agent.id,
          roomId: agent.roomId,
          visibility: { level: 'public', roomId: agent.roomId },
          payload: { agent },
        },
        ...removedPoolIds.map((id) => ({
          eventType: 'agent.deleted' as const,
          objectId: id,
          visibility: { level: 'public' as const },
          payload: { agentId: id },
        })),
      ],
    });
    this.agents.set(agent.id, agent);
    for (const id of removedPoolIds) this.agents.delete(id);
    this.broadcast(removedPoolIds.length ? 'snapshot' : 'agent_updated', removedPoolIds.length ? this.getSnapshot() : agent);
    return agent;
  }

  assertAgentPermission(
    roomId: string,
    agentName: string | undefined,
    required: PermissionLevel,
    toolName: string,
  ): void {
    if (!agentName) return;
    const lower = agentName.trim().toLowerCase();
    if (!lower || lower === 'human' || lower === 'system') return;
    const agent = this.findAgentByName(roomId, agentName);
    if (!agent) return;
    const res = checkAgentPermission(agent.permissionLevel, required, toolName, agent.name);
    if (!res.allowed) {
      throw new Error(res.error);
    }
  }

  // The sidebar represents one employee across project seats. Muse account IDs
  // also let us reconcile seats left with different names by older clients.
  renameEmployee(id: string, raw: string, global: boolean) {
    const source = this.agents.get(id);
    const name = raw.trim();
    if (!source || !name) throw Error('成员不存在或名字为空');
    const all = [...this.agents.values()];
    const bound = source.clientType === 'muse' && source.providerId;
    const seats = all.filter(a => a.clientType === source.clientType && (bound
      ? a.providerId === bound
      : global ? a.name.toLowerCase() === source.name.toLowerCase() : a.id === id));
    const ids = new Set(seats.map(a=>a.id));
    const rooms = new Set(seats.map(a=>a.roomId));
    const lower = name.toLowerCase();
    if (rooms.size !== seats.length || all.some(a => !ids.has(a.id) &&
        a.name.toLowerCase() === lower && (rooms.has(a.roomId) ||
          ((global || bound) && a.clientType === source.clientType))))
      throw Error('已有同名成员，请换一个名字。');
    if (seats.every(a=>a.name===name)) return source;
    if (seats.some(a=>a.status==='working')) throw Error('该成员正在执行任务，请完成后再改名。');
    const agents = new Map(seats.map(a=>[a.id,{...a,name}]));
    const projects: Room[] = [];
    const tasks: RoomTask[] = [];
    const teams: NonNullable<WorkspaceSnapshot['teams']> = [];
    for (const seat of seats) {
      const room = this.rooms.get(seat.roomId);
      if (!room) continue;
      // Repair dangling references in projects where only the seat was renamed.
      const aliases = new Set(seats.map(a=>a.name.toLowerCase()));
      for (const other of all) if (other.roomId===room.id && other.id!==seat.id)
        aliases.delete(other.name.toLowerCase());
      const matches = (s?: string) => !!s && aliases.has(s.toLowerCase()) && s!==name;
      const next = {...room, modeLeads: {...room.modeLeads}};
      if (matches(room.leadName)) next.leadName = name;
      for (const k of Object.keys(next.modeLeads) as Array<keyof typeof next.modeLeads>)
        if (matches(next.modeLeads[k])) next.modeLeads[k] = name;
      projects.push(next);
      for (const a of all) if (a.roomId===room.id && a.id!==seat.id && matches(a.reportsTo))
        agents.set(a.id,{...a,reportsTo:name});
      for (const t of this.tasks.values()) if (t.roomId===room.id && (matches(t.assignee)||matches(t.reviewer)))
        tasks.push({...t,assignee:matches(t.assignee)?name:t.assignee, reviewer:matches(t.reviewer)?name:t.reviewer});
      const team = this.teams.get(room.id);
      if (team?.agents.some(a=>a.id===seat.id))
        teams.push({...team,version:team.version+1,agents:team.agents.map(a=>a.id===seat.id?{...a,name}:a)});
    }
    const events: NonNullable<StorageMutationBatch['events']> = [];
    const visibility = (roomId:string) => ({level:'public' as const,roomId});
    for (const agent of agents.values()) events.push({eventType:'agent.upserted',objectId:agent.id,roomId:agent.roomId,visibility:visibility(agent.roomId),payload:{agent}});
    for (const room of projects) events.push({eventType:'room.updated',objectId:room.id,roomId:room.id,visibility:visibility(room.id),payload:{room}});
    for (const task of tasks) events.push({eventType:'task.upserted',objectId:task.id,roomId:task.roomId,visibility:visibility(task.roomId),payload:{task}});
    for (const team of teams) events.push({eventType:'team.updated',objectId:team.id,roomId:team.id,visibility:visibility(team.id),payload:{team}});
    this.commitStorage({upsertAgents:[...agents.values()],upsertRooms:projects,upsertTasks:tasks,upsertTeams:teams,events});
    for (const a of agents.values()) Object.assign(this.agents.get(a.id)!,a);
    for (const r of projects) Object.assign(this.rooms.get(r.id)!,r);
    for (const t of tasks) Object.assign(this.tasks.get(t.id)!,t);
    for (const team of teams) this.teams.set(team.id,team);
    this.broadcast('snapshot',this.getSnapshot());
    return source;
  }

  updateAgent(
    agentId: string,
    patch: Partial<
      Pick<
        AgentSeat,
        | 'name'
        | 'role'
        | 'skills'
        | 'muted'
        | 'status'
        | 'cliIssue'
        | 'inputTokens'
        | 'outputTokens'
        | 'quotaLimitTokens'
        | 'manualRemainingPct'
        | 'permissionLevel'
        | 'cliPermission'
        | 'wakeWebhookUrl'
        | 'preferredModel'
        | 'providerId'
        | 'reportsTo'
        | 'lastAckSeq'
      >
    >,
  ): AgentSeat {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    const candidate: AgentSeat = { ...agent };
    if (patch.name !== undefined && patch.name.trim()) {
      candidate.name = patch.name.trim();
    }
    if (patch.role !== undefined) candidate.role = patch.role;
    if (patch.skills !== undefined) candidate.skills = patch.skills;
    if (patch.status !== undefined) {
      candidate.status = candidate.muted ? 'muted' : patch.status;
      candidate.lastSeenAt = Date.now();
    }
    if (patch.cliIssue !== undefined) candidate.cliIssue = patch.cliIssue;
    if (patch.permissionLevel !== undefined) candidate.permissionLevel = patch.permissionLevel;
    if (patch.cliPermission !== undefined) candidate.cliPermission = patch.cliPermission;
    if (patch.wakeWebhookUrl !== undefined)
      candidate.wakeWebhookUrl = patch.wakeWebhookUrl.trim() || undefined;
    if (patch.preferredModel !== undefined)
      candidate.preferredModel = patch.preferredModel.trim() || undefined;
    if (patch.providerId !== undefined)
      candidate.providerId = patch.providerId.trim() || undefined;
    if (patch.reportsTo !== undefined) {
      const next = patch.reportsTo.trim();
      if (!next || next.toLowerCase() === candidate.name.toLowerCase()) {
        candidate.reportsTo = undefined;
      } else if (next.toLowerCase() === 'human') {
        candidate.reportsTo = 'Human';
      } else {
        // Guard against reporting cycles within the same room
        const roomSeats = Array.from(this.agents.values()).filter((a) => a.roomId === candidate.roomId);
        let cur: string | undefined = next;
        let hasCycle = false;
        for (let hop = 0; hop < 20 && cur; hop++) {
          if (cur.toLowerCase() === candidate.name.toLowerCase()) {
            hasCycle = true;
            break;
          }
          if (cur.toLowerCase() === 'human') break;
          const parentSeat = roomSeats.find((a) => a.name.toLowerCase() === cur!.toLowerCase());
          cur = parentSeat?.reportsTo;
        }
        if (hasCycle) throw new Error('汇报关系不能形成循环');
        candidate.reportsTo = next;
      }
    }
    if (patch.lastAckSeq !== undefined) candidate.lastAckSeq = Math.max(0, patch.lastAckSeq);
    if (patch.inputTokens !== undefined) candidate.inputTokens = Math.max(0, patch.inputTokens);
    if (patch.outputTokens !== undefined) candidate.outputTokens = Math.max(0, patch.outputTokens);
    if (patch.quotaLimitTokens !== undefined)
      candidate.quotaLimitTokens = Math.max(1000, patch.quotaLimitTokens);
    if (patch.manualRemainingPct !== undefined) {
      candidate.manualRemainingPct =
        patch.manualRemainingPct === null ? null : Math.min(100, Math.max(0, patch.manualRemainingPct));
    }
    if (patch.muted !== undefined) {
      candidate.muted = patch.muted;
      candidate.status = patch.muted ? 'muted' : candidate.lastSeenAt > 0 ? 'online' : 'offline';
    }
    this.commitStorage({
      upsertAgents: [candidate],
      events: [
        {
          eventType: 'agent.upserted',
          objectId: candidate.id,
          roomId: candidate.roomId,
          visibility: { level: 'public', roomId: candidate.roomId },
          payload: { agent: candidate },
        },
      ],
    });
    Object.assign(agent, candidate);
    this.broadcast('agent_updated', agent);
    return agent;
  }

  removeAgent(agentId: string, permanent = false): boolean {
    const target = this.agents.get(agentId);
    if (!target) return false;

    if (permanent) {
      // Permanently remove this employee from pool and all projects
      const lowerName = target.name.toLowerCase();
      const deletedIds: string[] = [];
      for (const [id, a] of Array.from(this.agents.entries())) {
        if (a.clientType === target.clientType && a.name.toLowerCase() === lowerName) {
          deletedIds.push(id);
        }
      }
      this.commitStorage({
        deleteAgentIds: deletedIds,
        events: deletedIds.map((id) => ({
          eventType: 'agent.deleted' as const,
          objectId: id,
          visibility: { level: 'public' as const },
          payload: { agentId: id },
        })),
      });
      for (const id of deletedIds) this.agents.delete(id);
      this.broadcast('snapshot', this.getSnapshot());
      return true;
    }

    // Removing from a project: if this is the last seat of that employee, keep them in '__pool__' so "我的员工" never loses them!
    if (target.roomId !== '__pool__') {
      const hasOtherSeat = Array.from(this.agents.values()).some(
        (a) =>
          a.id !== target.id &&
          a.clientType === target.clientType &&
          a.name.toLowerCase() === target.name.toLowerCase(),
      );
      if (!hasOtherSeat) {
        const candidate: AgentSeat = { ...target, roomId: '__pool__' };
        this.commitStorage({
          upsertAgents: [candidate],
          events: [
            {
              eventType: 'agent.upserted',
              objectId: candidate.id,
              roomId: candidate.roomId,
              visibility: { level: 'public' },
              payload: { agent: candidate },
            },
          ],
        });
        target.roomId = '__pool__';
        this.broadcast('snapshot', this.getSnapshot());
        return true;
      }
    }

    this.commitStorage({
      deleteAgentIds: [agentId],
      events: [
        {
          eventType: 'agent.deleted',
          objectId: agentId,
          roomId: target.roomId,
          visibility: { level: 'public', roomId: target.roomId },
          payload: { agentId },
        },
      ],
    });
    const ok = this.agents.delete(agentId);
    if (ok) {
      this.broadcast('agent_removed', { agentId });
    }
    return ok;
  }

  findAgentByName(roomId: string, name: string): AgentSeat | undefined {
    return Array.from(this.agents.values()).find(
      (a) => a.roomId === roomId && a.name.toLowerCase() === name.toLowerCase(),
    );
  }

  listRoomMessages(
    roomId: string,
    options?: { sinceSeq?: number; limit?: number; viewerName?: string; tag?: MessageTag; liveOnly?: boolean; includeReady?: boolean },
  ): ChatMessage[] {
    const sinceSeq = options?.sinceSeq ?? 0;
    const viewer = options?.viewerName?.toLowerCase();
    const history = this.messages.filter((m) => m.roomId === roomId);
    const visible = new Set(publicHistory(history).map((m) => m.id));
    const viewerSeat = viewer ? this.findAgentByName(roomId, viewer) : undefined;
    let list = history.filter((m) => {
      if (options?.liveOnly && m.restored) return false;
      // A dependency may unlock after the inbox cursor has passed the batch.
      if (m.seq <= sinceSeq && !(options?.includeReady && viewerSeat &&
          m.dispatch?.some(r=>r.seat===viewerSeat.id && r.readyAt) && pendingDelivery(m,viewerSeat.id))) return false;
      if (options?.tag && !(m.tags ?? []).includes(options.tag)) return false;
      if (visible.has(m.id)) return true;
      if (!m.whisperTo || !viewer) return false;
      if (m.whisperSeatId) return viewerSeat?.id === m.whisperSeatId;
      return m.whisperTo.toLowerCase() === viewer ||
        (m.senderType === 'agent' && m.senderName.toLowerCase() === viewer);
    });
    if (options?.limit && options.limit > 0 && list.length > options.limit) {
      list = list.slice(list.length - options.limit);
    }
    return list;
  }

  getDecisionLogMarkdown(roomId: string): { count: number; decisions: ChatMessage[]; markdown: string } {
    const room = this.rooms.get(roomId);
    const decisions = this.listRoomMessages(roomId, { tag: 'DECISION' });
    const lines = [
      `# 决策记录 · ${room?.name || roomId}`,
      '',
      `共 ${decisions.length} 条决策（自动汇总自 \`[DECISION]\` 标签消息）：`,
      '',
      ...decisions.map((m, idx) => {
        const ts = new Date(m.createdAt).toLocaleString();
        return `## ${idx + 1}. [#${m.seq}] ${m.senderName}（${ts}）\n\n${m.content}\n`;
      }),
    ];
    return { count: decisions.length, decisions, markdown: lines.join('\n') };
  }

  dispatchTasks(raw:unknown) {
    const {roomId,agentName,commandId,jobs,join}=dispatchSchema.parse(raw)
    const room=this.rooms.get(roomId)
    const author=this.findAgentByName(roomId,agentName)
    if(!room||!author||author.muted||!managedMode(room.mode))throw Error('当前成员不能并派')
    const allowed=reports(room,author,[...this.agents.values()].filter(a=>a.roomId===roomId))
    const seats=new Set<string>()
    const rows=jobs.map(j=>{
      const matches=allowed.filter(s=>s.name.toLowerCase()===j.member.toLowerCase())
      if(matches.length!==1||seats.has(matches[0].id))throw Error('必须选择不同的直属成员')
      seats.add(matches[0].id)
      return {seat:matches[0].id,name:matches[0].name,task:j.task,scope:j.scope,check:j.check,after:j.after}
    })
    validateGraph(rows)
    if(join==='report'&&rows.some(j=>j.scope!=='只读'))throw Error('直接汇总仅支持只读任务')
    const msg=this.sendMessage({roomId,senderType:'agent',senderName:author.name,
      content:'并行分工', assignments:rows,reportOnly:join==='report',
      commandId:'dispatch:'+JSON.stringify([roomId,author.id,commandId])})
    return {ok:true,id:msg.id,seq:msg.seq,recipients:msg.routedSeatIds}
  }

  sendMessage(input: {
    assignments?: ChatMessage['dispatch'];
    reportOnly?:boolean;
    roomId: string;
    senderName: string;
    senderType: 'human' | 'agent' | 'system';
    content: string;
    messageType?: MessageType;
    mentions?: string[];
    tags?: MessageTag[];
    payload?: unknown;
    whisperTo?: string;
    whisperSeatId?: string;
    wakeFailureAgentId?: string;
    taskReport?: ChatMessage['taskReport'];
    automation?: ChatMessage['automation'];
    cloudDelivery?: ChatMessage['cloudDelivery'];
    interactiveWidgets?: ChatMessage['interactiveWidgets'];
    workflowReceipt?: boolean;
    replyToId?: string;
    replyToSeq?: number;
    clientType?: ClientType;
    commandId?: string;
    chatGoal?: string;
    confirmOffline?: (targets: AgentSeat[]) => void;
  }): ChatMessage {
    const commandId = typeof input.commandId === 'string' && input.commandId.trim() ? input.commandId.trim() : undefined;
    const commandHash = commandId
      ? fingerprintCommandPayload('send_message', {
          roomId: input.roomId,
          senderName: input.senderName,
          senderType: input.senderType,
          content: input.content,
          messageType: input.messageType ?? 'chat',
          mentions: input.mentions,
          tags: input.tags,
          payload: input.payload,
          whisperTo: input.whisperTo,
          whisperSeatId: input.whisperSeatId,
          replyToId: input.replyToId,
          replyToSeq: input.replyToSeq,
          ...(input.assignments ? {assignments:input.assignments,reportOnly:input.reportOnly}:{}),
          ...(input.chatGoal !== undefined ? {chatGoal:input.chatGoal} : {}),
        })
      : undefined;

    if (commandId && commandHash && this.storage) {
      const cached = this.storage.lookupCommand<ChatMessage>(commandId, 'send_message', commandHash);
      if (cached.hit && cached.result) {
        return cached.result;
      }
    }

    const room = this.rooms.get(input.roomId);
    if (!room) throw new Error(`Room not found: ${input.roomId}`);

    if (
      input.senderType !== 'system' &&
      (room.thread?.waiting || room.thread?.finishedAt || room.thread?.pausedByParent)
    )
      throw Error('分支未开放');
    const original = input.replyToId || input.replyToSeq
      ? this.messages.find((m) => m.roomId === room.id &&
          (input.replyToId ? m.id === input.replyToId : m.seq === input.replyToSeq))
      : undefined;
    if (input.senderType !== 'system' && (input.replyToId || input.replyToSeq) && !original)
      throw Error('原消息已不可用，请取消引用后重试。');
    if (original?.whisperTo && input.senderType !== 'system') {
      const sender = input.senderName.toLowerCase();
      const expected = input.senderType === 'human'
        ? (original.senderType === 'agent' ? original.senderName : original.whisperTo)
        : sender === original.whisperTo.toLowerCase()
          ? original.senderName
          : sender === original.senderName.toLowerCase() ? original.whisperTo : undefined;
      if (!expected || (input.whisperTo && input.whisperTo.toLowerCase() !== expected.toLowerCase()) ||
          (input.senderType === 'human' && !input.whisperTo)) {
        throw Error('私聊引用只能回复给原成员。');
      }
      input = { ...input, whisperTo: expected };
    }
    let whisperSeatId: string | undefined;
    if (input.senderType === 'human' && (input.whisperTo || input.whisperSeatId)) {
      const seat = input.whisperSeatId
        ? (() => {
            const byId = this.agents.get(input.whisperSeatId);
            if (!byId || byId.roomId !== room.id) return undefined;
            if (input.whisperTo && byId.name.toLowerCase() !== input.whisperTo.toLowerCase()) return undefined;
            return byId;
          })()
        : input.whisperTo
          ? this.findAgentByName(room.id, input.whisperTo)
          : undefined;
      if (!seat || seat.muted || (input.whisperSeatId && seat.id !== input.whisperSeatId) ||
          (original?.whisperSeatId && seat.id !== original.whisperSeatId))
        throw Error('原私聊成员不可用，请重新选择收件人。');
      whisperSeatId = seat.id;
    }
    let validatedPayload: StructuredPayload | undefined;
    if (input.payload !== undefined) {
      const check = validateStructuredPayload(input.payload);
      if (!check.ok) throw new Error(check.error);
      validatedPayload = check.data;
    }

    if (input.senderType === 'agent') {
      if (room.paused) {
        throw new Error('ROOM_PAUSED: 人类已触发紧急暂停，请停止发言并等待恢复。');
      }
      if (room.turnLock > 0 && room.autoTurnsUsed >= room.turnLock) {
        throw new Error(
          `TURN_LOCK_REACHED: 已达到本轮自动协作上限（${room.turnLock} 轮），请等待人类确认继续或重置轮次锁。`,
        );
      }
    }

    const parsedMentions = input.automation ? [] : Array.from(
      new Set([...(input.mentions ?? []), ...extractMentions(input.content)]),
    );
    if (input.confirmOffline && input.senderType === 'human') {
      const preview: ChatMessage = {
        ...input,
        id: '',
        seq: room.seqCounter + 1,
        createdAt: Date.now(),
        mentions: parsedMentions,
        replyTo: original && { id: original.id, seq: original.seq, senderName: original.senderName,
          senderType: original.senderType, preview: '' },
        payload: validatedPayload,
        messageType: input.messageType ?? 'chat',
      };
      const seats = Array.from(this.agents.values()).filter((seat) => seat.roomId === room.id);
      input.confirmOffline(resolveMessageTargets(room, preview, seats));
    }

    // Prepare candidate state copies without mutating live memory until storage commits.
    let agent: AgentSeat | undefined;
    let nextAgent: AgentSeat | undefined;
    const nextRoom: Room = { ...room };
    if (input.chatGoal !== undefined) {
      if (input.senderType !== 'human' || input.whisperTo || input.whisperSeatId ||
          typeof input.chatGoal !== 'string' || !input.chatGoal.trim() || input.chatGoal.length > 4000)
        throw Error('请通过公开消息设置 1–4000 字的对话目标');
      nextRoom.chatGoal = input.chatGoal.trim();
    }
    let unpausedRoom = false;

    if (input.senderType === 'agent') {
      agent = this.findAgentByName(input.roomId, input.senderName);
      if (!agent) {
        agent = this.registerAgent({
          name: input.senderName,
          clientType:
            (input.clientType && input.clientType !== 'custom' ? input.clientType : undefined) ??
            inferClientTypeFromName(input.senderName) ??
            'custom',
          roomId: input.roomId,
        });
      }
      if (agent.muted) {
        throw new Error(`AGENT_MUTED: 你的席位（${agent.name}）已被人类静音。`);
      }
      const outTok = estimateTokens(input.content);
      const recentCtx = this.messages
        .filter((m) => m.roomId === room.id)
        .slice(-6)
        .reduce((sum, m) => sum + estimateTokens(m.content), 0);
      nextAgent = {
        ...agent,
        lastSeenAt: Date.now(),
        messageCount: agent.messageCount + 1,
        status: 'online',
        everConnected: true,
        outputTokens: (agent.outputTokens ?? 0) + outTok,
        inputTokens: (agent.inputTokens ?? 0) + Math.max(120, recentCtx),
      };
      nextRoom.autoTurnsUsed = room.autoTurnsUsed + 1;
    } else if (input.senderType === 'human') {
      nextRoom.autoTurnsUsed = 0;
      if (room.paused) {
        unpausedRoom = true;
      }
    }

    nextRoom.seqCounter = room.seqCounter + 1;
    const parsedTags = input.automation ? [] : extractMessageTags(input.content, input.tags);

    let replyTo: ChatMessage['replyTo'];
    if (original) {
      replyTo = {
        id: original.id,
        seq: original.seq,
        senderName: original.senderName,
        senderType: original.senderType,
        preview: original.content.replace(/\s+/g, ' ').trim().slice(0, 60),
      };
    }

    const msg: StoredMessage = {
      id: crypto.randomUUID(),
      seq: nextRoom.seqCounter,
      roomId: room.id,
      senderName: input.senderName,
      senderType: input.senderType,
      clientType: nextAgent?.clientType ?? input.clientType,
      ...(input.assignments ? {dispatch:input.assignments,reportOnly:input.reportOnly||undefined}:{}),
      senderRole: nextAgent?.role,
      senderColor: nextAgent?.color,
      content: input.content,
      mentions: parsedMentions,
      messageType: input.messageType ?? 'chat',
      tags: parsedTags.length > 0 ? parsedTags : undefined,
      payload: validatedPayload,
      whisperTo: input.whisperTo,
      whisperSeatId: whisperSeatId ?? (input.whisperTo ? original?.whisperSeatId : undefined),
      wakeFailureAgentId: input.wakeFailureAgentId,
      taskReport: input.senderType === 'system' ? input.taskReport : undefined,
      automation: input.senderType === 'system' ? input.automation : undefined,
      cloudDelivery: input.senderType === 'agent' ? input.cloudDelivery : undefined,
      interactiveWidgets: input.senderType === 'agent' ? input.interactiveWidgets : undefined,
      workflowReceipt: input.workflowReceipt || undefined,
      replyTo,
      createdAt: Date.now(),
    };

    // Freeze recipients in the original transaction, even when nobody was addressed.
    const roomSeats = Array.from(this.agents.values()).filter(s => s.roomId === room.id);
    const targets = linkAgentExchange(room,msg,nextAgent,original,roomSeats,resolveMessageTargets(room,msg,roomSeats));
    if(msg.dispatch){
      const inFlight=this.messages.find(m=>m.roomId===room.id&&m.dispatch&&!m.roundupId&&
        !m.restored&&m.requesterSeatId===msg.requesterSeatId&&
        !!m.reportOnly===!!msg.reportOnly&&m.dispatch.length===msg.dispatch!.length&&msg.dispatch!.every(row=>m.dispatch!.some(
          prior=>prior.seat===row.seat&&prior.task===row.task&&prior.scope===row.scope&&prior.check===row.check&&JSON.stringify(prior.after)===JSON.stringify(row.after))))
      if(inFlight)return inFlight
    }
    msg.routedSeatIds = targets.map(s => s.id);
    const handoff = room.mode === 'pipeline' && nextAgent && !msg.whisperTo && !msg.workflowReceipt &&
      (parsedMentions.length > 0 || msg.messageType === 'handoff') &&
      targets.length === 1 && defaultContacts(room, roomSeats)[0]?.id === nextAgent.id &&
      !parsedMentions.some(m => ['all', '全体', '所有人'].includes(m.toLowerCase()));
    if (handoff) nextRoom.pipelineContactId = targets[0].id;

    const roomMsgs = this.messages.filter((m) => m.roomId === room.id);
    const vis = messageVisibility(msg, roomMsgs);

    let updatedOriginal: StoredMessage | undefined;
    if (nextAgent && replyTo && original && Boolean(msg.whisperTo) === Boolean(original.whisperTo) &&
        (original.delivery?.[nextAgent.id] || original.routedSeatIds?.includes(nextAgent.id))) {
      const prior = original.delivery?.[nextAgent.id];
      const skipped = original.dispatch && !prior?.replyId && isSilentPassReply(msg.content);
      const replyId = prior?.replyId ?? (original.requesterSeatId && !msg.answerFor && !msg.reviewFor ? undefined : msg.id);
      updatedOriginal = {
        ...original,
        delivery: {
          ...original.delivery,
          [nextAgent.id]: {
            ...prior,
            name: nextAgent.name,
            ...((skipped||replyId)&&!prior?.replyId?{finishedAt:msg.createdAt}:{}),
            status: skipped ? 'skipped' : replyId ? 'done' : prior?.status === 'processing' ? 'processing' : 'received',
            replyId,
            failureId: undefined,
          },
        },
      };
    }

    const events: StorageMutationBatch['events'] = [
      {
        eventType: 'message.created',
        objectId: msg.id,
        roomId: room.id,
        visibility: vis,
        payload: { message: msg, roomSeqCounter: nextRoom.seqCounter },
      },
    ];
    if (handoff || input.chatGoal !== undefined) {
      events.push({ eventType: 'room.updated', objectId: room.id, roomId: room.id,
        visibility: { level: 'public', roomId: room.id }, payload: { room: nextRoom } });
    }
    if (nextAgent) {
      events.push({
        eventType: 'agent.upserted',
        objectId: nextAgent.id,
        roomId: room.id,
        visibility: { level: 'public', roomId: room.id },
        payload: { agent: nextAgent },
      });
    }
    if (updatedOriginal) {
      events.push({
        eventType: 'message.updated',
        objectId: updatedOriginal.id,
        roomId: room.id,
        visibility: messageVisibility(updatedOriginal, roomMsgs),
        payload: { message: updatedOriginal },
      });
    }

    const released = updatedOriginal ? advanceGraph(updatedOriginal, id =>
      msg.id===id ? msg : this.messages.find(m=>m.id===id && m.roomId===room.id)) : [];
    const roundup = updatedOriginal && this.prepareRoundup(updatedOriginal, nextRoom, events, msg);
    // Only the original requester can turn an explicit finding into work. Commit
    // tasks with the reply so replaying either half cannot create another job.
    let linkedTeam: ReturnType<typeof transition>['p'] | undefined;
    if (original?.roundupFor && !original.restored && nextAgent && !msg.whisperTo &&
        !msg.workflowReceipt && original.routedSeatIds?.includes(nextAgent.id) &&
        room.teamLimit && !room.paused && !['manual','pipeline'].includes(room.mode)) {
      const issues = routingText(msg.content).split(/\r?\n/).map(line =>
        line.match(/^\s*\[ISSUE\]\s+([^|]{1,96})\|\s*(.{2,1000})$/i)).filter(Boolean).slice(0,12);
      if (issues.length) {
        const { p } = transition(nextRoom, roomSeats, this.teams.get(room.id));
        for (const m of issues) {
          const title = m![1].trim(), criteria = m![2].trim();
          const key = title.normalize('NFKC').toLowerCase().replace(/\s+/g,'');
          if (!key || !criteria || p.tasks.some(t => t.source?.summary === original.id && t.source.issue === key)) continue;
          const fix = createTeamTask(p,title,'code',criteria,{
            guided:true,lead:nextAgent.id,source:{request:original.roundupFor,summary:original.id,issue:key},
            risk:/支付|权限|迁移|付款|payment|permission|migration/i.test(title+' '+criteria)?'high':'normal',
          });
          createTeamTask(p,'整体验收 · '+title,'work',criteria,{
            guided:true,goal:fix.id,requires:[fix.id],risk:'high',finalGate:true,
          });
          linkedTeam = p;
        }
        if (linkedTeam) {
          p.version++;
          events.push({eventType:'team.updated',objectId:p.id,roomId:p.id,
            visibility:{level:'public',roomId:p.id},payload:{team:p}});
        }
      }
    }
    if (msg.reviewFor && original?.roundupId && !msg.whisperTo) {
      const team = this.teams.get(room.id)
      const relevant = team?.tasks.filter(t=>t.source?.summary===original.roundupId && t.phase!=='cancelled')
      if (team && relevant?.length) {
        linkedTeam=structuredClone(team)
        for (const task of linkedTeam.tasks.filter(t=>t.source?.summary===original.roundupId)) {
          task.instructions=[...(task.instructions??[]),'补充复核 #'+msg.seq+' · '+msg.content.slice(0,900)].slice(-8)
          task.lateReply=msg.id
        }
        linkedTeam.version++
        events.push({eventType:'team.updated',objectId:room.id,roomId:room.id,
          visibility:{level:'public',roomId:room.id},payload:{team:linkedTeam}})
      }
    }
    // Commit transactionally BEFORE mutating in-memory state or broadcasting.
    // If disk/SQLite commit fails, zero phantom messages or mutated counters remain in memory.
    const commitRes = this.commitStorage<ChatMessage>({
      command:
        commandId && commandHash
          ? {
              commandId,
              operation: 'send_message',
              payloadHash: commandHash,
              roomId: room.id,
              objectId: msg.id,
              result: msg,
            }
          : undefined,
      upsertRooms: [nextRoom],
      upsertTeams: linkedTeam ? [linkedTeam] : undefined,
      upsertAgents: nextAgent ? [nextAgent] : undefined,
      upsertMessages: [msg, ...(updatedOriginal ? [updatedOriginal] : []), ...(roundup ? [roundup] : [])],
      events,
    });

    if (commitRes?.replayed) {
      return commitRes.result;
    }

    // Apply committed mutations to in-memory mirror.
    Object.assign(room, {
      autoTurnsUsed: nextRoom.autoTurnsUsed,
      seqCounter: nextRoom.seqCounter,
    });
    if (input.chatGoal !== undefined) room.chatGoal = nextRoom.chatGoal;
    if (linkedTeam) this.teams.set(room.id, linkedTeam);
    if (handoff) room.pipelineContactId = nextRoom.pipelineContactId;
    if (agent && nextAgent) {
      Object.assign(agent, nextAgent);
    }
    if (original && updatedOriginal) {
      original.delivery = updatedOriginal.delivery;
      original.dispatch = updatedOriginal.dispatch;
      original.roundupId = updatedOriginal.roundupId;
    }
    this.messages.push(msg);
    if (roundup) this.messages.push(roundup);

    if (unpausedRoom) {
      this.updateRoom(room.id, { paused: false });
    }
    this.broadcast('message_created', { message: msg, room, agent });
    if (linkedTeam) this.broadcast('team_updated', linkedTeam);
    if (updatedOriginal) {
      this.broadcast('message_updated', updatedOriginal);
      if(original) this.releaseDispatch(original, room, released);
    }
    if (roundup) this.publishRoundup(roundup, room);

    // Auto-draft Project Map nodes for DECISION messages or deadend payloads
    if (!msg.whisperTo && validatedPayload?.kind === 'deadend') {
      try {
        this.addMapNode({
          roomId: room.id,
          type: 'deadend',
          summary: validatedPayload.branchNode,
          createdBy: input.senderName,
          messageSeq: msg.seq,
          tried: validatedPayload.tried,
          abandonReason: validatedPayload.reason,
          autoGenerated: true,
        });
      } catch {
        // ignore
      }
    } else if (!msg.whisperTo && parsedTags.includes('DECISION') && input.senderType !== 'system') {
      const cleanSummary = input.content
        .replace(/\[(DECISION|STATUS|RESULT|TODO)\]/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 72);
      if (cleanSummary) {
        try {
          this.addMapNode({
            roomId: room.id,
            type: 'decision',
            summary: cleanSummary,
            createdBy: input.senderName,
            messageSeq: msg.seq,
            autoGenerated: true,
          });
        } catch {
          // ignore
        }
      }
    }

    if (this.watches.size) for (const a of targets) this.notifyInbox(a.id);
    this.wakeWaiters(room.id, 'messages');
    return msg;
  }

  // Stage the final receipt and its one directed summary in the same SQLite
  // transaction. Both arguments are copies until commit succeeds.
  private prepareRoundup(
    request: StoredMessage,
    room: Room,
    events: NonNullable<StorageMutationBatch['events']>,
    latest?: StoredMessage,
    early = false,
  ): StoredMessage | undefined {
    const ids = request.routedSeatIds;
    if (!request.requesterSeatId || request.roundupId || request.whisperTo || request.restored ||
        !ids || ids.length < 2 || room.mode === 'manual' || room.mode === 'pipeline') return;
    const requester = this.agents.get(request.requesterSeatId);
    if (!requester || requester.roomId !== room.id || requester.muted) return;
    let direct=!!request.reportOnly && !early;
    const lines: string[] = [];
    for (const id of ids) {
      const receipt = request.delivery?.[id];
      if (!receipt || !['done', 'skipped', 'failed'].includes(receipt.status)) {
        if (!early) return;
        lines.push((receipt?.name ?? this.agents.get(id)?.name ?? '原成员') + ' · 尚未答复');
        continue;
      }
      const reply = receipt.replyId && (latest?.id === receipt.replyId ? latest :
        this.messages.find(m => m.roomId === room.id && m.id === receipt.replyId));
      if (reply && reply.reviewFor === request.id && !reply.whisperTo) {
        const text = reply.content.trim();
        if(!/^\[RESULT\]\s*\S/.test(text))direct=false;
        lines.push(receipt.name + ' (#' + reply.seq + ') · ' + text.slice(0, 1200) + (text.length > 1200 ? '…' : ''));
      } else {
        direct=false;
        const blocked=request.dispatch?.find(r=>r.seat===id)?.blocked;
        lines.push(receipt.name + ' · ' + (blocked ? '已跳过 · '+blocked : receipt.status === 'skipped' ? '已跳过' :
          receipt.status === 'failed' ? '处理失败' : '答复不可用'));
      }
    }
    const summary: StoredMessage = {
      id: crypto.randomUUID(), roomId: room.id, seq: ++room.seqCounter,
      senderType: 'system', senderName: 'System', messageType: 'system', createdAt: Date.now(),
      mentions: [], routedSeatIds: direct?[]:[requester.id], roundupFor: request.id,reportOnly:direct||undefined,
      content: [(direct?'并行结果 · 直接汇总 · ':request.dispatch ? (early?'并行阶段汇总 · 未齐，勿重复派发 · ':'并行汇总 · ') : (early ? '会审阶段汇总 · ' : '会审汇总 · ')) + requester.name + ' · #' + request.seq, request.dispatch ? request.content : request.content.slice(0, 500), ...lines].join('\n'),
      replyTo: { id: request.id, seq: request.seq, senderName: request.senderName,
        senderType: 'agent', preview: request.content.slice(0, 60) },
    };
    request.roundupId = summary.id;
    events.push({ eventType: 'message.created', objectId: summary.id, roomId: room.id,
      visibility: messageVisibility(summary), payload: { message: summary, roomSeqCounter: summary.seq } });
    return summary;
  }

  private releaseDispatch(message: StoredMessage, room:Room, ids:string[]) {
    if(!ids.length)return;
    this.emit('dispatch_ready', message, room, ids);
    if(this.watches.size) for(const id of ids)this.notifyInbox(id);
  }

  private publishRoundup(message: StoredMessage, room: Room) {
    this.broadcast('message_created', { message, room });
    if (this.watches.size && message.routedSeatIds?.length) this.notifyInbox(message.routedSeatIds[0]);
    this.wakeWaiters(room.id, 'messages');
  }

  setDelivery(
    message: ChatMessage,
    agent: AgentSeat,
    status: NonNullable<ChatMessage['delivery']>[string]['status'],
    failureId?: string,
    receivedAt?: number,
  ): void {
    if(awaitingInput(message,agent.id))return;
    const prior = message.delivery?.[agent.id];
    if (prior?.replyId && prior.status === 'done') return;
    const nextEntry = {
      ...prior,
      name: agent.name,
      status,
      finishedAt: ['failed','skipped','done'].includes(status)?Date.now():undefined,
      failureId,
      ...(receivedAt !== undefined ? { receivedAt: prior?.receivedAt ?? receivedAt } : {}),
    };
    const nextDelivery = {
      ...message.delivery,
      [agent.id]: nextEntry,
    };
    this.commitReceipt(message as StoredMessage, nextDelivery);
  }

  summarizeReview(roomId: string, messageId: string) {
    const room = this.getRoom(roomId);
    const request = this.messages.find(m => m.roomId === roomId && m.id === messageId);
    if (!room || !request || room.paused || room.thread?.waiting || room.thread?.pausedByParent ||
        room.thread?.finishedAt) throw Error('会审不可用或项目已暂停');
    if (request.roundupId) return request.roundupId;
    if (!request.routedSeatIds?.some(id => request.delivery?.[id]?.replyId))
      throw Error('请等待至少一份答复');
    this.commitReceipt(request, request.delivery, true);
    return request.roundupId;
  }

  private commitReceipt(stored: StoredMessage, nextDelivery: ChatMessage['delivery'], early = false) {
    const candidate: StoredMessage = { ...stored, delivery: nextDelivery };
    const events: StorageMutationBatch['events'] = [{
      eventType: 'message.updated', objectId: stored.id, roomId: stored.roomId,
      visibility: messageVisibility(candidate), payload: { message: candidate },
    }];
    const room = this.getRoom(stored.roomId);
    const nextRoom = room && { ...room };
    const released=advanceGraph(candidate,id=>this.messages.find(m=>m.id===id&&m.roomId===stored.roomId),early);
    const roundup = nextRoom && this.prepareRoundup(candidate, nextRoom, events, undefined, early);
    if (early && !roundup) throw Error('当前模式或发起成员不支持汇总');
    this.commitStorage({
      upsertMessages: roundup ? [candidate, roundup] : [candidate],
      upsertRooms: roundup && nextRoom ? [nextRoom] : undefined,
      events,
    });
    stored.delivery = candidate.delivery;
    stored.dispatch = candidate.dispatch;
    if (roundup && room) {
      room.seqCounter = roundup.seq;
      stored.roundupId = roundup.id;
      this.messages.push(roundup);
    }
    this.broadcast('message_updated', stored);
    if(room && released.length) {this.releaseDispatch(stored, room, released);this.wakeWaiters(room.id,'messages')}
    if (roundup && room) this.publishRoundup(roundup, room);
  }

  clearWakeFailure(message: ChatMessage): void {
    const stored = message as StoredMessage;
    const candidate: StoredMessage = { ...stored };
    delete candidate.wakeFailureAgentId;
    this.commitStorage({
      upsertMessages: [candidate],
      events: [
        {
          eventType: 'message.updated',
          objectId: stored.id,
          roomId: stored.roomId,
          visibility: messageVisibility(candidate),
          payload: { message: candidate },
        },
      ],
    });
    delete message.wakeFailureAgentId;
    this.broadcast('message_updated', message);
  }

  editMessage(messageId: string, content: string, commandId?: string): ChatMessage {
    const cleanCmd = typeof commandId === 'string' && commandId.trim() ? commandId.trim() : undefined;
    const cmdHash = cleanCmd ? fingerprintCommandPayload('edit_message', { messageId, content }) : undefined;
    if (cleanCmd && cmdHash && this.storage) {
      const cached = this.storage.lookupCommand<ChatMessage>(cleanCmd, 'edit_message', cmdHash);
      if (cached.hit && cached.result) return cached.result;
    }
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg) throw new Error(`Message not found: ${messageId}`);
    const candidate: StoredMessage = {
      ...msg,
      content,
      mentions: extractMentions(content),
      edited: true,
    };
    const commitRes = this.commitStorage<ChatMessage>({
      command:
        cleanCmd && cmdHash
          ? {
              commandId: cleanCmd,
              operation: 'edit_message',
              payloadHash: cmdHash,
              roomId: candidate.roomId,
              objectId: candidate.id,
              result: candidate,
            }
          : undefined,
      upsertMessages: [candidate],
      events: [
        {
          eventType: 'message.updated',
          objectId: candidate.id,
          roomId: candidate.roomId,
          visibility: messageVisibility(candidate),
          payload: { message: candidate },
        },
      ],
    });
    if (commitRes?.replayed) return commitRes.result;
    msg.content = candidate.content;
    msg.mentions = candidate.mentions;
    msg.edited = true;
    this.broadcast('message_updated', msg);
    return msg;
  }

  waitForMessages(input: {
    roomId: string;
    agentName: string;
    sinceSeq?: number;
    onlyMentionedOrAssigned?: boolean;
    timeoutSeconds?: number;
  }): Promise<WaitResult> {
    const room = this.rooms.get(input.roomId);
    if (!room) throw new Error(`Room not found: ${input.roomId}`);

    const sinceSeq = input.sinceSeq ?? 0;
    const onlyMentioned = input.onlyMentionedOrAssigned ?? false;
    const timeoutMs = Math.min(Math.max((input.timeoutSeconds ?? 30) * 1000, 1000), 55_000);

    // Mark agent as waiting
    const agent = this.findAgentByName(room.id, input.agentName);
    if (agent && !agent.muted) {
      agent.status = 'waiting';
      agent.lastSeenAt = Date.now();
      agent.everConnected = true;
      this.broadcast('agent_updated', agent);
    }

    const immediate = this.checkWaitCondition(room, input.agentName, sinceSeq, onlyMentioned);
    if (immediate) {
      this.recordWaitDelivery(room, input.agentName, immediate, onlyMentioned);
      return Promise.resolve(immediate);
    }

    return new Promise<WaitResult>((resolve) => {
      const waiterId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.waiters.delete(waiterId);
        const seat = this.findAgentByName(room.id, input.agentName);
        if (
          seat?.status === 'waiting' &&
          !Array.from(this.waiters.values()).some(
            (waiter) =>
              waiter.roomId === room.id &&
              waiter.agentName.toLowerCase() === input.agentName.toLowerCase(),
          )
        )
          this.updateAgent(seat.id, { status: 'online' });
        const latestRoom = this.rooms.get(room.id);
        resolve({
          roomId: room.id,
          paused: latestRoom?.paused ?? false,
          turnLockReached:
            latestRoom !== undefined &&
            latestRoom.turnLock > 0 &&
            latestRoom.autoTurnsUsed >= latestRoom.turnLock,
          reason: 'timeout',
          latestSeq: latestRoom?.seqCounter ?? sinceSeq,
          messages: [],
          assignedTasks: this.getAssignedOpenTasks(room.id, input.agentName),
        });
      }, timeoutMs);

      this.waiters.set(waiterId, {
        id: waiterId,
        roomId: room.id,
        agentName: input.agentName,
        sinceSeq,
        onlyMentionedOrAssigned: onlyMentioned,
        resolve,
        timer,
      });
    });
  }

  checkAgentInbox(
    agentName: string,
    roomId?: string,
  ): {
    hasWork: boolean;
    items?: {
      roomId: string;
      roomName: string;
      isLead: boolean;
      latestSeq: number;
      newMessages: { seq: number; from: string; content: string; whisper?: boolean }[];
      openTasks: { id: string; title: string; status: TaskStatus }[];
    }[];
    nextStep?: string;
  } {
    const lower = agentName.trim().toLowerCase();
    const now = Date.now();
    const seats = Array.from(this.agents.values()).filter(
      (a) => a.name.toLowerCase() === lower && (!roomId || a.roomId === roomId),
    );

    const items: {
      roomId: string;
      roomName: string;
      isLead: boolean;
      latestSeq: number;
      newMessages: { seq: number; from: string; content: string; whisper?: boolean }[];
      openTasks: { id: string; title: string; status: TaskStatus }[];
    }[] = [];

    let changed = false;
    for (const seat of seats) {
      if (seat.muted) continue;
      if (!seat.everConnected || seat.status === 'offline' || now - seat.lastSeenAt >= 30000)
        changed = true;
      seat.lastSeenAt = now;
      seat.everConnected = true;
      if (!seat.muted && seat.status === 'offline') {
        seat.status = 'online';
      }
      const room = this.rooms.get(seat.roomId);
      if (!room || room.paused || room.thread?.waiting || room.thread?.finishedAt) continue;

      const ackSeq = seat.lastAckSeq ?? 0;
      const isLead = managedMode(room.mode) && (room.leadName || '').toLowerCase() === lower;
      const roomSeats = Array.from(this.agents.values()).filter((agent) => agent.roomId === room.id);
      const atTurnLimit = room.turnLock > 0 && room.autoTurnsUsed >= room.turnLock;
      if (atTurnLimit) continue;
      const unseen = this.listRoomMessages(room.id, { sinceSeq: ackSeq, viewerName: seat.name, liveOnly: true, includeReady:true }).filter(
        (message) =>
          pendingDelivery(message,seat.id) && resolveMessageTargets(room, message, roomSeats).some((target) => target.id === seat.id),
      );

      const openTasks = this.getAssignedOpenTasks(room.id, seat.name).map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
      }));

      // Advance ackSeq so subsequent polls don't re-trigger on the same messages
      if (room.seqCounter > ackSeq) {
        changed = true;
        seat.lastAckSeq = room.seqCounter;
      }

      for (const message of unseen) {
        const state = message.delivery?.[seat.id]?.status;
        if (state === 'queued' || !state || ((message.dispatch||message.roundupFor) && pendingDelivery(message,seat.id))) {
          this.setDelivery(message, seat, 'received', undefined, now);
        }
      }
      if (unseen.length > 0) {
        items.push({
          roomId: room.id,
          roomName: room.name,
          ...(room.chatGoal||room.thread||room.compact||room.memory?.items.length ? { projectContext: this.projectContext(room.id) } : {}),
          isLead,
          latestSeq: room.seqCounter,
          newMessages: unseen.map((m) => ({
            seq: m.seq,
            from: m.senderName,
            content: assignmentText(m,seat.id),
            whisper: Boolean(m.whisperTo),
          })),
          openTasks,
        });
      }
    }

    if (changed) {
      const touchedAgents = seats.filter((s) => s.lastSeenAt === now);
      this.commitStorage({
        upsertAgents: touchedAgents.length ? touchedAgents : undefined,
        events: touchedAgents.map((a) => ({
          eventType: 'agent.upserted' as const,
          objectId: a.id,
          roomId: a.roomId,
          visibility: { level: 'public' as const, roomId: a.roomId },
          payload: { agent: a },
        })),
      });
      this.broadcast('snapshot', this.getSnapshot());
    }

    if (items.length === 0) {
      return { hasWork: false };
    }

    return {
      hasWork: true,
      items,
      nextStep:
        '直接处理任务，用 send_message 的 replyToSeq 引用原序号，给出结论、产物和验证。不要只回收到或继续点名。',
    };
  }

  private getAssignedOpenTasks(roomId: string, agentName: string): RoomTask[] {
    const lower = agentName.toLowerCase();
    return Array.from(this.tasks.values()).filter(
      (t) => t.roomId === roomId && t.status !== 'done' && t.assignee?.toLowerCase() === lower,
    );
  }

  private checkWaitCondition(
    room: Room,
    agentName: string,
    sinceSeq: number,
    onlyMentionedOrAssigned: boolean,
  ): WaitResult | null {
    if (room.paused) {
      return {
        roomId: room.id,
        paused: true,
        turnLockReached: false,
        reason: 'paused',
        latestSeq: room.seqCounter,
        messages: [],
        assignedTasks: this.getAssignedOpenTasks(room.id, agentName),
      };
    }

    if (room.turnLock > 0 && room.autoTurnsUsed >= room.turnLock) {
      return {
        roomId: room.id,
        paused: false,
        turnLockReached: true,
        reason: 'turn_lock',
        latestSeq: room.seqCounter,
        messages: [],
        assignedTasks: this.getAssignedOpenTasks(room.id, agentName),
      };
    }

    const lower = agentName.toLowerCase();
    const roomSeats = onlyMentionedOrAssigned
      ? Array.from(this.agents.values()).filter((agent) => agent.roomId === room.id)
      : [];
    const cursor = onlyMentionedOrAssigned
      ? Math.max(sinceSeq, this.findAgentByName(room.id, agentName)?.lastAckSeq ?? 0)
      : sinceSeq;
    const newMessages = this.listRoomMessages(room.id, {
      sinceSeq: cursor,
      includeReady: onlyMentionedOrAssigned,
      viewerName: agentName,
      liveOnly: true,
    }).filter(
      (message) =>
        message.senderName.toLowerCase() !== lower &&
        (!onlyMentionedOrAssigned ||
          resolveMessageTargets(room, message, roomSeats).some(
            (target) => target.name.toLowerCase() === lower && pendingDelivery(message,target.id),
          )),
    );
    if (newMessages.length > 0) {
      return {
        roomId: room.id,
        paused: false,
        turnLockReached: false,
        reason: 'messages',
        latestSeq: room.seqCounter,
        messages: newMessages,
        assignedTasks: this.getAssignedOpenTasks(room.id, agentName),
      };
    }

    return null;
  }

  private recordWaitDelivery(room: Room, name: string, result: WaitResult, directed: boolean) {
    const agent = this.findAgentByName(room.id, name);
    if (!agent || agent.muted) return;
    const hasWork =
      !result.paused &&
      !result.turnLockReached &&
      (result.messages.length > 0 || result.reason === 'task_assigned');
    if (directed && hasWork) {
      agent.lastAckSeq = Math.max(agent.lastAckSeq ?? 0, result.latestSeq);
      for (const message of result.messages) {
        const state = message.delivery?.[agent.id]?.status;
        if (!state || state === 'queued' || ((message.dispatch||message.roundupFor) && pendingDelivery(message,agent.id))) {
          this.setDelivery(message, agent, 'received', undefined, Date.now());
        }
      }
    }
    if(directed)result.messages=result.messages.map(m=>m.dispatch
      ? {...m,content:assignmentText(m,agent.id),dispatch:m.dispatch.filter(j=>j.seat===agent.id)}
      :m)
    // Delivery acknowledges receipt only. Execution is reported by a run or stream.
    this.updateAgent(agent.id, { status: 'online' });
  }

  private wakeWaiters(
    roomId: string,
    trigger: 'messages' | 'task_assigned' | 'paused',
    targetAgent?: string,
  ) {
    const room = this.rooms.get(roomId);
    if (!room) return;

    for (const waiter of Array.from(this.waiters.values())) {
      if (waiter.roomId !== roomId) continue;

      if (trigger === 'task_assigned' && targetAgent) {
        if (waiter.agentName.toLowerCase() === targetAgent.toLowerCase()) {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter.id);
          const result: WaitResult = this.checkWaitCondition(
            room,
            waiter.agentName,
            waiter.sinceSeq,
            waiter.onlyMentionedOrAssigned,
          ) ?? {
            roomId,
            paused: false,
            turnLockReached: false,
            reason: 'task_assigned',
            latestSeq: room.seqCounter,
            messages: [],
            assignedTasks: this.getAssignedOpenTasks(roomId, waiter.agentName),
          };
          this.recordWaitDelivery(room, waiter.agentName, result, waiter.onlyMentionedOrAssigned);
          waiter.resolve(result);
        }
        continue;
      }

      const result = this.checkWaitCondition(
        room,
        waiter.agentName,
        waiter.sinceSeq,
        waiter.onlyMentionedOrAssigned,
      );
      if (result) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter.id);
        this.recordWaitDelivery(room, waiter.agentName, result, waiter.onlyMentionedOrAssigned);
        waiter.resolve(result);
      }
    }
  }

  // ---- Tasks ----
  listTasks(roomId: string): RoomTask[] {
    return Array.from(this.tasks.values())
      .filter((t) => t.roomId === roomId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  createTask(input: {
    roomId: string;
    title: string;
    description?: string;
    acceptanceCriteria?: string;
    reviewer?: string;
    priority?: 'low' | 'medium' | 'high';
    assignee?: string;
    createdBy: string;
  }): RoomTask {
    const room = this.rooms.get(input.roomId);
    if (!room) throw new Error(`Room not found: ${input.roomId}`);
    if (room.thread?.waiting || room.thread?.finishedAt || room.thread?.pausedByParent)
      throw Error('分支未开放');
    if (!input.title.trim()) throw new Error('请填写任务标题。');
    const criteria = input.acceptanceCriteria?.trim();
    const assignee = input.assignee?.trim() || undefined;
    const lead = room.leadName || 'Human';
    const reviewer = criteria
      ? input.reviewer?.trim() || (lead.toLowerCase() !== assignee?.toLowerCase() ? lead : 'Human')
      : undefined;
    if (criteria) {
      const creator = input.createdBy.trim().toLowerCase();
      if (creator !== 'human' && creator !== lead.toLowerCase())
        throw new Error('请由包工头或人类创建接力任务。');
      if (!assignee) throw new Error('请指定执行人。');
      if (reviewer?.toLowerCase() === assignee.toLowerCase())
        throw new Error('执行人与验收人需要分开。');
      for (const name of [assignee, reviewer!]) {
        if (name.toLowerCase() !== 'human' && !this.findAgentByName(room.id, name))
          throw new Error(`项目里没有成员 ${name}。`);
      }
    }
    const now = Date.now();
    const task: RoomTask = {
      id: `task-${crypto.randomUUID().slice(0, 8)}`,
      roomId: input.roomId,
      title: input.title.trim(),
      description: input.description?.trim() ?? '',
      status: 'todo',
      priority: input.priority ?? 'medium',
      assignee,
      pinnedAssignee: Boolean(assignee && ['human','我'].includes(input.createdBy.toLowerCase())),
      acceptanceCriteria: criteria || undefined,
      reviewer,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    };
    this.commitStorage({
      upsertTasks: [task],
      events: [
        {
          eventType: 'task.upserted',
          objectId: task.id,
          roomId: task.roomId,
          visibility: { level: 'public', roomId: task.roomId },
          payload: { task },
        },
      ],
    });
    this.tasks.set(task.id, task);
    this.broadcast('task_updated', task);

    if (criteria) {
      this.sendTrackedAssignment(task, input.createdBy);
    } else if (task.assignee) {
      this.wakeWaiters(task.roomId, 'task_assigned', task.assignee);
    }
    return task;
  }

  private sendTrackedAssignment(task: RoomTask, actorName: string) {
    if (!task.assignee || !task.acceptanceCriteria) return;
    this.sendMessage({
      roomId: task.roomId,
      senderName: 'System',
      senderType: 'system',
      messageType: 'system',
      tags: ['TODO'],
      taskReport: { taskId: task.id, actorName, status: 'assigned', target: task.assignee },
      content: `📋 派单给 ${task.assignee}：**${task.title}**
验收标准：${task.acceptanceCriteria}
${task.description ? `要求：${task.description}\n` : ''}任务编号：${task.id}。先接单，完成后提交结果与验证记录。`,
    });
  }

  updateTask(
    taskId: string,
    patch: Partial<
      Pick<
        RoomTask,
        'title' | 'description' | 'status' | 'priority' | 'assignee' | 'result' | 'reviewNote'
      >
    > & {
      payload?: unknown;
      actorName?: string;
    },
    receipt?: {root:string;files:Record<string,string|null>}
  ): RoomTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);

    let validatedPayload: StructuredPayload | undefined;
    if (patch.payload !== undefined) {
      const check = validateStructuredPayload(patch.payload);
      if (!check.ok) throw new Error(check.error);
      validatedPayload = check.data;
    }

    const tracked = Boolean(task.acceptanceCriteria);
    const room = this.rooms.get(task.roomId);
    const actor = patch.actorName?.trim().toLowerCase();
    const human = actor === 'human';
    const isLead = !!actor && actor === room?.leadName?.toLowerCase();
    const isWorker = !!actor && actor === task.assignee?.toLowerCase();
    const isReviewer = !!actor && actor === task.reviewer?.toLowerCase();
    if (tracked) {
      if (!actor) throw new Error('请注明操作人。');
      if (room?.paused && !human) throw new Error('项目暂停，暂不能流转任务。');
      if (patch.assignee && patch.assignee !== task.assignee) {
        if (!human && (!isLead || task.pinnedAssignee || task.status!=='todo' ||
            ['human','我'].includes(task.createdBy.toLowerCase()))) throw new Error('指定或已接单任务换人需要用户批准。');
        if (task.status === 'done') throw new Error('已验收的任务不能改派。');
        const next = patch.assignee.trim();
        if (!next || (next.toLowerCase() !== 'human' && !this.findAgentByName(task.roomId, next)))
          throw new Error('执行人必须是项目成员。');
        if (next.toLowerCase() === task.reviewer?.toLowerCase())
          throw new Error('验收人不能接手自己的验收。');
        patch = { ...patch, assignee: next, status: 'todo', result: undefined, reviewNote: undefined };
      } else if (patch.status && patch.status !== task.status) {
        if (task.status === 'todo' && patch.status === 'in_progress') {
          if (!isWorker && !human) throw new Error('只有执行人或人类可以确认接单。');
        } else if (task.status === 'in_progress' && patch.status === 'review') {
          if (!isWorker && !human) throw new Error('只有执行人或人类可以提交验收。');
          if (!patch.result?.trim()) throw new Error('提交验收前，请填写产物与验证结果。');
        } else if (
          task.status === 'review' &&
          (patch.status === 'done' || patch.status === 'in_progress')
        ) {
          if (!human && ((!isReviewer && !isLead) || isWorker))
            throw new Error('只有验收人、非执行人的包工头或人类可以验收。');
          if (!patch.reviewNote?.trim()) throw new Error('请填写验收结论或返工原因。');
          if (patch.status === 'done' && task.deliveryFiles &&
              (!room?.workspacePath || !fs.existsSync(room.workspacePath) ||
                fs.realpathSync(room.workspacePath)!==task.deliveryRoot ||
                changedFiles(room.workspacePath,task.deliveryFiles).length))
            throw Error('交付后文件已变化，请退回执行人复验')
          if (patch.status === 'done' && !task.result?.trim())
            throw new Error('缺少交付记录，不能验收。');
        } else {
          throw new Error('请按接单 → 提交验收 → 验收通过的顺序操作。');
        }
      } else if (!human && !isLead && !isWorker && !isReviewer) {
        throw new Error('只有任务相关成员可以更新。');
      }
    }

    // Hard review gate: if marking done with a review payload, verdict must be approved and testResult.passed must be true
    if (patch.status === 'done' && validatedPayload?.kind === 'review') {
      if (validatedPayload.verdict !== 'approved') {
        throw new Error(
          'REVIEW_GATE_BLOCKED: 验收结论为 rejected，任务不能标记为 done，请改为 in_progress 或 review。',
        );
      }
      if (!validatedPayload.testResult.passed) {
        throw new Error(
          'REVIEW_GATE_BLOCKED: 验收测试未通过（testResult.passed=false），任务不能标记为 done。',
        );
      }
    }

    const prevStatus = task.status;
    const prevAssignee = task.assignee;
    const { payload: _rawPayload, actorName, ...restPatch } = patch;
    const candidateTask: RoomTask = { ...task };
    if (
      tracked &&
      ((prevStatus === 'review' && patch.status === 'in_progress') ||
        (patch.assignee && patch.assignee !== prevAssignee))
    )
      candidateTask.result = undefined;
    if (tracked && patch.assignee && patch.assignee !== prevAssignee) candidateTask.reviewNote = undefined;
    const changesToApply = Object.fromEntries(
      Object.entries(restPatch).filter(([, value]) => value !== undefined),
    );
    Object.assign(candidateTask, changesToApply, validatedPayload ? { payload: validatedPayload } : {}, {
      updatedAt: Date.now(),
    });
    if (patch.assignee && patch.assignee!==prevAssignee && human) candidateTask.pinnedAssignee=true
    if (receipt && patch.status==='review') {
      candidateTask.deliveryFiles=receipt.files
      candidateTask.deliveryRoot=receipt.root
    }
    this.commitStorage({
      upsertTasks: [candidateTask],
      events: [
        {
          eventType: 'task.upserted',
          objectId: candidateTask.id,
          roomId: candidateTask.roomId,
          visibility: { level: 'public', roomId: candidateTask.roomId },
          payload: { task: candidateTask },
        },
      ],
    });
    Object.assign(task, candidateTask);
    this.broadcast('task_updated', task);

    // Emit lightweight system notice on status or assignee change (任务状态回流)
    const statusLabel: Record<TaskStatus, string> = {
      todo: '待开始',
      in_progress: '进行中',
      review: '待验收',
      done: '已完成',
    };
    const changes: string[] = [];
    if (patch.assignee && patch.assignee !== prevAssignee) {
      changes.push(`指派/认领给 @${patch.assignee}`);
    }
    if (patch.status && patch.status !== prevStatus) {
      changes.push(`状态变更：${statusLabel[prevStatus]} → **${statusLabel[patch.status]}**`);
    }
    if (changes.length > 0) {
      const actor = actorName ? `（操作人：${actorName}）` : '';
      const note = patch.reviewNote || patch.result;
      const resultNote = note ? `\n> 备注：${note.slice(0, 300)}` : '';
      const prefix = `📋 任务「**${task.title}**」`;
      try {
        // Keep review and completion reports available to a foreman who polls later.
        const staleNoticeIds = this.messages
          .filter(
            (m) =>
              m.roomId === task.roomId &&
              m.senderType === 'system' &&
              !m.taskReport &&
              m.content.startsWith(prefix),
          )
          .map((m) => m.id);
        if (staleNoticeIds.length > 0) {
          const staleSet = new Set(staleNoticeIds);
          this.commitStorage({
            deleteMessageIds: staleNoticeIds,
            purgeEventObjectIds: staleNoticeIds,
            events: [
              {
                eventType: 'message.deleted',
                objectId: staleNoticeIds[0],
                roomId: task.roomId,
                visibility: { level: 'public', roomId: task.roomId },
                payload: { roomId: task.roomId, messageIds: staleNoticeIds },
              },
            ],
          });
          this.messages = this.messages.filter((m) => !staleSet.has(m.id));
        }
        this.sendMessage({
          roomId: task.roomId,
          senderName: 'System',
          senderType: 'system',
          messageType: 'system',
          tags: ['STATUS'],
          taskReport:
            task.status !== prevStatus && (task.status === 'review' || task.status === 'done')
              ? {
                  taskId,
                  status: task.status,
                  actorName: actorName || task.assignee || 'Human',
                  target: tracked && task.status === 'review' ? task.reviewer : undefined,
                }
              : tracked && prevStatus === 'review' && task.status === 'in_progress'
                ? { taskId, status: 'assigned', actorName: actorName || 'Human', target: task.assignee }
                : undefined,
          content: `${prefix}${changes.join('，')}${actor}${resultNote}${tracked && task.status === 'review' ? `\n验收人：${task.reviewer === 'Human' ? '你' : task.reviewer}。任务编号：${task.id}。验收标准：${task.acceptanceCriteria}` : ''}`,
        });
      } catch {
        // ignore if room missing
      }
    }

    if (patch.status === 'done' && prevStatus !== 'done') {
      try {
        this.addMapNode({
          roomId: task.roomId,
          type: 'deliverable',
          summary: `完成任务：${task.title}`,
          createdBy: actorName || task.assignee || 'System',
          taskId: task.id,
          autoGenerated: true,
        });
      } catch {
        // ignore
      }
    }

    if (task.assignee && task.assignee !== prevAssignee && task.status !== 'done') {
      if (tracked) this.sendTrackedAssignment(task, actorName || 'Human');
      else this.wakeWaiters(task.roomId, 'task_assigned', task.assignee);
    }
    return task;
  }

  deleteTask(taskId: string): boolean {
    const existing = this.tasks.get(taskId);
    if (!existing) return false;
    this.commitStorage({
      deleteTaskIds: [taskId],
      events: [
        {
          eventType: 'task.deleted',
          objectId: taskId,
          roomId: existing.roomId,
          visibility: { level: 'public', roomId: existing.roomId },
          payload: { taskId, roomId: existing.roomId },
        },
      ],
    });
    const ok = this.tasks.delete(taskId);
    if (ok) {
      this.broadcast('task_deleted', { taskId });
    }
    return ok;
  }

  // ---- Artifacts ----
  ensureProjectStatusDoc(roomId: string): Artifact | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const existing = Array.from(this.artifacts.values()).find(
      (a) => a.roomId === roomId && a.title === PROJECT_STATUS_DOC_TITLE,
    );
    if (existing) {
      if (!existing.pinned) {
        const candidateArt: Artifact = { ...existing, pinned: true };
        this.commitStorage({
          upsertArtifacts: [candidateArt],
          events: [
            {
              eventType: 'artifact.upserted',
              objectId: existing.id,
              roomId,
              visibility: { level: 'public', roomId },
              payload: { artifact: candidateArt },
            },
          ],
        });
        existing.pinned = true;
      }
      return existing;
    }
    const now = Date.now();
    const artifact: Artifact = {
      id: `art-status-${roomId}`,
      roomId,
      title: PROJECT_STATUS_DOC_TITLE,
      type: 'markdown',
      pinned: true,
      currentVersion: 1,
      versions: [
        {
          version: 1,
          content: createDefaultProjectStatusDoc(room.name, room.description),
          author: 'System',
          summary: '初始化置顶项目状态文档',
          createdAt: now,
        },
      ],
      updatedAt: now,
    };
    this.commitStorage({
      upsertArtifacts: [artifact],
      events: [
        {
          eventType: 'artifact.upserted',
          objectId: artifact.id,
          roomId,
          visibility: { level: 'public', roomId },
          payload: { artifact },
        },
      ],
    });
    this.artifacts.set(artifact.id, artifact);
    return artifact;
  }

  listArtifacts(roomId: string): Artifact[] {
    return Array.from(this.artifacts.values())
      .filter((a) => a.roomId === roomId)
      .sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      });
  }

  writeArtifact(input: {
    roomId: string;
    title: string;
    type?: 'markdown' | 'code' | 'json' | 'mermaid';
    language?: string;
    content: string;
    author: string;
    summary?: string;
  }): Artifact {
    if (!this.rooms.has(input.roomId)) throw new Error(`Room not found: ${input.roomId}`);
    const cleanTitle = input.title.trim();
    const isStatusDoc = cleanTitle === PROJECT_STATUS_DOC_TITLE;
    if (isStatusDoc) {
      const check = validateProjectStatusDoc(input.content);
      if (!check.ok) throw new Error(check.error);
    }

    const now = Date.now();
    const existing = Array.from(this.artifacts.values()).find(
      (a) => a.roomId === input.roomId && a.title.toLowerCase() === cleanTitle.toLowerCase(),
    );

    if (existing) {
      const nextVer = existing.currentVersion + 1;
      const candidateArt: Artifact = {
        ...existing,
        currentVersion: nextVer,
        type: input.type ?? existing.type,
        language: input.language ?? existing.language,
        pinned: isStatusDoc ? true : existing.pinned,
        versions: [
          ...existing.versions,
          {
            version: nextVer,
            content: input.content,
            author: input.author,
            summary: input.summary?.trim() || `v${nextVer} 更新`,
            createdAt: now,
          },
        ],
        updatedAt: now,
      };
      this.commitStorage({
        upsertArtifacts: [candidateArt],
        events: [
          {
            eventType: 'artifact.upserted',
            objectId: candidateArt.id,
            roomId: input.roomId,
            visibility: { level: 'public', roomId: input.roomId },
            payload: { artifact: candidateArt },
          },
        ],
      });
      Object.assign(existing, candidateArt);
      this.broadcast('artifact_updated', existing);
      if (!isStatusDoc) {
        try {
          this.addMapNode({
            roomId: input.roomId,
            type: 'deliverable',
            summary: `产物更新：${cleanTitle} v${nextVer}`,
            createdBy: input.author,
            artifactTitle: cleanTitle,
            autoGenerated: true,
          });
        } catch {
          // ignore
        }
      }
      return existing;
    }

    const artifact: Artifact = {
      id: `art-${crypto.randomUUID().slice(0, 8)}`,
      roomId: input.roomId,
      title: cleanTitle,
      type: input.type ?? 'markdown',
      language: input.language,
      pinned: isStatusDoc ? true : undefined,
      currentVersion: 1,
      versions: [
        {
          version: 1,
          content: input.content,
          author: input.author,
          summary: input.summary?.trim() || '初始创建',
          createdAt: now,
        },
      ],
      updatedAt: now,
    };
    this.commitStorage({
      upsertArtifacts: [artifact],
      events: [
        {
          eventType: 'artifact.upserted',
          objectId: artifact.id,
          roomId: input.roomId,
          visibility: { level: 'public', roomId: input.roomId },
          payload: { artifact },
        },
      ],
    });
    this.artifacts.set(artifact.id, artifact);
    this.broadcast('artifact_updated', artifact);
    if (!isStatusDoc) {
      try {
        this.addMapNode({
          roomId: input.roomId,
          type: 'deliverable',
          summary: `产出文档：${cleanTitle} v1`,
          createdBy: input.author,
          artifactTitle: cleanTitle,
          autoGenerated: true,
        });
      } catch {
        // ignore
      }
    }
    return artifact;
  }

  // ---- Parallel File Lock & Change Broadcast ----
  acquireFileLock(
    roomId: string,
    filePath: string,
    agentName: string,
    force = false,
  ): { ok: true; lock: FileLockInfo } | { ok: false; holder: FileLockInfo; warning: string } {
    const key = `${roomId}:${filePath}`;
    const now = Date.now();
    const existing = this.fileLocks.get(key);
    if (
      existing &&
      existing.expiresAt > now &&
      existing.agentName.toLowerCase() !== agentName.toLowerCase() &&
      !force
    ) {
      const secLeft = Math.ceil((existing.expiresAt - now) / 1000);
      return {
        ok: false,
        holder: existing,
        warning: `FILE_LOCK_CONFLICT: 文件「${filePath}」正在被「${existing.agentName}」编辑（锁定剩余 ${secLeft} 秒）。请先在群里对齐或等待解锁，若确认需要覆盖请传 force=true。`,
      };
    }
    const lock: FileLockInfo = {
      roomId,
      filePath,
      agentName,
      lockedAt: now,
      expiresAt: now + 3 * 60 * 1000,
    };
    this.fileLocks.set(key, lock);
    return { ok: true, lock };
  }

  listFileLocks(roomId: string): FileLockInfo[] {
    const now = Date.now();
    const active: FileLockInfo[] = [];
    for (const [k, lock] of Array.from(this.fileLocks.entries())) {
      if (lock.expiresAt <= now) {
        this.fileLocks.delete(k);
      } else if (lock.roomId === roomId) {
        active.push(lock);
      }
    }
    return active;
  }

  broadcastFileChange(roomId: string, filePath: string, agentName: string, linesWritten: number) {
    try {
      this.sendMessage({
        roomId,
        senderName: 'System',
        senderType: 'system',
        messageType: 'system',
        tags: ['STATUS'],
        content: `📝 **${agentName}** 修改了项目文件 \`${filePath}\`（共 ${linesWritten} 行），已刷新编辑锁。`,
      });
    } catch {
      // ignore
    }
  }

  // ---- Project Map (Nodes, Edges, Pointer, Mermaid Export) ----
  listMapNodes(roomId: string): ProjectMapNode[] {
    return Array.from(this.mapNodes.values())
      .filter((n) => n.roomId === roomId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  listMapEdges(roomId: string): ProjectMapEdge[] {
    return Array.from(this.mapEdges.values())
      .filter((e) => e.roomId === roomId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  addMapNode(input: {
    roomId: string;
    type: MapNodeType;
    summary: string;
    parentId?: string | null;
    createdBy: string;
    artifactTitle?: string;
    messageSeq?: number;
    taskId?: string;
    tried?: string;
    abandonReason?: string;
    edgeStatus?: MapEdgeStatus;
    edgeLabel?: string;
    movePointer?: boolean;
    autoGenerated?: boolean;
  }): { node: ProjectMapNode; edge?: ProjectMapEdge; currentMapNodeId?: string | null } {
    const room = this.rooms.get(input.roomId);
    if (!room) throw new Error(`Room not found: ${input.roomId}`);

    const summary = input.summary?.trim();
    if (!summary) throw new Error('MAP_NODE_INVALID: 节点一句话摘要（summary）不能为空');

    if (input.type === 'deadend' && !input.abandonReason?.trim()) {
      throw new Error(
        'DEADEND_REASON_REQUIRED: 死胡同（deadend）节点必须填写放弃原因（abandonReason），说明试过什么及败在哪，缺原因拒绝关闭分支。',
      );
    }

    const now = Date.now();
    const resolvedParentId =
      input.parentId !== undefined
        ? input.parentId && this.mapNodes.get(input.parentId)?.roomId === room.id
          ? input.parentId
          : null
        : room.currentMapNodeId && this.mapNodes.has(room.currentMapNodeId)
          ? room.currentMapNodeId
          : null;

    const node: ProjectMapNode = {
      id: `node-${crypto.randomUUID().slice(0, 8)}`,
      roomId: room.id,
      type: input.type,
      summary,
      parentId: resolvedParentId,
      createdAt: now,
      createdBy: input.createdBy?.trim() || 'Human',
      artifactTitle: input.artifactTitle,
      messageSeq: input.messageSeq,
      taskId: input.taskId,
      tried: input.tried?.trim() || undefined,
      abandonReason: input.abandonReason?.trim() || undefined,
      autoGenerated: input.autoGenerated,
    };

    let edge: ProjectMapEdge | undefined;
    if (resolvedParentId) {
      const defaultStatus: MapEdgeStatus =
        input.type === 'deadend' ? 'abandoned' : input.type === 'branch' ? 'active' : 'adopted';
      edge = {
        id: `edge-${crypto.randomUUID().slice(0, 8)}`,
        roomId: room.id,
        fromNodeId: resolvedParentId,
        toNodeId: node.id,
        status: input.edgeStatus ?? defaultStatus,
        label: input.edgeLabel?.trim() || undefined,
        createdAt: now,
      };
    }

    const candidateRoom: Room = { ...room };
    // Move "You Are Here" pointer unless explicitly false or node is a deadend
    if (input.movePointer !== false && input.type !== 'deadend') {
      candidateRoom.currentMapNodeId = node.id;
    } else if (!candidateRoom.currentMapNodeId && input.type !== 'deadend') {
      candidateRoom.currentMapNodeId = node.id;
    }

    this.commitStorage({
      upsertRooms: [candidateRoom],
      upsertMapNodes: [node],
      upsertMapEdges: edge ? [edge] : undefined,
      events: [
        {
          eventType: 'map.node_upserted',
          objectId: node.id,
          roomId: room.id,
          visibility: { level: 'public', roomId: room.id },
          payload: { roomId: room.id, node, edge, currentMapNodeId: candidateRoom.currentMapNodeId },
        },
      ],
    });
    this.mapNodes.set(node.id, node);
    if (edge) this.mapEdges.set(edge.id, edge);
    room.currentMapNodeId = candidateRoom.currentMapNodeId;
    this.broadcast('map_updated', {
      roomId: room.id,
      node,
      edge,
      currentMapNodeId: room.currentMapNodeId,
    });
    return { node, edge, currentMapNodeId: room.currentMapNodeId };
  }

  setCurrentMapNode(roomId: string, nodeId: string | null): Room {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    if (nodeId && this.mapNodes.get(nodeId)?.roomId !== roomId) {
      throw new Error(`Map node not found: ${nodeId}`);
    }
    const candidateRoom: Room = { ...room, currentMapNodeId: nodeId };
    this.commitStorage({
      upsertRooms: [candidateRoom],
      events: [
        {
          eventType: 'room.updated',
          objectId: room.id,
          roomId: room.id,
          visibility: { level: 'public', roomId: room.id },
          payload: { room: candidateRoom },
        },
      ],
    });
    room.currentMapNodeId = nodeId;
    this.broadcast('room_updated', room);
    return room;
  }

  updateMapEdge(edgeId: string, status: MapEdgeStatus): ProjectMapEdge {
    const edge = this.mapEdges.get(edgeId);
    if (!edge) throw new Error(`Map edge not found: ${edgeId}`);
    const candidateEdge: ProjectMapEdge = { ...edge, status };
    this.commitStorage({
      upsertMapEdges: [candidateEdge],
      events: [
        {
          eventType: 'map.edge_upserted',
          objectId: edge.id,
          roomId: edge.roomId,
          visibility: { level: 'public', roomId: edge.roomId },
          payload: { roomId: edge.roomId, edge: candidateEdge },
        },
      ],
    });
    edge.status = status;
    this.broadcast('map_updated', { roomId: edge.roomId, edge });
    return edge;
  }

  exportProjectMapMermaid(roomId: string): string {
    const room = this.rooms.get(roomId);
    const nodes = this.listMapNodes(roomId);
    const edges = this.listMapEdges(roomId);
    const currentId = room?.currentMapNodeId;
    const typeEmoji: Record<MapNodeType, string> = {
      branch: '🔀 分支',
      decision: '⚖️ 拍板',
      deliverable: '📦 成果',
      deadend: '🚧 死胡同',
    };
    const statusText: Record<MapEdgeStatus, string> = {
      active: '进行中',
      adopted: '已采纳',
      abandoned: '已放弃',
    };
    const esc = (s: string) => s.replace(/"/g, "'").replace(/\n/g, ' ');
    const lines = ['flowchart TD'];
    for (const n of nodes) {
      const here = n.id === currentId ? ' 📍[你在这里]' : '';
      const reason = n.type === 'deadend' && n.abandonReason ? ` | 原因: ${n.abandonReason}` : '';
      lines.push(`  ${n.id}["${typeEmoji[n.type]}: ${esc(n.summary)}${esc(reason)}${here}"]`);
    }
    for (const e of edges) {
      const lbl = e.label ? `${statusText[e.status]} · ${e.label}` : statusText[e.status];
      lines.push(`  ${e.fromNodeId} -->|"${esc(lbl)}"| ${e.toNodeId}`);
    }
    return lines.join('\n');
  }

  getProjectMapSummary(roomId: string) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const nodes = this.listMapNodes(roomId);
    const edges = this.listMapEdges(roomId);
    const currentNode = room.currentMapNodeId
      ? (this.mapNodes.get(room.currentMapNodeId) ?? null)
      : null;
    const deadends = nodes
      .filter((n) => n.type === 'deadend')
      .map((n) => ({
        id: n.id,
        branch: n.summary,
        tried: n.tried,
        abandonReason: n.abandonReason,
        createdBy: n.createdBy,
      }));
    return {
      roomId: room.id,
      roomName: room.name,
      currentMapNodeId: room.currentMapNodeId ?? null,
      currentNode,
      counts: {
        total: nodes.length,
        branch: nodes.filter((n) => n.type === 'branch').length,
        decision: nodes.filter((n) => n.type === 'decision').length,
        deliverable: nodes.filter((n) => n.type === 'deliverable').length,
        deadend: deadends.length,
      },
      deadends,
      nodes,
      edges,
      mermaid: this.exportProjectMapMermaid(room.id),
    };
  }

  // ---- Shared Resources ----
  listResources(roomId: string): SharedResource[] {
    return Array.from(this.resources.values())
      // Earlier archives could include private messages. Keep those owner-only.
      .filter((r) => r.roomId === roomId && !legacyArchive(r))
      .map(resourceSummary)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  addResource(input: {
    roomId: string;
    name: string;
    content: string;
    mimeType?: string;
    uploadedBy?: string;
  }): SharedResource {
    if (!this.rooms.has(input.roomId)) throw new Error(`Room not found: ${input.roomId}`);
    const resource: SharedResource = {
      id: `res-${crypto.randomUUID().slice(0, 8)}`,
      roomId: input.roomId,
      name: input.name.trim() || '未命名资料.md',
      content: input.content,
      mimeType: input.mimeType ?? 'text/markdown',
      uploadedBy: input.uploadedBy ?? 'Human',
      createdAt: Date.now(),
    };
    this.commitStorage({
      upsertResources: [resource],
      events: [
        {
          eventType: 'resource.upserted',
          objectId: resource.id,
          roomId: input.roomId,
          visibility: { level: 'public', roomId: input.roomId },
          payload: { resource: resourceSummary(resource) },
        },
      ],
    });
    this.resources.set(resource.id, resource);
    this.broadcast('resource_updated', resource);
    return resource;
  }

  toggleReaction(messageId: string, emoji: string, actorName: string, forceAdd = false): ChatMessage {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg) throw new Error(`Message not found: ${messageId}`);
    const cleanEmoji = emoji.trim().slice(0, 8);
    const cleanActor = actorName.trim() || 'Human';
    if (!cleanEmoji) return msg;

    const reactions = { ...(msg.reactions ?? {}) };
    const list = [...(reactions[cleanEmoji] ?? [])];
    const idx = list.findIndex((n) => n.toLowerCase() === cleanActor.toLowerCase());
    if (idx !== -1) {
      if (!forceAdd) list.splice(idx, 1);
    } else {
      list.push(cleanActor);
    }
    if (list.length === 0) {
      delete reactions[cleanEmoji];
    } else {
      reactions[cleanEmoji] = list;
    }
    const nextReactions = Object.keys(reactions).length > 0 ? reactions : undefined;
    const candidate: StoredMessage = { ...msg, reactions: nextReactions };
    this.commitStorage({
      upsertMessages: [candidate],
      events: [
        {
          eventType: 'message.reaction',
          objectId: candidate.id,
          roomId: candidate.roomId,
          visibility: messageVisibility(candidate),
          payload: { message: candidate },
        },
      ],
    });
    msg.reactions = nextReactions;
    this.broadcast('snapshot', this.getSnapshot());
    return msg;
  }

  reactToMessageBySeq(roomId: string, seq: number, emoji: string, actorName: string): ChatMessage {
    const msg = this.messages.find((m) => m.roomId === roomId && m.seq === seq);
    if (!msg) throw new Error(`Message #${seq} not found in room ${roomId}`);
    return this.toggleReaction(msg.id, emoji, actorName, true);
  }

  deleteResource(resourceId: string): boolean {
    const existing = this.resources.get(resourceId);
    if (!existing) return false;
    this.commitStorage({
      deleteResourceIds: [resourceId],
      purgeEventObjectIds: [resourceId],
      events: [
        {
          eventType: 'resource.deleted',
          objectId: resourceId,
          roomId: existing.roomId,
          visibility: { level: 'public', roomId: existing.roomId },
          payload: { resourceId, roomId: existing.roomId },
        },
      ],
    });
    const ok = this.resources.delete(resourceId);
    if (ok) {
      this.broadcast('resource_deleted', { resourceId });
    }
    return ok;
  }

  // ---- Real-time CLI Streaming (ephemeral SSE, no disk write) ----
  broadcastStream(payload: {
    streamId: string;
    replyingToHuman?: boolean;
    roomId: string;
    agentId: string;
    agentName: string;
    clientType: ClientType;
    content: string;
    statusText?: string;
    done: boolean;
    visibility: SyncVisibility;
    whisperTo?: string;
    whisperSeatId?: string;
  }): void {
    this.broadcast('agent_stream', payload);
  }

  // ---- Room Chat Export & Clear/Archive ----
  exportRoomMarkdown(roomId: string): { filename: string; markdown: string } {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    const msgs = this.listRoomMessages(roomId).sort((a, b) => a.seq - b.seq);
    const roomTasks = this.listTasks(roomId);
    const statusDoc = this.listArtifacts(roomId).find((a) => a.title === '项目状态.md');
    const latestStatus = statusDoc?.versions[statusDoc.versions.length - 1]?.content?.trim() || '';

    const lines: string[] = [
      `# ${room.name} — 项目讨论纪要`,
      '',
      `> 导出时间：${new Date().toLocaleString()} · 公开消息：${msgs.length} · 任务数：${roomTasks.length}`,
      '',
    ];

    if (latestStatus) {
      lines.push('## 项目状态快照', '', latestStatus, '');
    }

    if (roomTasks.length > 0) {
      lines.push('## 任务清单', '');
      for (const t of roomTasks) {
        const mark = t.status === 'done' ? 'x' : ' ';
        lines.push(`- [${mark}] **${t.title}**（${t.status}${t.assignee ? ` · @${t.assignee}` : ''}）`);
      }
      lines.push('');
    }

    lines.push('## 对话记录', '');
    if (msgs.length === 0) {
      lines.push('_（暂无消息）_');
    } else {
      for (const m of msgs) {
        const time = new Date(m.createdAt).toLocaleString([], {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
        lines.push(`### #${m.seq} ${m.senderName} (${time})`);
        lines.push('', m.content, '');
      }
    }

    const safeName = room.name.replace(/[\\/:*?"<>|]/g, '_');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return {
      filename: `${safeName}-纪要-${stamp}.md`,
      markdown: lines.join('\n'),
    };
  }

  clearRoomMessages(
    roomId: string,
    archive: boolean | 'trash' = false,
    expectedSeq?: number,
    expectedCount?: number,
  ) {
    const room = this.rooms.get(roomId);
    if (!room) throw new Error(`Room not found: ${roomId}`);
    if (expectedSeq !== undefined && expectedSeq !== room.seqCounter)
      throw new HistoryChangedError('会话已有新消息，请重新确认。');
    const history = this.messages.filter((m) => m.roomId === roomId);
    const roomMsgs = publicHistory(history);
    if (expectedCount !== undefined && expectedCount !== roomMsgs.length)
      throw new HistoryChangedError('会话已有变更，请重新确认。');
    const retainedCount = history.length - roomMsgs.length;
    let resource: StoredResource | undefined;
    // Delivery state and wake actions are transient, never replay them.
    const saved = archive ? roomMsgs.map(({ delivery, wakeFailureAgentId, taskReport, ...m }) => m) : [];
    if (archive === true && roomMsgs.length) {
      const exported = this.exportRoomMarkdown(roomId);
      resource = {
        id: 'res-' + crypto.randomUUID(),
        roomId,
        name: '对话归档-' + new Date().toISOString().replace(/[:.]/g, '-') + '.md',
        content: exported.markdown,
        mimeType: 'text/markdown',
        uploadedBy: 'System',
        createdAt: Date.now(),
        archive: saved,
      };
      this.resources.set(resource.id, resource);
    }
    if (roomMsgs.length) {
      // Sequences and read cursors must remain monotonic for private and new messages.
      const removedIds = roomMsgs.map((m) => m.id);
      const removed = new Set(removedIds);
      const batchId = archive === 'trash' ? moveToTrash(room, saved, this.dataDir) : undefined;
      const compact = room.compact;
      delete room.compact;
      try {
        this.replaceHistory(this.messages.filter((m) => !removed.has(m.id)), !!batchId, {
          upsertRooms: [room],
          upsertResources: resource ? [resource] : undefined,
          deleteMessageIds: removedIds,
          purgeEventObjectIds: removedIds,
          events: [
            ...(resource
              ? [
                  {
                    eventType: 'resource.upserted' as const,
                    objectId: resource.id,
                    roomId,
                    visibility: { level: 'public' as const, roomId },
                    payload: { resource: resourceSummary(resource) },
                  },
                ]
              : []),
            {
              eventType: 'messages.cleared',
              objectId: roomId,
              roomId,
              visibility: { level: 'public', roomId },
              payload: { roomId, messageIds: removedIds, room },
            },
          ],
        });
      } catch (error) {
        if (compact) room.compact = compact;
        if (resource) this.resources.delete(resource.id);
        if (batchId) removeTrashBatch(batchId, undefined, this.dataDir);
        throw error;
      }
      this.broadcast('snapshot', this.getSnapshot());
    }
    return {
      ok: true, archivedResourceName: resource?.name, archivedResourceId: resource?.id,
      clearedCount: roomMsgs.length, retainedCount,
    };
  }

  restoreRoomArchive(roomId: string, resourceId: string) {
    const resource = this.resources.get(resourceId);
    if (!resource?.archive || resource.roomId !== roomId || !this.rooms.has(roomId))
      throw Error('未找到可还原的公开对话归档。');
    return this.restoreHistory(roomId, resource.archive);
  }

  listMessageTrash() {
    return trashSummaries(this.rooms, this.dataDir);
  }

  restoreMessageTrash(id: string) {
    return removeTrashBatch(
      id,
      ({ roomId, roomCreatedAt, messages }) => {
        if (this.rooms.get(roomId)?.createdAt !== roomCreatedAt) throw Error('Missing project');
        return this.restoreHistory(roomId, messages, true).restoredCount;
      },
      this.dataDir,
    );
  }

  private replaceHistory(next: StoredMessage[], flush: boolean, batch?: StorageMutationBatch) {
    const previous = this.messages;
    this.messages = next;
    if (this.storage && batch) {
      try {
        if (flush) this.flushPending();
        this.commitStorage(batch);
      } catch (error) {
        this.messages = previous;
        throw error;
      }
      return;
    }
    this.schedulePersist();
    if (flush) {
      try {
        // The trash entry can only be discarded after the main file is durable.
        this.flushPending();
      } catch (error) {
        this.messages = previous;
        this.schedulePersist();
        throw error;
      }
    }
  }

  private restoreHistory(roomId: string, messages: ChatMessage[], flush = false) {
    const live = new Set(this.messages.map((m) => m.id));
    const restored = publicHistory(messages)
      .filter((m) => m.roomId === roomId && !live.has(m.id))
      .map((m) => ({ ...m, restored: true }));
    if (restored.length) {
      // No sendMessage, no message_created, and no replay in polling inboxes.
      // An older project backup may predate the separate trash batch.
      const room = this.rooms.get(roomId)!;
      const candidateRoom: Room = {
        ...room,
        seqCounter: restored.reduce((seq, m) => Math.max(seq, m.seq), room.seqCounter),
      };
      const used = new Set(this.messages.filter((m) => m.roomId === roomId).map((m) => m.seq));
      for (const m of restored) if (used.has(m.seq)) m.seq = ++candidateRoom.seqCounter;
      this.replaceHistory(
        [...this.messages, ...restored].sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq),
        flush,
        {
          upsertRooms: [candidateRoom],
          upsertMessages: restored,
          events: [
            ...restored.map((m) => ({
              eventType: 'message.created' as const,
              objectId: m.id,
              roomId,
              visibility: messageVisibility(m),
              payload: { message: m },
            })),
            {
              eventType: 'room.updated' as const,
              objectId: roomId,
              roomId,
              visibility: { level: 'public' as const, roomId },
              payload: { room: candidateRoom },
            },
          ],
        },
      );
      room.seqCounter = candidateRoom.seqCounter;
      this.broadcast('snapshot', this.getSnapshot());
    }
    return { ok: true, restoredCount: restored.length };
  }
}

let defaultWorkspaceStore: WorkspaceStore | null = null;

export function getWorkspaceStore(): WorkspaceStore {
  if (!defaultWorkspaceStore) {
    defaultWorkspaceStore = new WorkspaceStore();
  }
  return defaultWorkspaceStore;
}

// Lazy singleton proxy: importing store.ts (e.g. for WorkspaceStore class in isolated tests)
// never initializes or migrates process.cwd()/../data until workspaceStore is actually accessed.
export const workspaceStore: WorkspaceStore = new Proxy({} as WorkspaceStore, {
  get(_target, prop) {
    const instance = getWorkspaceStore();
    const value = Reflect.get(instance, prop, instance);
    return typeof value === 'function' ? value.bind(instance) : value;
  },
  set(_target, prop, value) {
    const instance = getWorkspaceStore();
    return Reflect.set(instance, prop, value, instance);
  },
  has(_target, prop) {
    return prop in getWorkspaceStore();
  },
  ownKeys() {
    return Reflect.ownKeys(getWorkspaceStore());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Object.getOwnPropertyDescriptor(getWorkspaceStore(), prop);
  },
});

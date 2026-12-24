import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import type { Project } from '../../../v2/hub-core/model.js';
import type {
  AgentSeat,
  Artifact,
  ProjectMapEdge,
  ProjectMapNode,
  Room,
  RoomTask,
} from '../types.js';
import {
  AttemptAlreadyClaimedError,
  CommandConflictError,
  StaleAttemptError,
  scopesForVisibility,
  type SyncEventEnvelope,
  type SyncSnapshotMeta,
  type TaskAttemptRecord,
} from './protocol.js';
import type {
  BackupArtifact,
  CommitOutcome,
  CouncilRunRecord,
  MigrationReport,
  StorageMutationBatch,
  StoredMessage,
  StoredResource,
  StoredWorkspaceData,
  WorkspaceStorage,
} from './types.js';

const SCHEMA_VERSION = '3.0.0';
const MAX_RETAINED_EVENTS_PER_SCOPE = Number(process.env.TYNK_MAX_SYNC_EVENTS || 5000);
const ACTIVE_ATTEMPT_STATUSES = new Set([
  'queued',
  'claimed',
  'running',
  'waiting_approval',
  'needs_verification',
]);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS workspace_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  sort_order INTEGER,
  pinned INTEGER NOT NULL DEFAULT 0,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  name TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agents_room ON agents(room_id);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  whisper_to TEXT,
  whisper_seat_id TEXT,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_room ON tasks(room_id);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_room ON artifacts(room_id);

CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_resources_room ON resources(room_id);

CREATE TABLE IF NOT EXISTS map_nodes (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_map_nodes_room ON map_nodes(room_id);

CREATE TABLE IF NOT EXISTS map_edges (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_map_edges_room ON map_edges(room_id);

CREATE TABLE IF NOT EXISTS command_receipts (
  command_id TEXT PRIMARY KEY,
  operation TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  workspace_epoch TEXT NOT NULL,
  commit_seq INTEGER NOT NULL,
  room_id TEXT,
  object_id TEXT,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_scopes (
  scope TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  min_retained_seq INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS sync_events (
  scope TEXT NOT NULL,
  scope_seq INTEGER NOT NULL,
  workspace_epoch TEXT NOT NULL,
  commit_seq INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  room_id TEXT,
  command_id TEXT,
  visibility_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope, scope_seq)
);
CREATE INDEX IF NOT EXISTS idx_sync_events_epoch_scope ON sync_events(workspace_epoch, scope, scope_seq);
CREATE INDEX IF NOT EXISTS idx_sync_events_room ON sync_events(room_id);
CREATE INDEX IF NOT EXISTS idx_sync_events_object ON sync_events(object_id);

CREATE TABLE IF NOT EXISTS task_attempts (
  attempt_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  seat_id TEXT NOT NULL,
  step TEXT NOT NULL,
  status TEXT NOT NULL,
  external_call_dispatched INTEGER NOT NULL DEFAULT 0,
  provider_session_id TEXT,
  worker_pid INTEGER,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER,
  outcome_summary TEXT,
  error_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_task_attempts_task ON task_attempts(task_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_attempts_one_active
  ON task_attempts(task_id)
  WHERE status IN ('queued', 'claimed', 'running', 'waiting_approval', 'needs_verification');

CREATE TABLE IF NOT EXISTS council_runs (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_council_runs_room ON council_runs(room_id, updated_at);
`;

function openConfiguredDb(filePath: string): DatabaseSync {
  const db = new DatabaseSync(filePath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = FULL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA temp_store = MEMORY;');
  return db;
}

function validateJsonWorkspace(raw: unknown): StoredWorkspaceData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Legacy state.json must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const requiredArrays = [
    'rooms',
    'agents',
    'messages',
    'tasks',
    'artifacts',
    'resources',
    'mapNodes',
    'mapEdges',
  ];
  for (const key of requiredArrays) {
    if (!Array.isArray(obj[key])) {
      throw new Error(`Legacy state.json missing or invalid array field: ${key}`);
    }
  }
  if (obj.teams !== undefined && !Array.isArray(obj.teams)) {
    throw new Error('Legacy state.json invalid teams array');
  }
  const rooms = obj.rooms as Room[];
  const agents = obj.agents as AgentSeat[];
  const messages = obj.messages as StoredMessage[];
  const tasks = obj.tasks as RoomTask[];
  const teams = (obj.teams ?? []) as Project[];
  const artifacts = obj.artifacts as Artifact[];
  const resources = obj.resources as StoredResource[];
  const mapNodes = obj.mapNodes as ProjectMapNode[];
  const mapEdges = obj.mapEdges as ProjectMapEdge[];

  for (const r of rooms) {
    if (!r || typeof r.id !== 'string' || !r.id) throw new Error('Invalid room entry in state.json');
  }
  for (const a of agents) {
    if (!a || typeof a.id !== 'string' || !a.id) throw new Error('Invalid agent entry in state.json');
  }
  for (const m of messages) {
    if (!m || typeof m.id !== 'string' || !m.id || typeof m.roomId !== 'string') {
      throw new Error('Invalid message entry in state.json');
    }
  }
  return { rooms, agents, messages, tasks, teams, artifacts, resources, mapNodes, mapEdges };
}

function insertWorkspaceData(db: DatabaseSync, data: StoredWorkspaceData) {
  const insRoom = db.prepare(
    'INSERT OR REPLACE INTO rooms (id, created_at, sort_order, pinned, json) VALUES (?, ?, ?, ?, ?)',
  );
  for (const r of data.rooms) {
    insRoom.run(r.id, r.createdAt ?? 0, r.sortOrder ?? null, r.pinned ? 1 : 0, JSON.stringify(r));
  }

  const insAgent = db.prepare(
    'INSERT OR REPLACE INTO agents (id, room_id, name, last_seen_at, json) VALUES (?, ?, ?, ?, ?)',
  );
  for (const a of data.agents) {
    insAgent.run(a.id, a.roomId, a.name, a.lastSeenAt ?? 0, JSON.stringify(a));
  }

  const insMsg = db.prepare(
    'INSERT OR REPLACE INTO messages (id, room_id, seq, created_at, whisper_to, whisper_seat_id, json) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  for (const m of data.messages) {
    insMsg.run(
      m.id,
      m.roomId,
      m.seq ?? 0,
      m.createdAt ?? 0,
      m.whisperTo ?? null,
      m.whisperSeatId ?? null,
      JSON.stringify(m),
    );
  }

  const insTask = db.prepare(
    'INSERT OR REPLACE INTO tasks (id, room_id, created_at, json) VALUES (?, ?, ?, ?)',
  );
  for (const t of data.tasks) {
    insTask.run(t.id, t.roomId, t.createdAt ?? 0, JSON.stringify(t));
  }

  const insTeam = db.prepare('INSERT OR REPLACE INTO teams (id, json) VALUES (?, ?)');
  for (const team of data.teams) {
    insTeam.run(team.id, JSON.stringify(team));
  }

  const insArt = db.prepare(
    'INSERT OR REPLACE INTO artifacts (id, room_id, updated_at, json) VALUES (?, ?, ?, ?)',
  );
  for (const art of data.artifacts) {
    insArt.run(art.id, art.roomId, art.updatedAt ?? 0, JSON.stringify(art));
  }

  const insRes = db.prepare(
    'INSERT OR REPLACE INTO resources (id, room_id, created_at, json) VALUES (?, ?, ?, ?)',
  );
  for (const res of data.resources) {
    insRes.run(res.id, res.roomId, res.createdAt ?? 0, JSON.stringify(res));
  }

  const insNode = db.prepare(
    'INSERT OR REPLACE INTO map_nodes (id, room_id, created_at, json) VALUES (?, ?, ?, ?)',
  );
  for (const node of data.mapNodes) {
    insNode.run(node.id, node.roomId, node.createdAt ?? 0, JSON.stringify(node));
  }

  const insEdge = db.prepare(
    'INSERT OR REPLACE INTO map_edges (id, room_id, created_at, json) VALUES (?, ?, ?, ?)',
  );
  for (const edge of data.mapEdges) {
    insEdge.run(edge.id, edge.roomId, edge.createdAt ?? 0, JSON.stringify(edge));
  }
}

function readWorkspaceData(db: DatabaseSync): StoredWorkspaceData {
  const parseRows = <T>(sql: string): T[] =>
    (db.prepare(sql).all() as Array<{ json: string }>).map((row) => JSON.parse(row.json) as T);
  return {
    rooms: parseRows<Room>('SELECT json FROM rooms ORDER BY created_at ASC, rowid ASC'),
    agents: parseRows<AgentSeat>('SELECT json FROM agents ORDER BY last_seen_at DESC, rowid ASC'),
    messages: parseRows<StoredMessage>('SELECT json FROM messages ORDER BY created_at ASC, rowid ASC'),
    tasks: parseRows<RoomTask>('SELECT json FROM tasks ORDER BY created_at ASC, rowid ASC'),
    teams: parseRows<Project>('SELECT json FROM teams ORDER BY rowid ASC'),
    artifacts: parseRows<Artifact>('SELECT json FROM artifacts ORDER BY updated_at DESC, rowid ASC'),
    resources: parseRows<StoredResource>('SELECT json FROM resources ORDER BY created_at DESC, rowid ASC'),
    mapNodes: parseRows<ProjectMapNode>('SELECT json FROM map_nodes ORDER BY created_at ASC, rowid ASC'),
    mapEdges: parseRows<ProjectMapEdge>('SELECT json FROM map_edges ORDER BY created_at ASC, rowid ASC'),
  };
}

function assertExactIdSet(label: string, expectedIds: string[], actualIds: string[]) {
  if (expectedIds.length !== actualIds.length) {
    throw new Error(`Migration verification failed for ${label}: count ${actualIds.length} != ${expectedIds.length}`);
  }
  const expectedSet = new Set(expectedIds);
  for (const id of actualIds) {
    if (!expectedSet.has(id)) {
      throw new Error(`Migration verification failed for ${label}: unexpected id ${id}`);
    }
  }
}

function verifyImportedData(expected: StoredWorkspaceData, actual: StoredWorkspaceData) {
  assertExactIdSet('rooms', expected.rooms.map((x) => x.id), actual.rooms.map((x) => x.id));
  assertExactIdSet('agents', expected.agents.map((x) => x.id), actual.agents.map((x) => x.id));
  assertExactIdSet('messages', expected.messages.map((x) => x.id), actual.messages.map((x) => x.id));
  assertExactIdSet('tasks', expected.tasks.map((x) => x.id), actual.tasks.map((x) => x.id));
  assertExactIdSet('teams', expected.teams.map((x) => x.id), actual.teams.map((x) => x.id));
  assertExactIdSet('artifacts', expected.artifacts.map((x) => x.id), actual.artifacts.map((x) => x.id));
  assertExactIdSet('resources', expected.resources.map((x) => x.id), actual.resources.map((x) => x.id));
  assertExactIdSet('mapNodes', expected.mapNodes.map((x) => x.id), actual.mapNodes.map((x) => x.id));
  assertExactIdSet('mapEdges', expected.mapEdges.map((x) => x.id), actual.mapEdges.map((x) => x.id));

  // Verify whisper seat ownership & reply references
  const actualMsgMap = new Map(actual.messages.map((m) => [m.id, m]));
  for (const orig of expected.messages) {
    const got = actualMsgMap.get(orig.id);
    if (!got) throw new Error(`Missing migrated message ${orig.id}`);
    if (got.roomId !== orig.roomId || got.seq !== orig.seq) {
      throw new Error(`Message room/seq mismatch for ${orig.id}`);
    }
    if (got.whisperTo !== orig.whisperTo || got.whisperSeatId !== orig.whisperSeatId) {
      throw new Error(`Private whisper seat ownership mismatch for ${orig.id}`);
    }
    if ((got.replyTo?.id ?? null) !== (orig.replyTo?.id ?? null)) {
      throw new Error(`Reply reference mismatch for ${orig.id}`);
    }
  }

  // Verify thread parent/dependency references
  const actualRoomMap = new Map(actual.rooms.map((r) => [r.id, r]));
  for (const orig of expected.rooms) {
    const got = actualRoomMap.get(orig.id)!;
    if ((got.thread?.parentId ?? null) !== (orig.thread?.parentId ?? null)) {
      throw new Error(`Thread parent reference mismatch for ${orig.id}`);
    }
    if (JSON.stringify(got.thread?.dependsOn ?? []) !== JSON.stringify(orig.thread?.dependsOn ?? [])) {
      throw new Error(`Thread dependsOn mismatch for ${orig.id}`);
    }
  }

  // Verify map edge references
  const actualEdgeMap = new Map(actual.mapEdges.map((e) => [e.id, e]));
  for (const orig of expected.mapEdges) {
    const got = actualEdgeMap.get(orig.id)!;
    if (got.fromNodeId !== orig.fromNodeId || got.toNodeId !== orig.toNodeId) {
      throw new Error(`Map edge reference mismatch for ${orig.id}`);
    }
  }

  // Verify archived resource payloads
  const actualResMap = new Map(actual.resources.map((r) => [r.id, r]));
  for (const orig of expected.resources) {
    const got = actualResMap.get(orig.id)!;
    const origArch = orig.archive ?? [];
    const gotArch = got.archive ?? [];
    if (origArch.length !== gotArch.length) {
      throw new Error(`Archive length mismatch for resource ${orig.id}`);
    }
    for (let i = 0; i < origArch.length; i++) {
      if (origArch[i].id !== gotArch[i].id || origArch[i].content !== gotArch[i].content) {
        throw new Error(`Archive message content mismatch in resource ${orig.id}`);
      }
    }
  }
}

function cleanupSidecars(basePath: string) {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(basePath + suffix, { force: true });
  }
}

function cleanupStaleImportingFiles(dataDir: string) {
  if (!fs.existsSync(dataDir)) return;
  for (const entry of fs.readdirSync(dataDir)) {
    if (entry.startsWith('tynk.sqlite.importing-')) {
      fs.rmSync(path.join(dataDir, entry), { force: true });
    }
  }
}

function mapAttemptRow(row: Record<string, unknown>): TaskAttemptRecord {
  return {
    attemptId: String(row.attempt_id),
    taskId: String(row.task_id),
    roomId: String(row.room_id),
    seatId: String(row.seat_id),
    step: String(row.step) as TaskAttemptRecord['step'],
    status: String(row.status) as TaskAttemptRecord['status'],
    externalCallDispatched: Boolean(row.external_call_dispatched),
    providerSessionId: row.provider_session_id ? String(row.provider_session_id) : undefined,
    workerPid: row.worker_pid !== null && row.worker_pid !== undefined ? Number(row.worker_pid) : undefined,
    leaseExpiresAt:
      row.lease_expires_at !== null && row.lease_expires_at !== undefined
        ? Number(row.lease_expires_at)
        : undefined,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    finishedAt:
      row.finished_at !== null && row.finished_at !== undefined ? Number(row.finished_at) : undefined,
    outcomeSummary: row.outcome_summary ? String(row.outcome_summary) : undefined,
    errorReason: row.error_reason ? String(row.error_reason) : undefined,
  };
}

export class SqliteWorkspaceStorage implements WorkspaceStorage {
  readonly engine = 'sqlite' as const;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly legacyJsonPath: string;
  readonly migrationReport: MigrationReport;
  private db: DatabaseSync;
  private closed = false;

  // Test hook for deterministic fault injection (disk write failure, post-commit crash simulation)
  public beforeCommitHook?: () => void;
  public afterCommitHook?: () => void;

  constructor(options: { dataDir: string; dbFileName?: string; legacyJsonFileName?: string }) {
    this.dataDir = options.dataDir;
    this.dbPath = path.join(this.dataDir, options.dbFileName ?? 'tynk.sqlite');
    this.legacyJsonPath = path.join(this.dataDir, options.legacyJsonFileName ?? 'state.json');

    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    cleanupStaleImportingFiles(this.dataDir);

    this.migrationReport = this.ensureInitialized();
    this.db = openConfiguredDb(this.dbPath);
    this.ensureSchemaAndMeta(this.db);
  }

  private ensureInitialized(): MigrationReport {
    if (fs.existsSync(this.dbPath)) {
      const stat = fs.lstatSync(this.dbPath);
      if (!stat.isFile()) {
        throw new Error(`Invalid SQLite storage path: ${this.dbPath}`);
      }
      const checkDb = openConfiguredDb(this.dbPath);
      try {
        const integrity = checkDb.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
        if (integrity?.quick_check !== 'ok') {
          throw new Error(`SQLite quick_check failed: ${integrity?.quick_check ?? 'unknown'}`);
        }
        return { migrated: false };
      } finally {
        checkDb.close();
      }
    }

    if (!fs.existsSync(this.legacyJsonPath)) {
      const freshDb = openConfiguredDb(this.dbPath);
      try {
        this.ensureSchemaAndMeta(freshDb);
        freshDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } finally {
        freshDb.close();
      }
      try {
        fs.chmodSync(this.dbPath, 0o600);
      } catch {
        // ignore chmod errors on special filesystems
      }
      return { migrated: false };
    }

    // Legacy state.json exists and tynk.sqlite does not -> perform verified migration.
    const rawBytes = fs.readFileSync(this.legacyJsonPath);
    const sourceSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'));
    } catch (err) {
      throw new Error('Legacy state.json is corrupted (invalid JSON); aborting migration to preserve original data', {
        cause: err,
      });
    }
    const validated = validateJsonWorkspace(parsed);

    // Save a verified pre-migration copy before creating any DB.
    const backupDir = path.join(this.dataDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const backupName = `pre-migrate-${Date.now()}-${sourceSha256}.json`;
    const preMigrateBackupPath = path.join(backupDir, backupName);
    if (!fs.existsSync(preMigrateBackupPath)) {
      fs.writeFileSync(preMigrateBackupPath, rawBytes, { mode: 0o600, flag: 'wx', flush: true });
    }

    const tempDbPath = path.join(this.dataDir, `tynk.sqlite.importing-${crypto.randomUUID()}`);
    let tempDb: DatabaseSync | undefined;
    try {
      tempDb = openConfiguredDb(tempDbPath);
      this.ensureSchemaAndMeta(tempDb, {
        importedFromSha256: sourceSha256,
        importedBackupFile: backupName,
      });

      tempDb.exec('BEGIN IMMEDIATE');
      try {
        insertWorkspaceData(tempDb, validated);
        tempDb.exec('COMMIT');
      } catch (err) {
        try {
          tempDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }

      // Re-read from temporary SQLite database and verify full structural & referential integrity.
      const imported = readWorkspaceData(tempDb);
      verifyImportedData(validated, imported);

      tempDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      tempDb.close();
      tempDb = undefined;

      // Remove temporary WAL/SHM before atomic swap.
      fs.rmSync(tempDbPath + '-wal', { force: true });
      fs.rmSync(tempDbPath + '-shm', { force: true });
      try {
        fs.chmodSync(tempDbPath, 0o600);
      } catch {
        // ignore
      }
      fs.renameSync(tempDbPath, this.dbPath);

      // Rename legacy state.json after verified swap so older 2.5 binaries cannot silently
      // read stale JSON while keeping the original file intact (and backed up in data/backups/).
      const migratedMarkerPath = this.legacyJsonPath + '.migrated';
      try {
        if (!fs.existsSync(migratedMarkerPath)) {
          fs.renameSync(this.legacyJsonPath, migratedMarkerPath);
        }
      } catch {
        // Backup in data/backups/ already holds the verified original copy.
      }

      return {
        migrated: true,
        sourcePath: this.legacyJsonPath,
        sourceSha256,
        preMigrateBackupPath,
        counts: {
          rooms: validated.rooms.length,
          agents: validated.agents.length,
          messages: validated.messages.length,
          tasks: validated.tasks.length,
          teams: validated.teams.length,
          artifacts: validated.artifacts.length,
          resources: validated.resources.length,
          mapNodes: validated.mapNodes.length,
          mapEdges: validated.mapEdges.length,
        },
      };
    } catch (err) {
      if (tempDb) {
        try {
          tempDb.close();
        } catch {
          // ignore
        }
      }
      cleanupSidecars(tempDbPath);
      throw new Error('Failed to migrate legacy state.json to SQLite; original file preserved untouched', {
        cause: err,
      });
    }
  }

  private ensureSchemaAndMeta(
    db: DatabaseSync,
    migrationInfo?: { importedFromSha256: string; importedBackupFile: string },
  ) {
    db.exec(SCHEMA_SQL);
    // Idempotent schema evolution for pre-F05 SQLite databases missing room_id / object_id on command_receipts.
    const receiptCols = new Set(
      (db.prepare('PRAGMA table_info(command_receipts)').all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!receiptCols.has('room_id')) {
      db.exec('ALTER TABLE command_receipts ADD COLUMN room_id TEXT;');
    }
    if (!receiptCols.has('object_id')) {
      db.exec('ALTER TABLE command_receipts ADD COLUMN object_id TEXT;');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_command_receipts_room ON command_receipts(room_id);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_command_receipts_object ON command_receipts(object_id);');
    const setMeta = db.prepare('INSERT OR IGNORE INTO workspace_meta (key, value) VALUES (?, ?)');
    setMeta.run('schema_version', SCHEMA_VERSION);
    setMeta.run('workspace_epoch', `ep_${crypto.randomUUID()}`);
    setMeta.run('commit_seq', '0');
    if (migrationInfo) {
      setMeta.run('imported_from_sha256', migrationInfo.importedFromSha256);
      setMeta.run('imported_backup_file', migrationInfo.importedBackupFile);
      setMeta.run('imported_at', new Date().toISOString());
    }
    db.prepare('INSERT OR IGNORE INTO sync_scopes (scope, last_seq, min_retained_seq) VALUES (?, 0, 1)').run('owner');
    db.prepare('INSERT OR IGNORE INTO sync_scopes (scope, last_seq, min_retained_seq) VALUES (?, 0, 1)').run('public');
  }

  private getMeta(key: string): string {
    const row = this.db.prepare('SELECT value FROM workspace_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? '';
  }

  private setMeta(key: string, value: string) {
    this.db.prepare('INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)').run(key, value);
  }

  loadAll(): StoredWorkspaceData {
    return readWorkspaceData(this.db);
  }

  getSyncMeta(scope = 'owner'): SyncSnapshotMeta {
    const workspaceEpoch = this.getMeta('workspace_epoch');
    const commitSeq = Number(this.getMeta('commit_seq') || '0');
    const row = this.db
      .prepare('SELECT last_seq, min_retained_seq FROM sync_scopes WHERE scope = ?')
      .get(scope) as { last_seq: number; min_retained_seq: number } | undefined;
    return {
      workspaceEpoch,
      commitSeq,
      scope,
      scopeSeq: row?.last_seq ?? 0,
      minRetainedScopeSeq: row?.min_retained_seq ?? 1,
      storageEngine: 'sqlite',
    };
  }

  listEventsAfter(scope: string, afterScopeSeq: number, limit = 500) {
    const meta = this.getSyncMeta(scope);
    const safeAfter = Math.max(0, Math.floor(afterScopeSeq));
    const expired = safeAfter > 0 && meta.scopeSeq > 0 && safeAfter < meta.minRetainedScopeSeq - 1;
    if (expired) {
      return {
        workspaceEpoch: meta.workspaceEpoch,
        expired: true,
        minRetainedScopeSeq: meta.minRetainedScopeSeq,
        latestScopeSeq: meta.scopeSeq,
        events: [] as SyncEventEnvelope[],
      };
    }
    const rows = this.db
      .prepare(
        `SELECT workspace_epoch, commit_seq, scope, scope_seq, event_id, event_type, object_id, room_id, command_id, visibility_json, payload_json, created_at
         FROM sync_events
         WHERE workspace_epoch = ? AND scope = ? AND scope_seq > ?
         ORDER BY scope_seq ASC
         LIMIT ?`,
      )
      .all(meta.workspaceEpoch, scope, safeAfter, limit) as Array<Record<string, unknown>>;

    const events: SyncEventEnvelope[] = rows.map((row) => ({
      workspaceEpoch: String(row.workspace_epoch),
      commitSeq: Number(row.commit_seq),
      scope: String(row.scope),
      scopeSeq: Number(row.scope_seq),
      eventId: String(row.event_id),
      eventType: String(row.event_type) as SyncEventEnvelope['eventType'],
      objectId: String(row.object_id),
      roomId: row.room_id ? String(row.room_id) : undefined,
      commandId: row.command_id ? String(row.command_id) : undefined,
      visibility: JSON.parse(String(row.visibility_json)),
      createdAt: Number(row.created_at),
      payload: JSON.parse(String(row.payload_json)),
    }));
    return {
      workspaceEpoch: meta.workspaceEpoch,
      expired: false,
      minRetainedScopeSeq: meta.minRetainedScopeSeq,
      latestScopeSeq: meta.scopeSeq,
      events,
    };
  }

  lookupCommand<TResult = unknown>(commandId: string, operation: string, payloadHash: string) {
    const existing = this.db
      .prepare(
        'SELECT operation, payload_hash, workspace_epoch, commit_seq, result_json FROM command_receipts WHERE command_id = ?',
      )
      .get(commandId) as
      | {
          operation: string;
          payload_hash: string;
          workspace_epoch: string;
          commit_seq: number;
          result_json: string;
        }
      | undefined;
    if (!existing) return { hit: false };
    if (existing.operation !== operation || existing.payload_hash !== payloadHash) {
      throw new CommandConflictError(commandId);
    }
    return {
      hit: true,
      result: JSON.parse(existing.result_json) as TResult,
      commitSeq: Number(existing.commit_seq),
      workspaceEpoch: String(existing.workspace_epoch),
    };
  }

  commit<TResult = unknown>(batch: StorageMutationBatch): CommitOutcome<TResult> {
    this.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const workspaceEpoch = this.getMeta('workspace_epoch');

      // Idempotency check inside the write transaction.
      if (batch.command) {
        const existing = this.db
          .prepare(
            'SELECT operation, payload_hash, workspace_epoch, commit_seq, result_json FROM command_receipts WHERE command_id = ?',
          )
          .get(batch.command.commandId) as
          | {
              operation: string;
              payload_hash: string;
              workspace_epoch: string;
              commit_seq: number;
              result_json: string;
            }
          | undefined;
        if (existing) {
          if (
            existing.operation !== batch.command.operation ||
            existing.payload_hash !== batch.command.payloadHash
          ) {
            throw new CommandConflictError(batch.command.commandId);
          }
          this.db.exec('COMMIT');
          committed = true;
          return {
            replayed: true,
            workspaceEpoch: String(existing.workspace_epoch),
            commitSeq: Number(existing.commit_seq),
            result: JSON.parse(existing.result_json) as TResult,
            events: [],
          };
        }
      }

      // Apply entity mutations
      if (batch.upsertRooms?.length) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO rooms (id, created_at, sort_order, pinned, json) VALUES (?, ?, ?, ?, ?)',
        );
        for (const r of batch.upsertRooms) {
          stmt.run(r.id, r.createdAt ?? 0, r.sortOrder ?? null, r.pinned ? 1 : 0, JSON.stringify(r));
        }
      }
      if (batch.deleteRoomIds?.length) {
        const stmt = this.db.prepare('DELETE FROM rooms WHERE id = ?');
        for (const id of batch.deleteRoomIds) stmt.run(id);
      }

      if (batch.upsertAgents?.length) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO agents (id, room_id, name, last_seen_at, json) VALUES (?, ?, ?, ?, ?)',
        );
        for (const a of batch.upsertAgents) {
          stmt.run(a.id, a.roomId, a.name, a.lastSeenAt ?? 0, JSON.stringify(a));
        }
      }
      if (batch.deleteAgentIds?.length) {
        const stmt = this.db.prepare('DELETE FROM agents WHERE id = ?');
        for (const id of batch.deleteAgentIds) stmt.run(id);
      }

      if (batch.upsertMessages?.length) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO messages (id, room_id, seq, created_at, whisper_to, whisper_seat_id, json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (const m of batch.upsertMessages) {
          stmt.run(
            m.id,
            m.roomId,
            m.seq ?? 0,
            m.createdAt ?? 0,
            m.whisperTo ?? null,
            m.whisperSeatId ?? null,
            JSON.stringify(m),
          );
        }
      }
      if (batch.deleteMessageIds?.length) {
        const stmt = this.db.prepare('DELETE FROM messages WHERE id = ?');
        for (const id of batch.deleteMessageIds) stmt.run(id);
      }

      if (batch.upsertTasks?.length) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO tasks (id, room_id, created_at, json) VALUES (?, ?, ?, ?)',
        );
        for (const t of batch.upsertTasks) {
          stmt.run(t.id, t.roomId, t.createdAt ?? 0, JSON.stringify(t));
        }
      }
      if (batch.deleteTaskIds?.length) {
        const stmt = this.db.prepare('DELETE FROM tasks WHERE id = ?');
        for (const id of batch.deleteTaskIds) stmt.run(id);
      }

      if (batch.upsertTeams?.length) {
        const stmt = this.db.prepare('INSERT OR REPLACE INTO teams (id, json) VALUES (?, ?)');
        for (const team of batch.upsertTeams) {
          stmt.run(team.id, JSON.stringify(team));
        }
      }
      if (batch.deleteTeamIds?.length) {
        const stmt = this.db.prepare('DELETE FROM teams WHERE id = ?');
        for (const id of batch.deleteTeamIds) stmt.run(id);
      }

      if (batch.upsertArtifacts?.length) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO artifacts (id, room_id, updated_at, json) VALUES (?, ?, ?, ?)',
        );
        for (const art of batch.upsertArtifacts) {
          stmt.run(art.id, art.roomId, art.updatedAt ?? 0, JSON.stringify(art));
        }
      }
      if (batch.deleteArtifactIds?.length) {
        const stmt = this.db.prepare('DELETE FROM artifacts WHERE id = ?');
        for (const id of batch.deleteArtifactIds) stmt.run(id);
      }

      if (batch.upsertResources?.length) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO resources (id, room_id, created_at, json) VALUES (?, ?, ?, ?)',
        );
        for (const res of batch.upsertResources) {
          stmt.run(res.id, res.roomId, res.createdAt ?? 0, JSON.stringify(res));
        }
      }
      if (batch.deleteResourceIds?.length) {
        const stmt = this.db.prepare('DELETE FROM resources WHERE id = ?');
        for (const id of batch.deleteResourceIds) stmt.run(id);
      }

      if (batch.upsertMapNodes?.length) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO map_nodes (id, room_id, created_at, json) VALUES (?, ?, ?, ?)',
        );
        for (const node of batch.upsertMapNodes) {
          stmt.run(node.id, node.roomId, node.createdAt ?? 0, JSON.stringify(node));
        }
      }
      if (batch.deleteMapNodeIds?.length) {
        const stmt = this.db.prepare('DELETE FROM map_nodes WHERE id = ?');
        for (const id of batch.deleteMapNodeIds) stmt.run(id);
      }

      if (batch.upsertMapEdges?.length) {
        const stmt = this.db.prepare(
          'INSERT OR REPLACE INTO map_edges (id, room_id, created_at, json) VALUES (?, ?, ?, ?)',
        );
        for (const edge of batch.upsertMapEdges) {
          stmt.run(edge.id, edge.roomId, edge.createdAt ?? 0, JSON.stringify(edge));
        }
      }
      if (batch.deleteMapEdgeIds?.length) {
        const stmt = this.db.prepare('DELETE FROM map_edges WHERE id = ?');
        for (const id of batch.deleteMapEdgeIds) stmt.run(id);
      }

      // Privacy & deletion scrubbing: remove historical sync event payloads AND command_receipts bodies
      // for deleted messages/resources/rooms so SQLite never retains a second copy bypassing deletion.
      const purgeObjIds = Array.from(
        new Set([
          ...(batch.purgeEventObjectIds ?? []),
          ...(batch.deleteMessageIds ?? []),
          ...(batch.deleteResourceIds ?? []),
        ]),
      );
      if (purgeObjIds.length) {
        const scrubObj = this.db.prepare(
          `UPDATE sync_events SET payload_json = '{"redacted":true}' WHERE object_id = ?`,
        );
        const findReceiptsByObj = this.db.prepare(
          `SELECT command_id, room_id, object_id, result_json FROM command_receipts
           WHERE object_id = ? OR (json_valid(result_json) AND json_extract(result_json, '$.id') = ?)`,
        );
        const updateReceipt = this.db.prepare(
          `UPDATE command_receipts SET result_json = ? WHERE command_id = ?`,
        );
        for (const id of purgeObjIds) {
          scrubObj.run(id);
          const rows = findReceiptsByObj.all(id, id) as Array<{
            command_id: string;
            room_id: string | null;
            object_id: string | null;
            result_json: string;
          }>;
          for (const row of rows) {
            let parsedRoomId = row.room_id ?? undefined;
            if (!parsedRoomId) {
              try {
                const parsed = JSON.parse(row.result_json) as { roomId?: unknown };
                if (typeof parsed?.roomId === 'string') parsedRoomId = parsed.roomId;
              } catch {
                // ignore malformed json
              }
            }
            updateReceipt.run(
              JSON.stringify({
                id: row.object_id ?? id,
                ...(parsedRoomId ? { roomId: parsedRoomId } : {}),
                deleted: true,
                redacted: true,
              }),
              row.command_id,
            );
          }
        }
        // Also scrub any legacy bulk `messages.restored` sync_events whose payload.messages contains deleted IDs
        const purgeObjSet = new Set(purgeObjIds);
        const restoredEventRows = this.db
          .prepare(`SELECT scope, scope_seq, payload_json FROM sync_events WHERE event_type = 'messages.restored'`)
          .all() as Array<{ scope: string; scope_seq: number; payload_json: string }>;
        if (restoredEventRows.length) {
          const updateRestoredEvent = this.db.prepare(
            `UPDATE sync_events SET payload_json = ? WHERE scope = ? AND scope_seq = ?`,
          );
          for (const row of restoredEventRows) {
            try {
              const parsed = JSON.parse(row.payload_json) as { messages?: Array<{ id?: string }>; [k: string]: unknown };
              if (!Array.isArray(parsed?.messages)) continue;
              const remaining = parsed.messages.filter((m) => !m?.id || !purgeObjSet.has(String(m.id)));
              if (remaining.length !== parsed.messages.length) {
                const nextJson =
                  remaining.length === 0
                    ? '{"redacted":true}'
                    : JSON.stringify({ ...parsed, messages: remaining });
                updateRestoredEvent.run(nextJson, row.scope, row.scope_seq);
              }
            } catch {
              // ignore non-JSON payload
            }
          }
        }
      }
      const purgeRoomIds = Array.from(
        new Set([...(batch.purgeEventRoomIds ?? []), ...(batch.deleteRoomIds ?? [])]),
      );
      if (purgeRoomIds.length) {
        const scrubRoom = this.db.prepare(
          `UPDATE sync_events SET payload_json = '{"redacted":true}' WHERE room_id = ?`,
        );
        const findReceiptsByRoom = this.db.prepare(
          `SELECT command_id, room_id, object_id, result_json FROM command_receipts
           WHERE room_id = ? OR (json_valid(result_json) AND json_extract(result_json, '$.roomId') = ?)`,
        );
        const updateReceipt = this.db.prepare(
          `UPDATE command_receipts SET result_json = ? WHERE command_id = ?`,
        );
        for (const roomId of purgeRoomIds) {
          scrubRoom.run(roomId);
          const rows = findReceiptsByRoom.all(roomId, roomId) as Array<{
            command_id: string;
            room_id: string | null;
            object_id: string | null;
            result_json: string;
          }>;
          for (const row of rows) {
            let parsedObjectId = row.object_id ?? undefined;
            if (!parsedObjectId) {
              try {
                const parsed = JSON.parse(row.result_json) as { id?: unknown };
                if (typeof parsed?.id === 'string') parsedObjectId = parsed.id;
              } catch {
                // ignore malformed json
              }
            }
            updateReceipt.run(
              JSON.stringify({
                ...(parsedObjectId ? { id: parsedObjectId } : {}),
                roomId,
                deleted: true,
                redacted: true,
              }),
              row.command_id,
            );
          }
        }
      }

      if (batch.finishAttempt) {
        const fa = batch.finishAttempt;
        const attRow = this.db
          .prepare('SELECT task_id, status FROM task_attempts WHERE attempt_id = ?')
          .get(fa.attemptId) as { task_id: string; status: string } | undefined;
        if (!attRow || !ACTIVE_ATTEMPT_STATUSES.has(attRow.status)) {
          throw new StaleAttemptError(attRow?.task_id ?? 'unknown', fa.attemptId);
        }
        const isTerminal =
          fa.status === 'completed' || fa.status === 'failed' || fa.status === 'cancelled';
        const attNow = Date.now();
        this.db
          .prepare(
            `UPDATE task_attempts
             SET status = ?,
                 outcome_summary = COALESCE(?, outcome_summary),
                 error_reason = COALESCE(?, error_reason),
                 updated_at = ?,
                 finished_at = ?
             WHERE attempt_id = ?`,
          )
          .run(
            fa.status,
            fa.outcomeSummary ?? null,
            fa.errorReason ?? null,
            attNow,
            isTerminal ? attNow : null,
            fa.attemptId,
          );
      }

      const nextCommitSeq = Number(this.getMeta('commit_seq') || '0') + 1;
      this.setMeta('commit_seq', String(nextCommitSeq));
      const now = Date.now();

      const emittedEvents: SyncEventEnvelope[] = [];
      if (batch.events?.length) {
        const ensureScope = this.db.prepare(
          'INSERT OR IGNORE INTO sync_scopes (scope, last_seq, min_retained_seq) VALUES (?, 0, 1)',
        );
        const getScope = this.db.prepare(
          'SELECT last_seq, min_retained_seq FROM sync_scopes WHERE scope = ?',
        );
        const updateScope = this.db.prepare(
          'UPDATE sync_scopes SET last_seq = ?, min_retained_seq = ? WHERE scope = ?',
        );
        const insertEvent = this.db.prepare(
          `INSERT INTO sync_events (
            scope, scope_seq, workspace_epoch, commit_seq, event_id, event_type,
            object_id, room_id, command_id, visibility_json, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const pruneEvents = this.db.prepare(
          'DELETE FROM sync_events WHERE scope = ? AND scope_seq < ?',
        );

        for (const spec of batch.events) {
          const eventId = `evt_${crypto.randomUUID()}`;
          const baseScopes = scopesForVisibility(spec.visibility);
          const scopeSet = new Set<string>(baseScopes);
          if (spec.visibility.level === 'public') {
            // Also fan out public events to known seat scopes so seat-scoped subscribers
            // receive both public events and their own private whispers with contiguous scopeSeq.
            const seatRows = spec.roomId
              ? (this.db.prepare('SELECT id FROM agents WHERE room_id = ?').all(spec.roomId) as Array<{ id: string }>)
              : (this.db.prepare('SELECT id FROM agents').all() as Array<{ id: string }>);
            for (const row of seatRows) {
              scopeSet.add(`seat:${row.id}`);
            }
          }
          const scopes = Array.from(scopeSet);
          const visJson = JSON.stringify(spec.visibility);
          const payloadJson = JSON.stringify(spec.payload ?? null);

          for (const scope of scopes) {
            ensureScope.run(scope);
            const cur = getScope.get(scope) as { last_seq: number; min_retained_seq: number };
            const nextScopeSeq = cur.last_seq + 1;
            let minRetained = cur.min_retained_seq;
            if (nextScopeSeq - minRetained + 1 > MAX_RETAINED_EVENTS_PER_SCOPE) {
              minRetained = nextScopeSeq - MAX_RETAINED_EVENTS_PER_SCOPE + 1;
              pruneEvents.run(scope, minRetained);
            }
            updateScope.run(nextScopeSeq, minRetained, scope);
            insertEvent.run(
              scope,
              nextScopeSeq,
              workspaceEpoch,
              nextCommitSeq,
              eventId,
              spec.eventType,
              spec.objectId,
              spec.roomId ?? null,
              batch.command?.commandId ?? null,
              visJson,
              payloadJson,
              now,
            );
            emittedEvents.push({
              workspaceEpoch,
              commitSeq: nextCommitSeq,
              scope,
              scopeSeq: nextScopeSeq,
              eventId,
              eventType: spec.eventType,
              objectId: spec.objectId,
              roomId: spec.roomId,
              commandId: batch.command?.commandId,
              visibility: spec.visibility,
              createdAt: now,
              payload: spec.payload,
            });
          }
        }
      }

      if (batch.command) {
        const resObj =
          batch.command.result && typeof batch.command.result === 'object'
            ? (batch.command.result as { id?: unknown; roomId?: unknown })
            : undefined;
        const receiptRoomId =
          batch.command.roomId ?? (typeof resObj?.roomId === 'string' ? resObj.roomId : null);
        const receiptObjectId =
          batch.command.objectId ?? (typeof resObj?.id === 'string' ? resObj.id : null);
        this.db
          .prepare(
            `INSERT INTO command_receipts (
              command_id, operation, payload_hash, workspace_epoch, commit_seq, room_id, object_id, result_json, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            batch.command.commandId,
            batch.command.operation,
            batch.command.payloadHash,
            workspaceEpoch,
            nextCommitSeq,
            receiptRoomId,
            receiptObjectId,
            JSON.stringify(batch.command.result ?? null),
            now,
          );
      }

      if (this.beforeCommitHook) this.beforeCommitHook();
      this.db.exec('COMMIT');
      committed = true;
      if (this.afterCommitHook) this.afterCommitHook();

      return {
        replayed: false,
        workspaceEpoch,
        commitSeq: nextCommitSeq,
        result: (batch.command?.result ?? undefined) as TResult,
        events: emittedEvents,
      };
    } catch (err) {
      if (!committed) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
      }
      throw err;
    }
  }

  replaceAll(data: StoredWorkspaceData, reason = 'reset'): SyncSnapshotMeta {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const table of [
        'rooms',
        'agents',
        'messages',
        'tasks',
        'teams',
        'artifacts',
        'resources',
        'map_nodes',
        'map_edges',
        'sync_events',
        'sync_scopes',
        'command_receipts',
      ]) {
        this.db.exec(`DELETE FROM ${table}`);
      }
      insertWorkspaceData(this.db, data);
      const nextEpoch = `ep_${crypto.randomUUID()}`;
      this.setMeta('workspace_epoch', nextEpoch);
      this.setMeta('commit_seq', '0');
      this.setMeta('epoch_reason', reason);
      this.db.prepare('INSERT INTO sync_scopes (scope, last_seq, min_retained_seq) VALUES (?, 0, 1)').run('owner');
      this.db.prepare('INSERT INTO sync_scopes (scope, last_seq, min_retained_seq) VALUES (?, 0, 1)').run('public');
      this.db.exec('COMMIT');
      return this.getSyncMeta('owner');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  claimAttempt(input: {
    attemptId?: string;
    taskId: string;
    roomId: string;
    seatId: string;
    step: TaskAttemptRecord['step'];
    leaseMs?: number;
    providerSessionId?: string;
    workerPid?: number;
  }): TaskAttemptRecord {
    const attemptId = input.attemptId ?? `att_${crypto.randomUUID()}`;
    const now = Date.now();
    const leaseExpiresAt = now + (input.leaseMs ?? 180_000);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO task_attempts (
            attempt_id, task_id, room_id, seat_id, step, status, external_call_dispatched,
            provider_session_id, worker_pid, lease_expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'claimed', 0, ?, ?, ?, ?, ?)`,
        )
        .run(
          attemptId,
          input.taskId,
          input.roomId,
          input.seatId,
          input.step,
          input.providerSessionId ?? null,
          input.workerPid ?? null,
          leaseExpiresAt,
          now,
          now,
        );
      this.db.exec('COMMIT');
      return this.getAttempt(attemptId)!;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('UNIQUE constraint failed') || msg.includes('idx_task_attempts_one_active')) {
        throw new AttemptAlreadyClaimedError(input.taskId);
      }
      throw err;
    }
  }

  markAttemptRunning(
    attemptId: string,
    patch?: {
      externalCallDispatched?: boolean;
      providerSessionId?: string;
      workerPid?: number;
      leaseMs?: number;
    },
  ): TaskAttemptRecord {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT * FROM task_attempts WHERE attempt_id = ?')
        .get(attemptId) as Record<string, unknown> | undefined;
      if (!row || (row.status !== 'claimed' && row.status !== 'running')) {
        throw new StaleAttemptError(String(row?.task_id ?? 'unknown'), attemptId);
      }
      const externalCallDispatched = patch?.externalCallDispatched
        ? 1
        : Number(row.external_call_dispatched || 0);
      const providerSessionId =
        patch?.providerSessionId !== undefined
          ? patch.providerSessionId
          : (row.provider_session_id as string | null);
      const workerPid =
        patch?.workerPid !== undefined ? patch.workerPid : (row.worker_pid as number | null);
      const leaseExpiresAt = patch?.leaseMs
        ? now + patch.leaseMs
        : (row.lease_expires_at as number | null);
      this.db
        .prepare(
          `UPDATE task_attempts
           SET status = 'running',
               external_call_dispatched = ?,
               provider_session_id = ?,
               worker_pid = ?,
               lease_expires_at = ?,
               updated_at = ?
           WHERE attempt_id = ?`,
        )
        .run(externalCallDispatched, providerSessionId ?? null, workerPid ?? null, leaseExpiresAt ?? null, now, attemptId);
      this.db.exec('COMMIT');
      return this.getAttempt(attemptId)!;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  heartbeatAttempt(attemptId: string, leaseMs: number): TaskAttemptRecord {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT task_id, status FROM task_attempts WHERE attempt_id = ?')
        .get(attemptId) as { task_id: string; status: string } | undefined;
      if (!row || (row.status !== 'claimed' && row.status !== 'running')) {
        throw new StaleAttemptError(row?.task_id ?? 'unknown', attemptId);
      }
      this.db
        .prepare('UPDATE task_attempts SET lease_expires_at = ?, updated_at = ? WHERE attempt_id = ?')
        .run(now + leaseMs, now, attemptId);
      this.db.exec('COMMIT');
      return this.getAttempt(attemptId)!;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  finishAttempt(
    attemptId: string,
    status: 'completed' | 'failed' | 'cancelled' | 'waiting_approval' | 'needs_verification',
    detail?: { outcomeSummary?: string; errorReason?: string },
  ): TaskAttemptRecord {
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT task_id, status FROM task_attempts WHERE attempt_id = ?')
        .get(attemptId) as { task_id: string; status: string } | undefined;
      if (!row || !ACTIVE_ATTEMPT_STATUSES.has(row.status)) {
        throw new StaleAttemptError(row?.task_id ?? 'unknown', attemptId);
      }
      const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled';
      this.db
        .prepare(
          `UPDATE task_attempts
           SET status = ?,
               outcome_summary = COALESCE(?, outcome_summary),
               error_reason = COALESCE(?, error_reason),
               updated_at = ?,
               finished_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          status,
          detail?.outcomeSummary ?? null,
          detail?.errorReason ?? null,
          now,
          isTerminal ? now : null,
          attemptId,
        );
      this.db.exec('COMMIT');
      return this.getAttempt(attemptId)!;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  getAttempt(attemptId: string): TaskAttemptRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM task_attempts WHERE attempt_id = ?')
      .get(attemptId) as Record<string, unknown> | undefined;
    return row ? mapAttemptRow(row) : undefined;
  }

  listAttempts(filter?: { roomId?: string; taskId?: string; activeOnly?: boolean }): TaskAttemptRecord[] {
    const clauses: string[] = [];
    const params: Array<string> = [];
    if (filter?.roomId) {
      clauses.push('room_id = ?');
      params.push(filter.roomId);
    }
    if (filter?.taskId) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter?.activeOnly) {
      clauses.push(`status IN ('queued', 'claimed', 'running', 'waiting_approval', 'needs_verification')`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM task_attempts ${where} ORDER BY created_at ASC`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(mapAttemptRow);
  }

  reconcileAttemptsOnBoot(now = Date.now()): TaskAttemptRecord[] {
    this.db.exec('BEGIN IMMEDIATE');
    const updated: TaskAttemptRecord[] = [];
    try {
      const active = this.db
        .prepare(`SELECT * FROM task_attempts WHERE status IN ('claimed', 'running')`)
        .all() as Array<Record<string, unknown>>;
      for (const row of active) {
        const attempt = mapAttemptRow(row);
        if (attempt.externalCallDispatched) {
          // External call already left the process; outcome is unknown -> needs_verification.
          // Never auto-reissue model calls, duplicate file writes, or re-merge branches.
          this.db
            .prepare(
              `UPDATE task_attempts
               SET status = 'needs_verification',
                   error_reason = COALESCE(error_reason, 'Hub restarted after external call was dispatched; manual verification required'),
                   updated_at = ?
               WHERE attempt_id = ?`,
            )
            .run(now, attempt.attemptId);
        } else {
          // Claimed before any external side-effect was dispatched -> safe to close as failed/interrupted.
          this.db
            .prepare(
              `UPDATE task_attempts
               SET status = 'failed',
                   error_reason = COALESCE(error_reason, 'Hub restarted before external execution started'),
                   updated_at = ?,
                   finished_at = ?
               WHERE attempt_id = ?`,
            )
            .run(now, now, attempt.attemptId);
        }
        updated.push(this.getAttempt(attempt.attemptId)!);
      }
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  saveCouncilRun(run: CouncilRunRecord): CouncilRunRecord {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO council_runs (id, room_id, status, updated_at, json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(run.id, run.roomId, run.status, run.updatedAt, JSON.stringify(run));
    return run;
  }

  getCouncilRun(id: string): CouncilRunRecord | undefined {
    const row = this.db.prepare('SELECT json FROM council_runs WHERE id = ?').get(id) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as CouncilRunRecord) : undefined;
  }

  listCouncilRuns(roomId: string): CouncilRunRecord[] {
    const rows = this.db
      .prepare('SELECT json FROM council_runs WHERE room_id = ? ORDER BY updated_at DESC')
      .all(roomId) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as CouncilRunRecord);
  }

  async backup(): Promise<BackupArtifact> {
    const dir = path.join(this.dataDir, 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpFile = path.join(dir, `.tynk-backup-${crypto.randomUUID()}.sqlite`);
    try {
      // Use Node 24's official SQLite online backup API so WAL transactions are never missed.
      await sqliteBackup(this.db, tmpFile);
      const bytes = fs.readFileSync(tmpFile);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      const name = `state-${Date.now()}-${sha256}.sqlite`;
      const finalPath = path.join(dir, name);
      try {
        fs.chmodSync(tmpFile, 0o600);
      } catch {
        // ignore
      }
      fs.renameSync(tmpFile, finalPath);
      return { file: finalPath, name, bytes: bytes.byteLength, format: 'sqlite', sha256 };
    } catch (err) {
      cleanupSidecars(tmpFile);
      throw err;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {
      // ignore
    }
    this.db.close();
  }
}

export async function exportSqliteToJsonDowngrade(dataDir: string): Promise<{
  preDowngradeBackupPath: string;
  jsonPath: string;
  archivedSqlitePath: string;
  counts: {
    rooms: number;
    agents: number;
    messages: number;
    tasks: number;
    teams: number;
    artifacts: number;
    resources: number;
    mapNodes: number;
    mapEdges: number;
  };
}> {
  const dbPath = path.join(dataDir, 'tynk.sqlite');
  const jsonPath = path.join(dataDir, 'state.json');
  if (!fs.existsSync(dbPath)) {
    throw new Error(`No SQLite database found at ${dbPath}`);
  }
  const db = openConfiguredDb(dbPath);
  let preDowngradeBackupPath = '';
  try {
    const check = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    if (check?.quick_check !== 'ok') {
      throw new Error(`SQLite integrity check failed: ${check?.quick_check ?? 'unknown'}`);
    }
    // 1. Consistent online backup of current SQLite DB BEFORE exporting/downgrading.
    const backupsDir = path.join(dataDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    const tmpBackup = path.join(backupsDir, `.pre-downgrade-${crypto.randomUUID()}.sqlite`);
    try {
      await sqliteBackup(db, tmpBackup);
      const bBytes = fs.readFileSync(tmpBackup);
      const bSha = crypto.createHash('sha256').update(bBytes).digest('hex');
      preDowngradeBackupPath = path.join(backupsDir, `pre-downgrade-${Date.now()}-${bSha}.sqlite`);
      try { fs.chmodSync(tmpBackup, 0o600); } catch {}
      fs.renameSync(tmpBackup, preDowngradeBackupPath);
    } catch (err) {
      cleanupSidecars(tmpBackup);
      throw err;
    }

    // 2. Read full workspace data & pause all rooms/teams so downgrade never auto-re-runs tasks.
    const raw = readWorkspaceData(db);
    const exported: StoredWorkspaceData = {
      ...raw,
      rooms: raw.rooms.map((r) => ({ ...r, paused: true })),
      teams: raw.teams.map((t) => ({ ...t, paused: true })),
    };

    const payload = JSON.stringify(exported, null, 2);
    const tmpJson = path.join(dataDir, `state.json.downgrading-${crypto.randomUUID()}`);
    try {
      fs.writeFileSync(tmpJson, payload, { flag: 'wx', mode: 0o600, flush: true });
      const reparsed = validateJsonWorkspace(JSON.parse(fs.readFileSync(tmpJson, 'utf8')));
      verifyImportedData(exported, reparsed);
      fs.renameSync(tmpJson, jsonPath);
    } catch (err) {
      fs.rmSync(tmpJson, { force: true });
      throw err;
    }

    // 3. Flush WAL and move SQLite aside cleanly so JSON mode can open without split-brain.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.close();

    const archivedSqlitePath = path.join(dataDir, `tynk.sqlite.downgraded-${Date.now()}`);
    fs.rmSync(dbPath + '-wal', { force: true });
    fs.rmSync(dbPath + '-shm', { force: true });
    fs.renameSync(dbPath, archivedSqlitePath);
    fs.rmSync(path.join(dataDir, 'state.json.migrated'), { force: true });

    return {
      preDowngradeBackupPath,
      jsonPath,
      archivedSqlitePath,
      counts: {
        rooms: exported.rooms.length,
        agents: exported.agents.length,
        messages: exported.messages.length,
        tasks: exported.tasks.length,
        teams: exported.teams.length,
        artifacts: exported.artifacts.length,
        resources: exported.resources.length,
        mapNodes: exported.mapNodes.length,
        mapEdges: exported.mapEdges.length,
      },
    };
  } catch (err) {
    try { db.close(); } catch {}
    throw err;
  }
}

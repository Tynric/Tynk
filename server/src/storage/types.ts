import type { Project } from '../../../v2/hub-core/model.js';
import type {
  AgentSeat,
  Artifact,
  ChatMessage,
  ProjectMapEdge,
  ProjectMapNode,
  Room,
  RoomTask,
  SharedResource,
} from '../types.js';
import type {
  SyncEventEnvelope,
  SyncEventType,
  SyncSnapshotMeta,
  SyncVisibility,
  TaskAttemptRecord,
} from './protocol.js';

export type StoredResource = SharedResource & { archive?: ChatMessage[] };
export type StoredMessage = ChatMessage & { restored?: boolean; whisperSeatId?: string };

export interface StoredWorkspaceData {
  rooms: Room[];
  agents: AgentSeat[];
  messages: StoredMessage[];
  tasks: RoomTask[];
  teams: Project[];
  artifacts: Artifact[];
  resources: StoredResource[];
  mapNodes: ProjectMapNode[];
  mapEdges: ProjectMapEdge[];
}

export interface EventWriteSpec {
  eventType: SyncEventType;
  objectId: string;
  roomId?: string;
  visibility: SyncVisibility;
  payload: unknown;
}

export interface StorageMutationBatch {
  command?: {
    commandId: string;
    operation: string;
    payloadHash: string;
    roomId?: string;
    objectId?: string;
    result: unknown;
  };
  upsertRooms?: Room[];
  deleteRoomIds?: string[];
  upsertAgents?: AgentSeat[];
  deleteAgentIds?: string[];
  upsertMessages?: StoredMessage[];
  deleteMessageIds?: string[];
  upsertTasks?: RoomTask[];
  deleteTaskIds?: string[];
  upsertTeams?: Project[];
  deleteTeamIds?: string[];
  upsertArtifacts?: Artifact[];
  deleteArtifactIds?: string[];
  upsertResources?: StoredResource[];
  deleteResourceIds?: string[];
  upsertMapNodes?: ProjectMapNode[];
  deleteMapNodeIds?: string[];
  upsertMapEdges?: ProjectMapEdge[];
  deleteMapEdgeIds?: string[];
  purgeEventRoomIds?: string[];
  purgeEventObjectIds?: string[];
  finishAttempt?: {
    attemptId: string;
    status: 'completed' | 'failed' | 'cancelled' | 'waiting_approval' | 'needs_verification';
    outcomeSummary?: string;
    errorReason?: string;
  };
  events?: EventWriteSpec[];
}

export interface CommitOutcome<TResult = unknown> {
  replayed: boolean;
  workspaceEpoch: string;
  commitSeq: number;
  result: TResult;
  events: SyncEventEnvelope[];
}

export interface MigrationReport {
  migrated: boolean;
  sourcePath?: string;
  sourceSha256?: string;
  preMigrateBackupPath?: string;
  counts?: {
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
}

export interface BackupArtifact {
  file: string;
  name: string;
  bytes: number;
  format: 'sqlite' | 'json';
  sha256: string;
}

export interface CouncilRunRecord {
  id: string;
  roomId: string;
  question: string;
  participants: string[];
  status: 'pending' | 'proposing' | 'reviewing' | 'synthesizing' | 'completed' | 'failed' | 'cancelled';
  maxCalls: number;
  callsUsed: number;
  proposals: Record<string, { engine: string; status: 'pending' | 'done' | 'failed'; text?: string; error?: string; updatedAt: number }>;
  reviews: Record<string, { engine: string; status: 'pending' | 'done' | 'failed'; text?: string; error?: string; updatedAt: number }>;
  synthesis?: { engine: string; status: 'pending' | 'done' | 'failed'; text?: string; error?: string; updatedAt: number };
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceStorage {
  readonly engine: 'sqlite' | 'json';
  readonly dataDir: string;
  readonly dbPath: string;
  readonly migrationReport: MigrationReport;

  loadAll(): StoredWorkspaceData;
  getSyncMeta(scope?: string): SyncSnapshotMeta;
  listEventsAfter(scope: string, afterScopeSeq: number, limit?: number): {
    workspaceEpoch: string;
    expired: boolean;
    minRetainedScopeSeq: number;
    latestScopeSeq: number;
    events: SyncEventEnvelope[];
  };
  lookupCommand<TResult = unknown>(commandId: string, operation: string, payloadHash: string): {
    hit: boolean;
    result?: TResult;
    commitSeq?: number;
    workspaceEpoch?: string;
  };
  commit<TResult = unknown>(batch: StorageMutationBatch): CommitOutcome<TResult>;
  replaceAll(data: StoredWorkspaceData, reason?: string): SyncSnapshotMeta;

  // Task attempt exclusivity & recovery tracking
  claimAttempt(input: {
    attemptId?: string;
    taskId: string;
    roomId: string;
    seatId: string;
    step: TaskAttemptRecord['step'];
    leaseMs?: number;
    providerSessionId?: string;
    workerPid?: number;
  }): TaskAttemptRecord;
  markAttemptRunning(attemptId: string, patch?: { externalCallDispatched?: boolean; providerSessionId?: string; workerPid?: number; leaseMs?: number }): TaskAttemptRecord;
  heartbeatAttempt(attemptId: string, leaseMs: number): TaskAttemptRecord;
  finishAttempt(attemptId: string, status: 'completed' | 'failed' | 'cancelled' | 'waiting_approval' | 'needs_verification', detail?: { outcomeSummary?: string; errorReason?: string }): TaskAttemptRecord;
  getAttempt(attemptId: string): TaskAttemptRecord | undefined;
  listAttempts(filter?: { roomId?: string; taskId?: string; activeOnly?: boolean }): TaskAttemptRecord[];
  reconcileAttemptsOnBoot(now?: number): TaskAttemptRecord[];

  // Server-staged council runs (C3)
  saveCouncilRun(run: CouncilRunRecord): CouncilRunRecord;
  getCouncilRun(id: string): CouncilRunRecord | undefined;
  listCouncilRuns(roomId: string): CouncilRunRecord[];

  backup(): Promise<BackupArtifact>;
  close(): void;
}

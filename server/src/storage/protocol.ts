import crypto from 'node:crypto';

export type SyncVisibilityLevel = 'public' | 'private_seat' | 'workspace_owner';

export interface SyncVisibility {
  level: SyncVisibilityLevel;
  roomId?: string;
  seatId?: string;
}

export type SyncEventType =
  | 'message.created'
  | 'message.updated'
  | 'message.deleted'
  | 'message.reaction'
  | 'messages.cleared'
  | 'messages.restored'
  | 'room.created'
  | 'room.updated'
  | 'room.deleted'
  | 'rooms.reordered'
  | 'agent.upserted'
  | 'agent.deleted'
  | 'task.upserted'
  | 'task.deleted'
  | 'team.updated'
  | 'artifact.upserted'
  | 'resource.upserted'
  | 'resource.deleted'
  | 'map.node_upserted'
  | 'map.edge_upserted'
  | 'council.updated'
  | 'workspace.reset';

export interface SyncEventEnvelope<TPayload = unknown> {
  workspaceEpoch: string;
  commitSeq: number;
  scope: string;
  scopeSeq: number;
  eventId: string;
  eventType: SyncEventType;
  objectId: string;
  roomId?: string;
  commandId?: string;
  visibility: SyncVisibility;
  createdAt: number;
  payload: TPayload;
}

export interface SyncSnapshotMeta {
  workspaceEpoch: string;
  commitSeq: number;
  scope: string;
  scopeSeq: number;
  minRetainedScopeSeq: number;
  storageEngine: 'sqlite' | 'json';
}

export type RecoveryTaskStatus =
  | 'queued'
  | 'claimed'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'needs_verification';

export interface TaskAttemptRecord {
  attemptId: string;
  taskId: string;
  roomId: string;
  seatId: string;
  step: 'execute' | 'review' | 'integrate' | 'chat_wake';
  status: RecoveryTaskStatus;
  externalCallDispatched: boolean;
  providerSessionId?: string;
  workerPid?: number;
  leaseExpiresAt?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  outcomeSummary?: string;
  errorReason?: string;
}

export interface CommandReceipt<TResult = unknown> {
  commandId: string;
  operation: string;
  payloadHash: string;
  workspaceEpoch: string;
  commitSeq: number;
  result: TResult;
  createdAt: number;
}

export class CommandConflictError extends Error {
  readonly code = 'COMMAND_CONFLICT';
  constructor(commandId: string) {
    super(`Command ID "${commandId}" was already committed with different parameters`);
    this.name = 'CommandConflictError';
  }
}

export class StaleAttemptError extends Error {
  readonly code = 'STALE_ATTEMPT';
  constructor(taskId: string, attemptId: string) {
    super(`Attempt "${attemptId}" is no longer active for task "${taskId}"`);
    this.name = 'StaleAttemptError';
  }
}

export class AttemptAlreadyClaimedError extends Error {
  readonly code = 'ATTEMPT_ALREADY_CLAIMED';
  constructor(taskId: string) {
    super(`Task "${taskId}" already has an active attempt`);
    this.name = 'AttemptAlreadyClaimedError';
  }
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = canonicalize(v);
  }
  return out;
}

export function fingerprintCommandPayload(operation: string, payload: unknown): string {
  const normalized = JSON.stringify({ op: operation, payload: canonicalize(payload) });
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

export function scopesForVisibility(visibility: SyncVisibility): string[] {
  if (visibility.level === 'public') {
    return ['owner', 'public'];
  }
  if (visibility.level === 'private_seat' && visibility.seatId) {
    return ['owner', `seat:${visibility.seatId}`];
  }
  return ['owner'];
}

export function isVisibleToScope(visibility: SyncVisibility, scope: string): boolean {
  if (scope === 'owner') return true;
  if (visibility.level === 'public') return true;
  if (visibility.level === 'private_seat' && visibility.seatId) {
    return scope === `seat:${visibility.seatId}`;
  }
  return false;
}

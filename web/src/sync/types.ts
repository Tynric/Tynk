import type {
  AgentSeat,
  Artifact,
  ChatMessage,
  ProjectMapEdge,
  ProjectMapNode,
  Room,
  RoomTask,
  SharedResource,
  WorkspaceSnapshot,
} from '../types';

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

export type LibraryResource = SharedResource & { archiveCount?: number };

export interface SyncWorkspaceData {
  rooms: Room[];
  agents: AgentSeat[];
  messages: ChatMessage[];
  tasks: RoomTask[];
  artifacts: Artifact[];
  resources: LibraryResource[];
  mapNodes: ProjectMapNode[];
  mapEdges: ProjectMapEdge[];
}

export interface SnapshotWithSync extends WorkspaceSnapshot {
  sync?: SyncSnapshotMeta;
}

export type ResyncReason = 'epoch_mismatch' | 'gap_detected' | 'cursor_expired' | 'reset_event' | 'slow_consumer';

export interface SyncClientState {
  workspaceEpoch: string | null;
  scope: string;
  lastAppliedScopeSeq: number;
  data: SyncWorkspaceData;
  buffered: Record<number, SyncEventEnvelope>;
  needsResync: boolean;
  resyncReason: ResyncReason | null;
}

export type MergeAction =
  | 'applied'
  | 'buffered'
  | 'ignored_duplicate'
  | 'ignored_unauthorized'
  | 'resync_required';

export interface MergeResult {
  state: SyncClientState;
  action: MergeAction;
  appliedCount: number;
  resyncReason?: ResyncReason;
}

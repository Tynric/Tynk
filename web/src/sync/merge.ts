import type {
  AgentSeat,
  Artifact,
  ChatMessage,
  ProjectMapEdge,
  ProjectMapNode,
  Room,
  RoomTask,
} from '../types';
import type {
  LibraryResource,
  MergeResult,
  SnapshotWithSync,
  SyncClientState,
  SyncEventEnvelope,
  SyncVisibility,
  SyncWorkspaceData,
} from './types';

const MAX_REORDER_GAP = 16;
const MAX_BUFFERED_EVENTS = 64;

export function shouldAcceptVisibility(visibility: SyncVisibility | undefined, scope: string): boolean {
  if (!visibility) return true;
  if (scope === 'owner') return true;
  if (visibility.level === 'public') return true;
  if (visibility.level === 'private_seat' && visibility.seatId) {
    return scope === `seat:${visibility.seatId}`;
  }
  return false;
}

export function createInitialSyncState(scope = 'owner'): SyncClientState {
  return {
    workspaceEpoch: null,
    scope,
    lastAppliedScopeSeq: 0,
    data: {
      rooms: [],
      agents: [],
      messages: [],
      tasks: [],
      artifacts: [],
      resources: [],
      mapNodes: [],
      mapEdges: [],
    },
    buffered: {},
    needsResync: false,
    resyncReason: null,
  };
}

function sortRooms(rooms: Room[]): Room[] {
  return [...rooms].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
    const oa = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
    const ob = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    return a.createdAt - b.createdAt;
  });
}

function sortMessages(messages: ChatMessage[]): ChatMessage[] {
  return [...messages].sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq || a.id.localeCompare(b.id));
}

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...list, item];
  const next = list.slice();
  next[idx] = item;
  return next;
}

export function applySnapshot(prev: SyncClientState, snap: SnapshotWithSync): SyncClientState {
  const roomsWithTeams = snap.rooms.map((room) => ({
    ...room,
    team: snap.teams?.find((t) => t.id === room.id) ?? room.team,
  }));
  const filteredMessages =
    prev.scope === 'owner'
      ? snap.messages
      : snap.messages.filter((m) => {
          if (!m.whisperTo) return true;
          const seatId = (m as ChatMessage & { whisperSeatId?: string }).whisperSeatId;
          return Boolean(seatId && prev.scope === `seat:${seatId}`);
        });

  return {
    workspaceEpoch: snap.sync?.workspaceEpoch ?? prev.workspaceEpoch ?? 'legacy',
    scope: snap.sync?.scope ?? prev.scope,
    lastAppliedScopeSeq: snap.sync?.scopeSeq ?? prev.lastAppliedScopeSeq,
    data: {
      rooms: sortRooms(roomsWithTeams),
      agents: [...snap.agents].sort((a, b) => b.lastSeenAt - a.lastSeenAt),
      messages: sortMessages(filteredMessages),
      tasks: [...snap.tasks].sort((a, b) => a.createdAt - b.createdAt),
      artifacts: [...snap.artifacts].sort((a, b) => b.updatedAt - a.updatedAt),
      resources: [...snap.resources].sort((a, b) => b.createdAt - a.createdAt),
      mapNodes: [...(snap.mapNodes ?? [])].sort((a, b) => a.createdAt - b.createdAt),
      mapEdges: [...(snap.mapEdges ?? [])].sort((a, b) => a.createdAt - b.createdAt),
    },
    buffered: {},
    needsResync: false,
    resyncReason: null,
  };
}

function applySinglePayload(data: SyncWorkspaceData, event: SyncEventEnvelope): SyncWorkspaceData {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  switch (event.eventType) {
    case 'message.created':
    case 'message.updated':
    case 'message.reaction': {
      const message = payload.message as ChatMessage | undefined;
      if (!message) return data;
      const messages = sortMessages(upsertById(data.messages, message));
      const roomSeqCounter = typeof payload.roomSeqCounter === 'number' ? payload.roomSeqCounter : undefined;
      const rooms =
        roomSeqCounter !== undefined
          ? data.rooms.map((r) =>
              r.id === message.roomId ? { ...r, seqCounter: Math.max(r.seqCounter, roomSeqCounter) } : r,
            )
          : data.rooms;
      return { ...data, rooms, messages };
    }
    case 'message.deleted': {
      const ids = Array.isArray(payload.messageIds)
        ? new Set(payload.messageIds.map(String))
        : new Set([event.objectId]);
      return { ...data, messages: data.messages.filter((m) => !ids.has(m.id)) };
    }
    case 'messages.cleared': {
      const ids = new Set(Array.isArray(payload.messageIds) ? payload.messageIds.map(String) : []);
      const updatedRoom = payload.room as Room | undefined;
      const rooms = updatedRoom
        ? data.rooms.map((r) => (r.id === updatedRoom.id ? { ...updatedRoom, team: r.team } : r))
        : data.rooms;
      return {
        ...data,
        rooms,
        messages: data.messages.filter((m) => !ids.has(m.id)),
      };
    }
    case 'messages.restored': {
      const restored = Array.isArray(payload.messages) ? (payload.messages as ChatMessage[]) : [];
      const updatedRoom = payload.room as Room | undefined;
      let messages = data.messages;
      for (const m of restored) {
        messages = upsertById(messages, m);
      }
      const rooms = updatedRoom
        ? data.rooms.map((r) => (r.id === updatedRoom.id ? { ...updatedRoom, team: r.team } : r))
        : data.rooms;
      return { ...data, rooms, messages: sortMessages(messages) };
    }
    case 'room.created':
    case 'room.updated': {
      const room = payload.room as Room | undefined;
      if (!room) return data;
      const prevRoom = data.rooms.find((r) => r.id === room.id);
      const mergedRoom: Room = { ...room, team: room.team ?? prevRoom?.team };
      return { ...data, rooms: sortRooms(upsertById(data.rooms, mergedRoom)) };
    }
    case 'room.deleted': {
      const roomId = String(payload.roomId || event.objectId);
      return {
        rooms: data.rooms.filter((r) => r.id !== roomId),
        agents: data.agents.filter((a) => a.roomId !== roomId),
        messages: data.messages.filter((m) => m.roomId !== roomId),
        tasks: data.tasks.filter((t) => t.roomId !== roomId),
        artifacts: data.artifacts.filter((a) => a.roomId !== roomId),
        resources: data.resources.filter((r) => r.roomId !== roomId),
        mapNodes: data.mapNodes.filter((n) => n.roomId !== roomId),
        mapEdges: data.mapEdges.filter((e) => e.roomId !== roomId),
      };
    }
    case 'rooms.reordered': {
      const roomIds = Array.isArray(payload.roomIds) ? payload.roomIds.map(String) : [];
      const orderMap = new Map(roomIds.map((id, idx) => [id, idx]));
      const rooms = data.rooms.map((r) => (orderMap.has(r.id) ? { ...r, sortOrder: orderMap.get(r.id) } : r));
      return { ...data, rooms: sortRooms(rooms) };
    }
    case 'agent.upserted': {
      const agent = payload.agent as AgentSeat | undefined;
      if (!agent) return data;
      const agents = upsertById(data.agents, agent).sort((a, b) => b.lastSeenAt - a.lastSeenAt);
      return { ...data, agents };
    }
    case 'agent.deleted': {
      const agentId = String(payload.agentId || event.objectId);
      return { ...data, agents: data.agents.filter((a) => a.id !== agentId) };
    }
    case 'task.upserted': {
      const task = payload.task as RoomTask | undefined;
      if (!task) return data;
      const tasks = upsertById(data.tasks, task).sort((a, b) => a.createdAt - b.createdAt);
      return { ...data, tasks };
    }
    case 'task.deleted': {
      const taskId = String(payload.taskId || event.objectId);
      return { ...data, tasks: data.tasks.filter((t) => t.id !== taskId) };
    }
    case 'team.updated': {
      const team = payload.team as NonNullable<Room['team']> | undefined;
      if (!team) return data;
      const rooms = data.rooms.map((r) => (r.id === team.id ? { ...r, team } : r));
      return { ...data, rooms };
    }
    case 'artifact.upserted': {
      const artifact = payload.artifact as Artifact | undefined;
      if (!artifact) return data;
      const artifacts = upsertById(data.artifacts, artifact).sort((a, b) => b.updatedAt - a.updatedAt);
      return { ...data, artifacts };
    }
    case 'resource.upserted': {
      const resource = payload.resource as LibraryResource | undefined;
      if (!resource) return data;
      const resources = upsertById(data.resources, resource).sort((a, b) => b.createdAt - a.createdAt);
      return { ...data, resources };
    }
    case 'resource.deleted': {
      const resourceId = String(payload.resourceId || event.objectId);
      return { ...data, resources: data.resources.filter((r) => r.id !== resourceId) };
    }
    case 'map.node_upserted': {
      const node = payload.node as ProjectMapNode | undefined;
      const edge = payload.edge as ProjectMapEdge | undefined;
      const roomId = String(payload.roomId || event.roomId || '');
      const currentMapNodeId = payload.currentMapNodeId as string | null | undefined;
      const mapNodes = node
        ? upsertById(data.mapNodes, node).sort((a, b) => a.createdAt - b.createdAt)
        : data.mapNodes;
      const mapEdges = edge
        ? upsertById(data.mapEdges, edge).sort((a, b) => a.createdAt - b.createdAt)
        : data.mapEdges;
      const rooms =
        roomId && currentMapNodeId !== undefined
          ? data.rooms.map((r) => (r.id === roomId ? { ...r, currentMapNodeId } : r))
          : data.rooms;
      return { ...data, rooms, mapNodes, mapEdges };
    }
    case 'map.edge_upserted': {
      const edge = payload.edge as ProjectMapEdge | undefined;
      if (!edge) return data;
      const mapEdges = upsertById(data.mapEdges, edge).sort((a, b) => a.createdAt - b.createdAt);
      return { ...data, mapEdges };
    }
    default:
      return data;
  }
}

export function applySyncEvent(state: SyncClientState, event: SyncEventEnvelope): MergeResult {
  // 1. Permission / visibility isolation check (never allow unauthorized event into client state)
  if (!shouldAcceptVisibility(event.visibility, state.scope)) {
    return { state, action: 'ignored_unauthorized', appliedCount: 0 };
  }

  // 2. Workspace reset always forces resync
  if (event.eventType === 'workspace.reset') {
    return {
      state: { ...state, needsResync: true, resyncReason: 'reset_event', buffered: {} },
      action: 'resync_required',
      appliedCount: 0,
      resyncReason: 'reset_event',
    };
  }

  // 3. Cross-epoch check
  if (state.workspaceEpoch !== null && event.workspaceEpoch !== state.workspaceEpoch) {
    return {
      state: { ...state, needsResync: true, resyncReason: 'epoch_mismatch', buffered: {} },
      action: 'resync_required',
      appliedCount: 0,
      resyncReason: 'epoch_mismatch',
    };
  }

  // 4. Duplicate or already-applied sequence check
  if (event.scopeSeq <= state.lastAppliedScopeSeq) {
    return { state, action: 'ignored_duplicate', appliedCount: 0 };
  }

  // 5. Out-of-order / gap detection
  const expectedSeq = state.lastAppliedScopeSeq + 1;
  if (event.scopeSeq > expectedSeq) {
    const gap = event.scopeSeq - expectedSeq;
    const bufferedCount = Object.keys(state.buffered).length;
    if (gap > MAX_REORDER_GAP || bufferedCount >= MAX_BUFFERED_EVENTS) {
      return {
        state: { ...state, needsResync: true, resyncReason: 'gap_detected', buffered: {} },
        action: 'resync_required',
        appliedCount: 0,
        resyncReason: 'gap_detected',
      };
    }
    if (state.buffered[event.scopeSeq]) {
      return { state, action: 'ignored_duplicate', appliedCount: 0 };
    }
    return {
      state: {
        ...state,
        workspaceEpoch: state.workspaceEpoch ?? event.workspaceEpoch,
        buffered: { ...state.buffered, [event.scopeSeq]: event },
      },
      action: 'buffered',
      appliedCount: 0,
    };
  }

  // 6. Exact next sequence -> apply and drain any contiguous buffered events
  let data = applySinglePayload(state.data, event);
  let lastSeq = event.scopeSeq;
  let appliedCount = 1;
  const buffered = { ...state.buffered };
  delete buffered[lastSeq];

  while (buffered[lastSeq + 1]) {
    const nextEvt = buffered[lastSeq + 1];
    delete buffered[lastSeq + 1];
    if (shouldAcceptVisibility(nextEvt.visibility, state.scope)) {
      data = applySinglePayload(data, nextEvt);
      appliedCount++;
    }
    lastSeq = nextEvt.scopeSeq;
  }

  return {
    state: {
      ...state,
      workspaceEpoch: state.workspaceEpoch ?? event.workspaceEpoch,
      lastAppliedScopeSeq: lastSeq,
      data,
      buffered,
      needsResync: false,
      resyncReason: null,
    },
    action: 'applied',
    appliedCount,
  };
}

export function applySyncBatch(state: SyncClientState, events: SyncEventEnvelope[]): MergeResult {
  let current = state;
  let totalApplied = 0;
  let lastAction: MergeResult['action'] = 'ignored_duplicate';
  for (const evt of events) {
    const res = applySyncEvent(current, evt);
    current = res.state;
    totalApplied += res.appliedCount;
    lastAction = res.action;
    if (res.action === 'resync_required') {
      return { state: current, action: 'resync_required', appliedCount: totalApplied, resyncReason: res.resyncReason };
    }
  }
  return { state: current, action: totalApplied > 0 ? 'applied' : lastAction, appliedCount: totalApplied };
}

export function hasPendingGap(state: SyncClientState): boolean {
  return Object.keys(state.buffered).length > 0;
}

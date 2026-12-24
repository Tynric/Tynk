import { create } from 'zustand';
import { t } from './i18n';
import { applySnapshot, applySyncEvent, createInitialSyncState, hasPendingGap } from './sync/merge';
import type { SnapshotWithSync, SyncClientState, SyncEventEnvelope } from './sync/types';
import type {
  AgentSeat,
  Artifact,
  ChatMessage,
  ClientType,
  CollaborationMode,
  MapEdgeStatus,
  MapNodeType,
  ProjectMapEdge,
  ProjectMapNode,
  Room,
  RoomTask,
  SharedResource,
  TaskStatus,
  WorkspaceSnapshot,
} from './types';

export interface QuotaWindow {
  label: string;
  labelEn?: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: number;
}

export interface LiveClientQuota {
  source: 'codex-local' | 'agy-cli' | 'grok-cli' | 'muse-cli' | 'muse-remote' | 'muse-local' | 'muse-cloud' | 'hub-only';
  synced: boolean;
  note: string;
  noteEn?: string;
  updatedAt: number;
  checkedAt?: number;
  manualSnapshot?: boolean;
  balance?: {
    remainingTokens?: number; totalTokens?: number; usedTokens?: number; approximate?: boolean;
    weeklyUsedPercent?: number; weeklyResetLabel?: string; extraUsedPercent?: number;
    neverExpires?: boolean; freePlan?: boolean;
  };
  windows?: QuotaWindow[];
  lastSessionTokens?: {
    input: number;
    cachedInput?: number;
    output: number;
    total: number;
  };
}

// A slow full refresh may arrive after a newer Muse push.
function mergeUsage(prev: Record<string, LiveClientQuota>, next: Record<string, LiveClientQuota>) {
  const merged = { ...prev, ...next };
  if ((prev.muse?.checkedAt ?? 0) > (next.muse?.checkedAt ?? 0)) merged.muse = prev.muse;
  return merged;
}

function replaceMuseAccounts(prev: Record<string, LiveClientQuota>, accounts: Record<string, LiveClientQuota>) {
  return { ...Object.fromEntries(Object.entries(prev).filter(([key]) => !key.startsWith('muse:'))), ...accounts };
}

interface HubHealth {
  mcpUrl: string;
  accessToken: string;
  workspaceRoot: string;
  installedClis?: { codex: string | null; claude: string | null; gemini: string | null; grok?: string | null; agy?: string | null; qwen?: string | null; kimi?: string | null; muse?: string | null };
}

export interface UserPrefs {
  language: 'en' | 'zh';
  defaultAgentKey?: string;
  userName: string;
  userSubtitle: string;
  userAvatar: string; // data URL or empty for default
  sendKey: 'shift-enter' | 'cmd-enter' | 'enter';
  bubbleTheme: 'blue' | 'green' | 'slate';
  fontSize: 'sm' | 'md' | 'lg';
  chatBg: 'gray' | 'white';
  soundNotify: boolean;
}

function loadPrefs(): UserPrefs {
  const defaults: UserPrefs = {
    language: 'en',
    userName: 'Me',
    userSubtitle: 'Workspace Member',
    userAvatar: '',
    sendKey: 'enter',
    bubbleTheme: 'blue',
    fontSize: 'md',
    chatBg: 'white',
    soundNotify: false,
  };
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem('rt_user_prefs');
    if (raw) {
      const parsed = { ...defaults, ...JSON.parse(raw) } as UserPrefs;
      if (parsed.language !== 'zh' && parsed.language !== 'en') {
        parsed.language = 'en';
      }
      if (!window.localStorage.getItem('rt_sendkey_enter_default_v2')) {
        parsed.sendKey = 'enter';
        window.localStorage.setItem('rt_sendkey_enter_default_v2', '1');
        window.localStorage.setItem('rt_user_prefs', JSON.stringify(parsed));
      }
      document.documentElement.lang = parsed.language === 'zh' ? 'zh-CN' : 'en';
      return parsed;
    }
    const legacyName = window.localStorage.getItem('rt_user_name');
    document.documentElement.lang = 'en';
    if (legacyName) return { ...defaults, userName: legacyName };
  } catch {
    // ignore
  }
  return defaults;
}

function savePrefs(prefs: UserPrefs) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem('rt_user_prefs', JSON.stringify(prefs));
    window.localStorage.setItem('rt_user_name', prefs.userName);
    document.documentElement.lang = prefs.language === 'zh' ? 'zh-CN' : 'en';
  } catch {
    // ignore
  }
}

export interface ActiveStream {
  replyingToHuman?: boolean;
  whisperSeatId?: string;
  streamId: string;
  roomId: string;
  agentId: string;
  agentName: string;
  clientType: ClientType;
  content: string;
  statusText?: string;
  updatedAt: number;
}

export interface DraftComposerState {
  kind: 'chat' | 'project' | 'subtask';
  parentId?: string;
}

export function publicMessages(messages: ChatMessage[]) {
  const visible = new Set<string>();
  return messages.filter((m) => {
    if (m.whisperTo || (m.replyTo && !visible.has(m.replyTo.id))) return false;
    visible.add(m.id);
    return true;
  });
}

export type LibraryResource = SharedResource & { archiveCount?: number };
export function isLegacyArchive(resource: LibraryResource) {
  return !resource.archiveCount && resource.uploadedBy === 'System' && resource.name.startsWith('对话归档-');
}

export interface PendingApprovalItem {
  approvalId: string;
  sessionId: string;
  roomId: string;
  agentName: string;
  method: string;
  summary: string;
  status: 'pending' | 'approved' | 'denied' | 'timed_out';
  createdAt: number;
}

interface WorkspaceStoreState {
  libraryTarget?: { room: string; id: string; kind: 'resource' | 'artifact' };
  threadEditor?: {parent:string;source?:ChatMessage;op:"create"|"complete"|"invite"};
  progressTarget?: {room:string;id:string};
  chatTarget?: {room:string;id:string};
  connected: boolean;
  health: HubHealth;
  liveUsage: Record<string, LiveClientQuota>;
  rooms: Room[];
  agents: AgentSeat[];
  messages: ChatMessage[];
  activeStreams: Record<string, ActiveStream>;
  pendingApprovals: PendingApprovalItem[];
  tasks: RoomTask[];
  artifacts: Artifact[];
  resources: LibraryResource[];
  mapNodes: ProjectMapNode[];
  mapEdges: ProjectMapEdge[];
  activeRoomId: string;
  draftComposer: DraftComposerState | null;
  selectedAgentId: string | null;
  focusedEmployeeKey: string | null;
  showSettings: boolean;
  mobileSidebarOpen: boolean;
  centerTab: 'chat' | 'progress' | 'map' | 'folder' | 'overview';
  showConnectModal: boolean;
  connectRoomId?: string;
  userName: string;
  prefs: UserPrefs;

  connectSSE: () => () => void;
  refreshHealth: (fresh?: boolean) => Promise<void>;
  setRoomPendingApprovals: (roomId: string, items: PendingApprovalItem[]) => void;
  removePendingApproval: (approvalId: string) => void;
  refreshLiveUsage: (force?: boolean, client?: 'muse' | 'accounts') => Promise<void>;
  setUserName: (name: string) => void;
  updatePrefs: (patch: Partial<UserPrefs>) => void;
  setActiveRoom: (roomId: string) => void;
  startDraft: (draft: DraftComposerState) => void;
  cancelDraft: () => void;
  selectAgent: (roomId: string, agentId: string | null) => void;
  setFocusedEmployee: (key: string | null) => void;
  setShowSettings: (open: boolean) => void;
  setMobileSidebarOpen: (open: boolean) => void;
  setCenterTab: (tab: 'chat' | 'progress' | 'map' | 'folder' | 'overview') => void;
  setShowConnectModal: (open: boolean, roomId?: string) => void;
  clearRoomMessages: (roomId: string, archive?: boolean) => Promise<{
    archivedResourceName?: string; archivedResourceId?: string; clearedCount: number; retainedCount: number;
  }>;

  createRoom: (name: string, leadName?: string) => Promise<Room | null>;
  deleteRoom: (roomId: string) => Promise<void>;
  reorderRooms: (roomIds: string[]) => Promise<void>;
  updateRoom: (
    roomId: string,
    patch: Partial<Pick<Room, 'name' | 'leadName' | 'workspacePath' | 'workspacePaths' | 'cloudWork' | 'teamLimit' | 'teamApi' | 'enabledSkills' | 'mode' | 'paused' | 'pinned' | 'turnLock' | 'autoTurnsUsed'>>
  ) => Promise<void>;
  sendHumanMessage: (roomId: string, content: string, whisperTo?: string, replyToId?: string, whisperSeatId?: string, chatGoal?: string) => Promise<boolean>;
  editMessage: (messageId: string, content: string) => Promise<void>;
  toggleReaction: (messageId: string, emoji: string) => Promise<void>;
  toggleMuteAgent: (agent: AgentSeat) => Promise<void>;
  updateAgent: (
    agentId: string,
    patch: Partial<
      Pick<
        AgentSeat,
        'name' | 'role' | 'inputTokens' | 'outputTokens' | 'quotaLimitTokens' | 'manualRemainingPct' | 'permissionLevel' | 'wakeWebhookUrl' | 'preferredModel' | 'reportsTo'
      >
    >
  ) => Promise<void>;
  renameAgent: (agentId: string, newName: string, employee?: boolean) => Promise<void>;
  removeAgent: (agentId: string) => Promise<void>;
  createTask: (roomId: string, input: { title: string; description?: string; acceptanceCriteria?: string; reviewer?: string; assignee?: string; priority?: 'low' | 'medium' | 'high' }) => Promise<void>;
  updateTask: (taskId: string, patch: Partial<Pick<RoomTask, 'status' | 'assignee' | 'result' | 'reviewNote'>>) => Promise<void>;
  deleteTask: (taskId: string) => Promise<void>;
  writeArtifact: (roomId: string, input: { title: string; content: string; type?: 'markdown' | 'code' | 'json' | 'mermaid'; summary?: string }) => Promise<void>;
  addResource: (roomId: string, name: string, content: string) => Promise<void>;
  deleteResource: (resourceId: string) => Promise<void>;
  addMapNode: (
    roomId: string,
    input: {
      type: MapNodeType;
      summary: string;
      parentId?: string;
      tried?: string;
      abandonReason?: string;
    }
  ) => Promise<string | null>;
  setMapPointer: (roomId: string, nodeId: string | null) => Promise<void>;
  updateMapEdge: (edgeId: string, status: MapEdgeStatus) => Promise<void>;
  runSimulation: (roomId: string, topic?: string) => Promise<void>;
}

const initialPrefs = loadPrefs();
const initialRoomId =
  typeof window !== 'undefined' ? window.localStorage.getItem('rt_active_room_id') || 'room-main' : 'room-main';

function saveActiveRoomId(roomId: string) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem('rt_active_room_id', roomId);
  } catch {
    // ignore
  }
}

export const useWorkspaceStore = create<WorkspaceStoreState>((set, get) => ({
  connected: false,
  health: {
    mcpUrl: 'http://127.0.0.1:4321/mcp',
    accessToken: '',
    workspaceRoot: '',
  },
  liveUsage: {},
  rooms: [],
  agents: [],
  messages: [],
  activeStreams: {},
  pendingApprovals: [],
  tasks: [],
  artifacts: [],
  resources: [],
  mapNodes: [],
  mapEdges: [],
  activeRoomId: initialRoomId,
  draftComposer: null,
  selectedAgentId: null,
  focusedEmployeeKey: null,
  showSettings: false,
  mobileSidebarOpen: false,
  centerTab: 'chat',
  showConnectModal: false,
  userName: initialPrefs.userName,
  prefs: initialPrefs,

  refreshHealth: async (fresh = false) => {
    try {
      const r = await fetch(fresh ? '/api/health?fresh=1' : '/api/health', { cache: 'no-store' });
      if (!r.ok) return;
      const data = await r.json();
      if (data?.mcpUrl) {
        set({
          health: {
            mcpUrl: data.mcpUrl,
            accessToken: data.accessToken || '',
            workspaceRoot: data.workspaceRoot || '',
            installedClis: data.installedClis,
          },
        });
      }
    } catch {
      // ignore
    }
  },

  connectSSE: () => {
    void get().refreshHealth(false);

    void get().refreshLiveUsage(false);

    let disposed = false;
    let syncState: SyncClientState = createInitialSyncState('owner');
    let es: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let gapTimer: ReturnType<typeof setTimeout> | null = null;
    let resyncInFlight = false;

    const commitSyncStateToStore = (next: SyncClientState, clearedStream?: { roomId: string; agentName: string }) => {
      syncState = next;
      const currentRoomId = get().activeRoomId;
      const validRoom = next.data.rooms.some((r) => r.id === currentRoomId)
        ? currentRoomId
        : next.data.rooms[0]?.id ?? 'room-main';
      const nextSelectedAgent = next.data.agents.some(
        (a) => a.roomId === validRoom && a.id === get().selectedAgentId,
      )
        ? get().selectedAgentId
        : null;
      set((prev) => {
        let activeStreams = prev.activeStreams;
        if (clearedStream) {
          const remaining: Record<string, ActiveStream> = {};
          let removedAny = false;
          for (const [k, stream] of Object.entries(prev.activeStreams)) {
            if (
              stream.roomId === clearedStream.roomId &&
              stream.agentName.toLowerCase() === clearedStream.agentName.toLowerCase()
            ) {
              removedAny = true;
            } else {
              remaining[k] = stream;
            }
          }
          if (removedAny) activeStreams = remaining;
        }
        return {
          connected: true,
          rooms: next.data.rooms,
          agents: next.data.agents,
          messages: next.data.messages,
          tasks: next.data.tasks,
          artifacts: next.data.artifacts,
          resources: next.data.resources,
          mapNodes: next.data.mapNodes,
          mapEdges: next.data.mapEdges,
          activeRoomId: validRoom,
          selectedAgentId: nextSelectedAgent,
          activeStreams,
        };
      });
    };

    const resyncSnapshot = async () => {
      if (disposed || resyncInFlight) return;
      resyncInFlight = true;
      try {
        const res = await fetch('/api/snapshot');
        if (!res.ok || disposed) return;
        const snap = (await res.json()) as SnapshotWithSync;
        const next = applySnapshot(syncState, snap);
        commitSyncStateToStore(next);
        openStream(next.workspaceEpoch, next.lastAppliedScopeSeq);
      } catch (err) {
        console.error('Failed to resync snapshot:', err);
      } finally {
        resyncInFlight = false;
      }
    };

    const openStream = (epoch: string | null, since: number) => {
      if (disposed) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (es) {
        es.close();
        es = null;
      }
      const params = new URLSearchParams({ usage: 'muse' });
      if (epoch && epoch !== 'legacy' && epoch !== 'json_legacy') {
        params.set('epoch', epoch);
        params.set('since', String(since));
      }
      const url = params.toString() ? `/api/events?${params.toString()}` : '/api/events';
      const source = new EventSource(url);
      es = source;

      source.onopen = () => {
        if (!disposed) set({ connected: true });
      };
      source.onerror = () => {
        if (disposed) return;
        set({ connected: false, activeStreams: {} });
        source.close();
        if (es === source) es = null;
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            openStream(syncState.workspaceEpoch, syncState.lastAppliedScopeSeq);
          }, 1200);
        }
      };

      source.addEventListener('muse_accounts', (evt) => {
        if (disposed || es !== source) return;
        try {
          const accounts = JSON.parse((evt as MessageEvent).data);
          set(s => ({ liveUsage: replaceMuseAccounts(s.liveUsage, accounts) }));
        } catch {
          // Reconnect sends the full binding snapshot.
        }
      });

      source.addEventListener('muse_quota', (evt) => {
        if (disposed || es !== source) return;
        try {
          const muse = JSON.parse((evt as MessageEvent).data) as LiveClientQuota;
          if (muse?.source === 'muse-cli') set(s => ({ liveUsage: mergeUsage(s.liveUsage, { muse }) }));
        } catch {
          // Quota notifications are independent of workspace replay.
        }
      });

      source.addEventListener('approval_requested', (evt) => {
        if (disposed || es !== source) return;
        try {
          const item = JSON.parse((evt as MessageEvent).data) as PendingApprovalItem;
          if (!item?.approvalId) return;
          set((s) => ({
            pendingApprovals: [
              ...s.pendingApprovals.filter((a) => a.approvalId !== item.approvalId),
              item,
            ],
          }));
        } catch {
          // ignore
        }
      });

      source.addEventListener('approval_resolved', (evt) => {
        if (disposed || es !== source) return;
        try {
          const item = JSON.parse((evt as MessageEvent).data) as PendingApprovalItem;
          if (!item?.approvalId) return;
          set((s) => ({
            pendingApprovals: s.pendingApprovals.filter((a) => a.approvalId !== item.approvalId),
          }));
        } catch {
          // ignore
        }
      });

      source.addEventListener('team_updated', (evt) => {
        try {
          const team = JSON.parse((evt as MessageEvent).data) as NonNullable<Room['team']>;
          const rooms = syncState.data.rooms.map((r) => (r.id === team.id ? { ...r, team } : r));
          syncState = { ...syncState, data: { ...syncState.data, rooms } };
          set({ rooms });
        } catch {
          // ignore
        }
      });

      source.addEventListener('snapshot', (evt) => {
        try {
          const snap = JSON.parse((evt as MessageEvent).data) as SnapshotWithSync;
          const next = applySnapshot(syncState, snap);
          commitSyncStateToStore(next);
        } catch (err) {
          console.error('Failed to parse SSE snapshot:', err);
        }
      });

      source.addEventListener('sync_event', (evt) => {
        try {
          const env = JSON.parse((evt as MessageEvent).data) as SyncEventEnvelope;
          const merged = applySyncEvent(syncState, env);
          if (merged.action === 'resync_required') {
            syncState = merged.state;
            void resyncSnapshot();
            return;
          }
          if (merged.action === 'applied') {
            let clearedStream: { roomId: string; agentName: string } | undefined;
            if (env.eventType === 'message.created') {
              const payload = env.payload as { message?: ChatMessage } | undefined;
              if (payload?.message?.senderType === 'agent') {
                clearedStream = {
                  roomId: payload.message.roomId,
                  agentName: payload.message.senderName,
                };
              }
            }
            commitSyncStateToStore(merged.state, clearedStream);
          } else {
            syncState = merged.state;
          }
          if (hasPendingGap(syncState)) {
            if (!gapTimer) {
              gapTimer = setTimeout(() => {
                gapTimer = null;
                if (!disposed && hasPendingGap(syncState)) void resyncSnapshot();
              }, 1500);
            }
          } else if (gapTimer) {
            clearTimeout(gapTimer);
            gapTimer = null;
          }
        } catch (err) {
          console.error('Failed to apply SSE sync_event:', err);
        }
      });

      source.addEventListener('resync_required', () => {
        void resyncSnapshot();
      });

      source.addEventListener('agent_stream', (evt) => {
        try {
          const data = JSON.parse((evt as MessageEvent).data) as ActiveStream & { done?: boolean };
          set((state) => {
            const next = { ...state.activeStreams };
            if (data.done) {
              delete next[data.streamId];
            } else {
              next[data.streamId] = {
                streamId: data.streamId,
                replyingToHuman: data.replyingToHuman,
                whisperSeatId: data.whisperSeatId,
                roomId: data.roomId,
                agentId: data.agentId,
                agentName: data.agentName,
                clientType: data.clientType,
                content: data.content || '',
                statusText: data.statusText,
                updatedAt: Date.now(),
              };
            }
            return { activeStreams: next };
          });
        } catch {
          // ignore
        }
      });
    };

    openStream(null, 0);

    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (gapTimer) clearTimeout(gapTimer);
      es?.close();
      es = null;
      set({ connected: false });
    };
  },

  setRoomPendingApprovals: (roomId, items) => {
    set((s) => ({
      pendingApprovals: [
        ...s.pendingApprovals.filter((a) => a.roomId !== roomId),
        ...items.filter((a) => a.status === 'pending'),
      ],
    }));
  },

  removePendingApproval: (approvalId) => {
    set((s) => ({
      pendingApprovals: s.pendingApprovals.filter((a) => a.approvalId !== approvalId),
    }));
  },

  refreshLiveUsage: async (force = false, client) => {
    try {
      const params = new URLSearchParams();
      if (client === 'accounts') {
        const before = get().liveUsage;
        const res = await fetch('/api/usage/muse/accounts');
        if (res.ok) {
          const accounts = await res.json();
          if (before === get().liveUsage) set({ liveUsage: replaceMuseAccounts(before,accounts) });
        }
        return;
      }
      if (force) params.set('refresh', '1');
      if (client) params.set('client', client);
      const res = await fetch('/api/usage' + (params.size ? '?' + params : ''));
      if (res.ok) {
        const data = (await res.json()) as Record<string, LiveClientQuota>;
        set(s => ({ liveUsage: mergeUsage(s.liveUsage, data) }));
      }
    } catch {
      // ignore
    }
  },

  setActiveRoom: (roomId) => {
    saveActiveRoomId(roomId);
    set({
      activeRoomId: roomId,
      draftComposer: null,
      chatTarget:undefined,
      progressTarget:undefined,
      libraryTarget:undefined,
      selectedAgentId: null,
      focusedEmployeeKey: null,
      showSettings: false,
      mobileSidebarOpen: false,
      centerTab: 'chat',
    });
  },
  startDraft: (draftComposer) => {
    set({
      draftComposer,
      selectedAgentId: null,
      focusedEmployeeKey: null,
      showSettings: false,
      mobileSidebarOpen: false,
      centerTab: 'chat',
    });
  },
  cancelDraft: () => set({ draftComposer: null }),
  selectAgent: (roomId, agentId) => {
    saveActiveRoomId(roomId);
    set({
      activeRoomId: roomId,
      draftComposer: null,
      chatTarget:undefined,
      progressTarget:undefined,
      libraryTarget:undefined,
      selectedAgentId: agentId,
      focusedEmployeeKey: null,
      showSettings: false,
      mobileSidebarOpen: false,
      centerTab: 'chat',
    });
  },
  setFocusedEmployee: (key) => set({ focusedEmployeeKey: key, draftComposer: null, showSettings: false, mobileSidebarOpen: false }),
  setShowSettings: (open) =>
    set({ showSettings: open, mobileSidebarOpen: false, focusedEmployeeKey: open ? null : get().focusedEmployeeKey }),
  setMobileSidebarOpen: (mobileSidebarOpen) => set({ mobileSidebarOpen }),
  setCenterTab: (centerTab) => set({
    centerTab,
    libraryTarget: centerTab === 'folder' ? get().libraryTarget : undefined,
    progressTarget: centerTab === 'progress' ? get().progressTarget : undefined,
    selectedAgentId: centerTab === 'chat' ? get().selectedAgentId : null,
  }),
  setShowConnectModal: (showConnectModal, connectRoomId) => set({ showConnectModal, connectRoomId }),
  clearRoomMessages: async (roomId, archive = false) => {
    const expectedSeq = get().rooms.find((room) => room.id === roomId)?.seqCounter;
    const res = await fetch(`/api/rooms/${roomId}/messages/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ archive, expectedSeq }),
    });
    if (!res.ok) throw Error(res.status === 409
      ? t('Chat changed. Review it and confirm again.', '聊天内容已更新，请核对后重新确认。')
      : t('Could not clear public messages.', '未能清空公开消息。'));
    return res.json();
  },
  setUserName: (name) => {
    const clean = name.trim() || '我';
    const next = { ...get().prefs, userName: clean };
    savePrefs(next);
    set({ userName: clean, prefs: next });
  },
  updatePrefs: (patch) => {
    const next = { ...get().prefs, ...patch };
    if (patch.userName !== undefined) {
      next.userName = patch.userName.trim() || '我';
    }
    savePrefs(next);
    set({ prefs: next, userName: next.userName });
  },

  createRoom: async (name, leadName) => {
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, leadName: leadName || 'Human' }),
    });
    if (res.ok) {
      const room = (await res.json()) as Room;
      get().setActiveRoom(room.id);
      return room;
    }
    return null;
  },

  reorderRooms: async (roomIds) => {
    await fetch('/api/rooms/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomIds }),
    });
  },

  updateRoom: async (roomId, patch) => {
    const res = await fetch(`/api/rooms/${roomId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok && ('cloudWork' in patch || 'teamLimit' in patch || 'teamApi' in patch)) window.alert((await res.json()).error || '无法更新云端协作');
  },

  deleteRoom: async (roomId) => {
    const res = await fetch(`/api/rooms/${roomId}`, { method: 'DELETE' });
    if (!res.ok) {window.alert((await res.json()).error || '未能删除项目');return}
    if (res.ok) {
      const state = get();
      const remaining = state.rooms.filter((r) => r.id !== roomId);
      if (state.activeRoomId === roomId && remaining.length > 0) {
        get().setActiveRoom(state.rooms.find(r=>r.id===roomId)?.thread?.parentId??remaining[0].id);
      }
    }
  },

  sendHumanMessage: async (roomId, content, whisperTo, replyToId, whisperSeatId, chatGoal) => {
    const room = get().rooms.find((r) => r.id === roomId);
    if (whisperTo || whisperSeatId) {
      const recipient = get().agents.find((a) => a.roomId === roomId && !a.muted &&
        a.name.toLowerCase() === whisperTo?.toLowerCase() && (!whisperSeatId || a.id === whisperSeatId));
      if (!recipient) throw Error(t('Select an available private recipient.', '原私聊成员不可用，请重新选择收件人。'));
      whisperSeatId = recipient.id;
    }
    if (room?.paused && !window.confirm(`发送消息会恢复「${room.name}」的协作，成员将可以接单。恢复并发送？`)) return false;
    if (replyToId) {
      const original = get().messages.find((m) => m.roomId === roomId && m.id === replyToId);
      if (!original) throw new Error('原消息已不可用，请取消引用后重试。');
      if (original.whisperTo) {
        const recipient = original.senderType === 'human' ? original.whisperTo : original.senderName;
        if (whisperTo?.toLowerCase() !== recipient.toLowerCase()) throw new Error('私聊引用只能回复给原成员。');
      }
    }
    const commandId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `cmd-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const send = (queueOffline: boolean) => fetch(`/api/rooms/${roomId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderName: get().userName || '我',
        senderType: 'human',
        content,
        whisperTo: whisperTo || undefined,
        whisperSeatId,
        replyToId: replyToId || undefined,
        chatGoal,
        queueOffline,
        commandId,
      }),
    });
    let response = await send(false);
    if (response.status === 409) {
      const conflictBody = await response.json().catch(() => ({})) as { offline?: string[]; error?: string };
      if (Array.isArray(conflictBody.offline) && conflictBody.offline.length > 0) {
        if (!window.confirm(`${conflictBody.offline.join('、')} 当前离线。是否发送并排队，等队友上线后自动送达？`)) return false;
        response = await send(true);
      } else {
        throw new Error(conflictBody.error || '消息提交冲突，请重试。');
      }
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      throw new Error(body?.error || '消息未发出，请重试。');
    }
    return true;
  },

  editMessage: async (messageId, content) => {
    const commandId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `cmd-edit-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    await fetch(`/api/messages/${messageId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content, commandId }),
    });
  },

  toggleReaction: async (messageId, emoji) => {
    await fetch(`/api/messages/${messageId}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emoji, actorName: get().userName || '我' }),
    });
  },

  toggleMuteAgent: async (agent) => {
    await fetch(`/api/agents/${agent.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ muted: !agent.muted }),
    });
  },

  updateAgent: async (agentId, patch) => {
    await fetch(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  },

  renameAgent: async (agentId, newName, employee = false) => {
    const original = get().agents.find(a=>a.id===agentId);
    const res = await fetch(`/api/agents/${agentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: newName, employee }),
    });
    if (!res.ok) throw Error((await res.json().catch(()=>({}))).error || '改名失败，请重试。');
    if (original && (employee || original.clientType==='muse')) {
      const oldKey = original.clientType + ':' + original.name.toLowerCase();
      const nextKey = original.clientType + ':' + newName.toLowerCase();
      if (get().prefs.defaultAgentKey===oldKey) get().updatePrefs({defaultAgentKey:nextKey});
      if (get().focusedEmployeeKey===oldKey) set({focusedEmployeeKey:nextKey});
    }
  },

  removeAgent: async (agentId) => {
    await fetch(`/api/agents/${agentId}`, { method: 'DELETE' });
  },

  createTask: async (roomId, input) => {
    const response = await fetch(`/api/rooms/${roomId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, createdBy: 'Human' }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || '任务未更新，请重试。');
    }
  },

  updateTask: async (taskId, patch) => {
    const response = await fetch(`/api/tasks/${taskId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || '任务未更新，请重试。');
    }
  },

  deleteTask: async (taskId) => {
    await fetch(`/api/tasks/${taskId}`, { method: 'DELETE' });
  },

  writeArtifact: async (roomId, input) => {
    await fetch(`/api/rooms/${roomId}/artifacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, author: 'Human' }),
    });
  },

  addResource: async (roomId, name, content) => {
    await fetch(`/api/rooms/${roomId}/resources`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, content, uploadedBy: 'Human' }),
    });
  },

  deleteResource: async (resourceId) => {
    await fetch(`/api/resources/${resourceId}`, { method: 'DELETE' });
  },

  addMapNode: async (roomId, input) => {
    const res = await fetch(`/api/rooms/${roomId}/map/nodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, createdBy: 'Human' }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      return data.error || '添加节点失败';
    }
    return null;
  },

  setMapPointer: async (roomId, nodeId) => {
    await fetch(`/api/rooms/${roomId}/map/pointer`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId }),
    });
  },

  updateMapEdge: async (edgeId, status) => {
    await fetch(`/api/map/edges/${edgeId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
  },

  runSimulation: async (roomId, topic) => {
    await fetch(`/api/rooms/${roomId}/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic }),
    });
  },
}));

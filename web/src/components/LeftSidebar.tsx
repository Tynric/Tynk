import { modCombo } from './desktopBridge';
import {Archived} from './QuickCommands';
import {useQuick, saveQuick} from './quick';
import {BranchNav,ThreadIcon} from './Threads';
import {ActivityCenter} from './ActivityCenter'
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Archive,
  Folder,
  FolderOpen,
  Ellipsis,
  Search,
  PanelLeft,
  Pause,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderPlus,
  GitFork,
  Link2,
  MessageSquare,
  PauseCircle,
  Pencil,
  Pin,
  PlayCircle,
  Plus,
  Settings,
  SquarePen,
  Star,
  User,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { copyToClipboard } from '../clipboard';
import { quotaFor } from './agentMetrics';
import { t, useI18n } from '../i18n';
import { handleWindowDragDoubleClick, handleWindowDragMouseDown } from '../windowDrag';
import { AgentIcon, CLIENT_META, WhiteHardHatIcon } from './AgentBadge';
import { AgentUsageMenu, type UsageMenuState } from './AgentUsageMenu';
import type { AgentSeat, ClientType, Room } from '../types';

type InstalledClis = {
  codex: string | null;
  claude: string | null;
  gemini: string | null;
  grok?: string | null;
  agy?: string | null;
  qwen?: string | null;
  kimi?: string | null;
};

function isAutoWakeInstalled(agent: AgentSeat, clis?: InstalledClis): boolean {
  if (agent.clientType === 'api-model') return true;
  if (agent.clientType === 'muse' && agent.providerId) return true;
  if (!clis) return false;
  if (agent.clientType === 'codex') return Boolean(clis.codex);
  if (agent.clientType === 'antigravity') return Boolean(clis.agy);
  if (agent.clientType === 'claude-code') return Boolean(clis.claude || clis.agy);
  if (agent.clientType === 'gemini-cli') return Boolean(clis.gemini || clis.agy);
  if (agent.clientType === 'qwen-code') return Boolean(clis.qwen);
  if (agent.clientType === 'kimi-code') return Boolean(clis.kimi);
  if (agent.clientType === 'grok' || agent.clientType === 'grok-bot') return Boolean(clis.grok);
  return false;
}

function isAgentOnline(agent: AgentSeat): boolean {
  if (agent.muted) return false;
  return agent.status === 'online' || agent.status === 'waiting' || agent.status === 'working';
}

function isAgentConnected(agent: AgentSeat, clis?: InstalledClis): boolean {
  return Boolean(
    agent.everConnected ||
    agent.messageCount > 0 ||
    isAgentOnline(agent) ||
    isAutoWakeInstalled(agent, clis),
  );
}

function statusDotColor(agent: AgentSeat) {
  if (!isAgentOnline(agent)) return 'bg-slate-400';
  if (agent.status === 'waiting' || agent.status === 'working') return 'bg-emerald-500 animate-pulse';
  return 'bg-emerald-500';
}

function statusText(agent: AgentSeat, clis?: InstalledClis) {
  if (agent.muted) return t('Muted', '静音');
  if (agent.status === 'working') return t('Working', '干活中');
  if (agent.cliIssue === 'login') return t('Login needed', '需登录');
  if (agent.cliIssue === 'failed') return t('Failed', '运行失败');
  if (agent.status === 'waiting' || agent.status === 'online') return t('Online', '在线');
  if (isAutoWakeInstalled(agent, clis)) return t('Ready', '可唤醒');
  if (isAgentConnected(agent, clis)) return t('Offline', '离线');
  return t('Not connected', '未接入');
}

function supportsModelSwitch(agent: AgentSeat, clis?: InstalledClis): boolean {
  if (agent.clientType === 'codex') return Boolean(clis?.codex);
  if (agent.clientType === 'grok' || agent.clientType === 'grok-bot') return Boolean(clis?.grok);
  if (!clis?.agy) return false;
  if (agent.clientType === 'antigravity') return true;
  // Only expose Antigravity model IDs when actually executing via Antigravity fallback (not standalone CLI or isolated Google account).
  if (agent.clientType === 'claude-code') return !clis.claude && !agent.providerId;
  if (agent.clientType === 'gemini-cli') return !clis.gemini && !agent.providerId;
  return false;
}

function shortModelLabel(
  modelId: string | undefined,
  clientType: ClientType,
  codexDefault?: string,
  grokDefault?: string,
): string {
  const id = (modelId || '').toLowerCase();
  if (!id) {
    if (clientType === 'codex') {
      return codexDefault ? codexDefault.replace(/^gpt-/i, '') : t('Default', '默认模型');
    }
    if (clientType === 'grok' || clientType === 'grok-bot') {
      return grokDefault ? grokDefault.replace(/^grok-/i, 'G ') : t('Grok Default', 'Grok 默认');
    }
    if (clientType === 'claude-code') return 'Sonnet M';
    if (clientType === 'gemini-cli') return 'Neon M';
    return t('Default', '默认模型');
  }
  if (clientType === 'codex' || id.startsWith('gpt-')) {
    return id.replace(/^gpt-/i, '');
  }
  if (clientType === 'grok' || clientType === 'grok-bot' || id.startsWith('grok-')) {
    return id.replace(/^grok-/i, 'G ').replace(/-fast/i, ' Fast');
  }
  const tier = id.endsWith('-xhigh')
    ? ' XH'
    : id.endsWith('-high')
      ? ' H'
      : id.endsWith('-medium')
        ? ' M'
        : id.endsWith('-low')
          ? ' L'
          : '';
  if (id.includes('claude-opus')) return `Opus${tier}`;
  if (id.includes('claude-sonnet')) return `Sonnet${tier}`;
  if (id.includes('neon')) return `Neon${tier}`;
  if (id.includes('carbon')) return `Carbon${tier}`;
  if (id.includes('hydrogen')) return `Hydro${tier}`;
  if (id.includes('orchestrator'))
    return id.includes('argon') ? 'Orch A' : id.includes('neon') ? 'Orch N' : 'Orch';
  return modelId!.slice(0, 10);
}

function connectedTitle(agent: AgentSeat, clis?: InstalledClis) {
  const online = isAgentOnline(agent);
  const autoWake = isAutoWakeInstalled(agent, clis);
  if (online) return t('Connected · Online', '已接入 · 当前在线');
  if (autoWake) return t('Local CLI ready · Auto-wakes on @mention', '已接入（本机 CLI）· 当前离线，@点名可自动唤醒');
  return t('Connected · Offline', '已接入 · 当前离线');
}

function formatShortAge(timestamp?: number): string {
  if (!timestamp) return '';
  const diff = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diff < 60) return t('now', '刚刚');
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function formatCompactTokens(tokens: number, isZh: boolean): string {
  if (isZh) {
    if (tokens >= 1e8) {
      const yi = Math.round((tokens / 1e8) * 10) / 10;
      return `${yi}亿`;
    }
    if (tokens >= 1e4) {
      const wan = Math.round((tokens / 1e4) * 10) / 10;
      return `${wan}万`;
    }
    return String(tokens);
  }
  if (tokens >= 1e12) return `${Math.round((tokens / 1e12) * 10) / 10}T`;
  if (tokens >= 1e9) return `${Math.round((tokens / 1e9) * 10) / 10}B`;
  if (tokens >= 1e6) return `${Math.round((tokens / 1e6) * 10) / 10}M`;
  if (tokens >= 1e3) return `${Math.round((tokens / 1e3) * 10) / 10}K`;
  return String(tokens);
}

export function LeftSidebar({
  onSearch,
  onCollapse,
}: {
  onSearch: () => void;
  onCollapse?: () => void;
}) {
  const { tr, lang } = useI18n();
  const {
    health,
    liveUsage,
    rooms,
    agents,
    setCenterTab,
    tasks,
    activeRoomId,
    draftComposer,
    selectedAgentId,
    focusedEmployeeKey,
    showSettings,
    userName,
    prefs,
    setActiveRoom,
    startDraft,
    selectAgent,
    setFocusedEmployee,
    setShowSettings,
    updatePrefs,
    updateRoom,
    reorderRooms,
    updateAgent,
    renameAgent,
    removeAgent,
    setShowConnectModal,
  } = useWorkspaceStore(
    useShallow((s) => ({
      health: s.health,
      liveUsage: s.liveUsage,
      rooms: s.rooms,
      agents: s.agents,
      setCenterTab: s.setCenterTab,
      tasks: s.tasks,
      activeRoomId: s.activeRoomId,
      draftComposer: s.draftComposer,
      selectedAgentId: s.selectedAgentId,
      focusedEmployeeKey: s.focusedEmployeeKey,
      showSettings: s.showSettings,
      userName: s.userName,
      prefs: s.prefs,
      setActiveRoom: s.setActiveRoom,
      startDraft: s.startDraft,
      selectAgent: s.selectAgent,
      setFocusedEmployee: s.setFocusedEmployee,
      setShowSettings: s.setShowSettings,
      updatePrefs: s.updatePrefs,
      updateRoom: s.updateRoom,
      reorderRooms: s.reorderRooms,
      updateAgent: s.updateAgent,
      renameAgent: s.renameAgent,
      removeAgent: s.removeAgent,
      setShowConnectModal: s.setShowConnectModal,
    })),
  );
  const streamingRooms = useWorkspaceStore(
    useShallow((s) => Object.values(s.activeStreams).map((item) => item.roomId)),
  );
  const messages = useWorkspaceStore((s) => s.messages);
  const lastActivityByRoom = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of messages) {
      const prev = map.get(m.roomId) ?? 0;
      if (m.createdAt > prev) map.set(m.roomId, m.createdAt);
    }
    return map;
  }, [messages]);
  const [expandedRooms, setExpandedRooms] = useState<Set<string>>(
    () => new Set(activeRoomId ? [activeRoomId] : []),
  );
  const [openRosters, setOpenRosters] = useState<Set<string>>(() => new Set());
  const [draggingRoomId, setDraggingRoomId] = useState<string | null>(null);
  const [dragOverOrderRoomId, setDragOverOrderRoomId] = useState<string | null>(null);
  const [navState, setNavState] = useState<{ ids: string[]; index: number }>(() =>
    activeRoomId ? { ids: [activeRoomId], index: 0 } : { ids: [], index: -1 },
  );
  const skipHistoryPushRef = useRef(false);

  useEffect(() => {
    if (!activeRoomId) return;
    if (skipHistoryPushRef.current) {
      skipHistoryPushRef.current = false;
      return;
    }
    setNavState((prev) => {
      if (prev.ids[prev.index] === activeRoomId) return prev;
      const sliced = prev.ids.slice(0, prev.index + 1);
      const nextIds = [...sliced, activeRoomId].slice(-30);
      return { ids: nextIds, index: nextIds.length - 1 };
    });
  }, [activeRoomId]);

  const archived = useQuick((s) => s.archived);
  const validRoomIds = useMemo(
    () => new Set(rooms.filter((r) => !archived.includes(r.id)).map((r) => r.id)),
    [rooms, archived],
  );
  const findPrevNavIndex = () => {
    for (let i = navState.index - 1; i >= 0; i--) {
      if (validRoomIds.has(navState.ids[i])) return i;
    }
    return -1;
  };
  const findNextNavIndex = () => {
    for (let i = navState.index + 1; i < navState.ids.length; i++) {
      if (validRoomIds.has(navState.ids[i])) return i;
    }
    return -1;
  };
  const prevNavIdx = findPrevNavIndex();
  const nextNavIdx = findNextNavIndex();
  const canGoBack = prevNavIdx >= 0;
  const canGoForward = nextNavIdx >= 0;

  const goBack = () => {
    if (prevNavIdx < 0) return;
    const targetId = navState.ids[prevNavIdx];
    if (!targetId) return;
    skipHistoryPushRef.current = true;
    setNavState((prev) => ({ ...prev, index: prevNavIdx }));
    setActiveRoom(targetId);
  };

  const goForward = () => {
    if (nextNavIdx < 0) return;
    const targetId = navState.ids[nextNavIdx];
    if (!targetId) return;
    skipHistoryPushRef.current = true;
    setNavState((prev) => ({ ...prev, index: nextNavIdx }));
    setActiveRoom(targetId);
  };

  useEffect(() => {
    if (!activeRoomId) return;
    setExpandedRooms((prev) => {
      const next = new Set(prev);
      let cur = rooms.find((r) => r.id === activeRoomId);
      let changed = false;
      while (cur) {
        if (!next.has(cur.id)) {
          next.add(cur.id);
          changed = true;
        }
        const pid = cur.thread?.parentId;
        cur = pid ? rooms.find((x) => x.id === pid) : undefined;
      }
      return changed ? next : prev;
    });
  }, [activeRoomId, rooms]);

  // Keep targets still when teammates start or finish streaming.
  const orderedRooms = useMemo(() => {
    return [...rooms].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      const oa = a.sortOrder ?? Number.MAX_SAFE_INTEGER;
      const ob = b.sortOrder ?? Number.MAX_SAFE_INTEGER;
      if (oa !== ob) return oa - ob;
      return a.createdAt - b.createdAt;
    });
  }, [rooms]);
  const visibleRooms: Room[] = [];
  function append(parent?: string) {
    for (const room of orderedRooms.filter(
      (r) => !archived.includes(r.id) && r.thread?.parentId === parent,
    )) {
      visibleRooms.push(room);
      if (expandedRooms.has(room.id)) append(room.id);
    }
  }
  append();
  const isPureChat = (r: Room) =>
    !r.thread &&
    !r.workspacePath &&
    !(r.workspacePaths && r.workspacePaths.length > 0) &&
    !rooms.some((x) => x.thread?.parentId === r.id);

  const chatRooms = visibleRooms.filter((r) => isPureChat(r));
  const projectVisibleRooms = visibleRooms.filter((r) => !isPureChat(r));
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingRoomId, setRenamingRoomId] = useState<string | null>(null);
  const [renameRoomDraft, setRenameRoomDraft] = useState('');
  const [roomMenu, setRoomMenu] = useState<{ room: Room; x: number; y: number } | null>(null);
  const [rosterExpanded, setRosterExpanded] = useState(false);
  const [usageMenu, setUsageMenu] = useState<UsageMenuState | null>(null);
  const [draggingEmp, setDraggingEmp] = useState<{
    name: string;
    clientType: ClientType;
    permissionLevel?: AgentSeat['permissionLevel'];
    providerId?: string;
  } | null>(null);
  const [dragOverRoomId, setDragOverRoomId] = useState<string | null>(null);
  const [draggingHatRoomId, setDraggingHatRoomId] = useState<string | null>(null);
  const [hatDropTarget, setHatDropTarget] = useState<string | null>(null);
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  const [agyModels, setAgyModels] = useState<{ id: string; label: string }[]>([]);
  const [codexModels, setCodexModels] = useState<{ id: string; label: string }[]>([]);
  const [codexDefaultModel, setCodexDefaultModel] = useState('');
  const [grokModels, setGrokModels] = useState<{ id: string; label: string }[]>([]);
  const [grokDefaultModel, setGrokDefaultModel] = useState('');
  const [modelPicker, setModelPicker] = useState<{
    agent: AgentSeat;
    roomName: string;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    if (!roomMenu && !modelPicker) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        setRoomMenu(null);
        setModelPicker(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [roomMenu, modelPicker]);

  useEffect(() => {
    if (health.installedClis?.agy) {
      fetch('/api/agy/models')
        .then((r) => r.json())
        .then((d) => {
          if (Array.isArray(d.models)) setAgyModels(d.models);
        })
        .catch(() => {});
    }
    if (health.installedClis?.codex) {
      fetch('/api/codex/models')
        .then((r) => r.json())
        .then((d) => {
          if (Array.isArray(d.models)) setCodexModels(d.models);
          if (typeof d.defaultModel === 'string') setCodexDefaultModel(d.defaultModel);
        })
        .catch(() => {});
    }
    if (health.installedClis?.grok) {
      fetch('/api/grok/models')
        .then((r) => r.json())
        .then((d) => {
          if (Array.isArray(d.models)) setGrokModels(d.models);
          if (typeof d.defaultModel === 'string') setGrokDefaultModel(d.defaultModel);
        })
        .catch(() => {});
    }
  }, [health.installedClis?.agy, health.installedClis?.codex, health.installedClis?.grok]);

  const handleDropEmployeeToRoom = async (
    roomId: string,
    emp: { name: string; clientType: ClientType; permissionLevel?: AgentSeat['permissionLevel']; providerId?: string },
  ) => {
    const room = rooms.find((r) => r.id === roomId);
    const exists = agents.some(
      (a) => a.roomId === roomId && a.name.toLowerCase() === emp.name.toLowerCase(),
    );
    setExpandedRooms((prev) => new Set(prev).add(roomId));
    setOpenRosters((prev) => new Set(prev).add(roomId));
    if (exists) {
      setDropNotice(tr(`${emp.name} is already in "${room?.name || 'project'}"`, `${emp.name} 已在「${room?.name || '该项目'}」中`));
      setTimeout(() => setDropNotice(null), 2000);
      return;
    }
    try {
      const res = await fetch('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: emp.name,
          clientType: emp.clientType,
          role: '',
          skills: [],
          permissionLevel: emp.permissionLevel ?? 'full',
          providerId: emp.providerId,
          roomId,
        }),
      });
      if (!res.ok) {
        const d = await res.json().catch(() => null);
        setDropNotice(
          (typeof d?.error === 'string' && d.error) ||
            tr(`Failed to add ${emp.name}`, `添加 ${emp.name} 失败`),
        );
        setTimeout(() => setDropNotice(null), 3000);
        return;
      }
      setDropNotice(tr(`Added ${emp.name} to "${room?.name || 'project'}"`, `已将 ${emp.name} 拖入「${room?.name || '项目'}」`));
      setTimeout(() => setDropNotice(null), 2000);
    } catch {
      setDropNotice(tr(`Network error adding ${emp.name}`, `添加 ${emp.name} 失败（网络异常）`));
      setTimeout(() => setDropNotice(null), 3000);
    }
  };

  // Deduplicated "My Employees" (全局现有 Agent 员工列表)
  const employeeRoster = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        name: string;
        clientType: ClientType;
        sampleAgent: AgentSeat;
        online: boolean;
        working: boolean;
        connected: boolean;
        roomCount: number;
      }
    >();
    for (const a of agents) {
      const key = `${a.clientType}:${a.name.toLowerCase()}`;
      const online = isAgentOnline(a);
      const working = !a.muted && a.status === 'working';
      const conn = isAgentConnected(a, health.installedClis);
      const isRealRoom = a.roomId !== '__pool__';
      const prev = map.get(key);
      if (!prev) {
        map.set(key, {
          key,
          name: a.name,
          clientType: a.clientType,
          sampleAgent: a,
          online,
          working,
          connected: conn,
          roomCount: isRealRoom ? 1 : 0,
        });
      } else {
        if (isRealRoom) prev.roomCount += 1;
        if (working && !prev.working) {
          prev.working = true;
          prev.online = true;
          prev.sampleAgent = a;
        } else if (online && !prev.online) {
          prev.online = true;
          prev.sampleAgent = a;
        }
        if (conn) prev.connected = true;
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.working !== b.working) return a.working ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      if (a.connected !== b.connected) return a.connected ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  }, [agents, health.installedClis]);

  const onlineEmployeeCount = employeeRoster.filter((e) => e.online).length;

  const savingName = useRef(false);
  const submitRename = async (agentId: string, employee = false) => {
    if (savingName.current) return;
    savingName.current = true;
    try {
      if (renameDraft.trim()) await renameAgent(agentId, renameDraft.trim(), employee);
      setRenamingId(current => current === agentId ? null : current);
    } catch (e) {
      window.alert((e as Error).message);
    } finally {
      savingName.current = false;
    }
  };

  const submitRoomRename = async (roomId: string) => {
    if (renameRoomDraft.trim()) {
      await updateRoom(roomId, { name: renameRoomDraft.trim() });
    }
    setRenamingRoomId(null);
  };

  const handleRoomPickFolder = async (room: Room) => {
    setRoomMenu(null);
    const res = await fetch('/api/system/pick-folder', { method: 'POST' });
    const data = await res.json();
    if (data.ok && data.path) {
      const existing =
        room.workspacePaths && room.workspacePaths.length > 0
          ? room.workspacePaths
          : room.workspacePath
            ? [room.workspacePath]
            : [];
      if (!existing.includes(data.path)) {
        await updateRoom(room.id, { workspacePaths: [...existing, data.path] });
        setDropNotice(tr(`Folder added to "${room.name}"`, `已添加文件夹到「${room.name}」`));
        setTimeout(() => setDropNotice(null), 2000);
      }
    }
  };

  const toggleExpand = (roomId: string) => {
    setExpandedRooms((prev) => {
      const next = new Set(prev);
      if (next.has(roomId)) next.delete(roomId);
      else next.add(roomId);
      return next;
    });
  };

  const toggleRoster = (roomId: string) => {
    setOpenRosters((prev) => {
      const next = new Set(prev);
      if (next.has(roomId)) next.delete(roomId);
      else next.add(roomId);
      return next;
    });
  };

  const archiveRoom = (target: Room) => {
    const hidden = new Set([...archived, target.id]);
    saveQuick({ archived: [...hidden] });
    if (activeRoomId === target.id) {
      const parentId = target.thread?.parentId;
      const next =
        rooms.find((r) => r.id === parentId && !hidden.has(r.id)) ??
        rooms.find((r) => !r.thread && !hidden.has(r.id));
      if (next) setActiveRoom(next.id);
    }
    setDropNotice(tr(`Archived "${target.name}"`, `已存档「${target.name}」`));
    setTimeout(() => setDropNotice(null), 2600);
  };

  const handleQuickChat = () => {
    startDraft({ kind: 'chat' });
  };

  return (
    <aside className="tynk-side">
      {/* Codex-style top window chrome row (traffic lights + collapse + history nav) */}
      <div
        className="side-chrome"
        onMouseDown={handleWindowDragMouseDown}
        onDoubleClick={handleWindowDragDoubleClick}
      >
        {onCollapse && (
          <button className="icon-btn hidden md:flex" onClick={onCollapse} title={tr(`Collapse sidebar  ${modCombo('B')}`, `收起侧栏  ${modCombo('B')}`)}>
            <PanelLeft size={16} />
          </button>
        )}
        <div className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            className="icon-btn"
            onClick={goBack}
            disabled={!canGoBack}
            title={tr('Back', '返回上一个对话')}
            aria-label={tr('Back', '返回')}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={goForward}
            disabled={!canGoForward}
            title={tr('Forward', '前进到下一个对话')}
            aria-label={tr('Forward', '前进')}
          >
            <ChevronRight size={16} />
          </button>
        </div>
      </div>

      {/* Studio Brand Lockup & Quick Search Pill */}
      <div className="side-brand">
        <div className="side-brand-lockup">
          <img
            src="/apple-touch-icon.png"
            alt="Tynk"
            draggable={false}
            className="h-[26px] w-[26px] shrink-0 rounded-[8px] object-cover shadow-xs ring-1 ring-black/5 select-none"
          />
          <span className="side-brand-wordmark">Tynk</span>
        </div>
        <button
          type="button"
          className="side-search-btn"
          onClick={onSearch}
          title={tr(`Search  ${modCombo('K')}`, `搜索  ${modCombo('K')}`)}
          aria-label={tr('Search', '搜索')}
        >
          <Search size={14} />
          <kbd>{modCombo('K')}</kbd>
        </button>
      </div>

      <div className="side-nav">
        <button
          onClick={handleQuickChat}
          data-active={draftComposer?.kind === 'chat' ? 'true' : undefined}
        >
          <SquarePen size={16} />
          {tr('New chat', '新对话')}
        </button>
        <ActivityCenter/>
      </div>

      {dropNotice && (
        <div className="mx-3 mb-2 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-[11px] font-medium text-blue-700">
          {dropNotice}
        </div>
      )}

      {/* Chat & Project tree */}
      <div className="flex-1 space-y-1 overflow-y-auto px-2.5 pb-3">
        {[
          ...(chatRooms.length > 0
            ? [{ kind: 'header' as const, label: tr('Chats', '对话'), addable: false }, ...chatRooms.map((r) => ({ kind: 'room' as const, room: r }))]
            : []),
          { kind: 'header' as const, label: tr('Projects', '项目'), addable: true },
          ...projectVisibleRooms.map((r) => ({ kind: 'room' as const, room: r })),
        ].map((entry) => {
          if (entry.kind === 'header') {
            return (
              <div key={'hdr-' + entry.label}>
                <div className="flex items-center justify-between px-2 pt-3 pb-1 text-[12px] font-medium text-neutral-500">
                  <span>{entry.label}</span>
                  {entry.addable && (
                    <button
                      type="button"
                      onClick={() => startDraft({ kind: 'project' })}
                      title={tr('New project', '新建项目')}
                      aria-label={tr('New project', '新建项目')}
                      className={`flex h-6 w-6 items-center justify-center rounded-md transition ${
                        draftComposer?.kind === 'project'
                          ? 'bg-neutral-200 text-neutral-900'
                          : 'text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-900'
                      }`}
                    >
                      <Plus size={15} />
                    </button>
                  )}
                </div>
              </div>
            );
          }
          const room = entry.room;
          const isRoomActive = !draftComposer && room.id === activeRoomId;
          const isThread = room.thread?.kind === 'thread';
          const pureChat = isPureChat(room);
          const isExpanded = expandedRooms.has(room.id);
          const isRosterOpen = openRosters.has(room.id);
          const depth = room.thread ? (rooms.find((r) => r.id === room.thread?.parentId)?.thread ? 2 : 1) : 0;
          const roomAgents = agents.filter((a) => a.roomId === room.id);
          const roomTasks = tasks.filter((t) => t.roomId === room.id);
          const lead = ['roundtable', 'manual', 'pipeline'].includes(room.mode) ? '' : room.leadName || 'Human';
          const isRoomWorking =
            roomAgents.some((a) => !a.muted && a.status === 'working') ||
            streamingRooms.includes(room.id);
          const lastActivity = lastActivityByRoom.get(room.id) ?? room.createdAt;
          const isDropTarget = dragOverRoomId === room.id && draggingEmp !== null;
          const isOrderTarget =
            dragOverOrderRoomId === room.id && draggingRoomId !== null && draggingRoomId !== room.id;

          return (
            <div
              key={room.id}
              data-branch-depth={depth}
              draggable={renamingRoomId !== room.id}
              onDragStart={(e) => {
                if (draggingEmp || draggingHatRoomId) return;
                setDraggingRoomId(room.id);
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('application/x-roundtable-room', room.id);
              }}
              onDragEnd={() => {
                setDraggingRoomId(null);
                setDragOverOrderRoomId(null);
              }}
              onDragOver={(e) => {
                if (draggingRoomId && draggingRoomId !== room.id) {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dragOverOrderRoomId !== room.id) setDragOverOrderRoomId(room.id);
                  return;
                }
                if (!draggingEmp) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                if (dragOverRoomId !== room.id) setDragOverRoomId(room.id);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setDragOverRoomId((cur) => (cur === room.id ? null : cur));
                  setDragOverOrderRoomId((cur) => (cur === room.id ? null : cur));
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                const movedRoomId =
                  draggingRoomId || e.dataTransfer.getData('application/x-roundtable-room');
                if (movedRoomId&&rooms.find(r=>r.id===movedRoomId)?.thread?.parentId!==room.thread?.parentId)return
                if (movedRoomId && movedRoomId !== room.id) {
                  setDraggingRoomId(null);
                  setDragOverOrderRoomId(null);
                  const ids = orderedRooms.map((r) => r.id).filter((id) => id !== movedRoomId);
                  const targetIdx = ids.indexOf(room.id);
                  if (targetIdx !== -1) {
                    ids.splice(targetIdx, 0, movedRoomId);
                    void reorderRooms(ids);
                  }
                  return;
                }
                let payload = draggingEmp;
                if (!payload) {
                  try {
                    const raw = e.dataTransfer.getData('application/x-roundtable-agent');
                    if (raw) payload = JSON.parse(raw);
                  } catch {
                    // ignore
                  }
                }
                setDragOverRoomId(null);
                setDraggingEmp(null);
                if (payload) {
                  void handleDropEmployeeToRoom(room.id, payload);
                }
              }}
              className={`rounded-xl transition ${
                isDropTarget
                  ? 'bg-blue-50/80 ring-2 ring-blue-400 ring-dashed'
                  : isOrderTarget
                    ? 'border-t-2 border-blue-500 bg-blue-50/40'
                    : draggingRoomId === room.id
                      ? 'opacity-50'
                      : ''
              }`}
            >
              {/* Project / Sub-task Row */}
              <div
                onContextMenu={(e) => {
                  e.preventDefault();
                  window.getSelection()?.removeAllRanges();
                  setRoomMenu({ room, x: e.clientX, y: e.clientY });
                }}
                className={`project-row group ${isThread ? 'thread-row' : ''}`}
                data-active={isRoomActive && !selectedAgentId && !focusedEmployeeKey}
              >
                {renamingRoomId === room.id ? (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void submitRoomRename(room.id);
                    }}
                    className="flex flex-1 items-center gap-1"
                  >
                    <input
                      value={renameRoomDraft}
                      onChange={(e) => setRenameRoomDraft(e.target.value)}
                      autoFocus
                      onBlur={() => void submitRoomRename(room.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setRenamingRoomId(null);
                      }}
                      className="min-w-0 flex-1 rounded border border-blue-500 bg-white px-1.5 py-0.5 text-xs text-slate-900 outline-none"
                    />
                    <button type="submit" className="rounded p-0.5 text-emerald-600 hover:bg-slate-100">
                      <Check className="h-3.5 w-3.5" />
                    </button>
                  </form>
                ) : (
                  <>
                    {pureChat ? (
                      <span className="folder-toggle" title="聊天模式">
                        <MessageSquare size={16} />
                      </span>
                    ) : !isThread ? (
                      <button
                        className="folder-toggle"
                        onClick={() => toggleExpand(room.id)}
                        aria-expanded={isExpanded}
                        title={isExpanded ? '收起项目' : '展开项目'}
                      >
                        {isExpanded ? <FolderOpen size={17} /> : <Folder size={17} />}
                      </button>
                    ) : room.thread?.finishedAt || room.thread?.waiting || room.paused ? (
                      <span className="folder-toggle">
                        <ThreadIcon room={room} />
                      </span>
                    ) : null}
                    <button
                      title={room.name}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      onClick={() => {
                        if (!isThread && !pureChat && isRoomActive && !selectedAgentId && !focusedEmployeeKey) {
                          toggleExpand(room.id);
                          return;
                        }
                        setActiveRoom(room.id);
                        if (pureChat) {
                          setCenterTab('chat');
                        } else if (!isThread) {
                          setExpandedRooms((prev) => new Set(prev).add(room.id));
                        }
                      }}
                    >
                      <span className="truncate">{room.name}</span>
                      {room.pinned && <Pin size={12} />}
                      {isDropTarget && <span className="text-xs">加入</span>}
                      {room.thread?.finishedAt || room.thread?.waiting ? (
                        <small className="ml-auto shrink-0 text-neutral-500">
                          {room.thread.finishedAt ? '完成' : '等前置'}
                        </small>
                      ) : isRoomWorking || room.team?.runs.some((r) => !r.ended) ? (
                        <span title="正在执行" className="connection online ml-auto" />
                      ) : room.paused ? (
                        <Pause size={12} className="ml-auto text-neutral-500" />
                      ) : isThread ? (
                        <small className="thread-age ml-auto shrink-0">
                          {formatShortAge(lastActivity)}
                        </small>
                      ) : null}
                    </button>
                  </>
                )}
                <div className="row-actions flex shrink-0 items-center gap-0.5">
                  <button
                    type="button"
                    title={isRosterOpen ? `收起成员 (${roomAgents.length})` : `查看成员 (${roomAgents.length})`}
                    aria-label={`成员 ${roomAgents.length}`}
                    aria-expanded={isRosterOpen}
                    data-open={isRosterOpen}
                    className="roster-toggle"
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleRoster(room.id);
                    }}
                  >
                    <Users size={14} />
                    {roomAgents.length > 0 && <span>{roomAgents.length}</span>}
                  </button>
                  <button
                    title="项目菜单"
                    className="icon-btn"
                    onClick={(e) => setRoomMenu({ room, x: e.clientX, y: e.clientY })}
                  >
                    <Ellipsis size={16} />
                  </button>
                </div>
              </div>
              {/* Project Controls (Overview + New Sub-task) when expanded (Work Mode only) */}
              {isExpanded && !isThread && !pureChat && <BranchNav room={room} />}
              {/* Member Agent Roster (toggled via the dedicated Users icon next to the project) */}
              {isRosterOpen && (
                <div className="members">
                  {/* Human member row (drop target for white hard hat!) */}
                  <div
                    onDragOver={(e) => {
                      if (draggingHatRoomId !== room.id) return;
                      e.preventDefault();
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = 'move';
                      if (hatDropTarget !== 'Human') setHatDropTarget('Human');
                    }}
                    onDragLeave={() => {
                      if (hatDropTarget === 'Human') setHatDropTarget(null);
                    }}
                    onDrop={(e) => {
                      if (draggingHatRoomId !== room.id) return;
                      e.preventDefault();
                      e.stopPropagation();
                      setDraggingHatRoomId(null);
                      setHatDropTarget(null);
                      void updateRoom(room.id, { leadName: 'Human' });
                      setDropNotice(tr(`Lead set to ${userName}`, `已将总控设为 ${userName}`));
                      setTimeout(() => setDropNotice(null), 1800);
                    }}
                    className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition ${
                      hatDropTarget === 'Human'
                        ? 'bg-blue-50 text-blue-800 ring-2 ring-blue-400'
                        : isRoomActive && selectedAgentId === null
                          ? 'text-neutral-700'
                          : 'text-slate-600 hover:bg-slate-200/50 hover:text-slate-900'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <button
                        onClick={() => selectAgent(room.id, null)}
                        className="flex min-w-0 items-center gap-2 text-left"
                      >
                        {prefs.userAvatar ? (
                          <img
                            src={prefs.userAvatar}
                            alt={userName}
                            className="h-5 w-5 shrink-0 rounded-full object-cover ring-1 ring-slate-200"
                          />
                        ) : (
                          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-blue-100 text-blue-600">
                            <User className="h-3 w-3" />
                          </span>
                        )}
                        <span className="truncate">{userName}</span>
                      </button>
                      {lead === 'Human' && (
                        <span
                          draggable
                          onDragStart={(e) => {
                            e.stopPropagation();
                            setDraggingHatRoomId(room.id);
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('application/x-roundtable-hat', room.id);
                          }}
                          onDragEnd={() => {
                            setDraggingHatRoomId(null);
                            setHatDropTarget(null);
                          }}
                          title="包工头（按住可拖动这顶白顶安全帽戴给其他成员）"
                          className="inline-flex shrink-0 cursor-grab items-center transition hover:scale-125 active:cursor-grabbing"
                        >
                          <WhiteHardHatIcon className="h-4 w-4" />
                        </span>
                      )}
                    </div>
                    <button
                      onClick={() => {
                        setActiveRoom(room.id);
                        setCenterTab('progress');
                      }}
                      className="shrink-0 text-[11px] text-slate-400 hover:text-slate-600"
                    >
                      {hatDropTarget === 'Human' ? tr('Drop to assign lead', '放手戴帽') : tr('Progress', '全部进展')}
                    </button>
                  </div>

                  {/* Participating Agents */}
                  {roomAgents.length === 0 ? (
                    <div className="px-2 py-1.5 text-[11px] text-slate-400">{tr('No members yet', '还没有成员')}</div>
                  ) : (
                    roomAgents.map((agent) => {
                      const isSelected = isRoomActive && selectedAgentId === agent.id;
                      const agentTaskCount = roomTasks.filter(
                        (t) => t.assignee?.toLowerCase() === agent.name.toLowerCase(),
                      ).length;
                      const isLead = lead.toLowerCase() === agent.name.toLowerCase();
                      const online = isAgentOnline(agent);
                      const hasConnected = isAgentConnected(agent, health.installedClis);

                      const isHatTarget = draggingHatRoomId === room.id && hatDropTarget === agent.name;

                      return (
                        <div
                          key={agent.id}
                          onDragOver={(e) => {
                            if (draggingHatRoomId !== room.id) return;
                            e.preventDefault();
                            e.stopPropagation();
                            e.dataTransfer.dropEffect = 'move';
                            if (hatDropTarget !== agent.name) setHatDropTarget(agent.name);
                          }}
                          onDragLeave={() => {
                            if (hatDropTarget === agent.name) setHatDropTarget(null);
                          }}
                          onDrop={(e) => {
                            if (draggingHatRoomId !== room.id) return;
                            e.preventDefault();
                            e.stopPropagation();
                            setDraggingHatRoomId(null);
                            setHatDropTarget(null);
                            void updateRoom(room.id, { leadName: agent.name });
                            setDropNotice(tr(`Lead set to ${agent.name}`, `已将总控设为 ${agent.name}`));
                            setTimeout(() => setDropNotice(null), 1800);
                          }}
                          className={`group/ag flex items-center justify-between rounded-lg px-2 py-1.5 text-xs transition ${
                            isHatTarget
                              ? 'bg-blue-50 text-blue-800 ring-2 ring-blue-400'
                              : isSelected
                                ? 'bg-black/[.06] text-neutral-900 font-medium'
                                : 'text-slate-600 hover:bg-slate-200/50 hover:text-slate-900'
                          }`}
                        >
                          {renamingId === agent.id ? (
                            <form
                              onSubmit={(e) => {
                                e.preventDefault();
                                void submitRename(agent.id);
                              }}
                              className="flex flex-1 items-center gap-1"
                            >
                              <AgentIcon clientType={agent.clientType} size="xs" />
                              <input
                                value={renameDraft}
                                onChange={(e) => setRenameDraft(e.target.value)}
                                autoFocus
                                onBlur={() => void submitRename(agent.id)}
                                className="min-w-0 flex-1 rounded border border-blue-500 bg-white px-1.5 py-0.5 text-xs text-slate-900 outline-none"
                              />
                              <button
                                type="submit"
                                className="rounded p-0.5 text-emerald-600 hover:bg-slate-100"
                              >
                                <Check className="h-3 w-3" />
                              </button>
                            </form>
                          ) : (
                            <>
                              <button
                                onClick={() => selectAgent(room.id, agent.id)}
                                onContextMenu={(e) => {
                                  e.preventDefault();
                                  setUsageMenu({ agent, x: e.clientX, y: e.clientY });
                                }}
                                title={
                                  agent.name +
                                  ' · ' +
                                  statusText(agent, health.installedClis) +
                                  (hasConnected
                                    ? ' · ' + connectedTitle(agent, health.installedClis)
                                    : '') +
                                  ' · 右键查看用量'
                                }
                                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                              >
                                <span className="relative shrink-0">
                                  <AgentIcon clientType={agent.clientType} size="xs" />
                                  <span
                                    className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[#f8f9fb] ${statusDotColor(agent)}`}
                                  />
                                </span>
                                <span className="truncate">{agent.name}</span>
                                {isLead && (
                                  <span
                                    draggable
                                    onClick={(e) => e.stopPropagation()}
                                    onDragStart={(e) => {
                                      e.stopPropagation();
                                      setDraggingHatRoomId(room.id);
                                      e.dataTransfer.effectAllowed = 'move';
                                      e.dataTransfer.setData('application/x-roundtable-hat', room.id);
                                    }}
                                    onDragEnd={() => {
                                      setDraggingHatRoomId(null);
                                      setHatDropTarget(null);
                                    }}
                                    title="包工头（按住可拖动这顶白顶安全帽戴给其他成员）"
                                    className="inline-flex shrink-0 cursor-grab items-center transition hover:scale-125 active:cursor-grabbing"
                                  >
                                    <WhiteHardHatIcon className="h-4 w-4" />
                                  </span>
                                )}
                              </button>
                              <div className="seat-actions ml-1 flex shrink-0 items-center gap-0.5">
                                {supportsModelSwitch(agent, health.installedClis) ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const rect = e.currentTarget.getBoundingClientRect();
                                      setModelPicker({
                                        agent,
                                        roomName: room.name,
                                        x: rect.right + 6,
                                        y: rect.top - 8,
                                      });
                                    }}
                                    title={`当前模型：${agent.preferredModel || '默认'}（点击为「${room.name}」单独切换模型）`}
                                    className="inline-flex max-w-[76px] items-center gap-0.5 truncate rounded-md border border-slate-200/90 bg-slate-50 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 transition hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
                                  >
                                    <span className="truncate">
                                      {shortModelLabel(
                                        agent.preferredModel,
                                        agent.clientType,
                                        codexDefaultModel,
                                        grokDefaultModel,
                                      )}
                                    </span>
                                    <ChevronDown className="h-2.5 w-2.5 shrink-0 opacity-60" />
                                  </button>
                                ) : null}
                                {(agent.cliIssue || agent.muted || agent.status === 'working') && (
                                  <span
                                    className={`seat-status whitespace-nowrap text-[11px] ${
                                      agent.cliIssue
                                        ? 'text-amber-600'
                                        : online
                                          ? 'text-emerald-600'
                                          : 'text-slate-400'
                                    }`}
                                  >
                                    {statusText(agent, health.installedClis)}
                                  </span>
                                )}
                                {agentTaskCount > 0 && (
                                  <span className="text-[10px] text-slate-500">
                                    {tr(`${agentTaskCount} tasks`, `${agentTaskCount}任务`)}
                                  </span>
                                )}
                                <button
                                  onClick={() => {
                                    setRenamingId(agent.id);
                                    setRenameDraft(agent.name);
                                  }}
                                  title={tr('Rename', '重命名')}
                                  className="rounded p-0.5 text-slate-400 opacity-0 transition hover:bg-slate-200 hover:text-slate-700 group-hover/ag:opacity-100"
                                >
                                  <Pencil className="h-2.5 w-2.5" />
                                </button>
                                <button
                                  onClick={() => {
                                    if (window.confirm(tr(`Remove ${agent.name} from this project?`, '将 ' + agent.name + ' 移出当前项目？')))
                                      void removeAgent(agent.id);
                                  }}
                                  title={tr('Remove from project', '移出该项目')}
                                  className="rounded p-0.5 text-slate-400 opacity-0 transition hover:bg-rose-50 hover:text-rose-600 group-hover/ag:opacity-100"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                      );
                    })
                  )}

                  <button
                    onClick={() => setShowConnectModal(true, room.id)}
                    className="flex w-full items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] text-slate-500 transition hover:bg-slate-200/50 hover:text-blue-600"
                  >
                    <UserPlus className="h-3 w-3" />
                    {tr('Add member', '添加成员')}
                  </button>
                </div>
              )}
            </div>
          );
        })}
        <Archived/>
      </div>

      {/* Expandable Employee Roster Drawer (toggled by the Users icon next to Settings) */}
      {rosterExpanded && (
        <div className="border-t border-slate-200/80 px-2.5 pt-2 pb-2">
          <div className="mb-1.5 flex items-center justify-between px-1.5">
            <span className="flex items-center gap-1.5 text-xs font-medium text-slate-600">
              <Users className="h-3.5 w-3.5 text-slate-400" />
              <span>{tr(`Members (${employeeRoster.length})`, `员工 (${employeeRoster.length})`)}</span>
              {onlineEmployeeCount > 0 && (
                <span className="text-[11px] font-normal text-emerald-600">
                  {tr(`· ${onlineEmployeeCount} online`, `· ${onlineEmployeeCount} 在线`)}
                </span>
              )}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setShowConnectModal(true)}
                title={tr('Connect new AI agent', '接入新 Agent 员工')}
                className="flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-slate-500 transition hover:bg-slate-200/70 hover:text-blue-600"
              >
                <Plus className="h-3.5 w-3.5" />
                {tr('Add', '添加')}
              </button>
              <button
                type="button"
                onClick={() => setRosterExpanded(false)}
                title={tr('Close members', '收起员工列表')}
                className="rounded-md p-0.5 text-slate-400 transition hover:bg-slate-200/70 hover:text-slate-600"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <div className="max-h-56 space-y-0.5 overflow-y-auto">
            {employeeRoster.length === 0 ? (
              <div className="px-2 py-2 text-[11px] text-slate-400">
                {tr('No members yet. Click "+ Add" above to connect an agent.', '暂无员工，点右上角「+ 添加」接入 Agent')}
              </div>
            ) : (
              employeeRoster.map((emp, idx) => {
                const brandLabel = CLIENT_META[emp.clientType]?.label || emp.clientType;
                const shortBrand = emp.clientType === 'codex' ? 'Codex' : brandLabel;
                const showBrandTag =
                  emp.name.toLowerCase() !== brandLabel.toLowerCase() &&
                  emp.name.toLowerCase() !== shortBrand.toLowerCase();
                const isEmpFocused = focusedEmployeeKey === emp.key;
                const isExplicitDefault = prefs.defaultAgentKey === emp.key;
                const isImplicitDefault = !prefs.defaultAgentKey && idx === 0;
                const isDefault = isExplicitDefault || isImplicitDefault;
                if (renamingId === emp.sampleAgent.id) {
                  return (
                    <form
                      key={emp.key}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitRename(emp.sampleAgent.id, true);
                      }}
                      className="flex items-center gap-1.5 rounded-lg bg-white px-2 py-1 ring-1 ring-blue-400"
                    >
                      <AgentIcon clientType={emp.clientType} size="xs" />
                      <input
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        autoFocus
                        onBlur={() => void submitRename(emp.sampleAgent.id, true)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setRenamingId(null);
                        }}
                        className="min-w-0 flex-1 bg-transparent text-xs text-slate-900 outline-none"
                      />
                      <button
                        type="submit"
                        className="rounded p-0.5 text-emerald-600 hover:bg-slate-100"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                    </form>
                  );
                }
                return (
                  <button
                    key={emp.key}
                    draggable
                    onDragStart={(e) => {
                      const payload = {
                        name: emp.name,
                        clientType: emp.clientType,
                        permissionLevel: emp.sampleAgent.permissionLevel,
                        providerId: emp.sampleAgent.providerId,
                      };
                      setDraggingEmp(payload);
                      e.dataTransfer.effectAllowed = 'copy';
                      e.dataTransfer.setData('application/x-roundtable-agent', JSON.stringify(payload));
                      e.dataTransfer.setData('text/plain', emp.name);
                    }}
                    onDragEnd={() => {
                      setDraggingEmp(null);
                      setDragOverRoomId(null);
                    }}
                    onClick={() => setFocusedEmployee(isEmpFocused ? null : emp.key)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      window.getSelection()?.removeAllRanges();
                      setUsageMenu({ agent: emp.sampleAgent, x: e.clientX, y: e.clientY });
                    }}
                    title={connectedTitle(emp.sampleAgent, health.installedClis)}
                    className={`group/emp flex w-full cursor-grab items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs transition active:cursor-grabbing ${
                      usageMenu?.agent.id === emp.sampleAgent.id
                        ? 'bg-blue-50/80 text-blue-900 ring-2 ring-blue-500/70'
                        : draggingEmp?.name === emp.name && draggingEmp?.clientType === emp.clientType
                          ? 'opacity-50 ring-1 ring-blue-300'
                          : isEmpFocused
                            ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/90'
                            : 'text-slate-700 hover:bg-white hover:shadow-[0_1px_2px_rgba(15,23,42,0.04)]'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="relative shrink-0">
                        <AgentIcon clientType={emp.clientType} size="xs" />
                        <span
                          className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[#f8f9fb] ${
                            emp.working
                              ? 'bg-emerald-500 animate-pulse'
                              : emp.online
                                ? 'bg-emerald-500'
                                : 'bg-slate-400'
                          }`}
                        />
                      </span>
                      <span className="min-w-[28px] truncate font-medium text-slate-800">{emp.name}</span>
                      <span
                        role="button"
                        tabIndex={-1}
                        title={tr('Rename alias', '改备注')}
                        onClick={(e) => {
                          e.stopPropagation();
                          setRenamingId(emp.sampleAgent.id);
                          setRenameDraft(emp.name);
                        }}
                        className="hidden shrink-0 rounded p-0.5 text-slate-300 transition hover:bg-slate-200/70 hover:text-slate-700 group-hover/emp:inline-flex"
                      >
                        <Pencil size={10} />
                      </span>
                      <span
                        role="button"
                        tabIndex={-1}
                        title={tr('Default for new chats', '新对话默认成员')}
                        onClick={(e) => {
                          e.stopPropagation();
                          updatePrefs({
                            defaultAgentKey: isExplicitDefault ? undefined : emp.key,
                          });
                        }}
                        className={`shrink-0 rounded p-0.5 transition ${
                          isDefault
                            ? 'text-amber-500 opacity-100'
                            : 'hidden text-slate-300 hover:text-amber-500 group-hover/emp:inline-flex'
                        }`}
                      >
                        <Star
                          size={11}
                          className={isDefault ? 'fill-amber-400 text-amber-500' : ''}
                        />
                      </span>
                      {showBrandTag && (
                        <span className="shrink-0 rounded bg-slate-200/70 px-1 py-0.5 text-[9px] text-slate-500">
                          {shortBrand}
                        </span>
                      )}
                      {emp.connected && (
                        <Link2
                          className={`h-2.5 w-2.5 shrink-0 ${emp.online ? 'text-emerald-600' : 'text-slate-400'}`}
                        />
                      )}
                    </span>
                    {emp.working ? (
                      <span className="ml-1.5 inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                        {tr('Working', '干活中')}
                      </span>
                    ) : (
                      (() => {
                        const q = quotaFor(emp.sampleAgent, liveUsage);
                        const firstWin = q?.synced ? q.windows?.[0] : undefined;
                        const extra = q?.balance?.remainingTokens;
                        const extraLabel = extra != null ? formatCompactTokens(extra, lang === 'zh') : null;
                        return (
                          <span className="ml-1.5 flex shrink-0 items-center gap-1">
                            {firstWin && (
                              <span
                                title={tr(
                                  `${firstWin.labelEn || firstWin.label}: ${firstWin.remainingPercent}% left (right-click to refresh)`,
                                  `${firstWin.label}：剩余 ${firstWin.remainingPercent}%（右键查看详情/刷新）`,
                                )}
                                className={`rounded px-1 py-0.5 font-mono text-[9px] font-semibold tabular-nums ${
                                  firstWin.remainingPercent > 50
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : firstWin.remainingPercent > 20
                                      ? 'bg-amber-50 text-amber-700'
                                      : 'bg-rose-50 text-rose-700'
                                }`}
                              >
                                {firstWin.remainingPercent}%
                              </span>
                            )}
                            {emp.clientType === 'muse' && q?.synced && extraLabel && (
                              <span
                                title={tr(
                                  `Permanent allowance left: ~${extraLabel} tokens (never expires)`,
                                  `永久额度剩余：约 ${extraLabel} Tokens（从不过期）`,
                                )}
                                className="rounded bg-sky-50 px-1 py-0.5 font-mono text-[9px] font-semibold tabular-nums text-sky-700"
                              >
                                {extraLabel}
                              </span>
                            )}
                            {!(emp.clientType === 'muse' && q?.synced && extraLabel && !emp.online && !emp.sampleAgent.cliIssue) && (
                              <span
                                className={`text-[10px] ${
                                  emp.online
                                    ? 'font-medium text-emerald-600'
                                    : emp.sampleAgent.cliIssue
                                      ? 'text-amber-600'
                                      : emp.connected
                                        ? 'text-slate-500'
                                        : 'text-slate-400'
                                }`}
                              >
                                {emp.online ? tr('Online', '在线') : statusText(emp.sampleAgent, health.installedClis)}
                              </span>
                            )}
                          </span>
                        );
                      })()
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Bottom Profile + Settings + Employees Icon Bar */}
      <div className="profile flex items-center gap-1.5 p-2.5">
        <button
          onClick={() => setShowSettings(!showSettings)}
          title={tr('Settings & Profile', '点击打开设置与个人资料')}
          className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition ${
            showSettings
              ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200'
              : 'text-slate-700 hover:bg-slate-200/60'
          }`}
        >
          {prefs.userAvatar ? (
            <img
              src={prefs.userAvatar}
              alt={userName}
              className="h-7 w-7 shrink-0 rounded-full object-cover ring-1 ring-slate-200"
            />
          ) : (
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-blue-600 text-white">
              <User className="h-3.5 w-3.5" />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-semibold text-slate-900">{userName}</div>
          </div>
          <Settings className="h-4 w-4 shrink-0 text-slate-400" />
        </button>
        <button
          type="button"
          onClick={() => setRosterExpanded((v) => !v)}
          aria-expanded={rosterExpanded}
          title={tr(
            `Members (${employeeRoster.length}${onlineEmployeeCount > 0 ? ` · ${onlineEmployeeCount} online` : ''}) — click to view or drag into projects`,
            `全部员工 (${employeeRoster.length}${onlineEmployeeCount > 0 ? ` · ${onlineEmployeeCount} 在线` : ''})，点开查看详情并可拖入项目`,
          )}
          className={`relative flex h-10 shrink-0 items-center gap-1 rounded-xl px-2.5 text-xs font-medium transition ${
            rosterExpanded
              ? 'bg-white text-slate-900 shadow-xs ring-1 ring-slate-200'
              : 'text-slate-600 hover:bg-slate-200/60 hover:text-slate-900'
          }`}
        >
          <Users className="h-4 w-4 shrink-0" />
          <span className="tabular-nums">{employeeRoster.length}</span>
          {onlineEmployeeCount > 0 && (
            <span className="absolute top-1.5 right-1.5 h-1.5 w-1.5 rounded-full bg-emerald-500" />
          )}
        </button>
      </div>

      {usageMenu && <AgentUsageMenu menu={usageMenu} onClose={() => setUsageMenu(null)} />}

      {/* Antigravity / macOS Style Project Right-Click Context Menu */}
      {roomMenu && (
        <div
          className="fixed inset-0 z-50"
          onClick={() => setRoomMenu(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setRoomMenu(null);
          }}
        >
          <div
            style={{
              left: Math.max(10, Math.min(roomMenu.x, window.innerWidth - 220)),
              top: Math.max(10, Math.min(roomMenu.y, window.innerHeight - 300)),
            }}
            onClick={(e) => e.stopPropagation()}
            className="fixed w-48 rounded-2xl border border-slate-200/80 bg-white/98 p-1.5 text-[13px] text-slate-800 shadow-lg backdrop-blur-md"
          >
            <button
              onClick={() => {
                setRenamingRoomId(roomMenu.room.id);
                setRenameRoomDraft(roomMenu.room.name);
                setRoomMenu(null);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-100"
            >
              <Pencil className="h-4 w-4 text-slate-500" />
              <span>{tr('Rename', '重命名')}</span>
            </button>
            <button
              onClick={() => {
                void updateRoom(roomMenu.room.id, { pinned: !roomMenu.room.pinned });
                setRoomMenu(null);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-100"
            >
              <Pin className="h-4 w-4 text-slate-500" />
              <span>{roomMenu.room.pinned ? tr('Unpin', '取消置顶') : tr('Pin', '置顶')}</span>
            </button>

            <div className="my-1 border-t border-slate-100" />

            <button
              onClick={() => void handleRoomPickFolder(roomMenu.room)}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-100"
            >
              <FolderPlus className="h-4 w-4 text-slate-500" />
              <span>{tr('Add folder', '添加文件夹')}</span>
            </button>
            <button
              onClick={async () => {
                await copyToClipboard(roomMenu.room.id);
                setDropNotice(tr(`Copied ID: ${roomMenu.room.id}`, `已复制 ID：${roomMenu.room.id}`));
                setTimeout(() => setDropNotice(null), 1800);
                setRoomMenu(null);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-100"
            >
              <Copy className="h-4 w-4 text-slate-500" />
              <span>{tr('Copy ID', '复制 ID')}</span>
            </button>
            <button
              onClick={() => {
                const target = roomMenu.room;
                useWorkspaceStore.setState({
                  threadEditor: {
                    op: 'create',
                    parent: target.thread?.kind === 'thread' ? target.thread.parentId : target.id,
                  },
                });
                setRoomMenu(null);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-100"
            >
              <GitFork className="h-4 w-4 text-slate-500" />
              <span>{tr('Fork', '分叉')}</span>
            </button>
            <button
              disabled={!!(roomMenu.room.thread?.finishedAt||roomMenu.room.thread?.pausedByParent)}
              onClick={() => {
                void updateRoom(roomMenu.room.id, { paused: !roomMenu.room.paused });
                setRoomMenu(null);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-100 disabled:opacity-35"
            >
              {roomMenu.room.paused ? (
                <PlayCircle className="h-4 w-4 text-slate-500" />
              ) : (
                <PauseCircle className="h-4 w-4 text-slate-500" />
              )}
              <span>
                {roomMenu.room.thread?.finishedAt
                  ? tr('Completed', '已交付')
                  : roomMenu.room.thread?.pausedByParent
                    ? tr('Parent paused', '上级已暂停')
                    : roomMenu.room.paused
                      ? tr('Resume', '恢复协作')
                      : tr('Pause', '暂停协作')}
              </span>
            </button>

            <div className="my-1 border-t border-slate-100" />

            <button
              disabled={
                !roomMenu.room.thread &&
                rooms.filter((r) => !r.thread && !archived.includes(r.id)).length <= 1
              }
              onClick={() => {
                archiveRoom(roomMenu.room);
                setRoomMenu(null);
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-slate-100 disabled:opacity-35"
            >
              <Archive className="h-4 w-4 text-slate-500" />
              <span>{tr('Archive', '存档')}</span>
            </button>
          </div>
        </div>
      )}
      {/* Per-Project Seat Model Picker Popover */}
      {modelPicker && (
        <div
          className="fixed inset-0 z-50"
          onClick={() => setModelPicker(null)}
          onContextMenu={(e) => {
            e.preventDefault();
            setModelPicker(null);
          }}
        >
          <div
            style={{
              left: Math.max(12, Math.min(modelPicker.x, window.innerWidth - 260)),
              top: Math.max(12, Math.min(modelPicker.y, window.innerHeight - 360)),
            }}
            onClick={(e) => e.stopPropagation()}
            className="fixed w-[248px] overflow-hidden rounded-xl border border-slate-200/90 bg-white/95 p-1.5 text-xs text-slate-700 shadow-2xl backdrop-blur-md"
          >
            <div className="border-b border-slate-100 px-2.5 py-1.5">
              <div className="truncate text-[11px] font-semibold text-slate-900">
                {modelPicker.agent.name} · {tr('Model', '切换模型')}
              </div>
              <div className="truncate text-[10px] text-slate-400">
                {modelPicker.roomName}
              </div>
            </div>
            <div className="mt-1 max-h-72 space-y-0.5 overflow-y-auto">
              <button
                onClick={async () => {
                  await updateAgent(modelPicker.agent.id, { preferredModel: '' });
                  setDropNotice(tr(`${modelPicker.agent.name} reset to default`, `${modelPicker.agent.name} 已恢复默认模型`));
                  setTimeout(() => setDropNotice(null), 1800);
                  setModelPicker(null);
                }}
                className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition ${
                  !modelPicker.agent.preferredModel
                    ? 'bg-blue-50 font-medium text-blue-700'
                    : 'hover:bg-slate-100'
                }`}
              >
                <span className="truncate">
                  {modelPicker.agent.clientType === 'codex'
                    ? `${tr('Default', '默认')} (${codexDefaultModel || 'Codex'})`
                    : modelPicker.agent.clientType === 'grok' ||
                        modelPicker.agent.clientType === 'grok-bot'
                      ? `${tr('Default', '默认')} (${grokDefaultModel || 'Grok'})`
                      : modelPicker.agent.clientType === 'claude-code'
                        ? `${tr('Default', '默认')} (Claude Sonnet 5.5 M)`
                        : modelPicker.agent.clientType === 'gemini-cli'
                          ? `${tr('Default', '默认')} (Gemini 4 Neon M)`
                          : `${tr('Default', '默认')} (Antigravity)`}
                </span>
                {!modelPicker.agent.preferredModel && (
                  <Check className="h-3.5 w-3.5 shrink-0 text-blue-600" />
                )}
              </button>
              {(modelPicker.agent.clientType === 'codex'
                ? codexModels
                : modelPicker.agent.clientType === 'grok' || modelPicker.agent.clientType === 'grok-bot'
                  ? grokModels
                  : modelPicker.agent.clientType === 'claude-code'
                    ? agyModels.filter((m) => m.id.toLowerCase().includes('claude'))
                    : modelPicker.agent.clientType === 'gemini-cli'
                      ? agyModels.filter((m) => m.id.toLowerCase().includes('gemini'))
                      : agyModels
              ).map((m) => {
                const active = modelPicker.agent.preferredModel === m.id;
                return (
                  <button
                    key={m.id}
                    onClick={async () => {
                      await updateAgent(modelPicker.agent.id, { preferredModel: m.id });
                      setDropNotice(
                        tr(`${modelPicker.agent.name} → ${m.label}`, `${modelPicker.agent.name} 已切为 ${m.label}`),
                      );
                      setTimeout(() => setDropNotice(null), 2000);
                      setModelPicker(null);
                    }}
                    className={`flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left transition ${
                      active ? 'bg-blue-50 font-medium text-blue-700' : 'hover:bg-slate-100'
                    }`}
                  >
                    <span className="truncate">{m.label}</span>
                    {active && <Check className="h-3.5 w-3.5 shrink-0 text-blue-600" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}

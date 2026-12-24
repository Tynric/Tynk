import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  CornerDownRight,
  FileCode2,
  FileText,
  Film,
  Folder,
  FolderOpen,
  GitBranch,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  Wrench,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { t, useI18n } from '../i18n';
import type { CollaborationMode, ProjectPhase, Room, TaskStatus } from '../types';
import type { Task } from '../../../v2/hub-core/model.js';
import {
  goTo,
  modeNames,
  taskDisplay,
  teamAction,
  MemberHandoverSection,
  LongTaskSection,
  WorkbenchSection,
} from './TeamProgress';
import { RecoveryBanner } from './RecoveryBanner';
import { SwarmLauncher, SwarmRosterStrip } from './SwarmPanel';
import { OrgChartPanel } from './OrgChartPanel';
import { DependencyActions } from './DependencyActions';
import { canInvite, progress, workingSeats } from './swarmWorkflow';
import {
  buildPhaseTimeline,
  extractProjectOutputs,
  type OutputCategory,
  type StepOutcome,
} from './overviewDerived';

const ProjectMapView = lazy(() =>
  import('./ProjectMapView').then((m) => ({ default: m.ProjectMapView })),
);

const STATUS_CYCLE: Record<TaskStatus, TaskStatus> = {
  todo: 'in_progress',
  in_progress: 'review',
  review: 'done',
  done: 'todo',
};

const PHASE_META: Record<ProjectPhase, { en: string; zh: string; badge: string; dot: string }> = {
  planning: { en: 'Planning', zh: '规划讨论', badge: 'bg-blue-50 text-blue-700 ring-1 ring-blue-200/80', dot: 'bg-blue-500' },
  building: { en: 'Building', zh: '搭建开发', badge: 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200/80', dot: 'bg-indigo-500' },
  verifying: { en: 'Verifying', zh: '验收测试', badge: 'bg-purple-50 text-purple-700 ring-1 ring-purple-200/80', dot: 'bg-purple-500' },
  waiting_decision: { en: 'Decision', zh: '待你拍板', badge: 'bg-amber-50 text-amber-800 ring-1 ring-amber-200/80', dot: 'bg-amber-500' },
  done: { en: 'Done', zh: '已完成', badge: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200/80', dot: 'bg-emerald-500' },
};

const OUTCOME_META: Record<StepOutcome, { en: string; zh: string; cls: string }> = {
  advance: { en: 'Advance', zh: '推进', cls: 'bg-slate-100 text-slate-600' },
  decision: { en: 'Decision', zh: '拍板', cls: 'bg-purple-50 text-purple-700' },
  output: { en: 'Output', zh: '产出', cls: 'bg-emerald-50 text-emerald-700' },
  blocked: { en: 'Blocked', zh: '止步', cls: 'bg-rose-50 text-rose-700' },
  question: { en: 'Ask', zh: '提问', cls: 'bg-amber-50 text-amber-700' },
};

function branchStatus(r: Room) {
  if (r.thread?.finishedAt) return t('Done', '已完成');
  if (r.thread?.waiting) return t('Waiting', '等前置');
  if (r.paused) return t('Paused', '已暂停');
  const tasks = r.team?.tasks ?? [];
  if (tasks.some((x) => ['blocked', 'approval'].includes(x.phase) || (x.stop && !x.offered && x.phase !== 'cancelled')))
    return t('Action needed', '需处理');
  if (r.team?.runs.some((x) => !x.ended)) return t('Running', '执行中');
  if (tasks.some((x) => !['done', 'cancelled'].includes(x.phase))) return t('Queued', '待接单');
  return t('Active', '讨论中');
}

function formatShortTime(ts: number) {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${min}`;
}

type OverviewTab = 'tasks' | 'timeline' | 'outputs' | 'map' | 'org';

function normalizeInitialTab(tab?: string): OverviewTab {
  if (tab === 'decisions' || tab === 'outputs') return 'outputs';
  if (tab === 'timeline' || tab === 'map' || tab === 'org') return tab;
  return 'tasks';
}

export function CompactOverview({
  room,
  rooms,
  initialSubTab = 'tasks',
  onCreateBranch,
}: {
  room: Room;
  rooms: Room[];
  initialSubTab?: OverviewTab | 'decisions';
  onCreateBranch: (r: Room) => void;
}) {
  const { tr } = useI18n();
  const orgModeShort: Partial<Record<CollaborationMode, string>> = {
    hierarchy: tr('Org', '分层'),
    orchestrated: tr('Lead', '一对多'),
    roundtable: tr('Flat', '圆桌'),
    pipeline: tr('Pipeline', '流水线'),
    manual: tr('Direct', '直连'),
  };
  const {
    agents,
    tasks,
    messages,
    artifacts,
    resources,
    activeStreams,
    setActiveRoom,
    setCenterTab,
    updateRoom,
    updateAgent,
    createTask,
    updateTask,
    deleteTask,
  } = useWorkspaceStore(
    useShallow((s) => ({
      agents: s.agents,
      tasks: s.tasks,
      messages: s.messages,
      artifacts: s.artifacts,
      resources: s.resources,
      activeStreams: s.activeStreams,
      setActiveRoom: s.setActiveRoom,
      setCenterTab: s.setCenterTab,
      updateRoom: s.updateRoom,
      updateAgent: s.updateAgent,
      createTask: s.createTask,
      updateTask: s.updateTask,
      deleteTask: s.deleteTask,
    })),
  );

  const [subTab, setSubTab] = useState<OverviewTab>(() => normalizeInitialTab(initialSubTab));
  const [swarmOpen, setSwarmOpen] = useState(false);
  const [opsOpen, setOpsOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [expandedStages, setExpandedStages] = useState<Record<string, boolean>>({});
  const [outputFilter, setOutputFilter] = useState<'all' | OutputCategory>('all');
  const [recentCommits, setRecentCommits] = useState<
    Array<{ hash: string; subject: string; date?: string; author?: string }>
  >([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Quick single-line task input
  const [quickTitle, setQuickTitle] = useState('');
  const [quickAssignee, setQuickAssignee] = useState('');

  useEffect(() => {
    setSubTab(normalizeInitialTab(initialSubTab));
    setExpandedStages({});
    setError('');
  }, [initialSubTab, room.id]);

  // Fetch read-only git commits when Outputs tab is opened on a repo-backed room (zero AI)
  useEffect(() => {
    if (subTab !== 'outputs' || !room.workspacePath) return;
    let alive = true;
    fetch(`/api/rooms/${encodeURIComponent(room.id)}/workbench`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!alive) return;
        const commits = data?.fileDiff?.recentCommits;
        setRecentCommits(Array.isArray(commits) ? commits : []);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [subTab, room.id, room.workspacePath]);

  const streamingRooms = Object.values(activeStreams).map((x) => x.roomId);
  const isThread = room.thread?.kind === 'thread';
  const children = isThread ? [] : rooms.filter((r) => r.thread?.parentId === room.id);
  const branches = children.flatMap((r) => [r, ...rooms.filter((s) => s.thread?.parentId === r.id)]);
  const scopeRooms = [room, ...branches];
  const allAgents = agents.filter((a) => scopeRooms.some((r) => r.id === a.roomId));
  const roomMembers = agents.filter((a) => a.roomId === room.id && !a.muted);

  const working = workingSeats(scopeRooms, Object.values(activeStreams));
  const onlineNames = new Set(
    allAgents
      .filter((a) => !a.muted && (working.has(a.id) || ['online', 'working', 'waiting'].includes(a.status)))
      .map((a) => a.name.toLowerCase()),
  );

  // Team tasks (Swarm plan) + manual tasks
  const teamTasks = (room.team?.tasks ?? []).filter(
    (t) => t.phase !== 'cancelled' && !(t.kind === 'plan' && t.phase === 'done'),
  );
  const manualTasks = tasks.filter((t) => t.roomId === room.id);
  const { total: totalTaskCount, done: doneTaskCount } = progress(scopeRooms, tasks);
  const local = progress([room], manualTasks);
  const pendingItems = scopeRooms.flatMap((r) =>
    (r.team?.tasks ?? [])
      .filter(
        (t) =>
          ['blocked', 'approval'].includes(t.phase) ||
          (!t.offered && t.stop && !['cancelled', 'done'].includes(t.phase)),
      )
      .map((t) => ({ r, t })),
  );

  const sortedBranches = [...branches].sort((a, b) => {
    const score = (x: Room) =>
      x.thread?.finishedAt
        ? 3
        : x.thread?.waiting
          ? 2
          : streamingRooms.includes(x.id) || x.team?.runs.some((r) => !r.ended)
            ? 0
            : 1;
    return score(a) - score(b) || b.createdAt - a.createdAt;
  });

  // Pure client-side chronological phase stages (zero extra AI calls)
  const phaseStages = useMemo(() => buildPhaseTimeline(messages, room.id), [messages, room.id]);

  // Pure client-side auto-extracted outputs (Git/code, video/media, docs)
  const allOutputs = useMemo(
    () =>
      extractProjectOutputs({
        room,
        messages,
        artifacts,
        resources,
        branches,
        recentCommits,
      }),
    [room, messages, artifacts, resources, branches, recentCommits],
  );
  const visibleOutputs =
    outputFilter === 'all' ? allOutputs : allOutputs.filter((o) => o.category === outputFilter);

  async function runTeamCmd(targetRoomId: string, body: object) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await teamAction(targetRoomId, body);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleQuickAddTask(e: React.FormEvent) {
    e.preventDefault();
    if (!quickTitle.trim() || busy) return;
    setBusy(true);
    try {
      await createTask(room.id, {
        title: quickTitle.trim(),
        assignee: quickAssignee || undefined,
      });
      setQuickTitle('');
    } finally {
      setBusy(false);
    }
  }

  async function openLocalOutput(filePath: string) {
    try {
      await fetch(`/api/rooms/${encodeURIComponent(room.id)}/open-local-file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath, reveal: true }),
      });
    } catch {
      // ignore
    }
  }

  const renderTeamTaskRow = (t: Task) => {
    const info = taskDisplay(room.team, t);
    const open = expandedId === t.id;
    const done = t.phase === 'done';
    const eligible = roomMembers.filter((m) => canInvite(room.team, t, m.id));
    return (
      <div key={t.id} className="co-row">
        <div className="co-row-main">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
            onClick={() => setExpandedId(open ? null : t.id)}
          >
            {done ? (
              <CheckCircle2 size={15} className="shrink-0 text-emerald-600" />
            ) : t.run ? (
              <Activity size={15} className="shrink-0 text-blue-600" />
            ) : (
              <Circle size={15} className="shrink-0 text-slate-400" />
            )}
            <span className={`truncate text-[13px] ${done ? 'text-slate-400 line-through' : 'font-medium text-slate-800'}`}>
              {t.title}
            </span>
          </button>
          <span className="co-state-pill" data-state={info.label}>
            {info.label}
          </span>
          {info.owner && <span className="shrink-0 text-[11px] text-slate-500">{info.owner}</span>}
          {t.phase === 'approval' && (
            <button
              type="button"
              className="co-chip-btn primary"
              disabled={busy || room.paused}
              onClick={() => void runTeamCmd(room.id, { op: 'approve', task: t.id })}
            >
              {tr('Approve', '批准')}
            </button>
          )}
          {t.phase === 'blocked' && (
            <button
              type="button"
              className="co-chip-btn primary"
              disabled={busy || room.paused}
              onClick={() => void runTeamCmd(room.id, { op: 'retry', task: t.id })}
            >
              {tr('Retry', '重试')}
            </button>
          )}
          <button
            type="button"
            title={tr('Open detailed progress', '查看详细进展')}
            className="shrink-0 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            onClick={() => goTo('progress', t.id)}
          >
            <ArrowUpRight size={14} />
          </button>
        </div>
        {open && (
          <div className="co-row-detail">
            {t.criteria && <p>{t.criteria}</p>}
            {t.result && <p className="text-emerald-700">✓ {t.result}</p>}
            {t.stop && <p className="text-amber-700">{t.stop}</p>}
            {!done && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {!t.run && ['ready', 'review'].includes(t.phase) && eligible.length > 0 && (
                  <select
                    aria-label={tr('Assign member', '指派成员')}
                    value=""
                    disabled={busy || room.paused}
                    className="co-mini-select"
                    onChange={(e) => {
                      if (e.target.value) void runTeamCmd(room.id, { op: 'invite', task: t.id, member: e.target.value });
                    }}
                  >
                    <option value="" disabled>
                      {tr('Invite…', '指派接单…')}
                    </option>
                    {eligible.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                )}
                <DependencyActions
                  task={t}
                  tasks={room.team?.tasks ?? []}
                  disabled={busy || room.paused}
                  submit={(body) => runTeamCmd(room.id, body)}
                />
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const toggleStage = (stageId: string, defaultOpen: boolean) => {
    setExpandedStages((prev) => ({
      ...prev,
      [stageId]: prev[stageId] !== undefined ? !prev[stageId] : !defaultOpen,
    }));
  };

  return (
    <div className={subTab === 'map' ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'overview-scroll'}>
      <div className={subTab === 'map' ? 'co-sheet !mb-0 !pb-3 shrink-0' : 'co-sheet'}>
        {/* Compact Header */}
        <header className="co-header">
          <div className="min-w-0">
            <h2>{isThread ? tr('Task Progress', '任务进展') : tr('Overview', '总控')}</h2>
            <p>
              {!isThread && tr(`${branches.length} branches · `, `${branches.length} 分任务 · `)}
              {totalTaskCount > 0
                ? tr(`${doneTaskCount}/${totalTaskCount} done`, `${doneTaskCount}/${totalTaskCount} 完成`)
                : tr('No tasks yet', '暂无任务')}
              {tr(` · ${onlineNames.size} online`, ` · ${onlineNames.size} 在线`)}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {room.team && (
              <select
                aria-label={tr('Coordination mode', '协作模式')}
                disabled={busy}
                className="co-mini-select"
                value={room.team.mode ?? 'auto'}
                onChange={(e) => void runTeamCmd(room.id, { op: 'policy', mode: e.target.value })}
              >
                {Object.entries(modeNames).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            )}
            {!isThread && !room.thread?.finishedAt && !room.thread?.waiting && (
              <>
                <button type="button" className="swarm-secondary-btn" onClick={() => onCreateBranch(room)}>
                  <Plus size={14} />
                  {tr('Branch', '分任务')}
                </button>
                <button type="button" className="swarm-secondary-btn" onClick={() => setSwarmOpen(true)}>
                  <Sparkles size={14} />
                  {tr('Launch Swarm', '启动 Swarm')}
                </button>
              </>
            )}
            <button
              type="button"
              aria-pressed={opsOpen}
              title={tr('Ops & Workbench', '运维与工程工作台')}
              onClick={() => setOpsOpen((v) => !v)}
              className={`swarm-secondary-btn !px-2 ${opsOpen ? '!border-blue-300 !bg-blue-50 !text-blue-700' : ''}`}
            >
              <Wrench size={14} />
            </button>
          </div>
        </header>

        <SwarmRosterStrip agents={allAgents} working={working} />

        {/* Clean 5-Tab Navigation: Org | Tasks | Timeline | Outputs | Map */}
        <div className="co-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={subTab === 'org'} onClick={() => setSubTab('org')}>
            {tr('Org', '架构')}
            <small>{orgModeShort[room.mode] ?? tr('Team', '协作')}</small>
          </button>
          <button type="button" role="tab" aria-selected={subTab === 'tasks'} onClick={() => setSubTab('tasks')}>
            {tr('Tasks', '任务')}
            {(branches.length + local.total) > 0 && <small>{branches.length + local.total}</small>}
          </button>
          <button type="button" role="tab" aria-selected={subTab === 'timeline'} onClick={() => setSubTab('timeline')}>
            {tr('Timeline', '时间线')}
            {phaseStages.length > 0 && <small>{phaseStages.length}</small>}
          </button>
          <button type="button" role="tab" aria-selected={subTab === 'outputs'} onClick={() => setSubTab('outputs')}>
            {tr('Outputs', '产出')}
            {allOutputs.length > 0 && <small>{allOutputs.length}</small>}
          </button>
          <button type="button" role="tab" aria-selected={subTab === 'map'} onClick={() => setSubTab('map')}>
            {tr('Map', '地图')}
          </button>
        </div>

        {/* Optional Ops Drawer (Handover, Budgets, Engineering Workbench) */}
        {opsOpen && (
          <div className="space-y-2 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3">
            {roomMembers.length >= 2 && <MemberHandoverSection roomId={room.id} seats={roomMembers} />}
            <LongTaskSection roomId={room.id} />
            {room.workspacePath && <WorkbenchSection roomId={room.id} />}
          </div>
        )}

        {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}

        {/* Tab 1: Swarm Plan & Tasks */}
        {subTab === 'tasks' && (
          <div className="space-y-4">
            <RecoveryBanner
              key={room.id}
              roomId={room.id}
              taskTitleById={(taskId) => room.team?.tasks.find((t) => t.id === taskId)?.title}
              memberNameById={(seatId) =>
                room.team?.agents.find((a) => a.id === seatId)?.name ||
                roomMembers.find((a) => a.id === seatId)?.name ||
                seatId
              }
            />
            {pendingItems.length > 0 && (
              <section className="co-card co-warn-card">
                <div className="co-card-title">
                  {tr(`Needs attention · ${pendingItems.length}`, `需你处理 · ${pendingItems.length}`)}
                </div>
                <div className="divide-y divide-amber-200/60">
                  {pendingItems.map(({ r, t: task }) => (
                    <div key={task.id} className="flex items-center gap-2 py-2 text-xs">
                      <button
                        type="button"
                        className="min-w-0 flex-1 truncate text-left font-medium text-amber-950 hover:underline"
                        onClick={() => {
                          if (r.id !== room.id) setActiveRoom(r.id);
                          goTo('progress', task.id);
                        }}
                      >
                        {r.id !== room.id ? `${r.name} · ` : ''}
                        {task.title}
                      </button>
                      <span className="max-w-[44%] break-words text-amber-700">
                        {task.stop || taskDisplay(r.team, task).label}
                      </span>
                      {task.phase === 'approval' && (
                        <button
                          type="button"
                          className="co-chip-btn primary"
                          disabled={busy || r.paused}
                          onClick={() => void runTeamCmd(r.id, { op: 'approve', task: task.id })}
                        >
                          {tr('Approve', '批准')}
                        </button>
                      )}
                      {task.phase === 'blocked' && (
                        <button
                          type="button"
                          className="co-chip-btn primary"
                          onClick={() => {
                            if (r.id !== room.id) setActiveRoom(r.id);
                            goTo('progress', task.id);
                          }}
                        >
                          {tr('Inspect', '查看')}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {!isThread && sortedBranches.length > 0 && (
              <section className="co-card">
                <div className="co-card-title">
                  <span>{tr('Branches', '并行分任务')}</span>
                  <small>{sortedBranches.length}</small>
                </div>
                <div className="divide-y divide-slate-100">
                  {sortedBranches.map((r) => {
                    const th = r.thread!;
                    const nested = th.parentId !== room.id;
                    const people = agents.filter((a) => a.roomId === r.id && !a.muted).map((a) => a.name);
                    const isolated =
                      Boolean(r.workspacePath) &&
                      Boolean(room.workspacePath) &&
                      r.workspacePath !== room.workspacePath;
                    const st = branchStatus(r);
                    const branch = progress([r], tasks);
                    return (
                      <button
                        key={r.id}
                        type="button"
                        className="co-branch-line"
                        data-nested={nested}
                        onClick={() => {
                          setActiveRoom(r.id);
                          setCenterTab(th.kind === 'project' ? 'overview' : 'chat');
                        }}
                      >
                        {th.kind === 'project' ? (
                          <Folder size={14} className="shrink-0 text-slate-500" />
                        ) : nested ? (
                          <CornerDownRight size={14} className="shrink-0 text-slate-400" />
                        ) : (
                          <GitBranch size={14} className="shrink-0 text-slate-500" />
                        )}
                        <span className="min-w-0 flex-1 truncate text-left font-medium text-slate-800">
                          {r.name}
                          {isolated && <em className="swarm-badge">{tr('Worktree', '工作树')}</em>}
                        </span>
                        <span className="hidden max-w-[120px] truncate text-[11px] text-slate-400 sm:inline">
                          {people.join(', ')}
                        </span>
                        {branch.total > 0 && (
                          <small className="tabular-nums text-slate-500">
                            {branch.done}/{branch.total}
                          </small>
                        )}
                        <span className="co-state-pill" data-state={st}>
                          {st}
                        </span>
                        <ChevronRight size={13} className="shrink-0 text-slate-300" />
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            <section className="co-card">
              <div className="co-card-title">
                <span>{tr('Swarm Plan & Tasks', 'Swarm 规划与任务')}</span>
                <small>{local.total > 0 ? `${local.done}/${local.total}` : '0'}</small>
                <button className="co-chip-btn" onClick={() => setCenterTab('progress')}>
                  {tr('Details', '详细进展')}
                </button>
              </div>
              {teamTasks.length === 0 && manualTasks.length === 0 ? (
                <div className="py-5 text-center text-xs text-slate-400">
                  {tr('Enable Swarm in Chat to auto-generate plans here.', '在对话开启 Swarm 后，主 Agent 拆解的计划会自动同步到这里')}
                </div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {teamTasks.map(renderTeamTaskRow)}
                  {manualTasks.map((task) => {
                    const done = task.status === 'done';
                    const open = expandedId === task.id;
                    return (
                      <div key={task.id} className="co-row">
                        <div className="co-row-main">
                          <button
                            type="button"
                            title={tr('Toggle status', '切换状态')}
                            onClick={() => void updateTask(task.id, { status: STATUS_CYCLE[task.status] })}
                            className="shrink-0"
                          >
                            {done ? (
                              <CheckCircle2 size={15} className="text-emerald-600" />
                            ) : task.status === 'in_progress' ? (
                              <Clock size={15} className="text-amber-500" />
                            ) : (
                              <Circle size={15} className="text-slate-400" />
                            )}
                          </button>
                          <button
                            type="button"
                            className={`min-w-0 flex-1 truncate text-left text-[13px] ${done ? 'text-slate-400 line-through' : 'text-slate-800'}`}
                            onClick={() => setExpandedId(open ? null : task.id)}
                          >
                            {task.title}
                          </button>
                          {task.assignee && (
                            <span className="shrink-0 text-[11px] text-slate-500">@{task.assignee}</span>
                          )}
                          <button
                            type="button"
                            title={tr('Delete task', '删除任务')}
                            onClick={() => void deleteTask(task.id)}
                            className="shrink-0 rounded p-1 text-slate-300 hover:text-rose-600"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                        {open && (task.acceptanceCriteria || task.result) && (
                          <div className="co-row-detail">
                            {task.acceptanceCriteria && <p>{task.acceptanceCriteria}</p>}
                            {task.result && <p className="text-emerald-700">✓ {task.result}</p>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <form onSubmit={(e) => void handleQuickAddTask(e)} className="co-quick-add">
                <Plus size={14} className="shrink-0 text-slate-400" />
                <input
                  value={quickTitle}
                  onChange={(e) => setQuickTitle(e.target.value)}
                  placeholder={tr('Add a task…', '手动添加任务…')}
                  disabled={busy}
                />
                <select
                  aria-label={tr('Assignee', '负责人')}
                  value={quickAssignee}
                  onChange={(e) => setQuickAssignee(e.target.value)}
                  className="co-mini-select"
                >
                  <option value="">{tr('Unassigned', '不指派')}</option>
                  <option value="Human">{tr('Me', '我自己')}</option>
                  {roomMembers.map((m) => (
                    <option key={m.id} value={m.name}>
                      @{m.name}
                    </option>
                  ))}
                </select>
                <button type="submit" disabled={!quickTitle.trim() || busy} className="co-chip-btn primary">
                  {tr('Add', '添加')}
                </button>
              </form>
            </section>
          </div>
        )}

        {/* Tab 2: Chronological Phase Timeline (Zero-AI auto-grouped) */}
        {subTab === 'timeline' && (
          <div className="space-y-2.5">
            {phaseStages.length === 0 ? (
              <section className="co-card py-8 text-center text-xs text-slate-400">
                {tr('Stages appear automatically as the team chats.', '对话开始后会自动按时间顺序归类项目阶段')}
              </section>
            ) : (
              phaseStages.map((stage, idx) => {
                const meta = PHASE_META[stage.phase];
                const isLatest = idx === phaseStages.length - 1;
                const open = expandedStages[stage.id] ?? isLatest;
                const rangeLabel =
                  stage.startSeq === stage.endSeq ? `#${stage.startSeq}` : `#${stage.startSeq}–#${stage.endSeq}`;
                return (
                  <section key={stage.id} className="co-card !p-0 overflow-hidden">
                    <button
                      type="button"
                      onClick={() => toggleStage(stage.id, isLatest)}
                      className="flex w-full items-center gap-2.5 px-4 py-3 text-left transition hover:bg-slate-50/80"
                    >
                      <span className={`h-2 w-2 shrink-0 rounded-full ${meta.dot}`} />
                      <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${meta.badge}`}>
                        {tr(meta.en, meta.zh)}
                      </span>
                      {stage.rework && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200/70">
                          <RotateCcw size={10} />
                          {tr('New round', '新一轮')}
                        </span>
                      )}
                      <span className="shrink-0 font-mono text-[11px] text-slate-400 tabular-nums">
                        {rangeLabel}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-xs font-medium text-slate-800">
                        {stage.headline}
                      </span>
                      <span className="hidden shrink-0 items-center gap-1.5 text-[11px] sm:inline-flex">
                        {stage.counts.output > 0 && (
                          <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-700">
                            {stage.counts.output} {tr('out', '产出')}
                          </span>
                        )}
                        {stage.counts.blocked > 0 && (
                          <span className="rounded bg-rose-50 px-1.5 py-0.5 text-rose-700">
                            {stage.counts.blocked} {tr('blocked', '止步')}
                          </span>
                        )}
                      </span>
                      <span className="hidden shrink-0 text-[11px] text-slate-400 md:inline tabular-nums">
                        {formatShortTime(stage.startAt)}
                      </span>
                      {open ? (
                        <ChevronDown size={14} className="shrink-0 text-slate-400" />
                      ) : (
                        <ChevronRight size={14} className="shrink-0 text-slate-400" />
                      )}
                    </button>

                    {open && (
                      <div className="divide-y divide-slate-100 border-t border-slate-100 bg-slate-50/35 px-4">
                        {stage.interactions.map((step) => {
                          const om = OUTCOME_META[step.outcome];
                          return (
                            <div key={step.id} className="flex items-start gap-2.5 py-2.5 text-xs">
                              <button
                                type="button"
                                onClick={() => goTo('chat', step.id)}
                                title={tr('Jump to message', '定位到原消息')}
                                className="mt-0.5 shrink-0 font-mono text-[10.5px] text-slate-400 hover:text-blue-600 tabular-nums"
                              >
                                #{step.seq}
                              </button>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-medium text-slate-800">{step.from}</span>
                                  <ArrowRight size={11} className="text-slate-300" />
                                  <span className="text-slate-500">{step.to}</span>
                                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${om.cls}`}>
                                    {tr(om.en, om.zh)}
                                  </span>
                                </div>
                                <p className="mt-0.5 text-[12px] leading-relaxed text-slate-600">{step.summary}</p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              })
            )}
          </div>
        )}

        {/* Tab 3: Auto-Collected Outputs (Git / Video & Media / Docs) */}
        {subTab === 'outputs' && (
          <section className="co-card space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1">
                {(
                  [
                    ['all', tr('All', '全部')],
                    ['code', tr('Code / Git', '代码 / Git')],
                    ['media', tr('Video / Media', '视频 / 媒体')],
                    ['doc', tr('Docs', '文档')],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    aria-pressed={outputFilter === k}
                    onClick={() => setOutputFilter(k)}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                      outputFilter === k
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <small className="text-xs text-slate-400 tabular-nums">{visibleOutputs.length}</small>
            </div>

            {visibleOutputs.length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-400">
                {tr(
                  'Git commits, videos, files and docs from chat will appear here automatically.',
                  '对话里产出的 Git 版本、视频、文件和文档会自动汇聚在这里',
                )}
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {visibleOutputs.map((item) => {
                  const Icon =
                    item.category === 'code'
                      ? FileCode2
                      : item.category === 'media'
                        ? Film
                        : FileText;
                  const iconColor =
                    item.category === 'code'
                      ? 'text-indigo-600 bg-indigo-50'
                      : item.category === 'media'
                        ? 'text-rose-600 bg-rose-50'
                        : 'text-emerald-600 bg-emerald-50';
                  return (
                    <div key={item.id} className="flex items-center gap-3 py-2.5 text-xs">
                      <span className={`grid h-7 w-7 shrink-0 place-items-center rounded-lg ${iconColor}`}>
                        <Icon size={14} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-medium text-slate-800">{item.title}</span>
                          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                            {item.badge}
                          </span>
                        </div>
                        {item.subtitle && (
                          <div className="mt-0.5 truncate text-[11px] text-slate-400">{item.subtitle}</div>
                        )}
                      </div>
                      <span className="hidden shrink-0 text-[11px] text-slate-400 sm:inline">{item.author}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        {item.filePath && (
                          <button
                            type="button"
                            title={tr('Reveal in Finder', '在访达中打开')}
                            onClick={() => void openLocalOutput(item.filePath!)}
                            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                          >
                            <FolderOpen size={13} />
                          </button>
                        )}
                        {item.artifactId && (
                          <button
                            type="button"
                            onClick={() =>
                              useWorkspaceStore.setState({
                                centerTab: 'folder',
                                libraryTarget: { room: room.id, id: item.artifactId!, kind: 'artifact' },
                              })
                            }
                            className="co-chip-btn"
                          >
                            {tr('Open', '打开')}
                          </button>
                        )}
                        {item.resourceId && (
                          <button
                            type="button"
                            onClick={() =>
                              useWorkspaceStore.setState({
                                centerTab: 'folder',
                                libraryTarget: { room: room.id, id: item.resourceId!, kind: 'resource' },
                              })
                            }
                            className="co-chip-btn"
                          >
                            {tr('Open', '打开')}
                          </button>
                        )}
                        {item.branchRoomId && (
                          <button
                            type="button"
                            onClick={() => {
                              setActiveRoom(item.branchRoomId!);
                              setCenterTab('chat');
                            }}
                            className="co-chip-btn"
                          >
                            {tr('View', '查看')}
                          </button>
                        )}
                        {item.messageId && (
                          <button
                            type="button"
                            onClick={() => goTo('chat', item.messageId!)}
                            className="rounded-md px-1.5 py-1 font-mono text-[11px] text-blue-600 hover:bg-blue-50"
                            title={tr('Jump to message', '定位到原消息')}
                          >
                            #{item.messageSeq}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Tab 5: Org Chart */}
        {subTab === 'org' && (
          <OrgChartPanel
            room={room}
            members={roomMembers}
            onUpdateRoom={(id, patch) => updateRoom(id, patch)}
            onUpdateAgent={(id, patch) => updateAgent(id, patch)}
          />
        )}
      </div>

      {/* Tab 4: Standalone Full-Height Map Canvas */}
      {subTab === 'map' && (
        <div className="min-h-0 flex-1 border-t border-slate-200/80">
          <Suspense fallback={<div className="p-6 text-xs text-slate-400">{tr('Loading map…', '载入地图…')}</div>}>
            <ProjectMapView key={room.id} />
          </Suspense>
        </div>
      )}

      {swarmOpen && (
        <SwarmLauncher key={room.id} room={room} members={roomMembers} onClose={() => setSwarmOpen(false)} />
      )}
    </div>
  );
}

import { metrics, remaining, memberKey } from './agentMetrics';
import { useMemo, useEffect, useRef, useState } from 'react';
import { Sparkles, Plus, Trash2, X, Play, GitBranch, Layers } from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import type { AgentSeat, Room } from '../types';
import { AgentIcon, CLIENT_META } from './AgentBadge';
import { EnginePicker, resolveAutoEngine } from './QuickPanels';
import { runQuick, useQuick, ENGINE_LABELS } from './quick';

import {
  allocate,
  checkPlan,
  formatGoal,
  presets,
  readTemplates,
  templateFrom,
  templateKey,
  unavailable,
  type EditableTask,
  type Template,
} from './swarmWorkflow';

function resumeBatch(key: string): { goal: string; tasks: EditableTask[]; maxRuns?: number } {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (
      typeof draft?.goal === 'string' &&
      Array.isArray(draft.tasks) &&
      draft.tasks.every((t: EditableTask) => t.id && t.name && t.brief)
    )
      return draft;
  } catch {}
  return { goal: '', tasks: [] };
}

export function SwarmRosterStrip({ agents, working }: { agents: AgentSeat[]; working: Set<string> }) {
  const { tr } = useI18n();
  const unique = new Map<string, { agent: AgentSeat; state: 'working' | 'waiting' | 'offline' }>();
  for (const a of agents) {
    if (a.muted) continue;
    const state: 'working' | 'waiting' | 'offline' =
      a.status === 'working' || working.has(a.id)
        ? 'working'
        : a.status === 'online' || a.status === 'waiting'
          ? 'waiting'
          : 'offline';
    const key = a.name.toLowerCase();
    const prev = unique.get(key);
    if (
      !prev ||
      (state === 'working' && prev.state !== 'working') ||
      (state === 'waiting' && prev.state === 'offline')
    ) {
      unique.set(key, { agent: a, state });
    }
  }
  const list = Array.from(unique.values());
  if (!list.length) return null;
  return (
    <div className="swarm-roster">
      {list.map(({ agent, state }) => (
        <span
          key={agent.name}
          className="swarm-worker-chip"
          data-state={state}
          title={`${agent.name} · ${state === 'working' ? tr('Working', '执行中') : state === 'waiting' ? tr('Online', '在线') : tr('Offline', '离线')}`}
        >
          <AgentIcon clientType={agent.clientType} size="xs" />
          <b>{agent.name}</b>
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              state === 'working'
                ? 'bg-emerald-500 animate-pulse'
                : state === 'waiting'
                  ? 'bg-emerald-500'
                  : 'bg-slate-300'
            }`}
          />
        </span>
      ))}
    </div>
  );
}

export function SwarmLauncher({
  room,
  members: roster,
  onClose,
}: {
  room: Room;
  members: AgentSeat[];
  onClose: () => void;
}) {
  const { tr } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const engine = useQuick((s) => s.assistantEngine);
  const installed = useWorkspaceStore((s) => s.health.installedClis);
  const activeEngine = engine === 'auto' ? resolveAutoEngine(installed) : engine;
  const activeLabel = activeEngine ? ENGINE_LABELS[activeEngine] : tr('Local AI', '本机 AI');

  const excluded = roster.map((a) => ({ a, reason: unavailable(a, room, installed, tr) }));
  const rooms = useWorkspaceStore((s) => s.rooms);
  const seats = useWorkspaceStore((s) => s.agents);
  const usage = useWorkspaceStore((s) => s.liveUsage);
  const history = useMemo(() => metrics(rooms, seats), [rooms, seats]);
  const members = excluded
    .filter((x) => !x.reason)
    .map(({ a }) => {
      const left = remaining(a, usage),
        stats = history.get(memberKey(a));
      const record = stats && stats.reviewed >= 5 ? (stats.first / stats.reviewed - 0.5) * 3 : 0;
      const preference = record - (left == null ? 0 : left <= 0 ? 30 : left <= 15 ? 5 : 0);
      return { ...a, preference, left, stats };
    });
  const [custom, setCustom] = useState(readTemplates);
  const [selected, select] = useState(0);
  const builtin = presets(tr);
  const templates = [...builtin, ...custom];
  const [name, setName] = useState('');
  const [git, setGit] = useState<{ status?: string; error?: string }>({});
  const [saved, setSaved] = useState('');
  const key = 'tynk:swarm:v1:' + room.id;
  const [draft] = useState(() => resumeBatch(key));
  const [maxRuns, limit] = useState(draft.maxRuns ?? 0);
  const [goal, setGoal] = useState(draft.goal);
  const [tasks, setTasks] = useState<EditableTask[]>(() =>
    draft.tasks.map((task) => {
      if (task.createdId || task.reviewer) return task;
      return { ...allocate([task], members, Boolean(room.workspacePath))[0], id: task.id };
    }),
  );
  const completed = tasks.filter((t) => t.createdId).length;
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [error, setError] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const hasWorkspace = Boolean(room.workspacePath);
  const needsGit = tasks.some((t) => !t.createdId && t.workspace === 'worktree');
  const issue =
    checkPlan(tasks, goal, members, room, tr) ||
    (needsGit && !git.status ? git.error || tr('Checking Git…', '正在检查 Git…') : '');
  const locked = busy || launching || completed > 0;
  const used = new Set(tasks.flatMap((task) => [task.member, task.reviewer, task.alternate]));
  const offline = members.filter((a) => used.has(a.name) && a.status === 'offline').map((a) => a.name);
  function persist(next: Template[], index: number, message: string) {
    try {
      localStorage.setItem(templateKey, JSON.stringify(next));
      setCustom(next);
      select(index);
      setSaved(message);
      setName('');
      setError('');
    } catch {
      setError(tr('Local storage unavailable.', '无法写入本地存储。'));
    }
  }
  function saveTemplate() {
    const title = name.trim();
    if (!title || !tasks.length) return;
    if (templates.some((t) => t.name === title)) {
      setError(tr('Use a new name for this workflow.', '请使用新的工作流名称。'));
      return;
    }
    persist(
      [...custom, templateFrom(title, tasks, goal)],
      templates.length,
      tr('Saved locally', '已保存在本机'),
    );
  }

  useEffect(() => {
    if (!room.workspacePath) return;
    const ctrl = new AbortController();
    setGit({});
    runQuick(room, { op: 'git_status' }, ctrl.signal)
      .then(({ status }) => {
        if (!ctrl.signal.aborted) setGit({ status });
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setGit({ error: e.message });
      });
    return () => ctrl.abort();
  }, [room.id, room.workspacePath]);

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector('textarea')?.focus();
    return () => {
      abortRef.current?.abort();
      el.close();
    };
  }, []);

  async function generatePlan(useAi: boolean) {
    if (!goal.trim() || busy) return;
    setError('');
    if (!useAi) {
      const fill = (text: string) => text.replaceAll('{{goal}}', () => goal.trim());
      const steps = templates[selected].tasks.map((task) => ({
        ...task,
        name: fill(task.name),
        role: fill(task.role),
        brief: fill(task.brief),
        doneWhen: fill(task.doneWhen),
      }));
      setTasks(allocate(steps, members, hasWorkspace));
      return;
    }
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const data = await runQuick(
        room,
        {
          op: 'swarm_plan',
          text: goal.trim(),
          members: members.map((m) => m.name),
          hasWorkspace,
          engine,
        },
        controller.signal,
      );
      const planned = allocate(data.tasks ?? [], members, hasWorkspace);
      if (!planned.length)
        throw Error(tr('No steps returned. Try a local template.', '未生成有效任务，请使用本地模板。'));
      setTasks(planned);
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function updateTask(idx: number, patch: Partial<EditableTask>) {
    setTasks((prev) =>
      prev.map((t, i) => {
        if (i !== idx) return t;
        const updated = { ...t, ...patch };
        if (patch.member) {
          if (t.reviewer === patch.member) updated.reviewer = t.member;
          if (t.alternate === patch.member) updated.alternate = t.member;
        }
        if (patch.reviewer && t.alternate === patch.reviewer) updated.alternate = t.reviewer;
        return updated;
      }),
    );
  }

  function removeTask(idx: number) {
    setTasks((prev) =>
      prev
        .filter((_, i) => i !== idx)
        .map((t) => ({
          ...t,
          dependsOn: (t.dependsOn ?? []).filter((d) => d !== idx).map((d) => (d > idx ? d - 1 : d)),
        })),
    );
  }

  function addBlankTask() {
    setTasks((prev) => [
      ...prev,
      ...allocate(
        [
          {
            name: tr('Task ', '分任务 ') + (prev.length + 1),
            role: tr('Collaboration', '协同执行'),
            brief: '',
            doneWhen: '',
            workspace: hasWorkspace ? 'current' : 'empty',
            member: members[prev.length % Math.max(1, members.length)]?.name,
            dependsOn: [],
          },
        ],
        members,
        hasWorkspace,
      ),
    ]);
  }

  async function launchSwarm() {
    if (launching || !tasks.length || issue) return;
    setLaunching(true);
    setError('');
    const createdIds: string[] = [];
    const batch = [...tasks];
    const save = () => sessionStorage.setItem(key, JSON.stringify({ goal, tasks: batch, maxRuns }));
    try {
      save();
      for (let i = 0; i < tasks.length; i++) {
        const t = tasks[i];
        if (t.createdId) {
          createdIds.push(t.createdId);
          continue;
        }
        setStatusText(tr('Creating ', '正在创建 ') + (i + 1) + ' / ' + tasks.length + ' · ' + t.name);
        const depIds = (t.dependsOn ?? [])
          .map((d) => createdIds[d])
          .filter((id): id is string => Boolean(id));
        const swarm = {
          executor: t.member!,
          reviewer: t.reviewer!,
          alternate: t.alternate || undefined,
        };
        const assignedMembers = [
          swarm.executor,
          swarm.reviewer,
          ...(swarm.alternate ? [swarm.alternate] : []),
        ];
        const fullBrief = formatGoal(t, goal, tr);
        const res = await fetch('/api/rooms/' + encodeURIComponent(room.id) + '/threads', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            op: 'create',
            name: t.name.trim(),
            kind: 'thread',
            members: assignedMembers,
            swarm,
            maxRuns: maxRuns || undefined,
            dependsOn: depIds,
            workspace: hasWorkspace ? t.workspace : 'empty',
            sourceRoomId: room.id,
            goal: fullBrief,
            requestId: t.id,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw Error(data.error || tr('Could not create ', '创建失败 · ') + t.name);
        const created: Room = data.room;
        createdIds.push(created.id);
        batch[i] = { ...t, createdId: created.id };
        setTasks([...batch]);
        save();
        useWorkspaceStore.setState((s) => ({
          rooms: s.rooms.some((r) => r.id === created.id)
            ? s.rooms.map((r) => (r.id === created.id ? { ...r, ...created } : r))
            : [...s.rooms, created],
        }));
      }
      sessionStorage.removeItem(key);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLaunching(false);
      setStatusText('');
    }
  }

  return (
    <dialog
      ref={dialog}
      className="branch-form swarm-dialog"
      aria-label={tr('Launch Swarm', 'Swarm 编排启动')}
      onCancel={(e) => {
        e.preventDefault();
        if (!launching) onClose();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !launching) onClose();
      }}
    >
      <div className="swarm-modal-body">
        <header>
          <div>
            <small>
              {room.name} · {tr('Swarm', 'Swarm 编排')}
            </small>
            <h2>{tr('Split Parallel Tasks', '拆分并行分任务')}</h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={tr('Close', '关闭')}
            disabled={launching}
            onClick={onClose}
          >
            <X size={17} />
          </button>
        </header>

        <div className="swarm-goal-box">
          <label>{tr('Overall Goal', '总目标')}</label>
          <textarea
            rows={3}
            disabled={busy || launching || completed > 0}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder={tr(
              'Describe the overall goal. Tynk will split it into parallel / staged sub-tasks and assign agents and workspaces…',
              '描述你要完成的整体任务，系统会拆分成可并行/分阶段的分任务，并自动分配成员与工作区…',
            )}
          />
          <EnginePicker disabled={busy || launching || completed > 0} />
          {hasWorkspace && (
            <p role="status">{git.status || git.error || tr('Checking Git…', '正在检查 Git…')}</p>
          )}
          <div className="swarm-templates">
            <label htmlFor="swarm-template">{tr('Workflow', '工作流')}</label>
            <select
              id="swarm-template"
              disabled={locked}
              value={selected}
              onChange={(e) => {
                select(Number(e.target.value));
                setSaved('');
              }}
            >
              {templates.map((item, i) => (
                <option value={i} key={i}>
                  {item.name}
                </option>
              ))}
            </select>
            {selected >= builtin.length && (
              <button
                type="button"
                disabled={locked}
                aria-label={tr('Delete workflow', '删除工作流')}
                onClick={() => {
                  if (confirm(tr('Remove this local workflow?', '删除这个本地工作流？')))
                    persist(
                      custom.filter((_, i) => i !== selected - builtin.length),
                      0,
                      '',
                    );
                }}
              >
                <Trash2 size={14} />
              </button>
            )}
            <small>
              {tr('Eligible', '可用')} {members.length}/{roster.length}
            </small>
          </div>
          {excluded.some((entry) => entry.reason) && (
            <p>
              {excluded
                .filter((entry) => entry.reason)
                .map(({ a, reason }) => a.name + ' · ' + reason)
                .join(' / ')}
            </p>
          )}
          <div className="swarm-plan-actions">
            <button
              type="button"
              disabled={!goal.trim() || busy || launching || completed > 0}
              onClick={() => void generatePlan(false)}
            >
              <Layers size={14} />
              {tr('Local Template (0 quota)', '本地模板拆解（0 额度）')}
            </button>
            <button
              type="button"
              className="branch-primary"
              disabled={
                !goal.trim() || busy || launching || completed > 0 || room.cliPermission === 'disabled'
              }
              onClick={() => void generatePlan(true)}
            >
              <Sparkles size={14} />
              {busy
                ? tr('Planning…', '正在拆解…')
                : tr(`Split with ${activeLabel}`, `${activeLabel} 智能拆解`)}
            </button>
          </div>
        </div>

        {tasks.length > 0 && (
          <div className="swarm-task-list">
            <div className="swarm-list-head">
              <b>{tr(`Plan · ${tasks.length} sub-tasks`, `分工方案 · ${tasks.length} 个分任务`)}</b>
              <button type="button" disabled={launching} onClick={addBlankTask}>
                <Plus size={13} />
                {tr('Add sub-task', '加一个分任务')}
              </button>
            </div>
            {tasks.map((t, idx) => (
              <div className="swarm-task-card" key={t.id}>
                <div className="swarm-card-top">
                  <span className="swarm-idx">
                    #{idx + 1}
                    {t.createdId && tr(' Created', ' 已创建')}
                  </span>
                  <input
                    aria-label={tr('Sub-task name', '分任务名称')}
                    value={t.name}
                    disabled={!!t.createdId || launching}
                    onChange={(e) => updateTask(idx, { name: e.target.value })}
                    placeholder={tr('Sub-task name', '分任务名称')}
                  />
                  <input
                    aria-label={tr('Role', '角色')}
                    className="swarm-role-input"
                    value={t.role}
                    disabled={!!t.createdId || launching}
                    onChange={(e) => updateTask(idx, { role: e.target.value })}
                    placeholder={tr('Role', '角色')}
                  />
                  {tasks.length > 1 && (
                    <button
                      type="button"
                      title={tr('Delete sub-task', '删除此分任务')}
                      disabled={!!t.createdId || launching}
                      onClick={() => removeTask(idx)}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                <div className="swarm-card-meta">
                  <label>
                    {tr('Preferred executor', '首选执行人')}
                    <select
                      value={t.member ?? ''}
                      disabled={!!t.createdId || launching}
                      onChange={(e) => updateTask(idx, { member: e.target.value })}
                    >
                      <option value="" disabled>
                        {tr('Select', '请选择')}
                      </option>
                      {members.map((m) => (
                        <option key={m.id} value={m.name}>
                          {m.name} ({CLIENT_META[m.clientType]?.label ?? m.clientType})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {tr('Independent reviewer', '独立验收人')}
                    <select
                      value={t.reviewer || ''}
                      disabled={!!t.createdId || launching}
                      onChange={(e) => updateTask(idx, { reviewer: e.target.value })}
                    >
                      <option value="" disabled>
                        {tr('Select', '请选择')}
                      </option>
                      {members
                        .filter((a) => a.name !== t.member)
                        .map((m) => (
                          <option key={m.id} value={m.name}>
                            {m.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    {tr('Backup / second reviewer', '替补 / 第二验收人')}
                    <select
                      value={t.alternate || ''}
                      disabled={!!t.createdId || launching}
                      onChange={(e) => updateTask(idx, { alternate: e.target.value })}
                    >
                      <option value="">{tr('None', '无')}</option>
                      {members
                        .filter((a) => a.name !== t.member && a.name !== t.reviewer)
                        .map((m) => (
                          <option key={m.id} value={m.name}>
                            {m.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  <label>
                    {tr('Workspace', '工作区隔离')}
                    <select
                      value={hasWorkspace ? t.workspace : 'empty'}
                      disabled={!!t.createdId || launching || !hasWorkspace}
                      onChange={(e) =>
                        updateTask(idx, {
                          workspace: e.target.value as EditableTask['workspace'],
                        })
                      }
                    >
                      <option value="empty">{tr('Chat only', '仅对话（不绑目录）')}</option>
                      {hasWorkspace && (
                        <option value="current">{tr('Shared workspace', '共享主工作区')}</option>
                      )}
                      {hasWorkspace && (
                        <option value="worktree">
                          {tr('Isolated Git worktree (parallel edits)', '独立 Git 工作树（并行改代码）')}
                        </option>
                      )}
                    </select>
                  </label>
                </div>
                {idx > 0 && (
                  <div className="swarm-deps">
                    <span>{tr('Depends on:', '前置依赖：')}</span>
                    {tasks.slice(0, idx).map((up, upIdx) => {
                      const checked = (t.dependsOn ?? []).includes(upIdx);
                      return (
                        <button
                          type="button"
                          key={up.id}
                          aria-pressed={checked}
                          disabled={!!t.createdId || launching}
                          onClick={() => {
                            const next = checked
                              ? (t.dependsOn ?? []).filter((d) => d !== upIdx)
                              : [...(t.dependsOn ?? []), upIdx];
                            updateTask(idx, { dependsOn: next });
                          }}
                        >
                          <GitBranch size={11} />#{upIdx + 1} {up.name || tr('Untitled', '未命名')}
                        </button>
                      );
                    })}
                  </div>
                )}
                <textarea
                  rows={2}
                  disabled={!!t.createdId || launching}
                  value={t.brief}
                  onChange={(e) => updateTask(idx, { brief: e.target.value })}
                  placeholder={tr('Scope and instructions…', '负责范围与具体任务要求…')}
                />
                <input
                  value={t.doneWhen}
                  disabled={!!t.createdId || launching}
                  onChange={(e) => updateTask(idx, { doneWhen: e.target.value })}
                  placeholder={tr('Acceptance criteria (optional)', '完成与验收标准（可选）')}
                />
              </div>
            ))}
          </div>
        )}

        {tasks.length > 0 && (
          <div className="swarm-checks">
            <div className="swarm-templates">
              <input
                disabled={launching}
                value={name}
                maxLength={60}
                placeholder={tr('Workflow name', '工作流名称')}
                aria-label={tr('Workflow name', '工作流名称')}
                onChange={(e) => {
                  setName(e.target.value);
                  setSaved('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveTemplate();
                }}
              />
              <button
                type="button"
                className="co-chip-btn"
                disabled={!name.trim() || launching}
                onClick={saveTemplate}
              >
                {tr('Save as template', '另存为模板')}
              </button>
              {saved && <small role="status">{saved}</small>}
            </div>
            <label className="flex flex-wrap items-center gap-3">
              {tr('Runs per branch', '每个分支执行上限')}
              <select value={maxRuns} disabled={locked} onChange={(e) => limit(Number(e.target.value))}>
                <option value={0}>{tr('No additional cap', '不额外限制')}</option>
                {[5, 10, 20, 50].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
              {!!maxRuns && (
                <small>
                  {tr('Up to ', '共最多 ')}
                  {maxRuns * tasks.length}
                  {tr(' runs including reviews', ' 次，含规划和复核')}
                </small>
              )}
            </label>
            <details>
              <summary>{tr('Matching factors & quota', '分配依据与额度')}</summary>
              <p>
                {tr(
                  'Skill match, availability and load. Low quota lowers priority. First-pass rates count after 5 reviews. Explicit assignments take priority.',
                  '按技能、在线状态和负载匹配。低额度降权，复核满 5 次参考首轮通过率，优先保留指定成员。',
                )}
              </p>
              {members.map((m) => (
                <p key={m.id}>
                  {m.name} · {m.left == null ? tr('Quota unknown', '额度未知') : m.left + '%'} ·{' '}
                  {m.stats?.reviewed
                    ? m.stats.first + '/' + m.stats.reviewed + tr(' first-pass', ' 首轮通过')
                    : tr('No reviews', '暂无复核')}
                </p>
              ))}
            </details>
            {issue ? (
              <p role="alert">{issue}</p>
            ) : (
              <>
                {offline.length > 0 && (
                  <p>
                    {tr('Not online yet', '尚未在线')} · {offline.join(', ')}
                  </p>
                )}
                {tasks.some((task) => !task.alternate) && (
                  <p>{tr('Core steps need a second reviewer.', '核心步骤需要第二验收人。')}</p>
                )}
                {tasks.some((task) => task.workspace !== 'empty') && (
                  <p>
                    {tr(
                      'Authorize code changes per branch with /workspace.',
                      '代码修改需在各分支用 /workspace 单独授权。',
                    )}
                  </p>
                )}
              </>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="swarm-error">
            {error}
          </p>
        )}

        <footer>
          {!launching && completed > 0 && (
            <button
              type="button"
              onClick={() => {
                sessionStorage.removeItem(key);
                setTasks([]);
                setGoal('');
                setError('');
              }}
            >
              {tr(
                `Discard remaining (keep ${completed} created)`,
                `放弃剩余任务（保留已创建的 ${completed} 项）`,
              )}
            </button>
          )}
          {statusText && <small className="mr-auto">{statusText}</small>}
          <button type="button" disabled={launching} onClick={onClose}>
            {tr('Cancel', '取消')}
          </button>
          {tasks.length > 0 && (
            <button
              type="button"
              className="branch-primary"
              disabled={launching || busy || !!issue}
              onClick={() => void launchSwarm()}
            >
              <Play size={14} />
              {completed
                ? tr(
                    `Resume Launch (${tasks.length - completed})`,
                    `继续启动（${tasks.length - completed} 个分任务）`,
                  )
                : tr(`Launch Swarm (${tasks.length})`, `一键启动 Swarm（${tasks.length} 个分任务）`)}
            </button>
          )}
        </footer>
      </div>
    </dialog>
  );
}

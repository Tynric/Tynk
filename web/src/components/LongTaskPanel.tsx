import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Check,
  Hand,
  Pause,
  Play,
  Plus,
  ShieldAlert,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';

interface TeamStep {
  attemptId: string;
  state?: 'live' | 'not_sent' | 'unknown';
  seatId: string;
  taskId: string;
  step: 'execute' | 'plan' | 'review' | 'rework';
}

interface LongTaskCheckpoint {
  teamStep?: TeamStep;
  id: string;
  seq: number;
  decision?: 'called' | 'unused';
  summary: string;
  by: string;
  createdAt: number;
}

interface LongTaskRun {
  id: string;
  roomId: string;
  teamScope?: 'goal' | 'task';
  taskId?: string;
  teamSteps?: Record<string, TeamStep>;
  title: string;
  status: 'running' | 'paused' | 'budget_exceeded' | 'human_takeover' | 'completed' | 'cancelled';
  maxCalls: number;
  callsUsed: number;
  maxDurationMs: number;
  elapsedMs: number;
  lastResumedAt?: number;
  reservedSteps?: string[];
  reservedAt?: Record<string, number>;
  budgetReason?: string;
  checkpoints: LongTaskCheckpoint[];
  updatedAt: number;
}

interface TeamExperienceCard {
  id: string;
  roomId: string;
  title: string;
  content: string;
  proposedBy: string;
  status: 'pending_review' | 'approved' | 'revoked';
  grantsPermissions: false;
  createdAt: number;
}

export function LongTaskPanel({ roomId }: { roomId: string }) {
  const { tr } = useI18n();
  const [tab, setTab] = useState<'tasks' | 'experiences'>('tasks');
  const [runs, setRuns] = useState<LongTaskRun[]>([]);
  const [experiences, setExperiences] = useState<TeamExperienceCard[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const room = useWorkspaceStore(s => s.rooms.find(r => r.id === roomId));
  const tasks = room?.team?.tasks ?? [];
  const [binding, setBinding] = useState('');
  const newGoal = binding === 'new-goal';
  const unfinished = (t: typeof tasks[number]) => !['done', 'cancelled'].includes(t.phase);
  const available = tasks.filter(t => {
    if (t.teamBudgetId || t.run) return false;
    if (t.kind !== 'plan') return unfinished(t);
    const group = tasks.filter(child => child.goal === t.id);
    return group.some(unfinished) && group.every(child => !child.teamBudgetId && !child.run);
  });
  const selected = available.find(t => t.id === binding);
  const stepLabel = (step: TeamStep) => {
    const label = { plan: tr('Plan', '规划'), execute: tr('Execute', '执行'), review: tr('Review', '复核'), rework: tr('Rework', '返工') };
    const member = room?.team?.agents.find(a => a.id === step.seatId)?.name;
    const task = tasks.find(t => t.id === step.taskId);
    return [label[step.step], member, task?.title, '#' + step.attemptId.slice(-8)].filter(Boolean).join(' · ');
  };

  // Create long-task form
  const [title, setTitle] = useState('');
  const [maxCalls, setMaxCalls] = useState('8');
  const [maxMinutes, setMaxMinutes] = useState('30');

  // Propose experience form
  const [expTitle, setExpTitle] = useState('');
  const [expContent, setExpContent] = useState('');

  const [checkedAt, setCheckedAt] = useState(Date.now);
  const [offline, setOffline] = useState(false);
  const latestRequest = useRef(0);
  const load = useCallback(async (tasksOnly = false) => {
    const request = ++latestRequest.current;
    try {
      const base = `/api/rooms/${encodeURIComponent(roomId)}`;
      const [tasks, cards] = await Promise.all([
        fetch(base + '/long-tasks').then(r => r.ok ? r.json() : null),
        tasksOnly ? null : fetch(base + '/experiences').then(r => r.ok ? r.json() : null),
      ]);
      if (request !== latestRequest.current) return;
      if (Array.isArray(cards?.experiences)) setExperiences(cards.experiences);
      if (!Array.isArray(tasks?.runs)) throw new Error('Unavailable');
      setRuns(tasks.runs);
      setCheckedAt(Date.now());
      setOffline(false);
    } catch {
      if (request === latestRequest.current) setOffline(true);
    }
  }, [roomId]);

  useEffect(() => {
    void load();
    return () => { latestRequest.current++; };
  }, [load]);

  useEffect(() => {
    if (busy || tab !== 'tasks') return;
    const refresh = () => { if (!document.hidden) void load(true); };
    const interval = window.setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [load, busy, tab]);

  const callJson = async (url: string, method: 'POST' | 'DELETE', body?: unknown) => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      await load();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const createTask = async () => {
    const name = selected?.title ?? title.trim();
    if (!name || (binding && !selected && !newGoal)) return;
    const calls = Number(maxCalls);
    const mins = Number(maxMinutes);
    if (!Number.isInteger(calls) || calls < 1 || calls > 200 || !Number.isInteger(mins) || mins < 1 || mins > 1440) {
      setError(tr('Enter 1–200 calls and 1–1440 whole minutes.', '请填写 1 到 200 次和 1 到 1440 分钟的整数限额。'));
      return;
    }
    const saved = await callJson(`/api/rooms/${encodeURIComponent(roomId)}/long-tasks`, 'POST', {
      title: name.slice(0, 120),
      teamScope: newGoal || selected?.kind === 'plan' ? 'goal' : selected ? 'task' : undefined,
      taskId: selected?.id,
      goalText: newGoal ? name : undefined,
      maxCalls: calls,
      maxDurationMs: mins * 60_000,
    });
    if (saved) { setTitle(''); setBinding(''); }
  };

  const proposeExp = async () => {
    if (!expTitle.trim() || !expContent.trim()) return;
    const saved = await callJson(`/api/rooms/${encodeURIComponent(roomId)}/experiences`, 'POST', {
      title: expTitle.trim(),
      content: expContent.trim(),
      proposedBy: 'Human',
    });
    if (saved) { setExpTitle(''); setExpContent(''); }
  };

  const duration = (ms: number) => {
    const seconds = Math.floor(ms / 1000);
    if (seconds < 60) return seconds + tr('s', ' 秒');
    const minutes = Math.floor(seconds / 60);
    return minutes + tr(' min', ' 分钟') + (seconds % 60 ? ' ' + seconds % 60 + tr('s', ' 秒') : '');
  };

  const statusLabel = (run: LongTaskRun) => {
    switch (run.status) {
      case 'running':
        return run.reservedSteps?.length ? tr('Awaiting results', '等待结果') : tr('Awaiting next step', '等待下一步');
      case 'paused':
        return tr('Paused', '已暂停');
      case 'budget_exceeded':
        return tr('Budget limit reached', '已达限额');
      case 'human_takeover':
        return tr('Human takeover', '人工接管');
      case 'completed':
        return tr('Completed', '已完成');
      case 'cancelled':
        return tr('Cancelled', '已取消');
    }
  };

  const reconcile = (run: LongTaskRun, stepToken: string, decision: 'called' | 'unused') => {
    const question = decision === 'called'
      ? tr('Count one call for this step? A late result will not be applied.', '确认本步已调用并计入一次？迟到的结果将不再写入。')
      : tr('Only release this slot if you verified the call was never sent. Continue?', '仅在确认调用从未发出时释放本次预占。确定释放？');
    if (!window.confirm(question)) return;
    void callJson(`/api/long-tasks/${encodeURIComponent(run.id)}/resolve-step`, 'POST', { stepToken, decision });
  };

  return (
    <div className="space-y-3 text-xs text-slate-700">
      <div className="flex items-center gap-1.5 border-b border-slate-100 pb-2">
        <button
          type="button"
          onClick={() => setTab('tasks')}
          className={`rounded-md px-2.5 py-1 text-xs font-medium ${
            tab === 'tasks' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          {tr('Long Tasks & Budgets', '长任务与限额')} ({runs.length})
        </button>
        <button
          type="button"
          onClick={() => setTab('experiences')}
          className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium ${
            tab === 'experiences' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
          }`}
        >
          <BookOpen size={12} />
          {tr('Team Experience', '团队经验')} ({experiences.length})
        </button>
      </div>

      {error && (
        <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-rose-700">
          {error}
        </p>
      )}

      {tab === 'tasks' ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5">
            <label className="w-full min-w-0 space-y-1">
              <span className="block text-[11px] text-slate-500">{tr('Apply to', '适用范围')} · {room?.name}</span>
              <select aria-label={tr('Budget scope', '限额范围')} value={binding}
                className="w-full min-w-0 rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs"
                onChange={e => { setBinding(e.target.value); setTitle(''); }}>
                <option value="">{tr('Track reported calls only', '仅跟踪执行器上报的调用')}</option>
                <option value="new-goal">{tr('New goal and all subtasks', '新建目标，全部子任务共享限额')}</option>
                {binding && !newGoal && !selected && <option value={binding} disabled>{tr('Unavailable, select again', '任务状态已变化，请重新选择')}</option>}
                {available.map(t => <option key={t.id} value={t.id}>
                  {t.kind === 'plan' ? tr('Goal', '整个目标') : tr('Task', '单项任务')} · {t.title} · #{t.id.slice(-6)}
                </option>)}
              </select>
            </label>
            {newGoal ? (
              <textarea aria-label={tr('Team goal', '团队目标')} rows={2} maxLength={12000} value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder={tr('What should the team deliver?', '希望团队交付什么？')}
                className="w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs" />
            ) : !binding && <label className="min-w-[140px] flex-1 space-y-1">
              <span className="block text-[11px] text-slate-500">{tr('Long task title', '长任务名称')}</span>
              <input
                type="text"
                aria-label={tr('Long task title', '长任务名称')}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={tr('e.g. Nightly benchmark & audit', '例如：夜间基准测试与巡检')}
                className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-slate-400"
              />
            </label>}
            <label className="w-20 space-y-1">
              <span className="block text-[11px] text-slate-500">{tr('Max calls', '调用上限')}</span>
              <input
                type="number"
                aria-label={tr('Max calls', '调用上限')}
                min={1}
                max={200}
                value={maxCalls}
                onChange={(e) => setMaxCalls(e.target.value)}
                className="w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs"
              />
            </label>
            <label className="w-24 space-y-1">
              <span className="block text-[11px] text-slate-500">{tr('Max mins', '时长(分)')}</span>
              <input
                type="number"
                aria-label={tr('Max mins', '时长(分)')}
                min={1}
                max={1440}
                value={maxMinutes}
                onChange={(e) => setMaxMinutes(e.target.value)}
                className="w-full rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs"
              />
            </label>
            <button
              type="button"
              disabled={busy || offline || (binding && !newGoal ? !selected : !title.trim()) || (newGoal && room?.paused)}
              onClick={() => void createTask()}
              className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Plus size={13} />
              {newGoal ? tr('Start team goal', '启动团队目标') : binding ? tr('Apply limit', '绑定限额') : tr('Track budget', '开启限额跟踪')}
            </button>
          </div>

          <p className="text-[11px] text-slate-500">
            {binding
              ? tr('Each planning, execution, review or rework turn uses one call. Local integration is free. Pausing blocks future calls only.',
                '规划、执行、复核、返工每次派单各计一次。本地合并不计次。暂停只阻止后续调用。')
              : tr('Tracks calls reported by connected executors. Creating a budget does not start a model.',
                '仅统计已接入执行器上报的调用。创建限额不会启动模型。')}
            {newGoal && (room?.paused ? tr(' Resume this project first.', '请先恢复项目。') :
              tr(' Starting this goal can incur model costs.', '启动目标会派单，可能产生模型费用。'))}
          </p>
          {offline && <p role="status">{tr('Could not refresh. Showing last known values.', '刷新失败，当前为上次记录。')}</p>}
          {runs.length === 0 ? (
            <p className="text-slate-500">
              {tr('No long-running tasks recorded in this project yet.', '本项目暂无长任务记录。')}
            </p>
          ) : (
            <div className="space-y-2">
              {runs.map((run) => {
                const pending = run.reservedSteps ?? [];
                const linked = run.teamScope ? tasks.filter(t => t.teamBudgetId === run.id) : [];
                const active = linked.some(unfinished);
                const finished = linked.length > 0 && !active && !pending.length;
                const reviewing = run.status === 'human_takeover' && pending.length > 0;
                const elapsed = run.elapsedMs + (run.lastResumedAt ? Math.max(0, checkedAt - run.lastResumedAt) : 0);
                const percent = (n: number) => Math.min(100, n * 100 / Math.max(1, run.maxCalls));
                const extraCalls = run.callsUsed >= run.maxCalls;
                const extraTime = elapsed >= run.maxDurationMs;
                const resumeLabel = [
                  tr('Resume', '恢复'),
                  extraCalls && tr('+4 calls', '+4 次'),
                  extraTime && tr('+15 min', '+15 分钟'),
                ].filter(Boolean).join(' ');
                const terminal = run.status === 'completed' || run.status === 'cancelled';
                return (
                  <div key={run.id} className="rounded-lg border border-slate-200 bg-white p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 break-words font-medium text-slate-900">
                        {run.teamScope && (run.teamScope === 'goal' ? tr('Shared goal · ', '目标共享 · ') : tr('Task · ', '单项任务 · '))}
                        {run.title}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[11px] ${
                          run.status === 'running'
                            ? 'bg-blue-50 text-blue-700'
                            : run.status === 'completed'
                              ? 'bg-emerald-50 text-emerald-700'
                              : run.status === 'budget_exceeded' || run.status === 'human_takeover'
                                ? 'bg-amber-50 text-amber-800'
                                : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {finished && !terminal ? tr('Tasks ended', '关联任务已结束') : run.status === 'running' && extraTime ? tr('Time limit reached', '已到时限') : statusLabel(run)}
                      </span>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-slate-500">
                      <span>
                        {tr('Used', '已用')} {run.callsUsed}/{run.maxCalls}
                      </span>
                      <span>
                        {tr('Time', '耗时')} {duration(elapsed)} / {duration(run.maxDurationMs)}
                      </span>
                      <span>
                        {tr('Checkpoints', '检查点')} {run.checkpoints.length}
                      </span>
                    </div>
                    <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-slate-100">
                      <div className="bg-slate-800" style={{ width: percent(run.callsUsed) + '%' }} />
                      <div className="bg-amber-500" style={{ width: percent(pending.length) + '%' }} />
                    </div>
                    {pending.length > 0 && (
                      <div className="mt-2 space-y-1 text-[11px] text-amber-800">
                        <p>{tr(`${pending.length} reserved. `, `已预占 ${pending.length} 次。`)}
                          {reviewing
                            ? tr('Verify interrupted calls before resuming. Leave unknown results pending.', '恢复前请核对中断的调用，结果未知时保留预占。')
                            : run.teamScope ? tr('Waiting for results.', '等待返回结果。')
                            : tr('If a worker stopped, take over to verify its calls.', '执行器中断时，可人工接管并核对。')}
                        </p>
                        {(reviewing || run.teamScope) && pending.map(token => (
                          <div key={token} className="flex flex-wrap items-center gap-2">
                            <span>{run.teamSteps?.[token] ? stepLabel(run.teamSteps[token]) : '#' + token.slice(-8)}</span>
                            {run.reservedAt?.[token] && <span>{new Date(run.reservedAt[token]).toLocaleString()}</span>}
                            {run.teamSteps?.[token]?.state === 'live' ? (
                              <span>{tr('In progress', '执行中')}</span>
                            ) : reviewing && <>
                            {run.teamSteps?.[token]?.state === 'not_sent' && <span>{tr('Stopped before dispatch', '派单前中断')}</span>}
                            <button type="button" disabled={busy || offline || run.teamSteps?.[token]?.state === 'not_sent'} className="rounded border px-2 py-1"
                              onClick={() => reconcile(run, token, 'called')}>{tr('Count call', '确认已调用')}</button>
                            <button type="button" disabled={busy || offline} className="rounded border px-2 py-1"
                              onClick={() => reconcile(run, token, 'unused')}>{tr('Release unused', '确认未调用')}</button>
                            </>}
                          </div>
                        ))}
                      </div>
                    )}
                    {run.checkpoints.length > 0 && (
                      <ul className="mt-2 space-y-1 border-t border-slate-100 pt-1.5 text-[11px] text-slate-600">
                        {run.checkpoints.slice(-3).map((cp) => (
                          <li key={cp.id}>
                            #{cp.seq} · {cp.teamStep && stepLabel(cp.teamStep)}
                            {cp.teamStep && cp.decision && ' · '}
                            {cp.decision === 'called' ? tr('Call confirmed', '已确认调用') :
                              cp.decision === 'unused' ? tr('Unused reservation released', '已释放未用额度') : cp.teamStep ? '' : `${cp.by} · ${cp.summary}`}
                          </li>
                        ))}
                      </ul>
                    )}
                    {!terminal && (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {!finished && run.status === 'running' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void callJson(`/api/long-tasks/${encodeURIComponent(run.id)}/pause`, 'POST', {})}
                            className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-[11px] hover:bg-slate-50"
                          >
                            <Pause size={11} />
                            {tr('Pause', '暂停')}
                          </button>
                        )}
                        {!finished && (run.status === 'paused' || run.status === 'budget_exceeded' || run.status === 'human_takeover') && (
                          <button
                            type="button"
                            disabled={busy || reviewing || offline || (!!run.teamScope && pending.length > 0)}
                            onClick={() =>
                              void callJson(`/api/long-tasks/${encodeURIComponent(run.id)}/resume`, 'POST', {
                                newMaxCalls: extraCalls ? run.maxCalls + 4 : undefined,
                                newMaxDurationMs: extraTime ? Math.max(run.maxDurationMs, elapsed) + 900_000 : undefined,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-2 py-1 text-[11px] text-blue-700 hover:bg-blue-100"
                          >
                            <Play size={11} />
                            {resumeLabel}
                          </button>
                        )}
                        {!finished && run.status !== 'human_takeover' && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void callJson(`/api/long-tasks/${encodeURIComponent(run.id)}/takeover`, 'POST', {
                                by: 'Human',
                                note: 'Manual human takeover from UI',
                              })
                            }
                            className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-[11px] text-amber-900 hover:bg-amber-100"
                          >
                            <Hand size={11} />
                            {tr('Take over', '人工接管')}
                          </button>
                        )}
                        {!active && <button
                          type="button"
                          disabled={busy || pending.length > 0 || offline}
                          onClick={() =>
                            void callJson(`/api/long-tasks/${encodeURIComponent(run.id)}/complete`, 'POST', {
                              summary: 'Marked complete',
                              by: 'Human',
                            })
                          }
                          className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] text-emerald-700 hover:bg-emerald-100"
                        >
                          <Check size={11} />
                          {tr('Complete', '完成')}
                        </button>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="flex items-center gap-1.5 rounded-lg bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600">
            <ShieldAlert size={13} className="shrink-0 text-amber-600" />
            <span>
              {tr(
                'Experience cards require explicit approval, can be revoked or deleted anytime, and NEVER expand execution permissions.',
                '经验卡片须人工确认后才生效，支持随时撤销或删除，且绝不扩大代理执行权限。',
              )}
            </span>
          </div>

          <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5">
            <input
              type="text"
              aria-label={tr('Experience title', '经验标题')}
              value={expTitle}
              onChange={(e) => setExpTitle(e.target.value)}
              placeholder={tr('Experience title (public lessons only)', '经验标题（仅限公开经验）')}
              className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-slate-400"
            />
            <textarea
              rows={2}
              aria-label={tr('Experience content', '经验内容')}
              value={expContent}
              onChange={(e) => setExpContent(e.target.value)}
              placeholder={tr('Actionable takeaway or pitfall to avoid…', '可复用的经验总结或避坑要点…')}
              className="w-full rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs outline-none focus:border-slate-400"
            />
            <button
              type="button"
              disabled={busy || !expTitle.trim() || !expContent.trim()}
              onClick={() => void proposeExp()}
              className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Plus size={13} />
              {tr('Propose experience', '提交经验草案')}
            </button>
          </div>

          {experiences.length === 0 ? (
            <p className="text-slate-500">
              {tr('No experience cards yet.', '暂无团队经验卡片。')}
            </p>
          ) : (
            <div className="space-y-2">
              {experiences.map((card) => (
                <div key={card.id} className="rounded-lg border border-slate-200 bg-white p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-slate-900">{card.title}</span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] ${
                        card.status === 'approved'
                          ? 'bg-emerald-50 text-emerald-700'
                          : card.status === 'revoked'
                            ? 'bg-slate-100 text-slate-500'
                            : 'bg-amber-50 text-amber-800'
                      }`}
                    >
                      {card.status === 'approved'
                        ? tr('Approved', '已确认')
                        : card.status === 'revoked'
                          ? tr('Revoked', '已撤销')
                          : tr('Pending review', '待确认')}
                    </span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-slate-600">{card.content}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {card.status !== 'approved' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void callJson(`/api/experiences/${encodeURIComponent(card.id)}/approve`, 'POST', {
                            reviewer: 'Human',
                          })
                        }
                        className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] text-emerald-700 hover:bg-emerald-100"
                      >
                        <Check size={11} />
                        {tr('Approve', '确认采用')}
                      </button>
                    )}
                    {card.status === 'approved' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void callJson(`/api/experiences/${encodeURIComponent(card.id)}/revoke`, 'POST', {
                            by: 'Human',
                          })
                        }
                        className="inline-flex items-center gap-1 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-800 hover:bg-amber-100"
                      >
                        <XCircle size={11} />
                        {tr('Revoke', '撤销')}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void callJson(`/api/experiences/${encodeURIComponent(card.id)}`, 'DELETE')
                      }
                      className="inline-flex items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] text-rose-700 hover:bg-rose-100"
                    >
                      <Trash2 size={11} />
                      {tr('Delete', '删除')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

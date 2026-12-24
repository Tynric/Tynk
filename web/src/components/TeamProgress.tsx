import {GoalReport} from './GoalSummary';
import { useShallow } from 'zustand/react/shallow';
import { useEffect, useRef, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock3,
  GitBranch,
  Search,
  Workflow,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import { canInvite } from './swarmWorkflow';
import { DependencyActions } from './DependencyActions';
import { EngineeringWorkbench } from './EngineeringWorkbench';
import { RecoveryBanner } from './RecoveryBanner';
import { MemberHandoverPanel } from './MemberHandoverPanel';
import { LongTaskPanel } from './LongTaskPanel';
import type { AgentSeat, Room, RoomTask } from '../types';
import type { Task, Run } from '../../../v2/hub-core/model.js';

export const modeNames = {
  auto: '自动切换',
  free: '自由协作',
  lead: '指定统筹',
  autonomous: '自主执行',
};
const phases = {
  ready: '待接单',
  waiting: '等待前置',
  running: '执行中',
  review: '待验收',
  approval: '待批准',
  integrate: '待写回',
  done: '已完成',
  blocked: '需处理',
  cancelled: '已取消',
};
// Chat and the board must agree on who is currently handling review and writeback.
export function taskDisplay(team: Room['team'], task: Task) {
  const run = task.run ? team?.runs.find((r) => r.id === task.run && !r.ended) : undefined;
  const memberId = run?.member ?? task.offered ?? (task.phase === 'done' ? task.worker : undefined);
  const owner = memberId ? team?.agents.find((a) => a.id === memberId)?.name : undefined;
  const label =
    run?.step === 'review' ? '验收中' : run?.step === 'integrate' ? '写回中' : phases[task.phase];
  return { owner, label };
}

export function elapsed(start: number, end: number) {
  const ms = Math.max(0, end - start);
  if (ms < 1000) return ms + ' 毫秒';
  if (ms < 60000) return (ms / 1000).toFixed(1) + ' 秒';
  return Math.floor(ms / 60000) + ' 分 ' + Math.floor((ms % 60000) / 1000) + ' 秒';
}
function RunTiming({ run: r }: { run: Run }) {
  return (
    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-neutral-500 tabular-nums">
      {r.offeredAt != null && <span>派发到接单 {elapsed(r.offeredAt, r.started)}</span>}
      {r.first != null ? (
        <span>接单到首次反馈 {elapsed(r.started, r.first)}</span>
      ) : (
        <span>{r.ended ? '未记录首次反馈' : '等待首次反馈'}</span>
      )}
      {r.ended != null && <span>本次执行 {elapsed(r.started, r.ended)}</span>}
    </div>
  );
}
const statuses = { todo: '待接单', in_progress: '执行中', review: '待验收', done: '已完成' };
const risks = { low: '低风险', normal: '常规', core: '核心', high: '高风险' };
export async function teamAction(room: string, body: object) {
  const res = await fetch('/api/rooms/' + encodeURIComponent(room) + '/team', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const v = await res.json();
  if (!res.ok) throw Error(v.error || '操作失败，请重试。');
  return v.value;
}
export function goTo(tab: 'progress' | 'map' | 'chat', id: string) {
  const state = useWorkspaceStore.getState();
  if (tab === 'chat') useWorkspaceStore.setState({ chatTarget: { room: state.activeRoomId, id } });
  else if (tab === 'progress')
    useWorkspaceStore.setState({ progressTarget: { room: state.activeRoomId, id } });
  else sessionStorage.setItem('tynk:' + tab + ':' + state.activeRoomId, id);
  state.setCenterTab(tab);
}
export function TeamProgress({
  room,
  tasks,
  legacy,
}: {
  room: Room;
  tasks: RoomTask[];
  legacy: (t: RoomTask) => React.ReactNode;
}) {
  const { mapNodes, agents, setCenterTab, messages } = useWorkspaceStore(
    useShallow((s) => ({
      mapNodes: s.mapNodes,
      agents: s.agents,
      setCenterTab: s.setCenterTab,
      messages: s.messages,
    })),
  );
  const { tr } = useI18n();
  const p = room.team;
  const source = messages.filter((m) => m.roomId === room.id);
  const privateIds = new Set(source.filter((m) => m.whisperTo).map((m) => m.id));
  const publicMessages = source.filter(
    (m) => !m.whisperTo && (!m.replyTo || !privateIds.has(m.replyTo.id)),
  );
  const activity = publicMessages
    .filter((m) => m.tags?.some((tag) => tag === 'DECISION' || tag === 'RESULT'))
    .reverse();
  const deliveries = publicMessages
    .flatMap((m) =>
      Object.values(m.delivery ?? {})
        .filter((d) => d.status !== 'done' && d.status !== 'skipped')
        .map((d) => ({ m, d })),
    )
    .reverse();
  const [history, setHistory] = useState<'DECISION' | 'RESULT' | 'pending' | null>(null);
  const [selection, filter] = useState('全部');
  const [query, search] = useState('');
  const [error, setError] = useState('');
  const [busy, lock] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const target = useWorkspaceStore((s) => s.progressTarget);
  const pinned = target?.room === room.id ? target.id : undefined;
  useEffect(() => {
    if (!pinned) return;
    filter('全部');
    search('');
    const frame = requestAnimationFrame(() => {
      const details = anchor.current?.querySelector('details');
      if (details) details.open = true;
      (details?.querySelector('summary') ?? anchor.current)?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [target, pinned]);
  const memberName = (id?: string) => p?.agents.find((a) => a.id === id)?.name || '';
  const names = agents.filter((a) => a.roomId === room.id && !a.muted);
  const run = async (body: object) => {
    lock(true);
    setError('');
    try {
      await teamAction(room.id, body);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      lock(false);
    }
  };
  const list = (p?.tasks || []).filter(
    (t) =>
      !(
        t.id !== pinned &&
        t.kind === 'plan' &&
        t.phase === 'done' &&
        p?.tasks.some((c) => c.goal === t.id && c.id !== t.id)
      ),
  );
  const items = [
    ...list.map((t) => {
      const { owner, label } = taskDisplay(p, t);
      const state = label === '验收中' ? '待验收' : label === '写回中' ? '待写回' : label;
      const needs =
        t.phase === 'blocked' ||
        t.phase === 'approval' ||
        (!t.offered && Boolean(t.stop) && t.phase !== 'cancelled');
      return {
        id: t.id,
        state,
        needs,
        owner: owner || memberName(t.preferred),
        title: t.title,
        created: t.created,
        task: t,
        old: undefined,
      };
    }),
    ...tasks.map((t) => ({
      id: t.id,
      state: statuses[t.status],
      needs: !t.assignee && t.status !== 'done',
      owner: (t.status === 'review' ? t.reviewer : t.assignee) || '',
      title: t.title,
      created: t.createdAt,
      task: undefined,
      old: t,
    })),
  ];
  const counts = ['全部', '待接单', '执行中', '待验收', '需处理', '已完成'];
  const matches = (item: (typeof items)[number], key: string) =>
    key === '全部' || (key === '需处理' ? item.needs : key === item.state);
  const rows = items
    .filter(
      (item) =>
        matches(item, selection) &&
        (item.title + ' ' + item.owner).toLowerCase().includes(query.trim().toLowerCase()),
    )
    .sort(
      (a, b) =>
        Number(b.id === pinned) - Number(a.id === pinned) ||
        Number(b.needs) - Number(a.needs) ||
        b.created - a.created,
    );
  const work = items.filter((t) => t.task?.kind !== 'plan' && t.state !== '已取消');
  const total = work.length, done = work.filter((t) => t.state === '已完成').length;
  const current = mapNodes.find((n) => n.roomId === room.id && n.id === room.currentMapNodeId);
  const card = (t: Task) => {
    const { owner, label } = taskDisplay(p, t);
    const preferred = memberName(t.preferred);
    const node = mapNodes.find((n) => n.roomId === room.id && n.taskId === t.id);
    const cmd = (op: string, member?: string) => run({ op, task: t.id, member });
    const goal = p?.tasks.find((s) => s.id === t.goal && s.id !== t.id);
    return (
      <details
        open={pinned === t.id || undefined}
        className="group rounded-xl border border-slate-200 bg-white px-4 shadow-xs"
      >
        <summary className="flex cursor-pointer list-none items-center gap-3 py-3">
          {t.phase === 'done' ? (
            <CheckCircle2 size={16} className="shrink-0 text-emerald-600" />
          ) : t.run ? (
            <Activity size={16} className="shrink-0 text-blue-600" />
          ) : (
            <Circle size={15} className="shrink-0 text-slate-400" />
          )}
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-slate-900">{t.title}</div>
            <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-slate-500">
              <span>
                {owner ||
                  (t.phase === 'ready' && preferred
                    ? '首选 ' + preferred
                    : t.phase === 'done' || t.phase === 'cancelled'
                      ? '已结束'
                      : '等待匹配')}
              </span>
              <span>
                {t.kind === 'plan'
                  ? '目标拆分'
                  : t.coordination
                    ? modeNames[t.coordination]
                    : '团队任务'}
              </span>
              {t.stop && <span className="text-amber-700">{t.stop}</span>}
            </div>
          </div>
          <span
            className={
              'shrink-0 rounded-md px-2 py-1 text-xs ' +
              (t.phase === 'done'
                ? 'bg-emerald-50 text-emerald-700'
                : t.phase === 'blocked' || t.phase === 'approval'
                  ? 'bg-amber-50 text-amber-800'
                  : 'bg-blue-50 text-blue-700')
            }
          >
            {label}
          </span>
          <ChevronRight className="shrink-0 text-slate-400 group-open:rotate-90" size={14} />
        </summary>
        <div className="space-y-2 border-t border-slate-100 py-3 text-xs leading-relaxed break-words text-slate-600">
          {goal && <p>所属目标 · {goal.title}</p>}
          <div>
            {risks[t.risk]} · {t.lead ? '统筹 ' + memberName(t.lead) : '团队协作'} · 第 {t.revision} 版
          </div>
          <p className="whitespace-pre-wrap">{t.criteria}</p>
          {t.requires.map((id) => (
            <p key={id}>前置工作 · {p?.tasks.find((x) => x.id === id)?.title}</p>
          ))}
          {p?.runs
            .filter((r) => r.task === t.id)
            .map((r) => (
              <div key={r.id} className="flex items-start gap-2">
                <Clock3 size={13} className="mt-0.5 shrink-0" />
                <div className="min-w-0">
                  {new Date(r.started).toLocaleString()} · {memberName(r.member)} ·{' '}
                  {r.step === 'review' ? '验收' : r.step === 'integrate' ? '写回' : '接单'}
                  <RunTiming run={r} />
                  {r.updates?.slice(0, -1).map((update, i) => (
                    <p key={i} className="mt-1 text-neutral-500">
                      {new Date(update.at).toLocaleTimeString()} · {update.text}
                    </p>
                  ))}
                  {r.checkpoint && <p className="mt-1 whitespace-pre-wrap">{r.checkpoint}</p>}
                </div>
              </div>
            ))}
          {t.finalGate && p && <GoalReport team={p} goal={t.goal}/>}
          {t.result && <p className="rounded-lg bg-slate-50 p-3 whitespace-pre-wrap">{t.result}</p>}
          {t.evidence && <p>验证依据 · {t.evidence}</p>}
          {t.reviews.map((r, i) => (
            <p key={i}>
              {memberName(r.by)} · {r.pass ? '通过' : '退回'} · {r.note}
            </p>
          ))}
          {t.kind === 'code' && !t.offered && ['ready','integrate'].includes(t.phase) && (
            <p>{tr('Check CLI edit access and /workspace permissions for this branch.', '请检查当前分支的 CLI 编辑权限及 /workspace 授权。')}</p>
          )}
          {t.preferredReviewer && (
            <p>{tr('Preferred reviewer', '首选验收人')} · {memberName(t.preferredReviewer)}</p>
          )}
          <div className="flex flex-wrap items-center gap-2 text-blue-700">
            {node && <button onClick={() => goTo('map', node.id)}>在地图中定位</button>}
            {!t.completed && t.phase !== 'cancelled' && (
              <fieldset
                disabled={busy || room.paused}
                className="flex flex-wrap items-center gap-3 disabled:opacity-50"
              >
                {(t.proposal || t.question || t.finalGate) && <button onClick={()=>setCenterTab('chat')}>前往对话处理</button>}
                {!t.proposal && !t.finalGate && t.phase === 'approval' && <button onClick={() => cmd('approve')}>批准执行</button>}
                {!t.question && t.phase === 'blocked' && <button onClick={() => cmd('retry')}>已核对，重新派发</button>}
                {['lead', ...(!t.run && t.phase !== 'integrate' ? ['invite'] : [])].map((op) => (
                  <select
                    key={op}
                    aria-label={op === 'lead' ? '移交统筹' : '邀请接单'}
                    value=""
                    onChange={(e) => void cmd(op, e.target.value)}
                  >
                    <option disabled value="">
                      {op === 'lead' ? '移交统筹' : '邀请接单'}
                    </option>
                    {names.filter((a) => canInvite(p, t, a.id, op === 'lead')).map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                  </select>
                ))}
                <DependencyActions task={t} tasks={p?.tasks ?? []} disabled={busy || room.paused} submit={run} />
              </fieldset>
            )}
          </div>
        </div>
      </details>
    );
  };
  return (
    <>
      <RecoveryBanner key={room.id}
        roomId={room.id}
        taskTitleById={(taskId) => p?.tasks.find((t) => t.id === taskId)?.title}
        memberNameById={(seatId) => memberName(seatId) || agents.find((a) => a.id === seatId)?.name || seatId}
      />
      <section className="space-y-4 rounded-2xl border border-neutral-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[15px] font-semibold">
            <Workflow className="text-neutral-700" size={18} />
            团队进展
            <span className="font-normal text-slate-500">
              {total ? done + ' / ' + total + ' 完成' : '尚未登记任务'}
            </span>
          </div>
          <select
            aria-label="团队协作模式"
            disabled={busy}
            className="rounded-md border border-slate-200 px-2 py-1 text-xs"
            value={p?.mode ?? 'auto'}
            onChange={(e) => void run({ op: 'policy', mode: e.target.value })}
          >
            {Object.entries(modeNames).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </div>
        {p?.swarm?.maxRuns && <div className="flex flex-wrap items-center gap-3 text-xs">
          <span>{tr('Runs used','已用执行次数')} · {p.runs.length} / {p.swarm.maxRuns}</span>
          {p.swarm.maxRuns<500&&<button className="text-blue-700" disabled={busy}
            onClick={()=>run({op:'policy',mode:p.mode,maxRuns:Math.min(500,p.swarm!.maxRuns!+10)})}>
            {tr('Raise limit to ','提高上限至 ')}{Math.min(500,p.swarm.maxRuns+10)}
          </button>}
        </div>}
        {total > 0 && (
          <div
            className="h-1.5 overflow-hidden rounded-full bg-slate-100"
            role="progressbar"
            aria-valuenow={done}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-label="团队任务完成占比"
          >
            <div
              className="h-full rounded-full bg-neutral-800 transition-all"
              style={{ width: (100 * done) / total + '%' }}
            />
          </div>
        )}
        {items.length > 0 && (
          <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
            {counts.map((k) => (
              <button
                key={k}
                aria-pressed={selection === k}
                onClick={() => filter(k)}
                className={
                  'rounded-lg px-2 py-2 text-left text-xs ' +
                  (selection === k
                    ? 'bg-neutral-100 text-neutral-900 ring-1 ring-neutral-300'
                    : 'bg-neutral-50 text-neutral-600 hover:bg-neutral-100')
                }
              >
                <span className="block">{k}</span>
                <b
                  className={
                    'text-lg tabular-nums ' +
                    (k === '需处理' && items.some((i) => i.needs) ? 'text-amber-700' : '')
                  }
                >
                  {items.filter((i) => matches(i, k)).length}
                </b>
              </button>
            ))}
          </div>
        )}
        {(activity.length > 0 || deliveries.length > 0) && (
          <div className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {(['DECISION', 'RESULT', 'pending'] as const).map((key) => {
                const n =
                  key === 'pending'
                    ? deliveries.length
                    : activity.filter((m) => m.tags?.includes(key)).length;
                return (
                  <button
                    key={key}
                    aria-pressed={history === key}
                    onClick={() => setHistory(history === key ? null : key)}
                    className="rounded-md bg-slate-50 px-3 py-2 text-slate-600 hover:bg-blue-50 aria-pressed:bg-blue-50 aria-pressed:text-blue-700"
                  >
                    {key === 'DECISION'
                      ? '群聊决策'
                      : key === 'RESULT'
                        ? '成果汇报'
                        : '待回复或送达失败'}{' '}
                    · {n}
                  </button>
                );
              })}
            </div>
            {history && (
              <div className="max-h-56 divide-y divide-slate-100 overflow-auto rounded-lg bg-slate-50 px-3">
                {(history === 'pending'
                  ? deliveries.map(({ m, d }) => ({
                      m,
                      label:
                        d.name +
                        ' · ' +
                        {
                          queued: '排队',
                          received: '已读',
                          processing: '处理中',
                          failed: '送达失败',
                          done: '完成',
                          skipped: '已跳过',
                        }[d.status],
                    }))
                  : activity
                      .filter((m) => m.tags?.includes(history))
                      .map((m) => ({ m, label: m.senderName }))
                ).map(({ m, label }, i) => (
                  <button
                    key={m.id + i}
                    className="block w-full py-2 text-left hover:text-blue-700"
                    onClick={() => goTo('chat', m.id)}
                  >
                    <span className="text-xs text-slate-500">
                      #{m.seq} · {label} · {new Date(m.createdAt).toLocaleDateString()}
                    </span>
                    <span className="mt-1 line-clamp-2">{m.content}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {current && (
          <button
            onClick={() => goTo('map', current.id)}
            className="flex w-full items-center gap-2 text-xs text-blue-700"
          >
            <GitBranch size={14} />
            <span className="truncate">当前路径 · {current.summary}</span>
            <ChevronRight size={12} />
          </button>
        )}
        {!items.length ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            从群聊发送团队目标，或在下方手动派单。
            <button onClick={() => setCenterTab('chat')} className="text-blue-600">
              回到群聊
            </button>
          </div>
        ) : (
          <label className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-xs">
            <Search size={14} className="text-slate-400" />
            <input
              aria-label="筛选任务"
              placeholder="搜索任务或负责人"
              className="flex-1 outline-none"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </label>
        )}
        {error && (
          <p role="alert" className="text-xs text-rose-600">
            {error}
          </p>
        )}
      </section>
      {rows.length > 0 ? (
        <div className="space-y-2">
          {rows.map((row) => (
            <div key={row.id} ref={pinned === row.id ? anchor : undefined}>
              {row.task ? card(row.task) : legacy(row.old!)}
            </div>
          ))}
        </div>
      ) : (
        items.length > 0 && <div className="text-center text-xs text-slate-500">没有符合条件的任务</div>
      )}
      {names.length >= 2 && (
        <MemberHandoverSection roomId={room.id} seats={names} />
      )}
      <LongTaskSection roomId={room.id} />
      {room.workspacePath && (
        <WorkbenchSection roomId={room.id} />
      )}
    </>
  );
}

export function MemberHandoverSection({ roomId, seats }: { roomId: string; seats: AgentSeat[] }) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="mt-3 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs"
    >
      <summary className="cursor-pointer select-none font-medium text-slate-700">
        {tr('Member Handover', '成员交接')}
      </summary>
      {open && (
        <div className="mt-2">
          <MemberHandoverPanel roomId={roomId} seats={seats} />
        </div>
      )}
    </details>
  );
}

export function LongTaskSection({ roomId }: { roomId: string }) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="mt-3 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs"
    >
      <summary className="cursor-pointer select-none font-medium text-slate-700">
        {tr('Long Tasks & Budgets', '长任务与限额')}
      </summary>
      {open && (
        <div className="mt-2">
          <LongTaskPanel key={roomId} roomId={roomId} />
        </div>
      )}
    </details>
  );
}

export function WorkbenchSection({ roomId }: { roomId: string }) {
  const { tr } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="mt-3 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs"
    >
      <summary className="cursor-pointer select-none font-medium text-slate-700">
        {tr('Engineering Workbench', '工程工作台')}
      </summary>
      {open && (
        <div className="mt-2">
          <EngineeringWorkbench roomId={roomId} />
        </div>
      )}
    </details>
  );
}

import {ReviewDecisions} from './ReviewDecisions';
import {GoalReport} from './GoalSummary';
import { useEffect, useState, useRef } from 'react';
import { ChevronDown } from 'lucide-react';
import type { Room } from '../types';
import type { Task } from '../../../v2/hub-core/model.js';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import { teamAction } from './TeamProgress';

type Job = {
  id: string;
  agent: string;
  running: boolean;
  turn: number;
  files: number;
  question?: string;
  queued: number;
};
const button =
  'rounded-lg border border-current/15 px-2.5 py-1.5 hover:bg-slate-400/10 disabled:opacity-40';
const primary = 'rounded-lg bg-blue-600 px-3 py-1.5 text-white hover:bg-blue-500 disabled:opacity-40';
const field = 'min-w-0 flex-1 rounded-lg border border-current/20 bg-transparent px-2 py-1.5';

function Control({
  room,
  task: t,
  job,
  refresh,
  collapsed = false,
}: {
  collapsed?: boolean;
  room: Room;
  task?: Task;
  job?: Job;
  refresh: () => void;
}) {
  const { tr } = useI18n();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [target, select] = useState('');
  const team = room.team;
  const member = useWorkspaceStore((s) => s.agents.find((a) => a.id === job?.agent)?.name);
  const run = team?.runs.find((r) => r.id === t?.run);
  const owner = team?.agents.find((a) => a.id === run?.member)?.name;
  const parts = t?.finalGate ? (team?.tasks.filter((x) => t.requires.includes(x.id)) ?? []) : [];
  const question = t?.question?.text || job?.question;
  const submit = async (op: string, value = text) => {
    if (busy) return;
    if (op === 'discard' && !confirm(tr('Discard staged edits?', '丢弃此断点和暂存修改？'))) return;
    setBusy(true);
    setError('');
    try {
      if (job) {
        const res = await fetch('/api/rooms/' + encodeURIComponent(room.id) + '/cloud-jobs/' + job.id, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: op, text: value.trim() || undefined }),
        });
        if (!res.ok) throw Error((await res.json()).error);
        refresh();
      } else if (t)
        await teamAction(room.id, {
          op,
          task: t.id,
          revision: t.revision,
          ref: t.question?.token,
          run: t.run,
          text: value.trim() || undefined,
          dependency: target || undefined,
        });
      setText('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const act = (op: string, label: string, main = false, disabled = false, value?: string) => (
    <button
      type="button"
      className={main ? primary : button}
      disabled={disabled}
      onClick={() => void submit(op, value)}
    >
      {label}
    </button>
  );
  const input = (label: string) => (
    <input
      className={field}
      aria-label={label}
      placeholder={label}
      value={text}
      onChange={(e) => setText(e.target.value)}
      maxLength={2000}
    />
  );
  const running = job?.running || !!run;
  const title = t?.proposal
    ? tr('Approve plan', '计划审批')
    : t?.finalGate
      ? tr('Final acceptance', '整体验收')
      : question
        ? tr('Decision needed', '等待决策')
        : running
          ? tr('Working', '执行中')
          : tr('Resume checkpoint', '可恢复断点');
  return (
    <fieldset
      hidden={collapsed}
      id={t && !collapsed ? 'team-action-'+t.id : undefined}
      tabIndex={-1}
      disabled={busy || room.paused}
      className="rounded-xl border border-current/15 bg-slate-400/5 px-3 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center gap-2">
        <b className="text-blue-600">{title}</b>
        <span className="min-w-0 flex-1 truncate">
          {job ? member : owner ? owner + ' · ' + t?.title : t?.title}
        </span>
        {job && (
          <span>
            {tr('Staged', '暂存')} {job.files} · {job.turn}/16
          </span>
        )}
        {!!(job?.queued || t?.queued?.length) && (
          <span>
            {tr('Queued', '已排队')} {job?.queued || t?.queued?.length}
          </span>
        )}
      </div>
      {t?.proposal && (
        <>
          <p className="my-1">{t.result}</p>
          {t.proposal.map((part, i) => (
            <div className="my-2 border-l-2 border-blue-400 pl-2" key={i}>
              <b>
                {i + 1}. {part.title}
              </b>{' '}
              · {part.preferred || tr('Auto assign', '自动认领')} ·{' '}
              {part.kind === 'code' ? tr('Code', '代码') : tr('Work', '任务')} · {part.risk}
              <p>{part.criteria}</p>
              {!!part.dependsOn.length && (
                <p>
                  {tr('After', '依赖')} {part.dependsOn.map((n) => n + 1).join(', ')}
                </p>
              )}
            </div>
          ))}
          <div className="mt-2 flex flex-wrap gap-2">
            {input(tr('Plan feedback', '修改意见'))}
            {act('revise_plan', tr('Revise', '退回调整'), false, !text.trim())}
            {act('approve_plan', tr('Approve and start', '批准并执行'), true, !!text.trim())}
          </div>
        </>
      )}
      {t?.finalGate && (
        <>
          {team&&<GoalReport team={team} goal={t.goal}/>}
          {parts.map((p) => (
            <details key={p.id} className="my-2">
              <summary className="cursor-pointer">
                {p.title} · {team?.agents.find((a) => a.id === p.worker)?.name}
              </summary>
              <p className="whitespace-pre-wrap break-words">
                {[p.criteria, p.result, p.evidence,p.verification,...Object.keys(p.files??{})].filter(Boolean).join('\n')}
              </p>
              {p.reviews
                .filter((r) => r.version === p.revision)
                .map((r) => (
                  <p key={r.by}>
                    {team?.agents.find((a) => a.id === r.by)?.name} · {r.note}
                  </p>
                ))}
            </details>
          ))}
          <div className="flex flex-wrap gap-2">
            <select
              className={field}
              aria-label={tr('Rework item', '返工项目')}
              value={target}
              onChange={(e) => select(e.target.value)}
            >
              <option value="">{tr('All items', '全部交付项')}</option>
              {parts.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
            {input(tr('Verdict or reason', '验收结论或返工原因'))}
            {target
              ? act('return_goal', tr('Return', '退回返工'), false, !text.trim())
              : act('accept_goal', tr('Accept all', '整体验收通过'), true)}
          </div>
        </>
      )}
      {question && (
        <>
          <p className="my-2 whitespace-pre-wrap">{question}</p>
          <div className="flex flex-wrap gap-2">
            {t?.question?.choices.map((c, i) => (
              <span key={i}>{act('answer', c, false, false, c)}</span>
            ))}
            {input(tr('Your answer', '填写决定'))}
            {act(job ? 'resume' : 'answer', tr('Continue', '确认并继续'), true, !text.trim())}
            {job && act('discard', tr('Discard', '丢弃'))}
          </div>
        </>
      )}
      {running && (
        <div className="mt-2 flex flex-wrap gap-2">
          {input(tr('Add instructions', '补充执行要求'))}
          {!t?.teamBudgetId &&
            t?.risk !== 'high' &&
            act('steer', tr('Steer', '立即调整'), true, !text.trim())}
          {act(job ? 'queue' : 'enqueue', tr('Queue', '排队补充'), false, !text.trim())}
          {job && act('pause', tr('Pause', '暂停'))}
        </div>
      )}
      {job && !running && !question && (
        <div className="mt-2 flex flex-wrap gap-2">
          {input(tr('Optional update', '补充要求（可选）'))}
          {act('resume', tr('Resume', '从断点继续'), true)}
          {act('discard', tr('Discard', '丢弃'))}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-red-600">
          {error}
        </p>
      )}
    </fieldset>
  );
}

export function TeamControls({ room, streaming }: { room: Room; streaming: boolean }) {
  const { tr } = useI18n();
  const agents = useWorkspaceStore(s=>s.agents);
  const [selected, select] = useState('');
  const activeButton = useRef<HTMLButtonElement>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [epoch, refresh] = useState(0);
  useEffect(() => {
    if (!room.cloudWork) {
      setJobs([]);
      return;
    }
    let open = true;
    const update = async () => {
      try {
        const response = await fetch('/api/rooms/' + encodeURIComponent(room.id) + '/cloud-jobs');
        if (!response.ok) return;
        const data = await response.json();
        if (open) setJobs(Array.isArray(data.jobs) ? data.jobs : []);
      } catch {}
    };
    void update();
    const timer = setInterval(update, streaming ? 1800 : 8000);
    return () => {
      open = false;
      clearInterval(timer);
    };
  }, [room.id, room.cloudWork, streaming, epoch]);
  const tasks =
    room.team?.tasks.filter(
      (t) =>
        (t.guided &&
          ((t.phase === 'approval' && (t.proposal || t.finalGate)) ||
            (t.phase === 'blocked' && t.question) ||
            (t.run && room.team?.runs.some((r) => r.id === t.run && r.step !== 'integrate' && !r.ended)))) ||
        (t.swarm &&
          ((t.phase === 'blocked' && Boolean(t.question)) ||
            (t.phase === 'approval' && Boolean(t.proposal || t.finalGate)))),
    ) ?? [];
  const decisions = room.team?.tasks.filter(t=>!t.finalGate&&!t.question&&!t.proposal&&
    !['done','cancelled'].includes(t.phase) && (t.source || (t.phase==='review' && !t.offered) ||
    ['approval','blocked'].includes(t.phase) || (!!(t.owner||t.pinned)&&t.phase==='ready'&&!t.run))) ?? [];
  // Keep decisions and resumable checkpoints visible. Only routine work folds.
  const entries = [
    ...tasks.map(task => {
      const run = room.team?.runs.find(r => r.id === task.run && !r.ended);
      const owner = room.team?.agents.find(a => a.id === run?.member)?.name;
      return {
        key: 'task:' + task.id + ':' + (task.run || task.question?.token || task.revision),
        task, job: undefined,
        running: !!run && !task.question && !task.proposal && !task.finalGate,
        name: owner || task.title,
        detail: [owner, task.title].filter(Boolean).join(' · '),
        queued: task.queued?.length,
      };
    }),
    ...jobs.map(job => {
      const name = agents.find(a => a.id === job.agent)?.name || tr('Cloud job', '云端任务');
      return {
        key: 'job:' + job.id, job, task: undefined,
        running: job.running && !job.question,
        name, detail: name + ' · ' + job.turn + '/16', queued: job.queued,
      };
    }),
  ];
  const running = entries.filter(e => e.running);
  const expanded = running.some(e => e.key === selected);
  useEffect(() => {
    if (!expanded && selected) select('');
  }, [expanded, selected]);
  if (!entries.length && !decisions.length) return null;
  const renderControl = (entry: typeof entries[number]) => (
    <Control key={entry.key} room={room} job={entry.job} task={entry.task}
      collapsed={entry.running && selected !== entry.key}
      refresh={() => refresh(n => n + 1)} />
  );
  return (
    <div className="max-h-[33vh] min-w-0 shrink-0 space-y-2 overflow-y-auto border-b border-current/10 px-3 py-1">
      {decisions.map(t=><ReviewDecisions key={t.id+':'+t.assignment+':'+t.revision} room={room} task={t}/>)}
      {entries.filter(e => !e.running).map(renderControl)}
      {running.length > 0 && (
        <div role="group" aria-label={tr('Running tasks', '执行中的任务')}
          onKeyDown={event => {
            if (event.key === 'Escape' && expanded) {
              event.stopPropagation();
              activeButton.current?.focus();
              select('');
            }
          }}>
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="flex shrink-0 items-center gap-1.5 font-medium text-blue-600 dark:text-blue-400">
              <span aria-hidden className="size-1.5 rounded-full bg-current" />
              {tr('Working', '执行中')} {running.length}
            </span>
            <div className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:thin]">
              {running.map(entry => {
                const open = selected === entry.key;
                return (
                  <button key={entry.key} type="button" aria-expanded={open}
                    ref={open ? activeButton : undefined}
                    id={entry.task && !open ? 'team-action-' + entry.task.id : undefined}
                    title={entry.detail}
                    onClick={() => select(open ? '' : entry.key)}
                    className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 hover:bg-slate-400/10 aria-expanded:bg-blue-500/10 aria-expanded:text-blue-600">
                    <span className="max-w-32 truncate">{entry.name}</span>
                    {!!entry.queued && <span className="opacity-70">+{entry.queued}</span>}
                    <ChevronDown size={13} className={open ? 'rotate-180' : 'opacity-60'} />
                  </button>
                );
              })}
            </div>
          </div>
          <div className={expanded ? 'mt-1' : undefined}>{running.map(renderControl)}</div>
        </div>
      )}
    </div>
  );
}

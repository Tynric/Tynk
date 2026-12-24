import { useEffect, useState } from 'react';
import type { AgentSeat, RoomTask } from '../types';
import { useWorkspaceStore } from '../store';

const stages = { todo: '待接单', in_progress: '执行中', review: '待验收', done: '已验收' } as const;
const name = (value?: string) => value?.toLowerCase() === 'human' ? '你' : value || '未指定';

export function TaskHandoffCard({ task, agents, leadName }: { task: RoomTask; agents: AgentSeat[]; leadName?: string }) {
  const updateTask = useWorkspaceStore((store) => store.updateTask);
  const [note, setNote] = useState('');
  const [assignee, setAssignee] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (task.status !== 'todo') return;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [task.status]);

  async function action(patch: Parameters<typeof updateTask>[1]) {
    setError('');
    setSaving(true);
    try {
      await updateTask(task.id, patch);
      setNote('');
      setAssignee('');
    } catch (error) {
      setError(error instanceof Error ? error.message : '任务未更新。');
    } finally {
      setSaving(false);
    }
  }

  const late = task.status === 'todo' && now - task.updatedAt > 30 * 60_000;
  const inputClass = 'w-full rounded-md border border-slate-200 px-2.5 py-1.5 text-xs';
  const actionClass = 'rounded-md border border-slate-200 px-2.5 py-1.5 text-xs hover:bg-slate-50 disabled:opacity-40';
  return (
    <article className="rounded-xl border border-slate-200 bg-white p-4 text-xs shadow-xs">
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-sm font-semibold text-slate-900">{task.title}</h3>
        <span className="shrink-0 rounded-md bg-slate-100 px-2 py-1 font-medium text-slate-700">{stages[task.status]}</span>
      </div>
      <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-slate-600">
        <span>执行人：{name(task.assignee)}</span>
        <span>验收人：{name(task.reviewer)}</span>
        <span>跟进：{name(leadName || 'Human')}</span>
      </p>
      {task.description && <p className="mt-2 whitespace-pre-wrap text-slate-600">{task.description}</p>}
      <dl className="mt-3 space-y-2 border-t border-slate-100 pt-3">
        <div><dt className="font-medium text-slate-700">验收标准</dt><dd className="mt-1 whitespace-pre-wrap text-slate-600">{task.acceptanceCriteria}</dd></div>
        {task.result && <div><dt className="font-medium text-slate-700">交付记录</dt><dd className="mt-1 whitespace-pre-wrap text-slate-600">{task.result}</dd></div>}
        {task.reviewNote && <div><dt className="font-medium text-slate-700">{task.status === 'done' ? '验收结论' : '上次验收意见'}</dt><dd className="mt-1 whitespace-pre-wrap text-slate-600">{task.reviewNote}</dd></div>}
      </dl>
      {task.status !== 'done' && (
        <div className="mt-3 space-y-2">
          <p className={late ? 'font-medium text-amber-800' : 'text-slate-600'}>
            {task.status === 'todo' ? `下一步：${name(task.assignee)}接单${late ? ' · 超过 30 分钟未认领' : ''}`
              : task.status === 'in_progress' ? `下一步：${name(task.assignee)}提交产物和验证结果`
                : `下一步：${name(task.reviewer)}对照标准验收`}
          </p>
          <details className="rounded-lg border border-slate-100 p-2">
            <summary className="cursor-pointer text-slate-700">手动流转</summary>
            {task.status !== 'todo' && (
              <textarea aria-label={task.status === 'in_progress' ? '产物和验证结果' : '验收结论或返工原因'}
                placeholder={task.status === 'in_progress' ? '产物位置和验证结果' : '验收结论或返工原因'}
                className={`mt-2 ${inputClass}`} value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              {task.status === 'todo' && <button type="button" disabled={saving} className={actionClass} onClick={() => void action({ status: 'in_progress' })}>确认已接单</button>}
              {task.status === 'in_progress' && <button type="button" disabled={saving || !note.trim()} className={actionClass} onClick={() => void action({ status: 'review', result: note.trim() })}>提交验收</button>}
              {task.status === 'review' && <>
                <button type="button" disabled={saving || !note.trim()} className={actionClass} onClick={() => void action({ status: 'done', reviewNote: note.trim() })}>验收通过</button>
                <button type="button" disabled={saving || !note.trim()} className={actionClass} onClick={() => void action({ status: 'in_progress', reviewNote: note.trim() })}>退回返工</button>
              </>}
            </div>
            <div className="mt-2 flex gap-2">
              <select aria-label="改派执行人" value={assignee} onChange={(e) => setAssignee(e.target.value)} className={inputClass}>
                <option value="">改派给…</option>
                {[...agents.filter((agent) => !agent.muted).map((agent) => agent.name), 'Human'].filter(
                  (candidate) => candidate.toLowerCase() !== task.assignee?.toLowerCase() && candidate.toLowerCase() !== task.reviewer?.toLowerCase()
                ).map((candidate) => <option key={candidate} value={candidate}>{name(candidate)}</option>)}
              </select>
              <button type="button" disabled={saving || !assignee} className={`${actionClass} shrink-0`} onClick={() => void action({ assignee })}>改派</button>
            </div>
          </details>
          {error && <p role="alert" className="text-rose-700">{error}</p>}
        </div>
      )}
    </article>
  );
}

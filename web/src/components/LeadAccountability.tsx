import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { Room, RoomTask } from '../types';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import { WhiteHardHatIcon } from './AgentBadge';

export function LeadAccountability({ room, tasks }: { room: Room; tasks: RoomTask[] }) {
  const { tr } = useI18n();
  const setCenterTab = useWorkspaceStore((state) => state.setCenterTab);
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const lead = room.leadName && room.leadName.toLowerCase() !== 'human' ? room.leadName : undefined;
  const enabled = room.leadAccountability !== false;
  const openTasks = tasks.filter((task) => task.roomId === room.id && task.acceptanceCriteria && task.status !== 'done');

  async function toggle() {
    setSaving(true);
    setError('');
    try {
      const response = await fetch(`/api/rooms/${room.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ leadAccountability: !enabled }),
      });
      if (!response.ok) throw new Error('Save failed');
    } catch {
      setError(tr('Failed to save setting. Please retry.', '设定保存失败，请重试。'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-2 rounded-lg border border-slate-200/80 bg-slate-50/70">
      <button type="button" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-xs text-slate-600 hover:text-slate-900">
        <WhiteHardHatIcon className="h-3.5 w-3.5" />
        <span className="font-medium">{tr('Lead Accountability', '包工头负责制')}</span>
        <span className="text-slate-500">
          · {lead
            ? `${lead} · ${enabled ? tr('Active', '生效中') : tr('Off', '已关闭')}`
            : tr('Led by you', '当前由你统筹')}
        </span>
        {openTasks.length > 0 && (
          <span className="ml-auto text-slate-500">
            {tr(`${openTasks.length} open`, `${openTasks.length} 项待跟进`)}
          </span>
        )}
        {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
      </button>
      {expanded && (
        <div className="space-y-2 border-t border-slate-200/70 px-3 py-2.5 text-xs text-slate-700">
          <label className="flex items-center gap-2 font-medium">
            <input type="checkbox" checked={enabled} disabled={saving} onChange={() => void toggle()} />
            {tr('Require the AI lead to follow tasks through to acceptance', '指定 AI 包工头后，要求其跟进到验收')}
          </label>
          <ol className="ml-4 list-decimal space-y-1 text-slate-600">
            <li>{tr('Define clear goals and acceptance criteria, assigning an owner and reviewer for each task.', '明确目标和验收标准，给每项任务指定执行人和验收人。')}</li>
            <li>{tr('Verify handoffs are picked up. Reassign or report blockers if an agent is offline or stalled.', '确认下一位真的接单。没人接、离线或超期时，决定改派或报告阻塞。')}</li>
            <li>{tr('Check deliverables and test results, request rework or close out, and report final outcomes to you.', '核对产物和验证结果，安排返工或结案，最后把结果和剩余问题报给你。')}</li>
          </ol>
          {!lead && (
            <p className="text-slate-500">
              {tr('Assign the white hard hat to an agent in the roster to hand off leadership.', '在项目成员旁设置白帽后，规则会交给新的包工头。')}
            </p>
          )}
          {openTasks.length > 0 && (
            <ul className="space-y-1 border-t border-slate-200/70 pt-2">
              {openTasks.slice(0, 3).map((task) => (
                <li key={task.id} className="break-words">
                  {task.title} · {task.status === 'review'
                    ? tr(`Awaiting review by ${task.reviewer === 'Human' ? 'you' : task.reviewer ?? 'lead'}`, `等${task.reviewer === 'Human' ? '你' : task.reviewer ?? '包工头'}验收`)
                    : tr(`Awaiting ${task.assignee === 'Human' ? 'you' : task.assignee ?? 'owner'}`, `等${task.assignee === 'Human' ? '你' : task.assignee ?? '执行人'}${task.status === 'todo' ? '接单' : '交付'}`)}
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="text-blue-700 hover:underline" onClick={() => setCenterTab('overview')}>
            {tr('Open Overview', '打开总控任务')}
          </button>
          {error && <p role="alert" className="text-rose-700">{error}</p>}
        </div>
      )}
    </div>
  );
}

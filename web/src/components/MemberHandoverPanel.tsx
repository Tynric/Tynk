import { useState } from 'react';
import { ArrowRightLeft, CheckCircle2, ShieldCheck } from 'lucide-react';
import { useI18n } from '../i18n';
import type { AgentSeat } from '../types';

interface HandoverResult {
  ok: boolean;
  reassignedTeamTaskIds: string[];
  reassignedRoomTaskIds: string[];
  preservedMaxRuns?: number;
  toSeatName: string;
}

export function MemberHandoverPanel({
  roomId,
  seats,
}: {
  roomId: string;
  seats: AgentSeat[];
}) {
  const { tr } = useI18n();
  const [fromSeatId, setFromSeatId] = useState(seats[0]?.id ?? '');
  const [toSeatId, setToSeatId] = useState(seats[1]?.id ?? '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<HandoverResult | null>(null);

  if (seats.length < 2) {
    return (
      <p className="text-xs text-slate-500">
        {tr('Add at least two members to hand over work.', '请至少添加两位成员以进行任务交接。')}
      </p>
    );
  }

  const effectiveFrom = seats.some((s) => s.id === fromSeatId) ? fromSeatId : seats[0].id;
  const targets = seats.filter((s) => s.id !== effectiveFrom);
  const effectiveTo = targets.some((s) => s.id === toSeatId) ? toSeatId : (targets[0]?.id ?? '');

  const submit = async () => {
    if (!effectiveFrom || !effectiveTo || effectiveFrom === effectiveTo) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/handover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromSeatId: effectiveFrom,
          toSeatId: effectiveTo,
          reason: reason.trim() || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      setResult(data as HandoverResult);
      setReason('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2.5 text-xs text-slate-700">
      <div className="flex items-center gap-1.5 text-[11px] text-slate-500">
        <ShieldCheck size={13} className="shrink-0 text-emerald-600" />
        <span>
          {tr(
            'Preserves dependencies, max runs, and independent review. Private chats are never included.',
            '保留任务依赖、执行上限与独立验收关系，仅传递公开上下文，绝不包含私聊记录。',
          )}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="block text-[11px] text-slate-500">{tr('From member', '原成员')}</span>
          <select
            aria-label={tr('From member', '原成员')}
            value={effectiveFrom}
            onChange={(e) => setFromSeatId(e.target.value)}
            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
          >
            {seats.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.clientType})
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="block text-[11px] text-slate-500">{tr('Replacement member', '接替成员')}</span>
          <select
            aria-label={tr('Replacement member', '接替成员')}
            value={effectiveTo}
            onChange={(e) => setToSeatId(e.target.value)}
            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs"
          >
            {targets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.clientType})
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label={tr('Handover reason', '交接原因')}
          placeholder={tr('Optional reason (e.g. quota reached, switching model)', '可选原因（如额度耗尽、切换模型）')}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="min-w-[180px] flex-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs outline-none focus:border-slate-400"
        />
        <button
          type="button"
          disabled={busy || !effectiveFrom || !effectiveTo}
          onClick={() => void submit()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
        >
          <ArrowRightLeft size={13} />
          {busy ? tr('Handing over…', '交接中…') : tr('Hand over tasks', '交接工作')}
        </button>
      </div>
      {error && (
        <p role="alert" className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-rose-700">
          {error}
        </p>
      )}
      {result && (
        <div role="status" className="flex items-start gap-2 rounded-lg bg-emerald-50 px-2.5 py-2 text-emerald-800">
          <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
          <div>
            {tr(
              `Handed over to ${result.toSeatName}: ${result.reassignedTeamTaskIds.length} team task(s), ${result.reassignedRoomTaskIds.length} room task(s).`,
              `已交接给 ${result.toSeatName}：团队任务 ${result.reassignedTeamTaskIds.length} 项，房间任务 ${result.reassignedRoomTaskIds.length} 项。`,
            )}
            {result.preservedMaxRuns !== undefined && (
              <span className="ml-1">
                {tr(`Max runs preserved: ${result.preservedMaxRuns}.`, `已保留执行上限：${result.preservedMaxRuns}。`)}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

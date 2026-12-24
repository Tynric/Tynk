import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Check, RotateCcw, X, XCircle } from 'lucide-react';
import { useI18n } from '../i18n';

interface AttemptItem {
  attemptId: string;
  taskId: string;
  roomId: string;
  seatId: string;
  step: string;
  status: string;
  budgetPending?: boolean;
  errorReason?: string;
  updatedAt?: number;
}

export function RecoveryBanner({
  roomId,
  taskTitleById,
  memberNameById,
}: {
  roomId: string;
  taskTitleById?: (taskId: string) => string | undefined;
  memberNameById?: (seatId: string) => string;
}) {
  const { tr } = useI18n();
  const [attempts, setAttempts] = useState<AttemptItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/attempts?roomId=${encodeURIComponent(roomId)}&activeOnly=1`);
      if (!res.ok) return;
      const data = await res.json();
      const list = Array.isArray(data?.attempts) ? (data.attempts as AttemptItem[]) : [];
      setAttempts(list.filter((a) => a.status === 'needs_verification'));
    } catch {
      // Ignore transient network errors or mocked API responses
    }
  }, [roomId]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  const resolveAttempt = async (
    attemptId: string,
    action: 'mark_completed' | 'retry' | 'mark_failed' | 'cancel',
  ) => {
    setBusyId(attemptId);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/attempts/${encodeURIComponent(attemptId)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
      setNotice(
        action === 'mark_completed'
          ? tr('Marked completed and synchronized with team tasks.', '已确认完成并同步团队任务状态，不会重复派发。')
          : action === 'retry'
            ? tr('Re-queued for a fresh attempt.', '已重新放回队列，等待一次新的执行。')
            : action === 'cancel'
              ? tr('Attempt and task cancelled.', '已取消该次尝试与对应任务。')
              : tr('Marked failed and blocked until reviewed.', '已标记失败并暂停自动重试。'),
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  if (attempts.length === 0 && !notice && !error) return null;

  return (
    <section
      aria-label={tr('Interrupted tasks needing verification', '待人工核对的中断任务')}
      className="mb-3 rounded-xl border border-amber-300 bg-amber-50/80 p-3 text-xs text-amber-950"
    >
      <div className="flex items-center gap-2 font-medium">
        <AlertTriangle size={15} className="shrink-0 text-amber-600" />
        <span>
          {attempts.length > 0
            ? tr(
                `${attempts.length} interrupted run(s) need verification before continuing`,
                `${attempts.length} 项中断执行需先核对后再决定是否继续`,
              )
            : tr('Recovery status updated', '恢复状态已更新')}
        </span>
      </div>
      {attempts.length > 0 && (
        <p className="mt-1 text-amber-800">
          {tr(
            'An external call may have started. Check its result before retrying to avoid duplicate charges.',
            '外部调用可能已发出。请核对结果后再决定是否重试，避免重复收费。',
          )}
        </p>
      )}
      {notice && (
        <div role="status" className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-emerald-50 px-2.5 py-1.5 text-emerald-800">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice('')} className="shrink-0 text-[11px] underline hover:text-emerald-950">
            {tr('Dismiss', '关闭')}
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="mt-2 flex items-center justify-between gap-2 rounded-lg bg-rose-50 px-2.5 py-1.5 text-rose-700">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} className="shrink-0 text-[11px] underline hover:text-rose-950">
            {tr('Dismiss', '关闭')}
          </button>
        </div>
      )}
      {attempts.length > 0 && (
        <div className="mt-2.5 space-y-2">
          {attempts.map((a) => {
            const title = taskTitleById?.(a.taskId) || a.taskId;
            const seatLabel = memberNameById ? memberNameById(a.seatId) : a.seatId;
            const disabled = busyId !== null || a.budgetPending;
            return (
              <div
                key={a.attemptId}
                className="rounded-lg border border-amber-200 bg-white p-2.5 text-slate-800"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-slate-900">
                    {title} <span className="font-normal text-slate-500">· {seatLabel} · {a.step} · #{a.attemptId.slice(-8)}</span>
                  </div>
                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-900">
                    {tr('Needs verification', '待核对')}
                  </span>
                </div>
                {a.budgetPending ? (
                  <p className="mt-1 text-amber-800">
                    {tr('Verify the matching call under Long Tasks before choosing an action.',
                      '请先到「长任务限额」核对同编号的调用，再选择处理方式。')}
                  </p>
                ) : a.errorReason && <p className="mt-1 text-[11px] text-slate-500">{a.errorReason}</p>}
                <div className="mt-2 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => void resolveAttempt(a.attemptId, 'mark_completed')}
                    className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <Check size={12} />
                    {tr('Confirm completed', '确认已完成')}
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => void resolveAttempt(a.attemptId, 'retry')}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[11px] text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                  >
                    <RotateCcw size={12} />
                    {tr('Retry', '重新执行')}
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => void resolveAttempt(a.attemptId, 'mark_failed')}
                    className="inline-flex items-center gap-1 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] text-amber-900 hover:bg-amber-100 disabled:opacity-50"
                  >
                    <XCircle size={12} />
                    {tr('Mark failed', '标记失败')}
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => void resolveAttempt(a.attemptId, 'cancel')}
                    className="inline-flex items-center gap-1 rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                  >
                    <X size={12} />
                    {tr('Cancel', '取消任务')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

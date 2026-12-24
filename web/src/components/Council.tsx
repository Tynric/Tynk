import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, CircleAlert, LoaderCircle, RotateCcw, UsersRound } from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import type { Room } from '../types';
import { teamAction } from './TeamProgress';
import { ENGINE_LABELS, ENGINE_ORDER, type ConcreteEngine as Engine } from './quick';

type Opinion = { engine: Engine; proposal?: string; review?: string; error?: string; failedStage?: 'proposal' | 'review' };
type ServerCouncilRun = {
  id: string;
  roomId: string;
  question: string;
  participants: Engine[];
  status: 'pending' | 'proposing' | 'reviewing' | 'synthesizing' | 'completed' | 'failed' | 'cancelled';
  maxCalls: number;
  callsUsed: number;
  proposals: Record<string, { engine: string; status: string; text?: string; error?: string }>;
  reviews: Record<string, { engine: string; status: string; text?: string; error?: string }>;
  synthesis?: { engine: string; status: string; text?: string; error?: string };
};
type Props = { room: Room; initial: string; apply: (s: string) => void; close: () => void };

const ACTIVE_STATUSES = new Set<ServerCouncilRun['status']>(['pending', 'proposing', 'reviewing', 'synthesizing']);

export function Council({ room, initial, apply, close }: Props) {
  const { tr } = useI18n();
  const installed = useWorkspaceStore((s) => s.health.installedClis);
  const engines = ENGINE_ORDER.filter((k) => installed?.[k]);
  const [picked, pick] = useState<Engine[]>();
  const selected = picked ? picked.filter((k) => engines.includes(k)) : engines.slice(0, 3);
  const [question, ask] = useState(initial);
  const [runId, setRunId] = useState<string | null>(null);
  const [callsMeta, setCallsMeta] = useState<{ used: number; max: number } | null>(null);
  const [phase, stage] = useState('');
  const [error, fail] = useState('');
  const [rows, show] = useState<Opinion[]>([]);
  const [report, edit] = useState('');
  const [synthFailed, setSynthFailed] = useState(false);
  const [dispatching, dispatch] = useState(false);
  const pollTimer = useRef<number | null>(null);
  const mounted = useRef(true);

  const stopPolling = useCallback(() => {
    if (pollTimer.current !== null) {
      window.clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  const applyRunState = useCallback(
    (run: ServerCouncilRun) => {
      setRunId(run.id);
      setCallsMeta({ used: run.callsUsed, max: run.maxCalls });
      ask(run.question);
      pick(run.participants);
      show(
        run.participants.map((eng) => {
          const p = run.proposals[eng];
          const rev = run.reviews[eng];
          return {
            engine: eng,
            proposal: p?.text,
            review: rev?.text,
            error: rev?.status === 'failed' ? rev.error : p?.status === 'failed' ? p.error : undefined,
            failedStage: rev?.status === 'failed' ? 'review' : p?.status === 'failed' ? 'proposal' : undefined,
          };
        }),
      );
      if (run.synthesis?.text) edit(run.synthesis.text.slice(0, 12000));
      setSynthFailed(run.synthesis?.status === 'failed');

      if (run.status === 'pending' || run.status === 'proposing') {
        stage(tr('Independent proposals', '独立提案'));
      } else if (run.status === 'reviewing') {
        stage(tr('Cross-review', '交叉复核'));
      } else if (run.status === 'synthesizing') {
        stage(tr('Writing recommendation', '汇总建议'));
      } else {
        stage('');
        if (run.status === 'cancelled') {
          fail(tr('Council cancelled. Returned answers are kept here.', '会审已取消，已返回的内容保留在当前记录中。'));
        } else if (run.status === 'failed') {
          const goodCount = run.participants.filter((eng) => run.proposals[eng]?.status === 'done' && run.proposals[eng]?.text).length;
          if (goodCount < 2) {
            fail(
              tr(
                'At least two proposals are required. Check CLI sign-in and quota.',
                '至少需要两份有效提案，请检查 CLI 登录和额度。',
              ),
            );
          } else if (run.synthesis?.status === 'failed') {
            fail(run.synthesis.error || tr('Synthesis failed.', '汇总阶段失败。'));
          }
        }
      }
    },
    [tr],
  );

  const pollRun = useCallback(
    async (targetRunId: string) => {
      stopPolling();
      try {
        const res = await fetch(`/api/rooms/${room.id}/council/runs/${targetRunId}`);
        if (!mounted.current || !res.ok) return;
        const data = (await res.json()) as { run?: ServerCouncilRun };
        if (!mounted.current || !data.run) return;
        applyRunState(data.run);
        if (ACTIVE_STATUSES.has(data.run.status)) {
          pollTimer.current = window.setTimeout(() => {
            void pollRun(targetRunId);
          }, 250);
        }
      } catch {
        if (mounted.current) {
          pollTimer.current = window.setTimeout(() => {
            void pollRun(targetRunId);
          }, 600);
        }
      }
    },
    [room.id, applyRunState, stopPolling],
  );

  // Restore the latest server-recorded council run on reopen/refresh without re-running completed stages
  // or aborting an in-flight server run when closing the modal.
  useEffect(() => {
    mounted.current = true;
    fetch(`/api/rooms/${room.id}/council/runs`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { runs?: ServerCouncilRun[] } | null) => {
        if (!mounted.current || !data?.runs?.length) return;
        const latest = data.runs[0];
        if (initial.trim() && latest.question !== initial.trim()) return;
        applyRunState(latest);
        if (ACTIVE_STATUSES.has(latest.status)) {
          pollTimer.current = window.setTimeout(() => {
            void pollRun(latest.id);
          }, 250);
        }
      })
      .catch(() => {});
    return () => {
      mounted.current = false;
      stopPolling();
    };
  }, [room.id, initial, applyRunState, pollRun, stopPolling]);

  const busy = !!phase || dispatching;

  async function cancelCouncil() {
    if (!runId) return;
    stopPolling();
    try {
      const res = await fetch(`/api/rooms/${room.id}/council/runs/${runId}/cancel`, { method: 'POST' });
      if (res.ok) {
        const data = (await res.json()) as { run?: ServerCouncilRun };
        if (data.run) applyRunState(data.run);
        return;
      }
    } catch {
      // ignore
    }
    stage('');
    fail(tr('Council cancelled. Returned answers are kept here.', '会审已取消，已返回的内容保留在当前记录中。'));
  }

  async function start() {
    if (busy || selected.length < 2 || !question.trim()) return;
    stopPolling();
    fail('');
    edit('');
    setSynthFailed(false);
    stage(tr('Independent proposals', '独立提案'));

    try {
      const createdRes = await fetch(`/api/rooms/${room.id}/council/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: question.trim(), participants: selected, autoRun: true }),
      });
      const created = (await createdRes.json().catch(() => ({}))) as { run?: ServerCouncilRun; error?: string };
      if (!createdRes.ok || !created.run) {
        throw Error(created.error || tr('Failed to start council.', '无法启动会审。'));
      }
      applyRunState(created.run);
      if (ACTIVE_STATUSES.has(created.run.status)) {
        pollTimer.current = window.setTimeout(() => {
          void pollRun(created.run!.id);
        }, 200);
      }
    } catch (e) {
      stage('');
      fail((e as Error).message);
    }
  }

  async function retryStep(targetEngine: Engine, targetStage: 'proposal' | 'review' | 'synthesis') {
    if (busy || !runId) return;
    fail('');
    stage(tr('Retrying selected step', '重试选定步骤'));
    try {
      const res = await fetch(`/api/rooms/${room.id}/council/runs/${runId}/retry-step`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ engine: targetEngine, stage: targetStage }),
      });
      const data = (await res.json().catch(() => ({}))) as { run?: ServerCouncilRun; error?: string };
      if (!res.ok) {
        throw Error(data.error || tr('Retry failed.', '重试步骤失败。'));
      }
      if (data.run) {
        applyRunState(data.run);
      }
      stage('');
    } catch (e) {
      stage('');
      fail((e as Error).message);
    }
  }

  async function adopt() {
    if (
      !report.trim() ||
      busy ||
      !confirm(
        tr(
          'Publish this edited recommendation as a team goal and start work?',
          '将编辑后的建议公开为团队目标并启动执行？',
        ),
      )
    )
      return;
    dispatch(true);
    fail('');
    try {
      await teamAction(room.id, { op: 'goal', text: report.trim() });
      close();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      dispatch(false);
    }
  }

  return (
    <>
      <textarea
        aria-label={tr('Council question', '会审问题')}
        value={question}
        maxLength={3000}
        rows={3}
        disabled={busy}
        onChange={(e) => {
          ask(e.target.value);
          edit('');
          show([]);
          fail('');
          setRunId(null);
          setCallsMeta(null);
          setSynthFailed(false);
        }}
        placeholder={tr('What decision are you weighing?', '这次需要讨论什么问题？')}
      />
      <div className="flex flex-wrap gap-1.5">
        {engines.map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={selected.includes(k)}
            className={selected.includes(k) ? 'qp-primary' : 'border border-neutral-200'}
            disabled={busy || (!selected.includes(k) && selected.length >= 4)}
            onClick={() => {
              pick(selected.includes(k) ? selected.filter((e) => e !== k) : [...selected, k]);
              edit('');
              show([]);
              setRunId(null);
              setCallsMeta(null);
            }}
          >
            {selected.includes(k) && <Check size={14} />}
            {ENGINE_LABELS[k]}
          </button>
        ))}
      </div>
      <p>
        {engines.length < 2
          ? tr(
              'Install and sign in to two supported local CLIs.',
              '需安装并登录至少两个支持的本机 CLI。',
            )
          : tr(
              'Choose 2–4 CLIs. Only this question is sent first. Later rounds share proposals and reviews with selected models. Up to ',
              '选择 2–4 个 CLI。首轮仅发送问题，之后在所选模型间共享提案与复核意见。最多 ',
            ) +
            (callsMeta ? `${callsMeta.used}/${callsMeta.max}` : selected.length * 2 + 1) +
            tr(
              ' calls. Closing preserves completed stages; Cancel stops remaining rounds.',
              ' 次调用。关闭窗口保留已完成阶段，取消会审将中止后续轮次。',
            )}
      </p>
      <div className="qp-line">
        {phase ? (
          <>
            <LoaderCircle className="animate-spin" size={16} />
            <span>{phase}</span>
            <button type="button" onClick={cancelCouncil}>
              {tr('Cancel council', '取消会审')}
            </button>
          </>
        ) : (
          <button
            className="qp-primary ml-auto"
            disabled={
              busy ||
              !question.trim() ||
              question.length > 3000 ||
              selected.length < 2 ||
              room.paused ||
              room.cliPermission === 'disabled'
            }
            onClick={start}
          >
            <UsersRound size={15} />
            {rows.length ? tr('Run again', '重新会审') : tr('Start council', '开始会审')}
          </button>
        )}
      </div>
      {rows.map((r) => (
        <details className="border-b border-neutral-200 py-2" key={r.engine}>
          <summary className="flex items-center gap-2">
            {r.error ? <CircleAlert size={14} /> : r.proposal ? <Check size={14} /> : null}
            {ENGINE_LABELS[r.engine]}
            <span className="ml-auto text-xs">
              {r.error
                ? tr('Incomplete', '未完成')
                : r.review
                  ? tr('Peer review complete', '互审完成')
                  : r.proposal
                    ? tr('Proposed', '已提交')
                    : tr('No response yet', '尚无回复')}
            </span>
          </summary>
          {r.proposal && <pre>{r.proposal}</pre>}
          {r.review && (
            <>
              <b>{tr('Peer review', '对其他方案的复核')}</b>
              <pre>{r.review}</pre>
            </>
          )}
          {r.error && (
            <div className="flex items-center justify-between gap-2">
              <p role="alert">{r.error}</p>
              {!busy && r.failedStage && (
                <button type="button" onClick={() => retryStep(r.engine, r.failedStage!)}>
                  <RotateCcw size={12} />
                  {tr('Retry step', '重试此步骤')}
                </button>
              )}
            </div>
          )}
        </details>
      ))}
      {error && (
        <div className="flex items-center justify-between gap-2">
          <p role="alert">{error}</p>
          {!busy && synthFailed && rows.filter((r) => r.proposal).length >= 2 && (
            <button type="button" onClick={() => retryStep(rows.find((r) => r.proposal)!.engine, 'synthesis')}>
              <RotateCcw size={12} />
              {tr('Retry synthesis', '重试汇总')}
            </button>
          )}
        </div>
      )}
      {!!report && (
        <>
          <p>
            {tr('Recommendation by ', '汇总者 ')}
            {ENGINE_LABELS[rows.find((r) => r.proposal)!.engine]} ·{' '}
            {tr('Edit before sharing', '可编辑后分享')}
          </p>
          <textarea
            aria-label={tr('Recommendation', '汇总建议')}
            rows={5}
            value={report}
            maxLength={12000}
            onChange={(e) => edit(e.target.value)}
            disabled={busy}
          />
          <footer>
            <button disabled={busy} onClick={() => apply(report)}>
              {tr('Insert in draft', '填入草稿')}
            </button>
            <button className="qp-primary" disabled={busy || !report.trim()} onClick={adopt}>
              {tr('Adopt as team goal', '采纳并发起团队目标')}
            </button>
          </footer>
        </>
      )}
    </>
  );
}

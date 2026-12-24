import { isMac, modCombo } from './desktopBridge';
import { taskKey, worktreeKey, deliveryKey, publicUpdates, useSnoozed } from './activity';
import { Performance } from './Performance';
import { remaining, quotaFor } from './agentMetrics';
import { Latency } from './Latency';
import { createPortal } from 'react-dom';
import { useMemo, useEffect, useState, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Bell, X, ArrowUpRight, Activity } from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import { goTo, taskDisplay, teamAction } from './TeamProgress';

type Entry = {
  key: string;
  room: string;
  name: string;
  label: string;
  title: string;
  time: number;
  target?: string;
  reason?: string;
  op?: 'approve' | 'retry';
  quota?: boolean;
  tab: 'chat' | 'progress';
  kind: 'attention' | 'active' | 'done';
};
const storage = 'tynk:activity:seen';
function history(): string[] {
  try {
    const ids = JSON.parse(localStorage.getItem(storage) || '[]');
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}
export function ActivityCenter() {
  const { tr, isEn } = useI18n();
  const { rooms, messages, tasks } = useWorkspaceStore(
    useShallow((s) => ({ rooms: s.rooms, messages: s.messages, tasks: s.tasks })),
  );
  const agents = useWorkspaceStore((s) => s.agents);
  const usage = useWorkspaceStore((s) => s.liveUsage);
  const [scope, choose] = useState('');
  const [busy, lock] = useState(false);
  const [error, fail] = useState('');
  const { deferred, now, snooze } = useSnoozed();
  const streamIds = useWorkspaceStore(useShallow((s) => Object.keys(s.activeStreams)));
  const [read, setRead] = useState(history);
  useEffect(() => {
    const sync = () => setRead(history());
    window.addEventListener('tynk-read', sync);
    return () => window.removeEventListener('tynk-read', sync);
  }, []);
  const [filter, setFilter] = useState<'all' | 'timing' | 'performance' | Entry['kind']>('all');
  const button = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const entries = useMemo(() => {
    const rows: Entry[] = [];
    const names = new Map(rooms.map((r) => [r.id, r.name]));
    for (const room of rooms) {
      const team = room.team;
      if (!team) continue;
      for (const task of team.tasks) {
        if (
          task.phase === 'cancelled' ||
          (task.kind === 'plan' &&
            task.phase === 'done' &&
            team.tasks.some((t) => t.id !== task.id && t.goal === task.id))
        )
          continue;
        const { label, owner } = taskDisplay(team, task);
        const run = team.runs.find((r) => r.id === task.run);
        const kind =
          task.phase === 'done'
            ? 'done'
            : ['approval', 'blocked'].includes(task.phase) || (!task.offered && task.stop)
              ? 'attention'
              : 'active';
        rows.push({
          room: room.id,
          name: room.name,
          key: taskKey(task),
          title: task.title,
          reason: task.stop || (task.phase === 'approval' ? task.criteria : undefined),
          op: task.proposal || task.question || task.finalGate ? undefined :
            !room.paused && task.phase === 'approval'
              ? 'approve'
              : !room.paused && task.phase === 'blocked'
                ? 'retry'
                : undefined,
          time: task.completed ?? run?.last ?? task.offeredAt ?? task.readyAt ?? task.created,
          tab: task.proposal || task.question || task.finalGate ? 'chat' : 'progress',
          target: task.proposal || task.question || task.finalGate ? undefined : task.id,
          kind,
          label: [
            room.paused
              ? tr('Paused', '已暂停')
              : isEn
                ? {
                    ready: 'Ready',
                    running: 'Running',
                    review: 'Review',
                    waiting: 'Waiting',
                    approval: 'Approval',
                    integrate: 'Writeback',
                    blocked: 'Blocked',
                    done: 'Done',
                  }[task.phase]
                : label,
            owner,
            task.recovery && kind === 'active' ? tr('Resuming', '断点接力') : '',
          ]
            .filter(Boolean)
            .join(' · '),
        });
      }
    }
    for (const t of tasks) {
      const name = names.get(t.roomId);
      if (!name || t.status === 'done') continue;
      rows.push({
        room: t.roomId,
        name,
        key: t.id + '/' + t.status,
        title: t.title,
        time: t.createdAt,
        tab: 'progress',
        target: t.id,
        kind: !t.assignee || t.status === 'review' ? 'attention' : 'active',
        label: !t.assignee
          ? tr('Unassigned', '待分配')
          : t.status === 'review'
            ? tr('Review', '待验收')
            : t.status === 'todo'
              ? tr('Ready', '待接单')
              : tr('Running', '执行中'),
      });
    }
    for (const m of publicUpdates(messages)) {
      const name = names.get(m.roomId);
      if (!name) continue;
      const failed = Object.values(m.delivery ?? {}).filter((d) => d.status === 'failed');
      if (
        !failed.length &&
        !m.wakeFailureAgentId &&
        !(
          (m.senderType === 'agent' || (m.senderType === 'system' && m.senderName === 'Tynk')) &&
          m.tags?.includes('RESULT') &&
          !m.workflowReceipt
        )
      )
        continue;
      const error = failed.length || m.wakeFailureAgentId;
      rows.push({
        room: m.roomId,
        name,
        key: deliveryKey(m),
        title: m.content.slice(0, 130),
        time: m.createdAt,
        tab: 'chat',
        target: m.id,
        kind: error ? 'attention' : 'done',
        label: error ? tr('Delivery failed', '送达失败') : tr('Result · ', '成果 · ') + m.senderName,
      });
    }
    const streams = useWorkspaceStore.getState().activeStreams;
    for (const id of streamIds) {
      const stream = streams[id];
      if (!stream) continue;
      const name = names.get(stream.roomId);
      if (name)
        rows.push({
          room: stream.roomId,
          name,
          key: stream.streamId,
          title: stream.agentName,
          time: stream.updatedAt,
          tab: 'chat',
          kind: 'active',
          label: tr('Streaming', '正在输出'),
        });
    }
    for (const a of agents) {
      const pct = remaining(a, usage);
      const name = names.get(a.roomId);
      if (name && !a.muted && pct != null && pct <= 15) {
        rows.push({
          key: 'quota/' + a.id,
          room: a.roomId,
          name,
          title: a.name,
          tab: 'chat',
          kind: 'attention',
          quota: true,
          label: tr('Quota left', '剩余额度') + ' ' + pct + '%',
          time: quotaFor(a, usage)?.updatedAt || a.lastSeenAt || 0,
        });
      }
    }
    for (const r of rooms) {
      const key = worktreeKey(r, rooms);
      if (!key || !r.thread) continue;
      rows.push({
        key,
        room: r.id,
        name: r.name,
        title: r.thread.summary || r.name,
        tab: 'chat',
        kind: 'attention',
        time: r.thread.finishedAt || r.createdAt,
        label: r.acceptedRevision
          ? tr('Accepted · merge pending', '已验收 · 待合入')
          : tr('Inspect worktree', '查看工作树'),
      });
    }
    return rows.sort(
      (a, b) => Number(b.kind === 'attention') - Number(a.kind === 'attention') || b.time - a.time,
    );
  }, [rooms, messages, tasks, streamIds, agents, usage, isEn]);
  const seen = new Set(read);
  const unseen = entries.filter((e) => e.kind !== 'active' && !seen.has(e.key));
  const byId = new Map(rooms.map((r) => [r.id, r]));
  function root(id: string) {
    for (let i = 0; i < 2; i++) {
      const parent = byId.get(id)?.thread?.parentId;
      if (!parent) break;
      id = parent;
    }
    return id;
  }
  const scoped = entries.filter((e) => !scope || !byId.has(scope) || root(e.room) === scope);
  const count = unseen.filter((e) => !(deferred[e.key] > now)).length;
  const shown = scoped.filter(
    (e) => filter === 'all' || (e.kind === filter && !(filter === 'attention' && deferred[e.key] > now)),
  );
  async function act(e: Entry) {
    if (
      !e.op ||
      busy ||
      !confirm(
        [
          e.title,
          e.reason,
          e.op === 'approve'
            ? tr('Approve execution?', '批准执行？')
            : tr(
                'Have you checked the workspace and confirmed a safe retry?',
                '已核对现场，确认可以重新派发？',
              ),
        ]
          .filter(Boolean)
          .join('\n'),
      )
    )
      return;
    lock(true);
    fail('');
    try {
      await teamAction(e.room, { op: e.op, task: e.target });
    } catch (err) {
      fail((err as Error).message);
    } finally {
      lock(false);
    }
  }
  function mark(ids: string[]) {
    const next = [...new Set([...ids, ...read])].slice(0, 2000);
    setRead(next);
    try {
      localStorage.setItem(storage, JSON.stringify(next));
      window.dispatchEvent(new Event('tynk-read'));
    } catch {}
  }
  useEffect(() => {
    const toggle = () => {
      if (!button.current?.offsetWidth) return;
      const el = dialog.current!;
      if (el.open) el.close();
      else if (
        !document.querySelector('dialog[open]') &&
        !useWorkspaceStore.getState().showSettings &&
        !useWorkspaceStore.getState().showConnectModal
      )
        el.showModal();
    };
    const onKey = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        (!button.current?.offsetWidth && useWorkspaceStore.getState().mobileSidebarOpen)
      )
        return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j' && !e.isComposing) {
        e.preventDefault();
        toggle();
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('tynk-toggle-activity', toggle);
    return () => {
      window.removeEventListener('tynk-toggle-activity', toggle);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  return (
    <>
      <button
        ref={button}
        title={tr(`Activity  ${modCombo('J')}`, `通知中心  ${modCombo('J')}`)}
        onClick={() => {
          const el = dialog.current;
          if (el?.open) el.close();
          else el?.showModal();
        }}
      >
        <Bell size={16} />
        {tr('Activity', '通知中心')}
        {count > 0 ? (
          <span className="ml-auto rounded-full bg-indigo-600 px-2 py-0.5 text-[11px] font-semibold text-white shadow-2xs tabular-nums">
            {count}
          </span>
        ) : (
          <kbd className="ml-auto">{isMac ? '⌘ J' : 'Ctrl+J'}</kbd>
        )}
      </button>
      {createPortal(
        <dialog
          className="inbox-dialog"
          ref={dialog}
          aria-label={tr('Activity Center', '通知中心')}
          onClick={(e) => {
            e.stopPropagation();
            if (e.target === e.currentTarget) e.currentTarget.close();
          }}
        >
          <div>
            <header>
              <b>{tr('Activity', '通知中心')}</b>
              <button disabled={!unseen.length} onClick={() => mark(unseen.map((e) => e.key))}>
                {tr('Mark all read', '全部标为已读')}
              </button>
              <button
                type="button"
                className="grid h-9 w-9 place-items-center rounded-lg hover:bg-neutral-100"
                aria-label={tr('Close', '关闭通知中心')}
                title={tr('Close', '关闭通知中心')}
                onClick={() => dialog.current?.close()}
              >
                <X size={16} />
              </button>
            </header>
            <nav className="flex-wrap">
              {(['all', 'attention', 'active', 'done', 'timing', 'performance'] as const).map((k) => (
                <button key={k} aria-pressed={filter === k} onClick={() => setFilter(k)}>
                  {
                    {
                      all: tr('All', '全部'),
                      attention: tr('Attention', '需处理'),
                      active: tr('Active', '进行中'),
                      done: tr('Done', '成果'),
                      performance: tr('Members', '成员效率'),
                      timing: tr('Timing', '耗时'),
                    }[k]
                  }
                </button>
              ))}
            </nav>
            {!['performance', 'timing'].includes(filter) && (
              <div className="flex items-center justify-between gap-2 px-5 pt-3 text-xs">
                <select
                  className="max-w-[60%] rounded-lg border border-neutral-200 p-1.5"
                  aria-label={tr('Project filter', '项目筛选')}
                  value={byId.has(scope) ? scope : ''}
                  onChange={(e) => choose(e.target.value)}
                >
                  <option value="">{tr('All projects', '全部项目')}</option>
                  {rooms
                    .filter((r) => !r.thread)
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                </select>
                <span>
                  {scoped.filter((e) => e.kind === 'attention' && !(deferred[e.key] > now)).length}{' '}
                  {tr('need action', '项需处理')}
                </span>
              </div>
            )}
            {error && (
              <p className="px-5 pt-2 text-xs text-red-600" role="alert">
                {error}
              </p>
            )}
            <section>
              {filter === 'performance' ? (
                <Performance />
              ) : filter === 'timing' ? (
                <Latency />
              ) : (
                <>
                  {shown.map((e) => (
                    <div key={e.key}>
                      <button
                        className="activity-entry"
                        onClick={() => {
                          dialog.current?.close();
                          mark([e.key]);
                          const store = useWorkspaceStore.getState();
                          store.setActiveRoom(e.room);
                          if (e.target) goTo(e.tab, e.target);
                          else store.setCenterTab(e.tab);
                        }}
                      >
                        <span className={'activity-mark ' + e.kind} data-read={seen.has(e.key)} />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 text-xs text-neutral-500">
                            <span className="truncate">{e.name}</span>
                            <span className="shrink-0">{e.label}</span>
                            <time className="ml-auto shrink-0">
                              {new Date(e.time).toLocaleString(isEn ? 'en-US' : 'zh-CN', {
                                month: 'numeric',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </time>
                          </div>
                          <div className="mt-1 truncate">{e.title}</div>
                          {e.reason && (
                            <div className="mt-1 truncate text-xs text-amber-700">{e.reason}</div>
                          )}
                        </div>
                        <ArrowUpRight size={15} className="text-neutral-400" />
                      </button>
                      {e.kind === 'attention' && (
                        <div className="mb-1 flex flex-wrap items-center justify-end gap-3 border-b border-neutral-100 px-3 pb-2 text-xs text-neutral-500">
                          {e.time > 0 && !e.quota && (
                            <span className="mr-auto">
                              {Math.max(0, Math.floor((now - e.time) / 60000))}{' '}
                              {tr('min since update', '分钟前更新')}
                            </span>
                          )}
                          <button onClick={() => snooze(e.key)}>
                            {deferred[e.key] > now
                              ? tr('Unsnooze', '取消稍后提醒')
                              : tr('Snooze 15m', '15 分钟后提醒')}
                          </button>
                          {e.op && (
                            <button className="text-blue-700" disabled={busy} onClick={() => act(e)}>
                              {e.op === 'approve'
                                ? tr('Approve', '批准执行')
                                : tr('Check & retry', '核对并重试')}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                  {!shown.length && (
                    <div className="grid justify-items-center gap-3 py-12 text-sm text-neutral-500">
                      <Activity size={20} />
                      {tr('No recent activity', '暂无相关动态')}
                    </div>
                  )}
                </>
              )}
            </section>
          </div>
        </dialog>,
        document.body,
      )}
    </>
  );
}

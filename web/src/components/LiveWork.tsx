import { attentionLabel, goalStatus } from './GoalSummary';
import { useState, useEffect } from 'react';
import type { Room } from '../types';
import { ChevronDown, ChevronRight, Activity } from 'lucide-react';
import { goTo, taskDisplay, elapsed } from './TeamProgress';

export function LiveWork({ team }: { team: NonNullable<Room['team']> }) {
  const [expanded, setExpanded] = useState(false);
  const [now, clock] = useState(Date.now);
  useEffect(() => {
    if (!expanded) return;
    clock(Date.now());
    const timer = setInterval(() => clock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expanded]);
  const items = team.tasks.filter((t) => !['done', 'cancelled'].includes(t.phase));
  const main =
    items.find((t) => t.phase === 'approval' || t.phase === 'blocked') ??
    items.find((t) => t.run) ??
    items.find((t) => t.offered) ??
    items[0];
  if (!main) return null;
  const info = taskDisplay(team, main);
  const goals = [...new Set(items.map((t) => t.goal))];
  const next = (t: typeof main) => {
    const card = document.getElementById('team-action-' + t.id);
    if (!card) return goTo('progress', t.id);
    setExpanded(false);
    card.scrollIntoView({ block: 'nearest' });
    card.focus({ preventScroll: true });
  };
  return (
    <section className="live-work" aria-label="实时执行">
      <div className="flex items-center gap-2">
        <button
          className="flex min-w-0 flex-1 items-center gap-2"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <Activity size={15} />
          <b className="shrink-0">
            {main.question || main.phase === 'approval' ? attentionLabel(main) : info.label}
          </b>
          <span className="truncate">{main.title}</span>
          <span className="shrink-0 text-neutral-500">
            {goals.length} 个目标 · {items.length} 项
          </span>
          <ChevronDown size={14} style={{ transform: expanded ? 'rotate(180deg)' : undefined }} />
        </button>
        <button className="flex shrink-0 items-center gap-1" onClick={() => next(main)}>
          {info.owner ? info.owner + ' · ' : ''}
          {main.question || main.proposal || (main.finalGate && main.phase === 'approval')
            ? '去处理'
            : '查看进展'}
          <ChevronRight size={14} />
        </button>
      </div>
      {expanded && (
        <div className="max-h-[28vh] overflow-auto">
          {goals.map((goal) => {
            const { root, pending, attention, total, done, used } = goalStatus(team, goal);
            return (
              <div key={goal} className="mt-2 border-t border-current/10 pt-2">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="min-w-0 flex-1 truncate">{root.title}</strong>
                  {attention.length > 0 && (
                    <button className="text-amber-700" onClick={() => next(attention[0])}>
                      待处理 {attention.length}
                    </button>
                  )}
                  {!!total && (
                    <span>
                      已交付 {done}/{total}
                    </span>
                  )}
                  <span className="tabular-nums">
                    执行 {used}
                    {root.guided && team.teamLimit ? '/' + team.teamLimit : ''} 次
                  </span>
                </div>
                {!!total && (
                  <progress
                    aria-label={root.title + '交付进度'}
                    className="mt-1 h-1 w-full accent-blue-600"
                    value={done}
                    max={total}
                  />
                )}
                {pending.map((t) => {
                  const { owner, label } = taskDisplay(team, t);
                  const r = team.runs.find((r) => r.id === t.run);
                  const stage = r
                    ? r.first
                      ? '已反馈'
                      : '等待首次反馈'
                    : t.received
                      ? '已取件'
                      : t.offered
                        ? '已派发'
                        : '';
                  return (
                    <button key={t.id} className="live-line" onClick={() => next(t)}>
                      <span className="flex items-center gap-2">
                        <b>{t.phase === 'approval' || t.question ? attentionLabel(t) : label}</b>
                        {owner}
                        <span className="truncate">{t.title}</span>
                        <time className="ml-auto shrink-0 text-neutral-500">
                          {stage && stage + ' · '}
                          {elapsed(r?.started ?? t.offeredAt ?? t.created, now)}
                        </time>
                      </span>
                      <span className="block truncate text-neutral-500">
                        {t.question?.text ||
                          t.stop ||
                          r?.checkpoint ||
                          (t.helpId ? '正在向队友求助' : t.recovery ? '已接续上一次断点' : '')}
                        {t.stop === '已达到本目标的执行上限' && ' · 可在顶部「协作」调整上限'}
                        {t.stop === '等待独立验收人' && ' · 请选择执行人以外的成员'}
                        {t.phase === 'waiting' &&
                          !t.stop &&
                          !t.helpId &&
                          '等待 ' +
                            t.requires
                              .map((id) => team.tasks.find((x) => x.id === id))
                              .filter((x) => x && x.phase !== 'done')
                              .map((x) => x?.title)
                              .join('、')}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

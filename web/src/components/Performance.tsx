import { useMemo } from 'react';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import { metrics, remaining, memberKey } from './agentMetrics';

export function Performance() {
  const { tr } = useI18n();
  const agents = useWorkspaceStore((s) => s.agents);
  const rooms = useWorkspaceStore((s) => s.rooms);
  const quotas = useWorkspaceStore((s) => s.liveUsage);
  const stats = useMemo(() => metrics(rooms, agents), [rooms, agents]);
  const roster = new Map(agents.map((a) => [memberKey(a), a]));
  const pct = (n: number, d: number) => (d ? Math.round((100 * n) / d) + '%' : '—');
  return (
    <div className="p-3 text-xs">
      <p className="mb-3 text-neutral-500">
        {tr(
          'Team execution runs across projects, grouped by name and client. Planning and cancellations excluded.',
          '按名称与客户端汇总跨项目团队执行记录，不含规划和已取消项。',
        )}
      </p>
      {Array.from(roster).map(([key, a]) => {
        const row = stats.get(key),
          left = remaining(a, quotas);
        return (
          <details key={key} className="border-b border-neutral-200 py-3">
            <summary className="flex cursor-pointer flex-wrap items-center gap-2">
              <b>{a.name}</b>
              <span className="text-neutral-500">{a.clientType}</span>
              <span className="ml-auto">
                {row?.success ?? 0} {tr('completed', '项完成')}
              </span>
              {left != null && (
                <span className={left <= 15 ? 'text-amber-700' : 'text-neutral-500'}>
                  {left}% {tr('left', '剩余')}
                </span>
              )}
            </summary>
            {row ? (
              <div className="mt-3 grid grid-cols-2 gap-2">
                <span>
                  {tr('Submitted runs', '执行提交率')}　{pct(row.submitted, row.done)} ({row.submitted}/
                  {row.done})
                </span>
                <span>
                  {tr('First-pass reviews', '首次通过率')}　{pct(row.first, row.reviewed)} ({row.first}/
                  {row.reviewed})
                </span>
                <span>
                  {tr('Mean run time', '平均执行时长')}　
                  {row.done ? Math.round(row.ms / row.done / 1000) + tr(' s', ' 秒') : '—'}
                </span>
                <span>
                  {tr('Returned revisions', '退回版本')}　{row.rework}
                </span>
                <span>
                  {tr('Interrupted runs', '中断次数')}　{row.interrupted}
                </span>
                <span>
                  {tr('Code tasks done', '完成代码任务')}　{row.code}
                </span>
              </div>
            ) : (
              <p className="mt-2 text-neutral-500">
                {tr('No completed execution attempts.', '暂无已结束的执行记录。')}
              </p>
            )}
            {a.skills?.length > 0 && <p className="mt-2 text-neutral-500">{a.skills.join(' · ')}</p>}
          </details>
        );
      })}
      {!roster.size && <p>{tr('Add a member to get started.', '请先添加成员。')}</p>}
    </div>
  );
}

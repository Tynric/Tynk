import { useState } from 'react';
import type { Task } from '../../../v2/hub-core/model.js';
import { useI18n } from '../i18n';

type Props = {
  task: Task;
  tasks: Task[];
  disabled: boolean;
  submit: (body: object) => Promise<void>;
};

export function DependencyActions({ task, tasks, disabled, submit }: Props) {
  const { tr } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const impacted = new Set([task.id]);
  // The scheduler only accepts dependencies pointing to earlier steps.
  for (const t of tasks)
    if (t.phase === 'waiting' && t.requires.some((id) => impacted.has(id))) impacted.add(t.id);
  const children = tasks.filter((candidate) => candidate.id !== task.id && impacted.has(candidate.id));
  const removed = tasks.filter((t) => t.phase === 'cancelled' && task.requires.includes(t.id));
  const options = tasks
    .slice(0, tasks.indexOf(task))
    .filter(
      (t) =>
        t.goal === task.goal &&
        t.kind !== 'plan' &&
        t.phase !== 'cancelled' &&
        !task.requires.includes(t.id),
    );
  const cancel = (cascade: boolean) => {
    setConfirming(false);
    void submit({ op: 'cancel', task: task.id, cascade });
  };
  return (
    <>
      {task.phase === 'waiting' &&
        removed.map((old) => (
          <div className="co-dependency" key={old.id}>
            <b>
              {tr('Cancelled prerequisite', '前置已取消')} · {old.title}
            </b>
            {options.length > 0 && (
              <select
                disabled={disabled}
                className="co-mini-select"
                value=""
                aria-label={tr('Replace prerequisite', '替换前置任务')}
                onChange={(e) => {
                  const replacement = e.target.value;
                  const target = options.find((candidate) => candidate.id === replacement);
                  if (
                    target &&
                    confirm(
                      tr('Replace prerequisite?', '替换前置任务？') +
                        '\n' +
                        old.title +
                        ' → ' +
                        target.title,
                    )
                  )
                    void submit({
                      op: 'resolve_dependency',
                      task: task.id,
                      dependency: old.id,
                      replacement,
                    });
                }}
              >
                <option value="" disabled>
                  {tr('Replace with…', '替换为…')}
                </option>
                {options.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              className="co-chip-btn"
              disabled={disabled}
              onClick={() => {
                if (
                  confirm(
                    tr(
                      'Remove this prerequisite? The task may start immediately.',
                      '免除此项前置要求？任务可能立即开始。',
                    ) +
                      '\n' +
                      old.title,
                  )
                )
                  void submit({
                    op: 'resolve_dependency',
                    task: task.id,
                    dependency: old.id,
                    waive: true,
                  });
              }}
            >
              {tr('Waive prerequisite', '免除此项前置')}
            </button>
          </div>
        ))}
      {confirming ? (
        <div className="co-dependency">
          <b>{tr('Cancel this task?', '确定取消此任务？')}</b>
          {children.length > 0 && (
            <span>
              {tr('These steps will wait for a new prerequisite', '以下任务将等待重新指定前置工作')} ·{' '}
              {children.map((c) => c.title).join(' / ')}
            </span>
          )}
          <button type="button" className="co-chip-btn" onClick={() => setConfirming(false)}>
            {tr('Keep task', '保留任务')}
          </button>
          <button
            type="button"
            disabled={disabled}
            className="co-chip-btn danger"
            onClick={() => cancel(false)}
          >
            {tr('Cancel this task only', '仅取消此任务')}
          </button>
          {children.length > 0 && (
            <button
              type="button"
              disabled={disabled}
              className="co-chip-btn danger"
              onClick={() => cancel(true)}
            >
              {tr('Cancel with dependants', '连同下游取消')} · {impacted.size}
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          className="co-chip-btn danger"
          onClick={() => setConfirming(true)}
        >
          {tr('Cancel task', '取消任务')}
        </button>
      )}
    </>
  );
}

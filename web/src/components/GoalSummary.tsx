import { useState } from 'react';
import { Clipboard, Check, Download } from 'lucide-react';
import type { Room } from '../types';

type Team = NonNullable<Room['team']>;
type Item = Team['tasks'][number];

export function goalStatus(team: Team, goal: string) {
  const tasks = team.tasks.filter((t) => t.goal === goal);
  const ids = new Set(tasks.map((t) => t.id));
  const root = tasks.find((t) => t.id === goal) ?? tasks[0];
  const gate = tasks.find((t) => t.finalGate);
  const items = tasks.filter((t) => !t.finalGate && t.kind !== 'plan' && !t.helpFor);
  const deliverables = items.filter((t) => t.phase !== 'cancelled');
  const done = deliverables.filter((t) => t.phase === 'done').length;
  const runs = team.runs.filter((r) => ids.has(r.task));
  const used = runs.filter((r) => r.step !== 'integrate').length;
  const pending = tasks.filter((t) => !['done', 'cancelled'].includes(t.phase));
  const attention = pending.filter(
    (t) => t.question || t.phase === 'approval' || t.phase === 'blocked' || (!t.run && t.stop),
  );
  return { root, gate, items, total: deliverables.length, done, used, runs, pending, attention };
}

export function attentionLabel(t: Item) {
  if (t.question) return '等待决策';
  if (t.phase === 'approval') return t.finalGate ? '整体验收' : t.proposal ? '审批计划' : '等待批准';
  if (t.stop && !t.run) return t.stop;
  if (t.helpId) return '等待队友答复';
  return '';
}

export function GoalReport({ team, goal }: { team: Team; goal: string }) {
  const [copy, setCopy] = useState('');
  const { root, gate, items, done, total, used, runs } = goalStatus(team, goal);
  if (!root || !items.length) return null;
  const who = (id?: string) => team.agents.find((a) => a.id === id)?.name ?? '未指定';
  const report = () => {
    const lines = [
      root.title,
      '目标要求',
      root.criteria,
      '',
      '交付进度 ' +
        done +
        '/' +
        total +
        ' · 执行 ' +
        used +
        ' 次 · 写回尝试 ' +
        runs.filter((r) => r.step === 'integrate').length +
        ' 次',
      '整体验收 · ' +
        (gate?.phase === 'done'
          ? gate.result || '已通过'
          : gate?.phase === 'cancelled'
            ? '已取消'
            : '尚未通过'),
    ];
    for (const [i, t] of items.entries()) {
      lines.push(
        '',
        i +
          1 +
          '. ' +
          t.title +
          ' · ' +
          (t.phase === 'done' ? '已完成' : t.phase === 'cancelled' ? '已取消' : '未完成') +
          ' · ' +
          who(t.worker),
        '验收条件 · ' + t.criteria,
      );
      if(t.source) lines.push('原会审 · '+t.source.request)
      if(t.contributors?.length) lines.push('修改成员 · '+t.contributors.map(who).join('、'))
      if(t.verification) lines.push('验证范围 · '+t.verification)
      if(t.stale) lines.push('版本已变更 · 等待复验')
      for(const [file,version] of Object.entries(t.files??{})) lines.push(file+' · '+version.slice(0,12))
      for(const prev of t.history??[]) lines.push('历史版本 '+prev.revision+' · '+(prev.evidence||'未验证'))
      if (t.result) lines.push('交付结果', t.result);
      if (t.evidence) lines.push('验证依据', t.evidence);
      for (const r of t.reviews)
        lines.push(
          '第 ' + r.version + ' 版 · ' + who(r.by) + ' · ' + (r.pass ? '通过' : '退回') + ' · ' + r.note,
        );
      if (t.stop) lines.push('待处理 · ' + t.stop);
    }
    return lines.join('\n');
  };
  function download() {
    const url = URL.createObjectURL(new Blob([report()], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = '交付报告-' + goal.replace(/[^a-z0-9-]/gi, '').slice(0, 16) + '.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  return (
    <div className="my-2 flex flex-wrap items-center gap-3 text-xs">
      <span className="tabular-nums">
        已交付 {done}/{total} · 执行 {used} 次
      </span>
      <button
        type="button"
        className="inline-flex items-center gap-1 text-blue-600"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(report());
            setCopy('已复制');
          } catch {
            setCopy('复制失败，请下载');
          }
        }}
      >
        {copy === '已复制' ? <Check size={13} /> : <Clipboard size={13} />}
        {copy || '复制报告'}
      </button>
      <button type="button" className="inline-flex items-center gap-1 text-blue-600" onClick={download}>
        <Download size={13} />
        下载交付报告
      </button>
    </div>
  );
}

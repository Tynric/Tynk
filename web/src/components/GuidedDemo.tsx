import { useId, useState } from 'react';
import { ArrowRight, CheckCircle2, ChevronLeft, CircleX, PlayCircle, RotateCcw, X } from 'lucide-react';
import { useI18n } from '../i18n';

// A local walkthrough only. It must not create a project, call an agent or save a result.
export function GuidedDemo() {
  const { tr } = useI18n();
  const [step, setStep] = useState<number | null>(null);
  const heading = useId();
  const goal = tr('Export a public chat as Markdown', '将公开对话导出为 Markdown');
  const stages = [
    {
      label: tr('Goal', '目标'),
      owner: tr('You', '你'),
      text: tr(
        'Keep the message order and exclude private replies. Both checks must pass.',
        '保留消息顺序，排除私聊回复。两项检查都要通过。',
      ),
      next: tr('Split work', '拆解任务'),
    },
    {
      label: tr('Plan', '拆解'),
      owner: tr('Coordinator', '统筹'),
      text: tr(
        'Lin will build the exporter. Kai will prepare a separate test conversation with three public messages and one private reply.',
        '小林负责导出功能，小凯准备独立测试对话，含三条公开消息和一条私聊回复。',
      ),
      next: tr('Start both tasks', '并行执行'),
    },
    {
      label: tr('In parallel', '并行执行'),
      owner: tr('Lin + Kai', '小林和小凯'),
      text: tr(
        'Lin submitted the first export. Kai finished a test case that expects exactly three messages, in order.',
        '小林提交了第一版导出结果。小凯已准备好测试用例，预期按顺序导出三条消息。',
      ),
      next: tr('Run independent review', '交给小凯复核'),
    },
    {
      label: tr('Review failed', '复核未通过'),
      owner: tr('Kai · Reviewer', '小凯 · 复核人'),
      text: tr(
        'Four messages were exported. A private reply was included. Return the export task to Lin with this finding.',
        '导出了四条消息，包含一条私聊回复。将这条复核意见交给小林返工。',
      ),
      next: tr('Request changes', '退回返工'),
    },
    {
      label: tr('Rework', '返工'),
      owner: tr('Lin · Author', '小林 · 执行人'),
      text: tr(
        'Lin excluded private replies and resubmitted the export. Kai will repeat the original checks.',
        '小林排除了私聊回复并重新提交。小凯将按原标准再次复核。',
      ),
      next: tr('Review again', '再次复核'),
    },
    {
      label: tr('Ready to accept', '等待验收'),
      owner: tr('Kai · Reviewer', '小凯 · 复核人'),
      text: tr(
        'Three public messages in the original order. The private reply is absent. Both checks passed.',
        '三条公开消息顺序正确，未包含私聊。两项检查均已通过。',
      ),
      next: tr('Accept result', '验收通过'),
    },
    {
      label: tr('Complete', '演练完成'),
      owner: tr('You', '你'),
      text: tr(
        'The team met your criteria. In a real project, open Overview to inspect results and review notes.',
        '团队已通过验收。实际项目可在「总控」查看成果和复核记录。',
      ),
      next: tr('Finish demo', '结束演练'),
    },
  ];
  if (step === null)
    return (
      <button
        type="button"
        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
        onClick={() => setStep(0)}
      >
        <PlayCircle size={14} />
        {tr('Try a team demo', '体验团队协作演练')}
      </button>
    );
  const item = stages[step];
  const complete = step === stages.length - 1;
  const checks = [tr('Message order', '消息顺序'), tr('No private replies', '排除私聊')];
  return (
    <section
      aria-labelledby={heading}
      className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3.5 text-xs"
    >
      <header className="flex flex-wrap items-center gap-2">
        <strong className="rounded-md bg-blue-50 px-2 py-1 text-[11px] text-blue-700">
          {tr('Demo', '演示')}
        </strong>
        <span className="text-[11px] text-slate-500">
          {tr('No model calls or project changes', '不调用模型，不更改项目')}
        </span>
        <button
          type="button"
          className="ml-auto p-1"
          aria-label={tr('Close demo', '退出演示')}
          onClick={() => setStep(null)}
        >
          <X size={15} />
        </button>
      </header>
      <h3 id={heading} className="font-semibold text-slate-900">
        {goal}
      </h3>
      <div className="flex gap-1" aria-hidden="true">
        {stages.map((stage, i) => (
          <span
            key={stage.label}
            className={'h-1 flex-1 rounded-full ' + (i <= step ? 'bg-blue-600' : 'bg-slate-200')}
          />
        ))}
      </div>
      <div aria-live="polite" aria-atomic="true" className="space-y-2 leading-relaxed">
        <div className="flex flex-wrap items-center gap-2">
          <span className="tabular-nums text-slate-500">
            {step + 1} / {stages.length}
          </span>
          <b className="text-slate-800">{item.label}</b>
          <span className="text-slate-500">{item.owner}</span>
        </div>
        <p className="text-slate-700">{item.text}</p>
        {(step === 3 || step >= 5) && (
          <div className="flex flex-wrap gap-3">
            {checks.map((check, i) => {
              const failed = step === 3 && i === 1;
              return (
                <span
                  key={check}
                  className={
                    'inline-flex items-center gap-1 ' + (failed ? 'text-rose-700' : 'text-emerald-700')
                  }
                >
                  {failed ? <CircleX size={14} /> : <CheckCircle2 size={14} />}
                  {check} · {failed ? tr('Failed', '未通过') : tr('Passed', '通过')}
                </span>
              );
            })}
          </div>
        )}
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          className="inline-flex items-center gap-1 text-slate-600 disabled:opacity-40"
          disabled={step === 0}
          onClick={() => setStep(complete ? 0 : step - 1)}
        >
          {complete ? <RotateCcw size={13} /> : <ChevronLeft size={13} />}
          {complete ? tr('Restart', '重新演练') : tr('Back', '上一步')}
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-white"
          onClick={() => setStep(complete ? null : step + 1)}
        >
          {item.next}
          <ArrowRight size={13} />
        </button>
      </footer>
    </section>
  );
}

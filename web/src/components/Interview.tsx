import { useState, useRef, useEffect } from 'react';
import { Check, ChevronLeft, Sparkles, ArrowRight } from 'lucide-react';
import { runQuick, useQuick, ENGINE_LABELS, type Question, type Skill } from './quick';
import { EnginePicker, resolveAutoEngine } from './QuickPanels';
import { useWorkspaceStore } from '../store';
import type { Room } from '../types';

function prompts(text: string): Question[] {
  const q = (question: string, choices: string[], multi = false) => ({ question, choices, multi });
  const parts: Question[] = [];
  if (/界面|UI|交互|导航|客户端|页面/i.test(text))
    parts.push(
      q(
        '现在最影响使用的是哪些地方？',
        ['操作步骤太多', '信息层级不清', '滚动或切换卡顿', '布局不适合小屏'],
        true,
      ),
    );
  if (/性能|慢|延迟|卡顿|提速/.test(text))
    parts.push(
      q(
        '希望优先缩短哪一段等待？',
        ['发送到接单', '接单到首次反馈', '整项任务完成', '界面加载和切换'],
        true,
      ),
    );
  if (/agent|智能体|团队|协作/i.test(text))
    parts.push(q('成员如何分工更合适？', ['按能力自由协作', '指定一位统筹', '不同阶段自动切换']));
  if (/机械|零件|设备|模型|加工|装配|solidworks/i.test(text))
    parts.push(
      q('有哪些必须满足的工程条件？', ['尺寸与接口', '材料和工艺', '负载及精度', '成本与交期'], true),
    );
  if (/论文|调研|报告|文献|研究/.test(text))
    parts.push(
      q(
        '这次需要怎样的证据和成果？',
        ['有出处的结论摘要', '对比分析与建议', '可复现的数据和方法', '完整文稿'],
        true,
      ),
    );
  if (!parts.length)
    parts.push(q('这个需求主要给谁使用？', ['我自己', '团队成员', '外部客户', '不同角色都需要'], true));
  return [
    ...parts.slice(0, 2),
    q('这一轮希望做到什么程度？', ['先给方案，确认后再实施', '完成一条可用流程', '直接完成并验证交付']),
    q(
      '有哪些边界需要提前说明？',
      ['保留现有功能和数据', '不增加付费调用', '需要独立部署', '优先兼容移动端'],
      true,
    ),
  ];
}
export function parseQuestions(text: string): Question[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [question, ...choices] = l
        .replace(/^\*\s*/, '')
        .split('|')
        .map((s) => s.trim());
      return { question, choices: choices.filter(Boolean), multi: l.startsWith('*') };
    });
}
type Answer = { selected: string[]; note: string };
const empty: Answer = { selected: [], note: '' };
export function Interview({
  room,
  initial,
  skill,
  apply,
}: {
  room: Room;
  initial: string;
  skill?: Skill;
  apply: (v: string) => void;
}) {
  const [text, setText] = useState(initial);
  const [items, setItems] = useState<Question[]>([]);
  const [pos, jump] = useState(-1);
  const [answers, save] = useState<Record<number, Answer>>({});
  const [error, fail] = useState('');
  const [busy, lock] = useState(false);
  const engine = useQuick((s) => s.assistantEngine);
  const installed = useWorkspaceStore((s) => s.health.installedClis);
  const activeEngine = engine === 'auto' ? resolveAutoEngine(installed) : engine;
  const activeLabel = activeEngine ? ENGINE_LABELS[activeEngine] : '本机 AI';
  const ref = useRef<AbortController | null>(null);
  useEffect(() => () => ref.current?.abort(), []);
  const current = items[pos],
    a = answers[pos] ?? empty;
  const set = (v: Answer) => save((old) => ({ ...old, [pos]: v }));
  const answer = (i: number) =>
    [...(answers[i]?.selected ?? []), answers[i]?.note.trim()].filter(Boolean).join('、');
  const brief = [
    text.trim(),
    ...items.flatMap((q, i) => (answer(i) ? [q.question + ' ' + answer(i)] : [])),
    skill?.content,
  ]
    .filter(Boolean)
    .join('\n\n');
  const follow = items.length > 0;
  const generated = async (ai: boolean) => {
    fail('');
    const controller = new AbortController();
    ref.current = controller;
    lock(true);
    try {
      const next = ai
        ? (await runQuick(room, { op: 'ask', text: brief, engine }, controller.signal)).questions
        : skill?.questions
          ? parseQuestions(skill.questions)
          : prompts(text);
      const unused = next.filter((q) => !items.some((old) => old.question === q.question));
      if (!unused.length) throw Error('没有新的问题，可直接整理需求。');
      setItems((list) => [...list, ...unused]);
      jump(items.length);
    } catch (e) {
      if (!controller.signal.aborted) fail((e as Error).message);
    } finally {
      lock(false);
    }
  };
  return (
    <div className="ask-flow">
      {pos < 0 ? (
        <>
          <label>先说说你想做什么</label>
          <textarea
            autoFocus
            rows={4}
            aria-label="初步需求"
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            placeholder="例如，改进团队协作，让项目不用我一直盯着。"
          />
          <p>
            {skill ? '按 /' + skill.id + ' 的问题逐项确认。' : '本地模板提问（0 额度）会根据关键词出题，也可切换任意本机 CLI 智能追问，或直接让群内成员先澄清。'}
          </p>
          {!skill && <EnginePicker disabled={busy} />}
        </>
      ) : current ? (
        <>
          <div className="ask-meter">
            {items.map((q, i) => (
              <button
                key={i}
                aria-label={'第 ' + (i + 1) + ' 题'}
                title={q.question}
                data-done={!!answer(i)}
                aria-current={i === pos}
                onClick={() => jump(i)}
              />
            ))}
          </div>
          <p>
            第 {pos + 1} / {items.length} 题　{current.multi ? '可多选' : '单选或自由填写'}
          </p>
          <h3>{current.question}</h3>
          {current.choices.map((c, i) => (
            <button
              className="ask-choice"
              key={i}
              aria-pressed={a.selected.includes(c)}
              onClick={() => {
                const selected = a.selected.includes(c)
                  ? a.selected.filter((v) => v !== c)
                  : current.multi
                    ? [...a.selected, c]
                    : [c];
                set({ ...a, selected });
              }}
            >
              <span>{a.selected.includes(c) ? <Check size={14} /> : i + 1}</span>
              {c}
              {i === 0 && current.reason && <small>建议</small>}
            </button>
          ))}
          {current.reason && <p>{current.reason}</p>}
          <textarea
            key={pos}
            rows={2}
            aria-label="自由补充"
            placeholder="或用自己的话回答，也可以补充细节…"
            value={a.note}
            onChange={(e) => set({ ...a, note: e.target.value })}
          />
        </>
      ) : (
        <>
          <label>确认需求摘要</label>
          <pre>{brief}</pre>
          <p>可以返回修改，继续追问，或填入原输入框发给团队。</p>
          <EnginePicker disabled={busy} />
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {busy ? (
        <footer>
          <button onClick={() => ref.current?.abort()}>取消等待</button>
          <small>正在准备问题…</small>
        </footer>
      ) : (
        <footer>
          {pos >= 0 && (
            <button
              onClick={() => {
                fail('');
                if (pos === 0) {
                  setItems([]);
                  save({});
                }
                jump(pos - 1);
              }}
            >
              <ChevronLeft size={14} />
              上一步
            </button>
          )}
          {pos < 0 && !skill && (
            <button
              title="0 额度：生成澄清指令填入草稿，直接让房间成员在群里先问清楚再开工"
              disabled={!text.trim()}
              onClick={() =>
                apply(
                  `请先不要直接动手，针对以下需求先向我提出 3–5 个最关键的澄清问题（给出推荐选项），等我确认后再制定方案或执行：\n\n${text.trim()}`,
                )
              }
            >
              交给群成员先问
            </button>
          )}
          {!current && items.length < 14 && (!skill || follow) && (
            <button
              title={`把当前需求和已填答案交给 ${activeLabel}，使用对应客户端额度`}
              disabled={!text.trim() || room.cliPermission === 'disabled' || room.paused}
              onClick={() => generated(true)}
            >
              <Sparkles size={14} />
              {follow ? `${activeLabel} 再追问` : `${activeLabel} 智能提问`}
            </button>
          )}
          {pos < 0 ? (
            <button className="qp-primary" disabled={!text.trim()} onClick={() => generated(false)}>
              {skill ? '开始提问' : '本地模板提问（0 额度）'}
            </button>
          ) : current ? (
            <button className="qp-primary" onClick={() => jump(pos + 1)}>
              {!answer(pos) ? '跳过' : pos + 1 === items.length ? '整理需求' : '下一题'}
              <ArrowRight size={15} />
            </button>
          ) : (
            <button className="qp-primary" onClick={() => apply(brief)}>
              填入草稿
            </button>
          )}
        </footer>
      )}
      {!current && !busy && (!skill || follow) && (
        <p className="qp-fine">
          选择 AI 提问会将需求{follow ? '和已填内容' : ''}发给所选引擎（当前：{activeLabel}），本地模板和交给群成员均不额外消耗独立会话额度。
        </p>
      )}
    </div>
  );
}

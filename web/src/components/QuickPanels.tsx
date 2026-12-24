import { useState, useEffect, useRef } from 'react';
import { quotaFor } from './agentMetrics';
import { localizeQuotaNote } from '../i18n';
import { RefreshCw } from 'lucide-react';
import { useWorkspaceStore } from '../store';
import type { Room } from '../types';
import {
  runQuick,
  visibleMessages,
  useQuick,
  saveQuick,
  ENGINE_ORDER,
  ENGINE_LABELS,
  type AssistantEngine,
  type ConcreteEngine,
  type Snapshot,
} from './quick';
import { CLIENT_META } from './AgentBadge';

export function resolveAutoEngine(
  installed?: Partial<Record<ConcreteEngine, string | boolean | null>>,
): ConcreteEngine | null {
  for (const name of ENGINE_ORDER) {
    if (installed?.[name]) return name;
  }
  return null;
}

export function EnginePicker({ disabled = false }: { disabled?: boolean }) {
  const engine = useQuick((s) => s.assistantEngine);
  const installed = useWorkspaceStore((s) => s.health.installedClis);
  const available = ENGINE_ORDER.filter((k) => installed?.[k]);
  const autoTarget = resolveAutoEngine(installed);
  return (
    <div className="qp-engine">
      <span>执行引擎</span>
      <select
        aria-label="选择执行引擎"
        disabled={disabled}
        value={engine}
        onChange={(e) => saveQuick({ assistantEngine: e.target.value as AssistantEngine })}
      >
        <option value="auto">
          {autoTarget ? `自动（当前：${ENGINE_LABELS[autoTarget]}）` : ENGINE_LABELS.auto}
        </option>
        {ENGINE_ORDER.map((k) => (
          <option key={k} value={k} disabled={available.length > 0 && !installed?.[k]}>
            {ENGINE_LABELS[k]}
            {installed && !installed[k] ? '（未安装）' : ''}
          </option>
        ))}
      </select>
    </div>
  );
}

export function SnapshotPage({ id }: { id: string }) {
  const [data, load] = useState<Snapshot>();
  const [error, fail] = useState('');
  useEffect(() => {
    fetch('/api/chat-snapshots/' + encodeURIComponent(id))
      .then(async (r) => {
        if (!r.ok) throw Error();
        load(await r.json());
      })
      .catch(() => fail('链接无效、已撤销或当前账号不可访问。'));
  }, [id]);
  return (
    <div className="share-page">
      <article>
        <small>Tynk　/　只读快照</small>
        <h1>{data?.title ?? (error || '正在加载…')}</h1>
        {data && (
          <>
            <time>
              {new Date(data.at).toLocaleString()}　·　{data.messages.length} 条公开消息
            </time>
            {data.messages.map((m, i) => (
              <section key={i}>
                <b>{m.name}</b>　<time>{new Date(m.at).toLocaleString()}</time>
                <p>{m.text}</p>
              </section>
            ))}
          </>
        )}
      </article>
    </div>
  );
}

type SideEntry = { role: 'user' | 'assistant'; text: string; label?: string };
type SideSession = {
  lastAuto?: ConcreteEngine;
  histories: Partial<Record<ConcreteEngine, SideEntry[]>>;
};
const sessions = new Map<string, SideSession>();
export function QuickPanel({
  room,
  sideScope,
  op,
  initial,
  apply,
  close,
}: {
  room: Room;
  sideScope: string;
  op: string;
  initial: string;
  apply: (s: string) => void;
  close: () => void;
}) {
  const messages = useWorkspaceStore((s) => s.messages);
  const agents = useWorkspaceStore((s) => s.agents).filter((a) => a.roomId === room.id);
  const connected = useWorkspaceStore((s) => s.connected);
  const usage = useWorkspaceStore((s) => s.liveUsage);
  const refresh = useWorkspaceStore((s) => s.refreshLiveUsage);
  const installed = useWorkspaceStore((s) => s.health.installedClis);
  const engine = useQuick((s) => s.assistantEngine);
  const [items] = useState(() => visibleMessages(messages, room.id));
  const [seq] = useState(room.seqCounter);
  const [draft, set] = useState(() => {
    if (op === 'side') return initial;
    if (op !== 'compact') return '';
    if (room.compact?.seq === room.seqCounter) return room.compact.text;
    const marked = items
      .filter((m) => m.tags?.some((t) => ['DECISION', 'RESULT', 'TODO'].includes(t)))
      .slice(-5);
    return [...new Set([...marked, ...items.slice(-5)])]
      .map((m) => m.senderName + ' · ' + m.content.replace(/\s+/g, ' ').slice(0, 180))
      .join('\n');
  });
  const [session, setSession] = useState<SideSession>(() => sessions.get(sideScope) ?? { histories: {} });
  const activeEngine = engine === 'auto'
    ? resolveAutoEngine(installed) ?? (op === 'side' ? session.lastAuto : undefined)
    : engine;
  const conversation = (activeEngine && session.histories[activeEngine]) || [];
  function saveConversation(target: ConcreteEngine, entries: SideEntry[]) {
    const next = {
      lastAuto: engine === 'auto' ? target : session.lastAuto,
      histories: { ...session.histories, [target]: entries },
    };
    sessions.set(sideScope, next);
    setSession(next);
  }
  const [result, display] = useState('');
  const [resultEngine, setResultEngine] = useState<ConcreteEngine | undefined>();
  const [localDiff, setLocalDiff] = useState<{ status: string; stat: string } | null>(null);
  const [reviewer, setReviewer] = useState(() => agents[0]?.name ?? '');
  const [busy, lock] = useState(false);
  const [error, fail] = useState('');
  const [watch, listen] = useState<string[]>([]);
  const request = useRef<AbortController | null>(null);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [conversation, busy]);
  useEffect(() => {
    const controller = new AbortController();
    if (op === 'mcp')
      runQuick(room, { op: 'mcp' }, controller.signal)
        .then((data) => listen(data.watching))
        .catch((e) => {
          if (!controller.signal.aborted) fail(e.message);
        });
    return () => {
      controller.abort();
      request.current?.abort();
    };
  }, []);
  async function run(fields: object = {}, action = op) {
    if (busy) return;
    lock(true);
    fail('');
    const controller = new AbortController();
    request.current = controller;
    try {
      if (action === 'side' && draft.length > 1800) {
        throw Error('侧聊单次最多 1800 字，请缩短输入。');
      }
      const text =
        action === 'side'
          ? [...conversation.slice(-6).map((e) => e.text), draft]
              .map((s, i) => (i % 2 ? '助手' : '用户') + ' · ' + s.slice(0, 1800))
              .join('\n')
          : draft;
      const data = await runQuick(
        room,
        {
          op: action,
          ...(['side', 'compact'].includes(action) ? { text } : {}),
          // Pin auto to the same CLI whose history is included in the request.
          ...(action === 'side' ? { engine: activeEngine ?? 'auto' } : {}),
          ...(action === 'review' ? { engine } : {}),
          ...fields,
          seq,
        },
        controller.signal,
      );
      if (action === 'side') {
        if (controller.signal.aborted) return;
        const target = data.engine ?? activeEngine;
        if (!target) return;
        const next: SideEntry[] = [
          ...conversation,
          { role: 'user', text: draft },
          {
            role: 'assistant',
            text: data.answer,
            label: ENGINE_LABELS[target],
          },
        ];
        saveConversation(target, next);
        set('');
      } else if (action === 'review') {
        display(data.answer);
        setResultEngine(data.engine);
      } else if (action === 'diff') {
        if (data.empty) {
          setLocalDiff(null);
          display('工作区没有待审查的变更。');
          setResultEngine(undefined);
        } else {
          setLocalDiff({ status: data.status ?? '', stat: data.stat ?? '' });
        }
      } else close();
    } catch (e) {
      fail(controller.signal.aborted ? '已取消。' : (e as Error).message);
    } finally {
      lock(false);
    }
  }
  const cmd = (
    <button
      disabled={
        busy ||
        room.paused ||
        room.cliPermission === 'disabled' ||
        (op === 'review' ? !room.workspacePath : !draft.trim())
      }
      className="qp-primary"
      onClick={() => run()}
    >
      {op === 'side'
        ? activeEngine
          ? `发给 ${ENGINE_LABELS[activeEngine]}`
          : '发送'
        : '独立审查'}
    </button>
  );
  function dispatchReviewToMember() {
    const prefix = reviewer ? `@${reviewer} ` : '';
    const summary = [
      `${prefix}请帮我审查当前工作区未提交的代码变更（重点关注潜在 Bug、边界风险与改进建议）：`,
      localDiff?.status ? `变更文件：\n${localDiff.status}` : '',
      localDiff?.stat ? `变更统计：\n${localDiff.stat}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    apply(summary);
  }
  return (
    <div className="qp-content">
      {op === 'mcp' && (
        <>
          <div className="qp-line">
            <b>MCP Hub</b>
            <span>{connected ? '工作台已连接' : '工作台已断开'}</span>
            <code>{location.host}/mcp</code>
          </div>
          <p>显示当前项目的成员状态和巡检监听，不展示密钥。</p>
          {agents.map((a) => (
            <div className="qp-line" key={a.id}>
              <b>{a.name}</b>
              <span>{CLIENT_META[a.clientType]?.label}</span>
              {a.muted
                ? '已静音'
                : watch.includes(a.id)
                  ? '监听中'
                  : a.status === 'offline'
                    ? '离线'
                    : a.status === 'working'
                      ? '执行中'
                      : '在线'}
            </div>
          ))}
          <p>
            本机 CLI　
            {Object.entries(installed ?? {})
              .filter(([, v]) => v)
              .map(([k]) => ({ codex: 'Codex', claude: 'Claude Code', gemini: 'Gemini CLI', qwen: 'Qwen Code', kimi: 'Kimi Code', agy: 'Antigravity', grok: 'Grok', muse: 'Muse CLI' }[k] ?? k))
              .join('、') || '未检测到'}
          </p>
        </>
      )}
      {op === 'usage' && (
        <>
          <p>项目累计用量为估算值。账号剩余额度按各客户端最近一次同步显示。</p>
          {agents.filter(a => a.clientType === 'muse').map(a => {
            const q = quotaFor(a, usage);
            return <div key={a.id} className="qp-line">
              <b>{a.name}</b><span>{((a.inputTokens ?? 0) + (a.outputTokens ?? 0)).toLocaleString()} tokens</span>
              <small>{q?.balance?.remainingTokens != null ? '剩余 '+(q.balance.approximate?'约 ':'')+q.balance.remainingTokens.toLocaleString()+' Tokens' : q?.balance?.usedTokens != null ? '已用 '+q.balance.usedTokens.toLocaleString()+' Tokens' : localizeQuotaNote(q) || '未绑定额度来源'}</small>
            </div>;
          })}
          {[...new Set([...agents.map((a) => a.clientType), ...Object.keys(usage)])].filter(k => !k.startsWith('muse:') && !k.startsWith('muse-cloud:') && (k !== 'muse' || !agents.some(a => a.clientType === 'muse'))).map((k) => {
            const members = agents.filter((a) => a.clientType === k);
            const total = members.reduce((v, a) => v + (a.inputTokens ?? 0) + (a.outputTokens ?? 0), 0);
            return (
              <div key={k} className="qp-line">
                <b>{CLIENT_META[k as keyof typeof CLIENT_META]?.label ?? k}</b>
                <span>{total.toLocaleString()} tokens</span>
                <small>
                  {usage[k]?.windows
                    ?.map((w) => w.label + ' 剩余 ' + Math.round(w.remainingPercent) + '%')
                    .join(' · ') || (k === 'muse' && usage[k] ? localizeQuotaNote(usage[k]) : '未同步额度')}
                </small>
              </div>
            );
          })}
          <footer>
            <button
              disabled={busy}
              onClick={async () => {
                lock(true);
                try {
                  await refresh(true);
                } finally {
                  lock(false);
                }
              }}
            >
              <RefreshCw size={14} />
              刷新额度
            </button>
          </footer>
        </>
      )}
      {op === 'side' && (
        <>
          <p>独立只读侧聊，仅发送这里的内容，不打断主任务。关闭后在本窗口保留。</p>
          <EnginePicker disabled={busy} />
          <div ref={log} className="side-log">
            {conversation.map((entry, i) => (
              <div key={i}>
                <small>{entry.role === 'user' ? '我' : entry.label || '助手'}</small>
                <pre>{entry.text}</pre>
              </div>
            ))}
          </div>
          <textarea
            aria-label="侧聊问题"
            autoFocus
            disabled={busy}
            rows={3}
            maxLength={1800}
            value={draft}
            onChange={(e) => set(e.target.value)}
            placeholder="单独问问，不打断当前任务…"
          />
          <footer>
            {conversation.length > 0 && (
              <>
                <button
                  disabled={busy}
                  onClick={() => {
                    if (activeEngine) saveConversation(activeEngine, []);
                  }}
                >
                  清空
                </button>
                <button onClick={() => apply(conversation.at(-1)!.text)}>引用回答</button>
              </>
            )}
            {cmd}
          </footer>
        </>
      )}
      {op === 'review' && (
        <>
          <p>
            可先本地读取变更摘要（0 额度）直接派给房间成员审查，也可以选用任意本机 CLI 发起独立只读审查。
          </p>
          <pre>{room.workspacePath || '请先在资料夹绑定 Git 项目。'}</pre>
          <EnginePicker disabled={busy} />
          {localDiff && (
            <>
              <pre>{localDiff.stat || localDiff.status}</pre>
              {agents.length > 0 && (
                <div className="qp-engine">
                  <span>派给房间成员</span>
                  <select
                    aria-label="选择审查成员"
                    value={reviewer}
                    onChange={(e) => setReviewer(e.target.value)}
                  >
                    <option value="">群内公开（不指定）</option>
                    {agents.map((a) => (
                      <option key={a.id} value={a.name}>
                        @{a.name}（{CLIENT_META[a.clientType]?.label ?? a.clientType}）
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </>
          )}
          {result && (
            <>
              {resultEngine && <small>由 {ENGINE_LABELS[resultEngine]} 完成审查</small>}
              <pre>{result}</pre>
            </>
          )}
          <footer>
            {localDiff ? (
              <button onClick={dispatchReviewToMember}>填入群聊草稿</button>
            ) : (
              <button disabled={busy || !room.workspacePath} onClick={() => run({}, 'diff')}>
                读取变更（0 额度）
              </button>
            )}
            {result && <button onClick={() => apply(result)}>引用审查结果</button>}
            {cmd}
          </footer>
        </>
      )}
      {op === 'compact' && (
        <>
          <p>
            从 {items.length} 条公开消息中提取近期决策、交付和对话摘录，请编辑后保存。后续本机 CLI
            会用这份摘要代替早期群聊上下文，历史记录保留。
          </p>
          <textarea
            rows={8}
            aria-label="对话摘要"
            maxLength={2400}
            value={draft}
            onChange={(e) => set(e.target.value)}
          />
          <footer>
            {room.compact && (
              <button disabled={busy} onClick={() => run({ text: '' })}>
                停用摘要
              </button>
            )}
            <button disabled={busy || !draft.trim()} className="qp-primary" onClick={() => run()}>
              保存摘要
            </button>
          </footer>
        </>
      )}
      {busy && (
        <footer>
          处理中…{request.current && <button onClick={() => request.current?.abort()}>取消</button>}
        </footer>
      )}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

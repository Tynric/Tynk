import { useEffect, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  FileDiff,
  FolderGit2,
  Play,
  RefreshCw,
  ScrollText,
  ShieldAlert,
  Square,
  Terminal,
  XCircle,
} from 'lucide-react';
import { useI18n } from '../i18n';

interface WorkbenchData {
  roomId: string;
  boundWorktreePath: string;
  isIsolatedWorktree: boolean;
  readOnly: true;
  logs: {
    boundWorktreePath: string;
    entries: Array<{ id: string; at: number; source: string; level: string; text: string }>;
  };
  fileDiff: {
    boundWorktreePath: string;
    isGitRepo: boolean;
    revision?: string;
    empty: boolean;
    files: string[];
    stat: string;
    diff: string;
    error?: string;
  };
  testResults: {
    boundWorktreePath: string;
    results: Array<{
      id: string;
      taskTitle: string;
      command?: string;
      passed: boolean;
      summary: string;
      reviewer?: string;
    }>;
  };
}

interface PendingApproval {
  approvalId: string;
  method: string;
  summary: string;
  status: 'pending' | 'approved' | 'denied' | 'timed_out';
  decidedBy?: string;
}

interface ExecutionSessionView {
  sessionId: string;
  agentName: string;
  clientType: string;
  pid?: number;
  providerSessionId?: string;
  status: string;
  reconnectMode: 'attach_process' | 'resume_provider' | 'history_only';
  outputLineCount: number;
  error?: string;
  pendingApprovals: PendingApproval[];
}

interface CommandRecord {
  id: string;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
}

export function EngineeringWorkbench({ roomId, taskId }: { roomId: string; taskId?: string }) {
  const { tr } = useI18n();
  const [tab, setTab] = useState<'diff' | 'logs' | 'tests' | 'sessions' | 'terminal'>('diff');
  const [data, setData] = useState<WorkbenchData | null>(null);
  const [sessions, setSessions] = useState<ExecutionSessionView[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string>('');
  const [sessionOutput, setSessionOutput] = useState<Array<{ at: number; stream: string; text: string }>>([]);
  const [cmdInput, setCmdInput] = useState('');
  const [cmdBusy, setCmdBusy] = useState(false);
  const [cmdHistory, setCmdHistory] = useState<CommandRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const qs = taskId ? `?taskId=${encodeURIComponent(taskId)}` : '';
      const [wbRes, sessRes, histRes] = await Promise.all([
        fetch(`/api/rooms/${encodeURIComponent(roomId)}/workbench${qs}`),
        fetch(`/api/rooms/${encodeURIComponent(roomId)}/sessions`),
        fetch(`/api/rooms/${encodeURIComponent(roomId)}/workbench/history`),
      ]);
      if (!wbRes.ok) throw new Error(tr('Failed to load workbench', '无法加载工程工作台'));
      const json = (await wbRes.json()) as Partial<WorkbenchData>;
      if (!json || !json.fileDiff || !json.logs || !json.testResults) {
        throw new Error(tr('Workbench data unavailable', '工作台数据暂不可用'));
      }
      setData(json as WorkbenchData);
      if (sessRes.ok) {
        const sJson = await sessRes.json();
        setSessions(Array.isArray(sJson?.sessions) ? sJson.sessions : []);
      }
      if (histRes.ok) {
        const hJson = await histRes.json();
        setCmdHistory(Array.isArray(hJson?.history) ? hJson.history : []);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [roomId, taskId]);

  const loadSessionOutput = async (sessionId: string) => {
    setSelectedSessionId(sessionId);
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/output`);
      if (!res.ok) return;
      const json = await res.json();
      setSessionOutput(Array.isArray(json?.entries) ? json.entries : []);
    } catch {
      // ignore
    }
  };

  const handleApproval = async (sessionId: string, approvalId: string, decision: 'approve' | 'deny') => {
    setError('');
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || tr('Approval failed', '审批操作失败'));
      }
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleStopSession = async (sessionId: string) => {
    setError('');
    try {
      await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: 'POST' });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRunCommand = async () => {
    const command = cmdInput.trim();
    if (!command || cmdBusy) return;
    setCmdBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/workbench/exec`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || tr('Command failed', '命令执行失败'));
      if (json.record) {
        setCmdHistory((prev) => [json.record, ...prev].slice(0, 30));
      }
      setCmdInput('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCmdBusy(false);
    }
  };

  const pendingApprovalCount = sessions.reduce(
    (n, s) => n + s.pendingApprovals.filter((a) => a.status === 'pending').length,
    0,
  );

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-3 text-xs space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-slate-800">
          <FolderGit2 size={14} />
          <span>{tr('Engineering Workbench', '工程工作台')}</span>
          {data?.isIsolatedWorktree && (
            <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] text-emerald-700">
              {tr('Isolated worktree', '独立工作树')}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 hover:bg-slate-50"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          {tr('Refresh', '刷新')}
        </button>
      </div>

      {data?.boundWorktreePath && (
        <div
          className="truncate rounded bg-slate-50 px-2 py-1 font-mono text-[11px] text-slate-600"
          title={data.boundWorktreePath}
        >
          {tr('Bound worktree: ', '绑定工作树：')}
          {data.boundWorktreePath}
        </div>
      )}

      <div className="flex flex-wrap gap-1 border-b border-slate-200 pb-1.5">
        <button
          type="button"
          onClick={() => setTab('diff')}
          className={`inline-flex items-center gap-1 rounded px-2 py-1 ${tab === 'diff' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
        >
          <FileDiff size={12} />
          {tr('File Diff', '文件差异')} ({data?.fileDiff.files.length ?? 0})
        </button>
        <button
          type="button"
          onClick={() => setTab('sessions')}
          className={`inline-flex items-center gap-1 rounded px-2 py-1 ${tab === 'sessions' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
        >
          <Activity size={12} />
          {tr('Sessions', '会话')} ({sessions.length})
          {pendingApprovalCount > 0 && (
            <span className="rounded-full bg-amber-500 px-1.5 text-[10px] text-white">
              {pendingApprovalCount}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setTab('terminal')}
          className={`inline-flex items-center gap-1 rounded px-2 py-1 ${tab === 'terminal' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
        >
          <Terminal size={12} />
          {tr('Terminal', '终端')}
        </button>
        <button
          type="button"
          onClick={() => setTab('logs')}
          className={`inline-flex items-center gap-1 rounded px-2 py-1 ${tab === 'logs' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
        >
          <ScrollText size={12} />
          {tr('Logs', '日志')} ({data?.logs.entries.length ?? 0})
        </button>
        <button
          type="button"
          onClick={() => setTab('tests')}
          className={`inline-flex items-center gap-1 rounded px-2 py-1 ${tab === 'tests' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'}`}
        >
          <CheckCircle2 size={12} />
          {tr('Test Results', '测试结果')} ({data?.testResults.results.length ?? 0})
        </button>
      </div>

      {error && <p role="alert" className="text-red-600">{error}</p>}

      {data && tab === 'diff' && (
        <div className="space-y-1.5">
          {data.fileDiff.error && <p className="text-amber-700">{data.fileDiff.error}</p>}
          {data.fileDiff.empty ? (
            <p className="text-slate-500">
              {tr('No uncommitted or branch changes in this worktree.', '当前工作树暂无文件改动。')}
            </p>
          ) : (
            <>
              <div className="font-mono text-[11px] text-slate-700">{data.fileDiff.files.join(', ')}</div>
              <pre className="max-h-64 overflow-auto rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-100">
                {data.fileDiff.diff || data.fileDiff.stat}
              </pre>
            </>
          )}
        </div>
      )}

      {tab === 'sessions' && (
        <div className="space-y-2">
          {sessions.length === 0 ? (
            <p className="text-slate-500">
              {tr('No active or recent agent sessions in this room.', '当前项目暂无运行中或最近的 Agent 会话。')}
            </p>
          ) : (
            sessions.map((s) => {
              const active = s.status === 'running' || s.status === 'waiting_approval';
              const pending = s.pendingApprovals.filter((a) => a.status === 'pending');
              return (
                <div key={s.sessionId} className="space-y-1.5 rounded border border-slate-200 p-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="font-medium text-slate-800">{s.agentName}</span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                        {s.clientType}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                          s.status === 'waiting_approval'
                            ? 'bg-amber-100 text-amber-800'
                            : active
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {s.status}
                      </span>
                      <span className="font-mono text-[10px] text-slate-500">{s.reconnectMode}</span>
                      {s.pid && <span className="font-mono text-[10px] text-slate-400">pid:{s.pid}</span>}
                    </div>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void loadSessionOutput(s.sessionId)}
                        className="rounded border border-slate-200 px-1.5 py-0.5 text-[11px] hover:bg-slate-50"
                      >
                        {tr('Output', '输出')} ({s.outputLineCount})
                      </button>
                      {active && (
                        <button
                          type="button"
                          onClick={() => void handleStopSession(s.sessionId)}
                          className="inline-flex items-center gap-0.5 rounded border border-red-200 px-1.5 py-0.5 text-[11px] text-red-700 hover:bg-red-50"
                        >
                          <Square size={10} />
                          {tr('Stop', '停止')}
                        </button>
                      )}
                    </div>
                  </div>
                  {pending.map((appr) => (
                    <div
                      key={appr.approvalId}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-300 bg-amber-50 px-2 py-1.5"
                    >
                      <div className="flex items-center gap-1.5 text-amber-900">
                        <ShieldAlert size={13} className="shrink-0" />
                        <span>{appr.summary}</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleApproval(s.sessionId, appr.approvalId, 'approve')}
                          className="rounded bg-emerald-600 px-2 py-0.5 text-[11px] text-white hover:bg-emerald-700"
                        >
                          {tr('Approve', '批准')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleApproval(s.sessionId, appr.approvalId, 'deny')}
                          className="rounded bg-red-600 px-2 py-0.5 text-[11px] text-white hover:bg-red-700"
                        >
                          {tr('Deny', '拒绝')}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })
          )}
          {selectedSessionId && (
            <pre className="max-h-48 overflow-auto rounded bg-slate-950 p-2 font-mono text-[11px] text-slate-100">
              {sessionOutput.length === 0
                ? tr('(No output captured)', '（暂无捕获输出）')
                : sessionOutput.map((e) => e.text).join('')}
            </pre>
          )}
        </div>
      )}

      {tab === 'terminal' && (
        <div className="space-y-2">
          <div className="flex gap-1.5">
            <input
              type="text"
              className="flex-1 rounded border border-slate-300 px-2 py-1 font-mono text-xs"
              placeholder={tr('Run command in bound worktree (e.g. npm test)…', '在绑定工作树中运行命令（如 npm test）…')}
              value={cmdInput}
              disabled={cmdBusy}
              onChange={(e) => setCmdInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRunCommand();
              }}
            />
            <button
              type="button"
              disabled={cmdBusy || !cmdInput.trim()}
              onClick={() => void handleRunCommand()}
              className="inline-flex items-center gap-1 rounded bg-slate-900 px-2.5 py-1 text-white hover:bg-slate-800 disabled:opacity-50"
            >
              <Play size={11} />
              {cmdBusy ? tr('Running…', '执行中…') : tr('Run', '运行')}
            </button>
          </div>
          {cmdHistory.length === 0 ? (
            <p className="text-slate-500">
              {tr('Commands run strictly inside the bound worktree.', '命令仅在当前绑定的工作树目录内执行。')}
            </p>
          ) : (
            <div className="max-h-64 space-y-2 overflow-auto">
              {cmdHistory.map((rec) => (
                <div key={rec.id} className="rounded border border-slate-200 bg-slate-50 p-2 font-mono text-[11px]">
                  <div className="flex items-center justify-between gap-2 text-slate-700">
                    <span className="truncate font-semibold">$ {rec.command}</span>
                    <span className={rec.exitCode === 0 ? 'text-emerald-700' : 'text-red-700'}>
                      exit:{rec.exitCode ?? 'null'} · {rec.durationMs}ms
                      {rec.timedOut ? ` (${tr('timed out', '超时')})` : ''}
                    </span>
                  </div>
                  {(rec.stdout || rec.stderr) && (
                    <pre className="mt-1 max-h-40 overflow-auto rounded bg-slate-950 p-2 text-slate-100">
                      {rec.stdout}
                      {rec.stderr ? `\n${rec.stderr}` : ''}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {data && tab === 'logs' && (
        <div className="max-h-64 space-y-1 overflow-auto font-mono text-[11px]">
          {data.logs.entries.length === 0 ? (
            <p className="text-slate-500">{tr('No public execution logs recorded yet.', '暂无公开执行日志。')}</p>
          ) : (
            data.logs.entries.map((entry) => (
              <div key={entry.id} className="rounded bg-slate-50 px-2 py-1 text-slate-700">
                {entry.text}
              </div>
            ))
          )}
        </div>
      )}

      {data && tab === 'tests' && (
        <div className="space-y-1.5">
          {data.testResults.results.length === 0 ? (
            <p className="text-slate-500">{tr('No recorded test verdicts yet.', '暂无已记录的测试验收结果。')}</p>
          ) : (
            data.testResults.results.map((r) => (
              <div key={r.id} className="flex items-start gap-2 rounded border border-slate-200 p-2">
                {r.passed ? (
                  <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-600" />
                ) : (
                  <XCircle size={14} className="mt-0.5 shrink-0 text-red-600" />
                )}
                <div className="min-w-0">
                  <div className="font-medium text-slate-800">{r.taskTitle}</div>
                  {r.command && <code className="text-[10px] text-slate-500">{r.command}</code>}
                  <p className="text-slate-600">{r.summary}</p>
                </div>
              </div>
            ))
          )}
        </div>
      )}
    </section>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { Check, Shield, ShieldAlert, ShieldCheck, Trash2, X, Plus } from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaceStore, type PendingApprovalItem } from '../store';

interface PermissionRuleItem {
  id: string;
  name: string;
  action: 'allow' | 'ask' | 'deny';
  methodPattern: string;
  summaryPattern?: string;
  roomId?: string;
  enabled: boolean;
}

interface PermissionAuditItem {
  id: string;
  timestamp: number;
  roomId: string;
  agentName: string;
  method: string;
  summary: string;
  decision: 'allow' | 'ask' | 'deny';
  matchedRuleName?: string;
  autoApplied: boolean;
}

interface PermissionConfigState {
  autoApproveSafeOps: boolean;
  rules: PermissionRuleItem[];
  builtInGuards: Array<{ id: string; name: string; action: 'allow' | 'ask' | 'deny' }>;
  audit: PermissionAuditItem[];
}

export function ApprovalDock({ roomId }: { roomId: string }) {
  const { tr } = useI18n();
  const allPending = useWorkspaceStore((s) => s.pendingApprovals);
  const pending = useMemo(
    () => allPending.filter((a) => a.roomId === roomId && a.status === 'pending'),
    [allPending, roomId],
  );
  const setRoomApprovals = useWorkspaceStore((s) => s.setRoomPendingApprovals);
  const removeApproval = useWorkspaceStore((s) => s.removePendingApproval);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let alive = true;
    void fetch(`/api/rooms/${encodeURIComponent(roomId)}/approvals`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!alive || !data?.pending) return;
        setRoomApprovals(roomId, data.pending as PendingApprovalItem[]);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [roomId, setRoomApprovals]);

  if (pending.length === 0 && !notice) return null;

  const decide = async (item: PendingApprovalItem, decision: 'approve' | 'deny', rememberRule = false) => {
    if (busyId) return;
    setBusyId(item.approvalId);
    setNotice('');
    try {
      const res = await fetch(
        `/api/sessions/${encodeURIComponent(item.sessionId)}/approvals/${encodeURIComponent(item.approvalId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision, rememberRule }),
        },
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        removeApproval(item.approvalId);
        if (rememberRule && data?.addedRule?.name) {
          setNotice(tr(`Approved and saved rule: ${data.addedRule.name}`, `已批准并记住规则：${data.addedRule.name}`));
          setTimeout(() => setNotice(''), 3200);
        }
      } else {
        setNotice(data?.error || tr('Failed to submit decision', '提交审批失败'));
      }
    } catch {
      setNotice(tr('Network error submitting decision', '网络错误，未能提交审批'));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl px-4 pb-1.5">
      {notice && (
        <div className="mb-1.5 rounded-xl border border-emerald-200 bg-emerald-50/90 px-3 py-1.5 text-xs text-emerald-800">
          {notice}
        </div>
      )}
      {pending.map((item) => {
        const busy = busyId === item.approvalId;
        return (
          <div
            key={item.approvalId}
            className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200/90 bg-amber-50/90 px-3 py-2 text-xs text-amber-950 shadow-2xs"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <ShieldAlert size={15} className="mt-0.5 shrink-0 text-amber-600" />
              <div className="min-w-0">
                <div className="font-semibold">
                  {tr(`Waiting for your approval · ${item.agentName}`, `等你决定 · ${item.agentName} 请求操作`)}
                </div>
                <div className="mt-0.5 break-all font-mono text-[11px] text-amber-900/90">{item.summary}</div>
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide(item, 'approve', false)}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
              >
                <Check size={12} />
                {tr('Allow once', '允许一次')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide(item, 'approve', true)}
                title={tr('Approve now and auto-allow similar requests in this room', '批准本次，并对此房间同类操作以后自动放行')}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-white px-2 py-1 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-50"
              >
                <ShieldCheck size={12} />
                {tr('Always allow similar', '同类自动允许')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void decide(item, 'deny', false)}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2 py-1 text-[11px] font-medium text-rose-700 transition hover:bg-rose-50 disabled:opacity-50"
              >
                <X size={12} />
                {tr('Deny', '拒绝')}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function PermissionRulesPanel({ roomId }: { roomId: string }) {
  const { tr } = useI18n();
  const [config, setConfig] = useState<PermissionConfigState | null>(null);
  const [busy, setBusy] = useState(false);
  const [newAction, setNewAction] = useState<'allow' | 'ask' | 'deny'>('allow');
  const [newKeyword, setNewKeyword] = useState('');
  const [showAudit, setShowAudit] = useState(false);

  const reload = async () => {
    try {
      const res = await fetch('/api/permission-rules');
      if (res.ok) {
        const data = await res.json();
        if (data && Array.isArray(data.rules)) {
          setConfig({
            autoApproveSafeOps: data.autoApproveSafeOps !== false,
            rules: data.rules,
            builtInGuards: Array.isArray(data.builtInGuards) ? data.builtInGuards : [],
            audit: Array.isArray(data.audit) ? data.audit : [],
          });
        }
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void reload();
  }, []);

  if (!config) return null;

  const toggleSafeOps = async (enabled: boolean) => {
    setBusy(true);
    try {
      await fetch('/api/permission-rules/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoApproveSafeOps: enabled }),
      });
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const handleAddRule = async () => {
    const kw = newKeyword.trim();
    if (!kw || busy) return;
    setBusy(true);
    try {
      await fetch('/api/permission-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: newAction,
          methodPattern: '*',
          summaryPattern: kw,
          roomId,
        }),
      });
      setNewKeyword('');
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRule = async (id: string) => {
    setBusy(true);
    try {
      await fetch(`/api/permission-rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const visibleRules = (config.rules ?? []).filter((r) => !r.roomId || r.roomId === roomId);

  return (
    <div className="space-y-2 border-t border-neutral-200 pt-3">
      <label
        className="flex items-center justify-between gap-2 font-semibold"
        title={tr(
          'Read-only checks run automatically; destructive, secret & payment actions are always blocked.',
          '只读检查自动放行，高危/密钥/支付永远拦截',
        )}
      >
        <span className="inline-flex items-center gap-1.5">
          <Shield size={14} className="text-emerald-600" />
          {tr('Auto-approve safe reads', '低风险只读自动放行')}
        </span>
        <input
          type="checkbox"
          disabled={busy}
          checked={config.autoApproveSafeOps}
          onChange={(e) => void toggleSafeOps(e.target.checked)}
        />
      </label>

      <details className="text-xs">
        <summary className="cursor-pointer select-none text-[11px] text-neutral-500 hover:text-neutral-800">
          {visibleRules.length > 0
            ? tr(`Custom rules (${visibleRules.length})`, `自定义规则 (${visibleRules.length})`)
            : tr('Custom rules', '自定义规则')}
        </summary>
        <div className="mt-2 space-y-2">
          <div className="flex items-center gap-1.5">
            <select
              value={newAction}
              onChange={(e) => setNewAction(e.target.value as 'allow' | 'ask' | 'deny')}
              className="shrink-0 rounded-md border border-neutral-200 bg-transparent px-1.5 py-1 text-[11px]"
            >
              <option value="allow">{tr('Allow', '允许')}</option>
              <option value="ask">{tr('Ask', '确认')}</option>
              <option value="deny">{tr('Deny', '拦截')}</option>
            </select>
            <input
              value={newKeyword}
              onChange={(e) => setNewKeyword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleAddRule();
                }
              }}
              placeholder={tr('Command / keyword', '命令或关键词')}
              className="min-w-0 flex-1 rounded-md border border-neutral-200 bg-transparent px-2 py-1 text-[11px] outline-none focus:border-blue-500"
            />
            <button
              type="button"
              disabled={busy || !newKeyword.trim()}
              onClick={() => void handleAddRule()}
              className="!inline-flex !w-auto shrink-0 items-center justify-center gap-0.5 rounded-md !bg-slate-900 !px-2.5 !py-1 text-[11px] font-medium !text-white disabled:opacity-40"
            >
              <Plus size={11} />
              {tr('Add', '添加')}
            </button>
          </div>

          {visibleRules.length > 0 && (
            <div className="space-y-1">
              {visibleRules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-neutral-200/80 bg-neutral-50/70 px-2 py-1 text-[11px]"
                >
                  <span
                    className={`shrink-0 rounded px-1 py-0.5 text-[10px] font-semibold ${
                      rule.action === 'allow'
                        ? 'bg-emerald-100 text-emerald-800'
                        : rule.action === 'deny'
                          ? 'bg-rose-100 text-rose-800'
                          : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {rule.action === 'allow' ? tr('Allow', '允许') : rule.action === 'deny' ? tr('Deny', '拦截') : tr('Ask', '确认')}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-neutral-700" title={rule.name}>
                    {rule.summaryPattern || rule.methodPattern}
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleDeleteRule(rule.id)}
                    title={tr('Delete rule', '删除规则')}
                    className="!w-auto shrink-0 rounded !p-0.5 text-neutral-400 hover:bg-neutral-200/60 hover:text-rose-600"
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </details>

      {config.audit.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowAudit((v) => !v)}
            className="text-[11px] font-medium text-blue-600 hover:underline"
          >
            {showAudit
              ? tr('Hide recent audit log', '收起审批审计记录')
              : tr(`Recent audit log (${config.audit.length})`, `查看近期审批审计 (${config.audit.length})`)}
          </button>
          {showAudit && (
            <div className="mt-1.5 max-h-32 space-y-1 overflow-auto rounded-md border border-neutral-200/70 bg-neutral-50/60 p-1.5 text-[10px]">
              {config.audit.slice(0, 15).map((a) => (
                <div key={a.id} className="flex items-baseline gap-1.5">
                  <span className={a.decision === 'allow' ? 'text-emerald-700' : 'text-rose-700'}>
                    [{a.autoApplied ? tr('auto', '自动') : tr('human', '人工')}:{a.decision}]
                  </span>
                  <span className="shrink-0 font-medium text-neutral-700">{a.agentName}</span>
                  <span className="truncate text-neutral-500">{a.summary}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

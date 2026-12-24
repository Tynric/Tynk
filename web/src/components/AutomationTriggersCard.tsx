import { useEffect, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Webhook,
  Zap,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store';

interface PublicTrigger {
  id: string;
  roomId: string;
  name: string;
  kind: 'webhook' | 'schedule';
  actionMode: 'message' | 'team_goal';
  enabled: boolean;
  allowWebhookExecution?: boolean;
  targetAgent?: string;
  promptTemplate: string;
  intervalMinutes?: number;
  maxCalls?: number;
  hasSecret: boolean;
  createdAt: number;
  updatedAt: number;
  lastFiredAt?: number;
  fireCount: number;
  lastError?: string;
}

export function AutomationTriggersCard({ roomId }: { roomId: string }) {
  const { tr } = useI18n();
  const agents = useWorkspaceStore((s) => s.agents);
  const roomAgents = agents.filter((a) => a.roomId === roomId && !a.muted);

  const [triggers, setTriggers] = useState<PublicTrigger[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Newly created webhook secret (shown once)
  const [createdSecret, setCreatedSecret] = useState<{ id: string; secret: string } | null>(null);
  const [copiedKey, setCopiedKey] = useState('');

  // Create form
  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'webhook' | 'schedule'>('webhook');
  const [actionMode, setActionMode] = useState<'message' | 'team_goal'>('message');
  const [targetAgent, setTargetAgent] = useState('');
  const [intervalMinutes, setIntervalMinutes] = useState(60);
  const [maxCalls, setMaxCalls] = useState(6);
  const [promptTemplate, setPromptTemplate] = useState('');

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4321';

  const load = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/triggers`);
      if (!res.ok) throw new Error(tr('Failed to load triggers', '无法加载自动化触发器'));
      const json = await res.json();
      setTriggers(Array.isArray(json?.triggers) ? json.triggers : []);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setCreatedSecret(null);
    void load();
  }, [roomId]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(''), 1500);
    } catch {
      // ignore
    }
  };

  const handleCreate = async () => {
    if (!name.trim() || !promptTemplate.trim()) return;
    setBusyId('create');
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/triggers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: name.trim(),
          kind,
          actionMode,
          targetAgent: targetAgent || undefined,
          promptTemplate: promptTemplate.trim(),
          intervalMinutes: kind === 'schedule' ? intervalMinutes : undefined,
          maxCalls: actionMode === 'team_goal' ? maxCalls : undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || tr('Failed to create trigger', '创建触发器失败'));
      if (json.secret && json.trigger?.id) {
        setCreatedSecret({ id: json.trigger.id, secret: json.secret });
      }
      setName('');
      setPromptTemplate('');
      setShowCreate(false);
      setNotice(tr('Trigger created.', '已创建触发器。'));
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleToggle = async (t: PublicTrigger, permission = false) => {
    if (permission && !t.allowWebhookExecution && !window.confirm(tr(
      'Trusted webhooks can wake agents or start team goals. Event text may lead to file changes. Allow execution?',
      '允许此 Webhook 唤醒成员或启动团队任务？外部事件内容可能触发文件修改。仅对可信来源开启。'
    ))) return;
    setBusyId(t.id);
    setError('');
    try {
      const res = await fetch(`/api/triggers/${encodeURIComponent(t.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(permission ? {allowWebhookExecution: !t.allowWebhookExecution} : { enabled: !t.enabled }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || tr('Failed to update trigger', '更新失败'));
      }
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleRunNow = async (t: PublicTrigger) => {
    setBusyId(t.id);
    setError('');
    setNotice('');
    try {
      const res = await fetch(`/api/triggers/${encodeURIComponent(t.id)}/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payload: { summary: tr('Manual test run', '手动测试触发') } }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || tr('Test run failed', '测试触发失败'));
      setNotice(
        json.budgetRunId
          ? tr('Dispatched budgeted team goal.', '已触发受控团队目标任务。')
          : tr('Dispatched message to room.', '已发送触发消息到项目群。'),
      );
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  const handleDelete = async (t: PublicTrigger) => {
    setBusyId(t.id);
    setError('');
    try {
      await fetch(`/api/triggers/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
      if (createdSecret?.id === t.id) setCreatedSecret(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId('');
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Zap className="h-4 w-4 text-slate-700" />
          <h3 className="text-sm font-semibold text-slate-900">
            {tr('Automation Triggers', '自动化触发器')}
          </h3>
          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
            {triggers.length}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            {tr('Refresh', '刷新')}
          </button>
          <button
            type="button"
            onClick={() => setShowCreate((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800"
          >
            <Plus className="h-3.5 w-3.5" />
            {tr('New Trigger', '新建触发器')}
          </button>
        </div>
      </div>

      {createdSecret && (
        <div className="space-y-1.5 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
          <div className="font-medium">
            {tr(
              'Webhook secret (shown once — copy now):',
              'Webhook 密钥（仅展示一次，请立即复制保存）：',
            )}
          </div>
          <div className="flex items-center gap-2">
            <code className="flex-1 truncate rounded bg-white px-2 py-1 font-mono text-[11px] text-slate-800">
              {createdSecret.secret}
            </code>
            <button
              type="button"
              onClick={() => void copyText('secret', createdSecret.secret)}
              className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-white px-2 py-1 text-[11px] hover:bg-emerald-100"
            >
              {copiedKey === 'secret' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copiedKey === 'secret' ? tr('Copied', '已复制') : tr('Copy Secret', '复制密钥')}
            </button>
            <button
              type="button"
              onClick={() =>
                void copyText(
                  'curl',
                  `curl -X POST "${origin}/api/triggers/webhook/${createdSecret.id}" -H "Content-Type: application/json" -H "X-Trigger-Secret: ${createdSecret.secret}" -d '{"summary":"Event from webhook"}'`,
                )
              }
              className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-white px-2 py-1 text-[11px] hover:bg-emerald-100"
            >
              {copiedKey === 'curl' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copiedKey === 'curl' ? tr('Copied', '已复制') : tr('Copy curl', '复制 curl')}
            </button>
          </div>
        </div>
      )}

      {showCreate && (
        <div className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-slate-600">{tr('Name', '名称')}</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tr('e.g. GitHub PR Review', '例如：GitHub PR 自动审查')}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">{tr('Trigger Type', '触发方式')}</span>
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as 'webhook' | 'schedule')}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="webhook">{tr('Webhook (GitHub / Linear / JSON)', 'Webhook（GitHub / Linear / 通用 JSON）')}</option>
                <option value="schedule">{tr('Interval Schedule', '定时轮询')}</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">{tr('Action', '触发动作')}</span>
              <select
                value={actionMode}
                onChange={(e) => setActionMode(e.target.value as 'message' | 'team_goal')}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="message">{tr('Post Room Message', '发送群聊消息')}</option>
                <option value="team_goal">{tr('Start Budgeted Team Goal', '启动受控团队目标')}</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-slate-600">{tr('Target Agent', '指派成员')}</span>
              <select
                value={targetAgent}
                onChange={(e) => setTargetAgent(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
              >
                <option value="">{tr('None (broadcast / lead)', '不指定（按项目架构路由）')}</option>
                {roomAgents.map((a) => (
                  <option key={a.id} value={a.name}>
                    @{a.name}
                  </option>
                ))}
              </select>
            </label>
            {kind === 'schedule' && (
              <label className="space-y-1">
                <span className="text-slate-600">{tr('Interval (minutes)', '间隔（分钟）')}</span>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  value={intervalMinutes}
                  onChange={(e) => setIntervalMinutes(Number(e.target.value) || 60)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                />
              </label>
            )}
            {actionMode === 'team_goal' && (
              <label className="space-y-1">
                <span className="text-slate-600">{tr('Call Budget (maxCalls)', '调用预算上限')}</span>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={maxCalls}
                  onChange={(e) => setMaxCalls(Number(e.target.value) || 6)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                />
              </label>
            )}
          </div>
          {kind === 'webhook' && <p className="text-xs text-slate-500">
            {tr('Webhooks post notices only by default. You can allow execution after creation.', 'Webhook 默认仅通知，创建后可单独授权自动执行。')}
          </p>}
          <label className="block space-y-1">
            <span className="text-slate-600">
              {tr('Prompt Template (use {{payload}} for webhook summary)', '指令模板（Webhook 可用 {{payload}} 引用事件摘要）')}
            </span>
            <textarea
              rows={2}
              value={promptTemplate}
              onChange={(e) => setPromptTemplate(e.target.value)}
              placeholder={tr('Review the incoming change and report risks:\n{{payload}}', '审查本次传入变更并汇报风险：\n{{payload}}')}
              className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1 text-xs text-slate-600 hover:bg-slate-100"
            >
              {tr('Cancel', '取消')}
            </button>
            <button
              type="button"
              disabled={busyId === 'create' || !name.trim() || !promptTemplate.trim()}
              onClick={() => void handleCreate()}
              className="rounded-lg bg-slate-900 px-3 py-1 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {tr('Create', '创建')}
            </button>
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      {notice && <p role="status" className="text-xs text-emerald-700">{notice}</p>}

      {triggers.length === 0 ? (
        <p className="text-xs text-slate-500">
          {tr(
            'No triggers configured for this project yet.',
            '当前项目尚未配置自动化触发器。',
          )}
        </p>
      ) : (
        <div className="space-y-2">
          {triggers.map((t) => {
            const webhookUrl = `${origin}/api/triggers/webhook/${t.id}`;
            return (
              <div
                key={t.id}
                className="space-y-1.5 rounded-lg border border-slate-200 p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {t.kind === 'webhook' ? (
                      <Webhook className="h-3.5 w-3.5 text-indigo-600" />
                    ) : (
                      <Clock className="h-3.5 w-3.5 text-amber-600" />
                    )}
                    <span className="font-medium text-slate-900">{t.name}</span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                      {t.kind === 'webhook'
                        ? 'Webhook'
                        : tr(`Every ${t.intervalMinutes}m`, `每 ${t.intervalMinutes} 分钟`)}
                    </span>
                    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-600">
                      {t.actionMode === 'team_goal'
                        ? tr(`Team Goal (${t.maxCalls ?? '∞'})`, `团队目标（预算 ${t.maxCalls ?? '∞'}）`)
                        : tr('Message', '群聊消息')}
                    </span>
                    {t.kind === 'webhook' && (
                      <button type="button" disabled={busyId === t.id}
                        aria-pressed={!!t.allowWebhookExecution}
                        onClick={() => void handleToggle(t, true)}
                        className="rounded border border-slate-200 px-2 py-1 text-[11px] hover:bg-slate-100">
                        {t.allowWebhookExecution ? tr('Auto-run · revoke', '自动执行 · 撤销授权') : tr('Notify only · allow execution', '仅通知 · 授权执行')}
                      </button>
                    )}
                    {t.targetAgent && (
                      <span className="font-mono text-[11px] text-slate-600">@{t.targetAgent}</span>
                    )}
                    <span className="text-[11px] text-slate-400">
                      {tr(`Fired ${t.fireCount}x`, `已触发 ${t.fireCount} 次`)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyId === t.id}
                      onClick={() => void handleToggle(t)}
                      className={`rounded px-2 py-0.5 text-[11px] ${
                        t.enabled
                          ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                          : 'bg-slate-100 text-slate-500 hover:bg-slate-200'
                      }`}
                    >
                      {t.enabled ? tr('Enabled', '已启用') : tr('Disabled', '已停用')}
                    </button>
                    <button
                      type="button"
                      disabled={busyId === t.id}
                      onClick={() => void handleRunNow(t)}
                      className="inline-flex items-center gap-0.5 rounded border border-slate-200 px-2 py-0.5 text-[11px] text-slate-700 hover:bg-slate-50"
                    >
                      <Play className="h-3 w-3" />
                      {tr('Test', '测试')}
                    </button>
                    <button
                      type="button"
                      disabled={busyId === t.id}
                      onClick={() => void handleDelete(t)}
                      aria-label={tr('Delete trigger', '删除触发器')}
                      className="rounded border border-slate-200 p-1 text-slate-500 hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                {t.kind === 'webhook' && (
                  <div className="flex items-center gap-1.5">
                    <code className="flex-1 truncate rounded bg-slate-50 px-2 py-0.5 font-mono text-[11px] text-slate-600">
                      POST {webhookUrl}
                    </code>
                    <button
                      type="button"
                      onClick={() => void copyText(t.id, webhookUrl)}
                      className="inline-flex items-center gap-1 rounded border border-slate-200 px-1.5 py-0.5 text-[10px] text-slate-600 hover:bg-slate-50"
                    >
                      {copiedKey === t.id ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                      {copiedKey === t.id ? tr('Copied', '已复制') : tr('URL', '复制地址')}
                    </button>
                  </div>
                )}
                {t.lastError && <div className="text-[11px] text-red-600">{t.lastError}</div>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

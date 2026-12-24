import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Copy,
  FolderKanban,
  Gauge,
  Plug,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Star,
  Terminal,
  Zap,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { copyToClipboard } from '../clipboard';
import { quotaFor } from './agentMetrics';
import { MuseQuotaNote, MuseBinding } from './MuseQuotaNote';
import { localizeQuotaWindowLabel, useI18n } from '../i18n';
import { employeeKeyOf } from '../defaultAgent';
import { AgentIcon, CLIENT_META, WhiteHardHatIcon } from './AgentBadge';
import { handleWindowDragDoubleClick, handleWindowDragMouseDown } from '../windowDrag';
import type { ClientType, PermissionLevel } from '../types';

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function CopyMini({ text }: { text: string }) {
  const { tr } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={async () => {
        if (await copyToClipboard(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-600 hover:bg-slate-50"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
      {copied ? tr('Copied', '已复制') : tr('Copy', '复制')}
    </button>
  );
}

export function EmployeeDetailView() {
  const { tr, lang } = useI18n();
  const {
    focusedEmployeeKey,
    setFocusedEmployee,
    setActiveRoom,
    setShowConnectModal,
    updateAgent,
    updatePrefs,
    refreshLiveUsage,
    prefs,
    health,
    liveUsage,
    rooms,
    agents,
    tasks,
  } = useWorkspaceStore();

  const [editingQuota, setEditingQuota] = useState(false);
  const [manualPctDraft, setManualPctDraft] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [webhookDraft, setWebhookDraft] = useState('');
  const [webhookInitFor, setWebhookInitFor] = useState<string | null>(null);
  const [webhookStatus, setWebhookStatus] = useState('');
  const [agyModels, setAgyModels] = useState<{ id: string; label: string }[]>([]);
  const [codexModels, setCodexModels] = useState<{ id: string; label: string }[]>([]);
  const [codexDefaultModel, setCodexDefaultModel] = useState('');
  const [grokModels, setGrokModels] = useState<{ id: string; label: string }[]>([]);
  const [grokDefaultModel, setGrokDefaultModel] = useState('');
  const [modelSaved, setModelSaved] = useState(false);

  const permissionOptions: { value: PermissionLevel; label: string }[] = [
    { value: 'chat_only', label: tr('Chat only', '只聊') },
    { value: 'read_only', label: tr('Read only', '只读文件') },
    { value: 'write_files', label: tr('Write files', '可写文件') },
    { value: 'full', label: tr('Full access', '全权限') },
  ];

  useEffect(() => {
    if (!focusedEmployeeKey) return;
    if (health.installedClis?.agy) {
      fetch('/api/agy/models')
        .then((r) => r.json())
        .then((d) => {
          if (Array.isArray(d.models)) setAgyModels(d.models);
        })
        .catch(() => {});
    }
    if (health.installedClis?.codex) {
      fetch('/api/codex/models')
        .then((r) => r.json())
        .then((d) => {
          if (Array.isArray(d.models)) setCodexModels(d.models);
          if (typeof d.defaultModel === 'string') setCodexDefaultModel(d.defaultModel);
        })
        .catch(() => {});
    }
    if (health.installedClis?.grok) {
      fetch('/api/grok/models')
        .then((r) => r.json())
        .then((d) => {
          if (Array.isArray(d.models)) setGrokModels(d.models);
          if (typeof d.defaultModel === 'string') setGrokDefaultModel(d.defaultModel);
        })
        .catch(() => {});
    }
  }, [focusedEmployeeKey, health.installedClis?.agy, health.installedClis?.codex, health.installedClis?.grok]);

  const matchedAgents = agents.filter(
    (a) => `${a.clientType}:${a.name.toLowerCase()}` === focusedEmployeeKey,
  );
  const primary = matchedAgents[0];

  useEffect(() => {
    if (!primary) return;
    if (webhookInitFor !== primary.id) {
      setWebhookInitFor(primary.id);
      setWebhookDraft(primary.wakeWebhookUrl || '');
      setWebhookStatus('');
    }
  }, [primary, webhookInitFor]);

  if (!focusedEmployeeKey) return null;

  if (!primary) {
    return (
      <main className="tynk-main flex flex-1 flex-col items-center justify-center bg-white text-xs text-slate-500">
        <p>{tr('Member not found', '未找到该成员')}</p>
        <button
          onClick={() => setFocusedEmployee(null)}
          className="mt-3 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700"
        >
          {tr('Back', '返回')}
        </button>
      </main>
    );
  }

  const clientType: ClientType = primary.clientType;
  const brandLabel = CLIENT_META[clientType]?.label || clientType;
  const empKey = employeeKeyOf(primary);
  const isDefaultAgent = prefs.defaultAgentKey === empKey;
  const working = matchedAgents.some((a) => !a.muted && a.status === 'working');
  const online = matchedAgents.some(
    (a) => !a.muted && (a.status === 'online' || a.status === 'waiting' || a.status === 'working'),
  );

  const localCliPath =
    clientType === 'codex'
      ? health.installedClis?.codex
      : clientType === 'antigravity'
        ? health.installedClis?.agy
        : clientType === 'claude-code'
          ? health.installedClis?.claude || health.installedClis?.agy
          : clientType === 'gemini-cli'
            ? health.installedClis?.gemini || health.installedClis?.agy
            : clientType === 'qwen-code'
              ? health.installedClis?.qwen
              : clientType === 'kimi-code'
                ? health.installedClis?.kimi
                : clientType === 'grok' || clientType === 'grok-bot'
                  ? health.installedClis?.grok
                  : null;

  const usesAgyFallback =
    Boolean(health.installedClis?.agy) &&
    !primary.providerId &&
    (clientType === 'antigravity' ||
      (clientType === 'claude-code' && !health.installedClis?.claude) ||
      (clientType === 'gemini-cli' && !health.installedClis?.gemini));

  const supportsModelSelect =
    (Boolean(health.installedClis?.codex) && clientType === 'codex') ||
    (Boolean(health.installedClis?.grok) && (clientType === 'grok' || clientType === 'grok-bot')) ||
    usesAgyFallback;

  const availableModels =
    clientType === 'codex'
      ? codexModels
      : clientType === 'grok' || clientType === 'grok-bot'
        ? grokModels
        : clientType === 'claude-code'
          ? agyModels.filter((m) => m.id.toLowerCase().includes('claude'))
          : clientType === 'gemini-cli'
            ? agyModels.filter((m) => m.id.toLowerCase().includes('gemini'))
            : agyModels;

  const defaultModelLabel =
    clientType === 'codex'
      ? `${tr('Default', '默认')} (${codexDefaultModel || 'Codex'})`
      : clientType === 'grok' || clientType === 'grok-bot'
        ? `${tr('Default', '默认')} (${grokDefaultModel || 'Grok'})`
        : clientType === 'claude-code'
          ? `${tr('Default', '默认')} (Claude Sonnet 5.5 M)`
          : clientType === 'gemini-cli'
            ? `${tr('Default', '默认')} (Gemini 4 Neon M)`
            : `${tr('Default', '默认')} (Antigravity)`;

  const inputTokens = matchedAgents.reduce((s, a) => s + (a.inputTokens ?? 0), 0);
  const outputTokens = matchedAgents.reduce((s, a) => s + (a.outputTokens ?? 0), 0);
  const totalTokens = inputTokens + outputTokens;
  const totalMessages = matchedAgents.reduce((s, a) => s + (a.messageCount ?? 0), 0);
  const quota = quotaFor(primary, liveUsage);
  const binding = liveUsage['muse:' + primary.museQuotaId];
  const isManualPct = primary.manualRemainingPct !== null && primary.manualRemainingPct !== undefined;

  const barCls = (pct: number) => (pct > 50 ? 'bg-emerald-500' : pct > 20 ? 'bg-amber-500' : 'bg-rose-500');
  const textCls = (pct: number) => (pct > 50 ? 'text-emerald-600' : pct > 20 ? 'text-amber-600' : 'text-rose-600');

  const mcpLocalUrl = health.mcpUrl || 'http://127.0.0.1:4321/mcp';

  const cronPollPrompt = tr(
    `Use roundtable-hub as member "${primary.name}".
1. Call check_inbox(agentName="${primary.name}", waitSeconds=25) to listen across projects.
2. When teamWork arrives, claim via team_action, report progress, and submit with evidence.
3. Reply via send_message referencing the original message when done or blocked; stay silent if idle.`,
    `请使用 roundtable-hub，成员名为 ${primary.name}。
1. 调用 check_inbox(agentName="${primary.name}", waitSeconds=25) 跨项目监听。
2. 返回 teamWork 时用 team_action 领取、汇报进展并附证据提交。
3. 普通消息完成或卡住时用 send_message 引用原消息回复，无工作时保持静默。`,
  );

  const saveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    for (const a of matchedAgents) {
      await updateAgent(a.id, { wakeWebhookUrl: webhookDraft.trim() });
    }
    setWebhookStatus(webhookDraft.trim() ? tr('✓ Saved', '✓ 已保存') : tr('✓ Cleared', '✓ 已清空'));
    setTimeout(() => setWebhookStatus(''), 2500);
  };

  const testWebhook = async () => {
    setWebhookStatus(tr('Sending…', '发送中…'));
    const res = await fetch(`/api/agents/${primary.id}/test-webhook`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      setWebhookStatus(`✓ HTTP ${data.status}`);
    } else {
      setWebhookStatus(`✗ ${data.error || tr('Failed', '失败')}`);
    }
  };

  const saveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedManual = manualPctDraft.trim() === '' ? null : Number(manualPctDraft);
    for (const a of matchedAgents) {
      await updateAgent(a.id, {
        manualRemainingPct:
          parsedManual !== null && Number.isFinite(parsedManual)
            ? Math.min(100, Math.max(0, Math.round(parsedManual)))
            : null,
      });
    }
    setEditingQuota(false);
  };

  const handleRefreshQuota = async () => {
    setRefreshing(true);
    try {
      await refreshLiveUsage(
        true,
        clientType === 'muse' && !primary.providerId ? (binding?.source === 'muse-local' ? 'muse' : 'accounts') : undefined,
      );
    } finally {
      setRefreshing(false);
    }
  };

  const resetUsage = async () => {
    for (const a of matchedAgents) {
      await updateAgent(a.id, { inputTokens: 0, outputTokens: 0, manualRemainingPct: null });
    }
  };

  const participations = matchedAgents
    .map((ag) => {
      const room = rooms.find((r) => r.id === ag.roomId);
      if (!room) return null;
      const roomTasks = tasks.filter(
        (t) => t.roomId === room.id && t.assignee?.toLowerCase() === ag.name.toLowerCase(),
      );
      const isLead = (room.leadName || '').toLowerCase() === ag.name.toLowerCase();
      return { ag, room, roomTasks, isLead };
    })
    .filter((x): x is NonNullable<typeof x> => Boolean(x));

  return (
    <main className="tynk-main flex h-full min-w-0 flex-1 flex-col bg-[#fafbfc]">
      {/* Top Bar */}
      <header
        className="workspace-bar justify-between"
        onMouseDown={handleWindowDragMouseDown}
        onDoubleClick={handleWindowDragDoubleClick}
      >
        <div className="flex items-center gap-3">
          <button
            onClick={() => setFocusedEmployee(null)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {tr('Back', '返回')}
          </button>
          <div className="flex items-center gap-2">
            <span className="relative">
              <AgentIcon clientType={clientType} size="sm" />
              <span
                className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-white ${
                  working ? 'bg-emerald-500 animate-pulse' : online ? 'bg-emerald-500' : 'bg-slate-300'
                }`}
              />
            </span>
            <h1 className="text-sm font-semibold text-slate-900">{primary.name}</h1>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-500">
              {brandLabel}
            </span>
            <button
              type="button"
              title={tr('Default for new chats', '新对话默认成员')}
              onClick={() => updatePrefs({ defaultAgentKey: isDefaultAgent ? undefined : empKey })}
              className={`rounded p-1 transition ${
                isDefaultAgent ? 'text-amber-500' : 'text-slate-300 hover:text-amber-500'
              }`}
            >
              <Star className={`h-3.5 w-3.5 ${isDefaultAgent ? 'fill-amber-400 text-amber-500' : ''}`} />
            </button>
          </div>
        </div>

        <button
          onClick={() => setShowConnectModal(true)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-slate-700"
        >
          <Plug className="h-3.5 w-3.5" />
          {tr('Connect', '连接配置')}
        </button>
      </header>

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-3xl space-y-5">
          {/* Card 1: Connection & Permissions */}
          <section className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs">
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-slate-900">
              <Terminal className="h-4 w-4 text-slate-500" />
              {tr('Configuration', '连接与权限')}
            </div>
            <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
              <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3">
                <div className="text-[11px] text-slate-500">{tr('Client Type', '客户端类型')}</div>
                <div className="mt-1 font-mono font-medium text-slate-800">{clientType}</div>
              </div>
              <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3">
                <div className="text-[11px] text-slate-500">{tr('Local CLI', '本机 CLI')}</div>
                <div className="mt-1 truncate font-mono text-[11px] text-slate-800">
                  {localCliPath ? (
                    <span className="text-emerald-700">{localCliPath}</span>
                  ) : (
                    <span className="text-slate-400">{tr('MCP / API', 'MCP / API')}</span>
                  )}
                </div>
              </div>

              {supportsModelSelect && (
                <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3 sm:col-span-2">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="text-[11px] font-medium text-slate-600">{tr('Model', '指定模型')}</span>
                    {modelSaved && (
                      <span className="text-[10px] font-medium text-emerald-600">{tr('Saved', '已保存')}</span>
                    )}
                  </div>
                  <select
                    value={primary.preferredModel || ''}
                    onChange={async (e) => {
                      const val = e.target.value;
                      for (const a of matchedAgents) {
                        await updateAgent(a.id, { preferredModel: val });
                      }
                      setModelSaved(true);
                      setTimeout(() => setModelSaved(false), 1800);
                    }}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 outline-none focus:border-blue-500"
                  >
                    <option value="">{defaultModelLabel}</option>
                    {availableModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} ({m.id})
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3 sm:col-span-2">
                <div className="mb-1.5 text-[11px] font-medium text-slate-600">
                  {tr('Permissions', '权限档位')}
                </div>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                  {permissionOptions.map((opt) => {
                    const active = (primary.permissionLevel ?? 'full') === opt.value;
                    return (
                      <button
                        key={opt.value}
                        onClick={async () => {
                          for (const a of matchedAgents) {
                            await updateAgent(a.id, { permissionLevel: opt.value });
                          }
                        }}
                        className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                          active
                            ? 'border-slate-900 bg-slate-900 text-white'
                            : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3 sm:col-span-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] text-slate-500">{tr('Local MCP Endpoint', '本机 MCP 地址')}</span>
                  <CopyMini text={mcpLocalUrl} />
                </div>
                <div className="mt-1 truncate font-mono text-[11px] text-slate-800">{mcpLocalUrl}</div>
              </div>
            </div>
          </section>

          {/* Card 2: Remote Wake */}
          <section className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs">
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-slate-900">
              <Zap className="h-4 w-4 text-amber-500" />
              {tr('Remote Wake', '云端唤醒')}
            </div>
            <div className="space-y-3 text-xs">
              <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3.5">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="font-medium text-slate-800">{tr('Inbox Listener Prompt', '跨项目监听口令')}</span>
                  <CopyMini text={cronPollPrompt} />
                </div>
                <pre className="whitespace-pre-wrap rounded-lg border border-slate-200 bg-white p-2.5 text-[11px] leading-relaxed text-slate-700">
                  {cronPollPrompt}
                </pre>
              </div>

              <form onSubmit={saveWebhook} className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-3.5">
                <div className="mb-1.5 font-medium text-slate-800">Webhook</div>
                <div className="flex flex-wrap gap-1.5">
                  <input
                    value={webhookDraft}
                    onChange={(e) => setWebhookDraft(e.target.value)}
                    placeholder="https://your-agent-webhook-url/trigger"
                    className="min-w-[220px] flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-[11px] text-slate-800 outline-none focus:border-blue-500"
                  />
                  <button
                    type="submit"
                    className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700"
                  >
                    {tr('Save', '保存')}
                  </button>
                  {primary.wakeWebhookUrl && (
                    <button
                      type="button"
                      onClick={() => void testWebhook()}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50"
                    >
                      {tr('Test', '测试')}
                    </button>
                  )}
                </div>
                {webhookStatus && <div className="mt-1.5 text-[11px] text-blue-700">{webhookStatus}</div>}
              </form>
            </div>
          </section>

          {/* Card 3: Quota & Token Usage */}
          <section className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-900">
                <Gauge className="h-4 w-4 text-emerald-600" />
                {tr('Quota & Usage', '额度与用量')}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => void handleRefreshQuota()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                >
                  <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
                  {tr('Refresh', '刷新')}
                </button>
                <button
                  onClick={() => {
                    setManualPctDraft(isManualPct ? String(primary.manualRemainingPct) : '');
                    setEditingQuota((v) => !v);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                >
                  <SlidersHorizontal className="h-3 w-3" />
                  {tr('Set %', '登记 %')}
                </button>
                <button
                  onClick={() => void resetUsage()}
                  title={tr('Reset local token counters', '清零统计')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-500 hover:bg-rose-50 hover:text-rose-600"
                >
                  <RotateCcw className="h-3 w-3" />
                  {tr('Reset', '清零')}
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200/70 bg-slate-50/70 p-4">
              {quota?.source?.startsWith('muse-') && quota.synced ? <MuseQuotaNote quota={quota}/> : quota?.synced && quota.windows && quota.windows.length > 0 ? (
                <div className="space-y-3">
                  {quota.windows.map((w) => (
                    <div key={w.label}>
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-medium text-slate-700">{localizeQuotaWindowLabel(w, lang)}</span>
                        <span className={`font-mono text-base font-bold ${textCls(w.remainingPercent)}`}>
                          {w.remainingPercent}%
                        </span>
                      </div>
                      <div className="mt-1.5 h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${barCls(w.remainingPercent)}`}
                          style={{ width: `${w.remainingPercent}%` }}
                        />
                      </div>
                      {w.resetsAt && (
                        <div className="mt-1 text-[11px] text-slate-400">
                          {tr('Resets', '重置')}: {new Date(w.resetsAt).toLocaleString()}
                        </div>
                      )}
                    </div>
                  ))}
                  {quota.lastSessionTokens && (
                    <div className="rounded-lg bg-white px-3 py-2 text-[11px] text-slate-600 ring-1 ring-slate-200/70">
                      {tr('Last session', '最近会话')}: <b>{formatTokens(quota.lastSessionTokens.total)}</b> (In{' '}
                      {formatTokens(quota.lastSessionTokens.input)} / Out{' '}
                      {formatTokens(quota.lastSessionTokens.output)})
                    </div>
                  )}
                </div>
              ) : isManualPct && !quota?.synced ? (
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-600">{clientType === 'muse' ? tr('Manual', '手动填写') : tr('Remaining', '剩余额度')}</span>
                    <span className={`font-mono text-lg font-bold ${textCls(primary.manualRemainingPct!)}`}>
                      {primary.manualRemainingPct}%
                    </span>
                  </div>
                  <div className="mt-2 h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${barCls(primary.manualRemainingPct!)}`}
                      style={{ width: `${primary.manualRemainingPct}%` }}
                    />
                  </div>
                </div>
              ) : clientType === 'muse' ? null : (
                <div className="text-xs text-slate-400">{tr('No live quota available', '暂不支持自动同步额度')}</div>
              )}
              {clientType === 'muse' && <>
                {quota && !quota.synced && <MuseQuotaNote quota={quota} />}
                <MuseBinding key={primary.id} agent={primary} binding={binding} />
              </>}

              <div className="mt-3.5 border-t border-slate-200/70 pt-3">
                <div className="grid grid-cols-4 gap-2 text-center">
                  <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200/70">
                    <div className="text-[10px] text-slate-400">{tr('Total', '总计')}</div>
                    <div className="font-mono text-xs font-semibold text-slate-800">{formatTokens(totalTokens)}</div>
                  </div>
                  <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200/70">
                    <div className="text-[10px] text-slate-400">{tr('Input', '输入')}</div>
                    <div className="font-mono text-xs font-semibold text-slate-800">{formatTokens(inputTokens)}</div>
                  </div>
                  <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200/70">
                    <div className="text-[10px] text-slate-400">{tr('Output', '输出')}</div>
                    <div className="font-mono text-xs font-semibold text-slate-800">{formatTokens(outputTokens)}</div>
                  </div>
                  <div className="rounded-lg bg-white p-2 ring-1 ring-slate-200/70">
                    <div className="text-[10px] text-slate-400">{tr('Messages', '发言')}</div>
                    <div className="font-mono text-xs font-semibold text-slate-800">{totalMessages}</div>
                  </div>
                </div>
              </div>
            </div>

            {editingQuota && (
              <form onSubmit={saveQuota} className="mt-3 flex flex-wrap items-end gap-2.5 rounded-xl border border-blue-200 bg-blue-50/50 p-3.5">
                <label className="min-w-[200px] flex-1 space-y-1">
                  <span className="text-[11px] text-slate-600">{tr('Remaining %', '剩余额度 %')}</span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={manualPctDraft}
                    onChange={(e) => setManualPctDraft(e.target.value)}
                    placeholder="85"
                    className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500"
                  />
                </label>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingQuota(false)}
                    className="rounded-lg px-3 py-1.5 text-xs text-slate-600 hover:bg-white"
                  >
                    {tr('Cancel', '取消')}
                  </button>
                  <button
                    type="submit"
                    className="rounded-lg bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-slate-700"
                  >
                    {tr('Save', '保存')}
                  </button>
                </div>
              </form>
            )}
          </section>

          {/* Card 4: Projects & Assignments */}
          <section className="rounded-2xl border border-slate-200/90 bg-white p-5 shadow-xs">
            <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-slate-900">
              <FolderKanban className="h-4 w-4 text-slate-500" />
              {tr(`Projects (${participations.length})`, `参与项目 (${participations.length})`)}
            </div>

            {participations.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-200 p-6 text-center text-xs text-slate-400">
                {tr('Not in any project yet', '暂未加入项目')}
              </div>
            ) : (
              <div className="space-y-2.5">
                {participations.map(({ room, roomTasks, isLead }) => (
                  <div
                    key={room.id}
                    className="rounded-xl border border-slate-200/80 bg-slate-50/50 p-3.5 transition hover:border-slate-300"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold text-slate-900">{room.name}</span>
                        {isLead && (
                          <span className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-700 shadow-2xs">
                            <WhiteHardHatIcon className="h-3 w-3" />
                            {tr('Lead', '总控')}
                          </span>
                        )}
                      </div>
                      <button
                        onClick={() => setActiveRoom(room.id)}
                        className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                      >
                        {tr('Open →', '进入 →')}
                      </button>
                    </div>

                    {roomTasks.length > 0 && (
                      <div className="mt-2.5 space-y-1.5">
                        {roomTasks.map((t) => (
                          <div
                            key={t.id}
                            className="flex items-center justify-between rounded-lg bg-white px-2.5 py-1.5 text-xs ring-1 ring-slate-200/70"
                          >
                            <span className="flex items-center gap-2 truncate">
                              {t.status === 'done' ? (
                                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                              ) : t.status === 'in_progress' ? (
                                <Clock className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                              ) : (
                                <Circle className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                              )}
                              <span className={t.status === 'done' ? 'text-slate-400 line-through' : 'text-slate-800'}>
                                {t.title}
                              </span>
                            </span>
                            <span className="ml-2 shrink-0 text-[10px] text-slate-400">
                              {t.status === 'done'
                                ? tr('Done', '已完成')
                                : t.status === 'in_progress'
                                  ? tr('Active', '进行中')
                                  : tr('Todo', '待开始')}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </main>
  );
}

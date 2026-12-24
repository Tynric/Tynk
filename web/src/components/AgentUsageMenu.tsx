import { MuseMemberModes } from './MuseApprovals';
import { useShallow } from 'zustand/react/shallow';
import { useEffect, useState } from 'react';
import { Activity, Gauge, RefreshCw, RotateCcw, SlidersHorizontal, Trash2, X } from 'lucide-react';
import { CliPermissionControl } from './CliPermissionControl';
import { AgentIcon, CLIENT_META } from './AgentBadge';
import { useWorkspaceStore } from '../store';
import { quotaFor } from './agentMetrics';
import { MuseQuotaNote, MuseBinding } from './MuseQuotaNote';
import { localizeQuotaWindowLabel, useI18n } from '../i18n';
import type { AgentSeat } from '../types';

export interface UsageMenuState {
  agent: AgentSeat;
  x: number;
  y: number;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function barCls(pct: number) {
  return pct > 50 ? 'bg-emerald-500' : pct > 20 ? 'bg-amber-500' : 'bg-rose-500';
}

function textCls(pct: number) {
  return pct > 50 ? 'text-emerald-600' : pct > 20 ? 'text-amber-600' : 'text-rose-600';
}

export function AgentUsageMenu({
  menu,
  onClose,
}: {
  menu: UsageMenuState | null;
  onClose: () => void;
}) {
  const { tr, lang } = useI18n();
  const { agents, rooms, liveUsage, refreshLiveUsage, selectAgent, setFocusedEmployee, updateAgent } =
    useWorkspaceStore(
      useShallow((s) => ({
        agents: s.agents,
        rooms: s.rooms,
        liveUsage: s.liveUsage,
        refreshLiveUsage: s.refreshLiveUsage,
        selectAgent: s.selectAgent,
        setFocusedEmployee: s.setFocusedEmployee,
        updateAgent: s.updateAgent,
      })),
    );
  const [editingQuota, setEditingQuota] = useState(false);
  const [manualPctDraft, setManualPctDraft] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!menu) return;
    setEditingQuota(false);
    setConfirmDelete(false);
    const live = useWorkspaceStore.getState().agents.find((a) => a.id === menu.agent.id) ?? menu.agent;
    setManualPctDraft(live.manualRemainingPct != null ? String(live.manualRemainingPct) : '');
    void refreshLiveUsage(false, live.clientType === 'muse' && !live.providerId ? 'muse' : undefined);
  }, [menu, refreshLiveUsage]);

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menu, onClose]);

  if (!menu) return null;

  const liveAgent = agents.find((a) => a.id === menu.agent.id) ?? menu.agent;
  const project = rooms.find((room) => room.id === liveAgent.roomId);
  const supportsLocalCli = ['codex', 'grok', 'grok-bot', 'claude-code', 'gemini-cli', 'antigravity', 'qwen-code', 'kimi-code'].includes(
    liveAgent.clientType,
  );
  const sameEmployees = agents.filter(
    (a) => a.clientType === liveAgent.clientType && a.name.toLowerCase() === liveAgent.name.toLowerCase(),
  );
  const hubInputTokens = sameEmployees.reduce((s, a) => s + (a.inputTokens ?? 0), 0);
  const hubOutputTokens = sameEmployees.reduce((s, a) => s + (a.outputTokens ?? 0), 0);
  const hubTotalTokens = hubInputTokens + hubOutputTokens;
  const totalMessages = sameEmployees.reduce((s, a) => s + (a.messageCount ?? 0), 0);

  const quota = quotaFor(liveAgent, liveUsage);
  const binding = liveUsage['muse:' + liveAgent.museQuotaId];
  const isManualPct = liveAgent.manualRemainingPct !== null && liveAgent.manualRemainingPct !== undefined;

  const online =
    !liveAgent.muted &&
    (liveAgent.status === 'online' || liveAgent.status === 'waiting' || liveAgent.status === 'working');
  const brandLabel = CLIENT_META[liveAgent.clientType]?.label || liveAgent.clientType;

  const left = Math.max(12, Math.min(menu.x, window.innerWidth - 316));
  const top = Math.max(12, Math.min(menu.y, window.innerHeight - 580));
  const maxHeight = Math.max(200, window.innerHeight - top - 12);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshLiveUsage(true, liveAgent.clientType === 'muse' && !liveAgent.providerId ? (binding?.source === 'muse-local' ? 'muse' : 'accounts') : undefined);
    } finally {
      setRefreshing(false);
    }
  };

  const saveQuota = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedManual = manualPctDraft.trim() === '' ? null : Number(manualPctDraft);
    for (const a of sameEmployees) {
      await updateAgent(a.id, {
        manualRemainingPct:
          parsedManual !== null && Number.isFinite(parsedManual)
            ? Math.min(100, Math.max(0, Math.round(parsedManual)))
            : null,
      });
    }
    setEditingQuota(false);
  };

  const resetUsage = async () => {
    for (const a of sameEmployees) {
      await updateAgent(a.id, { inputTokens: 0, outputTokens: 0, manualRemainingPct: null });
    }
  };

  const deletePermanently = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    await fetch(`/api/agents/${encodeURIComponent(liveAgent.id)}?permanent=1`, {
      method: 'DELETE',
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50"
      onClick={onClose}
      onContextMenu={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div
        style={{ left, top, maxHeight }}
        onClick={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
        className="fixed w-[300px] overflow-y-auto rounded-2xl border border-slate-200 bg-white shadow-xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-100 bg-[#f8f9fb] px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="relative shrink-0">
              <AgentIcon clientType={liveAgent.clientType} size="sm" />
              <span
                className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-[#f8f9fb] ${
                  liveAgent.status === 'working'
                    ? 'bg-emerald-500 animate-pulse'
                    : online
                      ? 'bg-emerald-500'
                      : 'bg-slate-300'
                }`}
              />
            </span>
            <div className="min-w-0">
              <div className="truncate text-xs font-semibold text-slate-900">{liveAgent.name}</div>
              <div className="text-[10px] text-slate-400">{brandLabel}</div>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => void handleRefresh()}
              title={tr('Refresh quota', '刷新额度')}
              className="rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            </button>
            <button onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="space-y-3 p-3.5">
          {project && liveAgent.clientType==='muse' && <MuseMemberModes key={liveAgent.id} room={project.id} project={project.name} seat={liveAgent.id} />}
          {project && supportsLocalCli && (
            <div className="rounded-lg border border-slate-200 px-1.5 py-1">
              <CliPermissionControl key={liveAgent.id} room={project} agent={liveAgent} />
            </div>
          )}

          {/* Quota */}
          <div className="rounded-xl border border-slate-200/80 bg-slate-50/70 p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="flex items-center gap-1 text-[11px] font-semibold text-slate-700">
                <Gauge className="h-3.5 w-3.5 text-slate-400" />
                {tr('Quota', '剩余额度')}
              </span>
            </div>

            {quota?.source?.startsWith('muse-') && quota.synced ? <MuseQuotaNote quota={quota}/> : quota?.synced && quota.windows && quota.windows.length > 0 ? (
              <div className="space-y-2.5">
                {quota.windows.map((w) => (
                  <div key={w.label}>
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-slate-600">{localizeQuotaWindowLabel(w, lang)}</span>
                      <span className={`font-mono font-bold ${textCls(w.remainingPercent)}`}>
                        {w.remainingPercent}%
                      </span>
                    </div>
                    <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-200/80">
                      <div
                        className={`h-full rounded-full ${barCls(w.remainingPercent)}`}
                        style={{ width: `${w.remainingPercent}%` }}
                      />
                    </div>
                    {w.resetsAt && (
                      <div className="mt-0.5 text-[10px] text-slate-400">
                        {tr('Resets', '重置')}:{' '}
                        {new Date(w.resetsAt).toLocaleString([], {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                    )}
                  </div>
                ))}
                {quota.lastSessionTokens && (
                  <div className="border-t border-slate-200/70 pt-1.5 text-[10px] text-slate-500">
                    {tr('Last', '最近')}: {formatTokens(quota.lastSessionTokens.total)} (In{' '}
                    {formatTokens(quota.lastSessionTokens.input)} / Out{' '}
                    {formatTokens(quota.lastSessionTokens.output)})
                  </div>
                )}
              </div>
            ) : isManualPct && !quota?.synced ? (
              <div>
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-600">{liveAgent.clientType === 'muse' ? tr('Manual', '手动填写') : tr('Remaining', '剩余')}</span>
                  <span className={`font-mono font-bold ${textCls(liveAgent.manualRemainingPct!)}`}>
                    {liveAgent.manualRemainingPct}%
                  </span>
                </div>
                <div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-slate-200/80">
                  <div
                    className={`h-full rounded-full ${barCls(liveAgent.manualRemainingPct!)}`}
                    style={{ width: `${liveAgent.manualRemainingPct}%` }}
                  />
                </div>
              </div>
            ) : liveAgent.clientType === 'muse' ? null : (
              <p className="text-[11px] text-slate-400">{tr('No live quota', '未同步额度')}</p>
            )}
            {liveAgent.clientType === 'muse' && <>
              {quota && !quota.synced && <MuseQuotaNote quota={quota} />}
              <MuseBinding key={liveAgent.id} agent={liveAgent} binding={binding} />
            </>}
          </div>

          {/* Local Token Breakdown */}
          <div>
            <div className="mb-1.5 flex items-center justify-between text-[10px] text-slate-400">
              <span>{tr('Workspace Usage', '协作统计')}</span>
              <span>{formatTokens(hubTotalTokens)} tokens</span>
            </div>
            <div className="grid grid-cols-3 gap-1.5 text-center">
              <div className="rounded-lg border border-slate-100 bg-slate-50/60 px-2 py-1.5">
                <div className="text-[10px] text-slate-400">{tr('Input', '输入')}</div>
                <div className="font-mono text-xs font-semibold text-slate-700">{formatTokens(hubInputTokens)}</div>
              </div>
              <div className="rounded-lg border border-slate-100 bg-slate-50/60 px-2 py-1.5">
                <div className="text-[10px] text-slate-400">{tr('Output', '输出')}</div>
                <div className="font-mono text-xs font-semibold text-slate-700">{formatTokens(hubOutputTokens)}</div>
              </div>
              <div className="rounded-lg border border-slate-100 bg-slate-50/60 px-2 py-1.5">
                <div className="text-[10px] text-slate-400">{tr('Msgs', '发言')}</div>
                <div className="font-mono text-xs font-semibold text-slate-700">{totalMessages}</div>
              </div>
            </div>
          </div>

          {editingQuota && (
            <form onSubmit={saveQuota} className="space-y-2 rounded-xl border border-blue-200 bg-blue-50/50 p-2.5">
              <label className="block space-y-1">
                <span className="text-[10px] text-slate-600">{tr('Remaining %', '剩余额度 %')}</span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={manualPctDraft}
                  onChange={(e) => setManualPctDraft(e.target.value)}
                  placeholder="78"
                  className="w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-900 outline-none focus:border-blue-500"
                />
              </label>
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setEditingQuota(false)}
                  className="rounded px-2 py-1 text-[11px] text-slate-500 hover:bg-white"
                >
                  {tr('Cancel', '取消')}
                </button>
                <button
                  type="submit"
                  className="rounded bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-slate-700"
                >
                  {tr('Save', '保存')}
                </button>
              </div>
            </form>
          )}

          {/* Actions */}
          <div className="flex items-center justify-between gap-1.5 border-t border-slate-100 pt-2">
            {liveAgent.roomId !== '__pool__' ? (
              <button
                onClick={() => {
                  selectAgent(liveAgent.roomId, liveAgent.id);
                  onClose();
                }}
                className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
              >
                <Activity className="h-3 w-3 text-slate-500" />
                {tr('Direct Chat', '单聊')}
              </button>
            ) : (
              <button
                onClick={() => {
                  setFocusedEmployee(`${liveAgent.clientType}:${liveAgent.name.toLowerCase()}`);
                  onClose();
                }}
                className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
              >
                <Activity className="h-3 w-3 text-slate-500" />
                {tr('Details', '详情')}
              </button>
            )}
            <button
              onClick={() => setEditingQuota((v) => !v)}
              title={tr('Set remaining %', '登记剩余 %')}
              className="flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] text-slate-600 hover:bg-slate-50"
            >
              <SlidersHorizontal className="h-3 w-3" />%
            </button>
            <button
              onClick={() => void resetUsage()}
              title={tr('Reset usage', '清零统计')}
              className="rounded-lg border border-slate-200 bg-white p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-700"
            >
              <RotateCcw className="h-3 w-3" />
            </button>
            <button
              onClick={() => void deletePermanently()}
              title={confirmDelete ? tr('Click again to delete', '再次点击确认删除') : tr('Delete permanently', '彻底删除')}
              className={`rounded-lg border px-1.5 py-1.5 text-[11px] transition ${
                confirmDelete
                  ? 'border-rose-300 bg-rose-600 font-medium text-white hover:bg-rose-700'
                  : 'border-slate-200 bg-white text-slate-400 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600'
              }`}
            >
              {confirmDelete ? tr('Confirm', '确认') : <Trash2 className="h-3 w-3" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

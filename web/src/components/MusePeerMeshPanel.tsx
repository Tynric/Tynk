import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Link2,
  Loader2,
  Network,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useI18n } from '../i18n';

export interface MusePeerPanelAccount {
  id: string;
  name: string;
  enabled: boolean;
}

type Topology = 'mesh' | 'star';

interface AccountSummary {
  accountId: string;
  name: string;
  agentName?: string;
  peerCount: number;
  supported: boolean;
  error?: string;
}

interface PairState {
  aId: string;
  aName: string;
  bId: string;
  bName: string;
  status: 'connected' | 'pending_confirm' | 'missing' | 'same_account' | 'unreachable';
}

interface InspectResponse {
  ok: boolean;
  topology: Topology;
  hubAccountId?: string;
  accounts: AccountSummary[];
  pairs: PairState[];
  counts: {
    total: number;
    connected: number;
    pendingConfirm: number;
    missing: number;
    unreachable: number;
  };
  inspectedAt: number;
}

interface ConnectPairResult {
  aId: string;
  aName: string;
  bId: string;
  bName: string;
  outcome: 'already_connected' | 'connected' | 'confirmed_existing' | 'failed';
  error?: string;
  durationMs: number;
}

interface MeshConnectResponse {
  ok: boolean;
  topology: Topology;
  hubAccountId?: string;
  accounts: AccountSummary[];
  results: ConnectPairResult[];
  counts: {
    total: number;
    alreadyConnected: number;
    newlyConnected: number;
    confirmedExisting: number;
    failed: number;
  };
  finishedAt: number;
}

export function MusePeerMeshPanel({
  accounts,
  onAccountsChanged,
}: {
  accounts: MusePeerPanelAccount[];
  onAccountsChanged?: () => void | Promise<unknown>;
}) {
  const { tr } = useI18n();
  const enabledAccounts = useMemo(() => accounts.filter((a) => a.enabled), [accounts]);
  const enabledIdsKey = useMemo(() => enabledAccounts.map((a) => a.id).join(','), [enabledAccounts]);
  const knownIdsRef = useRef<Set<string>>(new Set(enabledAccounts.map((a) => a.id)));

  const [expanded, setExpanded] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>(() => enabledAccounts.map((a) => a.id));
  const [topology, setTopology] = useState<Topology>('mesh');
  const [hubAccountId, setHubAccountId] = useState<string>(() => enabledAccounts[0]?.id ?? '');
  const [inspecting, setInspecting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [inspection, setInspection] = useState<InspectResponse | null>(null);
  const [connectResult, setConnectResult] = useState<MeshConnectResponse | null>(null);
  const [error, setError] = useState('');

  // Only auto-select genuinely newly added accounts; preserve accounts the user explicitly unchecked.
  useEffect(() => {
    const validSet = new Set(enabledAccounts.map((a) => a.id));
    const newlyAdded = enabledAccounts
      .map((a) => a.id)
      .filter((id) => !knownIdsRef.current.has(id));
    knownIdsRef.current = validSet;
    setSelectedIds((prev) => {
      const kept = prev.filter((id) => validSet.has(id));
      if (kept.length === 0 && newlyAdded.length === 0 && prev.length === 0) {
        return enabledAccounts.map((a) => a.id);
      }
      return [...kept, ...newlyAdded.filter((id) => !kept.includes(id))];
    });
    setHubAccountId((prev) => (prev && validSet.has(prev) ? prev : enabledAccounts[0]?.id ?? ''));
  }, [enabledIdsKey, enabledAccounts]);

  if (enabledAccounts.length < 2) return null;

  const activeIds = selectedIds.filter((id) => enabledAccounts.some((a) => a.id === id));
  const resolvedHubId = activeIds.includes(hubAccountId) ? hubAccountId : activeIds[0] ?? '';
  const plannedPairCount =
    activeIds.length < 2
      ? 0
      : topology === 'star'
        ? activeIds.length - 1
        : (activeIds.length * (activeIds.length - 1)) / 2;

  const summaryByAccountId = new Map<string, AccountSummary>();
  for (const s of connectResult?.accounts ?? inspection?.accounts ?? []) {
    summaryByAccountId.set(s.accountId, s);
  }

  const toggleAccount = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    setInspection(null);
    setConnectResult(null);
    setError('');
  };

  const handleInspect = async () => {
    if (activeIds.length < 2) return;
    setError('');
    setInspecting(true);
    setExpanded(true);
    try {
      const res = await fetch('/api/muse-cloud/peers/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountIds: activeIds,
          topology,
          hubAccountId: topology === 'star' ? resolvedHubId : undefined,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to inspect peer links', '检查互联状态失败'));
        return;
      }
      setInspection(data as InspectResponse);
      setConnectResult(null);
      void onAccountsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    } finally {
      setInspecting(false);
    }
  };

  const handleConnectMesh = async () => {
    if (activeIds.length < 2) return;
    setError('');
    setConnecting(true);
    setExpanded(true);
    try {
      const res = await fetch('/api/muse-cloud/peers/mesh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountIds: activeIds,
          topology,
          hubAccountId: topology === 'star' ? resolvedHubId : undefined,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Peer mesh connect failed', '一键互联执行失败'));
        return;
      }
      const meshRes = data as MeshConnectResponse;
      setConnectResult(meshRes);
      void onAccountsChanged?.();
      const unreachableIds = new Set(
        meshRes.accounts.filter((a) => Boolean(a.error) || !a.supported).map((a) => a.accountId),
      );
      const pairs: PairState[] = meshRes.results.map((r) => {
        const isConnected =
          r.outcome === 'already_connected' ||
          r.outcome === 'connected' ||
          r.outcome === 'confirmed_existing';
        const isUnreachable = !isConnected && (unreachableIds.has(r.aId) || unreachableIds.has(r.bId));
        return {
          aId: r.aId,
          aName: r.aName,
          bId: r.bId,
          bName: r.bName,
          status: (isConnected ? 'connected' : isUnreachable ? 'unreachable' : 'missing') as PairState['status'],
        };
      });
      setInspection({
        ok: meshRes.ok,
        topology: meshRes.topology,
        hubAccountId: meshRes.hubAccountId,
        accounts: meshRes.accounts,
        pairs,
        counts: {
          total: meshRes.counts.total,
          connected: pairs.filter((p) => p.status === 'connected').length,
          pendingConfirm: 0,
          missing: pairs.filter((p) => p.status === 'missing').length,
          unreachable: pairs.filter((p) => p.status === 'unreachable').length,
        },
        inspectedAt: meshRes.finishedAt,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    } finally {
      setConnecting(false);
    }
  };

  const busy = inspecting || connecting;
  const neededCount = inspection ? inspection.counts.missing + inspection.counts.pendingConfirm : null;

  return (
    <div className="rounded-lg border border-slate-200/80 bg-slate-50/60">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 items-center gap-1.5 text-left font-medium text-slate-800 hover:text-slate-950"
        >
          <Network className="h-3.5 w-3.5 shrink-0 text-blue-600" />
          <span className="truncate">{tr('Peer Mesh', 'Muse 一键互联')}</span>
          <span className="rounded-full bg-slate-200/70 px-1.5 py-0.5 text-[10px] font-normal text-slate-600">
            {tr(`${activeIds.length} accounts · ${plannedPairCount} links`, `${activeIds.length} 号 · ${plannedPairCount} 条`)}
          </span>
          {inspection && (
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                inspection.counts.connected === inspection.counts.total && inspection.counts.total > 0
                  ? 'bg-emerald-100 text-emerald-700'
                  : 'bg-amber-100 text-amber-700'
              }`}
            >
              {inspection.counts.connected === inspection.counts.total && inspection.counts.total > 0
                ? tr(`${inspection.counts.connected}/${inspection.counts.total} linked`, `${inspection.counts.connected}/${inspection.counts.total} 已全通`)
                : tr(
                    `${inspection.counts.connected}/${inspection.counts.total} linked`,
                    `${inspection.counts.connected}/${inspection.counts.total} 已通`,
                  )}
            </span>
          )}
          {expanded ? (
            <ChevronUp className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={busy || activeIds.length < 2}
            onClick={() => void handleInspect()}
            className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {inspecting ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            {tr('Check', '检查状态')}
          </button>
          <button
            type="button"
            disabled={busy || activeIds.length < 2}
            onClick={() => void handleConnectMesh()}
            className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
          >
            {connecting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Link2 className="h-3 w-3" />}
            {connecting
              ? tr('Connecting…', '互联中…')
              : neededCount && neededCount > 0
                ? tr(`Connect ${neededCount} Missing`, `一键补齐 ${neededCount} 对`)
                : tr('Connect All', '一键两两互联')}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="space-y-2.5 border-t border-slate-200/70 px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-md border border-slate-200 bg-white p-0.5 text-[11px]">
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setTopology('mesh');
                  setInspection(null);
                  setConnectResult(null);
                  setError('');
                }}
                className={`rounded px-2 py-0.5 font-medium transition ${
                  topology === 'mesh' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tr('Full Mesh', '全员两两互联')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setTopology('star');
                  setInspection(null);
                  setConnectResult(null);
                  setError('');
                }}
                className={`rounded px-2 py-0.5 font-medium transition ${
                  topology === 'star' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tr('Star (Hub)', '星型（连总管）')}
              </button>
            </div>

            {topology === 'star' && activeIds.length > 0 && (
              <label className="flex items-center gap-1.5 text-[11px] text-slate-600">
                <span>{tr('Hub', '总管')}</span>
                <select
                  value={resolvedHubId}
                  disabled={busy}
                  onChange={(e) => {
                    setHubAccountId(e.target.value);
                    setInspection(null);
                    setConnectResult(null);
                    setError('');
                  }}
                  className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-800 outline-none focus:border-blue-500"
                >
                  {enabledAccounts
                    .filter((a) => activeIds.includes(a.id))
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.name}
                      </option>
                    ))}
                </select>
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {enabledAccounts.map((acc) => {
              const checked = activeIds.includes(acc.id);
              const info = summaryByAccountId.get(acc.id);
              const isHub = topology === 'star' && resolvedHubId === acc.id;
              return (
                <button
                  key={acc.id}
                  type="button"
                  disabled={busy}
                  onClick={() => toggleAccount(acc.id)}
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition ${
                    checked
                      ? 'border-blue-200 bg-blue-50 text-blue-800'
                      : 'border-slate-200 bg-white text-slate-400 hover:text-slate-600'
                  }`}
                  title={info?.error || acc.name}
                >
                  {isHub && <span className="text-amber-500">★</span>}
                  <span>{acc.name}</span>
                  {info?.agentName && info.agentName !== acc.name && (
                    <span className="text-[10px] text-slate-400">· {info.agentName}</span>
                  )}
                  {info?.error && <AlertCircle className="h-3 w-3 text-rose-500" />}
                </button>
              );
            })}
          </div>

          {error && (
            <div className="flex items-center gap-1.5 text-[11px] text-rose-600">
              <XCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {connectResult && (
            <div
              className={`flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5 text-[11px] ${
                connectResult.ok
                  ? 'border-emerald-200 bg-emerald-50/70 text-emerald-800'
                  : 'border-amber-200 bg-amber-50/70 text-amber-800'
              }`}
            >
              {connectResult.ok ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
              )}
              <span>
                {tr(
                  `Done: ${connectResult.counts.newlyConnected} new, ${connectResult.counts.confirmedExisting} confirmed, ${connectResult.counts.alreadyConnected} already linked${connectResult.counts.failed > 0 ? `, ${connectResult.counts.failed} failed` : ''}`,
                  `完成：新连 ${connectResult.counts.newlyConnected} 对，补确认 ${connectResult.counts.confirmedExisting} 对，原已连 ${connectResult.counts.alreadyConnected} 对${connectResult.counts.failed > 0 ? `，失败 ${connectResult.counts.failed} 对` : ''}`,
                )}
              </span>
            </div>
          )}

          {connectResult && connectResult.results.some((r) => r.outcome === 'failed') && (
            <div className="space-y-1">
              {connectResult.results
                .filter((r) => r.outcome === 'failed')
                .map((r) => (
                  <div
                    key={`${r.aId}-${r.bId}`}
                    className="flex items-start gap-1.5 rounded-md border border-rose-200 bg-rose-50/60 px-2 py-1 text-[11px] text-rose-700"
                  >
                    <XCircle className="mt-0.5 h-3 w-3 shrink-0" />
                    <span>
                      {r.aName} ↔ {r.bName}: {r.error || tr('Failed', '失败')}
                    </span>
                  </div>
                ))}
            </div>
          )}

          {inspection && inspection.pairs.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {inspection.pairs.map((p) => {
                const style =
                  p.status === 'connected'
                    ? 'border-emerald-200/80 bg-emerald-50/70 text-emerald-700'
                    : p.status === 'pending_confirm'
                      ? 'border-amber-200 bg-amber-50 text-amber-700'
                      : p.status === 'missing'
                        ? 'border-slate-200 bg-white text-slate-600'
                        : 'border-rose-200 bg-rose-50 text-rose-600';
                const mark =
                  p.status === 'connected'
                    ? '✓'
                    : p.status === 'pending_confirm'
                      ? '…'
                      : p.status === 'missing'
                        ? '○'
                        : '!';
                return (
                  <span
                    key={`${p.aId}-${p.bId}`}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] ${style}`}
                  >
                    <span>
                      {p.aName} ↔ {p.bName}
                    </span>
                    <span className="font-semibold">{mark}</span>
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

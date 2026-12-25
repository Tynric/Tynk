import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Cloud, ExternalLink, Gauge, Loader2, Plus, RefreshCw, Trash2, XCircle } from 'lucide-react';
import { useI18n } from '../i18n';
import { MusePeerMeshPanel } from './MusePeerMeshPanel';

interface MuseQuotaInfo {
  percentUsed: number;
  percentRemaining: number;
  tierName?: string;
  tierCode?: string;
  isPaid?: boolean;
  quotaStatus?: string;
  resetsAt?: number;
  statusSubtitle?: string;
  usageRowLabel?: string;
  usageRowValueLabel?: string;
  topupBalance?: number;
  topupTotal?: number;
  topupUsedPercent?: number;
  topupRemainingTokens?: number;
  topupTotalTokens?: number;
  topupRowLabel?: string;
  topupRowValueLabel?: string;
  fetchedAt: number;
  error?: string;
}

interface PublicMuseCloudAccount {
  id: string;
  name: string;
  enabled: boolean;
  hasCookie: boolean;
  cookieNames: string[];
  identityRevision?: string;
  viewerId?: string;
  vmName?: string;
  quota?: MuseQuotaInfo;
  lastTestedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export function MuseCloudDirectCard() {
  const { tr } = useI18n();
  const [accounts, setAccounts] = useState<PublicMuseCloudAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('Muse Cloud');
  const [cookieInput, setCookieInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [launchingLogin, setLaunchingLogin] = useState(false);
  const [waitingLogin, setWaitingLogin] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [refreshingAllQuota, setRefreshingAllQuota] = useState(false);
  const [syncingNames, setSyncingNames] = useState(false);
  const [syncNotice, setSyncNotice] = useState('');
  const [refreshingQuotaId, setRefreshingQuotaId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [testNotice, setTestNotice] = useState<{ id: string; ok: boolean; text: string } | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const autoRefreshedRef = useRef(false);

  const fetchAccounts = useCallback(async (): Promise<PublicMuseCloudAccount[]> => {
    try {
      const res = await fetch('/api/muse-cloud/accounts', { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError(
          (typeof data?.error === 'string' && data.error) ||
            tr('Failed to load Muse accounts', '读取 Muse 账号列表失败'),
        );
        return [];
      }
      const list = Array.isArray(data?.accounts) ? (data.accounts as PublicMuseCloudAccount[]) : [];
      setAccounts(list);
      return list;
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error loading Muse accounts', '读取 Muse 账号失败（网络异常）'));
      return [];
    } finally {
      setLoading(false);
    }
  }, [tr]);

  const handleRefreshAllQuota = useCallback(async () => {
    setRefreshingAllQuota(true);
    setError('');
    try {
      const res = await fetch('/api/muse-cloud/quota/refresh', { method: 'POST' });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        if (Array.isArray(data?.accounts)) {
          setAccounts(data.accounts as PublicMuseCloudAccount[]);
        } else {
          await fetchAccounts();
        }
      } else {
        setError((typeof data?.error === 'string' && data.error) || tr('Quota refresh failed', '批量刷新额度失败'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Quota refresh failed', '批量刷新额度失败'));
    } finally {
      setRefreshingAllQuota(false);
    }
  }, [fetchAccounts, tr]);

  const handleSyncAppNames = useCallback(async () => {
    setSyncingNames(true);
    setSyncNotice('');
    setError('');
    try {
      const res = await fetch('/api/muse-cloud/names/sync', { method: 'POST' });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        if (Array.isArray(data?.accounts)) {
          setAccounts(data.accounts as PublicMuseCloudAccount[]);
        } else {
          await fetchAccounts();
        }
        const count = Array.isArray(data?.synced) ? data.synced.length : 0;
        setSyncNotice(
          count > 0
            ? tr(`Synced ${count} account name(s) from Muse App`, `已从 Muse App 同步 ${count} 个账号名称`)
            : tr('All account names already match Muse App', '所有已命名账号均已与 Muse App 一致'),
        );
      } else {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to sync names from Muse App', '同步 Muse App 名称失败'));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Failed to sync names from Muse App', '同步 Muse App 名称失败'));
    } finally {
      setSyncingNames(false);
    }
  }, [fetchAccounts, tr]);

  const handleRefreshAccountQuota = useCallback(
    async (id: string) => {
      setRefreshingQuotaId(id);
      setError('');
      try {
        const res = await fetch(`/api/muse-cloud/accounts/${encodeURIComponent(id)}/quota`, { method: 'POST' });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          setError((typeof data?.error === 'string' && data.error) || tr('Failed to refresh quota', '刷新额度失败'));
        }
        await fetchAccounts();
      } catch (err) {
        setError(err instanceof Error ? err.message : tr('Failed to refresh quota', '刷新额度失败'));
      } finally {
        setRefreshingQuotaId(null);
      }
    },
    [fetchAccounts, tr],
  );

  useEffect(() => {
    void fetchAccounts().then((list) => {
      if (autoRefreshedRef.current) return;
      const needsRefresh = list.some(
        (a) =>
          a.enabled &&
          (!a.quota || Boolean(a.quota.error) || Date.now() - a.quota.fetchedAt > 5 * 60 * 1000),
      );
      if (needsRefresh) {
        autoRefreshedRef.current = true;
        void handleRefreshAllQuota();
      }
    });

    const onLoginResult = (ev: Event) => {
      const detail = (ev as CustomEvent<{
        ok?: boolean;
        cancelled?: boolean;
        savedUnverified?: boolean;
        warning?: string;
        account?: PublicMuseCloudAccount | null;
      }>).detail;
      if (!detail) return;
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
      setWaitingLogin(false);
      if (detail.ok) {
        void fetchAccounts();
        const acc = detail.account;
        if (acc?.id) {
          setTestNotice({
            id: acc.id,
            ok: !detail.savedUnverified,
            text: detail.savedUnverified
              ? tr(
                  `Session saved, but VM handshake needs retry: ${detail.warning || 'please click Test later'}`,
                  `登录态已保存，但云端主机握手暂未通过（${detail.warning || '请稍后点「测试握手」'}）`,
                )
              : tr(
                  `Signed in & verified via Noise_XX${acc.vmName ? ` · VM: ${acc.vmName}` : ''}`,
                  `已自动登录并通过 Noise_XX 加密握手${acc.vmName ? ` · VM: ${acc.vmName}` : ''}`,
                ),
          });
        }
      }
    };
    window.addEventListener('tynk-muse-login-result', onLoginResult);

    return () => {
      window.removeEventListener('tynk-muse-login-result', onLoginResult);
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [fetchAccounts, handleRefreshAllQuota, tr]);

  const parseJsonSafe = async (res: Response): Promise<Record<string, unknown> | null> => {
    const raw = await res.text();
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  const staleHubError = () =>
    tr(
      'Hub server is still on an older version. Click "Stop Hub & Quit" from the menu bar, then reopen Tynk.',
      '后台 Hub 还在运行旧版本，请先在顶部菜单栏点「完全停止」，再重新打开 Tynk。',
    );

  const handleOpenLoginWindow = async (target?: { id?: string; name?: string }) => {
    setError('');
    setLaunchingLogin(true);
    const baselineRevisions = new Map(accounts.map((a) => [a.id, a.identityRevision || '']));
    try {
      const res = await fetch('/api/muse-cloud/login-window', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: target?.id,
          name: target?.name,
        }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        if (res.status === 404 && !data) {
          setError(staleHubError());
          return;
        }
        setError(
          (typeof data?.error === 'string' && data.error) ||
            tr('Failed to open Muse login window', '无法打开 Muse 登录窗口'),
        );
        return;
      }
      setWaitingLogin(true);
      if (pollRef.current) clearInterval(pollRef.current);
      const started = Date.now();
      pollRef.current = setInterval(async () => {
        if (Date.now() - started > 5 * 60 * 1000) {
          if (pollRef.current) clearInterval(pollRef.current);
          pollRef.current = null;
          setWaitingLogin(false);
          return;
        }
        const list = await fetchAccounts();
        // Only detect genuine new account or changed identityRevision (never false-trigger on quota refresh).
        const fresh = list.find((a) => {
          if (!baselineRevisions.has(a.id)) return true;
          const prevRev = baselineRevisions.get(a.id);
          return Boolean(a.identityRevision && a.identityRevision !== prevRev);
        });
        if (fresh) {
          if (pollRef.current) clearInterval(pollRef.current);
          pollRef.current = null;
          setWaitingLogin(false);
          setTestNotice({
            id: fresh.id,
            ok: !fresh.lastError,
            text: fresh.lastError
              ? tr(
                  `Session saved, but VM handshake needs retry: ${fresh.lastError}`,
                  `登录态已保存，但云端主机握手暂未通过（${fresh.lastError}）`,
                )
              : tr(
                  `Signed in & verified via Noise_XX${fresh.vmName ? ` · VM: ${fresh.vmName}` : ''}`,
                  `已自动登录并通过 Noise_XX 加密握手${fresh.vmName ? ` · VM: ${fresh.vmName}` : ''}`,
                ),
          });
        }
      }, 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    } finally {
      setLaunchingLogin(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const res = await fetch('/api/muse-cloud/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: editingId ?? undefined,
          name: name.trim(),
          cookieInput: cookieInput.trim() || undefined,
        }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        if (res.status === 404 && !data) {
          setError(staleHubError());
          return;
        }
        setError(
          (typeof data?.error === 'string' && data.error) || tr('Failed to save account', '保存失败'),
        );
        return;
      }
      setShowForm(false);
      setEditingId(null);
      setName('Muse Cloud');
      setCookieInput('');
      await fetchAccounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (acc: PublicMuseCloudAccount) => {
    setError('');
    try {
      const res = await fetch(`/api/muse-cloud/accounts/${encodeURIComponent(acc.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !acc.enabled }),
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to update account', '切换账号状态失败'));
        return;
      }
      await fetchAccounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    }
  };

  const handleDelete = async (id: string) => {
    setError('');
    try {
      const res = await fetch(`/api/muse-cloud/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to delete account', '删除账号失败'));
        return;
      }
      setTestNotice((prev) => (prev?.id === id ? null : prev));
      await fetchAccounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    setTestNotice(null);
    try {
      const res = await fetch(`/api/muse-cloud/accounts/${encodeURIComponent(id)}/test`, {
        method: 'POST',
      });
      const data = await parseJsonSafe(res);
      if (res.ok && data?.ok) {
        const latencyMs = typeof data.latencyMs === 'number' ? data.latencyMs : 0;
        const vmName = typeof data.vmName === 'string' ? data.vmName : '';
        setTestNotice({
          id,
          ok: true,
          text: tr(
            `Noise_XX handshake succeeded (${latencyMs}ms)${vmName ? ` · VM: ${vmName}` : ''}`,
            `Noise_XX 加密握手成功（${latencyMs}ms）${vmName ? ` · VM: ${vmName}` : ''}`,
          ),
        });
      } else {
        setTestNotice({
          id,
          ok: false,
          text:
            res.status === 404 && !data
              ? staleHubError()
              : (typeof data?.error === 'string' && data.error) ||
                tr('Connection test failed', '连通性测试失败'),
        });
      }
      await fetchAccounts();
    } catch (err) {
      setTestNotice({
        id,
        ok: false,
        text: err instanceof Error ? err.message : tr('Connection test failed', '连通性测试失败'),
      });
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-slate-200/90 bg-white p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="shrink-0">
          <div className="flex items-center gap-1.5 font-semibold text-slate-900">
            <Cloud className="h-3.5 w-3.5 shrink-0 text-blue-600" />
            <span className="whitespace-nowrap">{tr('Muse Free App / Web Direct', 'Muse 免费 App / 网页版直连')}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {accounts.length > 0 && (
            <>
              <button
                type="button"
                disabled={syncingNames}
                onClick={() => void handleSyncAppNames()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
              >
                {syncingNames ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3 text-blue-600" />}
                {tr('Sync App Names', '同步 App 名称')}
              </button>
              <button
                type="button"
                disabled={refreshingAllQuota}
                onClick={() => void handleRefreshAllQuota()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
              >
                {refreshingAllQuota ? <Loader2 className="h-3 w-3 animate-spin" /> : <Gauge className="h-3 w-3 text-blue-600" />}
                {tr('Refresh Quota', '刷新额度')}
              </button>
            </>
          )}
          <button
            type="button"
            disabled={launchingLogin}
            onClick={() => void handleOpenLoginWindow()}
            className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-blue-500 disabled:opacity-50"
          >
            {launchingLogin ? <Loader2 className="h-3 w-3 animate-spin" /> : <ExternalLink className="h-3 w-3" />}
            {accounts.length > 0
              ? tr('Add Another Account', '添加新 Muse 账号')
              : tr('Sign in to Muse', '一键弹窗登录')}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowForm((v) => !v);
              setEditingId(null);
              setName('Muse Cloud');
              setCookieInput('');
              setError('');
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 transition hover:bg-slate-50"
          >
            <Plus className="h-3 w-3" />
            {tr('Paste Cookie', '手动粘贴')}
          </button>
        </div>
      </div>

      {waitingLogin && (
        <div className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-2 text-[11px] text-blue-800">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-600" />
          <span>
            {tr(
              'Muse sign-in window opened. Sign in with your free Muse account—cookies will import automatically.',
              '已打开 Muse 登录窗口，请登录你的免费 Muse 账号，登录成功后会自动导入并完成握手测试…',
            )}
          </span>
        </div>
      )}

      {syncNotice && <div className="text-[11px] text-emerald-700">{syncNotice}</div>}

      {error && !showForm && <div className="text-[11px] text-rose-600">{error}</div>}

      {showForm && (
        <form onSubmit={(e) => void handleSave(e)} className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/80 p-3">
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-slate-700">{tr('Account Name', '账号名称')}</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Muse Cloud"
              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-slate-700">
              {tr('Browser Cookie / cURL / Cookie-Editor JSON', '浏览器 Cookie（支持请求头 / Copy as cURL / Cookie-Editor JSON）')}
            </span>
            <textarea
              rows={3}
              value={cookieInput}
              onChange={(e) => setCookieInput(e.target.value)}
              placeholder={
                editingId
                  ? tr('Leave blank to keep existing Cookie, or paste new Cookie to replace…', '留空保留现有 Cookie，或粘贴新 Cookie 替换…')
                  : tr('Paste Cookie header or Copy as cURL here…', '粘贴 Cookie 请求头或 Copy as cURL…')
              }
              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-[11px] text-slate-800 outline-none focus:border-blue-500"
            />
          </label>
          <div className="text-[10px] text-slate-500">
            {tr('Stored locally with 0600 permissions only. Never sent to third-party servers.', '仅保存在本机 0600 权限文件中，不会上传到任何第三方服务器。')}
          </div>
          {error && <div className="text-[11px] text-rose-600">{error}</div>}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setShowForm(false);
                setEditingId(null);
                setError('');
              }}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
            >
              {tr('Cancel', '取消')}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-blue-500 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3 w-3 animate-spin" />}
              {tr('Save', '保存')}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="py-2 text-[11px] text-slate-400">{tr('Loading…', '加载中…')}</div>
      ) : accounts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/60 px-3 py-3 text-[11px] text-slate-500">
          {tr('Not signed in yet. Click "Sign in to Muse" above to connect your free Muse account in one step.', '暂未登录 Muse。直接点右上角蓝色「一键弹窗登录」，输账号密码即可自动接好。')}
        </div>
      ) : (
        <div className="divide-y divide-slate-100 rounded-lg border border-slate-200/80">
          {accounts.map((acc) => {
            const isTesting = testingId === acc.id;
            const notice = testNotice?.id === acc.id ? testNotice : null;
            return (
              <div key={acc.id} className="space-y-1.5 px-3 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-medium text-slate-900">{acc.name}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          acc.enabled
                            ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                            : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {acc.enabled ? tr('Active', '已启用') : tr('Paused', '已停用')}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-[10px] text-slate-400">
                      {tr('Cookies: ', '已存 Cookie 键：')}
                      {acc.cookieNames.slice(0, 4).join(', ')}
                      {acc.cookieNames.length > 4 ? ` (+${acc.cookieNames.length - 4})` : ''}
                      {acc.vmName ? ` · VM: ${acc.vmName}` : ''}
                    </div>
                    {acc.quota && (
                      <div className="mt-1.5 space-y-1">
                        {(!acc.quota.error || acc.quota.tierName || acc.quota.percentUsed > 0 || acc.quota.topupRemainingTokens != null) && (
                          <>
                            <div className="flex flex-wrap items-center gap-2 text-[10px]">
                              {acc.quota.tierName && (
                                <span className="rounded bg-slate-100 px-1.5 py-0.5 font-medium text-slate-600">
                                  {acc.quota.tierName}
                                </span>
                              )}
                              <span
                                className={`font-semibold ${
                                  acc.quota.percentUsed >= 90
                                    ? 'text-rose-600'
                                    : acc.quota.percentUsed >= 70
                                      ? 'text-amber-600'
                                      : 'text-emerald-700'
                                }`}
                              >
                                {tr(
                                  `Weekly ${acc.quota.percentRemaining}% left (${acc.quota.percentUsed}% used)`,
                                  `周额度剩余 ${acc.quota.percentRemaining}%（已用 ${acc.quota.percentUsed}%）`,
                                )}
                              </span>
                              {acc.quota.topupRemainingTokens != null && (
                                <span className="rounded bg-sky-50 px-1.5 py-0.5 font-mono font-semibold text-sky-700">
                                  {tr(
                                    `Permanent ${acc.quota.topupRemainingTokens >= 1e9 ? `${Math.round((acc.quota.topupRemainingTokens / 1e9) * 10) / 10}B` : `${Math.round(acc.quota.topupRemainingTokens / 1e6)}M`} left`,
                                    `永久剩余 ${acc.quota.topupRemainingTokens >= 1e8 ? `${Math.round((acc.quota.topupRemainingTokens / 1e8) * 10) / 10}亿` : `${Math.round(acc.quota.topupRemainingTokens / 1e4)}万`}`,
                                  )}
                                </span>
                              )}
                              {(acc.quota.statusSubtitle || acc.quota.resetsAt) && (
                                <span className="text-slate-400">
                                  {acc.quota.statusSubtitle ||
                                    tr(
                                      `Resets ${new Date(acc.quota.resetsAt! * 1000).toLocaleDateString()}`,
                                      `${new Date(acc.quota.resetsAt! * 1000).toLocaleDateString()} 重置`,
                                    )}
                                </span>
                              )}
                              <button
                                type="button"
                                disabled={refreshingQuotaId === acc.id || refreshingAllQuota}
                                onClick={() => void handleRefreshAccountQuota(acc.id)}
                                className="inline-flex items-center gap-0.5 text-slate-400 hover:text-blue-600 disabled:opacity-50"
                                title={tr('Refresh this account quota', '刷新此账号额度')}
                              >
                                <RefreshCw className={`h-2.5 w-2.5 ${refreshingQuotaId === acc.id ? 'animate-spin' : ''}`} />
                                <span>{new Date(acc.quota.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                              </button>
                            </div>
                            <div className="h-1.5 w-full max-w-[260px] overflow-hidden rounded-full bg-slate-100">
                              <div
                                className={`h-full rounded-full transition-all ${
                                  acc.quota.percentUsed >= 90
                                    ? 'bg-rose-500'
                                    : acc.quota.percentUsed >= 70
                                      ? 'bg-amber-500'
                                      : 'bg-emerald-500'
                                }`}
                                style={{ width: `${Math.min(100, Math.max(0, acc.quota.percentUsed))}%` }}
                              />
                            </div>
                          </>
                        )}
                        {acc.quota.error && (
                          <div className="text-[10px] text-amber-600">
                            {tr('Quota refresh warning: ', '额度刷新异常（已保留上次读数）：')}
                            {acc.quota.error}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={isTesting}
                      onClick={() => void handleTest(acc.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {isTesting ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                      {tr('Test', '测试握手')}
                    </button>
                    <button
                      type="button"
                      disabled={launchingLogin}
                      onClick={() => void handleOpenLoginWindow({ id: acc.id, name: acc.name })}
                      className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {tr('Re-login', '重新登录')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(acc.id);
                        setName(acc.name);
                        setCookieInput('');
                        setError('');
                        setShowForm(true);
                      }}
                      className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                    >
                      {tr('Edit', '改名')}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleToggle(acc)}
                      className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                    >
                      {acc.enabled ? tr('Pause', '停用') : tr('Enable', '启用')}
                    </button>
                    <button
                      type="button"
                      aria-label={tr('Delete account', '删除账号')}
                      onClick={() => void handleDelete(acc.id)}
                      className="rounded-md border border-rose-200 bg-rose-50/60 p-1 text-rose-600 hover:bg-rose-100"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
                {notice && (
                  <div
                    className={`flex items-center gap-1.5 text-[11px] ${
                      notice.ok ? 'text-emerald-700' : 'text-rose-600'
                    }`}
                  >
                    {notice.ok ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <XCircle className="h-3.5 w-3.5 shrink-0" />}
                    <span className="break-all">{notice.text}</span>
                  </div>
                )}
                {!notice && acc.lastError && (
                  <div className="text-[11px] text-rose-600">{acc.lastError}</div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {!loading && accounts.length >= 2 && (
        <MusePeerMeshPanel accounts={accounts} onAccountsChanged={fetchAccounts} />
      )}
    </div>
  );
}

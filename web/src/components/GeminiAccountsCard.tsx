import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import { useI18n } from '../i18n';

interface PublicGeminiAccount {
  id: string;
  name: string;
  model?: string;
  enabled: boolean;
  authenticated: boolean;
  authUpdatedAt?: number;
  email?: string;
  lastTestedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export function GeminiAccountsCard({ refreshSignal }: { refreshSignal?: number } = {}) {
  const { tr } = useI18n();
  const [cliInstalled, setCliInstalled] = useState<boolean | null>(null);
  const [accounts, setAccounts] = useState<PublicGeminiAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [model, setModel] = useState('');
  const [saving, setSaving] = useState(false);
  const [loggingInId, setLoggingInId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ id: string; ok: boolean; text: string } | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const fetchAccounts = useCallback(async (): Promise<PublicGeminiAccount[]> => {
    try {
      const res = await fetch('/api/gemini-accounts', { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to load Gemini accounts', '读取 Gemini 多账号失败'));
        return [];
      }
      setCliInstalled(Boolean(data?.cliInstalled));
      const list = Array.isArray(data?.accounts) ? (data.accounts as PublicGeminiAccount[]) : [];
      setAccounts(list);
      return list;
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error loading Gemini accounts', '读取 Gemini 多账号失败（网络异常）'));
      return [];
    } finally {
      setLoading(false);
    }
  }, [tr]);

  useEffect(() => {
    void fetchAccounts();
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [fetchAccounts, refreshSignal]);

  const startLoginPoll = (id: string, baseline?: { authenticated: boolean; authUpdatedAt?: number }) => {
    if (pollRef.current) clearInterval(pollRef.current);
    const started = Date.now();
    const wasAuthenticated = Boolean(baseline?.authenticated);
    const prevAuthUpdatedAt = baseline?.authUpdatedAt ?? 0;
    setLoggingInId(id);
    pollRef.current = setInterval(async () => {
      if (Date.now() - started > 5 * 60 * 1000) {
        if (pollRef.current) clearInterval(pollRef.current);
        pollRef.current = null;
        setLoggingInId(null);
        return;
      }
      const list = await fetchAccounts();
      const found = list.find((a) => a.id === id);
      const freshlySignedIn = Boolean(
        found?.authenticated &&
          (!wasAuthenticated || (found.authUpdatedAt ?? 0) > prevAuthUpdatedAt),
      );
      if (freshlySignedIn && found) {
        if (pollRef.current) clearInterval(pollRef.current);
        pollRef.current = null;
        setLoggingInId(null);
        setNotice({
          id,
          ok: true,
          text: tr(
            `Signed in${found.email ? ` (${found.email})` : ''}`,
            `登录成功${found.email ? `（${found.email}）` : ''}`,
          ),
        });
      }
    }, 2000);
  };

  const handleLogin = async (id: string) => {
    setError('');
    setNotice(null);
    const existing = accounts.find((a) => a.id === id);
    try {
      const res = await fetch(`/api/gemini-accounts/${encodeURIComponent(id)}/login`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to open login terminal', '打开登录终端失败'));
        return;
      }
      startLoginPoll(id, existing ? { authenticated: existing.authenticated, authUpdatedAt: existing.authUpdatedAt } : undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const isNew = !editingId;
      const res = await fetch('/api/gemini-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: editingId ?? undefined,
          name: name.trim() || undefined,
          model: model.trim(),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to save account', '保存失败'));
        return;
      }
      setShowForm(false);
      setEditingId(null);
      setName('');
      setModel('');
      await fetchAccounts();
      if (isNew && data?.account?.id && cliInstalled) {
        void handleLogin(String(data.account.id));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (acc: PublicGeminiAccount) => {
    setError('');
    try {
      const res = await fetch(`/api/gemini-accounts/${encodeURIComponent(acc.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !acc.enabled }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to update account', '更新账号状态失败'));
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
      const res = await fetch(`/api/gemini-accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setError((typeof data?.error === 'string' && data.error) || tr('Failed to delete account', '删除账号失败'));
        return;
      }
      setNotice((prev) => (prev?.id === id ? null : prev));
      if (loggingInId === id) {
        if (pollRef.current) clearInterval(pollRef.current);
        pollRef.current = null;
        setLoggingInId(null);
      }
      await fetchAccounts();
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Network error', '网络错误'));
    }
  };

  const handleTest = async (id: string) => {
    setTestingId(id);
    setNotice(null);
    try {
      const res = await fetch(`/api/gemini-accounts/${encodeURIComponent(id)}/test`, {
        method: 'POST',
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        const latencyMs = typeof data.latencyMs === 'number' ? data.latencyMs : 0;
        const email = typeof data.email === 'string' ? data.email : '';
        setNotice({
          id,
          ok: true,
          text: tr(
            `Verified (${latencyMs}ms)${email ? ` · ${email}` : ''}`,
            `连通成功（${latencyMs}ms）${email ? ` · ${email}` : ''}`,
          ),
        });
      } else {
        setNotice({
          id,
          ok: false,
          text: (typeof data?.error === 'string' && data.error) || tr('Test failed', '测试失败'),
        });
      }
      await fetchAccounts();
    } catch (err) {
      setNotice({
        id,
        ok: false,
        text: err instanceof Error ? err.message : tr('Test failed', '测试失败'),
      });
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div className="space-y-3 rounded-xl border border-slate-200/90 bg-white p-4 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 font-semibold text-slate-900">
            <Sparkles className="h-3.5 w-3.5 text-indigo-600" />
            <span>{tr('Gemini CLI Multi-Account (Google)', 'Gemini CLI 多账号（独立 Google 账号）')}</span>
          </div>
          <p className="mt-0.5 text-[11px] text-slate-500">
            {tr(
              'Isolated via GEMINI_CLI_HOME per Google account. Separate from your default CLI login; each Google account becomes an employee.',
              '按账号独立隔离登录态（含 Google AI Pro / 个人号），与本机默认 CLI 登录互不冲突，每个账号自动成为独立员工。',
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={() => void fetchAccounts()}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
            title={tr('Refresh status', '刷新状态')}
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => {
              setShowForm((v) => !v);
              setEditingId(null);
              setName('');
              setModel('');
              setError('');
            }}
            className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-indigo-500"
          >
            <Plus className="h-3 w-3" />
            {tr('Add Google Account', '添加 Google 账号')}
          </button>
        </div>
      </div>

      {cliInstalled === false && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-[11px] text-amber-800">
          {tr(
            'Local gemini CLI not detected. Install @google/gemini-cli first.',
            '未检测到本机 gemini CLI，请先安装 @google/gemini-cli。',
          )}
        </div>
      )}

      {loggingInId && (
        <div className="flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-[11px] text-indigo-800">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-600" />
          <span>
            {tr(
              'Terminal opened for isolated Google OAuth sign-in. Complete sign-in in browser, then type /quit to close.',
              '已打开独立终端窗口：在终端中选择 Google 登录并在浏览器完成授权，完成后输入 /quit 关闭即可自动识别…',
            )}
          </span>
        </div>
      )}

      {error && !showForm && <div className="text-[11px] text-rose-600">{error}</div>}

      {showForm && (
        <form onSubmit={(e) => void handleSave(e)} className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50/80 p-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-slate-700">{tr('Account Name', '员工 / 账号名')}</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tr('e.g. Gemini Pro', '例如：Gemini 会员号')}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-indigo-500"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-slate-700">{tr('Default Model (Optional)', '默认模型（可选）')}</span>
              <input
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder={tr('Leave blank for CLI default', '留空使用 Gemini CLI 默认模型')}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-indigo-500"
              />
            </label>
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
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving && <Loader2 className="h-3 w-3 animate-spin" />}
              {editingId ? tr('Save', '保存') : tr('Create & Sign in', '创建并登录')}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="py-2 text-[11px] text-slate-400">{tr('Loading…', '加载中…')}</div>
      ) : accounts.length === 0 ? (
        <div className="rounded-lg border border-dashed border-slate-200 bg-slate-50/60 px-3 py-2.5 text-[11px] text-slate-500">
          {tr(
            'No isolated Google accounts yet. Click "Add Google Account" to sign in each Gemini / Google AI Pro account separately.',
            '暂未添加独立 Google 账号。点右上角「添加 Google 账号」，可分别登录多个 Gemini / Google 会员号。',
          )}
        </div>
      ) : (
        <div className="divide-y divide-slate-100 rounded-lg border border-slate-200/80">
          {accounts.map((acc) => {
            const isTesting = testingId === acc.id;
            const itemNotice = notice?.id === acc.id ? notice : null;
            return (
              <div key={acc.id} className="space-y-1.5 px-3 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-medium text-slate-900">{acc.name}</span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          !acc.enabled
                            ? 'bg-slate-100 text-slate-500'
                            : acc.authenticated
                              ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                              : 'bg-amber-50 text-amber-700 ring-1 ring-amber-200'
                        }`}
                      >
                        {!acc.enabled
                          ? tr('Paused', '已停用')
                          : acc.authenticated
                            ? tr('Signed in', '已登录')
                            : tr('Sign-in needed', '待登录')}
                      </span>
                      {acc.model && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-600">
                          {acc.model}
                        </span>
                      )}
                    </div>
                    {acc.email && (
                      <div className="mt-0.5 truncate text-[10px] text-slate-500">{acc.email}</div>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!cliInstalled}
                      onClick={() => void handleLogin(acc.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50/70 px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-100 disabled:opacity-50"
                    >
                      <ExternalLink className="h-3 w-3" />
                      {acc.authenticated ? tr('Re-login', '重新登录') : tr('Sign in', '登录')}
                    </button>
                    <button
                      type="button"
                      disabled={isTesting || !acc.authenticated || !cliInstalled}
                      onClick={() => void handleTest(acc.id)}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {isTesting ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                      {tr('Test', '测试')}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(acc.id);
                        setName(acc.name);
                        setModel(acc.model ?? '');
                        setError('');
                        setShowForm(true);
                      }}
                      className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                    >
                      {tr('Edit', '编辑')}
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
                {itemNotice && (
                  <div
                    className={`flex items-center gap-1.5 text-[11px] ${
                      itemNotice.ok ? 'text-emerald-700' : 'text-rose-600'
                    }`}
                  >
                    {itemNotice.ok ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <XCircle className="h-3.5 w-3.5 shrink-0" />}
                    <span className="break-all">{itemNotice.text}</span>
                  </div>
                )}
                {!itemNotice && acc.lastError && (
                  <div className="text-[11px] text-rose-600">{acc.lastError}</div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { Lock, RefreshCw, ShieldCheck } from 'lucide-react';
import { useI18n } from '../i18n';

interface DeviceViewPayload {
  readOnly: boolean;
  publicExposureEnabled: boolean;
  device: { id: string; label: string; scope: 'read_only' | 'approve' };
  rooms: Array<{ id: string; name: string; paused: boolean; seqCounter: number }>;
  publicMessages: Array<{ id: string; seq: number; roomId: string; senderName: string; content: string; createdAt: number }>;
  pendingApprovals: Array<{ roomId: string; taskId: string; title: string; criteria: string; risk: string; revision: number }>;
}

export function DeviceCompanionView() {
  const { tr } = useI18n();
  const [token, setToken] = useState(() => sessionStorage.getItem('tynk:device_token') || '');
  const [view, setView] = useState<DeviceViewPayload | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const fetchView = useCallback(
    async (rawToken: string) => {
      const clean = rawToken.trim();
      if (!clean) return;
      setLoading(true);
      setError('');
      try {
        const res = await fetch('/api/devices/view', {
          headers: { 'X-Device-Token': clean },
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          setView(null);
          throw new Error(data?.error || `HTTP ${res.status}`);
        }
        sessionStorage.setItem('tynk:device_token', clean);
        setView(data as DeviceViewPayload);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (token) void fetchView(token);
  }, []);

  return (
    <div className="min-h-screen bg-[#f7f7f6] px-4 py-6 text-slate-900">
      <div className="mx-auto max-w-2xl space-y-4">
        <header className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white px-4 py-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-emerald-600" />
            <div>
              <h1 className="text-sm font-semibold">{tr('Tynk Trusted Device View', 'Tynk 可信设备视图')}</h1>
              <p className="text-[11px] text-slate-500">
                {tr('Public progress only · Private chats are never shown', '仅展示公开项目进展 · 不显示任何私聊内容')}
              </p>
            </div>
          </div>
          {view && (
            <button
              type="button"
              disabled={loading}
              onClick={() => void fetchView(token)}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs hover:bg-slate-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              {tr('Refresh', '刷新')}
            </button>
          )}
        </header>

        {!view ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void fetchView(token);
            }}
            className="space-y-3 rounded-2xl border border-slate-200 bg-white p-5"
          >
            <div className="flex items-center gap-2 text-sm font-medium">
              <Lock className="h-4 w-4 text-slate-500" />
              {tr('Enter trusted device token', '输入可信设备令牌')}
            </div>
            <input
              type="password"
              aria-label={tr('Trusted device token', '可信设备令牌')}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="td_..."
              className="w-full rounded-lg border border-slate-200 px-3 py-2 font-mono text-xs outline-none focus:border-slate-400"
            />
            {error && (
              <p role="alert" className="text-xs text-rose-600">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={loading || !token.trim()}
              className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {loading ? tr('Connecting…', '连接中…') : tr('Open read-only view', '打开受限视图')}
            </button>
          </form>
        ) : (
          <>
            {error && (
              <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {error}
              </p>
            )}
            <section className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="mb-2 flex items-center justify-between text-xs font-medium text-slate-700">
                <span>
                  {tr('Device', '设备')}: {view.device.label} ({view.readOnly ? tr('Read-only', '仅只读') : tr('Approve enabled', '支持审批')})
                </span>
                <span>{view.rooms.length} {tr('project(s)', '个项目')}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {view.rooms.map((r) => (
                  <span key={r.id} className="rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-700">
                    {r.name} {r.paused ? tr('(Paused)', '（已暂停）') : ''}
                  </span>
                ))}
              </div>
            </section>

            {view.pendingApprovals.length > 0 && (
              <section className="space-y-2 rounded-2xl border border-amber-200 bg-amber-50/70 p-4 text-xs">
                <h2 className="font-semibold text-amber-950">
                  {tr('Pending approvals', '待审批事项')} ({view.pendingApprovals.length})
                </h2>
                {view.pendingApprovals.map((a) => (
                  <div key={a.taskId} className="rounded-xl border border-amber-200 bg-white p-3">
                    <div className="font-medium text-slate-900">{a.title}</div>
                    <p className="mt-1 text-slate-600">{a.criteria}</p>
                    <div className="mt-1 text-[11px] text-slate-500">
                      {tr('Revision', '版本')}: v{a.revision} · {a.risk}
                    </div>
                  </div>
                ))}
              </section>
            )}

            <section className="space-y-2 rounded-2xl border border-slate-200 bg-white p-4 text-xs">
              <h2 className="font-semibold text-slate-800">{tr('Recent public updates', '近期公开动态')}</h2>
              {(view.publicMessages ?? []).length === 0 ? (
                <p className="text-slate-500">{tr('No public messages yet.', '暂无公开消息。')}</p>
              ) : (
                <div className="space-y-2">
                  {(view.publicMessages ?? []).map((m) => (
                    <div key={m.id} className="rounded-xl border border-slate-100 bg-slate-50/70 p-2.5">
                      <div className="text-[11px] font-medium text-slate-600">
                        #{m.seq} · {m.senderName}
                      </div>
                      <p className="mt-1 whitespace-pre-wrap text-slate-800">{m.content}</p>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

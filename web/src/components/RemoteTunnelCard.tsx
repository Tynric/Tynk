import { useEffect, useState } from 'react';
import { Check, Copy, Download, Globe, LoaderCircle, Power, RefreshCw } from 'lucide-react';
import { useI18n } from '../i18n';

export interface TunnelStatus {
  activeMode: 'none' | 'cloudflare' | 'tailscale';
  publicOrigin: string | null;
  mcpUrl: string | null;
  sseUrl: string | null;
  starting: boolean;
  installing: boolean;
  lastError: string | null;
  cloudflaredInstalled: boolean;
  tailscaleInstalled: boolean;
  tailscaleDomain: string | null;
  tailscaleFunnelActive: boolean;
}

export function RemoteTunnelCard({
  onStatusChange,
  compact = false,
}: {
  onStatusChange?: (status: TunnelStatus) => void;
  compact?: boolean;
}) {
  const { tr } = useI18n();
  const [status, setStatus] = useState<TunnelStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [copiedKey, setCopiedKey] = useState('');

  const refresh = async () => {
    try {
      const res = await fetch('/api/tunnel/status', { cache: 'no-store' });
      if (res.ok) {
        const data = (await res.json()) as TunnelStatus;
        setStatus(data);
        onStatusChange?.(data);
      }
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  const copy = async (key: string, value: string) => {
    await navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(''), 1800);
  };

  const startCloudflare = async () => {
    if (busy) return;
    setError('');
    try {
      if (!status?.cloudflaredInstalled) {
        setBusy(tr('Downloading cloudflared…', '正在下载隧道工具…'));
        const dl = await fetch('/api/tunnel/install-cloudflared', { method: 'POST' });
        const dlData = await dl.json();
        if (!dl.ok) throw new Error(dlData.error || tr('Failed to download cloudflared', '下载失败'));
      }
      setBusy(tr('Starting Quick Tunnel…', '正在分配公网地址…'));
      const res = await fetch('/api/tunnel/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'cloudflare' }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || tr('Failed to start tunnel', '开启失败'));
      setStatus(data);
      onStatusChange?.(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : '开启失败');
    } finally {
      setBusy(null);
    }
  };

  const startTailscale = async () => {
    if (busy) return;
    setError('');
    setBusy('正在开启 Tailscale Funnel…');
    try {
      const res = await fetch('/api/tunnel/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'tailscale' }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '开启 Tailscale Funnel 失败');
      setStatus(data);
      onStatusChange?.(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : '开启失败');
    } finally {
      setBusy(null);
    }
  };

  const stopTunnel = async () => {
    if (busy) return;
    setError('');
    setBusy('正在关闭公网穿透…');
    try {
      const res = await fetch('/api/tunnel/stop', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '关闭失败');
      setStatus(data);
      onStatusChange?.(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : '关闭失败');
    } finally {
      setBusy(null);
    }
  };

  const active = status && status.activeMode !== 'none' && status.mcpUrl;

  return (
    <div className={`space-y-2.5 rounded-xl border border-slate-200/90 bg-white ${compact ? 'p-3' : 'p-3.5'} text-xs`}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Globe className="h-3.5 w-3.5 text-slate-500" />
          <span className="font-semibold text-slate-900">{tr('Public Remote Tunnel', '公网远程接入')}</span>
          <span
            className={`h-2 w-2 rounded-full ${active ? 'bg-emerald-500' : 'bg-slate-300'}`}
            title={
              status?.activeMode === 'cloudflare'
                ? 'Cloudflare'
                : status?.activeMode === 'tailscale'
                  ? 'Tailscale'
                  : tr('Off', '未开启')
            }
          />
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          title={tr('Refresh', '刷新')}
          className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </button>
      </div>

      {!active ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => void startCloudflare()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-slate-700 disabled:opacity-50"
          >
            {busy ? (
              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
            ) : status?.cloudflaredInstalled ? (
              <Globe className="h-3.5 w-3.5" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            {busy ||
              (status?.cloudflaredInstalled
                ? tr('Start Quick Tunnel (Cloudflare)', '一键开启公网地址')
                : tr('Download & Start Tunnel', '下载并开启公网地址'))}
          </button>
          {status?.tailscaleInstalled && (
            <button
              type="button"
              disabled={Boolean(busy) || !status.tailscaleDomain}
              onClick={() => void startTailscale()}
              title={status.tailscaleDomain || tr('Sign in to Tailscale first', '请先登录 Tailscale')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-45"
            >
              {tr('Tailscale Funnel', 'Tailscale 固定域名')}
              {status.tailscaleDomain ? ` (${status.tailscaleDomain.split('.')[0]})` : ''}
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="rounded-lg bg-slate-50 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-medium text-slate-500">{tr('Remote MCP URL', '云端 MCP 地址')}</span>
              <button
                type="button"
                onClick={() => void copy('mcp', status.mcpUrl!)}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                {copiedKey === 'mcp' ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
                {copiedKey === 'mcp' ? tr('Copied', '已复制') : tr('Copy', '复制')}
              </button>
            </div>
            <div className="mt-1 truncate font-mono text-[11px] text-slate-800">{status.mcpUrl}</div>
          </div>

          {status.sseUrl && (
            <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-1.5">
              <span className="truncate font-mono text-[10px] text-slate-500">SSE: {status.sseUrl}</span>
              <button
                type="button"
                onClick={() => void copy('sse', status.sseUrl!)}
                className="shrink-0 text-[11px] text-blue-600 hover:underline"
              >
                {copiedKey === 'sse' ? tr('Copied', '已复制') : tr('Copy SSE', '复制 SSE')}
              </button>
            </div>
          )}

          <div className="flex items-center justify-end pt-0.5">
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => void stopTunnel()}
              className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50/70 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
            >
              <Power className="h-3 w-3" />
              {tr('Stop Tunnel', '关闭公网穿透')}
            </button>
          </div>
        </div>
      )}

      {(error || status?.lastError) && (
        <p role="alert" className="text-[11px] text-rose-600">
          {error || status?.lastError}
        </p>
      )}
    </div>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Plus, Shield, Smartphone, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';

interface DeviceGrantItem {
  id: string;
  label: string;
  scope: 'read_only' | 'approve';
  roomIds?: string[];
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  lastUsedAt?: number;
}

export function TrustedDevicesCard() {
  const { tr } = useI18n();
  const [grants, setGrants] = useState<DeviceGrantItem[]>([]);
  const [publicExposure, setPublicExposure] = useState(false);
  const [label, setLabel] = useState('');
  const [scope, setScope] = useState<'read_only' | 'approve'>('read_only');
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/devices/grants');
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.grants)) setGrants(data.grants);
      setPublicExposure(Boolean(data?.publicExposureEnabled));
    } catch {
      // ignore mock or offline errors
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const issue = async () => {
    if (!label.trim()) return;
    setBusy(true);
    setError('');
    setIssuedToken(null);
    try {
      const res = await fetch('/api/devices/grants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: label.trim(), scope }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (typeof data?.token === 'string') setIssuedToken(data.token);
      setLabel('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/devices/grants/${encodeURIComponent(id)}/revoke`, {
        method: 'POST',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyToken = async () => {
    if (!issuedToken) return;
    try {
      await navigator.clipboard.writeText(issuedToken);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const activeGrants = grants.filter((g) => !g.revokedAt);

  return (
    <div className="space-y-3 rounded-xl border border-slate-200/90 p-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-slate-800">
          <Smartphone className="h-3.5 w-3.5 text-slate-600" />
          <span>{tr('Trusted Devices (Read-only & Single-use Approvals)', '可信设备授权（只读查看与单次版本审批）')}</span>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] text-emerald-700">
          <Shield className="h-3 w-3" />
          {publicExposure
            ? tr('Public exposure enabled', '公网已开启')
            : tr('Public exposure off by default', '默认不开启公网暴露')}
        </span>
      </div>

      <p className="text-[11px] leading-relaxed text-slate-500">
        {tr(
          'Issue scoped tokens for another device to view public room progress (?device_view=1) or submit single-use approvals. Private whispers are never exposed, and tokens can be revoked immediately.',
          '签发受限设备令牌供手机/平板打开 ?device_view=1 查看公开项目进展或提交单次审批；绝不包含私聊内容，且可随时立即撤权。',
        )}
      </p>

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label={tr('Device label', '设备名称')}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={tr('e.g. My iPhone / iPad', '例如：我的手机 / 平板')}
          className="min-w-[140px] flex-1 rounded-md border border-slate-200 px-2.5 py-1.5 text-xs outline-none focus:border-slate-400"
        />
        <select
          aria-label={tr('Device permission scope', '设备权限范围')}
          value={scope}
          onChange={(e) => setScope(e.target.value === 'approve' ? 'approve' : 'read_only')}
          className="rounded-md border border-slate-200 bg-white px-2 py-1.5 text-xs"
        >
          <option value="read_only">{tr('Read-only view', '仅只读查看')}</option>
          <option value="approve">{tr('View + Single-use approve', '查看 + 单次审批')}</option>
        </select>
        <button
          type="button"
          disabled={busy || !label.trim()}
          onClick={() => void issue()}
          className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-50"
        >
          <Plus className="h-3.5 w-3.5" />
          {tr('Issue token', '签发设备令牌')}
        </button>
      </div>

      {error && (
        <p role="alert" className="rounded-md bg-rose-50 px-2.5 py-1.5 text-rose-700">
          {error}
        </p>
      )}

      {issuedToken && (
        <div role="status" className="space-y-1.5 rounded-lg border border-amber-200 bg-amber-50/80 p-2.5">
          <div className="font-medium text-amber-950">
            {tr('One-time device token (copy now; only the hash is stored):', '一次性设备令牌（请立即复制，服务端仅存哈希）：')}
          </div>
          <div className="flex items-center gap-2">
            <code data-testid="issued-device-token" className="flex-1 break-all rounded bg-white px-2 py-1 font-mono text-[11px] text-slate-900">
              {issuedToken}
            </code>
            <button
              type="button"
              onClick={() => void copyToken()}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 hover:bg-slate-50"
            >
              {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
              {copied ? tr('Copied', '已复制') : tr('Copy', '复制')}
            </button>
          </div>
        </div>
      )}

      {activeGrants.length === 0 ? (
        <div className="text-[11px] text-slate-400">
          {tr('No active trusted devices.', '当前没有已授权的可信设备。')}
        </div>
      ) : (
        <div className="divide-y divide-slate-100 rounded-lg border border-slate-200/80 bg-white">
          {activeGrants.map((g) => (
            <div key={g.id} className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2">
              <div className="min-w-0">
                <div className="font-medium text-slate-800">{g.label}</div>
                <div className="text-[10px] text-slate-500">
                  {g.scope === 'approve' ? tr('View + Approve', '查看 + 审批') : tr('Read-only', '仅只读')} ·{' '}
                  {new Date(g.createdAt).toLocaleString()}
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void revoke(g.id)}
                className="inline-flex items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 py-1 text-[11px] text-rose-700 hover:bg-rose-100 disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" />
                {tr('Revoke', '立即撤权')}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

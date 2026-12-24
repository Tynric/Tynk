import { GuidedDemo } from './GuidedDemo';
import { useEffect, useState } from 'react';
import { Check, Copy, RefreshCw, Volume2 } from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store';
import {
  chime,
  desktopPlatformLabel,
  desktopVersion,
  isMac,
  nativeBridge,
  sendNative,
  useNotices,
  usesNativeChime,
  type NoticeMode,
} from './desktopBridge';
import type { AgentSeat, Room } from '../types';
import { runQuick } from './quick';

const miniButton =
  'inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const panel = 'divide-y divide-slate-100 rounded-xl border border-slate-200/90 text-xs';
const row = 'flex flex-wrap items-center justify-between gap-2 px-4 py-3';
const tiny = 'text-[11px] leading-relaxed text-slate-500';

interface Diagnostics {
  launchAgent: 'current' | 'other' | 'loaded' | 'undetected' | 'unsupported';
  platform?: string;
  port: number;
  uptime: number;
  node: string;
  build: number | null;
  rollback: boolean;
}

export function HubSettings() {
  const { tr } = useI18n();
  const live = useWorkspaceStore((s) => s.connected);
  const [generation, refresh] = useState(0);
  const [data, setData] = useState<Diagnostics | null>(null);
  const [state, status] = useState<'loading' | 'ok' | 'remote' | 'error'>('loading');
  const [copy, copied] = useState<'ok' | 'error' | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 5000);
    let mounted = true;
    status('loading');
    setData(null);
    copied(null);
    void (async () => {
      try {
        const res = await fetch('/api/diagnostics', { cache: 'no-store', signal: controller.signal });
        if (!res.ok) {
          if (mounted) status(res.status === 403 ? 'remote' : 'error');
          return;
        }
        const info = await res.json();
        if (!mounted) return;
        setData(info);
        status('ok');
      } catch {
        if (mounted) status('error');
      } finally {
        clearTimeout(deadline);
      }
    })();
    return () => {
      mounted = false;
      controller.abort();
      clearTimeout(deadline);
    };
  }, [generation]);
  const launchLabel = {
    current: tr('Running this Hub', '此 Hub 由系统启动'),
    other: tr('Another instance', '运行的是其他实例'),
    loaded: tr('Loaded, no process', '已加载，未运行'),
    undetected: tr('Not detected', '未检测到'),
    unsupported: tr('Not applicable', '不适用'),
  };
  async function copyDetails() {
    if (!data) return;
    try {
      // Keep the clipboard limited to these non-identifying fields.
      const { port, node, uptime, launchAgent, build, rollback } = data;
      await navigator.clipboard.writeText(
        JSON.stringify(
          {
            client: desktopVersion || 'Web',
            port,
            node,
            uptime,
            launchAgent,
            build,
            rollback,
            live,
          },
          null,
          2,
        ),
      );
      copied('ok');
    } catch {
      copied('error');
    }
  }
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold text-slate-800">{tr('System status', '运行状态')}</h2>
        <div className="flex gap-2">
          <button className={miniButton} disabled={!data} onClick={copyDetails}>
            {copy === 'ok' ? <Check size={13} /> : <Copy size={13} />}
            {copy === 'ok' ? tr('Copied', '已复制') : tr('Copy diagnostics', '复制诊断摘要')}
          </button>
          <button
            className={miniButton}
            disabled={state === 'loading'}
            onClick={() => refresh((n) => n + 1)}
          >
            <RefreshCw size={13} className={state === 'loading' ? 'animate-spin' : ''} />
            {tr('Refresh', '刷新')}
          </button>
        </div>
      </div>
      <div className={panel} aria-live="polite">
        <div className={row}>
          <span>{tr('Client', '客户端')}</span>
          <span>{desktopVersion ? `${desktopPlatformLabel} · ${desktopVersion}` : 'Web'}</span>
        </div>
        <div className={row}>
          <span>Hub {data?.build ? '· ' + data.build : ''}</span>
          <span className="inline-flex items-center gap-2">
            <span
              className={
                live ? 'h-2 w-2 rounded-full bg-emerald-500' : 'h-2 w-2 rounded-full bg-amber-500'
              }
            />
            {live ? tr('Live sync', '实时同步中') : tr('Reconnecting', '正在重连')}
          </span>
        </div>
        {data && (
          <>
            {data.platform !== 'win32' && (
              <div className={row}>
                <span>{tr('Launch at login', '登录时启动')}</span>
                <span>{launchLabel[data.launchAgent]}</span>
              </div>
            )}
            <div className={row}>
              <span>{tr('Runtime', '运行环境')}</span>
              <span>
                Node {data.node} · {tr('Port', '端口')} {data.port} · {Math.floor(data.uptime / 60)} min
              </span>
            </div>
            {data.rollback && (
              <p className={row + ' text-amber-700'}>
                {tr(
                  'The last update failed. Running the previous build.',
                  '上次更新启动失败，已使用上一版。',
                )}
              </p>
            )}
          </>
        )}
        {state === 'remote' && (
          <p className={row}>
            {tr('Open Tynk on the host computer for diagnostics.', '请在运行 Hub 的宿主机上查看诊断。')}
          </p>
        )}
        {state === 'error' && (
          <p className={row}>
            {tr(
              'Diagnostics unavailable. Check the Hub version and connection.',
              '无法读取诊断。请检查 Hub 版本和连接。',
            )}
          </p>
        )}
      </div>
      <GuidedDemo />
      {copy === 'error' && (
        <p role="alert" className={tiny}>
          {tr('Unable to copy. Check clipboard permissions.', '复制失败，请检查剪贴板权限。')}
        </p>
      )}
    </section>
  );
}

export function NotificationSettings() {
  const { tr } = useI18n();
  const sound = useWorkspaceStore((s) => s.prefs.soundNotify);
  const updatePrefs = useWorkspaceStore((s) => s.updatePrefs);
  const [mode, setMode] = useNotices();
  const [permission, setPermission] = useState<'ask' | 'granted' | 'denied' | 'checking'>('checking');
  const [audioBlocked, blocked] = useState(false);
  useEffect(() => {
    if (!nativeBridge) return;
    const refresh = () => sendNative('permission');
    const listener = (e: Event) => setPermission((e as CustomEvent).detail.state);
    window.addEventListener('tynk-permission', listener);
    window.addEventListener('focus', refresh);
    refresh();
    return () => {
      window.removeEventListener('tynk-permission', listener);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  function preview() {
    if (usesNativeChime) sendNative('chime');
    else void chime().then((ok) => blocked(!ok));
  }
  return (
    <section className="space-y-2">
      <div className={panel}>
        <div className={row}>
          <label className="inline-flex items-center gap-2">
            <input
              type="checkbox"
              className="accent-slate-800"
              checked={sound}
              onChange={() => {
                updatePrefs({ soundNotify: !sound });
                if (!sound) preview();
              }}
            />
            {tr('Chime for public replies and task updates', '公开回复和任务提醒提示音')}
          </label>
          <button className={miniButton} onClick={preview}>
            <Volume2 size={14} />
            {tr('Preview', '试听')}
          </button>
        </div>
        {nativeBridge && (
          <div className={row}>
            <label htmlFor="tynk-notifications">
              {isMac ? tr('macOS banners', 'macOS 系统通知') : tr('Desktop notifications', '桌面系统通知')}
            </label>
            <select
              id="tynk-notifications"
              className={miniButton}
              value={mode}
              onChange={(e) => {
                const next = e.target.value as NoticeMode;
                setMode(next);
                if (next !== 'off' && permission !== 'granted') sendNative('request');
              }}
            >
              <option value="off">{tr('Off', '关闭')}</option>
              <option value="attention">{tr('Action required', '仅需处理')}</option>
              <option value="all">{tr('Action required and results', '需处理和成果')}</option>
            </select>
          </div>
        )}
      </div>
      {audioBlocked && (
        <p role="alert" className={tiny}>
          {tr('Allow audio in your browser to hear the chime.', '请允许浏览器播放声音。')}
        </p>
      )}
      {nativeBridge && mode !== 'off' && (
        <>
          {permission === 'denied' && (
            <p className="text-xs text-amber-700" role="alert">
              {tr(
                'Enable Tynk in System Settings → Notifications.',
                '请在系统设置 → 通知里允许 Tynk 发送通知。',
              )}
            </p>
          )}
          {permission === 'ask' && (
            <button className={miniButton} onClick={() => sendNative('request')}>
              {tr('Allow notifications', '允许通知')}
            </button>
          )}
          <p className={tiny}>
            {tr(
              'Banners hide project details. Click to open the task or message.',
              '通知隐藏项目内容，点击可打开对应任务或消息。',
            )}
          </p>
        </>
      )}
    </section>
  );
}

export function ConnectionCheck({ room, members }: { room?: Room; members: AgentSeat[] }) {
  const { tr } = useI18n();
  const connected = useWorkspaceStore((s) => s.connected);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{
    ok: boolean;
    count?: number;
    ms?: number;
    remote?: boolean;
    watching?: string[];
  }>();
  async function check() {
    setBusy(true);
    setResult(undefined);
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 8500);
    try {
      const [res, listeners] = await Promise.all([
        fetch('/api/diagnostics/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
          signal: controller.signal,
        }),
        room ? runQuick(room, { op: 'mcp' }, controller.signal).catch(() => undefined) : undefined,
      ]);
      if (res.status === 403) return setResult({ ok: false, remote: true });
      const { ok, count, ms } = await res.json();
      setResult({ ok: Boolean(res.ok && ok), count, ms, watching: listeners?.watching });
    } catch {
      setResult({ ok: false });
    } finally {
      clearTimeout(deadline);
      setBusy(false);
    }
  }
  const listening = members.filter((a) => result?.watching?.includes(a.id));
  return (
    <section className="space-y-2 rounded-xl border border-slate-200/90 px-3.5 py-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-2 font-semibold text-slate-800">
          <span
            className={
              connected ? 'h-2 w-2 rounded-full bg-emerald-500' : 'h-2 w-2 rounded-full bg-amber-500'
            }
          />
          {connected ? tr('Hub connected', '工作台已连接') : tr('Hub reconnecting', '工作台正在重连')}
        </h3>
        <button onClick={check} className={miniButton} disabled={busy}>
          {busy ? <RefreshCw size={13} className="animate-spin" /> : null}
          {busy ? tr('Checking…', '检测中…') : tr('Test MCP', '测试 MCP')}
        </button>
      </div>
      <div className={tiny} aria-live="polite">
        {!result ? (
          tr(
            'Check the local handshake and available tools without calling a model.',
            '仅检查本机握手与工具列表，不调用模型。',
          )
        ) : result.remote ? (
          tr('Run this check on the host computer.', '请在运行 Hub 的宿主机上检测。')
        ) : result.ok ? (
          <span className="text-emerald-700">
            {tr(
              `MCP verified · ${result.count} tools · ${result.ms} ms`,
              `MCP 握手成功 · ${result.count} 个工具 · ${result.ms} 毫秒`,
            )}
          </span>
        ) : (
          <span className="text-amber-700">
            {tr(
              'MCP check failed. Check the Hub version and port, then retry.',
              'MCP 自检未通过。检查 Hub 版本和端口后重试。',
            )}
          </span>
        )}
        {result?.watching && (
          <div>
            {listening.length
              ? tr('Listening now', '当前监听中') + ' · ' + listening.map((a) => a.name).join(', ')
              : tr(
                  'No active listener. Local CLI agents can still wake on demand.',
                  '未发现正在监听的成员，本机 CLI 仍可按需唤醒。',
                )}
          </div>
        )}
      </div>
      <details open={!members.length} className={tiny}>
        <summary className="cursor-pointer font-medium text-slate-700">
          {tr('First connection', '首次接入')}
        </summary>
        <p className="mt-1">
          {tr(
            'Local CLI · Install, sign in and add a member. Send an @mention to verify a reply.',
            '本机 CLI · 安装、登录、加入项目，再用 @ 点名确认能收到回复。',
          )}
        </p>
        <p>
          {tr(
            'MCP · Configure, reload the external client, then use the startup prompt under Manual / Remote.',
            'MCP · 写入配置，重启外部客户端，再粘贴「手动 / 远程配置」中的入座口令。',
          )}
        </p>
      </details>
      <GuidedDemo />
    </section>
  );
}

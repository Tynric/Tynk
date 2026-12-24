import { useState } from 'react';
import type { AgentSeat } from '../types';
import { localizeQuotaNote, useI18n } from '../i18n';
import type { LiveClientQuota } from '../store';

export function MuseQuotaNote({ quota }: { quota: LiveClientQuota }) {
  const { lang, tr } = useI18n();
  const b = quota.balance;
  const time = new Date(quota.updatedAt);
  const label = time.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return (
    <div className="mt-1 text-[11px] leading-relaxed text-slate-500">
      {quota.windows?.map((w) => {
        const weekly = w.label === '周限额';
        const heading = weekly
          ? b?.freePlan
            ? tr('Free · Weekly', '免费版 · 周限额')
            : tr('Weekly limit', '周限额')
          : tr('Additional allowance', '额外的使用额度');
        const reported = weekly || b?.extraUsedPercent != null;
        return (
          <div className="mb-2 space-y-1" key={w.label}>
            <div className="flex justify-between gap-2 text-xs font-medium text-slate-800">
              <span>{heading}</span>
              <span>
                {reported ? tr('Used ', '已使用 ') : tr('Left ', '剩余 ')}
                <b>{reported ? w.usedPercent : w.remainingPercent}%</b>
              </span>
            </div>
            {weekly && (b?.weeklyResetLabel || w.resetsAt) && (
              <div>
                {tr('Resets ', '重置时间 ')}
                {b?.weeklyResetLabel || new Date(w.resetsAt!).toLocaleString()}
              </div>
            )}
            <div className="h-1.5 overflow-hidden rounded-full bg-slate-200">
              <div className="h-full rounded-full bg-blue-600" style={{ width: (reported ? w.usedPercent : w.remainingPercent) + '%' }} />
            </div>
          </div>
        );
      })}
      {b && (
        <div className="mb-1 space-y-0.5 text-xs tabular-nums text-slate-700">
          {b.remainingTokens != null && b.extraUsedPercent == null && b.totalTokens == null && (
            <div>{tr('Additional allowance', '额外的使用额度')}</div>
          )}
          {(
            [
              [tr('Remaining', '剩余'), b.remainingTokens],
              [tr('Used', '已用'), b.usedTokens],
              [tr('Total', '总额'), b.totalTokens],
            ] as const
          ).map(([title, count]) =>
            count == null ? null : (
              <div key={title} className="flex flex-wrap justify-between gap-x-2">
                <span>{title}</span>
                <b title={count.toLocaleString('en-US') + ' Tokens'}>
                  {b.approximate ? tr('≈ ', '约 ') : ''}
                  {lang === 'zh' && b.approximate && count >= 1e8
                    ? `${(count / 1e8).toFixed(2).replace(/\.?0+$/, '')} 亿个词元`
                    : count.toLocaleString('en-US') + ' Tokens'}
                </b>
              </div>
            ),
          )}
          {b.neverExpires && <div>{tr('Never expires', '从不过期')}</div>}
        </div>
      )}
      {localizeQuotaNote(quota, lang)}
      {quota.synced && (
        <span>
          {' '}
          · {tr('As of ', '截至 ')}
          <time dateTime={time.toISOString()}>{label}</time>
        </span>
      )}
    </div>
  );
}

export function MuseBinding({ agent, binding }: { agent: AgentSeat; binding?: LiveClientQuota }) {
  const { tr } = useI18n();
  const [origin, setOrigin] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [link, setLink] = useState('');
  const remote = binding?.source === 'muse-remote';
  if (!agent.museQuotaId) return null;
  async function bind(mode: 'remote' | 'phone' | 'local' | 'off') {
    setBusy(true);
    setStatus('');
    setLink('');
    try {
      const res = await fetch('/api/usage/muse/bind', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: agent.museQuotaId, mode, origin: origin.trim() }),
      });
      if (!res.ok) {
        setStatus(
          res.status === 403
            ? tr('Configure on the Hub computer', '请在运行 Hub 的本机设置')
            : tr('Check your Hub HTTPS address.', '请检查 Hub 的 HTTPS 地址。'),
        );
        return;
      }
      if (mode === 'phone') {
        setLink((await res.json()).link);
        return;
      }
      if (mode === 'remote') {
        const { filename } = await res.json();
        setStatus(
          tr(
            'Folder saved to Downloads. Load it as an unpacked Chrome extension. Optional CLI command ',
            '专属文件夹已保存到下载目录。对方可在 Chrome 加载整个文件夹，或使用命令 ',
          ) +
            'node ' +
            filename,
        );
      }
    } catch {
      setStatus(tr('Unable to connect to the Hub', '无法连接 Hub'));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details
      className="mt-2 text-[11px] text-slate-600"
      onToggle={(e) => {
        if (e.currentTarget.open && !origin)
          void fetch('/api/tunnel/status')
            .then((res) => res.json())
            .then((data) => {
              if (data.publicOrigin) setOrigin((prev) => prev || data.publicOrigin);
            })
            .catch(() => {});
      }}
    >
      <summary className="cursor-pointer text-blue-600">
        {remote
          ? tr('Manage self-reporting', '管理自行上报')
          : binding
            ? tr('Source · This Mac', '额度来源 · 本机')
            : tr('Connect quota source', '绑定额度来源')}
      </summary>
      <div className="mt-2 space-y-2">
        <p>
          {tr(
            'Use a different member name for each Muse account. Matching names share quota across projects.',
            '每个 Muse 账号请用不同的成员名。同名成员跨项目共用额度。',
          )}
        </p>
        {binding?.source !== 'muse-local' && (
          <>
            <label className="block">
              {tr('Hub address reachable by the member', '对方可访问的 Hub 地址')}
              <input
                type="url"
                value={origin}
                onChange={(e) => setOrigin(e.target.value)}
                className="mt-1 w-full rounded border border-slate-300 bg-white px-2 py-1"
                placeholder="https://hub.example.com"
              />
            </label>
            <p>
              {tr(
                'Share the private folder with this member only. Load it as an unpacked extension and select the actual counts on the Muse page. Replacing it revokes the previous key.',
                '文件夹含专属密钥，仅交给该成员。在对方 Chrome 加载已解压的扩展，打开 Muse 网页选取实际读数。重新生成会停用旧密钥。',
              )}
            </p>
            <button
              type="button"
              disabled={busy || !origin.trim()}
              className="rounded bg-blue-600 px-2 py-1 text-white disabled:opacity-50"
              onClick={() => void bind('remote')}
            >
              {remote ? tr('Replace reporter', '重新生成上报工具') : tr('Download reporter', '生成上报工具')}
            </button>
            <button
              type="button"
              className="ml-2 text-blue-600 disabled:opacity-50"
              disabled={busy || !origin.trim()}
              onClick={() => void bind('phone')}
            >
              {tr('Create mobile link', '生成手机链接')}
            </button>
            <p>
              {tr(
                'Each new link or tool revokes the previous one.',
                '新链接和新工具都会替换原绑定，请勿公开分享。',
              )}
            </p>
            {link && (
              <div>
                <input
                  aria-label={tr('Private mobile link', '专属手机链接')}
                  className="w-full rounded border px-1 py-1"
                  readOnly
                  value={link}
                  onFocus={(e) => e.target.select()}
                />
                <button
                  type="button"
                  className="text-blue-600"
                  onClick={() =>
                    void navigator.clipboard.writeText(link).then(
                      () => setStatus(tr('Copied', '已复制')),
                      () => setStatus(tr('Select and copy the link', '请手动复制链接')),
                    )
                  }
                >
                  {tr('Copy link', '复制链接')}
                </button>
              </div>
            )}
          </>
        )}
        {binding ? (
          <button type="button" className="ml-2 text-red-600" disabled={busy} onClick={() => void bind('off')}>
            {tr('Disconnect', '解除绑定')}
          </button>
        ) : (
          <button type="button" className="ml-2 text-blue-600" disabled={busy} onClick={() => void bind('local')}>
            {tr('Use local account', '绑定本机账号')}
          </button>
        )}
        {!binding && (
          <p>{tr('Only one member can use this Mac’s current account.', '绑定本机账号会替换原本机成员。')}</p>
        )}
        {status && (
          <p role="status" className="break-all">
            {status}
          </p>
        )}
      </div>
    </details>
  );
}

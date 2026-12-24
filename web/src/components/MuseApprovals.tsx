import { createPortal } from 'react-dom';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
type Rule = { room?: string; account: string; host: string };
type Mode = 'manual' | 'smart' | 'managed';
type Event = Rule & {
  member: string;
  id: string;
  method: string;
  eligible?: boolean;
  uploadPreview?: string;
  receivePreview?: string;
  reason?: string;
  canDeny?: boolean;
  canRemember?: boolean;
  canTrustPeer?: boolean;
  mode: Mode;
  seat: string;
  time: number;
  status: string;
};
type View = {
  global: Mode;
  allSessions?: boolean;
  autoSafeReads?: boolean;
  globalActive?: number;
  peerAccounts?: string[];
  autoAllAccounts?: string[];
  autoReceiveAccounts?: string[];
  overrides: { seat: string; mode: Mode }[];
  personal: (Rule & { seat: string })[];
  accounts: { key: string; name: string }[];
  active: number;
  failed: boolean;
  rules: Rule[];
  logs: Event[];
  pending: Event[];
};
export function MuseApprovals({
  room,
  open,
  dock,
  notify,
}: {
  room: string;
  open: boolean;
  dock: HTMLElement | null;
  notify: (n: number) => void;
}) {
  const { tr } = useI18n();
  const [view, set] = useState<View>();
  const [key, choose] = useState('');
  const [host, edit] = useState('');
  const [error, fail] = useState('');
  const [hidden, hide] = useState<string[]>([]);
  const [folded, fold] = useState('');
  const [busy, lock] = useState(false);
  const url = '/api/rooms/' + encodeURIComponent(room) + '/muse-approvals';
  useEffect(() => {
    if (busy) return;
    let live = true;
    async function refresh() {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) {
          if (live && res.status === 403) {
            set(undefined);
            notify(0);
          }
          return;
        }
        const data: Partial<View> | null = await res.json().catch(() => null);
        if (!data || !Array.isArray(data.pending) || !Array.isArray(data.accounts)) {
          return;
        }
        const valid = data as View;
        if (live) {
          set(valid);
          notify(valid.pending.length);
        }
      } catch {
        // Keep last known approval view on transient polling errors instead of wiping the panel.
      }
    }
    void refresh();
    const timer = setInterval(refresh, open || view?.active ? 2500 : 6000);
    window.addEventListener('muse-mode', refresh);
    return () => {
      window.removeEventListener('muse-mode', refresh);
      live = false;
      clearInterval(timer);
    };
  }, [url, open, busy, notify, Boolean(view?.active)]);
  if (!view || (!view.accounts.length && !view.rules.length && !view.logs.length)) return null;
  const account = key || view.accounts[0]?.key;
  const label = (id: string) =>
    view.accounts.find((a) => a.key === id)?.name ?? tr('Inactive account', '账号已失效');
  async function act(body: Record<string, string | boolean | string[]>) {
    lock(true);
    fail('');
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const code = (await res.json().catch(() => ({}))).error;
        if (res.status === 403 || code === 'local_only') {
          fail(tr('Muse approval rules can only be managed on the host desktop app.', 'Muse 审批设置仅限在运行 Tynk 的本机桌面端操作。'));
          return;
        }
        if (code === 'manual_only') {
          fail(tr('File transfers require a one-time decision.', '文件传输无法设为信任站点，请核对文件后选择本次允许或拒绝。'));
          return;
        }
        if (['expired','stale','attempted','mode'].includes(code)) {
          fail(tr('Request or settings changed. Check the latest card and decision history.', '请求已处理或状态有变，请查看最新审批卡和最近审批记录。'));
          return;
        }
        if (code === 'unconfirmed') {
          fail(tr('Decision unconfirmed. Check Muse before retrying.', '未收到确认回执，请先在 Muse 核对，避免重复操作。'));
          return;
        }
        throw Error();
      }
      const data: View = await res.json();
      set(data);
      notify(data.pending.length);
      window.dispatchEvent(new Event('muse-mode'));
      if (body.op === 'trust') edit('');
    } catch {
      fail(
        tr(
          'Check domain, account or request status in Muse.',
          '请检查域名、账号或在 Muse 核对审批状态。',
        ),
      );
    } finally {
      lock(false);
    }
  }
  const visible = open ? view.pending : view.pending.filter(i=>!hidden.includes(i.id));
  const group = visible.map(i=>i.id).sort().join(',');
  const cards = visible.map((i) => (
    <div
      key={i.id}
      className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-slate-900"
    >
      <div className="flex items-center gap-2">
        <strong className="truncate">
          {i.member} · {label(i.account)}
        </strong>
        {i.room === '*' && (
          <span className="shrink-0 rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
            {tr('Muse Mobile/Web', 'Muse 手机/网页端')}
          </span>
        )}
        <span className="text-amber-800">{tr('Muse approval', 'Muse 等待授权')}</span>
        {!open && <button type="button" className="ml-auto shrink-0 text-slate-600"
          title={tr('Still available in Collaboration', '可在协作菜单中重新查看，不会提交决定')}
          onClick={()=>hide(ids=>[...ids.slice(-99), i.id])}>{tr('Hide','暂时隐藏')}</button>}
      </div>
      <div className="my-1 break-all font-mono">
        {i.method} {i.host}
      </div>
      {(i.receivePreview || i.uploadPreview) && (
        <div className="mb-2">
          <strong>{i.receivePreview ? tr('Files from another Muse', '接收其他 Muse 发来的文件') : tr('Upload to Muse remote storage', '上传到 Muse 远程存储')}</strong>
          <pre className="my-1 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-md bg-white/80 p-2 text-xs">{i.receivePreview || i.uploadPreview}</pre>
          {i.eligible && <span className="text-amber-800">{i.receivePreview ? tr('Check the sender and files before accepting.', '请核对发送方和文件。文件来源与网站信任分开管理。') : tr('Check the files before allowing this upload.', '请核对文件，仅授权本次上传。')}</span>}
        </div>
      )}
      {i.reason && (
        <p className="mb-1 break-words text-slate-600">
          {tr('Muse description', 'Muse 说明')} · {i.reason}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {i.eligible && i.canDeny && (
          <button
            type="button"
            className="!w-auto rounded-md border px-2 py-1"
            disabled={busy}
            onClick={() => void act({ op: 'deny', id: i.id })}
          >
            {tr('Deny', '拒绝')}
          </button>
        )}
        {i.eligible ? (
          <>
            <button
              type="button"
              className="!w-auto rounded-md bg-slate-900 px-2 py-1 text-white"
              disabled={busy}
              onClick={() => void act({ op: 'once', id: i.id })}
            >
              {i.receivePreview ? tr('Accept files once', '同意本次接收') : i.uploadPreview ? tr('Allow this upload', '同意本次上传') : tr('Allow once', '仅允许一次')}
            </button>
            {i.receivePreview && i.canTrustPeer && (
              <button type="button" className="!w-auto text-blue-700" onClick={()=>{
                if(confirm(tr('Accept this transfer and future matches on this account, target and sender label? Sender labels can be impersonated.',
                  '接收本次文件，并自动接收此账号下传输目标和发件人显示名均相同的后续文件？显示名可能被冒用。')))
                  void act({op:'trust_peer',id:i.id});
              }}>{tr('Accept and remember','接收并记住此来源')}</button>
            )}
            {i.canRemember && ['GET', 'HEAD'].includes(i.method) && (
              <button
                type="button"
                className="!w-auto text-blue-700"
                onClick={() => {
                  if (
                    confirm(
                      i.member +
                        ' · ' +
                        i.host +
                        '\n' +
                        (view.allSessions
                          ? tr(
                              'Allow this read and trust this domain across ALL conversations (including Muse mobile & web) for this account? URLs may carry sensitive data.',
                              '允许此次读取，并为该账号的所有对话（含 Muse 手机端和网页端）信任这个域名？网址可能包含敏感信息。',
                            )
                          : tr(
                              'Allow this read and remember this exact site for this project member and account? URLs may carry sensitive data.',
                              '允许此次读取，并在当前项目为该成员和账号记住这个域名？网址可能包含敏感信息。',
                            )),
                    )
                  )
                    void act({ op: 'remember', id: i.id });
                }}
              >
                {view.allSessions
                  ? tr('Trust for all chats', '全局信任此站点')
                  : tr('Trust for member', '为此成员信任站点')}
              </button>
            )}
          </>
        ) : (
          <a href="https://muse.ai/" target="_blank" rel="noreferrer" className="text-blue-700">
            {tr('Review in Muse', '到 Muse 核对')}
          </a>
        )}
      </div>
    </div>
  ));
  if (!open)
    return dock && (group || error)
      ? createPortal(
          <div className="mx-auto w-full max-w-3xl px-3 py-1" aria-live="polite">
            {group && (
              <button
                type="button"
                className="mb-1 text-xs text-amber-700"
                onClick={() => fold(folded === group ? '' : group)}
              >
                {folded === group
                  ? tr('Show requests', '展开审批')
                  : tr('Collapse requests', '收起审批')}{' '}
                · {visible.length}
              </button>
            )}
            {group !== folded && (
              <fieldset disabled={busy} className="max-h-[25vh] overflow-auto space-y-1">
                {cards}
              </fieldset>
            )}
            {error && (
              <button className="text-xs text-red-600" onClick={() => fail('')}>
                {error} ×
              </button>
            )}
          </div>,
          dock,
        )
      : null;
  return (
    <details
      className="mb-3 border-b border-neutral-200 pb-3 text-xs"
      open={view.pending.length > 0 || undefined}
    >
      <summary className="cursor-pointer font-semibold text-sm">
        {tr('Muse auto approval', 'Muse 自动审批')} ·{' '}
        {view.pending.length
          ? tr('Pending', '待处理') + ' ' + view.pending.length
          : view.autoAllAccounts?.length
            ? tr('Auto-approve all · ', '全部自动同意 · ') + view.autoAllAccounts.length
          : view.allSessions && view.autoSafeReads
            ? tr('All chats · Auto safe reads', '全对话自动放行')
            : view.allSessions
              ? tr('All chats synced', '全对话生效')
              : view.global === 'manual'
                ? tr('Global manual', '全局手动')
                : view.rules.some((r) => view.accounts.some((a) => a.key === r.account))
                  ? tr('Trusted sites', '信任站点')
                  : tr('Manual', '手动')}
      </summary>
      <fieldset disabled={busy} className="mt-2 space-y-2 min-w-0 leading-5">
        <p>
          {view.failed
            ? tr('Connection failed. Check Muse.', '审批连接异常，请到 Muse 核对。')
            : tr('Active sessions', '监听中的会话') + ' ' + view.active}{' '}
          ·{' '}
          {view.allSessions
            ? tr(
                'Applies to ALL conversations (including Muse mobile & web).',
                '已对所有对话生效（含 Muse 手机端与网页端）。',
              )
            : tr(
                'This project only. HTTPS GET/HEAD only. Does not include private chats, uploads or payments.',
                '仅限本项目的 HTTPS GET/HEAD 读取。私聊、上传及支付不自动同意。',
              )}
        </p>
        {!!view.accounts.length && (
          <div className="space-y-1.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-2.5">
            <label className="flex cursor-pointer items-center justify-between gap-2 font-medium text-slate-800">
              <span>{tr('Apply to all chats (incl. Muse mobile)', '对所有对话生效（含 Muse 手机端）')}</span>
              <input
                type="checkbox"
                checked={Boolean(view.allSessions)}
                onChange={(e) => {
                  const next = e.target.checked;
                  if (
                    next &&
                    !confirm(
                      tr(
                        'Keep a background approval watcher running so rules apply to ALL conversations of your Muse accounts (including Muse mobile and web apps)?',
                        '开启后台审批监听，使 Tynk 放行规则同步生效到该 Muse 账号的所有对话（包括 Muse 手机端和网页端）？',
                      ),
                    )
                  )
                    return;
                  void act({ op: 'all_sessions', enabled: next });
                }}
              />
            </label>
            {view.allSessions && (
              <label className="block border-t border-slate-200/70 pt-1.5">
                <span className="flex items-center justify-between gap-2 font-medium">
                  {tr('Auto-approve all one-time requests', '自动同意所有可一次授权的请求')}
                  <input type="checkbox" checked={!!view.autoAllAccounts?.length}
                    disabled={view.global === 'manual'}
                    onChange={e=>{
                      const enable=e.target.checked;
                      if(enable && !confirm(tr('Automatically approve all new one-time requests including uploads, payments and deletions in all chats for all Muse accounts (including future added accounts)?',
                        '所有 Muse 账号（含后续新增账号）的所有对话将自动同意新的一次性授权，包括上传、支付、删除等操作，可能造成数据外泄或损失。确认开启？')+'\n'+view.accounts.map(a=>a.name).join('、')))return;
                      void act({op:'auto_all', accounts:enable?view.accounts.map(a=>a.key):[]});
                    }}/>
                </span>
                <span className="block text-amber-800">
                  {view.autoAllAccounts?.length ? view.autoAllAccounts.map(label).join('、')+' · ' : ''}
                  {tr('Includes uploads, payments and deletions. Newly added Muse accounts join automatically. Redirects still require you.',
                    '包括上传、支付和删除等操作，后续新增账号也会自动加入。跳转验证仍需本人处理。')}
                </span>
              </label>
            )}
            {view.allSessions && !view.autoAllAccounts?.length && (
              <label className="flex cursor-pointer items-center justify-between gap-2 border-t border-slate-200/70 pt-1.5 text-slate-700">
                <span>{tr('Auto-allow all safe HTTPS reads (zero-click)', '自动放行所有安全读取（手机端零点击）')}</span>
                <input
                  type="checkbox"
                  checked={Boolean(view.autoSafeReads)}
                  onChange={(e) => {
                    const next = e.target.checked;
                    if (
                      next &&
                      !confirm(
                        tr(
                          'Automatically approve all safe HTTPS GET/HEAD read requests across ALL conversations (including Muse mobile) without clicking? Payments, uploads, logins, deletions and POST writes still require manual review.',
                          '开启后，所有对话（含 Muse 手机端）的常规安全 HTTPS GET/HEAD 读取将自动放行，无需手动点击。支付、购买、上传、密码/OAuth、删除及写入操作仍会拦截。确认开启？',
                        ),
                      )
                    )
                      return;
                    void act({ op: 'auto_safe_reads', enabled: next });
                  }}
                />
              </label>
            )}
          </div>
        )}
        {cards}
        {view.allSessions && !view.autoAllAccounts?.length && !!view.accounts.length && (
          <label className="block rounded-lg border border-slate-200 p-2">
            <span className="flex items-center justify-between gap-2">
              {tr('Accept Muse files from all senders','自动接收所有 Muse 互传文件')}
              <input type="checkbox" disabled={view.global === 'manual'} checked={!!view.autoReceiveAccounts?.length}
                onChange={e=>{
                  const enable=e.target.checked;
                  if(enable && !confirm(tr('Accept future Muse files from any sender, including strangers, for all Muse accounts (including future added accounts)? Uploads still require approval.',
                    '所有 Muse 账号（含后续新增账号）将自动接收任何 Muse 发来的文件，包括陌生来源。上传仍需确认。')+'\n'+view.accounts.map(a=>a.name).join('、')))return;
                  void act({op:'auto_receive',accounts:enable?view.accounts.map(a=>a.key):[]});
                }}/>
            </span>
            {!!view.autoReceiveAccounts?.length && <span className="block text-slate-500">
              {view.autoReceiveAccounts.map(label).join('、')} · {tr('New senders and new Muse accounts included. Uploads stay manual.','含新来源与后续新增账号，上传仍需手动确认')}
            </span>}
          </label>
        )}
        {view.peerAccounts?.filter(account=>!view.autoReceiveAccounts?.includes(account)).map(account => (
          <div key={account} className="flex items-center justify-between gap-2">
            <span>{label(account)} · {tr('Auto-accept matching peer files','自动接收已记住来源的文件')}</span>
            <button type="button" className="shrink-0 text-red-600" onClick={()=>void act({op:'forget_peers',account})}>{tr('Turn off','关闭自动接收')}</button>
          </div>
        ))}
        {view.rules.map((r) => (
          <div key={r.account + r.host} className="flex gap-2 justify-between">
            <span className="break-all">
              {label(r.account)} · {r.host}
            </span>
            <button
              type="button"
              className="!w-auto shrink-0 text-red-600"
              onClick={() => void act({ op: 'remove', ...r })}
            >
              {tr('Remove', '撤销')}
            </button>
          </div>
        ))}
        {!!view.accounts.length && (
          <>
            <select
              className="w-full border rounded-md p-1 bg-transparent"
              aria-label={tr('Muse account', 'Muse 账号')}
              value={account}
              onChange={(e) => choose(e.target.value)}
            >
              {view.accounts.map((a) => (
                <option key={a.key} value={a.key}>
                  {a.name}
                </option>
              ))}
            </select>
            <div className="flex gap-2">
              <input
                className="min-w-0 flex-1 rounded-md border p-1 bg-transparent"
                aria-label={tr('Exact domain', '完整域名')}
                placeholder="docs.example.com"
                value={host}
                onChange={(e) => edit(e.target.value)}
              />
              <button
                type="button"
                className="!w-auto shrink-0 text-blue-600"
                disabled={!host.trim()}
                onClick={() => {
                  if (
                    confirm(
                      label(account) +
                        ' · ' +
                        host +
                        '\n' +
                        tr(
                          'Automatically allow future reads to this exact domain? URLs may contain sensitive data.',
                          '允许后续自动读取此域名？网址参数可能包含敏感信息。',
                        ),
                    )
                  )
                    void act({ op: 'trust', host, account });
                }}
              >
                {tr('Trust site', '信任站点')}
              </button>
            </div>
          </>
        )}
        {error && (
          <p role="alert" className="text-red-600">
            {error}
          </p>
        )}
        {!!view.logs.length && (
          <details>
            <summary className="cursor-pointer">{tr('Recent decisions', '最近审批记录')}</summary>
            {view.logs.map((l) => (
              <div className="break-all border-t py-1" key={l.id}>
                {new Date(l.time).toLocaleString()} · {l.member} · {label(l.account)} · {l.host} ·{' '}
                {l.status === 'auto'
                  ? tr('Auto', '自动允许')
                  : l.status === 'deny'
                    ? tr('Denied', '已拒绝')
                    : l.status === 'trust_peer' ? tr('Source remembered','已记住收件来源')
                  : l.status === 'remember'
                      ? tr('Site trusted', '已信任站点')
                      : l.status === 'once'
                        ? tr('Once', '允许一次')
                        : tr('Unverified, check Muse', '结果待核对，请查看 Muse')}
              </div>
            ))}
          </details>
        )}
      </fieldset>
    </details>
  );
}

export function MuseMemberModes({
  room,
  project,
  seat,
}: {
  room: string;
  project: string;
  seat: string;
}) {
  const { tr } = useI18n();
  const [view, set] = useState<View>();
  const [busy, lock] = useState(false);
  const [error, fail] = useState(false);
  const url = '/api/rooms/' + encodeURIComponent(room) + '/muse-approvals';
  useEffect(() => {
    const ctrl = new AbortController();
    fetch(url, { signal: ctrl.signal, cache: 'no-store' })
      .then(async (r) => {
        if (!r.ok) throw Error();
        const data = await r.json();
        if (!ctrl.signal.aborted) set(data);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) fail(true);
      });
    return () => ctrl.abort();
  }, [url]);
  async function update(body: Record<string, string | boolean>) {
    if (
      body.op === 'global' &&
      !confirm(
        tr(
          'Change the default for all Muse members across projects? Individual overrides are preserved.',
          '更改所有项目中 Muse 员工的默认模式？已单独设置的成员保持原模式。',
        ),
      )
    )
      return;
    lock(true);
    fail(false);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!r.ok) throw Error();
      set(await r.json());
      window.dispatchEvent(new Event('muse-mode'));
    } catch {
      fail(true);
    } finally {
      lock(false);
    }
  }
  const labels = {
    manual: tr('Manual', '手动'),
    smart: tr('Smart', '智能'),
    managed: tr('Managed', '托管'),
  };
  const modes = Object.entries(labels).map(([k, v]) => (
    <option key={k} value={k}>
      {v}
    </option>
  ));
  const current = view?.overrides?.find((p) => p.seat === seat)?.mode;
  const effective = current ?? view?.global ?? 'smart';
  return (
    <fieldset
      disabled={busy}
      className="space-y-2 rounded-xl bg-slate-50 p-2.5 text-xs text-slate-800"
    >
      <div className="flex items-center justify-between">
        <b>{tr('Muse approvals', 'Muse 审批')}</b>
        <span className="truncate max-w-32">{project}</span>
      </div>
      {view && (
        <>
          <label className="flex justify-between items-center">
            {tr('Global default', '全局默认')}
            <select
              className="rounded-md border bg-white p-1"
              value={view.global ?? 'smart'}
              onChange={(e) => void update({ op: 'global', mode: e.target.value })}
            >
              {modes}
            </select>
          </label>
          <label className="flex justify-between items-center">
            {tr('This project member', '本项目成员')}
            <select
              className="rounded-md border bg-white p-1"
              value={current ?? 'inherit'}
              onChange={(e) => void update({ op: 'member', seat, mode: e.target.value })}
            >
              <option value="inherit">{tr('Use global', '跟随全局')}</option>
              {modes}
            </select>
          </label>
          <label className="flex cursor-pointer items-center justify-between gap-2 border-t border-slate-200/70 pt-2">
            <span>{tr('All chats (incl. Muse mobile)', '对所有对话生效（含手机端）')}</span>
            <input
              type="checkbox"
              checked={Boolean(view.allSessions)}
              onChange={(e) => {
                const next = e.target.checked;
                if (
                  next &&
                  !confirm(
                    tr(
                      'Sync approvals across ALL conversations including Muse mobile & web?',
                      '开启后台监听，让审批放行对所有对话（含 Muse 手机端与网页端）生效？',
                    ),
                  )
                )
                  return;
                void update({ op: 'all_sessions', enabled: next });
              }}
            />
          </label>
          {view.allSessions && !view.autoAllAccounts?.length && (
            <label className="flex cursor-pointer items-center justify-between gap-2">
              <span>{tr('Auto-allow safe reads', '自动放行安全读取（零点击）')}</span>
              <input
                type="checkbox"
                checked={Boolean(view.autoSafeReads)}
                onChange={(e) => {
                  const next = e.target.checked;
                  if (
                    next &&
                    !confirm(
                      tr(
                        'Automatically allow all safe HTTPS GET/HEAD reads across all conversations (including Muse mobile)? Sensitive operations remain blocked.',
                        '自动放行所有对话（含 Muse 手机端）的常规安全读取，手机端无需点击确认？支付/上传/删除/写入等敏感操作仍会拦截。',
                      ),
                    )
                  )
                    return;
                  void update({ op: 'auto_safe_reads', enabled: next });
                }}
              />
            </label>
          )}
          <p className="leading-5 text-slate-500">
            {labels[effective]} ·{' '}
            {effective === 'manual'
              ? tr('Ask about every pending read.', '待审批的读取每次都询问。')
              : effective === 'smart'
                ? tr('Only trusted project sites.', '仅自动读取项目已信任的站点。')
                : tr('Trust project and member sites only.', '仅允许项目及此成员信任的站点。')}
            {view.autoAllAccounts?.length
              ? tr(' All one-time approvals enabled for ', ' 已开启全部自动审批的账号有 ') + view.accounts.filter(a=>view.autoAllAccounts?.includes(a.key)).map(a=>a.name).join('、')
              : tr(' Sensitive actions stay in Muse.', ' 敏感操作仍在 Muse 核对。')}
          </p>
          {view.personal
            ?.filter((r) => r.seat === seat)
            .map((r) => (
              <div className="flex gap-2" key={r.account + r.host}>
                <span className="break-all">
                  {view.accounts.find((a) => a.key === r.account)?.name ?? '—'} · {r.host}
                </span>
                <button
                  className="shrink-0 text-red-600"
                  onClick={() =>
                    void update({ op: 'forget', seat, account: r.account, host: r.host })
                  }
                >
                  {tr('Remove', '撤销')}
                </button>
              </div>
            ))}
        </>
      )}
      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-rose-700">
          <span>{tr('Unable to load or save local settings.', '本机审批设置读取或保存失败。')}</span>
          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event('muse-mode'))}
            className="shrink-0 font-medium underline hover:text-rose-900"
          >
            {tr('Retry', '重试')}
          </button>
        </div>
      )}
    </fieldset>
  );
}

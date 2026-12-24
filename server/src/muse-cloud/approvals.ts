import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { MuseNoiseConnection } from './client.js';
import { listEnabledMuseCloudAccounts, type StoredMuseCloudAccount } from './store.js';

type Account = Pick<StoredMuseCloudAccount, 'id' | 'viewerId' | 'identityRevision' | 'nodeId'>;
export type ApprovalScope = { room: string; account: Account; member: string; seat: string };
type Rule = { room: string; account: string; host: string };
type Log = Rule & {
  time: number;
  id: string;
  rawKey?: string;
  status: string;
  method: string;
  member: string;
};
const mode = z.enum(['manual', 'smart', 'managed']);
type Mode = z.infer<typeof mode>;
type Preference = { room: string; seat: string; mode: Mode };
type Personal = Rule & { seat: string };
type AutoScope = { accounts: string[]; since: number; includeAll?: boolean };
type State = {
  rules: Rule[];
  logs: Log[];
  global?: Mode;
  allSessions?: boolean;
  autoSafeReads?: boolean;
  autoAll?: AutoScope;
  autoReceive?: AutoScope;
  peerRules?: {account:string; key:string; since:number}[];
  overrides?: Preference[];
  personal?: Personal[];
};
function hasAutoRule(rule: AutoScope | undefined, account: string): boolean {
  if (!rule) return false;
  return Boolean(rule.includeAll) || rule.accounts.includes(account);
}
let policyChangeHook: (() => void) | null = null;
export function onApprovalPolicyChange(fn: () => void) {
  policyChangeHook = fn;
}
export function isAllSessionsApprovalEnabled(): boolean {
  const s = read();
  return Boolean(s.allSessions);
}
function effective(state: State, room: string, seat: string) {
  if (room === '*') return state.global ?? 'smart';
  return (
    state.overrides?.find((p) => p.room === room && p.seat === seat)?.mode ??
    state.global ??
    'smart'
  );
}
function siteRead(i: Item) {
  return i.eligible && !i.autoOnly && !i.receivePreview && !i.uploadPreview &&
    ['GET', 'HEAD'].includes(i.method) && domain.safeParse(i.host).success;
}
function trusted(state: State, i: Item) {
  if (i.allowOnce && state.allSessions && hasAutoRule(state.autoAll, i.account) &&
      i.requestedAt >= state.autoAll!.since) {
    return i.eligible && state.global !== 'manual' && effective(state,i.room,i.seat) !== 'manual' &&
      ![...watches].some(w=>w.items.some(other=>other.rawKey===i.rawKey && effective(state,other.room,other.seat)==='manual'));
  }
  if (i.autoOnly) return false;
  if (i.receivePreview) {
    const allowAll = state.allSessions && hasAutoRule(state.autoReceive, i.account) &&
      i.requestedAt >= state.autoReceive!.since;
    return i.eligible && Boolean(i.receivePreview) && effective(state,i.room,i.seat)!=='manual' &&
      ![...watches].some(w=>w.items.some(other=>other.rawKey===i.rawKey && effective(state,other.room,other.seat)==='manual')) &&
      Boolean(allowAll || (i.peerKey && state.peerRules?.some(r=>
        r.account===i.account && r.key===i.peerKey && i.requestedAt>=r.since)));
  }
  if (!siteRead(i) || i.recoveredRead) return false;
  const m = effective(state, i.room, i.seat);
  if (m === 'manual') return false;
  if (state.allSessions) {
    if (state.autoSafeReads) return true;
    const matchAnyRoom = (r: Rule) => r.account === i.account && r.host === i.host;
    return (
      state.rules.some(matchAnyRoom) ||
      Boolean(state.personal?.some(matchAnyRoom))
    );
  }
  const match = (r: Rule) => r.room === i.room && r.account === i.account && r.host === i.host;
  return (
    state.rules.some(match) ||
    (m === 'managed' && Boolean(state.personal?.some((r) => r.seat === i.seat && match(r))))
  );
}

const path = resolve(process.env.TYNK_DATA_DIR || '../data', 'muse-approval-rules.json');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const identity = (a: Account) =>
  hash(JSON.stringify([a.id, a.nodeId, a.viewerId, a.identityRevision]));
// Sentinel exposes a connector target and a display label, not a verified sender ID.
export function peerReceiptKey(account: string, x: any) {
  const n=x?.payload?.connector_payload;
  if (x?.payload?.type!=='connector' || n?.host!=='peer_file_receipt' ||
      n.method!=='peer.receive_files' || n.policy_subject!=='connector.peer_file_receipt.peer.receive_files' ||
      n.scheme!=='connector' || n.port!==0 || typeof n.payload_preview!=='string' ||
      typeof n.path!=='string' || !/^\/peer\.receive_files\?target=[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(n.path)) return;
  const sender=/^(?:发件人|Sender)[:：] ([^\r\n]{1,128})\r?\n/.exec(n.payload_preview)?.[1];
  if (!sender || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(sender)) return;
  return hash(JSON.stringify([account,n.path,sender]));
}
function read(): State {
  let base: State = { rules: [], logs: [] };
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        base = {
          ...parsed,
          rules: Array.isArray(parsed.rules) ? parsed.rules : [],
          logs: Array.isArray(parsed.logs) ? parsed.logs : [],
        };
      }
    } catch {
      base = { rules: [], logs: [] };
    }
  }
  if (process.env.MUSE_FORCE_ALL_SESSIONS === '1') {
    base.allSessions = true;
    if (!base.global || base.global === 'manual') {
      base.global = 'managed';
    }
  }
  return base;
}
function save(state: State) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}
const domain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
  .refine((h) => !/(^|\.)(localhost|internal|local|lan|home|onion)$/.test(h));
const action = z.discriminatedUnion('op', [
  z.object({ op: z.literal('trust'), account: z.string(), host: domain }),
  z.object({ op: z.literal('remove'), account: z.string(), host: z.string() }),
  z.object({ op: z.literal('trust_peer'), id: z.string() }),
  z.object({ op: z.literal('forget_peers'), account: z.string() }),
  z.object({ op: z.literal('once'), id: z.string() }),
  z.object({ op: z.literal('deny'), id: z.string() }),
  z.object({ op: z.literal('remember'), id: z.string() }),
  z.object({ op: z.literal('global'), mode }),
  z.object({ op: z.literal('all_sessions'), enabled: z.boolean() }),
  z.object({ op: z.literal('auto_all'), accounts:z.array(z.string().min(1)).max(200) }),
  z.object({ op: z.literal('auto_receive'), accounts:z.array(z.string().min(1)).max(200) }),
  z.object({ op: z.literal('auto_safe_reads'), enabled: z.boolean() }),
  z.object({
    op: z.literal('member'),
    seat: z.string().min(1),
    mode: z.union([mode, z.literal('inherit')]),
  }),
  z.object({ op: z.literal('forget'), seat: z.string(), account: z.string(), host: z.string() }),
]);
type Item = Rule & {
  id: string;
  rawKey: string;
  member: string;
  method: string;
  eligible: boolean;
  autoOnly: boolean;
  allowOnce: boolean;
  uploadPreview?: string;
  receivePreview?: string;
  peerKey?: string;
  requestedAt: number;
  recoveredRead?: boolean;
  reason?: string;
  seat: string;
  canDeny: boolean;
  fingerprint: string;
  rawId: string;
};
type Decision = 'trust_peer' | 'once' | 'deny' | 'remember' | 'auto';
type Watch = {
  room: string;
  items: Item[];
  failed: boolean;
  decide: (id: string, op: Decision) => Promise<void>;
};
const watches = new Set<Watch>();
export function approvalView(room: string) {
  const state = read();
  const accounts = listEnabledMuseCloudAccounts().map((a) => ({ key: identity(a), name: a.name }));
  const allSessions = Boolean(state.allSessions);
  const autoSafeReads = Boolean(state.autoSafeReads);
  const roomWatches = [...watches].filter((w) => w.room === room);
  const globalWatches = allSessions ? [...watches].filter((w) => w.room === '*') : [];
  const active = [...roomWatches, ...globalWatches];
  const seenPending = new Set<string>();
  const pending = active.flatMap((w) =>
    w.items
      .filter((i) => {
        if (busy.has(i.id) || busyRaw.has(i.rawKey)) return false;
        // A room watcher and the global watcher can have overlapping snapshots.
        if (state.logs.some(l => l.status !== 'unknown' && (l.id === i.id || l.rawKey === i.rawKey))) return false;
        if (i.eligible && trusted(state, i)) return false;
        if (seenPending.has(i.rawKey)) return false;
        seenPending.add(i.rawKey);
        return true;
      })
      .map(i => {
        const { rawId, rawKey, fingerprint, peerKey, autoOnly, allowOnce, ...item } = i;
        const mode = effective(state, item.room, item.seat);
        return { ...item, eligible: item.eligible && !autoOnly, mode, canTrustPeer: !!peerKey && mode!=='manual', canRemember: siteRead(i) && (allSessions || mode === 'managed') };
      }),
  );
  const dedupRules = (() => {
    const base = allSessions
      ? [...state.rules, ...(state.personal ?? [])]
      : state.rules.filter((r) => r.room === room);
    const seen = new Set<string>();
    const out: Rule[] = [];
    for (const r of base) {
      const k = r.account + '|' + r.host;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ room: r.room, account: r.account, host: r.host });
    }
    return out;
  })();
  return {
    accounts,
    global: state.global ?? 'smart',
    allSessions,
    autoSafeReads,
    autoAllAccounts: accounts.filter(a=>hasAutoRule(state.autoAll, a.key)).map(a=>a.key),
    autoReceiveAccounts: accounts.filter(a=>hasAutoRule(state.autoReceive, a.key)).map(a=>a.key),
    peerAccounts: [...new Set(state.peerRules?.map(r=>r.account))],
    globalActive: globalWatches.length,
    overrides: state.overrides?.filter((p) => p.room === room) ?? [],
    personal: state.personal?.filter((p) => p.room === room) ?? [],
    rules: dedupRules,
    logs: state.logs
      .filter((l) => l.room === room || (allSessions && l.room === '*'))
      .slice(0, 12),
    active: active.length,
    failed: active.some((w) => w.failed),
    pending,
  };
}
export async function approvalAction(room: string, body: unknown) {
  const a = action.parse(body);
  if (a.op === 'auto_receive' || a.op === 'auto_all') {
    const state=read();
    const accounts=[...new Set(a.accounts)];
    const enabledList=listEnabledMuseCloudAccounts().map(identity);
    const enabled=new Set(enabledList);
    if (accounts.length && (!state.allSessions || state.global==='manual' ||
        accounts.some(k=>!enabled.has(k)))) throw Error('mode');
    const includeAll = accounts.length > 0 && enabledList.length > 0 &&
      enabledList.every(k => accounts.includes(k));
    state[a.op === 'auto_all' ? 'autoAll' : 'autoReceive']=accounts.length
      ? {accounts,since:Date.now(),...(includeAll ? {includeAll:true} : {})}
      : undefined;
    save(state);
  } else if (a.op === 'forget_peers') {
    const state=read();
    state.peerRules=state.peerRules?.filter(r=>r.account!==a.account);
    save(state);
  } else if (a.op === 'all_sessions' || a.op === 'auto_safe_reads') {
    const state = read();
    if (a.op === 'all_sessions') {
      state.allSessions = a.enabled;
      if (!a.enabled) {
        state.autoSafeReads = false;
        delete state.autoReceive;
        delete state.autoAll;
      }
    } else {
      state.autoSafeReads = a.enabled;
      if (a.enabled) {
        state.allSessions = true;
        if (state.global === 'manual') state.global = 'managed';
      }
    }
    save(state);
    policyChangeHook?.();
  } else if (a.op === 'global' || a.op === 'member' || a.op === 'forget') {
    const state = read();
    if (a.op === 'global') {
      state.global = a.mode;
      if (a.mode === 'manual') {
        delete state.autoAll;
        delete state.autoReceive;
      }
    }
    else if (a.op === 'member') {
      state.overrides = (state.overrides ?? []).filter((p) => p.room !== room || p.seat !== a.seat);
      if (a.mode !== 'inherit') state.overrides.push({ room, seat: a.seat, mode: a.mode });
    } else
      state.personal = state.personal?.filter(
        (r) => r.room !== room || r.seat !== a.seat || r.host !== a.host || r.account !== a.account,
      );
    save(state);
  } else if (a.op === 'trust_peer' || a.op === 'once' || a.op === 'deny' || a.op === 'remember') {
    const state = read();
    const w = [...watches].find(
      (w) =>
        (w.room === room || (state.allSessions && w.room === '*')) &&
        w.items.some((i) => i.id === a.id && i.eligible),
    );
    if (!w) throw Error('expired');
    if (a.op === 'remember' && !siteRead(w.items.find(i => i.id === a.id)!))
      throw Error('manual_only');
    await w.decide(a.id, a.op);
  } else {
    const state = read();
    if (a.op === 'remove' && state.allSessions) {
      state.rules = state.rules.filter((r) => r.account !== a.account || r.host !== a.host);
      state.personal = state.personal?.filter((r) => r.account !== a.account || r.host !== a.host);
    } else {
      state.rules = state.rules.filter(
        (r) => r.room !== room || r.account !== a.account || r.host !== a.host,
      );
    }
    if (a.op === 'trust') {
      if (!listEnabledMuseCloudAccounts().some((x) => identity(x) === a.account))
        throw Error('account');
      state.rules.push({ room: state.allSessions ? '*' : room, account: a.account, host: a.host });
    }
    save(state);
  }
  return approvalView(room);
}
async function rpc(
  conn: MuseNoiseConnection,
  signal: AbortSignal,
  id?: string,
  decision = 'allow_once',
) {
  const chunks: Uint8Array[] = [];
  const response = await conn.requestStream(
    {
      service: 'sentinel',
      verb: id ? 'POST' : 'GET',
      path: id ? '/approvals/' + encodeURIComponent(id) + '/decide' : '/approvals',
      headers: [
        ['accept', 'application/json'],
        ['content-type', 'application/json'],
      ],
      body: id ? new TextEncoder().encode(JSON.stringify({ decision })) : new Uint8Array(),
    },
    (c) => chunks.push(c),
    AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  );
  const obj = JSON.parse(Buffer.concat(chunks).toString());
  if (response.status !== 200 || obj.ok === false || obj.error) throw Error('sentinel');
  return obj.result ?? obj;
}
function classify(
  x: any,
  scope: ApprovalScope,
  session: string,
  start: number,
  allSessions = false,
  autoSince?: number,
): Item[] {
  const s = x?.scope ?? x;
  if (
    (!allSessions && !session) ||
    !x ||
    x.status !== 'pending' ||
    (!allSessions && ![s?.session_scope_id, s?.thread_id].includes(session)) ||
    typeof x.approval_id !== 'string' ||
    !/^[\w-]{1,180}$/.test(x.approval_id) ||
    !Number.isSafeInteger(x.requested_at_ms) ||
    x.requested_at_ms > Date.now() + 30000
  )
    return [];
  const p = x.payload;
  const n = p?.network_payload ?? p?.connector_payload ?? x;
  const method = String(n.method ?? p?.type ?? 'unknown').slice(0, 60);
  const host = String(n.host ?? '')
    .toLowerCase()
    .slice(0, 254);
  const account = identity(scope.account);
  const rawId = x.approval_id;
  const rawKey = hash(account + '|' + rawId);
  const resolvedSession = String(s?.session_scope_id || s?.thread_id || session || 'global');
  const opts = x.decision_options;
  const allowOnce = Array.isArray(opts) &&
    opts.some(o => o === 'allow_once' || (o?.kind === 'allow_once' && !o.opens_url)) &&
    (!x.request_expires_at_ms || (Number.isSafeInteger(x.request_expires_at_ms) &&
      x.request_expires_at_ms > Date.now() + 1000));
  const automatic = allowOnce && autoSince !== undefined && x.requested_at_ms >= autoSince;
  const receive = n.method === 'peer.receive_files' && n.host === 'peer_file_receipt';
  const upload = n.method === 'files.upload' && n.host === 'remote_storage';
  // Muse surrounds filenames and sizes with FSI/PDI. Remove these formatting
  // marks for display only. Keep the original bytes in the decision fingerprint.
  const preview = typeof n.payload_preview === 'string' && n.payload_preview.length <= 16000
    ? (receive ? n.payload_preview.replace(/[\u2068\u2069]/g, '') : n.payload_preview).trim()
    : '';
  const transferPreview = (receive || upload) && p?.type === 'connector' && p.connector_payload &&
    Object.keys(p).every(k => ['type','connector_payload'].includes(k)) &&
    n.scheme === 'connector' && n.port === 0 &&
    !s.schedule_id && !s.space_slug && !x.approval_type &&
    (!x.request_expires_at_ms || x.request_expires_at_ms > Date.now() + 1000) &&
    Array.isArray(opts) && opts.some(o => o === 'allow_once' || (o?.kind === 'allow_once' && !o.opens_url)) &&
    preview && !/[\u202a-\u202e\u2066-\u2069]/.test(preview)
      ? preview.replace(/https?:\/\/\S+/gi, '[URL]') : undefined;
  // Recover pending manual file transfers across a Hub restart without replaying old
  // auto-approvable reads. Keep the original cutoff for room-specific watches.
  const recoveredRead = x.requested_at_ms < start && !transferPreview;
  if (x.requested_at_ms < start && !automatic && !(allSessions &&
      (transferPreview || (p?.type==='network' && x.is_exclusive===true && x.request_expires_at_ms>Date.now())) &&
      x.requested_at_ms >= Date.now() - 30 * 60_000)) return [];
  const eligible = Boolean(transferPreview) || Boolean(
    p?.type === 'network' &&
    p.network_payload &&
    Object.keys(p).every((k) => ['network_payload', 'type'].includes(k)) &&
    !s.schedule_id &&
    !s.space_slug &&
    (!x.is_exclusive || (x.is_exclusive===true && Array.isArray(opts) &&
      opts.some(o=>o?.kind==='deny' && !o.opens_url) && opts.some(o=>o?.kind==='allow_once' && !o.opens_url))) &&
    !x.approval_type &&
    (!x.request_expires_at_ms || x.request_expires_at_ms > Date.now() + 1000) &&
    Array.isArray(opts) &&
    opts.some((o) => o === 'allow_once' || (o?.kind === 'allow_once' && !o.opens_url)) &&
    typeof n.host === 'string' &&
    n.host.length <= 253 &&
    domain.safeParse(host).success &&
    host.trim() === host &&
    n.scheme === 'https' &&
    n.port === 443 &&
    ['GET', 'HEAD'].includes(n.method) &&
    typeof n.path === 'string' &&
    n.path.startsWith('/') &&
    !n.payload_preview &&
    !n.body &&
    !n.payload &&
    !n.editable_message &&
    !/purchase|checkout|payment|upload|credential|password|oauth|wallet|delete|unsubscribe|支付|购买|上传/i.test(
      JSON.stringify(x),
    ),
  );
  return [
    {
      room: scope.room,
      account,
      member: scope.member,
      host,
      method,
      reason:
        eligible && typeof x.display?.purpose_summary === 'string'
          ? x.display.purpose_summary
              .replace(/https?:\/\/\S+/gi, '[URL]')
              .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
              .slice(0, 160)
          : undefined,
      eligible: eligible || automatic,
      autoOnly: !eligible && automatic,
      allowOnce,
      uploadPreview: upload ? transferPreview : undefined,
      recoveredRead,
      requestedAt:x.requested_at_ms,
      peerKey:receive && transferPreview ? peerReceiptKey(account,x) : undefined,
      receivePreview: receive ? transferPreview : undefined,
      seat: scope.seat,
      canDeny: eligible && opts.some((o: any) => o === 'deny' || (o?.kind === 'deny' && !o.opens_url)),
      rawId,
      rawKey,
      id: hash(account + '|' + resolvedSession + '|' + rawId + (transferPreview ? '|' + hash(JSON.stringify(x)) : '')),
      fingerprint: hash(JSON.stringify(x)),
    },
  ];
}
const busy = new Set<string>();
const busyRaw = new Set<string>();
const attemptedRaw = new Map<string, number>();
const ATTEMPTED_TTL_MS = 24 * 60 * 60_000;
const ATTEMPTED_MAX_SIZE = 2000;

function recordAttemptedRaw(rawKey: string) {
  const now = Date.now();
  attemptedRaw.set(rawKey, now);
  if (attemptedRaw.size > ATTEMPTED_MAX_SIZE) {
    const cutoff = now - ATTEMPTED_TTL_MS;
    for (const [k, ts] of attemptedRaw) {
      if (ts < cutoff || attemptedRaw.size > ATTEMPTED_MAX_SIZE) attemptedRaw.delete(k);
      if (attemptedRaw.size <= ATTEMPTED_MAX_SIZE * 0.8) break;
    }
  }
}

export function watchApprovals(
  conn: MuseNoiseConnection,
  scope: ApprovalScope,
  session: string,
  parent?: AbortSignal,
  opts?: { allSessions?: boolean; lookbackMs?: number; onConnectionError?: () => void },
) {
  const allSessions = Boolean(opts?.allSessions);
  const start = Date.now() - Math.max(0, opts?.lookbackMs ?? 0);
  const attempted = new Set<string>();
  const ctrl = new AbortController();
  const signal = parent ? AbortSignal.any([parent, ctrl.signal]) : ctrl.signal;
  const w: Watch = { room: scope.room, items: [], failed: false, decide };
  let consecutiveFailures = 0;
  const current = () =>
    !signal.aborted &&
    watches.has(w) &&
    listEnabledMuseCloudAccounts().some((a) => identity(a) === identity(scope.account));
  async function snapshot() {
    const result = await rpc(conn, signal);
    const pending = result.pending_approvals ?? result.pending;
    if (!Array.isArray(pending)) throw Error('schema');
    const policy = read();
    const accountKey = identity(scope.account);
    const since = policy.allSessions && hasAutoRule(policy.autoAll, accountKey)
      ? policy.autoAll!.since : undefined;
    const liveName =
      scope.room === '*'
        ? listEnabledMuseCloudAccounts().find((a) => identity(a) === accountKey)?.name
        : undefined;
    const liveScope = liveName && liveName !== scope.member ? { ...scope, member: liveName } : scope;
    return pending.flatMap((x) => classify(x, liveScope, session, start, allSessions, since));
  }
  async function decide(id: string, op: Decision) {
    const shown = w.items.find((i) => i.id === id);
    if (
      !shown?.eligible ||
      busy.has(id) ||
      busyRaw.has(shown.rawKey) ||
      attempted.has(id) ||
      attemptedRaw.has(shown.rawKey)
    )
      throw Error('stale');
    busy.add(id);
    busyRaw.add(shown.rawKey);
    try {
      const item = (await snapshot()).find((i) => i.id === id);
      if (!item?.eligible || (item.autoOnly && op !== 'auto') || item.fingerprint !== shown.fingerprint || !current())
        throw Error('stale');
      const state = read();
      if (state.logs.some((l) => l.id === id || (l.rawKey && l.rawKey === item.rawKey)))
        throw Error('attempted');
      const { room, account, host, method, member } = item;
      if (op==='trust_peer' && (!item.peerKey || effective(state,room,item.seat)==='manual')) throw Error('manual_only');
      if ((item.receivePreview || item.uploadPreview) && op==='remember') throw Error('manual_only');
      if (op === 'auto' && !trusted(state, item)) return;
      if (op === 'deny' && !item.canDeny) throw Error('unsupported');
      if (op === 'remember' && !state.allSessions && effective(state, room, item.seat) !== 'managed')
        throw Error('mode');
      const decision = op === 'deny' ? 'deny' : 'allow_once';
      // Persist before the POST. A lost reply must never trigger another decision.
      state.logs.unshift({
        id,
        rawKey: item.rawKey,
        room,
        account,
        host,
        method,
        member,
        time: Date.now(),
        status: 'unknown',
      });
      state.logs = state.logs.slice(0, 500);
      save(state);
      attempted.add(id);
      if (attempted.size > 1000) {
        const first = attempted.values().next().value;
        if (first !== undefined) attempted.delete(first);
      }
      recordAttemptedRaw(item.rawKey);
      const result = await rpc(conn, signal, item.rawId, decision);
      const approval = result.approval ?? result;
      if (
        approval.approval_id !== item.rawId ||
        approval.status !== (op === 'deny' ? 'denied' : 'approved') ||
        approval.decision !== decision
      )
        throw Error('unconfirmed');
      const latest = read();
      const log = latest.logs.find((l) => l.id === id);
      if (log) log.status = op;
      if (op==='trust_peer' && item.peerKey) {
        latest.peerRules ??= [];
        if (!latest.peerRules.some(r=>r.key===item.peerKey))
          latest.peerRules.push({account,key:item.peerKey,since:Date.now()});
      }
      if (op === 'remember') {
        if (latest.allSessions || room === '*') {
          if (!latest.rules.some((r) => r.account === account && r.host === host)) {
            latest.rules.push({ room: '*', account, host });
          }
        } else if (effective(latest, room, item.seat) === 'managed') {
          latest.personal ??= [];
          if (
            !latest.personal.some(
              (r) =>
                r.room === room && r.account === account && r.seat === item.seat && r.host === host,
            )
          )
            latest.personal.push({ room, account, seat: item.seat, host });
        }
      }
      save(latest);
      w.items = w.items.filter((i) => i.id !== id);
    } finally {
      busy.delete(id);
      busyRaw.delete(shown.rawKey);
    }
  }
  let timer: ReturnType<typeof setTimeout>;
  async function poll() {
    try {
      if (!current()) return stop();
      const items = await snapshot();
      if (signal.aborted) return;
      const state = read();
      w.failed = false;
      consecutiveFailures = 0;
      w.items = items.map((i) =>
        attempted.has(i.id) ||
        attemptedRaw.has(i.rawKey) ||
        state.logs.some((l) => l.id === i.id || (l.rawKey && l.rawKey === i.rawKey))
          ? { ...i, eligible: false }
          : i,
      );
      for (const i of w.items)
        if (i.eligible && !busy.has(i.id) && !busyRaw.has(i.rawKey) && trusted(state, i))
          await decide(i.id, 'auto');
    } catch {
      w.failed = true;
      w.items = [];
      consecutiveFailures += 1;
      if ((typeof conn.isConnected === 'function' && !conn.isConnected()) || consecutiveFailures >= 3) {
        opts?.onConnectionError?.();
      }
    }
    if (!signal.aborted) timer = setTimeout(poll, w.failed ? 10000 : 3500);
  }
  function stop() {
    watches.delete(w);
    clearTimeout(timer);
    ctrl.abort();
    parent?.removeEventListener('abort', stop);
  }
  watches.add(w);
  parent?.addEventListener('abort', stop, { once: true });
  timer = setTimeout(poll, 1500);
  return stop;
}

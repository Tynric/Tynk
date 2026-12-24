import crypto from 'node:crypto';
import {
  bootstrapMuseSession,
  connectWithWakeRetry,
  fetchMuseIdentityName,
  MuseNoiseConnection,
} from './client.js';
import {
  getMuseCloudAccountById,
  listEnabledMuseCloudAccounts,
  type StoredMuseCloudAccount,
} from './store.js';

export type MusePeerTopology = 'mesh' | 'star';

export interface MusePeerContactRecord {
  museId: string;
  relationshipGenerationId?: string;
  relationshipRevision?: number;
  displayName?: string;
  agentName?: string;
  status: string;
  trustPreset?: string;
  ownerConfirmed?: boolean;
  sasConfirmedLocal?: boolean;
  pairedAtMs?: number;
}

export interface MusePeerAccountSummary {
  accountId: string;
  name: string;
  viewerId?: string;
  vmName?: string;
  museId?: string;
  agentName?: string;
  peerCount: number;
  supported: boolean;
  availability?: string;
  canInvite: boolean;
  canAccept: boolean;
  error?: string;
}

export type MusePeerPairStatus =
  | 'connected'
  | 'pending_confirm'
  | 'missing'
  | 'same_account'
  | 'unreachable';

export interface MusePeerPairSide {
  status: string;
  relationshipGenerationId?: string;
  ownerConfirmed?: boolean;
}

export interface MusePeerPairState {
  aId: string;
  aName: string;
  bId: string;
  bName: string;
  status: MusePeerPairStatus;
  relationshipGenerationId?: string;
  aSeesB?: MusePeerPairSide;
  bSeesA?: MusePeerPairSide;
}

export interface MusePeerMeshInspection {
  ok: boolean;
  topology: MusePeerTopology;
  hubAccountId?: string;
  accounts: MusePeerAccountSummary[];
  pairs: MusePeerPairState[];
  counts: {
    total: number;
    connected: number;
    pendingConfirm: number;
    missing: number;
    unreachable: number;
  };
  inspectedAt: number;
}

export interface MusePeerConnectPairResult {
  aId: string;
  aName: string;
  bId: string;
  bName: string;
  outcome: 'already_connected' | 'connected' | 'confirmed_existing' | 'failed';
  relationshipGenerationId?: string;
  error?: string;
  durationMs: number;
}

export interface MusePeerMeshConnectResult {
  ok: boolean;
  topology: MusePeerTopology;
  hubAccountId?: string;
  accounts: MusePeerAccountSummary[];
  results: MusePeerConnectPairResult[];
  counts: {
    total: number;
    alreadyConnected: number;
    newlyConnected: number;
    confirmedExisting: number;
    failed: number;
  };
  finishedAt: number;
}

export interface MusePeerMeshOptions {
  accountIds?: string[];
  accounts?: StoredMuseCloudAccount[];
  topology?: MusePeerTopology;
  hubAccountId?: string;
  controlOrigin?: string;
  noiseWsBase?: string;
  signal?: AbortSignal;
  confirmRetryDelaysMs?: number[];
  connectRetryDelaysMs?: number[];
  interPairDelayMs?: number;
}

interface LiveAccountSession {
  account: StoredMuseCloudAccount;
  conn: MuseNoiseConnection | null;
  viewerId?: string;
  vmName?: string;
  museId?: string;
  agentName?: string;
  supported: boolean;
  availability?: string;
  defaultPresetId: string;
  allowedOperations: Set<string>;
  peersByMuseId: Map<string, MusePeerContactRecord>;
  error?: string;
}

const UTF8_ENC = new TextEncoder();
const DEFAULT_CONFIRM_DELAYS_MS = [500, 900, 1400, 2000, 2500, 3000, 4000, 5000];

let activeMeshConnectPromise: Promise<MusePeerMeshConnectResult> | null = null;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('操作已取消'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('操作已取消'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function unwrapDaemonResult(raw: any): any {
  if (raw && typeof raw === 'object') {
    if (raw.ok === false) {
      const msg =
        (typeof raw.error === 'string' && raw.error) ||
        (typeof raw.error?.message === 'string' && raw.error.message) ||
        (typeof raw.message === 'string' && raw.message) ||
        'Muse daemon 返回错误';
      throw new Error(msg);
    }
    if ('result' in raw && raw.result !== undefined) {
      return raw.result;
    }
  }
  return raw;
}

async function daemonRequestJson(
  conn: MuseNoiseConnection,
  verb: 'GET' | 'POST' | 'DELETE' | 'PATCH',
  reqPath: string,
  bodyObj?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<any> {
  const hasBody = bodyObj !== undefined;
  const headers: Array<[string, string]> = [['accept', 'application/json']];
  let body: Uint8Array = new Uint8Array(0);
  if (hasBody) {
    headers.push(['content-type', 'application/json']);
    body = UTF8_ENC.encode(JSON.stringify(bodyObj));
  }
  const chunks: Uint8Array[] = [];
  await conn.requestStream(
    {
      service: 'daemon',
      verb,
      path: reqPath,
      headers,
      body,
    },
    (chunk) => chunks.push(chunk),
    signal,
  );
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Muse daemon 返回了非 JSON 响应（${reqPath}）`);
  }
  return unwrapDaemonResult(parsed);
}

function parsePeerItem(raw: any): MusePeerContactRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const museId = typeof raw.muse_id === 'string' ? raw.muse_id.trim() : '';
  if (!museId) return null;
  return {
    museId,
    relationshipGenerationId:
      typeof raw.relationship_generation_id === 'string' && raw.relationship_generation_id.trim()
        ? raw.relationship_generation_id.trim()
        : undefined,
    relationshipRevision:
      typeof raw.relationship_revision === 'number' ? raw.relationship_revision : undefined,
    displayName: typeof raw.display_name === 'string' ? raw.display_name.trim() || undefined : undefined,
    agentName: typeof raw.agent_name === 'string' ? raw.agent_name.trim() || undefined : undefined,
    status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'unknown',
    trustPreset: typeof raw.trust_preset === 'string' ? raw.trust_preset.trim() || undefined : undefined,
    ownerConfirmed: typeof raw.owner_confirmed === 'boolean' ? raw.owner_confirmed : undefined,
    sasConfirmedLocal: typeof raw.sas_confirmed_local === 'boolean' ? raw.sas_confirmed_local : undefined,
    pairedAtMs: typeof raw.paired_at_ms === 'number' ? raw.paired_at_ms : undefined,
  };
}

async function fetchAllPeers(
  conn: MuseNoiseConnection,
  signal?: AbortSignal,
): Promise<Map<string, MusePeerContactRecord>> {
  const map = new Map<string, MusePeerContactRecord>();
  let cursor: string | null = null;
  const seenCursors = new Set<string>();

  for (let page = 0; page < 10; page++) {
    const qs = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : '?limit=100';
    const data = await daemonRequestJson(conn, 'GET', `/peers${qs}`, undefined, signal);
    const items = Array.isArray(data?.items) ? data.items : [];
    for (const raw of items) {
      const parsed = parsePeerItem(raw);
      if (parsed) map.set(parsed.museId, parsed);
    }
    const next = typeof data?.next_cursor === 'string' && data.next_cursor.trim() ? data.next_cursor.trim() : null;
    if (!next || seenCursors.has(next)) break;
    seenCursors.add(next);
    cursor = next;
  }

  return map;
}

function resolveTargetAccounts(opts?: MusePeerMeshOptions): StoredMuseCloudAccount[] {
  if (opts?.accounts) {
    return opts.accounts.filter((a) => a.enabled && a.cookieHeader.trim());
  }
  if (Array.isArray(opts?.accountIds) && opts.accountIds.length > 0) {
    const out: StoredMuseCloudAccount[] = [];
    const seen = new Set<string>();
    for (const rawId of opts.accountIds) {
      const id = String(rawId || '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const found = getMuseCloudAccountById(id);
      if (found && found.enabled && found.cookieHeader.trim()) {
        out.push(found);
      }
    }
    return out;
  }
  return listEnabledMuseCloudAccounts();
}

async function openLiveSession(
  account: StoredMuseCloudAccount,
  opts?: MusePeerMeshOptions,
): Promise<LiveAccountSession> {
  const conn = new MuseNoiseConnection();
  try {
    const boot = await bootstrapMuseSession(account.cookieHeader, {
      controlOrigin: opts?.controlOrigin,
      signal: opts?.signal,
    });
    await connectWithWakeRetry(conn, {
      cookieHeader: account.cookieHeader,
      controlOrigin: opts?.controlOrigin,
      wsBase: opts?.noiseWsBase,
      boot,
      signal: opts?.signal,
      retryDelaysMs: opts?.connectRetryDelaysMs,
    });
    const status = await daemonRequestJson(conn, 'GET', '/peers/status', undefined, opts?.signal);
    const museId =
      typeof status?.identity?.muse_id === 'string' && status.identity.muse_id.trim()
        ? status.identity.muse_id.trim()
        : undefined;
    const supported = Boolean(status?.supported && status?.availability !== 'disabled');
    const allowedOperations = new Set<string>(
      Array.isArray(status?.allowed_operations)
        ? status.allowed_operations.filter((x: unknown): x is string => typeof x === 'string')
        : [],
    );
    const invitePresets = Array.isArray(status?.invite_presets)
      ? status.invite_presets.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    const defaultPresetId =
      (typeof status?.default_preset_id === 'string' && status.default_preset_id.trim()) ||
      invitePresets[0] ||
      'restricted';

    const [peersByMuseId, ownAgentName] = await Promise.all([
      supported ? fetchAllPeers(conn, opts?.signal) : Promise.resolve(new Map()),
      fetchMuseIdentityName(conn, opts?.signal).catch(() => undefined),
    ]);

    return {
      account,
      conn,
      viewerId: boot.viewerId ?? account.viewerId,
      vmName: boot.lease.vmName ?? account.vmName,
      museId,
      agentName: ownAgentName,
      supported,
      availability: typeof status?.availability === 'string' ? status.availability : undefined,
      defaultPresetId,
      allowedOperations,
      peersByMuseId,
    };
  } catch (err) {
    conn.close();
    return {
      account,
      conn: null,
      viewerId: account.viewerId,
      vmName: account.vmName,
      supported: false,
      defaultPresetId: 'restricted',
      allowedOperations: new Set(),
      peersByMuseId: new Map(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildTargetPairIndices(
  sessions: LiveAccountSession[],
  topology: MusePeerTopology,
  hubAccountId?: string,
): { pairs: Array<[number, number]>; resolvedHubId?: string } {
  if (sessions.length < 2) return { pairs: [], resolvedHubId: hubAccountId };
  if (topology === 'star') {
    const hubIdx = hubAccountId
      ? Math.max(0, sessions.findIndex((s) => s.account.id === hubAccountId))
      : 0;
    const resolvedHubId = sessions[hubIdx]?.account.id;
    const pairs: Array<[number, number]> = [];
    for (let i = 0; i < sessions.length; i++) {
      if (i !== hubIdx) pairs.push([hubIdx, i]);
    }
    return { pairs, resolvedHubId };
  }
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < sessions.length; i++) {
    for (let j = i + 1; j < sessions.length; j++) {
      pairs.push([i, j]);
    }
  }
  return { pairs };
}

function toAccountSummaries(sessions: LiveAccountSession[]): MusePeerAccountSummary[] {
  // Discover each account's Muse agent_name from peers that already know it.
  const discoveredAgentName = new Map<string, string>();
  for (const s of sessions) {
    for (const peer of s.peersByMuseId.values()) {
      if (peer.agentName && !discoveredAgentName.has(peer.museId)) {
        discoveredAgentName.set(peer.museId, peer.agentName);
      }
    }
  }

  return sessions.map((s) => ({
    accountId: s.account.id,
    name: s.account.name,
    viewerId: s.viewerId,
    vmName: s.vmName,
    museId: s.museId,
    agentName: s.agentName ?? (s.museId ? discoveredAgentName.get(s.museId) : undefined),
    peerCount: s.peersByMuseId.size,
    supported: s.supported,
    availability: s.availability,
    canInvite: s.allowedOperations.has('create_invitation'),
    canAccept: s.allowedOperations.has('accept_invitation'),
    error: s.error,
  }));
}

function evaluatePair(a: LiveAccountSession, b: LiveAccountSession): MusePeerPairState {
  const base = {
    aId: a.account.id,
    aName: a.account.name,
    bId: b.account.id,
    bName: b.account.name,
  };
  if (!a.conn || !b.conn || !a.museId || !b.museId || !a.supported || !b.supported) {
    return { ...base, status: 'unreachable' };
  }
  if (a.museId === b.museId) {
    return { ...base, status: 'same_account' };
  }
  const aRec = a.peersByMuseId.get(b.museId);
  const bRec = b.peersByMuseId.get(a.museId);
  const aSeesB = aRec
    ? {
        status: aRec.status,
        relationshipGenerationId: aRec.relationshipGenerationId,
        ownerConfirmed: aRec.ownerConfirmed,
      }
    : undefined;
  const bSeesA = bRec
    ? {
        status: bRec.status,
        relationshipGenerationId: bRec.relationshipGenerationId,
        ownerConfirmed: bRec.ownerConfirmed,
      }
    : undefined;
  const relationshipGenerationId =
    aRec?.relationshipGenerationId ?? bRec?.relationshipGenerationId;

  if (aRec?.status === 'verified' && bRec?.status === 'verified') {
    return { ...base, status: 'connected', relationshipGenerationId, aSeesB, bSeesA };
  }
  if (aRec || bRec) {
    return { ...base, status: 'pending_confirm', relationshipGenerationId, aSeesB, bSeesA };
  }
  return { ...base, status: 'missing' };
}

function summarizePairs(pairs: MusePeerPairState[]) {
  let connected = 0;
  let pendingConfirm = 0;
  let missing = 0;
  let unreachable = 0;
  for (const p of pairs) {
    if (p.status === 'connected') connected++;
    else if (p.status === 'pending_confirm') pendingConfirm++;
    else if (p.status === 'missing') missing++;
    else unreachable++;
  }
  return { total: pairs.length, connected, pendingConfirm, missing, unreachable };
}

async function tryConfirmSasPair(
  a: LiveAccountSession,
  b: LiveAccountSession,
  relGenId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!a.conn || !b.conn) return false;
  if (!a.allowedOperations.has('read_safety_code') || !a.allowedOperations.has('confirm_safety_code')) {
    return false;
  }
  if (!b.allowedOperations.has('read_safety_code') || !b.allowedOperations.has('confirm_safety_code')) {
    return false;
  }
  try {
    const encoded = encodeURIComponent(relGenId);
    const [sasA, sasB] = await Promise.all([
      daemonRequestJson(a.conn, 'GET', `/peers/requests/${encoded}/sas`, undefined, signal),
      daemonRequestJson(b.conn, 'GET', `/peers/requests/${encoded}/sas`, undefined, signal),
    ]);
    if (!sasA?.digits || !sasB?.digits || sasA.digits !== sasB.digits) {
      return false;
    }
    if (!sasA?.ceremony_id || !sasB?.ceremony_id) return false;
    await Promise.all([
      daemonRequestJson(
        a.conn,
        'POST',
        `/peers/requests/${encoded}/sas/confirm`,
        {
          relationship_generation_id: relGenId,
          ceremony_id: sasA.ceremony_id,
          confirm_request_id: crypto.randomUUID(),
        },
        signal,
      ),
      daemonRequestJson(
        b.conn,
        'POST',
        `/peers/requests/${encoded}/sas/confirm`,
        {
          relationship_generation_id: relGenId,
          ceremony_id: sasB.ceremony_id,
          confirm_request_id: crypto.randomUUID(),
        },
        signal,
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

async function confirmRelationship(
  inviter: LiveAccountSession,
  acceptor: LiveAccountSession,
  relGenId: string,
  opts?: MusePeerMeshOptions,
): Promise<{ verified: boolean; lastError?: string }> {
  if (!inviter.conn || !acceptor.conn || !inviter.museId || !acceptor.museId) {
    return { verified: false, lastError: '账号连接已断开' };
  }
  const encoded = encodeURIComponent(relGenId);
  const delays = opts?.confirmRetryDelaysMs ?? DEFAULT_CONFIRM_DELAYS_MS;
  let lastError: string | undefined;
  let inviterConfirmed = false;
  let acceptorConfirmed = false;

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    // 1. Inviter confirms first (in Muse's protocol, inviter confirmation transitions both sides to verified).
    if (!inviterConfirmed) {
      try {
        const res = await daemonRequestJson(
          inviter.conn,
          'POST',
          `/peers/requests/${encoded}/confirm`,
          undefined,
          opts?.signal,
        );
        const state = typeof res?.state === 'string' ? res.state : '';
        if (state === 'verified') {
          inviterConfirmed = true;
          acceptorConfirmed = true;
        } else if (state === 'confirmed_local') {
          inviterConfirmed = true;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    // 2. If not yet verified on both sides, also attempt confirm on acceptor when needed.
    if (!acceptorConfirmed && (inviterConfirmed || attempt >= 1)) {
      try {
        const res = await daemonRequestJson(
          acceptor.conn,
          'POST',
          `/peers/requests/${encoded}/confirm`,
          undefined,
          opts?.signal,
        );
        const state = typeof res?.state === 'string' ? res.state : '';
        if (state === 'verified') {
          inviterConfirmed = true;
          acceptorConfirmed = true;
        } else if (state === 'confirmed_local') {
          acceptorConfirmed = true;
        }
      } catch (err) {
        // Acceptor often doesn't need a separate confirm; only record error if inviter also failed.
        if (!inviterConfirmed && !lastError) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    // 3. Refresh peer lists on both sides to check whether both reached verified.
    try {
      const [peersA, peersB] = await Promise.all([
        fetchAllPeers(inviter.conn, opts?.signal),
        fetchAllPeers(acceptor.conn, opts?.signal),
      ]);
      inviter.peersByMuseId = peersA;
      acceptor.peersByMuseId = peersB;
      const aRec = peersA.get(acceptor.museId);
      const bRec = peersB.get(inviter.museId);
      if (aRec?.status === 'verified' && bRec?.status === 'verified') {
        return { verified: true };
      }
      // If both confirmed locally but still awaiting SAS verification, run SAS check & confirm fallback.
      if (
        attempt >= 2 &&
        inviterConfirmed &&
        acceptorConfirmed &&
        (aRec?.status !== 'verified' || bRec?.status !== 'verified')
      ) {
        await tryConfirmSasPair(inviter, acceptor, relGenId, opts?.signal);
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }

    if (attempt < delays.length) {
      await sleepAbortable(delays[attempt]!, opts?.signal);
    }
  }

  // Final read check in case propagation just completed.
  try {
    const [peersA, peersB] = await Promise.all([
      fetchAllPeers(inviter.conn, opts?.signal),
      fetchAllPeers(acceptor.conn, opts?.signal),
    ]);
    inviter.peersByMuseId = peersA;
    acceptor.peersByMuseId = peersB;
    if (
      peersA.get(acceptor.museId)?.status === 'verified' &&
      peersB.get(inviter.museId)?.status === 'verified'
    ) {
      return { verified: true };
    }
  } catch {
    // ignore
  }

  return { verified: false, lastError: lastError || '等待双方确认超时' };
}

async function pairTwoAccounts(
  a: LiveAccountSession,
  b: LiveAccountSession,
  opts?: MusePeerMeshOptions,
): Promise<MusePeerConnectPairResult> {
  const started = Date.now();
  const base = {
    aId: a.account.id,
    aName: a.account.name,
    bId: b.account.id,
    bName: b.account.name,
  };

  if (!a.conn || !a.museId || !a.supported) {
    return {
      ...base,
      outcome: 'failed',
      error: `${a.account.name} 未就绪：${a.error || '不支持或未启用互联'}`,
      durationMs: Date.now() - started,
    };
  }
  if (!b.conn || !b.museId || !b.supported) {
    return {
      ...base,
      outcome: 'failed',
      error: `${b.account.name} 未就绪：${b.error || '不支持或未启用互联'}`,
      durationMs: Date.now() - started,
    };
  }
  if (a.museId === b.museId) {
    return {
      ...base,
      outcome: 'failed',
      error: '两个条目指向同一个 Muse 账号，无法自连',
      durationMs: Date.now() - started,
    };
  }

  const pairState = evaluatePair(a, b);
  if (pairState.status === 'connected') {
    return {
      ...base,
      outcome: 'already_connected',
      relationshipGenerationId: pairState.relationshipGenerationId,
      durationMs: Date.now() - started,
    };
  }

  // If a pending relationship already exists, try confirming it before minting a new invite.
  if (pairState.status === 'pending_confirm' && pairState.relationshipGenerationId) {
    const confirmed = await confirmRelationship(a, b, pairState.relationshipGenerationId, opts);
    if (confirmed.verified) {
      return {
        ...base,
        outcome: 'confirmed_existing',
        relationshipGenerationId: pairState.relationshipGenerationId,
        durationMs: Date.now() - started,
      };
    }
  }

  // Pick inviter/acceptor according to allowed operations if asymmetric.
  let inviter = a;
  let acceptor = b;
  if (!a.allowedOperations.has('create_invitation') && b.allowedOperations.has('create_invitation')) {
    inviter = b;
    acceptor = a;
  }
  if (!inviter.allowedOperations.has('create_invitation')) {
    return {
      ...base,
      outcome: 'failed',
      error: `${inviter.account.name} 当前账号没有发起邀请权限`,
      durationMs: Date.now() - started,
    };
  }
  if (!acceptor.allowedOperations.has('accept_invitation')) {
    return {
      ...base,
      outcome: 'failed',
      error: `${acceptor.account.name} 当前账号没有接受邀请权限`,
      durationMs: Date.now() - started,
    };
  }

  let inviteIdToRevoke: string | undefined;
  try {
    // Step 1: Inviter creates an invitation
    const inviteRes = await daemonRequestJson(
      inviter.conn!,
      'POST',
      '/peers/invites',
      {
        create_request_id: crypto.randomUUID(),
        offered_preset: inviter.defaultPresetId || 'restricted',
        label: acceptor.account.name,
      },
      opts?.signal,
    );
    const fragment = typeof inviteRes?.fragment === 'string' ? inviteRes.fragment.trim() : '';
    const inviteRelGenId =
      typeof inviteRes?.relationship_generation_id === 'string'
        ? inviteRes.relationship_generation_id.trim()
        : '';
    inviteIdToRevoke =
      typeof inviteRes?.invite_id_b64 === 'string' && inviteRes.invite_id_b64.trim()
        ? inviteRes.invite_id_b64.trim()
        : typeof inviteRes?.invite_id === 'string' && inviteRes.invite_id.trim()
          ? inviteRes.invite_id.trim()
          : undefined;

    if (!fragment) {
      throw new Error('Muse 未返回邀请 fragment');
    }

    // Step 2: Acceptor accepts the invitation directly with the fragment
    const acceptRes = await daemonRequestJson(
      acceptor.conn!,
      'POST',
      '/peers/invites/accept',
      { fragment },
      opts?.signal,
    );
    // Invite has been consumed by acceptor; do not revoke on subsequent steps.
    inviteIdToRevoke = undefined;

    const relGenId =
      (typeof acceptRes?.relationship_generation_id === 'string' &&
        acceptRes.relationship_generation_id.trim()) ||
      inviteRelGenId;
    if (!relGenId) {
      throw new Error('Muse 未返回 relationship_generation_id');
    }

    // Step 3: Confirm on inviter (and acceptor / SAS fallback if needed) until both sides show verified
    const confirmed = await confirmRelationship(inviter, acceptor, relGenId, opts);
    if (!confirmed.verified) {
      throw new Error(confirmed.lastError || '配对确认未完成');
    }

    return {
      ...base,
      outcome: 'connected',
      relationshipGenerationId: relGenId,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    if (inviteIdToRevoke && inviter.conn?.isConnected()) {
      await daemonRequestJson(
        inviter.conn,
        'DELETE',
        `/peers/invites/${encodeURIComponent(inviteIdToRevoke)}`,
        undefined,
        opts?.signal,
      ).catch(() => undefined);
    }
    return {
      ...base,
      outcome: 'failed',
      error: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - started,
    };
  }
}

export async function inspectMusePeerMesh(
  opts?: MusePeerMeshOptions,
): Promise<MusePeerMeshInspection> {
  const topology: MusePeerTopology = opts?.topology === 'star' ? 'star' : 'mesh';
  const targetAccounts = resolveTargetAccounts(opts);
  const sessions = await Promise.all(targetAccounts.map((acc) => openLiveSession(acc, opts)));
  try {
    const { pairs: indexPairs, resolvedHubId } = buildTargetPairIndices(
      sessions,
      topology,
      opts?.hubAccountId,
    );
    const pairs = indexPairs.map(([i, j]) => evaluatePair(sessions[i]!, sessions[j]!));
    return {
      ok: true,
      topology,
      hubAccountId: resolvedHubId,
      accounts: toAccountSummaries(sessions),
      pairs,
      counts: summarizePairs(pairs),
      inspectedAt: Date.now(),
    };
  } finally {
    for (const s of sessions) s.conn?.close();
  }
}

export async function connectMusePeerMesh(
  opts?: MusePeerMeshOptions,
): Promise<MusePeerMeshConnectResult> {
  if (activeMeshConnectPromise) {
    throw new Error('已有一个 Muse 全员互联任务正在执行中，请稍候完成后再试');
  }

  const run = (async (): Promise<MusePeerMeshConnectResult> => {
    const topology: MusePeerTopology = opts?.topology === 'star' ? 'star' : 'mesh';
    const targetAccounts = resolveTargetAccounts(opts);
    const sessions = await Promise.all(targetAccounts.map((acc) => openLiveSession(acc, opts)));
    try {
      const { pairs: indexPairs, resolvedHubId } = buildTargetPairIndices(
        sessions,
        topology,
        opts?.hubAccountId,
      );
      const results: MusePeerConnectPairResult[] = [];
      const interDelay = opts?.interPairDelayMs ?? 250;

      for (let idx = 0; idx < indexPairs.length; idx++) {
        const [i, j] = indexPairs[idx]!;
        const pairRes = await pairTwoAccounts(sessions[i]!, sessions[j]!, opts);
        results.push(pairRes);
        if (
          idx < indexPairs.length - 1 &&
          interDelay > 0 &&
          pairRes.outcome !== 'already_connected'
        ) {
          await sleepAbortable(interDelay, opts?.signal);
        }
      }

      let alreadyConnected = 0;
      let newlyConnected = 0;
      let confirmedExisting = 0;
      let failed = 0;
      for (const r of results) {
        if (r.outcome === 'already_connected') alreadyConnected++;
        else if (r.outcome === 'connected') newlyConnected++;
        else if (r.outcome === 'confirmed_existing') confirmedExisting++;
        else failed++;
      }

      return {
        ok: failed === 0,
        topology,
        hubAccountId: resolvedHubId,
        accounts: toAccountSummaries(sessions),
        results,
        counts: {
          total: results.length,
          alreadyConnected,
          newlyConnected,
          confirmedExisting,
          failed,
        },
        finishedAt: Date.now(),
      };
    } finally {
      for (const s of sessions) s.conn?.close();
    }
  })();

  activeMeshConnectPromise = run;
  try {
    return await run;
  } finally {
    if (activeMeshConnectPromise === run) {
      activeMeshConnectPromise = null;
    }
  }
}

import { incompleteCommand } from '../cloud-command.js';
import {
  isAllSessionsApprovalEnabled,
  watchApprovals,
  type ApprovalScope,
} from './approvals.js';
import { listEnabledMuseCloudAccounts, type MuseQuotaInfo, type StoredMuseCloudAccount } from './store.js';
/**
 * Meta Muse (muse.ai) cloud direct outbound client.
 * Uses pure Node.js 24 built-ins (fetch, WebSocket, node:crypto) with zero extra npm dependencies.
 * Protocol flow referenced from qybaihe/botark (MIT License):
 *   1. HTTPS control plane with user's browser Cookie -> auth check, VM wake/lease, JWT + notary token
 *   2. WebSocket -> Noise_XX_25519_AESGCM_SHA256 handshake -> encrypted HTTP-over-Noise RPC
 *   3. POST /chat/stream (daemon service) -> NDJSON streaming deltas
 */
import crypto, { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  NoiseTransport,
  NoiseXXInitiator,
  type MuseHttpRequest,
  type MuseInboundFrame,
} from './noise.js';
import { PbWriter, utf8 } from './proto.js';
import { formatProxyNetworkHint, syncSystemProxy } from '../net-proxy.js';

const DEFAULT_CONTROL_ORIGIN =
  process.env.MUSE_CONTROL_ORIGIN?.trim() || `https://${'muse'}.${'ai'}`;
const DEFAULT_NOISE_WS_BASE =
  process.env.MUSE_NOISE_WS_URL?.trim() || `wss://${'hatch'}.${'metaaivm'}.${'com'}/v1/noise`;

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';

export interface MuseVmLease {
  vmId: string;
  vmName: string;
  gatewayUrl: string;
}

export interface MuseConnectionTestResult {
  ok: boolean;
  authVerified?: boolean;
  networkError?: boolean;
  viewerId?: string;
  vmName?: string;
  vmId?: string;
  agentName?: string;
  latencyMs: number;
  error?: string;
}

function isLikelyNetworkError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? '')}` : String(err);
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_|socket|WebSocket|握手超时|网络请求失败/i.test(
    msg,
  );
}

export interface MuseOutboundAttachment {
  localPath: string;
  filename: string;
  mimeType: string;
}

export interface MuseDownloadedMedia {
  vmPath: string;
  localPath: string;
  relPath: string;
  filename: string;
  mimeType: string;
  size: number;
  kind: 'video' | 'image' | 'audio' | 'file';
}

export interface MuseChatRunOptions {
  approvalScope?: ApprovalScope;
  prompt: string;
  sessionId?: string;
  sessionTitle?: string;
  attachments?: MuseOutboundAttachment[];
  mediaOutputDir?: string;
  mediaRelPrefix?: string;
  senderSlug?: string;
  signal?: AbortSignal;
  onDelta?: (accumulated: string, statusText?: string) => void;
  controlOrigin?: string;
  noiseWsBase?: string;
}

export interface MuseInteractiveWidget {
  widgetId: string;
  kind: 'option' | 'approval' | 'question';
  title?: string;
  options: string[];
}

export interface MuseChatRunResult {
  reply: string;
  sessionId?: string;
  vmName?: string;
  mediaFiles?: MuseDownloadedMedia[];
  widgets?: MuseInteractiveWidget[];
}

function extractVmId(rawVmId: unknown, gatewayUrl: string): string {
  if (typeof rawVmId === 'string' && rawVmId.trim()) return rawVmId.trim();
  try {
    const host = new URL(gatewayUrl).hostname;
    const first = host.split('.')[0]?.trim();
    if (first && first.length >= 6) return first;
  } catch {
    // ignore malformed URL
  }
  throw new Error('Muse 控制面未返回有效的 vmId / gatewayUrl');
}

function extractLeaseFromObject(raw: unknown): MuseVmLease | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidates: Array<Record<string, unknown>> = [raw as Record<string, unknown>];
  for (const key of ['vm', 'session', 'data', 'hatch', 'lease']) {
    const nested = (raw as Record<string, unknown>)[key];
    if (nested && typeof nested === 'object') {
      candidates.push(nested as Record<string, unknown>);
    }
  }
  for (const obj of candidates) {
    const gatewayUrl = String(
      obj.gatewayUrl || obj.gateway_url || obj.vmAddress || obj.vm_address || obj.vmUrl || obj.vm_url || obj.wsUrl || obj.ws_url || '',
    ).trim();
    const vmName = String(obj.vmName || obj.vm_name || obj.name || '').trim();
    const rawVmId = obj.vmId || obj.vm_id;
    if (gatewayUrl) {
      const vmId = extractVmId(rawVmId, gatewayUrl);
      return { vmId, vmName: vmName || vmId, gatewayUrl };
    }
    if (typeof rawVmId === 'string' && rawVmId.trim()) {
      const vmId = rawVmId.trim();
      return {
        vmId,
        vmName: vmName || vmId,
        gatewayUrl: `wss://${vmId}.${'metaaivm'}.${'com'}/`,
      };
    }
  }
  return null;
}

function extractLeaseFromHtml(html: string): MuseVmLease | null {
  const vmHostMatch = html.match(/(?:wss?|https?):\/\/([a-zA-Z0-9_-]{6,})\.metaaivm\.com(?:\/[^\s"'<>]*)?/);
  const vmNameMatch = html.match(/"vm(?:Name|_name)"\s*:\s*"([^"]+)"/);
  const gatewayMatch = html.match(/"gateway(?:Url|_url)"\s*:\s*"([^"]+)"/);
  if (gatewayMatch?.[1]) {
    const gatewayUrl = gatewayMatch[1].replace(/\\u002F/gi, '/');
    const vmId = extractVmId(vmHostMatch?.[1], gatewayUrl);
    return { vmId, vmName: vmNameMatch?.[1] || vmId, gatewayUrl };
  }
  if (vmHostMatch?.[1]) {
    const vmId = vmHostMatch[1];
    return {
      vmId,
      vmName: vmNameMatch?.[1] || vmId,
      gatewayUrl: `wss://${vmId}.${'metaaivm'}.${'com'}/`,
    };
  }
  return null;
}

async function controlFetch<T = Record<string, unknown>>(
  origin: string,
  method: 'GET' | 'POST',
  endpointPath: string,
  cookieHeader: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ status: number; data: T; rawText: string }> {
  const base = origin.replace(/\/+$/, '');
  await syncSystemProxy(base);
  const headers: Record<string, string> = {
    Accept: endpointPath === '/' ? 'text/html,application/xhtml+xml,*/*' : 'application/json',
    Cookie: cookieHeader,
    Origin: base,
    Referer: `${base}/`,
    'User-Agent': BROWSER_UA,
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': endpointPath === '/' ? 'navigate' : 'cors',
    'Sec-Fetch-Dest': endpointPath === '/' ? 'document' : 'empty',
  };
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
  }
  const payload = method === 'POST' ? JSON.stringify(body ?? {}) : undefined;
  const maxAttempts = 3;
  let lastErr: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(`${base}${endpointPath}`, {
        method,
        headers,
        body: payload,
        signal,
      });

      const text = await res.text().catch(() => '');
      if (attempt < maxAttempts - 1 && (res.status === 502 || res.status === 503 || res.status === 504)) {
        await sleepAbortable(1000 * (attempt + 1), signal);
        continue;
      }
      let parsed: any = null;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { raw: text };
      }
      return { status: res.status, data: parsed as T, rawText: text };
    } catch (err) {
      lastErr = err;
      if (signal?.aborted || attempt >= maxAttempts - 1) throw err;
      await syncSystemProxy(base, { force: true });
      await sleepAbortable(1000 * (attempt + 1), signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Muse 控制面网络请求失败');
}

async function controlPost<T = Record<string, unknown>>(
  origin: string,
  endpointPath: string,
  cookieHeader: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const { status, data, rawText } = await controlFetch<T>(origin, 'POST', endpointPath, cookieHeader, body, signal);
  if (status < 200 || status >= 300) {
    const parsed = data as any;
    const detail = parsed?.error || parsed?.message || rawText.slice(0, 200) || `HTTP ${status}`;
    if (status === 401 || status === 403) {
      throw new Error(`Muse 接口 ${endpointPath} 拒绝访问（${status}）：${detail}`);
    }
    throw new Error(`Muse 控制面请求 ${endpointPath} 失败（${status}）：${detail}`);
  }
  return data;
}

export async function bootstrapMuseSession(
  cookieHeader: string,
  opts?: { controlOrigin?: string; signal?: AbortSignal; onAuthVerified?: (viewerId?: string) => void },
): Promise<{ viewerId?: string; lease: MuseVmLease; authToken: string; notaryToken?: string }> {
  const origin = opts?.controlOrigin || DEFAULT_CONTROL_ORIGIN;
  const signal = opts?.signal;

  const auth = await controlPost<{ ok?: boolean; viewer_id?: string; outcome?: string }>(
    origin,
    '/api/auth/check',
    cookieHeader,
    {},
    signal,
  );
  if (auth.ok === false) {
    throw new Error(`Muse Cookie 未通过鉴权（${auth.outcome || 'unauthorized'}），请重新登录或粘贴 Cookie`);
  }
  const viewerId = auth.viewer_id ? String(auth.viewer_id) : undefined;
  opts?.onAuthVerified?.(viewerId);

  // 1. Check GET /api/session first (already-assigned VM)
  let lease: MuseVmLease | null = null;
  const sessionRes = await controlFetch<Record<string, unknown>>(
    origin,
    'GET',
    '/api/session',
    cookieHeader,
    undefined,
    signal,
  ).catch(() => null);
  if (sessionRes && sessionRes.status >= 200 && sessionRes.status < 300) {
    lease = extractLeaseFromObject(sessionRes.data);
  }

  // 2. Best-effort VM wake before leasing / connecting
  await controlPost(
    origin,
    '/api/hatch/vm/wake',
    cookieHeader,
    lease ? { vm_id: lease.vmId, vmName: lease.vmName, retry_count: 0 } : {},
    signal,
  ).catch(() => undefined);

  // 3. If no VM yet, request lease-vm (note: Muse returns 403 when a VM is already assigned!)
  if (!lease) {
    const leaseFetch = await controlFetch<Record<string, unknown>>(
      origin,
      'POST',
      '/api/hatch/lease-vm',
      cookieHeader,
      { vmType: 'hatch_vm' },
      signal,
    );
    if (leaseFetch.status >= 200 && leaseFetch.status < 300) {
      lease = extractLeaseFromObject(leaseFetch.data);
    } else if (leaseFetch.status === 403) {
      // Fallback: scrape muse.ai HTML for already-assigned VM info
      const pageRes = await controlFetch<Record<string, unknown>>(
        origin,
        'GET',
        '/',
        cookieHeader,
        undefined,
        signal,
      ).catch(() => null);
      if (pageRes && pageRes.status >= 200 && pageRes.status < 300) {
        lease = extractLeaseFromHtml(pageRes.rawText);
      }
      if (!lease) {
        const detail =
          (leaseFetch.data as any)?.error ||
          (leaseFetch.data as any)?.message ||
          leaseFetch.rawText.slice(0, 160) ||
          'Forbidden';
        throw new Error(`Muse /api/hatch/lease-vm 返回 403 且未能从会话/页面解析已有 VM：${detail}`);
      }
    } else {
      const detail =
        (leaseFetch.data as any)?.error ||
        (leaseFetch.data as any)?.message ||
        leaseFetch.rawText.slice(0, 160) ||
        `HTTP ${leaseFetch.status}`;
      throw new Error(`Muse 控制面请求 /api/hatch/lease-vm 失败（${leaseFetch.status}）：${detail}`);
    }
  }

  if (!lease) {
    throw new Error('Muse VM 分配未就绪，请稍后重试');
  }

  const tokenRes = await controlPost<{
    token?: string;
    notary_token?: string;
    notaryToken?: string;
  }>(
    origin,
    '/api/hatch/token',
    cookieHeader,
    { vmAddress: lease.gatewayUrl, vmName: lease.vmName },
    signal,
  );
  const authToken = String(tokenRes.token || '').trim();
  if (!authToken) {
    throw new Error('Muse 控制面未返回 VM 访问令牌');
  }

  let notaryToken = String(tokenRes.notary_token || tokenRes.notaryToken || '').trim() || undefined;
  if (!notaryToken) {
    const notaryRes = await controlPost<{ notaryToken?: string; notary_token?: string }>(
      origin,
      '/api/hatch/noise-notary-token',
      cookieHeader,
      { vmName: lease.vmName },
      signal,
    ).catch(() => null);
    notaryToken =
      String(notaryRes?.notaryToken || notaryRes?.notary_token || '').trim() || undefined;
  }

  return {
    viewerId: auth.viewer_id ? String(auth.viewer_id) : undefined,
    lease,
    authToken,
    notaryToken,
  };
}

function toUint8Array(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (typeof data === 'string') return utf8.enc(data);
  throw new Error('Unsupported WebSocket frame payload');
}

export class MuseNoiseConnection {
  private ws: WebSocket | null = null;
  private transport: NoiseTransport | null = null;
  private listeners = new Map<bigint, (frame: MuseInboundFrame) => void>();
  private closed = false;

  async connect(params: {
    wsBase?: string;
    vmId: string;
    authToken: string;
    notaryToken?: string;
    signal?: AbortSignal;
    handshakeTimeoutMs?: number;
  }): Promise<void> {
    // Clean up any prior failed/closed socket and reset state so retries on the same instance work cleanly.
    this.close();
    this.closed = false;

    const base = params.wsBase || DEFAULT_NOISE_WS_BASE;
    const url = new URL(base);
    url.searchParams.set('vm_id', params.vmId);
    url.searchParams.set('auth_token', params.authToken);
    if (params.notaryToken) url.searchParams.set('notary_token', params.notaryToken);
    url.searchParams.set('app_id', 'hatch-web');
    url.searchParams.set('request_id', crypto.randomUUID());

    const ws = new WebSocket(url.toString());
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    const initiator = new NoiseXXInitiator();
    const timeoutMs = params.handshakeTimeoutMs ?? 20_000;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        if (err) {
          this.close();
          reject(err);
        } else {
          resolve();
        }
      };

      const onAbort = () => done(new Error('Muse 连接已取消'));
      params.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        done(new Error('Muse Noise_XX 握手超时'));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        try {
          const payload1 = new PbWriter().bytes(1, randomBytes(32)).finish();
          const msg1 = initiator.writeMessage1(payload1);
          ws.send(msg1);
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      });

      const onHandshakeMessage = (evt: MessageEvent) => {
        try {
          const msg2 = toUint8Array(evt.data);
          initiator.readMessage2(msg2);
          const msg3 = initiator.writeMessage3(new Uint8Array(0));
          ws.send(msg3);
          const [sendCipher, recvCipher] = initiator.split();
          this.transport = new NoiseTransport(sendCipher, recvCipher);
          ws.removeEventListener('message', onHandshakeMessage);
          ws.addEventListener('message', this.handleTransportMessage);
          done();
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      };

      ws.addEventListener('message', onHandshakeMessage);
      ws.addEventListener('error', () => done(new Error('Muse WebSocket 连接失败')));
      ws.addEventListener('close', (ev) => {
        if (!settled) {
          done(new Error(`Muse WebSocket 在握手完成前关闭（code=${ev.code}）`));
        } else {
          this.closed = true;
          for (const [streamId, fn] of this.listeners) {
            fn({ kind: 'reset', streamId, code: ev.code || 1006, reason: ev.reason || 'socket closed' });
          }
          this.listeners.clear();
        }
      });
    });
  }

  private handleTransportMessage = (evt: MessageEvent) => {
    if (!this.transport) return;
    try {
      const frame = this.transport.decrypt(toUint8Array(evt.data));
      if (!frame) return;
      const listener = this.listeners.get(frame.streamId);
      if (listener) listener(frame);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      for (const [streamId, fn] of this.listeners) {
        fn({ kind: 'reset', streamId, code: 1, reason });
      }
      this.listeners.clear();
      this.close();
    }
  };

  async requestStream(
    req: MuseHttpRequest,
    onChunk: (chunk: Uint8Array) => void,
    signal?: AbortSignal,
  ): Promise<{ status: number; headers: Array<[string, string]> }> {
    if (!this.ws || !this.transport || this.closed) {
      throw new Error('Muse Noise 通道未连接');
    }
    const { streamId, frames } = this.transport.encryptRequest(req);
    const ws = this.ws;

    return new Promise((resolve, reject) => {
      let status = 200;
      let headers: Array<[string, string]> = [];
      let finished = false;

      const cleanup = () => {
        this.listeners.delete(streamId);
        signal?.removeEventListener('abort', onAbort);
      };

      const finishOk = () => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve({ status, headers });
      };

      const finishErr = (err: Error) => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        try {
          if (this.transport && this.ws?.readyState === WebSocket.OPEN) {
            for (const f of this.transport.encryptReset(req.service, streamId, 'aborted')) {
              this.ws.send(f);
            }
          }
        } catch {
          // ignore
        }
        finishErr(new Error('Muse 请求已中止'));
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });

      this.listeners.set(streamId, (frame) => {
        if (frame.kind === 'response') {
          status = frame.status;
          headers = frame.headers;
          if (frame.status >= 400) {
            const errText = utf8.dec(frame.body).slice(0, 300);
            finishErr(new Error(`Muse daemon HTTP ${frame.status}: ${errText || 'request failed'}`));
            return;
          }
          if (frame.body.length > 0) onChunk(frame.body);
          if (frame.endBody) finishOk();
        } else if (frame.kind === 'bodyChunk') {
          if (frame.data.length > 0) onChunk(frame.data);
          if (frame.endBody) finishOk();
        } else if (frame.kind === 'reset') {
          if (frame.code === 0) finishOk();
          else finishErr(new Error(`Muse 流被重置（code=${frame.code}）：${frame.reason || 'reset'}`));
        }
      });

      try {
        for (const frame of frames) {
          ws.send(frame);
        }
      } catch (err) {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  isConnected(): boolean {
    return Boolean(this.ws && this.transport && !this.closed && this.ws.readyState === WebSocket.OPEN);
  }

  close(): void {
    this.closed = true;
    const pending = Array.from(this.listeners.values());
    this.listeners.clear();
    for (const listener of pending) {
      try {
        listener({ kind: 'reset', streamId: 0n, code: 1, reason: 'connection closed' });
      } catch {
        // ignore
      }
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.transport = null;
  }
}

export interface MuseNdjsonState {
  text: string;
  sessionId?: string;
  statusText?: string;
  done: boolean;
}

/** Parse one NDJSON line from Muse `/chat/stream` and update accumulated state. */
export function applyMuseNdjsonLine(line: string, state: MuseNdjsonState): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  let obj: any;
  try {
    obj = JSON.parse(trimmed);
  } catch {
    return false;
  }
  if (!obj || typeof obj !== 'object') return false;

  if (typeof obj.session_id === 'string' && obj.session_id) {
    state.sessionId = obj.session_id;
  }

  if (obj.type !== 'event') {
    return false;
  }

  const name = String(obj.event_name || '');
  const payload = obj.payload ?? {};

  if (name === 'delta.message_start') {
    state.statusText = 'Muse 正在回复…';
    return true;
  }
  if (name === 'delta.text_append') {
    const piece =
      typeof payload.text === 'string'
        ? payload.text
        : typeof payload.delta === 'string'
          ? payload.delta
          : '';
    if (piece) {
      state.text += piece;
      state.statusText = '正在输出…';
      return true;
    }
    return false;
  }
  if (name === 'delta.tool_start') {
    const toolName = typeof payload.name === 'string' ? payload.name : '';
    state.statusText = toolName ? `Muse 正在调用 ${toolName}…` : 'Muse 正在调用工具…';
    return true;
  }
  if (name === 'delta.tool_done') {
    state.statusText = 'Muse 正在整理结果…';
    return true;
  }
  if (name === 'message.assistant') {
    if (!state.text) {
      if (typeof payload.text === 'string' && payload.text) {
        state.text = payload.text;
        return true;
      }
      if (Array.isArray(payload.items)) {
        const joined = payload.items
          .filter((it: any) => it && it.type === 'text' && typeof it.text === 'string')
          .map((it: any) => it.text)
          .join('');
        if (joined) {
          state.text = joined;
          return true;
        }
      }
    }
    return false;
  }
  if (name === 'delta.message_done') {
    state.done = true;
    return true;
  }
  return false;
}

export async function connectWithWakeRetry(
  conn: MuseNoiseConnection,
  params: {
    cookieHeader: string;
    controlOrigin?: string;
    wsBase?: string;
    boot: { lease: MuseVmLease; authToken: string; notaryToken?: string };
    signal?: AbortSignal;
    onStatus?: (statusText: string) => void;
    retryDelaysMs?: number[];
  },
): Promise<void> {
  const delays = params.retryDelaysMs ?? [2_000, 3_000, 5_000, 7_000, 8_000, 10_000, 12_000];
  const origin = params.controlOrigin || DEFAULT_CONTROL_ORIGIN;
  let activeBoot = params.boot;
  let lastErr: unknown;

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      await conn.connect({
        wsBase: params.wsBase,
        vmId: activeBoot.lease.vmId,
        authToken: activeBoot.authToken,
        notaryToken: activeBoot.notaryToken,
        signal: params.signal,
      });
      return;
    } catch (err) {
      lastErr = err;
      if (params.signal?.aborted) throw err;
      if (attempt >= delays.length) break;

      // Sleeping/restarting Muse VMs return HTTP 502/503/504 on WS upgrade:
      // trigger /api/hatch/vm/wake and refresh tokens on later retries in case the VM rotated credentials.
      if (attempt === 0 || attempt === 3) {
        params.onStatus?.('Muse 云端主机正在唤醒，稍等片刻…');
        await controlPost(
          origin,
          '/api/hatch/vm/wake',
          params.cookieHeader,
          { vm_id: activeBoot.lease.vmId, vmName: activeBoot.lease.vmName, retry_count: attempt },
          params.signal,
        ).catch(() => undefined);
      } else if (attempt === 2 || attempt === 4) {
        params.onStatus?.(`Muse 云端主机重连中（刷新令牌，第 ${attempt + 1} 次）…`);
        const refreshed = await bootstrapMuseSession(params.cookieHeader, {
          controlOrigin: origin,
          signal: params.signal,
        }).catch(() => null);
        if (refreshed) activeBoot = refreshed;
      } else {
        params.onStatus?.(`Muse 云端主机唤醒中（第 ${attempt + 1} 次重连）…`);
      }
      await sleepAbortable(delays[attempt], params.signal);
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Muse WebSocket 连接失败（云端主机可能仍在唤醒中，请稍后重试）');
}

export async function fetchMuseIdentityName(
  conn: MuseNoiseConnection,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const chunks: Uint8Array[] = [];
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(8_000)])
      : AbortSignal.timeout(8_000);
    const response = await conn.requestStream(
      {
        service: 'daemon',
        verb: 'GET',
        path: '/identity',
        headers: [['accept', 'application/json']],
        body: new Uint8Array(),
      },
      (c) => chunks.push(c),
      reqSignal,
    );
    if (response.status !== 200) return undefined;
    const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (raw?.ok === false) return undefined;
    const result = raw?.result ?? raw;
    if (result?.name_set !== true) return undefined;
    const name = typeof result?.name === 'string' ? result.name.trim() : '';
    return name || undefined;
  } catch {
    return undefined;
  }
}

export async function fetchMuseCloudIdentityName(
  account: Pick<StoredMuseCloudAccount, 'cookieHeader'>,
  opts?: { controlOrigin?: string; noiseWsBase?: string; signal?: AbortSignal },
): Promise<{ ok: boolean; agentName?: string; error?: string }> {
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
    });
    const agentName = await fetchMuseIdentityName(conn, opts?.signal);
    return { ok: true, agentName };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    conn.close();
  }
}

export async function testMuseCloudConnection(
  account: Pick<StoredMuseCloudAccount, 'cookieHeader'>,
  opts?: { controlOrigin?: string; noiseWsBase?: string; signal?: AbortSignal },
): Promise<MuseConnectionTestResult> {
  const started = Date.now();
  const conn = new MuseNoiseConnection();
  let authVerified = false;
  let viewerId: string | undefined;
  let vmName: string | undefined;
  let vmId: string | undefined;
  try {
    await syncSystemProxy(opts?.controlOrigin || DEFAULT_CONTROL_ORIGIN, { force: true });
    const boot = await bootstrapMuseSession(account.cookieHeader, {
      controlOrigin: opts?.controlOrigin,
      signal: opts?.signal,
      onAuthVerified: (vid) => {
        authVerified = true;
        viewerId = vid;
      },
    });
    authVerified = true;
    viewerId = boot.viewerId ?? viewerId;
    vmName = boot.lease.vmName;
    vmId = boot.lease.vmId;
    await connectWithWakeRetry(conn, {
      cookieHeader: account.cookieHeader,
      controlOrigin: opts?.controlOrigin,
      wsBase: opts?.noiseWsBase,
      boot,
      signal: opts?.signal,
    });
    const agentName = await fetchMuseIdentityName(conn, opts?.signal);
    return {
      ok: true,
      authVerified: true,
      viewerId: boot.viewerId,
      vmName: boot.lease.vmName,
      vmId: boot.lease.vmId,
      agentName,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    const networkError = isLikelyNetworkError(err);
    const rawMsg = err instanceof Error ? err.message : String(err);
    const hint = networkError ? formatProxyNetworkHint() : '';
    const error = hint && !rawMsg.includes(hint) ? `${rawMsg}${hint}` : rawMsg;
    return {
      ok: false,
      authVerified,
      networkError,
      viewerId,
      vmName,
      vmId,
      latencyMs: Date.now() - started,
      error,
    };
  } finally {
    conn.close();
  }
}

export interface MuseHistoryEvent {
  seq?: number;
  event_name?: string;
  role?: string;
  status?: string;
  message_id?: string;
  reply_to_message_id?: string;
  display_text?: string;
  display_text_ready?: boolean;
  display_text_updated_at_ms?: number;
  resources?: Array<Record<string, any>>;
  payload?: {
    kind?: string;
    display_text?: string;
    display_text_ready?: boolean;
    display_text_updated_at_ms?: number;
    fallback_text?: string;
    text?: string;
    content?: string;
    status?: string;
    session_id?: string;
    data?: Record<string, any>;
    resources?: Array<Record<string, any>>;
    widgets?: Array<Record<string, any>>;
    items?: Array<Record<string, any>>;
    media?: Array<Record<string, any>>;
    attachments?: Array<Record<string, any>>;
    files?: Array<Record<string, any>>;
  };
}

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/mp4',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function guessMimeTypeFromPath(filePath: string, fallback?: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MEDIA_MIME_BY_EXT[ext] || fallback || 'application/octet-stream';
}

function classifyMediaKind(mimeType: string, filePath: string): 'video' | 'image' | 'audio' | 'file' {
  const m = mimeType.toLowerCase();
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('audio/')) return 'audio';
  const ext = path.extname(filePath).toLowerCase();
  if (['.mp4', '.mov', '.webm', '.mkv', '.m4v'].includes(ext)) return 'video';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return 'image';
  if (['.mp3', '.wav', '.m4a', '.ogg'].includes(ext)) return 'audio';
  return 'file';
}

function normalizeMuseVmPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw
    .trim()
    .replace(/^sandbox:\/\//i, '')
    .replace(/^file:\/\//i, '');
  const fsRawIdx = cleaned.indexOf('/fs/raw/');
  if (fsRawIdx >= 0) cleaned = cleaned.slice(fsRawIdx + '/fs/raw/'.length);
  const mediaRawIdx = cleaned.indexOf('/media/raw/');
  if (mediaRawIdx >= 0) cleaned = cleaned.slice(mediaRawIdx + '/media/raw/'.length);
  cleaned = cleaned.split('?')[0].replace(/^\/+/, '');
  if (!cleaned.startsWith('workspace/')) return null;
  // Ignore internal Muse browser task screenshots so they never pollute deliverables.
  if (cleaned.startsWith('workspace/.hatch-browser/')) return null;
  const parts = cleaned.split('/');
  if (parts.length < 2 || parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\'))) {
    return null;
  }
  return cleaned;
}

interface ExtractedMuseMediaRef {
  vmPath: string;
  filename?: string;
  mimeType?: string;
}

const MUSE_TEXT_FILE_EXT =
  '(?:mp4|mov|webm|mkv|m4v|png|jpe?g|webp|gif|svg|bmp|heic|mp3|wav|m4a|ogg|aac|flac|pdf|zip|tar|gz|md|txt|json|csv|html?|css|jsx?|tsx?|py|sh|ya?ml|xml|srt|vtt|docx?|xlsx?|pptx?)';

export function extractHistoryMediaRefs(events: MuseHistoryEvent[]): ExtractedMuseMediaRef[] {
  const byPath = new Map<string, ExtractedMuseMediaRef>();
  const add = (rawPath: unknown, filename?: unknown, mimeType?: unknown) => {
    const vmPath = normalizeMuseVmPath(rawPath);
    if (!vmPath) return;
    if (!byPath.has(vmPath)) {
      byPath.set(vmPath, {
        vmPath,
        filename: typeof filename === 'string' && filename.trim() ? filename.trim() : undefined,
        mimeType: typeof mimeType === 'string' && mimeType.trim() ? mimeType.trim() : undefined,
      });
    }
  };

  const inspectObj = (obj: any, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 5) return;
    if (Array.isArray(obj)) {
      for (const el of obj) inspectObj(el, depth + 1);
      return;
    }
    const candidatePath =
      obj.path ??
      obj.file_path ??
      obj.vm_path ??
      obj.media?.path ??
      obj.variants?.original ??
      (typeof obj.url === 'string' &&
      (obj.url.startsWith('sandbox://') ||
        obj.url.startsWith('workspace/') ||
        obj.url.includes('/fs/raw/') ||
        obj.url.includes('/media/raw/'))
        ? obj.url
        : undefined);
    add(
      candidatePath,
      obj.filename ?? obj.name,
      obj.mime_type ?? obj.mimeType ?? obj.mime,
    );
    for (const key of [
      'videos',
      'images',
      'audio',
      'audios',
      'file',
      'files',
      'media',
      'attachments',
      'resources',
      'documents',
      'artifacts',
      'data',
      'items',
    ]) {
      if (obj[key] && typeof obj[key] === 'object') {
        inspectObj(obj[key], depth + 1);
      }
    }
  };

  const textPathRe = new RegExp(`(?:sandbox:\\/\\/)?\\/?workspace\\/[A-Za-z0-9._\\/%-]+\\.${MUSE_TEXT_FILE_EXT}`, 'gi');

  for (const ev of events) {
    if (ev.event_name === 'delta.presentation' && ev.payload?.kind === 'browser_task') continue;
    inspectObj(ev.resources);
    inspectObj(ev.payload);
    const texts = [
      extractHistoryEventText(ev),
      typeof ev.payload?.fallback_text === 'string' ? ev.payload.fallback_text : '',
      typeof ev.payload?.data?.fallback_text === 'string' ? ev.payload.data.fallback_text : '',
    ];
    for (const txt of texts) {
      if (!txt) continue;
      textPathRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = textPathRe.exec(txt)) !== null) {
        add(m[0]);
      }
    }
  }
  return Array.from(byPath.values());
}

export function extractPresentationLinks(events: MuseHistoryEvent[]): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!/^https?:\/\/\S+$/i.test(trimmed)) return;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      urls.push(trimmed);
    }
  };
  for (const ev of events) {
    if (ev.event_name !== 'delta.presentation') continue;
    const kind = String(ev.payload?.kind || '').toLowerCase();
    if (kind === 'browser_task') continue;
    if (kind === 'external_link' || kind === 'link') {
      push(ev.payload?.data?.url);
      push(ev.payload?.fallback_text);
      push(ev.display_text);
    }
  }
  return urls;
}

export function extractHistoryWidgets(events: MuseHistoryEvent[]): MuseInteractiveWidget[] {
  const byId = new Map<string, MuseInteractiveWidget>();
  const ingest = (raw: any) => {
    if (!raw || typeof raw !== 'object') return;
    const rawKind = String(raw.kind || '').toLowerCase();
    if (rawKind === 'browser_task' || rawKind === 'video' || rawKind === 'image' || rawKind === 'external_link') return;
    const rawOptions = Array.isArray(raw.data?.options)
      ? raw.data.options
      : Array.isArray(raw.options)
        ? raw.options
        : [];
    const options: string[] = rawOptions
      .map((o: any) => (typeof o === 'string' ? o.trim() : typeof o?.label === 'string' ? o.label.trim() : ''))
      .filter(Boolean);
    const isApproval = /approval|permission|consent|confirm/i.test(rawKind);
    if (options.length === 0 && !isApproval) return;
    const widgetId = String(raw.widget_id || raw.id || `w_${byId.size + 1}`);
    const kind: MuseInteractiveWidget['kind'] = isApproval
      ? 'approval'
      : rawKind === 'question'
        ? 'question'
        : 'option';
    const title =
      typeof raw.data?.title === 'string' && raw.data.title.trim()
        ? raw.data.title.trim()
        : typeof raw.title === 'string' && raw.title.trim()
          ? raw.title.trim()
          : undefined;
    byId.set(widgetId, {
      widgetId,
      kind,
      title,
      options: options.length > 0 ? options : ['同意授权', '拒绝'],
    });
  };
  for (const ev of events) {
    if (Array.isArray(ev.payload?.widgets)) {
      for (const w of ev.payload.widgets) ingest(w);
    }
    if (ev.event_name === 'delta.presentation' && ev.payload) {
      ingest(ev.payload);
    }
  }
  return Array.from(byId.values());
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name || 'file').replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_');
  return base.slice(0, 96) || 'file';
}

export async function uploadAttachmentToMuseVm(
  conn: MuseNoiseConnection,
  att: MuseOutboundAttachment,
  signal?: AbortSignal,
): Promise<{ item: Record<string, unknown>; vmPath?: string }> {
  const buf = fs.readFileSync(att.localPath);
  const safeName = sanitizeFilename(att.filename);
  const isImage = att.mimeType.toLowerCase().startsWith('image/');

  const ext = path.extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  const asciiStem = stem.replace(/[^a-zA-Z0-9._-]/g, '_') || 'asset';
  const rand = Math.random().toString(36).slice(2, 6);
  const vmPath = `workspace/user/files/tynk_${asciiStem}_${Date.now().toString(36)}_${rand}${ext}`;
  // Keep each /fs/write JSON payload well under Muse daemon's ~1 MiB HTTP body limit (413 guard).
  let chunkBytes = 384 * 1024;

  const uploadWithChunkSize = async (size: number) => {
    for (let offset = 0, idx = 0; offset < buf.length || idx === 0; offset += size, idx++) {
      const slice = buf.subarray(offset, Math.min(buf.length, offset + size));
      await conn.requestStream(
        {
          service: 'daemon',
          verb: 'POST',
          path: '/fs/write',
          headers: [
            ['content-type', 'application/json'],
            ['accept', 'application/json'],
          ],
          body: utf8.enc(
            JSON.stringify({
              path: vmPath,
              data_base64: slice.toString('base64'),
              overwrite: idx === 0,
              append: idx > 0,
              create_parent: true,
            }),
          ),
        },
        () => undefined,
        signal,
      );
    }
  };

  while (true) {
    try {
      await uploadWithChunkSize(chunkBytes);
      break;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/HTTP 413\b/i.test(msg) && chunkBytes > 96 * 1024) {
        chunkBytes = Math.max(96 * 1024, Math.floor(chunkBytes / 2));
        continue;
      }
      throw err;
    }
  }

  // Only tiny images (<= 192 KiB raw) go inline so /chat/stream never triggers HTTP 413;
  // larger images and all videos/files are already on disk at vmPath and passed via file_ref.
  if (isImage && buf.length <= 192 * 1024) {
    return {
      vmPath,
      item: {
        type: 'image',
        mime_type: att.mimeType,
        data_base64: buf.toString('base64'),
        filename: safeName,
      },
    };
  }

  return {
    vmPath,
    item: {
      type: 'file_ref',
      mime_type: att.mimeType,
      path: vmPath,
      filename: safeName,
    },
  };
}

export async function downloadMediaFromMuseVm(
  conn: MuseNoiseConnection,
  ref: ExtractedMuseMediaRef,
  outputDir: string,
  relPrefix: string,
  senderSlug: string,
  signal?: AbortSignal,
): Promise<MuseDownloadedMedia | null> {
  const encodedPath = ref.vmPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const MAX_BYTES = 250 * 1024 * 1024;
  let contentType = '';

  const res = await conn.requestStream(
    {
      service: 'daemon',
      verb: 'GET',
      path: `/fs/raw/${encodedPath}`,
      headers: [['accept', '*/*']],
      body: new Uint8Array(0),
    },
    (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes <= MAX_BYTES) {
        chunks.push(Buffer.from(chunk));
      }
    },
    signal,
  );
  for (const [k, v] of res.headers) {
    if (k.toLowerCase() === 'content-type') contentType = v.split(';')[0].trim();
  }
  if (chunks.length === 0 || totalBytes > MAX_BYTES) return null;
  const buf = Buffer.concat(chunks);
  const rawName = ref.filename || path.basename(ref.vmPath);
  const safeName = sanitizeFilename(rawName);
  const prefixSlug = senderSlug.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) || 'muse';
  const savedName = `${prefixSlug}-${Date.now().toString(36)}-${safeName}`;
  fs.mkdirSync(outputDir, { recursive: true });
  const localPath = path.join(outputDir, savedName);
  fs.writeFileSync(localPath, buf);
  const mimeType = guessMimeTypeFromPath(savedName, ref.mimeType || contentType || undefined);
  const cleanPrefix = relPrefix.replace(/^\/+|\/+$/g, '');
  const relPath = cleanPrefix ? `${cleanPrefix}/${savedName}` : savedName;
  return {
    vmPath: ref.vmPath,
    localPath,
    relPath,
    filename: safeName,
    mimeType,
    size: buf.length,
    kind: classifyMediaKind(mimeType, savedName),
  };
}

function extractHistoryEventText(ev: MuseHistoryEvent): string {
  if (typeof ev.display_text === 'string' && ev.display_text.trim()) {
    return ev.display_text.trim();
  }
  const p = ev.payload;
  if (typeof p?.display_text === 'string' && p.display_text.trim()) {
    return p.display_text.trim();
  }
  if (typeof p?.text === 'string' && p.text.trim()) {
    return p.text.trim();
  }
  if (typeof p?.content === 'string' && p.content.trim()) {
    return p.content.trim();
  }
  if (Array.isArray(p?.items)) {
    const joined = p.items
      .filter((it) => it && it.type === 'text' && typeof it.text === 'string')
      .map((it) => it.text!)
      .join('')
      .trim();
    if (joined) return joined;
  }
  return '';
}

const MUSE_TERMINAL_STATUSES = new Set([
  'completed',
  'complete',
  'done',
  'finished',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'aborted',
  'interrupted',
]);

export function classifyMuseHistoryCompletion(
  ev: MuseHistoryEvent,
): 'complete' | 'in_progress' | 'unknown' {
  const displayReady =
    ev.display_text_ready !== false &&
    ev.payload?.display_text_ready !== false;
  const rawStatus = String(ev.status ?? ev.payload?.status ?? '').trim().toLowerCase();
  if (rawStatus) {
    return displayReady && MUSE_TERMINAL_STATUSES.has(rawStatus) ? 'complete' : 'in_progress';
  }
  return displayReady ? 'unknown' : 'in_progress';
}

function parseHistoryEvents(raw: string): MuseHistoryEvent[] {
  try {
    const parsed = JSON.parse(raw);
    const list = parsed?.result?.chat_events ?? parsed?.chat_events ?? parsed?.events;
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function fetchMuseChatHistory(
  conn: MuseNoiseConnection,
  opts: { sessionId?: string; limit?: number; signal?: AbortSignal },
): Promise<MuseHistoryEvent[]> {
  const params = new URLSearchParams();
  params.set('limit', String(opts.limit ?? 10));
  if (opts.sessionId) params.set('session_id', opts.sessionId);
  let raw = '';
  await conn.requestStream(
    {
      service: 'daemon',
      verb: 'GET',
      path: `/chat/history?${params.toString()}`,
      headers: [['accept', 'application/json']],
      body: new Uint8Array(0),
    },
    (chunk) => {
      raw += utf8.dec(chunk);
    },
    opts.signal,
  );
  return parseHistoryEvents(raw);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Muse 请求已中止'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Muse 请求已中止'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function createMuseSideChat(
  conn: MuseNoiseConnection,
  title: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let raw = '';
  await conn.requestStream(
    {
      service: 'daemon',
      verb: 'POST',
      path: '/api/session/start',
      headers: [
        ['content-type', 'application/json'],
        ['accept', 'application/json'],
      ],
      body: utf8.enc(
        JSON.stringify({
          method: '/api/session/start',
          params: { origin: 'fresh', lifecycle: 'persistent' },
          origin: 'fresh',
          lifecycle: 'persistent',
        }),
      ),
    },
    (chunk) => {
      raw += utf8.dec(chunk);
    },
    signal,
  );
  let parsed: any = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const sessionId = String(
    parsed?.session_id ||
      parsed?.result?.session_id ||
      parsed?.session?.session_id ||
      parsed?.id ||
      '',
  ).trim();
  if (!sessionId) return undefined;

  if (title.trim()) {
    await conn
      .requestStream(
        {
          service: 'daemon',
          verb: 'POST',
          path: '/api/session/rename',
          headers: [
            ['content-type', 'application/json'],
            ['accept', 'application/json'],
          ],
          body: utf8.enc(JSON.stringify({ session_id: sessionId, title: title.trim() })),
        },
        () => undefined,
        signal,
      )
      .catch(() => undefined);
  }
  return sessionId;
}

export async function runMuseCloudChat(
  account: Pick<StoredMuseCloudAccount, 'cookieHeader' | 'nodeId'>,
  options: MuseChatRunOptions,
): Promise<MuseChatRunResult> {
  const boot = await bootstrapMuseSession(account.cookieHeader, {
    controlOrigin: options.controlOrigin,
    signal: options.signal,
  });

  const conn = new MuseNoiseConnection();
  let stopWatching: (() => void) | undefined;
  const connectNoise = () =>
    connectWithWakeRetry(conn, {
      cookieHeader: account.cookieHeader,
      controlOrigin: options.controlOrigin,
      wsBase: options.noiseWsBase,
      boot,
      signal: options.signal,
      onStatus: (statusText) => options.onDelta?.('', statusText),
    });

  try {
    await connectNoise();

    // Auto-create a dedicated Muse side chat when requested so Tynk never clutters the user's main chat.
    let activeSessionId = options.sessionId;
    if (!activeSessionId && options.sessionTitle) {
      activeSessionId = await createMuseSideChat(conn, options.sessionTitle, options.signal).catch(() => undefined);
    }

    // Record newest history seq BEFORE sending so we only capture Muse's reply to this message.
    let baselineSeq = 0;
    const preHistory = await fetchMuseChatHistory(conn, {
      sessionId: activeSessionId,
      limit: 5,
      signal: options.signal,
    }).catch(() => null);
    if (preHistory) {
      for (const ev of preHistory) {
        const s = Number(ev.seq ?? 0);
        if (Number.isFinite(s) && s > baselineSeq) baselineSeq = s;
      }
    }

    const outboundItems: Array<Record<string, unknown>> = [];
    const uploadedPaths: Array<{ filename: string; vmPath: string }> = [];
    if (Array.isArray(options.attachments) && options.attachments.length > 0) {
      for (const att of options.attachments) {
        if (!att.localPath || !fs.existsSync(att.localPath)) continue;
        options.onDelta?.('', `正在上传 ${att.filename} 到 Muse…`);
        const uploaded = await uploadAttachmentToMuseVm(conn, att, options.signal);
        outboundItems.push(uploaded.item);
        if (uploaded.vmPath) {
          uploadedPaths.push({ filename: att.filename, vmPath: uploaded.vmPath });
        }
      }
    }
    const vmPathNote =
      uploadedPaths.length > 0
        ? `\n[已同步到你工作区的本地路径：${uploadedPaths.map((u) => `${u.filename} -> ${u.vmPath}`).join('；')}]`
        : '';
    outboundItems.push({ type: 'text', text: options.prompt + vmPathNote });

    const bodyPayload: Record<string, unknown> = {
      items: outboundItems,
      node_id: account.nodeId,
      capabilities: [],
    };
    if (activeSessionId) {
      bodyPayload.session_id = activeSessionId;
    }

    const state: MuseNdjsonState = {
      text: '',
      sessionId: activeSessionId,
      done: false,
    };
    if (activeSessionId && options.approvalScope &&
        (!options.approvalScope.account.viewerId || options.approvalScope.account.viewerId === boot.viewerId)) {
      stopWatching = watchApprovals(conn, options.approvalScope, activeSessionId, options.signal);
    }
    let lineBuf = '';

    await conn.requestStream(
      {
        service: 'daemon',
        verb: 'POST',
        path: '/chat/stream',
        headers: [
          ['content-type', 'application/json'],
          ['accept', 'application/x-ndjson, application/json'],
        ],
        body: utf8.enc(JSON.stringify(bodyPayload)),
      },
      (chunk) => {
        lineBuf += utf8.dec(chunk);
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';
        let changed = false;
        for (const line of lines) {
          if (applyMuseNdjsonLine(line, state)) changed = true;
        }
        if (changed) options.onDelta?.(state.text, state.statusText);
      },
      options.signal,
    );

    if (lineBuf.trim()) {
      if (applyMuseNdjsonLine(lineBuf, state)) {
        options.onDelta?.(state.text, state.statusText);
      }
    }

    // Only return directly from /chat/stream if it actually completed (delta.message_done).
    // If the stream closed early with partial text, fall through to /chat/history to collect the full reply.
    if (state.text.trim() && state.done && !incompleteCommand(state.text)) {
      return {
        reply: state.text.trim(),
        sessionId: state.sessionId,
        vmName: boot.lease.vmName,
      };
    }

    // Real Muse daemons only echo the user send on POST /chat/stream and then close the stream;
    // the assistant's actual reply is written into /chat/history (both main chat & side chats).
    options.onDelta?.(state.text.trim(), state.text.trim() ? '正在输出…' : 'Muse 已收到消息，正在思考…');
    const pollDeadline = Date.now() + 10 * 60_000;
    let lastPartial = state.text.trim();
    let lastPartialAt = lastPartial ? Date.now() : 0;
    let lastUpdatedAtMs = 0;
    let lastMessageId = '';
    let stablePolls = 0;
    let unfinished = false;
    let reconnectAttempts = 0;

    while (Date.now() < pollDeadline) {
      await sleepAbortable(700, options.signal);

      let events: MuseHistoryEvent[];
      try {
        events = await fetchMuseChatHistory(conn, {
          sessionId: state.sessionId || options.sessionId,
          limit: 20,
          signal: options.signal,
        });
      } catch (err) {
        if (options.signal?.aborted) throw err;
        if (reconnectAttempts < 2) {
          reconnectAttempts++;
          conn.close();
          await connectNoise();
          continue;
        }
        throw err;
      }

      const newer = events
        .filter((ev) => Number(ev.seq ?? 0) > baselineSeq)
        .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));

      const isSelfPush = (ev: MuseHistoryEvent) =>
        Boolean(ev.reply_to_message_id && ev.message_id && ev.reply_to_message_id === ev.message_id);

      const presentationEvents = newer.filter(
        (ev) =>
          ev.event_name === 'delta.presentation' &&
          ev.payload?.kind !== 'browser_task' &&
          !isSelfPush(ev),
      );

      const assistantEvents = newer.filter((ev) => {
        if (ev.event_name === 'message.user' || ev.role === 'user') return false;
        if (ev.event_name === 'delta.presentation') return false;
        if (isSelfPush(ev)) return false;
        return ev.event_name === 'message.assistant' || ev.role === 'assistant';
      });

      if (assistantEvents.length > 0) {
        const latest = assistantEvents[assistantEvents.length - 1];
        const text = extractHistoryEventText(latest);
        const mediaRefs = extractHistoryMediaRefs([...assistantEvents, ...presentationEvents]);
        const presentationLinks = extractPresentationLinks(presentationEvents);
        const widgets = extractHistoryWidgets([...assistantEvents, ...presentationEvents]);
        const completion = classifyMuseHistoryCompletion(latest);
        const updatedAtMs = Number(
          latest.display_text_updated_at_ms ?? latest.payload?.display_text_updated_at_ms ?? 0,
        );
        const messageId = String(latest.message_id || '');
        const resolvedSessionId = latest.payload?.session_id || state.sessionId;
        const hasPayload = Boolean(text) || mediaRefs.length > 0 || presentationLinks.length > 0;

        const changed =
          (Boolean(text) && text !== lastPartial) ||
          (Number.isFinite(updatedAtMs) && updatedAtMs > 0 && updatedAtMs !== lastUpdatedAtMs) ||
          (Boolean(messageId) && messageId !== lastMessageId);

        if (changed) {
          if (text) lastPartial = text;
          if (Number.isFinite(updatedAtMs) && updatedAtMs > 0) lastUpdatedAtMs = updatedAtMs;
          if (messageId) lastMessageId = messageId;
          lastPartialAt = Date.now();
          stablePolls = 0;
          if (text) {
            options.onDelta?.(text, completion === 'complete' ? '正在整理结果…' : '正在输出…');
          }
        } else if (hasPayload) {
          stablePolls += 1;
        }

        const stalledMs = lastPartialAt > 0 ? Date.now() - lastPartialAt : 0;
        // Wait for Muse's explicit terminal status (`completed`, etc.) whenever present;
        // Muse sets `display_text_ready: true` even while still streaming tokens.
        unfinished = completion === 'in_progress' || incompleteCommand(text);
        const isDone =
          hasPayload && !unfinished &&
          (completion === 'complete' ||
            (completion === 'unknown' && (stablePolls >= 2 || stalledMs >= 1_500)));

        if (isDone) {
          const downloaded: MuseDownloadedMedia[] = [];
          if (mediaRefs.length > 0 && options.mediaOutputDir) {
            options.onDelta?.(text, `正在拉取 ${mediaRefs.length} 个文件到本地项目目录…`);
            for (const ref of mediaRefs.slice(0, 8)) {
              try {
                const saved = await downloadMediaFromMuseVm(
                  conn,
                  ref,
                  options.mediaOutputDir,
                  options.mediaRelPrefix || 'tynk-files',
                  options.senderSlug || 'muse',
                  options.signal,
                );
                if (saved) downloaded.push(saved);
              } catch {
                // non-fatal: keep text reply even if one media asset fails to download
              }
            }
          }
          const missingLinks = presentationLinks.filter((u) => !text.includes(u));
          let mergedText = text;
          if (missingLinks.length > 0) {
            mergedText = [mergedText, ...missingLinks].filter(Boolean).join('\n\n');
          }
          const strippedWidgets = mergedText
            .replace(/\[\[hatch_widget:[^\]]+\]\]/gi, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
          const cleanedReply =
            downloaded.length > 0
              ? strippedWidgets
                  .replace(/!?\[[^\]]*\]\(sandbox:\/\/[^)]+\)/gi, '')
                  .replace(/\n{3,}/g, '\n\n')
                  .trim()
              : strippedWidgets;
          return {
            reply: cleanedReply,
            sessionId: resolvedSessionId,
            vmName: boot.lease.vmName,
            mediaFiles: downloaded.length > 0 ? downloaded : undefined,
            widgets: widgets.length > 0 ? widgets : undefined,
          };
        }
      }
    }

    if (lastPartial && !unfinished && !incompleteCommand(lastPartial)) {
      return {
        reply: lastPartial,
        sessionId: state.sessionId,
        vmName: boot.lease.vmName,
      };
    }

    throw new Error('等待 Muse 回复超时（消息已送达 Muse，但未在规定时间内收到回复）');
  } finally {
    stopWatching?.();
    conn.close();
  }
}

export interface MuseQuotaFetchResult {
  ok: boolean;
  quota?: MuseQuotaInfo;
  error?: string;
}

const DEFAULT_SUBSCRIPTION_ACTION_ID = '40c985ea28ddf1a46e03882544f090568fddef8571';
const cachedSubscriptionActionIds = new Map<string, string>();
const inFlightSubscriptionActionDiscovery = new Map<string, Promise<string>>();

function isStaleServerActionResponse(status: number, text: string): boolean {
  if (status === 404 || status === 409) return true;
  if (status >= 400 && status !== 401 && status !== 403 && status !== 429) {
    return /server action|action unavailable|action not found|invalid action/i.test(text);
  }
  return false;
}

function extractChunkPaths(text: string): string[] {
  const normalized = text.replace(/\\\//g, '/');
  const found = new Set<string>();
  const re = /(?:\/_next\/)?(static\/(?:immutable\/)?chunks\/[A-Za-z0-9._/%-]+?\.js)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(normalized)) !== null) {
    if (m[1]) found.add(`/_next/${m[1]}`);
  }
  return Array.from(found);
}

function extractFetchSubscriptionActionId(source: string): string | null {
  if (!source.includes('fetchSubscriptionAction')) return null;
  const patterns = [
    /createServerReference\)?\(\s*["']([0-9a-f]{32,64})["'][^;\n]{0,180}["']fetchSubscriptionAction["']/,
    /["']([0-9a-f]{32,64})["']\s*,\s*[^,\n]{1,120},\s*["']fetchSubscriptionAction["']/,
    /["']([0-9a-f]{32,64})["'][^;\n]{0,160}["']fetchSubscriptionAction["']/,
  ];
  for (const re of patterns) {
    const m = re.exec(source);
    if (m?.[1]) return m[1];
  }
  return null;
}

async function fetchChunkText(url: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': BROWSER_UA, Accept: '*/*' },
      signal,
    });
    if (!res.ok) return null;
    const lenHeader = Number(res.headers.get('content-length') || 0);
    if (lenHeader > 1_500_000) return null;
    const text = await res.text();
    if (text.length > 1_500_000) return null;
    return text;
  } catch {
    return null;
  }
}

async function discoverSubscriptionActionId(
  origin: string,
  cookieHeader: string,
  signal?: AbortSignal,
): Promise<string> {
  const base = origin.replace(/\/+$/, '');
  const existing = inFlightSubscriptionActionDiscovery.get(base);
  if (existing) return existing;

  const task = (async (): Promise<string> => {
    const pageRes = await controlFetch<Record<string, unknown>>(base, 'GET', '/', cookieHeader, undefined, signal);
    if (pageRes.status < 200 || pageRes.status >= 300) {
      throw new Error(`无法读取 Muse 页面以定位额度接口（HTTP ${pageRes.status}）`);
    }
    const directInHtml = extractFetchSubscriptionActionId(pageRes.rawText);
    if (directInHtml) {
      cachedSubscriptionActionIds.set(base, directInHtml);
      return directInHtml;
    }

    const visited = new Set<string>();
    const queue = extractChunkPaths(pageRes.rawText);
    const secondary: string[] = [];

    const scanBatch = async (paths: string[], collectMore: boolean): Promise<string | null> => {
      const batchSize = 16;
      for (let i = 0; i < paths.length; i += batchSize) {
        const batch = paths.slice(i, i + batchSize).filter((p) => !visited.has(p));
        for (const p of batch) visited.add(p);
        if (batch.length === 0) continue;
        const texts = await Promise.all(batch.map((p) => fetchChunkText(`${base}${p}`, signal)));
        for (const text of texts) {
          if (!text) continue;
          const id = extractFetchSubscriptionActionId(text);
          if (id) return id;
          if (collectMore) {
            for (const nextPath of extractChunkPaths(text)) {
              if (!visited.has(nextPath)) secondary.push(nextPath);
            }
          }
        }
      }
      return null;
    };

    const found1 = await scanBatch(queue, true);
    if (found1) {
      cachedSubscriptionActionIds.set(base, found1);
      return found1;
    }
    if (secondary.length > 0) {
      const found2 = await scanBatch(Array.from(new Set(secondary)), false);
      if (found2) {
        cachedSubscriptionActionIds.set(base, found2);
        return found2;
      }
    }
    throw new Error('未能在 Muse 前端脚本中找到 fetchSubscriptionAction，请稍后重试');
  })();

  inFlightSubscriptionActionDiscovery.set(base, task);
  try {
    return await task;
  } finally {
    if (inFlightSubscriptionActionDiscovery.get(base) === task) {
      inFlightSubscriptionActionDiscovery.delete(base);
    }
  }
}

function parseSubscriptionRscResponse(rawText: string): MuseQuotaInfo {
  const lines = rawText.split(/\r?\n/);
  let parsed: any = null;
  for (const line of lines) {
    const m = /^\d+:(.*)$/.exec(line.trim());
    if (!m?.[1]) continue;
    try {
      const obj = JSON.parse(m[1]);
      if (obj && typeof obj === 'object' && ('subscription' in obj || 'success' in obj)) {
        parsed = obj;
        if (obj.subscription) break;
      }
    } catch {
      // continue scanning flight lines
    }
  }
  if (!parsed) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      // ignore
    }
  }
  if (!parsed || parsed.success === false || !parsed.subscription) {
    const errMsg = parsed?.error || parsed?.message || 'Muse 未返回订阅与额度数据（可能登录态已过期）';
    throw new Error(String(errMsg));
  }

  const sub = parsed.subscription;
  const tier = sub.tier ?? {};
  const usage = sub.usage ?? {};

  let percentUsed = Number(usage.percentUsed);
  if (!Number.isFinite(percentUsed) && typeof sub.usageRowValueLabel === 'string') {
    const pm = /(\d+(?:\.\d+)?)\s*%/.exec(sub.usageRowValueLabel);
    if (pm) percentUsed = Number(pm[1]);
  }
  if (!Number.isFinite(percentUsed)) percentUsed = 0;
  percentUsed = Math.max(0, Math.min(100, Math.round(percentUsed * 10) / 10));
  const percentRemaining = Math.max(0, Math.min(100, Math.round((100 - percentUsed) * 10) / 10));

  const topupBalance =
    typeof sub.topupBalance === 'number' && Number.isFinite(sub.topupBalance) && sub.topupBalance >= 0
      ? sub.topupBalance
      : undefined;
  const topupTotal =
    typeof sub.topupTotal === 'number' && Number.isFinite(sub.topupTotal) && sub.topupTotal > 0
      ? sub.topupTotal
      : undefined;
  const topupRowLabel = typeof sub.topupRowLabel === 'string' ? sub.topupRowLabel : undefined;
  const topupRowValueLabel = typeof sub.topupRowValueLabel === 'string' ? sub.topupRowValueLabel : undefined;

  let topupUsedPercent: number | undefined;
  if (topupRowValueLabel) {
    const um = /(\d+(?:\.\d+)?)\s*%\s*used/i.exec(topupRowValueLabel);
    if (um) topupUsedPercent = Math.max(0, Math.min(100, Math.round(Number(um[1]) * 10) / 10));
  }
  if (topupUsedPercent === undefined && topupBalance !== undefined && topupTotal !== undefined) {
    topupUsedPercent = Math.max(0, Math.min(100, Math.round(((topupTotal - topupBalance) / topupTotal) * 1000) / 10));
  }

  let topupRemainingTokens: number | undefined;
  if (topupRowValueLabel) {
    const tm = /(\d+(?:\.\d+)?)\s*([TBMK])\s*tokens?\s*left/i.exec(topupRowValueLabel);
    if (tm) {
      const val = Number(tm[1]);
      const unit = tm[2].toUpperCase();
      const mult = unit === 'T' ? 1e12 : unit === 'B' ? 1e9 : unit === 'M' ? 1e6 : 1e3;
      if (Number.isFinite(val)) topupRemainingTokens = Math.round(val * mult);
    }
  }
  if (topupRemainingTokens === undefined && topupBalance !== undefined) {
    topupRemainingTokens = Math.round(topupBalance * 25);
  }
  const topupTotalTokens = topupTotal !== undefined ? Math.round(topupTotal * 25) : undefined;

  return {
    percentUsed,
    percentRemaining,
    tierName: typeof tier.name === 'string' ? tier.name : undefined,
    tierCode: typeof tier.tierCode === 'string' ? tier.tierCode : undefined,
    isPaid: typeof tier.isPaid === 'boolean' ? tier.isPaid : undefined,
    quotaStatus: typeof usage.quotaStatus === 'string' ? usage.quotaStatus : undefined,
    resetsAt: typeof usage.resetsAt === 'number' && Number.isFinite(usage.resetsAt) ? usage.resetsAt : undefined,
    statusSubtitle: typeof sub.statusSubtitle === 'string' ? sub.statusSubtitle : undefined,
    usageRowLabel: typeof sub.usageRowLabel === 'string' ? sub.usageRowLabel : undefined,
    usageRowValueLabel: typeof sub.usageRowValueLabel === 'string' ? sub.usageRowValueLabel : undefined,
    topupBalance,
    topupTotal,
    topupUsedPercent,
    topupRemainingTokens,
    topupTotalTokens,
    topupRowLabel,
    topupRowValueLabel,
    fetchedAt: Date.now(),
  };
}

/**
 * Fetch live Muse quota & subscription info via Muse's Next.js Server Action (`fetchSubscriptionAction`).
 * Works on both Free and Paid tiers using the stored muse.ai session Cookie.
 */
export async function fetchMuseCloudQuota(
  account: Pick<StoredMuseCloudAccount, 'cookieHeader'>,
  opts?: { controlOrigin?: string; signal?: AbortSignal },
): Promise<MuseQuotaFetchResult> {
  const base = (opts?.controlOrigin || DEFAULT_CONTROL_ORIGIN).replace(/\/+$/, '');
  await syncSystemProxy(base);
  const invoke = async (actionId: string) => {
    const res = await fetch(`${base}/`, {
      method: 'POST',
      headers: {
        Accept: 'text/x-component',
        'Content-Type': 'text/plain;charset=UTF-8',
        'next-action': actionId,
        Cookie: account.cookieHeader,
        Origin: base,
        Referer: `${base}/`,
        'User-Agent': BROWSER_UA,
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
      },
      body: JSON.stringify([{ includeAgreement: false }]),
      signal: opts?.signal,
    });
    const text = await res.text().catch(() => '');
    return { status: res.status, text };
  };

  try {
    let actionId = cachedSubscriptionActionIds.get(base) || DEFAULT_SUBSCRIPTION_ACTION_ID;
    let res = await invoke(actionId);

    // Auto-rediscover once if muse.ai redeployed and rotated the Server Action ID (Next.js returns 404 or 409)
    if (isStaleServerActionResponse(res.status, res.text)) {
      if (cachedSubscriptionActionIds.get(base) === actionId) {
        cachedSubscriptionActionIds.delete(base);
      }
      actionId = await discoverSubscriptionActionId(base, account.cookieHeader, opts?.signal);
      res = await invoke(actionId);
    } else if (res.status >= 200 && res.status < 300) {
      cachedSubscriptionActionIds.set(base, actionId);
    }

    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false,
        error: `Muse 额度接口返回 HTTP ${res.status}${res.text ? `: ${res.text.slice(0, 120)}` : ''}`,
      };
    }

    const quota = parseSubscriptionRscResponse(res.text);
    return { ok: true, quota };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const globalApprovalLoops = new Map<string, { stop: () => void }>();
let identityNameHook: ((accountId: string, name: string) => void) | null = null;
let globalWatcherEventHook: ((event: {
  kind: 'connected' | 'disconnected' | 'error';
  accountId: string;
  accountName: string;
  detail?: string;
}) => void) | null = null;

export function onMuseIdentityName(fn: (accountId: string, name: string) => void): void {
  identityNameHook = fn;
}

export function onGlobalMuseWatcherEvent(
  fn: ((event: {
    kind: 'connected' | 'disconnected' | 'error';
    accountId: string;
    accountName: string;
    detail?: string;
  }) => void) | null,
): void {
  globalWatcherEventHook = fn;
}

function globalAccountKey(acc: StoredMuseCloudAccount): string {
  const cookieHash = crypto.createHash('sha256').update(acc.cookieHeader || '').digest('hex').slice(0, 12);
  return `${acc.id}|${acc.nodeId}|${acc.viewerId ?? ''}|${acc.identityRevision ?? ''}|${cookieHash}`;
}

function startGlobalWatcherLoop(acc: StoredMuseCloudAccount, loopKey: string): { stop: () => void } {
  const outer = new AbortController();
  const handle = {
    stop: () => outer.abort(),
  };
  const run = async () => {
    let backoffMs = 5_000;
    try {
      while (!outer.signal.aborted && isAllSessionsApprovalEnabled()) {
        const conn = new MuseNoiseConnection();
        const cycle = new AbortController();
        const onOuterAbort = () => cycle.abort();
        outer.signal.addEventListener('abort', onOuterAbort, { once: true });
        let stopWatching: (() => void) | undefined;
        const startedAt = Date.now();
        try {
          const boot = await bootstrapMuseSession(acc.cookieHeader, { signal: cycle.signal });
          if (acc.viewerId && boot.viewerId && acc.viewerId !== boot.viewerId) {
            throw new Error('Muse 账号身份变更，跳过后台审批监听');
          }
          await connectWithWakeRetry(conn, {
            cookieHeader: acc.cookieHeader,
            boot,
            signal: cycle.signal,
          });
          globalWatcherEventHook?.({
            kind: 'connected',
            accountId: acc.id,
            accountName: acc.name,
            detail: boot.lease.vmName,
          });
          const syncIdentityName = async () => {
            if (!identityNameHook || cycle.signal.aborted || !conn.isConnected()) return;
            const liveName = await fetchMuseIdentityName(conn, cycle.signal);
            if (liveName && !cycle.signal.aborted) {
              try {
                identityNameHook(acc.id, liveName);
              } catch {
                // ignore hook errors so watcher stays alive
              }
            }
          };
          void syncIdentityName();
          let lastIdentitySyncAt = Date.now();
          stopWatching = watchApprovals(
            conn,
            { room: '*', account: acc, member: acc.name, seat: 'global' },
            '*',
            cycle.signal,
            {
              allSessions: true,
              lookbackMs: 5 * 60_000,
              onConnectionError: () => {
                // Trigger reconnect even on half-open zombie sockets where ws.readyState stays OPEN.
                cycle.abort();
              },
            },
          );
          // Stay alive until aborted or WebSocket disconnects
          while (!cycle.signal.aborted && conn.isConnected()) {
            await sleepAbortable(3_000, cycle.signal).catch(() => undefined);
            if (!cycle.signal.aborted && conn.isConnected() && Date.now() - lastIdentitySyncAt >= 120_000) {
              lastIdentitySyncAt = Date.now();
              void syncIdentityName();
            }
          }
          if (Date.now() - startedAt > 20_000) backoffMs = 5_000;
          globalWatcherEventHook?.({
            kind: 'disconnected',
            accountId: acc.id,
            accountName: acc.name,
          });
        } catch (err) {
          // Reconnect cleanly after backoff (e.g., laptop sleep, VM idle, transient network error)
          if (!outer.signal.aborted) {
            globalWatcherEventHook?.({
              kind: 'error',
              accountId: acc.id,
              accountName: acc.name,
              detail: err instanceof Error ? err.message : String(err),
            });
          }
        } finally {
          outer.signal.removeEventListener('abort', onOuterAbort);
          stopWatching?.();
          conn.close();
        }
        if (outer.signal.aborted || !isAllSessionsApprovalEnabled()) break;
        await sleepAbortable(backoffMs, outer.signal).catch(() => undefined);
        backoffMs = Math.min(60_000, backoffMs * 2);
      }
    } finally {
      if (globalApprovalLoops.get(loopKey) === handle) {
        globalApprovalLoops.delete(loopKey);
      }
    }
  };
  void run();
  return handle;
}

export function stopGlobalMuseApprovalWatchers(): void {
  for (const [, loop] of globalApprovalLoops) loop.stop();
  globalApprovalLoops.clear();
}

export function syncGlobalMuseApprovalWatchers(): void {
  if (!isAllSessionsApprovalEnabled()) {
    stopGlobalMuseApprovalWatchers();
    return;
  }
  const enabled = listEnabledMuseCloudAccounts();
  const wanted = new Map(enabled.map((acc) => [globalAccountKey(acc), acc]));
  for (const [key, loop] of globalApprovalLoops) {
    if (!wanted.has(key)) {
      loop.stop();
      globalApprovalLoops.delete(key);
    }
  }
  for (const [key, acc] of wanted) {
    if (!globalApprovalLoops.has(key)) {
      globalApprovalLoops.set(key, startGlobalWatcherLoop(acc, key));
    }
  }
}

import { saveAttachment,localPlugins } from './composer-files.js';
import { registerDiagnostics } from './diagnostics.js';
import { registerMessageTrash } from './message-trash-api.js';
import { closeCodexRoomSessions } from './codex-session.js';
import {registerCommands,desktopThread,desktopOnly,stopAssistants} from './commands.js';
import {
  PROVIDER_PRESETS,
  deleteProvider,
  listPublicProviders,
  testOpenAICompat,
  upsertProvider,
} from './providers.js';
import {
  deleteMuseCloudAccount,
  findMuseCloudAccountByViewerId,
  getMuseCloudAccountById,
  listEnabledMuseCloudAccounts,
  listPublicMuseCloudAccounts,
  nextMuseCloudAccountName,
  parseMuseCookieInput,
  updateMuseCloudAccountStatus,
  upsertMuseCloudAccount,
} from './muse-cloud/store.js';
import { approvalView, approvalAction, onApprovalPolicyChange } from './muse-cloud/approvals.js';
import {
  fetchMuseCloudIdentityName,
  fetchMuseCloudQuota,
  onMuseIdentityName,
  syncGlobalMuseApprovalWatchers,
  testMuseCloudConnection,
} from './muse-cloud/client.js';
import { mirrorMuseSandboxMediaInContent, mirrorSingleMuseVmFile } from './muse-cloud/media-bridge.js';
import {
  deleteGeminiAccount,
  getGeminiBinaryPath,
  listPublicGeminiAccounts,
  openGeminiAccountLogin,
  testGeminiAccount,
  updateGeminiAccountStatus,
  upsertGeminiAccount,
} from './gemini-accounts.js';
import {
  connectMusePeerMesh,
  inspectMusePeerMesh,
  type MusePeerTopology,
} from './muse-cloud/peers.js';
import {
  getMuseRemoteSyncConfig,
  runMuseRemoteSyncNow,
  saveMuseRemoteSyncConfig,
  scheduleMuseRemoteSync,
} from './muse-cloud/remote-sync.js';
import { syncSystemProxy } from './net-proxy.js';
import {
  configureClientMcp,
  inspectSetupEnvironment,
  openTerminalSetupCommand,
  type SetupClientId,
} from './setup-wizard.js';
import {
  getTunnelStatus,
  installCloudflaredBinary,
  startCloudflareTunnel,
  startTailscaleFunnel,
  stopAllTunnels,
} from './tunnel.js';
import {
  addExtraSkillRoot,
  deleteTynkSkill,
  importSkillFolderToTynk,
  readSkillDetail,
  removeExtraSkillRoot,
  saveTynkSkill,
  scanLocalSkills,
} from './skills.js';
import {z} from 'zod';
import {threadTool} from './threads.js';
import { initTeamRunner, ownsTeamAttempt, stopTeamRuns } from './team-runner.js';
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { getRequestListener } from '@hono/node-server';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { agentRoomSummary, CommandConflictError, workspaceStore } from './store.js';
import { isVisibleToScope, type SyncEventEnvelope, type SyncVisibility } from './storage/protocol.js';
import { RECOVERY_DECISION_TABLE, evaluateAttemptRecovery } from './recovery/index.js';
import { CLI_CAPABILITY_MATRIX, defaultAdapterRegistry } from './adapters/registry.js';
import { performMemberHandover } from './handover.js';
import { execWorkbenchCommand, getEngineeringWorkbench, listWorkbenchCommandHistory, readWorkbenchFilePreview } from './workbench.js';
import { executionSessionManager } from './session-runtime.js';
import {
  addPermissionRule,
  buildRuleSuggestionFromApproval,
  deletePermissionRule,
  getPermissionConfig,
  setAutoApproveSafeOps,
  updatePermissionRule,
} from './permission-rules.js';
import { cloudDeliveryAction } from './cloud-work.js';
import { TriggerManager } from './triggers.js';
import { DeviceAuthError, TrustedDeviceManager } from './trusted-devices.js';
import { TeamBudgets } from './team-budgets.js';
import { LongTaskAndExperienceStore } from './long-tasks.js';
import { createRoundtableMcpServer } from './mcp.js';
import { runDemoSimulation } from './simulator.js';
import {
  createRateLimiter,
  effectiveOpenLocalMode,
  isAllowedCorsOrigin,
  isExactLocalHostHeader,
  isLoopbackAddress,
  isSameSiteBrowserRequest,
  parseOriginHost,
  safeInlineMediaHeaders,
  safeTokenEqual,
  signMediaToken,
  verifyMediaToken,
} from './security.js';
import {
  analyzeProjectAudioBeats,
  inspectProjectVideo,
  listProjectFiles,
  readProjectFile,
  resolveProjectBinaryFile,
  resolveRoomLocalOpenPath,
  saveMediaFromUrlToProject,
  writeProjectFile,
} from './workspace-fs.js';
import { listCloudJobs } from './cloud-checkpoint.js';
import { controlCloudJob, abortRoomCliProcesses, abortSeatCliProcess, detectInstalledClis, hasLocalCli, initCliAutoWake, retryMessageWake, triggerWebhookWake } from './cli-runner.js';
import { bodyLimit } from 'hono/body-limit';
import { MuseAccounts } from './muse-accounts.js';
import { museFeed } from './muse-usage.js';
import { buildChildEnv, lookupBinary, needsWindowsShell } from './cli-binary.js';
import { getAllLiveClientQuotas } from './usage-sync.js';
import { acquireDataDirLock, DataDirLockedError } from './storage/data-lock.js';

const PORT = Number(process.env.PORT || 4321);
const HUB_DATA_DIR = process.env.TYNK_DATA_DIR?.trim()
  ? path.resolve(process.env.TYNK_DATA_DIR.trim())
  : path.resolve(process.cwd(), '../data');

// Acquire canonical dataDir exclusive lock BEFORE touching SQLite, migrating state.json,
// cleaning temporary DB files, or running boot recovery.
let dataDirLock: { release: () => void } | null = null;
try {
  dataDirLock = acquireDataDirLock({ dataDir: HUB_DATA_DIR, port: PORT, role: 'hub' });
} catch (err) {
  if (err instanceof DataDirLockedError) {
    console.error(`[hub] ${err.message}`);
    process.exit(3);
  }
  throw err;
}

const longTasksStore = new LongTaskAndExperienceStore(HUB_DATA_DIR);
const teamBudgets = new TeamBudgets(workspaceStore, longTasksStore);
teamBudgets.install();
const wakeTeamRunner = initTeamRunner(longTasksStore);
const triggerManager = new TriggerManager(HUB_DATA_DIR, workspaceStore, teamBudgets);
initCliAutoWake(msg => triggerManager.canExecute(msg.roomId, msg.automation!));
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, '../..');
const WEB_DIST_DIR = path.join(WORKSPACE_ROOT, 'web', 'dist');
const TOKEN_FILE = path.join(HUB_DATA_DIR, 'access-token.txt');

async function callDesktopBridge<T = Record<string, unknown>>(
  endpoint: string,
  payload: Record<string, unknown> = {},
): Promise<T | null> {
  const bridgeUrl = process.env.TYNK_DESKTOP_BRIDGE_URL?.trim();
  const bridgeToken = process.env.TYNK_DESKTOP_BRIDGE_TOKEN?.trim();
  if (!bridgeUrl || !bridgeToken) return null;
  try {
    const res = await fetch(`${bridgeUrl.replace(/\/+$/, '')}${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tynk-Bridge-Token': bridgeToken,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    return (await res.json().catch(() => null)) as T | null;
  } catch (err) {
    return {
      ok: false,
      error: `无法连接本地桌面端窗口服务（${err instanceof Error ? err.message : String(err)}），请重启 Tynk 后重试`,
    } as T;
  }
}

function loadOrCreateAccessToken(): string {
  if (process.env.ROUNDTABLE_TOKEN?.trim()) {
    return process.env.ROUNDTABLE_TOKEN.trim();
  }
  try {
    if (fs.existsSync(TOKEN_FILE)) {
      const existing = fs.readFileSync(TOKEN_FILE, 'utf-8').trim();
      if (existing) return existing;
    }
    const generated = `rt_${crypto.randomBytes(16).toString('hex')}`;
    fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
    fs.writeFileSync(TOKEN_FILE, generated + '\n', { encoding: 'utf-8', mode: 0o600 });
    return generated;
  } catch {
    return `rt_${crypto.randomBytes(16).toString('hex')}`;
  }
}

const ACCESS_TOKEN = loadOrCreateAccessToken();

function isAuthorizedMcpRequest(req: http.IncomingMessage): boolean {
  // Allow true loopback calls without token for zero-friction local CLI usage,
  // while strictly verifying socket.remoteAddress, exact local Host, and non-cross-site browser headers.
  const remoteIp = req.socket?.remoteAddress;
  const host = (req.headers.host || '').trim();
  const hasProxyForward = Boolean(req.headers['x-forwarded-host'] || req.headers['x-forwarded-for']);
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const secFetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'] : undefined;
  if (
    isLoopbackAddress(remoteIp) &&
    isExactLocalHostHeader(host) &&
    !hasProxyForward &&
    isSameSiteBrowserRequest(origin, host, secFetchSite)
  ) {
    return true;
  }

  const authHeader = (req.headers.authorization || '').trim();
  if (
    safeTokenEqual(authHeader, ACCESS_TOKEN) ||
    (authHeader.toLowerCase().startsWith('bearer ') && safeTokenEqual(authHeader.slice(7).trim(), ACCESS_TOKEN))
  ) {
    return true;
  }
  const apiKeyHeader = String(req.headers['x-api-key'] || req.headers['api-key'] || '').trim();
  if (safeTokenEqual(apiKeyHeader, ACCESS_TOKEN)) return true;

  let pathname = '/';
  try {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    pathname = urlObj.pathname;
    if (
      safeTokenEqual(urlObj.searchParams.get('token'), ACCESS_TOKEN) ||
      safeTokenEqual(urlObj.searchParams.get('api_key'), ACCESS_TOKEN)
    ) {
      return true;
    }
  } catch {
    return false;
  }

  console.log(`[mcp-auth] 401 rejected ${req.method} ${pathname}`);
  return false;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function tryServeStaticWeb(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (!fs.existsSync(WEB_DIST_DIR)) return false;

  let reqPath: string;
  try {
    const urlObj = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    reqPath = decodeURIComponent(urlObj.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return true;
  }
  if (reqPath.startsWith('/api/') || reqPath === '/mcp' || reqPath === '/sse' || reqPath === '/messages') {
    return false;
  }

  const resolvedWebDist = path.resolve(WEB_DIST_DIR);
  let filePath = path.resolve(resolvedWebDist, reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, ''));
  if (filePath !== resolvedWebDist && !filePath.startsWith(resolvedWebDist + path.sep)) return false;
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(resolvedWebDist, 'index.html');
  }
  if (!fs.existsSync(filePath)) return false;

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  fs.createReadStream(filePath).pipe(res);
  return true;
}

const app = new Hono();

function getIncomingRemoteIp(c: { env?: unknown }): string | undefined {
  return (c.env as { incoming?: http.IncomingMessage } | undefined)?.incoming?.socket?.remoteAddress;
}

function isLocalHonoRequest(c: {
  req: { header: (name: string) => string | undefined };
  env?: unknown;
}): boolean {
  const remoteIp = getIncomingRemoteIp(c);
  const host = (c.req.header('host') || '').trim();
  const hasProxyForward = Boolean(c.req.header('x-forwarded-host') || c.req.header('x-forwarded-for'));
  const origin = c.req.header('origin');
  const secFetchSite = c.req.header('sec-fetch-site');
  return (
    isLoopbackAddress(remoteIp) &&
    isExactLocalHostHeader(host) &&
    !hasProxyForward &&
    isSameSiteBrowserRequest(origin, host, secFetchSite)
  );
}

function getCookieValue(cookieHeader: string | undefined, name: string): string {
  if (!cookieHeader) return '';
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

function isAuthorizedApiRequest(c: {
  req: { header: (name: string) => string | undefined; query: (name: string) => string | undefined };
  env?: unknown;
}): boolean {
  if (isLocalHonoRequest(c)) return true;
  const cookieToken = getCookieValue(c.req.header('cookie'), 'rt_session');
  if (safeTokenEqual(cookieToken, ACCESS_TOKEN)) return true;
  const queryToken = c.req.query('token') || c.req.query('api_key') || '';
  if (safeTokenEqual(queryToken, ACCESS_TOKEN)) return true;
  const auth = (c.req.header('authorization') || '').trim();
  if (
    safeTokenEqual(auth, ACCESS_TOKEN) ||
    (auth.toLowerCase().startsWith('bearer ') && safeTokenEqual(auth.slice(7).trim(), ACCESS_TOKEN))
  ) {
    return true;
  }
  const apiKey = (c.req.header('x-api-key') || c.req.header('api-key') || '').trim();
  if (safeTokenEqual(apiKey, ACCESS_TOKEN)) return true;
  return false;
}

const authRateLimit = createRateLimiter(20, 60_000);
const webhookRateLimit = createRateLimiter(60, 60_000);
const deviceRateLimit = createRateLimiter(60, 60_000);

function getClientRateKey(c: { req: { header: (n: string) => string | undefined }; env?: unknown }): string {
  const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return fwd || getIncomingRemoteIp(c) || 'unknown';
}

app.use('*', async (c, next) => {
  await next();
  if (!c.res.headers.has('X-Content-Type-Options')) c.res.headers.set('X-Content-Type-Options', 'nosniff');
  if (!c.res.headers.has('X-Frame-Options')) c.res.headers.set('X-Frame-Options', 'DENY');
  if (!c.res.headers.has('Referrer-Policy')) c.res.headers.set('Referrer-Policy', 'no-referrer');
});

app.use(
  '*',
  cors({
    origin: (origin) => isAllowedCorsOrigin(origin, PORT) ?? '',
    allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: [
      'Content-Type',
      'Accept',
      'Mcp-Session-Id',
      'Authorization',
      'X-API-Key',
      'X-Device-Token',
      'X-Command-Id',
      'Idempotency-Key',
      'Last-Event-ID',
    ],
  })
);

app.get('/api/auth/status', (c) => {
  const isLocal = isLocalHonoRequest(c);
  const authenticated = isAuthorizedApiRequest(c);
  return c.json({ ok: true, isLocal, authenticated });
});

app.post('/api/auth/login', async (c) => {
  if (!authRateLimit(getClientRateKey(c))) {
    return c.json({ ok: false, error: '尝试次数过多，请稍后再试' }, 429);
  }
  const body = await c.req.json().catch(() => ({}));
  const token = String(body?.token || '').trim();
  if (!safeTokenEqual(token, ACCESS_TOKEN)) {
    return c.json({ ok: false, error: '访问密钥不正确' }, 401);
  }
  const isHttps = (c.req.header('x-forwarded-proto') || '').toLowerCase() === 'https';
  const secureFlag = isHttps ? '; Secure' : '';
  c.header(
    'Set-Cookie',
    `rt_session=${encodeURIComponent(ACCESS_TOKEN)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secureFlag}`
  );
  return c.json({ ok: true });
});

app.post('/api/auth/logout', (c) => {
  c.header('Set-Cookie', 'rt_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  return c.json({ ok: true });
});

const museAccounts = new MuseAccounts(HUB_DATA_DIR, id => workspaceStore.hasMuseQuotaId(id));
// A reporter only has a per-member write key. Never accept a general Hub token on this endpoint.
app.post('/api/usage/muse/report', bodyLimit({ maxSize: 4096 }), async c => {
  const key = /^Bearer ([0-9a-f]{64})$/.exec(c.req.header('authorization') ?? '')?.[1];
  if (!key) return c.json({ ok: false }, 403);
  const status = museAccounts.receive(key, await c.req.json().catch(() => null));
  return c.json({ ok: status === 200 }, status);
});

// Protect all other /api/* endpoints when accessed via public URL
app.use('/api/*', async (c, next) => {
  const p = c.req.path;
  if (
    p === '/api/auth/status' ||
    p === '/api/auth/login' ||
    p === '/api/auth/logout'
  ) {
    await next();
    return;
  }
  if (p === '/api/devices/view' || (c.req.method === 'POST' && /^\/api\/devices\/approvals\/[^/]+$/.test(p))) {
    if (!deviceRateLimit(getClientRateKey(c))) return c.json({ ok: false, error: 'Too many requests' }, 429);
    await next();
    return;
  }
  if (c.req.method === 'POST' && /^\/api\/triggers\/webhook\/[^/]+$/.test(p)) {
    if (!webhookRateLimit(getClientRateKey(c))) return c.json({ ok: false, error: 'Too many requests' }, 429);
    await next();
    return;
  }
  // Allow short-lived per-file HMAC-signed URLs on /raw-file without exposing master ACCESS_TOKEN.
  const rawFileMatch = c.req.method === 'GET' ? /^\/api\/rooms\/([^/]+)\/raw-file$/.exec(p) : null;
  if (rawFileMatch) {
    const roomId = decodeURIComponent(rawFileMatch[1]);
    const filePath = c.req.query('path') || '';
    if (verifyMediaToken(roomId, filePath, c.req.query('exp'), c.req.query('sig'), ACCESS_TOKEN)) {
      await next();
      return;
    }
  }
  if (!isAuthorizedApiRequest(c)) {
    return c.json({ ok: false, error: 'Unauthorized' }, 401);
  }
  await next();
});

registerCommands(app);
registerMessageTrash(app);
registerDiagnostics(app);
let keepRunningOnQuit = process.env.TYNK_KEEP_RUNNING === '1';

app.get('/api/health', (c) => {
  const syncMeta = workspaceStore.getSyncMeta('owner');
  const resolvedDataDir = (() => {
    const d = workspaceStore.getStorage()?.dataDir ?? HUB_DATA_DIR;
    try { return fs.realpathSync(d); } catch { return d; }
  })();
  const isDesktop = desktopOnly(c);
  return c.json({
    ok: true,
    service: 'ai-roundtable-mcp-hub',
    pid: process.pid,
    port: PORT,
    dataDir: resolvedDataDir,
    keepRunningOnQuit,
    storageEngine: syncMeta.storageEngine,
    workspaceEpoch: syncMeta.workspaceEpoch,
    mcpUrl: `http://127.0.0.1:${PORT}/mcp`,
    ...(isDesktop ? { accessToken: ACCESS_TOKEN } : {}),
    workspaceRoot: WORKSPACE_ROOT,
    installedClis: {
      ...detectInstalledClis(c.req.query('fresh') === '1'),
      muse: lookupBinary('muse'),
    },
  });
});

app.post('/api/system/keep-running', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const body = await c.req.json().catch(() => ({}));
  keepRunningOnQuit = Boolean(body?.keepRunning);
  return c.json({ ok: true, keepRunningOnQuit });
});

app.get('/api/recovery/table', (c) => c.json({ table: RECOVERY_DECISION_TABLE }));

app.get('/api/adapters', (c) =>
  c.json({
    adapters: defaultAdapterRegistry.listDescriptors(),
    cliCapabilities: CLI_CAPABILITY_MATRIX,
  }),
);

app.get('/api/attempts', (c) => {
  const roomId = c.req.query('roomId') || undefined;
  const taskId = c.req.query('taskId') || undefined;
  const activeOnly = c.req.query('activeOnly') === '1';
  const attempts = workspaceStore.listTaskAttempts({ roomId, taskId, activeOnly }).map((attempt) => ({
    ...attempt,
    budgetPending: attempt.status === 'needs_verification' && teamBudgets.pendingForAttempt(attempt),
    recovery: evaluateAttemptRecovery({
      attempt,
      isProcessAlive: ownsTeamAttempt(attempt.seatId, attempt.attemptId),
      // Team turns are ephemeral. A stored provider ID alone does not enable resume.
      providerSupportsSessionResume: false,
      isPrivateWhisper: false,
    }),
  }));
  return c.json({ attempts });
});

app.post('/api/attempts/:attemptId/resolve', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const attemptId = c.req.param('attemptId');
  const body = await c.req.json().catch(() => ({}));
  const action = String(body?.action || '');
  if (!['mark_completed', 'mark_failed', 'cancel', 'retry'].includes(action)) {
    return c.json({ error: 'Unsupported resolution action' }, 400);
  }
  try {
    teamBudgets.assertCanResolveAttempt(attemptId);
    const resolved = workspaceStore.resolveTaskAttempt(
      attemptId,
      action as 'mark_completed' | 'mark_failed' | 'cancel' | 'retry',
      {
        summary: typeof body?.summary === 'string' ? body.summary : undefined,
        reason: typeof body?.reason === 'string' ? body.reason : undefined,
        markTaskDone: body?.markTaskDone === true,
      },
    );
    return c.json({
      ok: true,
      attempt: resolved.attempt,
      teamTaskSynced: resolved.teamTaskSynced,
      teamTaskPhase: resolved.teamTaskPhase,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const status = msg.startsWith('Attempt not found') ? 404 : 409;
    return c.json({ error: msg }, status);
  }
});

app.post('/api/system/shutdown', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const expectedDataDir = typeof body?.dataDir === 'string' ? body.dataDir.trim() : '';
  const actualDataDir = (() => {
    const d = workspaceStore.getStorage()?.dataDir ?? HUB_DATA_DIR;
    try { return fs.realpathSync(d); } catch { return d; }
  })();
  if (expectedDataDir) {
    let resolvedExpected = expectedDataDir;
    try { resolvedExpected = fs.realpathSync(expectedDataDir); } catch {}
    if (resolvedExpected !== actualDataDir) {
      return c.json({ error: 'data_dir_mismatch' }, 409);
    }
  }
  setTimeout(() => shutdown(), 30);
  return c.json({ ok: true, pid: process.pid, dataDir: actualDataDir });
});

app.get('/api/snapshot', (c) => {
  const rawScope = c.req.query('scope') || 'owner';
  const scope =
    rawScope === 'owner' || rawScope === 'public' || /^seat:[a-zA-Z0-9_-]+$/.test(rawScope)
      ? rawScope
      : 'owner';
  return c.json({
    ...workspaceStore.getScopedSnapshot(scope),
    sync: workspaceStore.getSyncMeta(scope),
  });
});

app.post('/api/usage/muse/bind', async c => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  c.header('Cache-Control', 'no-store');
  const result = z.object({ id:z.string().min(1), mode:z.enum(['off','local','remote','phone']), origin:z.string().optional() })
    .safeParse(await c.req.json().catch(() => null));
  if (!result.success || !workspaceStore.hasMuseQuotaId(result.data.id)) return c.json({ error:'invalid_member' },400);
  const { id, mode, origin } = result.data;
  if (mode !== 'remote' && mode !== 'phone') {
    museAccounts.bind(id, mode);
    return c.json({ ok:true });
  }
  let target: URL;
  try { target = new URL(origin ?? ''); } catch { return c.json({ error:'invalid_url' },400); }
  if (target.username || target.password || target.pathname !== '/' || target.search || target.hash ||
      (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(target.hostname))))
    return c.json({ error:'invalid_url' },400);
  if (mode === 'phone') {
    const key=museAccounts.bind(id,'remote');
    return c.json({link:target.origin+'/muse-report.html#'+key});
  }
  const template = [path.join(WEB_DIST_DIR,'tynk-muse.mjs'),path.join(WORKSPACE_ROOT,'web/public/tynk-muse.mjs')]
    .find(file => fs.existsSync(file));
  if (!template) return c.json({error:'missing_reporter'},500);
  const agent = workspaceStore.getSnapshot().agents.find(a => a.museQuotaId === id && a.clientType === 'muse')!;
  const safeName = agent.name.replace(/[^\w\u4e00-\u9fa5-]/g, '_').slice(0,40);
  const folder = 'tynk-muse-' + safeName + '-' + crypto.randomBytes(4).toString('hex');
  const dir = path.join(homedir(), 'Downloads',folder);
  const filename=folder+'/report.mjs';
  const manifest={
    manifest_version:3, name:'Tynk · '+safeName, version:'1.0.0',
    permissions:['activeTab','scripting'], host_permissions:[target.origin+'/*'],
    action:{default_title:'Tynk · '+safeName}, background:{service_worker:'worker.js'},
  };
  fs.mkdirSync(path.dirname(dir), {recursive:true});
  fs.mkdirSync(dir, {mode:0o700});
  try {
    museAccounts.bind(id, mode, key => {
      const write=(file:string,body:string)=>fs.writeFileSync(path.join(dir,file),body,{mode:0o600,flag:'wx'});
      const configured=(file:string)=> {
        const raw=fs.readFileSync(file,'utf8');
        const pattern=/\/\*TY_NK_CONFIG\*\/\s*null/;
        if(!pattern.test(raw)) throw Error('Missing reporter configuration');
        return raw.replace(pattern,()=>JSON.stringify({origin:target.origin,key}));
      };
      const addon=path.join(path.dirname(template),'muse-report');
      write('manifest.json',JSON.stringify(manifest,null,2));
      write('worker.js',configured(path.join(addon,'worker.js')));
      write('parse.js',fs.readFileSync(path.join(addon,'parse.js'),'utf8'));
      write('reader.js',fs.readFileSync(path.join(addon,'reader.js'),'utf8'));
      write('report.mjs',configured(template));
    });
  }catch{
    fs.rmSync(dir,{recursive:true,force:true});
    return c.json({error:'export_failed'},500);
  }
  return c.json({filename});
});

app.get('/api/usage/muse/accounts', c => {
  c.header('Cache-Control','no-store');
  return c.json(museAccounts.snapshot());
});

app.get('/api/usage', async (c) => {
  const force = c.req.query('refresh') === '1';
  c.header('Cache-Control', 'no-store');
  if (c.req.query('client') === 'muse') return c.json({ muse: await museFeed.get(force) });
  const data = await getAllLiveClientQuotas(force);
  return c.json(data);
});

const MAX_SLOW_CLIENT_QUEUE = 256;

function parseEventCursor(
  lastEventId: string | undefined,
  queryEpoch: string | undefined,
  querySince: string | undefined,
): { epoch: string; since: number } | null {
  if (queryEpoch && querySince !== undefined) {
    const seq = Number(querySince);
    if (Number.isInteger(seq) && seq >= 0) return { epoch: queryEpoch, since: seq };
  }
  if (lastEventId) {
    const idx = lastEventId.lastIndexOf(':');
    if (idx > 0) {
      const epoch = lastEventId.slice(0, idx);
      const seq = Number(lastEventId.slice(idx + 1));
      if (epoch && Number.isInteger(seq) && seq >= 0) return { epoch, since: seq };
    }
  }
  return null;
}

// Real-time SSE stream for the Web Roundtable UI (incremental delta sync in 3.0 SQLite mode, legacy fallback preserved)
app.get('/api/events', (c) => {
  const legacy = c.req.query('legacy') === '1' || workspaceStore.getStorageEngine() === 'json';
  const rawScope = c.req.query('scope') || 'owner';
  const scope =
    rawScope === 'owner' || rawScope === 'public' || /^seat:[a-zA-Z0-9_-]+$/.test(rawScope)
      ? rawScope
      : 'owner';
  const cursor = parseEventCursor(
    c.req.header('last-event-id'),
    c.req.query('epoch'),
    c.req.query('since'),
  );

  return streamSSE(c, async (stream) => {
    const subscribeApprovals = () => {
      if (scope !== 'owner' || stream.aborted) return;
      const onReq = (rec: unknown) => {
        if (!stream.aborted) void stream.writeSSE({ event: 'approval_requested', data: JSON.stringify(rec) });
      };
      const onRes = (rec: unknown) => {
        if (!stream.aborted) void stream.writeSSE({ event: 'approval_resolved', data: JSON.stringify(rec) });
      };
      executionSessionManager.on('approval_requested', onReq);
      executionSessionManager.on('approval_resolved', onRes);
      stream.onAbort(() => {
        executionSessionManager.off('approval_requested', onReq);
        executionSessionManager.off('approval_resolved', onRes);
      });
    };
    subscribeApprovals();
    const subscribeUsage = () => {
      if (rawScope !== 'owner' || c.req.query('usage') !== 'muse' || stream.aborted) return;
      const stop = museFeed.subscribe(quota => {
        if (!stream.aborted) void stream.writeSSE({ event: 'muse_quota', data: JSON.stringify(quota) });
      });
      stream.onAbort(stop);
      stream.onAbort(museAccounts.subscribe(accounts => {
        if (!stream.aborted) void stream.writeSSE({ event:'muse_accounts', data:JSON.stringify(accounts) });
      }));
    };
    if (legacy) {
      await stream.writeSSE({
        event: 'snapshot',
        data: JSON.stringify({
          ...workspaceStore.getScopedSnapshot(scope),
          sync: workspaceStore.getSyncMeta(scope),
        }),
      });

      let pending: ReturnType<typeof setTimeout> | undefined;
      const onUpdate = (evt: { event: string; payload: unknown }) => {
        if (evt.event === 'team_updated') {
          void stream.writeSSE({ event: 'team_updated', data: JSON.stringify(evt.payload) });
          return;
        }
        if (evt.event === 'agent_stream') {
          const payload = evt.payload as { visibility?: SyncVisibility } | null;
          const vis: SyncVisibility = payload?.visibility ?? { level: 'workspace_owner' };
          if (!isVisibleToScope(vis, scope)) return;
          void stream.writeSSE({ event: 'agent_stream', data: JSON.stringify(evt.payload) });
          return;
        }
        if (!pending) {
          pending = setTimeout(() => {
            pending = undefined;
            if (!stream.aborted) {
              void stream.writeSSE({
                event: 'snapshot',
                data: JSON.stringify({
                  ...workspaceStore.getScopedSnapshot(scope),
                  sync: workspaceStore.getSyncMeta(scope),
                }),
              });
            }
          }, 32);
        }
      };

      workspaceStore.on('update', onUpdate);
      subscribeUsage();
      const heartbeat = setInterval(() => {
        void stream.writeSSE({ event: 'ping', data: String(Date.now()) });
      }, 20_000);

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(heartbeat);
          clearTimeout(pending);
          workspaceStore.off('update', onUpdate);
          resolve();
        });
      });
      return;
    }

    // 3.0 Incremental Sync Mode:
    // Subscribe BEFORE reading snapshot/replay so concurrent writes between read and subscribe are buffered, never lost.
    let initializing = true;
    let lastSentSeq = 0;
    let currentEpoch = '';
    const pendingQueue: SyncEventEnvelope[] = [];
    let draining = false;
    let overflowed = false;

    const drainQueue = async () => {
      if (draining || initializing || stream.aborted) return;
      draining = true;
      try {
        while ((overflowed || pendingQueue.length > 0) && !stream.aborted) {
          if (overflowed) {
            pendingQueue.length = 0;
            overflowed = false;
            await stream.writeSSE({
              event: 'resync_required',
              data: JSON.stringify({ reason: 'slow_consumer' }),
            });
            break;
          }
          const env = pendingQueue.shift()!;
          if (env.workspaceEpoch === currentEpoch && env.scopeSeq <= lastSentSeq) continue;
          currentEpoch = env.workspaceEpoch;
          lastSentSeq = env.scopeSeq;
          await stream.writeSSE({
            id: `${env.workspaceEpoch}:${env.scopeSeq}`,
            event: 'sync_event',
            data: JSON.stringify(env),
          });
        }
      } finally {
        draining = false;
      }
    };

    const onSyncEvent = (env: SyncEventEnvelope) => {
      if (stream.aborted || env.scope !== scope) return;
      if (pendingQueue.length >= MAX_SLOW_CLIENT_QUEUE) {
        overflowed = true;
        pendingQueue.length = 0;
      } else if (!overflowed) {
        pendingQueue.push(env);
      }
      if (!initializing) void drainQueue();
    };

    const onEphemeralUpdate = (evt: { event: string; payload: unknown }) => {
      if (stream.aborted) return;
      if (evt.event === 'agent_stream') {
        const payload = evt.payload as { visibility?: SyncVisibility } | null;
        const vis: SyncVisibility = payload?.visibility ?? { level: 'workspace_owner' };
        if (!isVisibleToScope(vis, scope)) return;
        void stream.writeSSE({ event: 'agent_stream', data: JSON.stringify(evt.payload) });
      }
    };

    workspaceStore.on('sync_event', onSyncEvent);
    workspaceStore.on('update', onEphemeralUpdate);

    try {
      const meta = workspaceStore.getSyncMeta(scope);
      currentEpoch = meta.workspaceEpoch;
      let replayedCleanly = false;

      if (cursor && cursor.epoch === meta.workspaceEpoch) {
        const replay = workspaceStore.listSyncEventsAfter(scope, cursor.since, MAX_SLOW_CLIENT_QUEUE);
        if (!replay.expired && replay.events.length <= MAX_SLOW_CLIENT_QUEUE && (replay.latestScopeSeq - cursor.since) <= MAX_SLOW_CLIENT_QUEUE) {
          replayedCleanly = true;
          lastSentSeq = cursor.since;
          for (const env of replay.events) {
            if (stream.aborted) break;
            lastSentSeq = env.scopeSeq;
            await stream.writeSSE({
              id: `${env.workspaceEpoch}:${env.scopeSeq}`,
              event: 'sync_event',
              data: JSON.stringify(env),
            });
          }
        }
      }

      if (!replayedCleanly && !stream.aborted) {
        const snap = workspaceStore.getScopedSnapshot(scope);
        const freshMeta = workspaceStore.getSyncMeta(scope);
        currentEpoch = freshMeta.workspaceEpoch;
        lastSentSeq = freshMeta.scopeSeq;
        await stream.writeSSE({
          id: `${freshMeta.workspaceEpoch}:${freshMeta.scopeSeq}`,
          event: 'snapshot',
          data: JSON.stringify({ ...snap, sync: freshMeta }),
        });
      }

      initializing = false;
      await drainQueue();
      subscribeUsage();

      const heartbeat = setInterval(() => {
        if (!stream.aborted) {
          void stream.writeSSE({ event: 'ping', data: String(Date.now()) });
        }
      }, 20_000);

      await new Promise<void>((resolve) => {
        stream.onAbort(() => {
          clearInterval(heartbeat);
          resolve();
        });
      });
    } finally {
      workspaceStore.off('sync_event', onSyncEvent);
      workspaceStore.off('update', onEphemeralUpdate);
    }
  });
});

const cliPermissionValues = new Set(['default', 'disabled', 'read_only', 'workspace_write', 'full_access']);

// Room-scoped coordination shares the existing authenticated UI and event stream.
import {pendingWriter,acknowledgeWriter} from './project-writes.js'
app.get('/api/rooms/:roomId/write-recovery',c=>{
 if(!desktopOnly(c))return c.json({error:'仅限本机'},403)
 return c.json({id:pendingWriter(workspaceStore.getRoom(c.req.param('roomId'))?.workspacePath)})
})
app.post('/api/rooms/:roomId/write-recovery',async c=>{
 if(!desktopOnly(c))return c.json({error:'仅限本机'},403)
 try {
  const {id}=await c.req.json()
  const folder=workspaceStore.getRoom(c.req.param('roomId'))?.workspacePath
  if(!folder)throw Error('项目目录不存在')
  acknowledgeWriter(folder,id)
  return c.json({ok:true})
 }catch(e){return c.json({error:String(e)},409)}
})
app.post('/api/rooms/:roomId/team',async c=>{
 const origin=c.req.header('origin')
 if(origin&&parseOriginHost(origin)!==(c.req.header('host')||'').toLowerCase())return c.json({error:'请从工作台发起操作'},403)
 try{
 const body=await c.req.json()
 if(['identity','reassign','approve','invite','approve_plan','revise_plan','answer','steer','enqueue','accept_goal','return_goal'].includes(body.op) && !desktopOnly(c)) return c.json({error:'请在本机工作台操作'},403)
 const value=workspaceStore.teamAction(c.req.param('roomId'),body)
 return c.json({value})
 }catch(e){return c.json({error:e instanceof Error?e.message:'未能更新协作'},400)}
})
app.post('/api/rooms/:roomId/threads',async c=>{
 const origin=c.req.header('origin')
 if(origin&&parseOriginHost(origin)!==(c.req.header('host')||'').toLowerCase())return c.json({error:'请从工作台发起操作'},403)
 try{
 const result=await desktopThread(c,c.req.param('roomId'))
 return c.json({...result,room:workspaceStore.getRoom(result.roomId)})
 }catch(e){return c.json({error:e instanceof Error?e.message:'分支操作失败'},400)}
})
app.post('/api/rooms/:roomId/handover', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const res = performMemberHandover(workspaceStore, {
      roomId: c.req.param('roomId'),
      fromSeatId: String(body?.fromSeatId || ''),
      toSeatId: typeof body?.toSeatId === 'string' ? body.toSeatId : undefined,
      newMember: body?.newMember,
      reason: typeof body?.reason === 'string' ? body.reason : undefined,
      taskIds: Array.isArray(body?.taskIds) ? body.taskIds.map(String) : undefined,
    });
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/rooms/:roomId/workbench', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const taskId = c.req.query('taskId') || undefined;
    return c.json(await getEngineeringWorkbench(workspaceStore, c.req.param('roomId'), taskId));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/rooms/:roomId/workbench/file', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const relPath = c.req.query('path') || '';
    return c.json(readWorkbenchFilePreview(workspaceStore, c.req.param('roomId'), relPath));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/rooms/:roomId/workbench/history', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json({ history: listWorkbenchCommandHistory(c.req.param('roomId')) });
});

app.post('/api/rooms/:roomId/workbench/exec', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const record = await execWorkbenchCommand(workspaceStore, c.req.param('roomId'), {
      command: String(body?.command || ''),
      timeoutMs: typeof body?.timeoutMs === 'number' ? body.timeoutMs : undefined,
    });
    return c.json({ record });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// Live Execution Session Runtime & Interactive Permission Bridge
app.get('/api/rooms/:roomId/sessions', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json({ sessions: executionSessionManager.listRoomSessions(c.req.param('roomId')) });
});

app.get('/api/sessions/:sessionId/output', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const data = executionSessionManager.getSessionOutput(c.req.param('sessionId'));
  if (!data) return c.json({ error: 'Session not found' }, 404);
  return c.json(data);
});

app.get('/api/rooms/:roomId/approvals', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const roomId = c.req.param('roomId');
  return c.json({
    pending: executionSessionManager.listPendingApprovals(roomId),
    config: getPermissionConfig(),
  });
});

app.get('/api/permission-rules', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json(getPermissionConfig());
});

app.patch('/api/permission-rules/settings', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const body = await c.req.json().catch(() => ({}));
  return c.json({ ok: true, ...setAutoApproveSafeOps(Boolean(body?.autoApproveSafeOps)) });
});

app.post('/api/permission-rules', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const action = body?.action === 'allow' || body?.action === 'deny' || body?.action === 'ask' ? body.action : 'allow';
  const methodPattern = typeof body?.methodPattern === 'string' && body.methodPattern.trim() ? body.methodPattern.trim() : '*';
  const rule = addPermissionRule({
    name: typeof body?.name === 'string' ? body.name : undefined,
    action,
    methodPattern,
    summaryPattern: typeof body?.summaryPattern === 'string' ? body.summaryPattern : undefined,
    roomId: typeof body?.roomId === 'string' ? body.roomId : undefined,
    enabled: body?.enabled !== false,
  });
  return c.json({ ok: true, rule });
});

app.patch('/api/permission-rules/:id', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const updated = updatePermissionRule(c.req.param('id'), {
    name: typeof body?.name === 'string' ? body.name : undefined,
    action: body?.action === 'allow' || body?.action === 'deny' || body?.action === 'ask' ? body.action : undefined,
    methodPattern: typeof body?.methodPattern === 'string' ? body.methodPattern : undefined,
    summaryPattern: 'summaryPattern' in (body || {}) ? String(body.summaryPattern ?? '') : undefined,
    enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
  });
  if (!updated) return c.json({ error: 'Rule not found' }, 404);
  return c.json({ ok: true, rule: updated });
});

app.delete('/api/permission-rules/:id', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json({ ok: deletePermissionRule(c.req.param('id')) });
});

app.post('/api/sessions/:sessionId/approvals/:approvalId', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const decision = body?.decision === 'approve' ? 'approve' : 'deny';
    const record = executionSessionManager.resolveApproval(
      c.req.param('sessionId'),
      c.req.param('approvalId'),
      {
        decision,
        reason: typeof body?.reason === 'string' ? body.reason : undefined,
        decidedBy: typeof body?.decidedBy === 'string' ? body.decidedBy : 'Human',
      },
    );
    let addedRule = null;
    if (decision === 'approve' && body?.rememberRule) {
      const suggestion = buildRuleSuggestionFromApproval(record.method, record.summary);
      addedRule = addPermissionRule({
        ...suggestion,
        action: 'allow',
        roomId: body?.globalRule ? undefined : record.roomId,
      });
    }
    return c.json({ ok: true, approval: record, addedRule });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return c.json({ error: msg }, msg.includes('answer_conflict') ? 409 : 400);
  }
});

app.post('/api/sessions/:sessionId/stop', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const session = executionSessionManager.stopSession(c.req.param('sessionId'));
    return c.json({ ok: true, session });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
  }
});

// Lightweight Automation Triggers (Webhooks + Schedules)
app.get('/api/rooms/:roomId/cloud-jobs',c=>{
  if(!desktopOnly(c))return c.json({error:'仅本机可查看断点'},403)
  c.header('Cache-Control','no-store')
  return c.json({jobs:listCloudJobs(c.req.param('roomId'))})
})
app.post('/api/rooms/:roomId/cloud-jobs/:id',async c=>{
  if(!desktopOnly(c))return c.json({error:'仅本机可控制断点'},403)
  try{
    const body=await c.req.json()
    controlCloudJob(c.req.param('roomId'),c.req.param('id'),body.action,body.text)
    return c.json({ok:true})
  }catch(e){return c.json({error:e instanceof Error?e.message:'操作失败'},409)}
})

app.post('/api/rooms/:roomId/deliveries/:messageId/:action', (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅本机可以查看或恢复交付文件' }, 403);
  const { roomId, messageId, action } = c.req.param();
  if (action !== 'preview' && action !== 'restore') return c.json({ error: '未知操作' }, 400);
  try {
    c.header('Cache-Control', 'no-store');
    return c.json(cloudDeliveryAction(roomId, messageId, action === 'restore'));
  } catch (e) {
    return c.json({ error: e instanceof Error && !('code' in e) ? e.message : '无法读取交付文件或备份' }, 409);
  }
});

app.get('/api/rooms/:roomId/triggers', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json({ triggers: triggerManager.listRoomTriggers(c.req.param('roomId')) });
});

app.post('/api/rooms/:roomId/triggers', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const created = triggerManager.createTrigger({
      roomId: c.req.param('roomId'),
      name: String(body?.name || ''),
      kind: body?.kind === 'schedule' ? 'schedule' : 'webhook',
      actionMode: body?.actionMode === 'team_goal' ? 'team_goal' : 'message',
      targetAgent: typeof body?.targetAgent === 'string' ? body.targetAgent : undefined,
      promptTemplate: String(body?.promptTemplate || ''),
      intervalMinutes: typeof body?.intervalMinutes === 'number' ? body.intervalMinutes : undefined,
      maxCalls: typeof body?.maxCalls === 'number' ? body.maxCalls : undefined,
      allowWebhookExecution: body?.allowWebhookExecution === true,
      enabled: body?.enabled !== false,
    });
    return c.json(created, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.patch('/api/triggers/:id', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const trigger = triggerManager.updateTrigger(c.req.param('id'), {
      name: typeof body?.name === 'string' ? body.name : undefined,
      allowWebhookExecution: typeof body?.allowWebhookExecution === 'boolean' ? body.allowWebhookExecution : undefined,
      enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
      targetAgent: body?.targetAgent === null ? null : typeof body?.targetAgent === 'string' ? body.targetAgent : undefined,
      promptTemplate: typeof body?.promptTemplate === 'string' ? body.promptTemplate : undefined,
      intervalMinutes: typeof body?.intervalMinutes === 'number' ? body.intervalMinutes : undefined,
      maxCalls: body?.maxCalls === null ? null : typeof body?.maxCalls === 'number' ? body.maxCalls : undefined,
    });
    return c.json({ trigger });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.delete('/api/triggers/:id', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json({ ok: triggerManager.deleteTrigger(c.req.param('id')) });
});

app.post('/api/triggers/:id/run', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    const res = triggerManager.fireTrigger(c.req.param('id'), { source: 'manual', payload: body?.payload });
    if (res.budgetRunId) wakeTeamRunner();
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/triggers/webhook/:id', bodyLimit({ maxSize: 128 * 1024 }), async (c) => {
  const id = c.req.param('id');
  const auth = (c.req.header('authorization') || '').trim();
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  const provided = (c.req.header('x-trigger-secret') || bearer || c.req.query('secret') || '').trim();
  if (!triggerManager.verifyWebhookSecret(id, provided)) {
    return c.json({ error: 'Invalid webhook secret' }, 401);
  }
  try {
    const payload = await c.req.json().catch(() => ({}));
    const res = triggerManager.fireTrigger(id, { source: 'webhook', payload });
    if (res.budgetRunId) wakeTeamRunner();
    return c.json({ ok: true, messageId: res.messageId, budgetRunId: res.budgetRunId });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

const trustedDevices = new TrustedDeviceManager(workspaceStore.getStorage()?.dataDir);

function extractDeviceToken(c: { req: { header: (name: string) => string | undefined } }): string {
  const custom = (c.req.header('x-device-token') || '').trim();
  if (custom) return custom;
  const auth = (c.req.header('authorization') || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return '';
}

app.get('/api/devices/grants', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json({ publicExposureEnabled: false, grants: trustedDevices.listGrants() });
});

app.post('/api/devices/grants', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const created = trustedDevices.issueGrant({
      label: String(body?.label || ''),
      scope: body?.scope === 'approve' ? 'approve' : 'read_only',
      roomIds: Array.isArray(body?.roomIds) ? body.roomIds.map(String) : undefined,
      expiresInMs: typeof body?.expiresInMs === 'number' ? body.expiresInMs : undefined,
    });
    return c.json(created, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/devices/grants/:id/revoke', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json({ ok: trustedDevices.revokeGrant(c.req.param('id')) });
});

app.get('/api/devices/view', (c) => {
  try {
    return c.json(trustedDevices.getReadOnlyView(workspaceStore, extractDeviceToken(c)));
  } catch (err) {
    if (err instanceof DeviceAuthError) {
      return c.json({ error: err.message, code: err.code }, err.httpStatus as 401 | 403);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/devices/approvals', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const challenge = trustedDevices.issueApprovalChallenge(workspaceStore, {
      roomId: String(body?.roomId || ''),
      taskId: String(body?.taskId || ''),
      ttlMs: typeof body?.ttlMs === 'number' ? body.ttlMs : undefined,
    });
    return c.json({ challenge }, 201);
  } catch (err) {
    if (err instanceof DeviceAuthError) {
      return c.json({ error: err.message, code: err.code }, err.httpStatus as 409);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/devices/approvals/:approvalId', async (c) => {
  try {
    const body = await c.req.json();
    const decision = body?.decision === 'reject' ? 'reject' : 'approve';
    const res = trustedDevices.submitApproval(
      workspaceStore,
      extractDeviceToken(c),
      c.req.param('approvalId'),
      {
        decision,
        expectedRevision: typeof body?.expectedRevision === 'number' ? body.expectedRevision : undefined,
      },
    );
    return c.json(res);
  } catch (err) {
    if (err instanceof DeviceAuthError) {
      return c.json({ error: err.message, code: err.code }, err.httpStatus as 401 | 403 | 404 | 409 | 410);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/rooms/:roomId/long-tasks', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const runs = longTasksStore.listLongTasks(c.req.param('roomId')).map(run => ({
    ...run,
    teamSteps: run.teamSteps && Object.fromEntries(Object.entries(run.teamSteps).map(([token, step]) => {
      const attempt = workspaceStore.getTaskAttempt(step.attemptId);
      const state = ownsTeamAttempt(step.seatId, step.attemptId) ? 'live' :
        attempt?.externalCallDispatched === false ? 'not_sent' : 'unknown';
      return [token, { ...step, state }];
    })),
  }));
  return c.json({ runs });
});

app.post('/api/rooms/:roomId/long-tasks', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    if (body?.teamScope !== undefined && !['task', 'goal'].includes(body.teamScope))
      return c.json({ error: 'Invalid team scope' }, 400);
    if (body?.goalText !== undefined && (body.teamScope !== 'goal' || typeof body.goalText !== 'string'))
      return c.json({ error: 'Invalid goal' }, 400);
    const run = teamBudgets.create({
      teamScope: body?.teamScope,
      roomId: c.req.param('roomId'),
      taskId: typeof body?.taskId === 'string' ? body.taskId : undefined,
      title: String(body?.title || ''),
      maxCalls: typeof body?.maxCalls === 'number' ? body.maxCalls : undefined,
      maxDurationMs: typeof body?.maxDurationMs === 'number' ? body.maxDurationMs : undefined,
    }, body?.goalText);
    return c.json({ run }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/long-tasks/:id/authorize-step', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const { run, stepToken } = longTasksStore.authorizeAutomatedStep(c.req.param('id'));
    return c.json({ allowed: true, stepToken, run });
  } catch (err) {
    return c.json({ allowed: false, error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

app.post('/api/long-tasks/:id/checkpoint', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    if (body?.stepToken !== undefined && typeof body.stepToken !== 'string') {
      return c.json({ error: 'Invalid step token' }, 400);
    }
    const result = longTasksStore.commitCheckpoint(c.req.param('id'), {
      summary: String(body?.summary || ''),
      artifactRef: typeof body?.artifactRef === 'string' ? body.artifactRef : undefined,
      by: String(body?.by || 'Agent'),
      consumeCall: body?.consumeCall !== false,
      isHuman: body?.isHuman === true,
      stepToken: typeof body?.stepToken === 'string' ? body.stepToken : undefined,
    });
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

app.post('/api/long-tasks/:id/resolve-step', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const body = await c.req.json().catch(() => null);
  if (typeof body?.stepToken !== 'string' || !['called', 'unused'].includes(body?.decision)) {
    return c.json({ error: 'Expected stepToken and decision' }, 400);
  }
  try {
    teamBudgets.assertCanResolveStep(c.req.param('id'), body.stepToken, body.decision);
    return c.json(longTasksStore.resolveReservation(c.req.param('id'), body.stepToken, body.decision));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

app.post('/api/long-tasks/:id/pause', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    return c.json({ run: longTasksStore.pauseLongTask(c.req.param('id')) });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/long-tasks/:id/resume', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    const run = longTasksStore.resumeLongTask(c.req.param('id'), {
      newMaxCalls: typeof body?.newMaxCalls === 'number' ? body.newMaxCalls : undefined,
      newMaxDurationMs: typeof body?.newMaxDurationMs === 'number' ? body.newMaxDurationMs : undefined,
    });
    if (run.teamScope) wakeTeamRunner();
    return c.json({ run });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

app.post('/api/long-tasks/:id/takeover', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    return c.json({
      run: longTasksStore.takeoverLongTask(c.req.param('id'), {
        by: String(body?.by || 'Human'),
        note: typeof body?.note === 'string' ? body.note : undefined,
      }),
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

app.post('/api/long-tasks/:id/complete', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    teamBudgets.assertCanComplete(c.req.param('id'));
    return c.json({
      run: longTasksStore.completeLongTask(
        c.req.param('id'),
        typeof body?.summary === 'string' ? body.summary : undefined,
        String(body?.by || 'Human'),
      ),
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/rooms/:roomId/experiences', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const approvedOnly = c.req.query('approvedOnly') === '1';
  return c.json({ experiences: longTasksStore.listExperiences(c.req.param('roomId'), { approvedOnly }) });
});

app.post('/api/rooms/:roomId/experiences', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const exp = longTasksStore.proposeExperience({
      roomId: c.req.param('roomId'),
      title: String(body?.title || ''),
      content: String(body?.content || ''),
      proposedBy: String(body?.proposedBy || 'Agent'),
      sourceTaskId: typeof body?.sourceTaskId === 'string' ? body.sourceTaskId : undefined,
    });
    return c.json({ experience: exp }, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/experiences/:id/approve', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    return c.json({ experience: longTasksStore.approveExperience(c.req.param('id'), String(body?.reviewer || 'Human')) });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
  }
});

app.post('/api/experiences/:id/revoke', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    return c.json({
      experience: longTasksStore.revokeExperience(
        c.req.param('id'),
        String(body?.reviewer || 'Human'),
        typeof body?.reason === 'string' ? body.reason : undefined,
      ),
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
  }
});

app.delete('/api/experiences/:id', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  return c.json({ ok: longTasksStore.deleteExperience(c.req.param('id')) });
});

// Rooms
function validContactSettings(body: { mode?: string; leadName?: string }) {
  return body && typeof body === 'object' &&
    (body.mode === undefined || ['manual', 'roundtable', 'orchestrated', 'pipeline', 'hierarchy'].includes(body.mode)) &&
    (body.leadName === undefined || typeof body.leadName === 'string');
}
app.post('/api/rooms', async (c) => {
  const body = await c.req.json();
  if (!validContactSettings(body)) return c.json({ error: '管理架构或负责人无效。' }, 400);
  if (body.layout !== undefined) {
    if (!desktopOnly(c)) return c.json({error:'请从本机工作台创建团队'},403);
    try { return c.json(workspaceStore.createDraft(body,body.layout),201); }
    catch(e) { return c.json({error:e instanceof Error ? e.message : '创建团队失败'},400); }
  }
  const room = workspaceStore.createRoom(body);
  return c.json(room, 201);
});

app.patch('/api/rooms/:roomId', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  if (!validContactSettings(body)) return c.json({ error: '管理架构或负责人无效。' }, 400);
  if ('workspacePath' in body || 'workspacePaths' in body || 'cliPermission' in body) {
    if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端修改项目目录或 CLI 权限' }, 403);
  }
  if ('cliPermission' in body && !cliPermissionValues.has(body.cliPermission)) {
    return c.json({ error: '无效的项目 CLI 权限。' }, 400);
  }
  if ('leadAccountability' in body && typeof body.leadAccountability !== 'boolean') {
    return c.json({ error: '包工头负责制必须设为开启或关闭。' }, 400);
  }
  if ('chatGoal' in body && (!desktopOnly(c) || typeof body.chatGoal!=='string' || body.chatGoal.length>4000))
    return c.json({error:'请在本机设置 4000 字以内的目标'},400);
  if ('teamLimit' in body || 'teamApi' in body) {
    if (!desktopOnly(c)) return c.json({error:'仅本机可配置团队执行'},403);
    if (('teamLimit' in body && (!Number.isInteger(body.teamLimit) || body.teamLimit < 0 || body.teamLimit > 100))
      || ('teamApi' in body && typeof body.teamApi !== 'boolean')) return c.json({error:'团队执行参数无效'},400);
    if (body.teamLimit === 0) body.teamApi = false;
  }
  if ('cloudWork' in body) {
    if (!desktopOnly(c)) return c.json({ error: '仅本机可设置云端协作' }, 403);
    if (typeof body.cloudWork !== 'boolean' || (body.cloudWork && !workspaceStore.getRoom(roomId)?.workspacePath))
      return c.json({ error: '请先绑定项目文件夹' }, 400);
    if (!body.cloudWork) {
      for (const seat of workspaceStore.getSnapshot().agents)
        if (seat.roomId === roomId && ['muse', 'api-model'].includes(seat.clientType))
          abortSeatCliProcess(roomId, seat.id);
    }
  }
  const previousCliPermission = workspaceStore.getRoom(roomId)?.cliPermission ?? 'default';
  if(Object.keys(body).some(k=>!['name','description','leadName','workspacePath','workspacePaths','mode','paused','pinned','turnLock','autoTurnsUsed','cliPermission','cloudWork','teamLimit','teamApi','leadAccountability','enabledSkills','chatGoal'].includes(k))) return c.json({error:'不可直接修改项目标识或协作状态'},400);
  const branch=workspaceStore.getRoom(roomId)?.thread
  if(body.paused===false && (branch?.finishedAt||branch?.pausedByParent))return c.json({error:'请先重新打开分支'},400);
  const room = workspaceStore.updateRoom(roomId, body);
  if ((room.cliPermission ?? 'default') !== previousCliPermission) abortRoomCliProcesses(roomId);
  return c.json(room);
});

app.post('/api/rooms/reorder', async (c) => {
  const body = await c.req.json();
  const roomIds = Array.isArray(body?.roomIds) ? body.roomIds.map(String) : [];
  workspaceStore.reorderRooms(roomIds);
  return c.json({ ok: true });
});

app.delete('/api/rooms/:roomId', (c) => {
  const roomId = c.req.param('roomId');
  try {
    const ok = workspaceStore.deleteRoom(roomId);
    if(ok)abortRoomCliProcesses(roomId);
    return c.json({ ok });
  } catch (err) {
    return c.json({ error: String(err) }, 400);
  }
});

// Agents (UI seat creation defaults to 'offline' until real MCP client connects!)
app.post('/api/agents', async (c) => {
  const body = await c.req.json();
  if (typeof body?.name !== 'string' || !body.name.trim()) {
    return c.json({ error: '请输入队友名称。' }, 400);
  }
  if (body.wakeWebhookUrl && !desktopOnly(c)) {
    return c.json({ error: '仅限本机桌面端配置 Webhook' }, 403);
  }
  if (body.roomId && body.roomId !== '__pool__' && !workspaceStore.getRoom(body.roomId)) {
    return c.json({ error: '项目不存在，请重新选择。' }, 404);
  }
  if (body.localCli === true) {
    if (!body.roomId || !workspaceStore.getRoom(body.roomId)) {
      return c.json({ error: '请先选择项目。' }, 400);
    }
    if (!hasLocalCli(body.clientType)) {
      return c.json({ error: '未检测到可用的本机 CLI，请重新检测或通过 MCP 接入。' }, 409);
    }
  }
  const nameKey = (name: string) => name.trim().toLowerCase().replace(/^chatgpt\s*\/\s*codex$/, 'codex');
  const equivalentSeat = workspaceStore.getSnapshot().agents.find((seat) =>
    seat.roomId === body.roomId && seat.clientType === body.clientType && nameKey(seat.name) === nameKey(body.name)
  );
  if (equivalentSeat) return c.json(equivalentSeat);
  const agent = workspaceStore.registerAgent({
    ...body,
    initialStatus: body.initialStatus ?? 'offline',
  });
  return c.json(agent, 201);
});

app.patch('/api/agents/:agentId', async (c) => {
  const agentId = c.req.param('agentId');
  const body = await c.req.json();
  if (('wakeWebhookUrl' in body || 'cliPermission' in body) && !desktopOnly(c)) {
    return c.json({ error: '仅限本机桌面端修改成员权限或 Webhook' }, 403);
  }
  if ('cliPermission' in body && body.cliPermission !== null && !cliPermissionValues.has(body.cliPermission)) {
    return c.json({ error: '无效的成员 CLI 权限。' }, 400);
  }
  const previousCliPermission = 'cliPermission' in body
    ? workspaceStore.getSnapshot().agents.find((agent) => agent.id === agentId)?.cliPermission ?? null
    : null;
  let renamed;
  if (typeof body?.name === 'string') {
    try {
      renamed = workspaceStore.renameEmployee(agentId, body.name, body.employee === true);
    } catch (e) {
      return c.json({error: e instanceof Error ? e.message : '改名失败'},409);
    }
  }
  const agent = renamed && Object.keys(body).every(k=>k==='name'||k==='employee')
    ? renamed : workspaceStore.updateAgent(agentId, body);
  if (typeof body?.name === 'string' && body.name.trim() && agent.clientType === 'muse' && agent.providerId) {
    updateMuseCloudAccountStatus(agent.providerId, { name: body.name.trim() });
  }
  if ('cliPermission' in body && (agent.cliPermission ?? null) !== previousCliPermission) {
    abortSeatCliProcess(agent.roomId, agent.id);
  }
  return c.json(agent);
});

app.delete('/api/agents/:agentId', (c) => {
  const agentId = c.req.param('agentId');
  const permanent = c.req.query('permanent') === '1';
  return c.json({ ok: workspaceStore.removeAgent(agentId, permanent) });
});

app.get('/api/inbox/:agentName', (c) => {
  const agentName = decodeURIComponent(c.req.param('agentName'));
  const roomId = c.req.query('roomId') || undefined;
  return c.json(workspaceStore.checkAgentInbox(agentName, roomId));
});

let cachedAgyModels: { at: number; models: { id: string; label: string }[] } | null = null;

app.get('/api/agy/models', async (c) => {
  const force = c.req.query('force') === '1';
  if (!force && cachedAgyModels && Date.now() - cachedAgyModels.at < 5 * 60 * 1000) {
    return c.json({ ok: true, models: cachedAgyModels.models });
  }
  const agyBin = detectInstalledClis().agy;
  if (!agyBin) return c.json({ ok: false, models: [] });
  try {
    const { stdout, stderr } = await execFileAsync(agyBin, ['models'], {
      timeout: 15_000,
      env: buildChildEnv({}, agyBin),
      shell: needsWindowsShell(agyBin),
    });
    const clean = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '\n');
    const models: { id: string; label: string }[] = [];
    for (const line of clean.split('\n')) {
      const m = line.trim().match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/);
      if (m) {
        models.push({ id: m[1].trim(), label: m[2].trim() });
      }
    }
    cachedAgyModels = { at: Date.now(), models };
    return c.json({ ok: true, models });
  } catch (err) {
    return c.json({ ok: false, models: cachedAgyModels?.models ?? [], error: String(err) });
  }
});

app.get('/api/codex/models', (c) => {
  const home = homedir();
  const cacheFile = path.join(home, '.codex', 'models_cache.json');
  const configFile = path.join(home, '.codex', 'config.toml');
  let defaultModel = '';
  try {
    if (fs.existsSync(configFile)) {
      const cfg = fs.readFileSync(configFile, 'utf8');
      const m = cfg.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (m) defaultModel = m[1];
    }
  } catch {
    // ignore
  }
  try {
    if (!fs.existsSync(cacheFile)) {
      return c.json({ ok: false, defaultModel, models: [] });
    }
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const list = Array.isArray(raw?.models) ? raw.models : [];
    const models = list
      .filter((m: any) => m && (m.visibility === 'list' || m.slug === defaultModel))
      .map((m: any) => ({
        id: String(m.slug || m.id),
        label: String(m.display_name || m.name || m.slug || m.id),
      }));
    return c.json({ ok: true, defaultModel, models });
  } catch (err) {
    return c.json({ ok: false, defaultModel, models: [], error: String(err) });
  }
});

app.get('/api/grok/models', (c) => {
  const home = homedir();
  const cacheFile = path.join(home, '.grok', 'models_cache.json');
  const configFile = path.join(home, '.grok', 'config.toml');
  let defaultModel = '';
  try {
    if (fs.existsSync(configFile)) {
      const cfg = fs.readFileSync(configFile, 'utf8');
      const m = cfg.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (m) defaultModel = m[1];
    }
  } catch {
    // ignore
  }
  try {
    if (!fs.existsSync(cacheFile)) {
      return c.json({ ok: false, defaultModel, models: [] });
    }
    const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    const entries = raw?.models && typeof raw.models === 'object' ? Object.values(raw.models) : [];
    const models = (entries as any[])
      .map((entry) => entry?.info ?? entry)
      .filter((m) => m && m.id && !m.hidden)
      .map((m) => ({
        id: String(m.id),
        label: String(m.name || m.id),
      }));
    return c.json({ ok: true, defaultModel, models });
  } catch (err) {
    return c.json({ ok: false, defaultModel, models: [], error: String(err) });
  }
});

app.post('/api/agents/:agentId/test-webhook', async (c) => {
  if (!desktopOnly(c)) return c.json({ ok: false, error: '仅限本机桌面端测试 Webhook' }, 403);
  const agentId = c.req.param('agentId');
  const snap = workspaceStore.getSnapshot();
  const agent = snap.agents.find((a) => a.id === agentId);
  if (!agent) return c.json({ ok: false, error: 'Agent 不存在' }, 404);
  const room = workspaceStore.getRoom(agent.roomId);
  if (!room) return c.json({ ok: false, error: 'Room 不存在' }, 404);
  const fakeMsg = {
    id: 'test',
    seq: room.seqCounter,
    roomId: room.id,
    senderName: 'Human',
    senderType: 'human' as const,
    content: `@${agent.name} 这是一条 Webhook 唤醒测试消息`,
    mentions: [agent.name],
    messageType: 'chat' as const,
    createdAt: Date.now(),
  };
  const res = await triggerWebhookWake(room, agent, fakeMsg);
  return c.json(res, res.ok ? 200 : 400);
});

// Messages
app.post('/api/rooms/:roomId/messages', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  if (body.chatGoal !== undefined && !desktopOnly(c)) return c.json({ error: '仅本机可设置对话目标' },403);
  let offline: string[] = [];
  try {
    const commandId = typeof body.commandId === 'string'
      ? body.commandId
      : c.req.header('x-command-id') || c.req.header('idempotency-key') || undefined;
    const senderName = body.senderName ?? 'Human';
    const mirroredContent = typeof body.content === 'string'
      ? await mirrorMuseSandboxMediaInContent(roomId, senderName, body.content).catch(() => body.content)
      : body.content;
    const msg = workspaceStore.sendMessage({
      roomId,
      senderName,
      senderType: body.senderType ?? 'human',
      content: mirroredContent,
      messageType: body.messageType ?? 'chat',
      tags: body.tags,
      payload: body.payload,
      whisperTo: body.whisperTo,
      whisperSeatId: body.whisperSeatId,
      replyToId: body.replyToId,
      replyToSeq: body.replyToSeq,
      clientType: body.clientType,
      commandId,
      chatGoal: body.chatGoal,
      confirmOffline: body.queueOffline === false ? (targets) => {
        const clis = detectInstalledClis();
        offline = targets.filter((agent) => agent.status === 'offline' &&
          !agent.wakeWebhookUrl && !hasLocalCli(agent.clientType, clis)).map((agent) => agent.name);
        if (offline.length) throw new Error('队友离线');
      } : undefined,
    });
    return c.json(msg, 201);
  } catch (err) {
    if (err instanceof CommandConflictError) {
      return c.json({ error: err.message, code: err.code }, 409);
    }
    if (offline.length) return c.json({ offline }, 409);
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 400);
  }
});

app.post('/api/rooms/:roomId/reviews/:messageId/summarize', (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅本机可提前汇总' }, 403);
  try {
    const id = workspaceStore.summarizeReview(c.req.param('roomId'), c.req.param('messageId'));
    return c.json({ id });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

app.post('/api/rooms/:roomId/wake-failures/:failureId/retry', (c) => {
  try {
    retryMessageWake(c.req.param('roomId'), c.req.param('failureId'));
    return c.json({ ok: true }, 202);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 409);
  }
});

app.get('/api/providers', (c) => {
  return c.json({
    presets: PROVIDER_PRESETS,
    providers: listPublicProviders(),
  });
});

app.post('/api/providers', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端管理模型配置' }, 403);
  try {
    const body = await c.req.json();
    const saved = upsertProvider({
      id: typeof body?.id === 'string' ? body.id : undefined,
      presetId: String(body?.presetId || 'custom'),
      name: String(body?.name || ''),
      baseUrl: String(body?.baseUrl || ''),
      apiKey: typeof body?.apiKey === 'string' ? body.apiKey : undefined,
      model: String(body?.model || ''),
    });
    return c.json({ ok: true, provider: saved });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '保存失败' }, 400);
  }
});

app.delete('/api/providers/:id', (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端管理模型配置' }, 403);
  const ok = deleteProvider(c.req.param('id'));
  if (!ok) return c.json({ error: '配置不存在' }, 404);
  return c.json({ ok: true });
});

app.post('/api/providers/test', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端测试模型' }, 403);
  try {
    const body = await c.req.json();
    const res = await testOpenAICompat({
      id: typeof body?.id === 'string' ? body.id : undefined,
      baseUrl: String(body?.baseUrl || ''),
      apiKey: typeof body?.apiKey === 'string' ? body.apiKey : undefined,
      model: String(body?.model || ''),
    });
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '连通性测试失败' }, 400);
  }
});

// Ensure each Muse Cloud account appears as an editable employee under My Employees (__pool__)
function syncMuseCloudEmployee(account: { id: string; name: string; enabled: boolean }): void {
  const allSeats = workspaceStore.getSnapshot().agents;
  const linked = allSeats.filter((a) => a.clientType === 'muse' && a.providerId === account.id);
  if (linked.length === 0) {
    workspaceStore.registerAgent({
      name: account.name,
      clientType: 'muse',
      role: 'Meta Muse 云端助手',
      skills: ['Muse Cloud'],
      roomId: '__pool__',
      providerId: account.id,
      initialStatus: account.enabled ? 'online' : 'offline',
    });
    return;
  }
  if (linked.some(seat => seat.name !== account.name))
    workspaceStore.renameEmployee(linked[0].id, account.name, true);
  for (const seat of linked) {
    const patch: Record<string, unknown> = {};

    if (seat.roomId === '__pool__') {
      const desired = account.enabled ? 'online' : 'offline';
      if (seat.status !== desired) patch.status = desired;
    }
    if (Object.keys(patch).length > 0) {
      workspaceStore.updateAgent(seat.id, patch);
    }
  }
}

// Sync any previously saved Muse Cloud accounts into the employee roster on Hub startup
for (const acc of listPublicMuseCloudAccounts()) {
  try {
    syncMuseCloudEmployee(acc);
  } catch {
    // ignore startup sync errors
  }
}

// Ensure each isolated Gemini CLI Google account appears as an editable employee under My Employees (__pool__)
function syncGeminiAccountEmployee(account: {
  id: string;
  name: string;
  enabled: boolean;
  authenticated: boolean;
  model?: string;
}): void {
  const allSeats = workspaceStore.getSnapshot().agents;
  const linked = allSeats.filter((a) => a.clientType === 'gemini-cli' && a.providerId === account.id);
  const desiredStatus = account.enabled && account.authenticated ? 'online' : 'offline';
  if (linked.length === 0) {
    workspaceStore.registerAgent({
      name: account.name,
      clientType: 'gemini-cli',
      role: 'Google Gemini 独立账号',
      skills: ['Gemini CLI'],
      roomId: '__pool__',
      providerId: account.id,
      preferredModel: account.model,
      initialStatus: desiredStatus,
    });
    return;
  }
  if (linked.some((seat) => seat.name !== account.name)) {
    workspaceStore.renameEmployee(linked[0]!.id, account.name, true);
  }
  for (const seat of linked) {
    const patch: Record<string, unknown> = {};
    if (seat.roomId === '__pool__' && seat.status !== desiredStatus) {
      patch.status = desiredStatus;
    }
    if (account.model !== undefined && seat.preferredModel !== account.model) {
      patch.preferredModel = account.model;
    }
    if (Object.keys(patch).length > 0) {
      workspaceStore.updateAgent(seat.id, patch);
    }
  }
}

for (const acc of listPublicGeminiAccounts()) {
  try {
    syncGeminiAccountEmployee(acc);
  } catch {
    // ignore startup sync errors
  }
}

app.get('/api/gemini-accounts', (c) => {
  c.header('Cache-Control', 'no-store');
  const cliPath = getGeminiBinaryPath();
  const accounts = listPublicGeminiAccounts();
  for (const acc of accounts) {
    try {
      syncGeminiAccountEmployee(acc);
    } catch {
      // ignore sync errors on read
    }
  }
  return c.json({
    cliInstalled: Boolean(cliPath),
    cliPath,
    accounts,
  });
});

app.post('/api/gemini-accounts', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端管理 Gemini 多账号' }, 403);
  try {
    const body = await c.req.json();
    const account = upsertGeminiAccount({
      id: typeof body?.id === 'string' ? body.id : undefined,
      name: typeof body?.name === 'string' ? body.name : undefined,
      model: typeof body?.model === 'string' ? body.model : undefined,
      enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
    });
    syncGeminiAccountEmployee(account);
    return c.json({ ok: true, account });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '保存失败' }, 400);
  }
});

app.patch('/api/gemini-accounts/:id', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端管理 Gemini 多账号' }, 403);
  try {
    const id = c.req.param('id');
    const body = await c.req.json();
    const existing = listPublicGeminiAccounts().find((a) => a.id === id);
    if (!existing) return c.json({ error: '账号不存在' }, 404);
    const nextName = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : existing.name;
    const nextEnabled = typeof body?.enabled === 'boolean' ? body.enabled : existing.enabled;
    const nextModel = typeof body?.model === 'string' ? body.model.trim() || undefined : existing.model;
    // Sync employee rename BEFORE mutating JSON store so name collisions never leave state desynced.
    syncGeminiAccountEmployee({
      id: existing.id,
      name: nextName,
      enabled: nextEnabled,
      authenticated: existing.authenticated,
      model: nextModel,
    });
    const updated = updateGeminiAccountStatus(id, {
      name: typeof body?.name === 'string' ? body.name : undefined,
      model: typeof body?.model === 'string' ? body.model : undefined,
      enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
    });
    if (!updated) return c.json({ error: '账号不存在' }, 404);
    return c.json({ ok: true, account: updated });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '更新失败' }, 400);
  }
});

app.delete('/api/gemini-accounts/:id', (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端管理 Gemini 多账号' }, 403);
  const id = c.req.param('id');
  const ok = deleteGeminiAccount(id);
  if (!ok) return c.json({ error: '账号不存在' }, 404);
  for (const seat of workspaceStore.getSnapshot().agents) {
    if (seat.clientType === 'gemini-cli' && seat.providerId === id && seat.roomId === '__pool__') {
      workspaceStore.removeAgent(seat.id, true);
    }
  }
  return c.json({ ok: true });
});

app.post('/api/gemini-accounts/:id/login', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端登录 Gemini 账号' }, 403);
  try {
    const res = await openGeminiAccountLogin(c.req.param('id'));
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '打开登录终端失败' }, 400);
  }
});

app.post('/api/gemini-accounts/:id/test', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端测试 Gemini 账号' }, 403);
  const result = await testGeminiAccount(c.req.param('id'));
  if (result.account) {
    try {
      syncGeminiAccountEmployee(result.account);
    } catch {
      // ignore non-fatal seat sync collision during connectivity test
    }
  }
  return c.json(result, result.ok ? 200 : 400);
});
function syncMuseAccountNameFromApp(accountId: string, rawAppName?: string): boolean {
  const appName = rawAppName?.trim();
  if (!appName) return false;
  const account = getMuseCloudAccountById(accountId);
  if (!account) return false;
  const lower = appName.toLowerCase();
  if (
    listPublicMuseCloudAccounts().some(
      (other) => other.id !== account.id && other.name.trim().toLowerCase() === lower,
    )
  ) {
    return false;
  }
  const seats = workspaceStore
    .getSnapshot()
    .agents.filter((a) => a.clientType === 'muse' && a.providerId === account.id);
  if (account.name === appName && seats.every((s) => s.name === appName)) {
    return false;
  }
  try {
    syncMuseCloudEmployee({ id: account.id, name: appName, enabled: account.enabled });
  } catch {
    return false;
  }
  updateMuseCloudAccountStatus(account.id, { name: appName });
  return true;
}

onMuseIdentityName((accountId, appName) => {
  syncMuseAccountNameFromApp(accountId, appName);
});
onApprovalPolicyChange(syncGlobalMuseApprovalWatchers);
syncGlobalMuseApprovalWatchers();

// Meta Muse Cloud Direct (outbound Noise_XX + HTTPS control plane, zero tunnel/MCP required)
app.get('/api/rooms/:roomId/muse-approvals', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const room = workspaceStore.getRoom(c.req.param('roomId'));
  if (!room) return c.json({ error: 'room' }, 404);
  c.header('Cache-Control', 'no-store');
  return c.json(approvalView(room.id));
});
app.post('/api/rooms/:roomId/muse-approvals', async (c) => {
  if (!desktopOnly(c) || !c.req.header('content-type')?.startsWith('application/json'))
    return c.json({ error: 'local_only' }, 403);
  const room = workspaceStore.getRoom(c.req.param('roomId'));
  if (!room) return c.json({ error: 'room' }, 404);
  try {
    const body = await c.req.json();
    if (body.op === 'member' && !workspaceStore.getSnapshot().agents.some(a =>
      a.roomId === room.id && a.clientType === 'muse' && a.id === body.seat))
      return c.json({ error: 'member' }, 409);
    return c.json(await approvalAction(room.id, body));
  } catch (e) {
    const code = e instanceof Error ? e.message : '';
    return c.json({ error: ['manual_only','expired','stale','attempted','unconfirmed','mode'].includes(code)
      ? code : 'invalid_or_stale' }, 409);
  }
});

app.get('/api/muse-cloud/accounts', (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json({ accounts: listPublicMuseCloudAccounts() });
});

app.post('/api/muse-cloud/accounts', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端管理 Muse 云端直连配置' }, 403);
  try {
    const body = await c.req.json();
    const account = upsertMuseCloudAccount({
      id: typeof body?.id === 'string' ? body.id : undefined,
      name: String(body?.name || ''),
      cookieInput: typeof body?.cookieInput === 'string' ? body.cookieInput : undefined,
      enabled: typeof body?.enabled === 'boolean' ? body.enabled : undefined,
    });
    syncMuseCloudEmployee(account);
    syncGlobalMuseApprovalWatchers();
    scheduleMuseRemoteSync();
    return c.json({ ok: true, account });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '保存失败' }, 400);
  }
});

app.patch('/api/muse-cloud/accounts/:id', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端管理 Muse 云端直连配置' }, 403);
  try {
    const id = c.req.param('id');
    const body = await c.req.json();
    const existing = getMuseCloudAccountById(id);
    if (!existing) return c.json({ error: '账号不存在' }, 404);
    const patch: { name?: string; enabled?: boolean } = {};
    if (typeof body?.name === 'string') patch.name = body.name;
    if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled;
    const nextName = patch.name?.trim() || existing.name;
    const nextEnabled = patch.enabled ?? existing.enabled;
    // Validate & apply employee rename first so collisions don't desync JSON and workspace seats.
    syncMuseCloudEmployee({ id: existing.id, name: nextName, enabled: nextEnabled });
    const updated = updateMuseCloudAccountStatus(id, patch);
    if (!updated) return c.json({ error: '账号不存在' }, 404);
    syncGlobalMuseApprovalWatchers();
    scheduleMuseRemoteSync();
    return c.json({ ok: true, account: updated });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '更新失败' }, 400);
  }
});

app.delete('/api/muse-cloud/accounts/:id', (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端管理 Muse 云端直连配置' }, 403);
  const id = c.req.param('id');
  const ok = deleteMuseCloudAccount(id);
  if (!ok) return c.json({ error: '账号不存在' }, 404);
  for (const seat of workspaceStore.getSnapshot().agents) {
    if (seat.clientType === 'muse' && seat.providerId === id && seat.roomId === '__pool__') {
      workspaceStore.removeAgent(seat.id, true);
    }
  }
  syncGlobalMuseApprovalWatchers();
  scheduleMuseRemoteSync();
  return c.json({ ok: true });
});

app.post('/api/muse-cloud/accounts/:id/test', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端测试 Muse 云端直连' }, 403);
  const account = getMuseCloudAccountById(c.req.param('id'));
  if (!account) return c.json({ error: '账号不存在' }, 404);
  const result = await testMuseCloudConnection(account);
  let updated = updateMuseCloudAccountStatus(account.id, {
    viewerId: result.viewerId ?? account.viewerId,
    vmName: result.vmName ?? account.vmName,
    lastTestedAt: Date.now(),
    lastError: result.ok ? undefined : result.error,
  });
  if (result.ok && result.agentName && syncMuseAccountNameFromApp(account.id, result.agentName)) {
    updated = listPublicMuseCloudAccounts().find((a) => a.id === account.id) ?? updated;
  } else if (updated) {
    try {
      syncMuseCloudEmployee(updated);
    } catch {
      // ignore non-fatal seat sync collision during test
    }
  }
  return c.json({ ...result, account: updated }, result.ok ? 200 : 400);
});

app.post('/api/muse-cloud/accounts/:id/quota', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端刷新 Muse 额度' }, 403);
  const account = getMuseCloudAccountById(c.req.param('id'));
  if (!account) return c.json({ error: '账号不存在' }, 404);
  const result = await fetchMuseCloudQuota(account);
  const updated = updateMuseCloudAccountStatus(account.id, {
    quota: result.ok && result.quota
      ? result.quota
      : {
          ...(account.quota ?? { percentUsed: 0, percentRemaining: 100 }),
          fetchedAt: Date.now(),
          error: result.error || '刷新失败',
        },
  });
  return c.json({ ...result, account: updated }, result.ok ? 200 : 400);
});

app.post('/api/muse-cloud/quota/refresh', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端刷新 Muse 额度' }, 403);
  const enabled = listEnabledMuseCloudAccounts();
  await Promise.all(
    enabled.map(async (account) => {
      const result = await fetchMuseCloudQuota(account);
      updateMuseCloudAccountStatus(account.id, {
        quota: result.ok && result.quota
          ? result.quota
          : {
              ...(account.quota ?? { percentUsed: 0, percentRemaining: 100 }),
              fetchedAt: Date.now(),
              error: result.error || '刷新失败',
            },
      });
    }),
  );
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, accounts: listPublicMuseCloudAccounts() });
});

app.post('/api/muse-cloud/names/sync', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端同步 Muse 名称' }, 403);
  const enabled = listEnabledMuseCloudAccounts();
  const synced: Array<{ id: string; from: string; to: string }> = [];
  await Promise.all(
    enabled.map(async (account) => {
      const res = await fetchMuseCloudIdentityName(account);
      if (res.ok && res.agentName && syncMuseAccountNameFromApp(account.id, res.agentName)) {
        synced.push({ id: account.id, from: account.name, to: res.agentName });
      }
    }),
  );
  c.header('Cache-Control', 'no-store');
  return c.json({ ok: true, synced, accounts: listPublicMuseCloudAccounts() });
});

app.post('/api/muse-cloud/peers/inspect', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端查看 Muse 互联状态' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    const accountIds = Array.isArray(body?.accountIds)
      ? body.accountIds.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;
    const topology: MusePeerTopology = body?.topology === 'star' ? 'star' : 'mesh';
    const hubAccountId =
      typeof body?.hubAccountId === 'string' && body.hubAccountId.trim()
        ? body.hubAccountId.trim()
        : undefined;
    const result = await inspectMusePeerMesh({
      accountIds,
      topology,
      hubAccountId,
    });
    for (const acc of result.accounts) {
      if (acc.agentName && syncMuseAccountNameFromApp(acc.accountId, acc.agentName)) {
        acc.name = acc.agentName;
      }
    }
    c.header('Cache-Control', 'no-store');
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '检查互联状态失败' }, 400);
  }
});

app.post('/api/muse-cloud/peers/mesh', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端执行 Muse 全员互联' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    const accountIds = Array.isArray(body?.accountIds)
      ? body.accountIds.filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
      : undefined;
    const topology: MusePeerTopology = body?.topology === 'star' ? 'star' : 'mesh';
    const hubAccountId =
      typeof body?.hubAccountId === 'string' && body.hubAccountId.trim()
        ? body.hubAccountId.trim()
        : undefined;
    const result = await connectMusePeerMesh({
      accountIds,
      topology,
      hubAccountId,
    });
    for (const acc of result.accounts) {
      if (acc.agentName && syncMuseAccountNameFromApp(acc.accountId, acc.agentName)) {
        acc.name = acc.agentName;
      }
    }
    c.header('Cache-Control', 'no-store');
    return c.json(result);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '全员互联执行失败' }, 400);
  }
});

app.get('/api/muse-cloud/remote-sync', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  c.header('Cache-Control', 'no-store');
  return c.json({ config: getMuseRemoteSyncConfig() });
});

app.post('/api/muse-cloud/remote-sync', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  try {
    const body = await c.req.json();
    const target = String(body?.target || '').trim();
    if (!target) return c.json({ error: 'target 不能为空' }, 400);
    const saved = saveMuseRemoteSyncConfig({
      enabled: body?.enabled !== false,
      target,
      sshPort: Number(body?.sshPort) || 22,
      remoteDir: String(body?.remoteDir || '~/muse-approval-daemon').trim(),
      identityFile: typeof body?.identityFile === 'string' && body.identityFile.trim() ? body.identityFile.trim() : undefined,
      syncRules: Boolean(body?.syncRules),
    });
    return c.json({ ok: true, config: saved });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '保存失败' }, 400);
  }
});

app.post('/api/muse-cloud/remote-sync/trigger', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'local_only' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const res = await runMuseRemoteSyncNow({ includeRules: Boolean(body?.includeRules) });
  return c.json({ ...res, config: getMuseRemoteSyncConfig() }, res.ok ? 200 : 400);
});

// Validate browser cookies from the native login window first, then persist only on success
// (or on explicit allowUnverified save when /api/auth/check already confirmed the session).
app.post('/api/muse-cloud/accounts/import-and-test', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端导入 Muse 登录态' }, 403);
  try {
    const body = await c.req.json();
    const rawCookie = String(body?.cookieInput || '').trim();
    const explicitId = typeof body?.id === 'string' && body.id.trim() ? body.id.trim() : undefined;
    const requestedName = typeof body?.name === 'string' ? body.name.trim() : '';
    const allowUnverified = Boolean(body?.allowUnverified);
    if (!rawCookie) return c.json({ ok: false, error: '未收到 Cookie' }, 400);
    const parsedCookieHeader = parseMuseCookieInput(rawCookie).cookieHeader;
    if (!parsedCookieHeader) return c.json({ ok: false, error: '无法解析有效 Cookie 格式' }, 400);
    await syncSystemProxy(undefined, { force: true });
    const testRes = await testMuseCloudConnection({ cookieHeader: parsedCookieHeader });
    if (!testRes.ok) {
      if (allowUnverified && testRes.authVerified) {
        const targetExisting =
          (explicitId ? getMuseCloudAccountById(explicitId) : null) ??
          findMuseCloudAccountByViewerId(testRes.viewerId);
        const finalName = targetExisting
          ? requestedName || targetExisting.name
          : nextMuseCloudAccountName(requestedName);
        const saved = upsertMuseCloudAccount({
          id: targetExisting?.id,
          name: finalName,
          cookieInput: rawCookie,
          enabled: true,
        });
        const updated = updateMuseCloudAccountStatus(saved.id, {
          viewerId: testRes.viewerId,
          vmName: testRes.vmName,
          lastError: testRes.error,
          enabled: true,
        });
        const finalAcc = updated ?? saved;
        syncMuseCloudEmployee(finalAcc);
        syncGlobalMuseApprovalWatchers();
        scheduleMuseRemoteSync();
        return c.json({
          ok: true,
          savedUnverified: true,
          authVerified: true,
          viewerId: testRes.viewerId,
          vmName: testRes.vmName,
          warning: testRes.error,
          account: finalAcc,
        });
      }
      return c.json(
        {
          ok: false,
          authVerified: Boolean(testRes.authVerified),
          networkError: Boolean(testRes.networkError),
          error: testRes.error || '登录态尚未就绪',
        },
        400,
      );
    }
    const targetExisting =
      (explicitId ? getMuseCloudAccountById(explicitId) : null) ??
      findMuseCloudAccountByViewerId(testRes.viewerId);
    const appName = testRes.agentName?.trim();
    const appNameAvailable = Boolean(
      appName &&
        !listPublicMuseCloudAccounts().some(
          (a) => a.id !== targetExisting?.id && a.name.trim().toLowerCase() === appName.toLowerCase(),
        ),
    );
    const finalName = appNameAvailable
      ? appName!
      : targetExisting
        ? requestedName || targetExisting.name
        : nextMuseCloudAccountName(requestedName);
    const saved = upsertMuseCloudAccount({
      id: targetExisting?.id,
      name: finalName,
      cookieInput: rawCookie,
      enabled: true,
    });
    const updated = updateMuseCloudAccountStatus(saved.id, {
      viewerId: testRes.viewerId,
      vmName: testRes.vmName,
      lastTestedAt: Date.now(),
      lastError: undefined,
      enabled: true,
    });
    const finalAcc = updated ?? saved;
    syncMuseCloudEmployee(finalAcc);
    syncGlobalMuseApprovalWatchers();
    scheduleMuseRemoteSync();
    return c.json({ ...testRes, account: finalAcc });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : '导入失败' }, 400);
  }
});

app.post('/api/muse-cloud/login-window', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端打开登录窗口' }, 403);
  const body = await c.req.json().catch(() => ({}));
  const explicitId = typeof body?.id === 'string' && body.id.trim() ? body.id.trim() : undefined;
  const existing = explicitId ? getMuseCloudAccountById(explicitId) : null;
  const requestedName = typeof body?.name === 'string' ? body.name.trim() : '';
  const name = existing ? (requestedName || existing.name) : nextMuseCloudAccountName(requestedName);
  const bridged = await callDesktopBridge<{ ok?: boolean; error?: string }>('/muse-login', {
    port: PORT,
    name,
    id: existing?.id,
  });
  if (bridged) {
    if (!bridged.ok) return c.json({ error: bridged.error || '打开登录窗口失败' }, 500);
    return c.json({ ok: true, launched: true, name });
  }
  if (process.platform !== 'darwin') {
    return c.json({ error: '当前环境不支持弹窗登录，请使用手动粘贴 Cookie' }, 400);
  }
  const binCandidates = [
    process.env.TYNK_MUSE_LOGIN_BIN?.trim(),
    path.join(WORKSPACE_ROOT, 'desktop', 'dist', 'muse-login'),
  ].filter((p): p is string => Boolean(p));
  const binPath = binCandidates.find((p) => fs.existsSync(p));
  if (!binPath) {
    return c.json({ error: '未找到登录窗口组件，请重新编译 desktop/muse-login' }, 500);
  }
  const args = ['--port', String(PORT), '--name', name];
  if (existing) args.push('--id', existing.id);
  const child = spawn(binPath, args, {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return c.json({ ok: true, launched: true, name });
});

app.get('/api/setup/status', (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端查看环境状态' }, 403);
  return c.json(inspectSetupEnvironment());
});

app.post('/api/setup/mcp', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端修改 MCP 配置' }, 403);
  try {
    const body = await c.req.json();
    const clientId = String(body?.clientId || '') as SetupClientId;
    const action = body?.action === 'remove' ? 'remove' : 'install';
    return c.json(configureClientMcp(clientId, action));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '写入配置失败' }, 400);
  }
});

app.post('/api/setup/terminal', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端唤起终端' }, 403);
  try {
    const body = await c.req.json();
    const clientId = String(body?.clientId || '') as SetupClientId;
    const kind = body?.kind === 'login' ? 'login' : 'install';
    return c.json(await openTerminalSetupCommand(clientId, kind));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '打开终端失败' }, 400);
  }
});

app.get('/api/tunnel/status', async (c) => {
  return c.json(await getTunnelStatus(ACCESS_TOKEN));
});

app.post('/api/tunnel/install-cloudflared', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端安装隧道工具' }, 403);
  try {
    const res = await installCloudflaredBinary();
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '安装失败' }, 400);
  }
});

app.post('/api/tunnel/start', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端开启公网穿透' }, 403);
  try {
    const body = await c.req.json().catch(() => ({}));
    const mode = body?.mode === 'tailscale' ? 'tailscale' : 'cloudflare';
    if (mode === 'tailscale') {
      await startTailscaleFunnel(PORT);
    } else {
      await startCloudflareTunnel(PORT);
    }
    return c.json(await getTunnelStatus(ACCESS_TOKEN));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '开启公网穿透失败' }, 400);
  }
});

app.post('/api/tunnel/stop', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端关闭公网穿透' }, 403);
  try {
    await stopAllTunnels();
    return c.json(await getTunnelStatus(ACCESS_TOKEN));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '关闭公网穿透失败' }, 400);
  }
});

// Local Skill Scanner & Tynk Skill Library (~/.tynk/skills)
app.get('/api/skills', (c) => {
  const roomId = c.req.query('roomId') || '';
  const fresh = c.req.query('refresh') === '1';
  const room = roomId ? workspaceStore.getRoom(roomId) : undefined;
  return c.json(scanLocalSkills({ workspacePath: room?.workspacePath, fresh }));
});

app.get('/api/skills/:id/content', (c) => {
  const id = c.req.param('id');
  const roomId = c.req.query('roomId') || '';
  const room = roomId ? workspaceStore.getRoom(roomId) : undefined;
  const detail = readSkillDetail(id, room?.workspacePath);
  if (!detail) return c.json({ error: 'Skill not found' }, 404);
  return c.json(detail);
});

app.post('/api/skills', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'Desktop only' }, 403);
  try {
    const body = await c.req.json();
    const skill = saveTynkSkill({
      id: String(body?.id || ''),
      name: typeof body?.name === 'string' ? body.name : undefined,
      description: typeof body?.description === 'string' ? body.description : undefined,
      content: String(body?.content || ''),
    });
    return c.json({ ok: true, skill });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to save skill' }, 400);
  }
});

app.delete('/api/skills/:id', (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'Desktop only' }, 403);
  const ok = deleteTynkSkill(c.req.param('id'));
  if (!ok) return c.json({ error: 'Skill not found or not editable' }, 404);
  return c.json({ ok: true });
});

app.post('/api/skills/import-folder', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'Desktop only' }, 403);
  try {
    const body = await c.req.json();
    const skill = importSkillFolderToTynk(String(body?.folderPath || ''));
    return c.json({ ok: true, skill });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to import skill folder' }, 400);
  }
});

app.post('/api/skills/roots', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'Desktop only' }, 403);
  try {
    const body = await c.req.json();
    const extraRoots = addExtraSkillRoot(String(body?.folderPath || ''));
    return c.json({ ok: true, extraRoots });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to add scan folder' }, 400);
  }
});

app.delete('/api/skills/roots', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: 'Desktop only' }, 403);
  try {
    const body = await c.req.json();
    const extraRoots = removeExtraSkillRoot(String(body?.folderPath || ''));
    return c.json({ ok: true, extraRoots });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : 'Failed to remove scan folder' }, 400);
  }
});

app.post('/api/rooms/:roomId/abort', async (c) => {
  const roomId = c.req.param('roomId');
  const room = workspaceStore.getRoom(roomId);
  if (!room) return c.json({ error: '项目不存在' }, 404);
  const body = await c.req.json().catch(() => ({}));
  const agentId = typeof body?.agentId === 'string' ? body.agentId : '';
  if (agentId) {
    abortSeatCliProcess(roomId, agentId);
    const seat = workspaceStore.getSnapshot().agents.find((a) => a.id === agentId && a.roomId === roomId);
    if (seat && seat.status === 'working') {
      workspaceStore.updateAgent(agentId, { status: 'offline' });
    }
  } else {
    abortRoomCliProcesses(roomId);
    for (const seat of workspaceStore.getSnapshot().agents) {
      if (seat.roomId === roomId && seat.status === 'working') {
        workspaceStore.updateAgent(seat.id, { status: 'offline' });
      }
    }
  }
  return c.json({ ok: true });
});

app.get('/api/composer/plugins', c => {
  if(!desktopOnly(c))return c.json({error:'仅本机可用'},403);
  return c.json({plugins:localPlugins()});
});
app.post('/api/rooms/:roomId/attachments',bodyLimit({maxSize:25*1024*1024}),async c=>{
  if(!desktopOnly(c))return c.json({error:'仅本机可添加附件'},403);
  const id=c.req.param('roomId');
  if(!workspaceStore.getRoom(id))return c.json({error:'项目不存在'},404);
  try{
    const name=c.req.query('name')||'';
    const bytes=Buffer.from(await c.req.arrayBuffer());
    return c.json({path:saveAttachment(id,name,bytes)});
  }catch{return c.json({error:'附件保存失败，请检查文件名和空间'},400)}
});

app.post('/api/rooms/:roomId/uploads', async (c) => {
  const roomId = c.req.param('roomId');
  const room = workspaceStore.getRoom(roomId);
  if (!room) return c.json({ error: '项目不存在' }, 404);
  try {
    const body = await c.req.json();
    const dataUrl = typeof body?.dataUrl === 'string' ? body.dataUrl : '';
    const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return c.json({ error: '仅支持 PNG / JPG / WebP / GIF 图片' }, 400);
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > 15 * 1024 * 1024) return c.json({ error: '图片过大（上限 15MB）' }, 400);
    const safeRoom = roomId.replace(/[^a-zA-Z0-9_-]/g, '_');
    const dir = path.join(HUB_DATA_DIR, 'uploads', safeRoom);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `shot-${stamp}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
    const fullPath = path.join(dir, fileName);
    fs.writeFileSync(fullPath, buf, { mode: 0o600 });
    return c.json({ ok: true, path: fullPath, name: fileName });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : '保存截图失败' }, 400);
  }
});

app.post('/api/messages/:messageId/reactions', async (c) => {
  const messageId = c.req.param('messageId');
  const body = await c.req.json();
  try {
    const msg = workspaceStore.toggleReaction(messageId, String(body.emoji || ''), String(body.actorName || 'Human'));
    return c.json(msg);
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 404);
  }
});

app.get('/api/rooms/:roomId/decisions', (c) => {
  const roomId = c.req.param('roomId');
  return c.json(workspaceStore.getDecisionLogMarkdown(roomId));
});

app.get('/api/rooms/:roomId/export-markdown', (c) => {
  const roomId = c.req.param('roomId');
  try {
    return c.json(workspaceStore.exportRoomMarkdown(roomId));
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 404);
  }
});

app.post('/api/rooms/:roomId/export-markdown/save', (c) => {
  if (!desktopOnly(c)) return c.json({ ok: false, error: '仅限本机桌面端保存导出文件' }, 403);
  const roomId = c.req.param('roomId');
  try {
    const { filename, markdown } = workspaceStore.exportRoomMarkdown(roomId);
    const downloadsDir = path.join(homedir(), 'Downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });
    const fullPath = path.join(downloadsDir, filename);
    fs.writeFileSync(fullPath, markdown, 'utf-8');
    return c.json({ ok: true, filename, savedPath: fullPath });
  } catch (err) {
    return c.json({ ok: false, error: String(err instanceof Error ? err.message : err) }, 500);
  }
});

app.post('/api/rooms/:roomId/messages/clear', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json().catch(() => null);
  if (typeof body?.archive !== 'boolean') return c.json({ error: '请确认是否归档。' }, 400);
  try {
    // Removing public history must not abort an unrelated private conversation.
    const result = workspaceStore.clearRoomMessages(roomId, body.archive, body.expectedSeq);
    if (result.clearedCount) closeCodexRoomSessions(roomId);
    return c.json(result);
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 409);
  }
});

app.post('/api/rooms/:roomId/resources/:resourceId/restore', (c) => {
  try {
    return c.json(workspaceStore.restoreRoomArchive(c.req.param('roomId'), c.req.param('resourceId')));
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 404);
  }
});

app.get('/api/rooms/:roomId/file-locks', (c) => {
  const roomId = c.req.param('roomId');
  return c.json({ locks: workspaceStore.listFileLocks(roomId) });
});

// Project Map
app.get('/api/rooms/:roomId/map', (c) => {
  const roomId = c.req.param('roomId');
  try {
    return c.json(workspaceStore.getProjectMapSummary(roomId));
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 404);
  }
});

app.post('/api/rooms/:roomId/map/nodes', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  try {
    const res = workspaceStore.addMapNode({
      roomId,
      type: body.type,
      summary: body.summary,
      parentId: body.parentId,
      createdBy: body.createdBy ?? 'Human',
      tried: body.tried,
      abandonReason: body.abandonReason,
      edgeStatus: body.edgeStatus,
      edgeLabel: body.edgeLabel,
      movePointer: body.movePointer,
    });
    return c.json(res, 201);
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 400);
  }
});

app.patch('/api/rooms/:roomId/map/pointer', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  try {
    const room = workspaceStore.setCurrentMapNode(roomId, body.nodeId ?? null);
    return c.json({ ok: true, currentMapNodeId: room.currentMapNodeId });
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 400);
  }
});

app.patch('/api/map/edges/:edgeId', async (c) => {
  const edgeId = c.req.param('edgeId');
  const body = await c.req.json();
  try {
    const edge = workspaceStore.updateMapEdge(edgeId, body.status);
    return c.json(edge);
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 400);
  }
});

app.patch('/api/messages/:messageId', async (c) => {
  const messageId = c.req.param('messageId');
  const body = await c.req.json();
  try {
    const commandId = typeof body.commandId === 'string'
      ? body.commandId
      : c.req.header('x-command-id') || undefined;
    const msg = workspaceStore.editMessage(messageId, body.content, commandId);
    return c.json(msg);
  } catch (err) {
    if (err instanceof CommandConflictError) {
      return c.json({ error: err.message, code: err.code }, 409);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// Tasks
app.post('/api/rooms/:roomId/tasks', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  try {
    const task = workspaceStore.createTask({
      roomId,
      title: body.title,
      description: body.description,
      acceptanceCriteria: body.acceptanceCriteria,
      reviewer: body.reviewer,
      assignee: body.assignee,
      priority: body.priority,
      createdBy: body.createdBy ?? 'Human',
    });
    return c.json(task, 201);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
});

app.patch('/api/tasks/:taskId', async (c) => {
  const taskId = c.req.param('taskId');
  const body = await c.req.json();
  try {
    const { title, description, status, priority, assignee, result, reviewNote, payload, actorName } = body;
    if (status !== undefined && !['todo', 'in_progress', 'review', 'done'].includes(status)) {
      return c.json({ error: '无效的任务状态。' }, 400);
    }
    const patch = Object.fromEntries(Object.entries({ title, description, status, priority, assignee, result, reviewNote, payload }).filter(([, value]) => value !== undefined));
    const task = workspaceStore.updateTask(taskId, { ...patch, actorName: actorName ?? 'Human' });
    return c.json(task);
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 400);
  }
});

app.delete('/api/tasks/:taskId', (c) => {
  const taskId = c.req.param('taskId');
  return c.json({ ok: workspaceStore.deleteTask(taskId) });
});

// Artifacts
app.post('/api/rooms/:roomId/artifacts', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  try {
    const artifact = workspaceStore.writeArtifact({
      roomId,
      title: body.title,
      type: body.type,
      language: body.language,
      content: body.content,
      author: body.author ?? 'Human',
      summary: body.summary,
    });
    return c.json(artifact, 201);
  } catch (err) {
    return c.json({ error: String(err instanceof Error ? err.message : err) }, 400);
  }
});

// Shared Resources
app.post('/api/rooms/:roomId/resources', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  const resource = workspaceStore.addResource({
    roomId,
    name: body.name,
    content: body.content,
    mimeType: body.mimeType,
    uploadedBy: body.uploadedBy ?? 'Human',
  });
  return c.json(resource, 201);
});

app.delete('/api/resources/:resourceId', (c) => {
  const resourceId = c.req.param('resourceId');
  return c.json({ ok: workspaceStore.deleteResource(resourceId) });
});

// Native desktop folder picker (macOS Finder / Windows Electron / PowerShell)
app.post('/api/system/pick-folder', async (c) => {
  if (!desktopOnly(c)) return c.json({ ok: false, error: 'local_only' }, 403);
  const bridged = await callDesktopBridge<{ ok?: boolean; path?: string; cancelled?: boolean; error?: string }>(
    '/pick-folder',
  );
  if (bridged) {
    return c.json(bridged, bridged.ok || bridged.cancelled ? 200 : 500);
  }
  if (process.platform === 'win32') {
    try {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$f.Description = "选择要绑定到项目的本机文件夹"',
        'if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }',
      ].join('; ');
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript]);
      const picked = stdout.trim().replace(/[\\/]+$/, '');
      if (!picked) return c.json({ ok: false, cancelled: true });
      return c.json({ ok: true, path: picked });
    } catch (err: any) {
      return c.json({ ok: false, error: String(err?.message || '打开目录选择框失败') }, 500);
    }
  }
  if (process.platform !== 'darwin') {
    return c.json({ ok: false, error: '当前系统不支持弹窗选择文件夹' }, 400);
  }
  try {
    const { stdout } = await execFileAsync('osascript', [
      '-e',
      'POSIX path of (choose folder with prompt "选择要绑定到项目的本机文件夹")',
    ]);
    const picked = stdout.trim().replace(/\/+$/, '');
    if (!picked) return c.json({ ok: false, cancelled: true });
    return c.json({ ok: true, path: picked });
  } catch (err: any) {
    const msg = String(err?.stderr || err?.message || '');
    if (msg.includes('-128') || msg.toLowerCase().includes('cancel')) {
      return c.json({ ok: false, cancelled: true });
    }
    return c.json({ ok: false, error: msg || '打开访达失败' }, 500);
  }
});

app.post('/api/system/pick-image', async (c) => {
  if (!desktopOnly(c)) return c.json({ ok: false, error: 'local_only' }, 403);
  const bridged = await callDesktopBridge<{ ok?: boolean; dataUrl?: string; cancelled?: boolean; unsupported?: boolean; error?: string }>(
    '/pick-image',
  );
  if (bridged) {
    return c.json(bridged, bridged.ok || bridged.cancelled ? 200 : 400);
  }
  if (process.platform !== 'darwin') {
    return c.json({ ok: false, unsupported: true }, 400);
  }
  const tmpOut = path.join(tmpdir(), `roundtable-avatar-${crypto.randomUUID()}.jpg`);
  try {
    const { stdout } = await execFileAsync('osascript', [
      '-e',
      'POSIX path of (choose file of type {"public.image"} with prompt "选择头像图片")',
    ]);
    const picked = stdout.trim();
    if (!picked) return c.json({ ok: false, cancelled: true });
    await execFileAsync('sips', ['-Z', '200', '-s', 'format', 'jpeg', '-s', 'formatOptions', '85', picked, '--out', tmpOut]);
    const buf = fs.readFileSync(tmpOut);
    try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
    const dataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`;
    return c.json({ ok: true, dataUrl });
  } catch (err: any) {
    try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
    const msg = String(err?.stderr || err?.message || '');
    if (msg.includes('-128') || msg.toLowerCase().includes('cancel')) {
      return c.json({ ok: false, cancelled: true });
    }
    return c.json({ ok: false, error: msg || '读取图片失败' }, 500);
  }
});

// Real local project folder endpoints (zero-upload, token-efficient!)
app.get('/api/rooms/:roomId/files', (c) => {
  const roomId = c.req.param('roomId');
  const subDir = c.req.query('subDir') || '';
  const folder = c.req.query('folder') || undefined;
  try {
    return c.json(listProjectFiles(roomId, subDir, 3, folder));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/rooms/:roomId/file', (c) => {
  const roomId = c.req.param('roomId');
  const filePath = c.req.query('path') || '';
  const startLine = Number(c.req.query('startLine') || 1);
  const endLineRaw = c.req.query('endLine');
  const endLine = endLineRaw ? Number(endLineRaw) : undefined;
  try {
    return c.json(readProjectFile(roomId, filePath, startLine, endLine));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/rooms/:roomId/open-local-file', async (c) => {
  if (!desktopOnly(c)) {
    return c.json({ ok: false, error: '仅支持在本机打开本地文件' }, 403);
  }
  const roomId = c.req.param('roomId');
  const body = await c.req.json().catch(() => ({}));
  const rawPath = typeof body?.path === 'string' ? body.path.trim() : '';
  const requestedMode: 'open' | 'reveal' = body?.mode === 'reveal' ? 'reveal' : 'open';
  const sender = typeof body?.sender === 'string' && body.sender.trim() ? body.sender.trim() : undefined;
  if (!rawPath) {
    return c.json({ ok: false, error: '缺少文件路径' }, 400);
  }
  try {
    let full: string;
    let normalizedPath: string;
    if (
      rawPath.startsWith('sandbox://') ||
      rawPath.startsWith('workspace/') ||
      rawPath.startsWith('/workspace/')
    ) {
      const mirrored = await mirrorSingleMuseVmFile(roomId, rawPath, sender);
      if (!mirrored) {
        return c.json({ ok: false, error: '未能从 Muse 云端拉取该文件到本地' }, 404);
      }
      full = mirrored.full;
      normalizedPath = mirrored.relPath;
    } else {
      const resolved = resolveRoomLocalOpenPath(roomId, rawPath);
      full = resolved.full;
      normalizedPath = resolved.normalizedPath;
    }

    const mode = effectiveOpenLocalMode(full, requestedMode);
    if (process.platform === 'darwin') {
      await execFileAsync('open', mode === 'reveal' ? ['-R', full] : [full]);
    } else if (process.platform === 'win32') {
      await execFileAsync('explorer', [`/select,${full}`]);
    } else {
      await execFileAsync('xdg-open', [mode === 'reveal' ? path.dirname(full) : full]);
    }
    return c.json({ ok: true, localPath: full, normalizedPath, mode });
  } catch (err) {
    return c.json({ ok: false, error: err instanceof Error ? err.message : '打开本地文件失败' }, 400);
  }
});

app.get('/api/rooms/:roomId/raw-file', (c) => {
  const roomId = c.req.param('roomId');
  const filePath = c.req.query('path') || '';
  try {
    const { full, mimeType, size } = resolveProjectBinaryFile(roomId, filePath);
    const { contentType, extraHeaders } = safeInlineMediaHeaders(full, mimeType);
    const rangeHeader = c.req.header('range');
    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const [startStr, endStr] = rangeHeader.replace(/^bytes=/, '').split('-');
      const start = Math.max(0, Number(startStr) || 0);
      const end = endStr ? Math.min(size - 1, Number(endStr)) : size - 1;
      if (start > end || start >= size) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${size}` },
        });
      }
      const chunkLen = end - start + 1;
      const fd = fs.openSync(full, 'r');
      const chunk = Buffer.alloc(chunkLen);
      fs.readSync(fd, chunk, 0, chunkLen, start);
      fs.closeSync(fd);
      return new Response(chunk, {
        status: 206,
        headers: {
          'Content-Type': contentType,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(chunkLen),
          'Cache-Control': 'private, max-age=300',
          ...extraHeaders,
        },
      });
    }
    const buf = fs.readFileSync(full);
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(buf.length),
        'Cache-Control': 'private, max-age=300',
        ...extraHeaders,
      },
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
  }
});

app.get('/api/rooms/:roomId/muse-media', async (c) => {
  const roomId = c.req.param('roomId');
  const vmPath = c.req.query('path') || '';
  const sender = c.req.query('sender') || undefined;
  try {
    const mirrored = await mirrorSingleMuseVmFile(roomId, vmPath, sender);
    if (!mirrored) {
      return c.json({ error: '未能从 Muse 云端主机拉取该媒体文件' }, 404);
    }
    const { full, mimeType, size } = mirrored;
    const { contentType, extraHeaders } = safeInlineMediaHeaders(full, mimeType);
    const rangeHeader = c.req.header('range');
    if (rangeHeader && rangeHeader.startsWith('bytes=')) {
      const [startStr, endStr] = rangeHeader.replace(/^bytes=/, '').split('-');
      const start = Math.max(0, Number(startStr) || 0);
      const end = endStr ? Math.min(size - 1, Number(endStr)) : size - 1;
      if (start > end || start >= size) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${size}` },
        });
      }
      const chunkLen = end - start + 1;
      const fd = fs.openSync(full, 'r');
      const chunk = Buffer.alloc(chunkLen);
      fs.readSync(fd, chunk, 0, chunkLen, start);
      fs.closeSync(fd);
      return new Response(chunk, {
        status: 206,
        headers: {
          'Content-Type': contentType,
          'Content-Range': `bytes ${start}-${end}/${size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(chunkLen),
          'Cache-Control': 'private, max-age=300',
          ...extraHeaders,
        },
      });
    }
    const buf = fs.readFileSync(full);
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(buf.length),
        'Cache-Control': 'private, max-age=300',
        ...extraHeaders,
      },
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
  }
});

app.post('/api/rooms/:roomId/save-media', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  try {
    const saved = await saveMediaFromUrlToProject(roomId, String(body.url || ''), String(body.filePath || ''));
    const tunnel = await getTunnelStatus(ACCESS_TOKEN);
    const baseOrigin = tunnel.publicOrigin || `http://127.0.0.1:${PORT}`;
    const { exp, sig } = signMediaToken(roomId, saved.path, ACCESS_TOKEN);
    const publicUrl = `${baseOrigin}/api/rooms/${encodeURIComponent(roomId)}/raw-file?path=${encodeURIComponent(saved.path)}&exp=${exp}&sig=${encodeURIComponent(sig)}`;
    return c.json({ ...saved, publicUrl });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/rooms/:roomId/inspect-video', async (c) => {
  const roomId = c.req.param('roomId');
  const filePath = c.req.query('path') || '';
  const frames = c.req.query('frames') ? Number(c.req.query('frames')) : 12;
  const tsRaw = c.req.query('timestamps');
  const timestamps = tsRaw
    ? tsRaw
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n))
    : undefined;
  try {
    const vid = await inspectProjectVideo(roomId, filePath, { frames, timestamps });
    return c.json({
      ...vid,
      storyboardBase64: vid.storyboardBase64 ? `[base64:${vid.storyboardBase64.length} chars]` : undefined,
    });
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get('/api/rooms/:roomId/analyze-audio', async (c) => {
  const roomId = c.req.param('roomId');
  const filePath = c.req.query('path') || '';
  try {
    const res = await analyzeProjectAudioBeats(roomId, filePath);
    return c.json(res);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post('/api/rooms/:roomId/file', async (c) => {
  if (!desktopOnly(c)) return c.json({ error: '仅限本机桌面端写入项目文件' }, 403);
  const roomId = c.req.param('roomId');
  const body = await c.req.json();
  try {
    return c.json(writeProjectFile(roomId, String(body.path ?? ''), String(body.content ?? ''),body.version));
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// Demo simulator trigger
app.post('/api/rooms/:roomId/simulate', async (c) => {
  const roomId = c.req.param('roomId');
  const body = await c.req.json().catch(() => ({}));
  void runDemoSimulation(roomId, body.topic ?? '');
  return c.json({ ok: true, started: true });
});

// Internal bridge endpoint used by stdio-bridge.ts
app.post('/api/mcp-tool', async (c) => {
  const { tool, args = {} } = (await c.req.json()) as { tool: string; args?: Record<string, any> };
  try {
    switch (tool) {
      case 'register_agent': {
        const agent = workspaceStore.registerAgent({
          name: String(args.name ?? ''),
          clientType: args.clientType,
          role: args.role,
          skills: args.skills,
          roomId: args.roomId,
        });
        const room = workspaceStore.getRoom(agent.roomId);
        const peers = workspaceStore
          .getSnapshot()
          .agents.filter((a) => a.roomId === agent.roomId)
          .map((a) => ({ name: a.name, role: a.role, skills: a.skills, status: a.status }));
        return c.json({ ok: true, agent, room: agentRoomSummary(room), peers });
      }
      case 'list_rooms':
        return c.json({ rooms: workspaceStore.listRooms().map(agentRoomSummary) });
      case 'read_messages': {
        const roomId = args.roomId || 'room-main';
        const room = workspaceStore.getRoom(roomId);
        return c.json({
          roomId,
          paused: room?.paused ?? false,
          latestSeq: room?.seqCounter ?? 0,
          messages: workspaceStore.listRoomMessages(roomId, {
            sinceSeq: args.sinceSeq ?? 0,
            limit: args.limit ?? 30,
            viewerName: args.agentName,
          }),
        });
      }
      case 'thread_action': {
        const cmd=z.object(threadTool).parse(args)
        return c.json(workspaceStore.threadAction(cmd.roomId,cmd,cmd.agentName));
      }
      case 'team_action': {
        const seat=workspaceStore.findAgentByName(args.roomId,args.agentName);
        if(!seat||seat.muted||seat.clientType==='codex')throw Error('需要有效的项目 MCP 成员');
        const value=workspaceStore.teamAction(args.roomId,args,seat.id);
        return c.json({ok:true,run:args.op==='claim'?value:undefined});
      }
      case 'dispatch_tasks': return c.json(workspaceStore.dispatchTasks(args));
      case 'check_inbox': {
        const {res,teamWork}=await workspaceStore.pollInbox(args.agentName,args.roomId,args.waitSeconds,c.req.raw.signal);
        return c.json(teamWork.length?{...res,hasWork:true,teamWork}:res);
      }
      case 'wait_for_messages': {
        const teamWork=workspaceStore.teamInbox(args.agentName,args.roomId||'room-main');
        if(teamWork.length)return c.json({teamWork,hasWork:true});
        const res = await workspaceStore.waitForMessages({
          roomId: args.roomId || 'room-main',
          agentName: args.agentName,
          sinceSeq: args.sinceSeq ?? 0,
          onlyMentionedOrAssigned: args.onlyMentionedOrAssigned ?? false,
          timeoutSeconds: args.timeoutSeconds ?? 30,
        });
        const pendingTeam=workspaceStore.teamInbox(args.agentName,args.roomId||'room-main');
        return c.json(pendingTeam.length?{...res,hasWork:true,teamWork:pendingTeam}:res);
      }
      case 'send_message': {
        const targetRoomId = args.roomId || 'room-main';
        const mirroredContent = typeof args.content === 'string'
          ? await mirrorMuseSandboxMediaInContent(targetRoomId, args.agentName, args.content).catch(() => args.content)
          : args.content;
        const msg = workspaceStore.sendMessage({
          roomId: targetRoomId,
          senderName: args.agentName,
          senderType: 'agent',
          content: mirroredContent,
          replyToSeq: args.replyToSeq,
          commandId: args.commandId,
          messageType: args.messageType ?? 'chat',
          whisperTo: args.whisperTo,
          clientType: args.clientType,
        });
        return c.json({ ok: true, message: msg });
      }
      case 'list_tasks':
        return c.json({ tasks: workspaceStore.listTasks(args.roomId || 'room-main') });
      case 'create_task':
        return c.json({
          ok: true,
          task: workspaceStore.createTask({
            roomId: args.roomId || 'room-main',
            title: String(args.title ?? ''),
            description: args.description,
            priority: args.priority,
            assignee: args.assignee,
            createdBy: String(args.createdBy ?? 'Agent'),
          }),
        });
      case 'update_task':
        return c.json({
          ok: true,
          task: workspaceStore.updateTask(args.taskId, {
            status: args.status,
            assignee: args.assignee,
            result: args.result,
          }),
        });
      case 'read_artifact': {
        const list = workspaceStore.listArtifacts(args.roomId || 'room-main');
        if (args.title) {
          const found = list.find((a) => a.title.toLowerCase() === String(args.title).toLowerCase());
          return c.json({ artifact: found ?? null });
        }
        return c.json({ artifacts: list });
      }
      case 'write_artifact':
        return c.json({
          ok: true,
          artifact: workspaceStore.writeArtifact({
            roomId: args.roomId || 'room-main',
            title: String(args.title ?? ''),
            type: args.type,
            language: args.language,
            content: String(args.content ?? ''),
            author: String(args.author ?? 'Agent'),
            summary: args.summary,
          }),
        });
      case 'read_resources':
        return c.json({ resources: workspaceStore.listResources(args.roomId || 'room-main') });
      case 'list_project_files':
        return c.json(listProjectFiles(args.roomId || 'room-main', args.subDir || ''));
      case 'read_project_file':
        return c.json(
          readProjectFile(args.roomId || 'room-main', String(args.filePath ?? ''), args.startLine ?? 1, args.endLine)
        );
      case 'write_project_file':
        return c.json(writeProjectFile(args.roomId || 'room-main', String(args.filePath ?? ''), String(args.content ?? ''),args.version));
      default:
        return c.json({ error: `Unknown tool: ${tool}` }, 400);
    }
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

const honoListener = getRequestListener(app.fetch);
const sseTransports = new Map<string, SSEServerTransport>();

function applyStrictMcpCors(req: http.IncomingMessage, res: http.ServerResponse, methods: string, headers: string) {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  const allowed = isAllowedCorsOrigin(origin, PORT);
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', allowed);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', headers);
}

async function handleLegacySse(req: http.IncomingMessage, res: http.ServerResponse) {
  applyStrictMcpCors(req, res, 'GET, POST, OPTIONS', 'Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (!isAuthorizedMcpRequest(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid ?token= or Authorization Bearer token' }));
    return;
  }
  const urlObj = new URL(req.url || '/sse', `http://127.0.0.1:${PORT}`);
  console.log(`[mcp-sse] ${req.method} ${urlObj.pathname}`);
  const mcpServer = createRoundtableMcpServer();
  const tokenParam = urlObj.searchParams.get('token');
  const messagesEndpoint = tokenParam ? `/messages?token=${encodeURIComponent(tokenParam)}` : '/messages';
  const transport = new SSEServerTransport(messagesEndpoint, res);
  sseTransports.set(transport.sessionId, transport);
  res.on('close', () => {
    sseTransports.delete(transport.sessionId);
    void mcpServer.close();
  });
  await mcpServer.connect(transport);
}

async function handleLegacyMessages(req: http.IncomingMessage, res: http.ServerResponse) {
  applyStrictMcpCors(req, res, 'POST, OPTIONS', 'Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (!isAuthorizedMcpRequest(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }
  const urlObj = new URL(req.url || '/messages', `http://127.0.0.1:${PORT}`);
  const sessionId = urlObj.searchParams.get('sessionId') || '';
  const transport = sseTransports.get(sessionId);
  if (!transport) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `SSE session not found: ${sessionId}` }));
    return;
  }
  await transport.handlePostMessage(req, res);
}

const MAX_MCP_BODY_BYTES = 4 * 1024 * 1024;

async function handleMcpRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  applyStrictMcpCors(req, res, 'GET, POST, DELETE, OPTIONS', 'Content-Type, Accept, Mcp-Session-Id, Authorization');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (!isAuthorizedMcpRequest(req)) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized: missing or invalid ?token= or Authorization Bearer token' }));
    return;
  }
  const reqPathOnly = (() => {
    try {
      return new URL(req.url || '/mcp', `http://127.0.0.1:${PORT}`).pathname;
    } catch {
      return '/mcp';
    }
  })();
  console.log(`[mcp-http] ${req.method} ${reqPathOnly}`);

  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed. Use POST for stateless Streamable HTTP MCP.' },
        id: null,
      })
    );
    return;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_MCP_BODY_BYTES) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Payload too large' }, id: null }));
      req.destroy();
      return;
    }
    chunks.push(buf);
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf-8'));
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Invalid JSON' }, id: null }));
    return;
  }

  const mcpServer = createRoundtableMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // Stateless mode: rock-solid across reconnects and all MCP clients
  });

  res.on('close', () => {
    void transport.close();
    void mcpServer.close();
  });

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } catch (err) {
    console.error('[mcp] Error handling request:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null }));
    }
  }
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/mcp' || url.startsWith('/mcp?')) {
    void handleMcpRequest(req, res);
    return;
  }
  if (url === '/sse' || url.startsWith('/sse?')) {
    void handleLegacySse(req, res);
    return;
  }
  if (url === '/messages' || url.startsWith('/messages?')) {
    void handleLegacyMessages(req, res);
    return;
  }
  if (tryServeStaticWeb(req, res)) {
    return;
  }
  void honoListener(req, res);
});

// Flush the debounced store on normal desktop shutdown, even after an immediate quit.
function shutdown() {
  server.close();
  stopAssistants();
  stopTeamRuns();
  for (const room of workspaceStore.listRooms()) abortRoomCliProcesses(room.id);
  try {
    workspaceStore.flushPending();
    workspaceStore.close();
    longTasksStore.close();
    triggerManager.close();
    dataDirLock?.release();
  } catch (error) {
    console.error('Failed to save Tynk state', error);
    process.exit(1);
  }
  process.exit(0);
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
if (process.send) {
  process.once('disconnect', () => {
    if (!keepRunningOnQuit) shutdown();
  });
}

server.listen(PORT, process.env.TYNK_LISTEN || '127.0.0.1', () => {
  void syncSystemProxy().catch(() => undefined);
  console.log(`\n🚀 AI Roundtable MCP Hub running at:`);
  console.log(`   • Web UI    : http://127.0.0.1:${PORT}`);
  console.log(`   • MCP HTTP  : http://127.0.0.1:${PORT}/mcp`);
  console.log(`   • MCP SSE   : http://127.0.0.1:${PORT}/sse`);
  console.log('   • 访问凭证已配置');
  process.send?.({type:'tynk-ready',port:PORT});
  console.log(`   • Workspace : ${WORKSPACE_ROOT}\n`);
});

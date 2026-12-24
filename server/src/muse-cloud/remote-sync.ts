import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveDataPath } from '../data-dir.js';

const execFileAsync = promisify(execFile);

export interface MuseRemoteSyncConfig {
  enabled: boolean;
  target: string; // e.g. "user@203.0.113.10"
  sshPort: number;
  remoteDir: string; // e.g. "~/muse-approval-daemon" or "/opt/muse-approval-daemon"
  identityFile?: string;
  syncRules?: boolean; // default false so turning off Mac allSessions never wipes server rules
  lastSyncedAt?: number;
  lastError?: string;
}

const CONFIG_FILE = resolveDataPath('muse-remote-sync.json');
const DEFAULT_REMOTE_DIR = '~/muse-approval-daemon';

const SSH_TARGET_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+$/;
const SAFE_REMOTE_DIR_RE = /^(?:~|\/)[a-zA-Z0-9._/-]*$/;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let syncInFlight: Promise<{ ok: boolean; error?: string }> | null = null;
let pendingResync = false;
let pendingIncludeRules = false;

function shellQuotePosix(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

export function validateMuseRemoteSyncConfig(cfg: MuseRemoteSyncConfig): MuseRemoteSyncConfig {
  const target = String(cfg.target || '').trim();
  if (!target || target.startsWith('-') || !SSH_TARGET_RE.test(target)) {
    throw new Error('无效的 SSH target 格式（须为 user@host，且不能包含空格或选项前缀）');
  }
  const sshPort = Number(cfg.sshPort || 22);
  if (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new Error('SSH 端口必须为 1–65535 的整数');
  }
  const remoteDir = String(cfg.remoteDir || DEFAULT_REMOTE_DIR).trim();
  if (
    !remoteDir ||
    remoteDir.startsWith('-') ||
    remoteDir.includes('..') ||
    !SAFE_REMOTE_DIR_RE.test(remoteDir)
  ) {
    throw new Error('无效的远端目录路径（须以 / 或 ~ 开头，且不能包含引号或特殊元字符）');
  }
  let identityFile: string | undefined;
  if (typeof cfg.identityFile === 'string' && cfg.identityFile.trim()) {
    const candidate = cfg.identityFile.trim();
    if (candidate.startsWith('-') || /[\r\n\0]/.test(candidate)) {
      throw new Error('无效的 SSH 私钥路径');
    }
    identityFile = candidate;
  }
  return {
    enabled: Boolean(cfg.enabled),
    target,
    sshPort,
    remoteDir,
    identityFile,
    syncRules: Boolean(cfg.syncRules),
    lastSyncedAt: typeof cfg.lastSyncedAt === 'number' ? cfg.lastSyncedAt : undefined,
    lastError: typeof cfg.lastError === 'string' ? cfg.lastError : undefined,
  };
}

export function getMuseRemoteSyncConfig(): MuseRemoteSyncConfig | null {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) as Partial<MuseRemoteSyncConfig>;
    if (!raw || typeof raw.target !== 'string' || !raw.target.trim()) return null;
    return validateMuseRemoteSyncConfig({
      enabled: Boolean(raw.enabled),
      target: raw.target.trim(),
      sshPort: typeof raw.sshPort === 'number' && raw.sshPort > 0 ? raw.sshPort : 22,
      remoteDir:
        typeof raw.remoteDir === 'string' && raw.remoteDir.trim()
          ? raw.remoteDir.trim()
          : DEFAULT_REMOTE_DIR,
      identityFile:
        typeof raw.identityFile === 'string' && raw.identityFile.trim()
          ? raw.identityFile.trim()
          : undefined,
      syncRules: Boolean(raw.syncRules),
      lastSyncedAt: typeof raw.lastSyncedAt === 'number' ? raw.lastSyncedAt : undefined,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : undefined,
    });
  } catch {
    return null;
  }
}

export function saveMuseRemoteSyncConfig(cfg: MuseRemoteSyncConfig): MuseRemoteSyncConfig {
  const validated = validateMuseRemoteSyncConfig(cfg);
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${CONFIG_FILE}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(validated, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, CONFIG_FILE);
  return validated;
}

function updateRemoteSyncOutcome(patch: { lastSyncedAt?: number; lastError?: string }): void {
  const latest = getMuseRemoteSyncConfig();
  if (!latest) return;
  saveMuseRemoteSyncConfig({
    ...latest,
    ...patch,
  });
}

function buildSshBaseOpts(cfg: MuseRemoteSyncConfig, portFlag: '-p' | '-P'): string[] {
  const nullConfig = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const opts = [
    '-F',
    nullConfig,
    portFlag,
    String(cfg.sshPort),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=accept-new',
  ];
  if (process.platform === 'darwin') {
    opts.push('-o', 'UseKeychain=yes');
  }
  if (cfg.identityFile) {
    opts.push('-i', cfg.identityFile);
  }
  return opts;
}

function formatRemoteShellPath(dirPath: string): string {
  // Support leading ~/ safely without using eval on the remote shell.
  if (dirPath === '~') return '"$HOME"';
  if (dirPath.startsWith('~/')) {
    return `"$HOME"/${shellQuotePosix(dirPath.slice(2))}`;
  }
  return shellQuotePosix(dirPath);
}

export async function runMuseRemoteSyncNow(opts?: {
  includeRules?: boolean;
}): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const cfg = getMuseRemoteSyncConfig();
  if (!cfg || !cfg.enabled) {
    return { ok: true, skipped: true };
  }
  if (syncInFlight) {
    pendingResync = true;
    if (opts?.includeRules) pendingIncludeRules = true;
    return syncInFlight;
  }

  const task = (async (): Promise<{ ok: boolean; error?: string }> => {
    const cloudFile = resolveDataPath('muse-cloud.json');
    if (!fs.existsSync(cloudFile)) {
      return { ok: false, error: '本机缺少 muse-cloud.json' };
    }
    const rulesFile = resolveDataPath('muse-approval-rules.json');
    const shouldSyncRules = Boolean(opts?.includeRules || cfg.syncRules) && fs.existsSync(rulesFile);

    const scpOpts = buildSshBaseOpts(cfg, '-P');
    const sshOpts = buildSshBaseOpts(cfg, '-p');
    const remoteDirClean = cfg.remoteDir.replace(/\/+$/, '');
    const remoteDataDir = `${remoteDirClean}/data`;
    const quotedRemoteDataDir = formatRemoteShellPath(remoteDataDir);
    const quotedCloudRemote = `${quotedRemoteDataDir}/muse-cloud.json`;
    const quotedRulesRemote = `${quotedRemoteDataDir}/muse-approval-rules.json`;

    try {
      await execFileAsync(
        'ssh',
        [...sshOpts, '--', cfg.target, `mkdir -p ${quotedRemoteDataDir} && chmod 700 ${quotedRemoteDataDir}`],
        { timeout: 20_000 },
      );

      await execFileAsync(
        'scp',
        [...scpOpts, '--', cloudFile, `${cfg.target}:${remoteDataDir}/muse-cloud.json`],
        { timeout: 25_000 },
      );

      if (shouldSyncRules) {
        await execFileAsync(
          'scp',
          [...scpOpts, '--', rulesFile, `${cfg.target}:${remoteDataDir}/muse-approval-rules.json`],
          { timeout: 25_000 },
        );
      }

      const reloadCmd = [
        `chmod 600 ${quotedCloudRemote}`,
        `([ ! -f ${quotedRulesRemote} ] || chmod 600 ${quotedRulesRemote})`,
        `(systemctl --user reload-or-restart muse-approval-daemon 2>/dev/null || sudo -n systemctl reload-or-restart muse-approval-daemon 2>/dev/null || pkill -HUP -f 'approval-daemon.js' 2>/dev/null || true)`,
      ].join(' && ');

      await execFileAsync('ssh', [...sshOpts, '--', cfg.target, reloadCmd], { timeout: 20_000 });

      updateRemoteSyncOutcome({
        lastSyncedAt: Date.now(),
        lastError: undefined,
      });
      return { ok: true };
    } catch (err) {
      const msg =
        err instanceof Error
          ? ((err as { stderr?: string }).stderr?.trim() || err.message).slice(0, 260)
          : String(err);
      updateRemoteSyncOutcome({
        lastError: msg,
      });
      return { ok: false, error: msg };
    }
  })();

  syncInFlight = task;
  try {
    return await task;
  } finally {
    if (syncInFlight === task) syncInFlight = null;
    if (pendingResync) {
      const rerunRules = pendingIncludeRules;
      pendingResync = false;
      pendingIncludeRules = false;
      void runMuseRemoteSyncNow({ includeRules: rerunRules }).catch(() => undefined);
    }
  }
}

export function scheduleMuseRemoteSync(delayMs = 2_000): void {
  const cfg = getMuseRemoteSyncConfig();
  if (!cfg || !cfg.enabled) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void runMuseRemoteSyncNow().catch(() => undefined);
  }, delayMs);
  debounceTimer.unref();
}

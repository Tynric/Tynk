import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildChildEnv, lookupBinary, needsWindowsShell } from './cli-binary.js';
import { resolveDataPath } from './data-dir.js';

const execFileAsync = promisify(execFile);

export interface StoredGeminiAccount {
  id: string;
  name: string;
  profileDir: string;
  model?: string;
  enabled: boolean;
  email?: string;
  lastTestedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PublicGeminiAccount {
  id: string;
  name: string;
  model?: string;
  enabled: boolean;
  authenticated: boolean;
  authUpdatedAt?: number;
  email?: string;
  lastTestedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface GeminiProfileAuthStatus {
  authenticated: boolean;
  authUpdatedAt?: number;
  email?: string;
  hasCredentialFile: boolean;
}

export interface GeminiAccountTestResult {
  ok: boolean;
  latencyMs: number;
  email?: string;
  replyPreview?: string;
  error?: string;
  account?: PublicGeminiAccount | null;
}

const DATA_FILE = resolveDataPath('gemini-accounts.json');
const PROFILES_ROOT = resolveDataPath('gemini-profiles');

function safeProfileDir(id: string): string {
  const cleanId = id.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanId) throw new Error('无效的 Gemini 账号 ID');
  return path.join(PROFILES_ROOT, cleanId);
}

function readAll(): StoredGeminiAccount[] {
  try {
    if (!fs.existsSync(DATA_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (item): item is StoredGeminiAccount =>
        Boolean(item && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.profileDir === 'string'),
    );
  } catch {
    return [];
  }
}

function writeAll(list: StoredGeminiAccount[]): void {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${DATA_FILE}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, DATA_FILE);
}

export function inspectGeminiProfileAuth(profileDir: string): GeminiProfileAuthStatus {
  const geminiDir = path.join(profileDir, '.gemini');
  let email: string | undefined;

  try {
    const accountsFile = path.join(geminiDir, 'google_accounts.json');
    if (fs.existsSync(accountsFile)) {
      const parsed = JSON.parse(fs.readFileSync(accountsFile, 'utf8')) as { active?: unknown };
      if (typeof parsed?.active === 'string' && parsed.active.trim()) {
        email = parsed.active.trim();
      }
    }
  } catch {
    // ignore malformed google_accounts.json
  }

  let hasCredentialFile = false;
  let authUpdatedAt: number | undefined;
  for (const name of ['gemini-credentials.json', 'oauth_creds.json']) {
    try {
      const p = path.join(geminiDir, name);
      if (fs.existsSync(p)) {
        const st = fs.statSync(p);
        if (st.size > 0) {
          hasCredentialFile = true;
          authUpdatedAt = Math.max(authUpdatedAt ?? 0, Math.round(st.mtimeMs));
        }
      }
    } catch {
      // ignore stat errors
    }
  }

  return {
    authenticated: hasCredentialFile,
    authUpdatedAt,
    email,
    hasCredentialFile,
  };
}

export function buildGeminiAccountEnv(profileDir: string): NodeJS.ProcessEnv {
  return buildChildEnv({
    GEMINI_CLI_HOME: profileDir,
    GEMINI_FORCE_FILE_STORAGE: 'true',
  });
}

function toPublic(a: StoredGeminiAccount): PublicGeminiAccount {
  const live = inspectGeminiProfileAuth(a.profileDir);
  return {
    id: a.id,
    name: a.name,
    model: a.model,
    enabled: a.enabled,
    authenticated: live.authenticated,
    authUpdatedAt: live.authUpdatedAt,
    email: live.email ?? a.email,
    lastTestedAt: a.lastTestedAt,
    lastError: a.lastError,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

export function listPublicGeminiAccounts(): PublicGeminiAccount[] {
  return readAll().map(toPublic);
}

export function listEnabledGeminiAccounts(): StoredGeminiAccount[] {
  return readAll().filter((a) => a.enabled);
}

export function getGeminiAccountById(id?: string): StoredGeminiAccount | null {
  if (!id) return null;
  return readAll().find((a) => a.id === id) ?? null;
}

export function nextGeminiAccountName(preferred?: string): string {
  const existing = new Set(readAll().map((a) => a.name.trim().toLowerCase()));
  const base = preferred?.trim();
  if (base && !existing.has(base.toLowerCase())) return base;
  for (let i = 1; i < 1000; i++) {
    const candidate = `Gemini ${i}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return `Gemini ${Date.now().toString(36).slice(-4)}`;
}

export function upsertGeminiAccount(input: {
  id?: string;
  name?: string;
  model?: string;
  enabled?: boolean;
}): PublicGeminiAccount {
  const list = readAll();
  const existing = input.id ? list.find((a) => a.id === input.id) : undefined;
  const cleanName = input.name?.trim() || existing?.name || nextGeminiAccountName();
  const cleanModel = input.model !== undefined ? input.model.trim() || undefined : existing?.model;

  const id = existing?.id ?? `gemini-${crypto.randomBytes(5).toString('hex')}`;
  const profileDir = existing?.profileDir ?? safeProfileDir(id);
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

  const now = Date.now();
  const live = inspectGeminiProfileAuth(profileDir);
  const record: StoredGeminiAccount = {
    id,
    name: cleanName,
    profileDir,
    model: cleanModel,
    enabled: input.enabled ?? existing?.enabled ?? true,
    email: live.email ?? existing?.email,
    lastTestedAt: existing?.lastTestedAt,
    lastError: existing?.lastError,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  const next = existing ? list.map((a) => (a.id === existing.id ? record : a)) : [...list, record];
  writeAll(next);
  return toPublic(record);
}

export function updateGeminiAccountStatus(
  id: string,
  patch: Partial<Pick<StoredGeminiAccount, 'name' | 'model' | 'enabled' | 'email' | 'lastTestedAt' | 'lastError'>>,
): PublicGeminiAccount | null {
  const list = readAll();
  const idx = list.findIndex((a) => a.id === id);
  if (idx < 0) return null;
  const cleanPatch = { ...patch };
  if (typeof cleanPatch.name === 'string') {
    const trimmed = cleanPatch.name.trim();
    if (trimmed) cleanPatch.name = trimmed;
    else delete cleanPatch.name;
  }
  if (typeof cleanPatch.model === 'string') {
    cleanPatch.model = cleanPatch.model.trim() || undefined;
  }
  const updated: StoredGeminiAccount = {
    ...list[idx]!,
    ...cleanPatch,
    updatedAt: Date.now(),
  };
  list[idx] = updated;
  writeAll(list);
  return toPublic(updated);
}

export function deleteGeminiAccount(id: string): boolean {
  const list = readAll();
  const target = list.find((a) => a.id === id);
  if (!target) return false;
  const next = list.filter((a) => a.id !== id);
  writeAll(next);

  // Only remove profileDir if it strictly resides under PROFILES_ROOT
  const resolvedRoot = path.resolve(PROFILES_ROOT) + path.sep;
  const resolvedProfile = path.resolve(target.profileDir);
  if (resolvedProfile.startsWith(resolvedRoot)) {
    try {
      fs.rmSync(resolvedProfile, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
  return true;
}

export function getGeminiBinaryPath(): string | null {
  return lookupBinary('gemini');
}

function shellQuotePosix(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function sanitizeAccountDisplayName(name: string): string {
  return name.replace(/[^\p{L}\p{N} _.\-()]/gu, '').trim().slice(0, 64) || 'Gemini';
}

export async function openGeminiAccountLogin(id: string): Promise<{ ok: true; profileDir: string; command: string }> {
  const account = getGeminiAccountById(id);
  if (!account) throw new Error('Gemini 账号不存在');
  const bin = getGeminiBinaryPath();
  if (!bin) throw new Error('未检测到本机 gemini CLI，请先安装 @google/gemini-cli');
  fs.mkdirSync(account.profileDir, { recursive: true, mode: 0o700 });
  const safeDisplayName = sanitizeAccountDisplayName(account.name);

  if (process.platform === 'win32') {
    const safeDir = account.profileDir.replace(/[&|<>^%"\r\n]/g, '');
    const safeBin = bin.replace(/[&|<>^%"\r\n]/g, '');
    const cmd = `set "GEMINI_CLI_HOME=${safeDir}" && set "GEMINI_FORCE_FILE_STORAGE=true" && echo === Tynk Gemini Login (${safeDisplayName}) === && "${safeBin}"`;
    await execFileAsync('cmd.exe', ['/c', 'start', `Tynk Gemini Login - ${safeDisplayName}`, 'cmd.exe', '/k', cmd]);
    return { ok: true, profileDir: account.profileDir, command: cmd };
  }

  const binDir = path.dirname(bin);
  const pathPrefix = `${binDir}:$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin:$PATH`;
  const cmdLines = [
    `export GEMINI_CLI_HOME=${shellQuotePosix(account.profileDir)}`,
    `export GEMINI_FORCE_FILE_STORAGE=true`,
    `export PATH=${shellQuotePosix(binDir)}:"$HOME/.local/bin:$HOME/.npm-global/bin:$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`,
    `printf '\\n=== Tynk · Gemini 独立账号登录：%s ===\\n' ${shellQuotePosix(safeDisplayName)}`,
    `printf '1. 选择 Login with Google 并在浏览器完成该账号授权\\n'`,
    `printf '2. 登录成功后输入 /quit 或按 Ctrl+C 退出即可\\n\\n'`,
    `${shellQuotePosix(bin)}`,
  ];
  const cmd = cmdLines.join(' && ');

  if (process.platform !== 'darwin') {
    throw new Error(`请在终端运行以下命令完成登录：\n${cmd}`);
  }

  // Write a private 0o700 script inside profileDir so AppleScript never interpolates untrusted strings.
  const scriptPath = path.join(account.profileDir, 'tynk-gemini-login.command');
  const scriptBody = `#!/bin/zsh -l\nset -u\nexport PATH="${pathPrefix}"\n${cmdLines.join('\n')}\n`;
  fs.writeFileSync(scriptPath, scriptBody, { mode: 0o700 });
  try {
    await execFileAsync('osascript', [
      '-e',
      'tell application "Terminal" to activate',
      '-e',
      `tell application "Terminal" to do script ${JSON.stringify(shellQuotePosix(scriptPath))}`,
    ]);
  } catch {
    await execFileAsync('/usr/bin/open', ['-a', 'Terminal', scriptPath]);
  }

  return { ok: true, profileDir: account.profileDir, command: cmd };
}

export async function testGeminiAccount(id: string): Promise<GeminiAccountTestResult> {
  const started = Date.now();
  const account = getGeminiAccountById(id);
  if (!account) {
    return { ok: false, latencyMs: 0, error: 'Gemini 账号不存在' };
  }
  const bin = getGeminiBinaryPath();
  if (!bin) {
    return { ok: false, latencyMs: 0, error: '未检测到本机 gemini CLI' };
  }

  const auth = inspectGeminiProfileAuth(account.profileDir);
  if (!auth.authenticated) {
    const error = '该账号尚未登录，请先点击「登录」在浏览器完成 Google 授权';
    const updated = updateGeminiAccountStatus(id, { lastTestedAt: Date.now(), lastError: error });
    return { ok: false, latencyMs: Date.now() - started, error, account: updated };
  }

  const env = buildGeminiAccountEnv(account.profileDir);
  const args = [
    ...(account.model ? ['-m', account.model] : []),
    '--approval-mode',
    'plan',
    '--skip-trust',
    '-o',
    'text',
    '-p',
    'Reply with exactly: OK',
  ];

  const result = await new Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }>((resolve) => {
    const child = spawn(bin, args, {
      cwd: account.profileDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: needsWindowsShell(bin),
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (ok: boolean, code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, stdout: stdout.trim(), stderr: stderr.trim(), code });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(false, null);
    }, 45_000);
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      stderr = err.message;
      finish(false, null);
    });
    child.on('close', (code) => {
      finish(code === 0 && stdout.trim().length > 0, code);
    });
  });

  const postAuth = inspectGeminiProfileAuth(account.profileDir);
  const latencyMs = Date.now() - started;
  if (result.ok) {
    const updated = updateGeminiAccountStatus(id, {
      email: postAuth.email ?? account.email,
      lastTestedAt: Date.now(),
      lastError: undefined,
    });
    return {
      ok: true,
      latencyMs,
      email: postAuth.email ?? account.email,
      replyPreview: result.stdout.slice(0, 120),
      account: updated,
    };
  }

  const errText =
    result.stderr.split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 260) ||
    (result.code === null ? '连接超时（45s），请检查代理或重新登录' : `gemini 退出码 ${result.code}`);
  const updated = updateGeminiAccountStatus(id, {
    email: postAuth.email ?? account.email,
    lastTestedAt: Date.now(),
    lastError: errText,
  });
  return {
    ok: false,
    latencyMs,
    email: postAuth.email ?? account.email,
    error: errText,
    account: updated,
  };
}

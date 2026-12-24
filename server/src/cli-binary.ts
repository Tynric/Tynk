import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function needsWindowsShell(binPath: string): boolean {
  return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(binPath);
}

/**
 * Hub-internal secrets that must NEVER be inherited by spawned CLI agents or workbench shells.
 */
const STRIPPED_CHILD_ENV_KEYS = [
  'TYNK_DESKTOP_BRIDGE_TOKEN',
  'TYNK_DESKTOP_BRIDGE_URL',
  'ROUNDTABLE_TOKEN',
  'MUSE_PROXY',
] as const;

function collectNvmBinDirs(home: string): string[] {
  const versionsDir = path.join(home, '.nvm', 'versions', 'node');
  try {
    if (!fs.existsSync(versionsDir)) return [];
    const entries = fs
      .readdirSync(versionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return entries.slice(0, 6).map((ver) => path.join(versionsDir, ver, 'bin'));
  } catch {
    return [];
  }
}

function collectFnmBinDirs(home: string): string[] {
  const dirs: string[] = [];
  const candidates = [
    path.join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    path.join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'),
    path.join(home, '.fnm', 'aliases', 'default', 'bin'),
  ];
  for (const d of candidates) {
    try {
      if (fs.existsSync(d)) dirs.push(d);
    } catch {
      // ignore
    }
  }
  return dirs;
}

/**
 * Centralized list of common CLI binary directories across macOS/Linux/Windows
 * (including nvm, fnm, volta, bun, pnpm, npm-global, cargo, homebrew, Antigravity, etc.).
 */
export function getExtraBinDirs(name?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = os.homedir();
  const isWin = process.platform === 'win32';
  if (isWin) {
    return [
      path.join(home, '.local', 'bin'),
      ...(name ? [path.join(home, `.${name}`, 'bin')] : []),
      path.join(home, '.grok', 'bin'),
      path.join(home, '.cargo', 'bin'),
      ...(env.APPDATA ? [path.join(env.APPDATA, 'npm')] : []),
      ...(env.LOCALAPPDATA
        ? [
            path.join(env.LOCALAPPDATA, 'pnpm'),
            path.join(env.LOCALAPPDATA, 'Programs'),
            path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'),
          ]
        : []),
    ];
  }

  return [
    path.join(home, '.local', 'bin'),
    path.join(home, 'bin'),
    ...(name ? [path.join(home, `.${name}`, 'bin')] : []),
    path.join(home, '.grok', 'bin'),
    path.join(home, '.kimi-code', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.claude', 'local', 'bin'),
    path.join(home, '.gemini', 'antigravity', 'bin'),
    path.join(home, 'Library', 'Application Support', 'Antigravity', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.yarn', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.cargo', 'bin'),
    ...collectFnmBinDirs(home),
    ...collectNvmBinDirs(home),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
}

/**
 * Build a sanitized child-process environment with common CLI install directories prepended
 * and Hub-internal secrets stripped.
 */
export function buildChildEnv(
  extra: Record<string, string | undefined> = {},
  resolvedBinPath?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_CHILD_ENV_KEYS) {
    delete env[key];
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }

  const isWin = process.platform === 'win32';
  const binDir = resolvedBinPath ? path.dirname(resolvedBinPath) : null;
  const prepend = [...(binDir ? [binDir] : []), ...getExtraBinDirs(undefined, env)];

  const pathKey = isWin
    ? Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path'
    : 'PATH';
  const current = env[pathKey] || env.PATH || '';
  const merged = [...prepend, ...current.split(path.delimiter).filter(Boolean)];
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const dir of merged) {
    const key = isWin ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(dir);
    }
  }
  env[pathKey] = deduped.join(path.delimiter);
  if (isWin && pathKey !== 'PATH' && 'PATH' in env) {
    delete env.PATH;
  }
  return env;
}

export function lookupBinary(name: string): string | null {
  const isWin = process.platform === 'win32';
  const extList = isWin
    ? Array.from(
        new Set(
          (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .map((e) => e.trim().toLowerCase())
            .filter(Boolean)
            .concat(['.exe', '.cmd', '.bat']),
        ),
      )
    : [''];

  const currentPathDirs = (process.env.PATH || '')
    .split(path.delimiter)
    .filter((d) => path.isAbsolute(d));

  const dirs = [...currentPathDirs, ...getExtraBinDirs(name)];

  const seen = new Set<string>();
  const hasExt = isWin && /\.[a-z0-9]+$/i.test(name);
  for (const dir of dirs) {
    if (!dir) continue;
    const names = hasExt ? [name] : isWin ? extList.map((ext) => `${name}${ext}`).concat(name) : [name];
    for (const fileName of names) {
      const candidate = path.join(dir, fileName);
      const key = isWin ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        fs.accessSync(candidate, isWin ? fs.constants.F_OK : fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

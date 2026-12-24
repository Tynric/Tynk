import { execFile } from 'node:child_process';
import http from 'node:http';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ParsedProxyResult {
  proxyUrl: string | null;
  socksOnly: boolean;
  raw: string;
}

export interface ResolvedProxyInfo extends ParsedProxyResult {
  source: 'bridge' | 'win-registry' | 'env' | 'none';
  checkedAt: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const CACHE_TTL_MS = 8_000;

let lastInfo: ResolvedProxyInfo | null = null;
let appliedProxyUrl: string | null = null;
let restoreGlobalProxy: (() => void) | null = null;
let pendingSync: Promise<ResolvedProxyInfo> | null = null;

function isLoopbackUrl(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

export function mergeNoProxy(existing?: string): string {
  const required = ['127.0.0.1', 'localhost', '::1'];
  const items = (existing || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const seen = new Set(items.map((s) => s.toLowerCase()));
  for (const host of required) {
    if (!seen.has(host)) {
      items.push(host);
      seen.add(host);
    }
  }
  return items.join(',');
}

/**
 * Parse Chromium / Electron `session.resolveProxy(url)` PAC-format output.
 * Examples:
 *   "DIRECT"
 *   "PROXY 127.0.0.1:7897; DIRECT"
 *   "HTTPS proxy.corp.com:8443"
 *   "SOCKS5 127.0.0.1:10808; PROXY 127.0.0.1:10809"
 *   "SOCKS5 127.0.0.1:10808"
 */
export function parsePacProxyString(rawInput: string): ParsedProxyResult {
  const raw = String(rawInput || '').trim();
  if (!raw) return { proxyUrl: null, socksOnly: false, raw: '' };

  let sawSocks = false;
  for (const segment of raw.split(';')) {
    const part = segment.trim();
    if (!part) continue;
    const match = /^([A-Za-z0-9_-]+)\s+(.+)$/.exec(part);
    if (!match) continue;
    const scheme = match[1]!.toUpperCase();
    const target = match[2]!.trim().replace(/^\/+|\/+$/g, '');
    if (!target) continue;

    if (scheme === 'PROXY' || scheme === 'HTTP') {
      const url = /^https?:\/\//i.test(target) ? target : `http://${target}`;
      return { proxyUrl: url, socksOnly: false, raw };
    }
    if (scheme === 'HTTPS') {
      const url = /^https?:\/\//i.test(target) ? target : `https://${target}`;
      return { proxyUrl: url, socksOnly: false, raw };
    }
    if (scheme === 'SOCKS' || scheme === 'SOCKS4' || scheme === 'SOCKS5') {
      sawSocks = true;
    }
  }

  return { proxyUrl: null, socksOnly: sawSocks, raw };
}

/**
 * Parse Windows Registry `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings`
 * output from `reg.exe query`.
 */
export function parseWindowsRegistryProxy(regOutput: string): { enabled: boolean } & ParsedProxyResult {
  const enableMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i.exec(regOutput);
  const enabled = enableMatch ? parseInt(enableMatch[1]!, 16) !== 0 : false;
  if (!enabled) {
    return { enabled: false, proxyUrl: null, socksOnly: false, raw: '' };
  }

  const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(regOutput);
  const raw = (serverMatch?.[1] || '').trim();
  if (!raw) {
    return { enabled: true, proxyUrl: null, socksOnly: false, raw: '' };
  }

  // Formats:
  //   "127.0.0.1:7897"
  //   "http://127.0.0.1:7897"
  //   "http=127.0.0.1:7897;https=127.0.0.1:7897;socks=127.0.0.1:7898"
  //   "socks=127.0.0.1:10808"
  if (!raw.includes('=')) {
    if (/^socks\d*:\/\//i.test(raw)) {
      return { enabled: true, proxyUrl: null, socksOnly: true, raw };
    }
    const url = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
    return { enabled: true, proxyUrl: url, socksOnly: false, raw };
  }

  const map = new Map<string, string>();
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim().toLowerCase();
    const v = part.slice(idx + 1).trim();
    if (k && v) map.set(k, v);
  }

  const preferred = map.get('https') || map.get('http');
  if (preferred) {
    const url = /^https?:\/\//i.test(preferred) ? preferred : `http://${preferred}`;
    return { enabled: true, proxyUrl: url, socksOnly: false, raw };
  }

  if (map.has('socks') || map.has('socks5') || map.has('socks4')) {
    return { enabled: true, proxyUrl: null, socksOnly: true, raw };
  }

  return { enabled: true, proxyUrl: null, socksOnly: false, raw };
}

function getExplicitEnvProxy(): string | null {
  const v =
    process.env.HTTPS_PROXY?.trim() ||
    process.env.https_proxy?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    process.env.http_proxy?.trim() ||
    '';
  if (!v) return null;
  if (/^socks\d*:\/\//i.test(v)) return null;
  return /^https?:\/\//i.test(v) ? v : `http://${v}`;
}

function applyGlobalProxy(proxyUrl: string | null): void {
  const setGlobalProxyFromEnv = (http as unknown as {
    setGlobalProxyFromEnv?: (proxyEnv?: Record<string, string | undefined>) => () => void;
  }).setGlobalProxyFromEnv;
  if (typeof setGlobalProxyFromEnv !== 'function') return;

  if (proxyUrl === appliedProxyUrl) return;

  if (restoreGlobalProxy) {
    try {
      restoreGlobalProxy();
    } catch {
      // ignore
    }
    restoreGlobalProxy = null;
  }

  appliedProxyUrl = proxyUrl;
  if (!proxyUrl) return;

  try {
    restoreGlobalProxy = setGlobalProxyFromEnv({
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: mergeNoProxy(process.env.NO_PROXY || process.env.no_proxy),
    });
  } catch {
    appliedProxyUrl = null;
  }
}

async function resolveViaDesktopBridge(targetUrl: string): Promise<ParsedProxyResult | null> {
  const bridgeUrl = process.env.TYNK_DESKTOP_BRIDGE_URL?.trim();
  const bridgeToken = process.env.TYNK_DESKTOP_BRIDGE_TOKEN?.trim();
  if (!bridgeUrl || !bridgeToken) return null;

  try {
    const res = await fetch(`${bridgeUrl.replace(/\/+$/, '')}/resolve-proxy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Tynk-Bridge-Token': bridgeToken,
      },
      body: JSON.stringify({ url: targetUrl }),
      signal: AbortSignal.timeout(2_000),
    });
    if (!res.ok) return null;
    const json = (await res.json().catch(() => null)) as
      | { ok?: boolean; raw?: string; proxyUrl?: string | null; socksOnly?: boolean }
      | null;
    if (!json || !json.ok) return null;
    if (typeof json.raw === 'string') {
      const parsed = parsePacProxyString(json.raw);
      return {
        proxyUrl: typeof json.proxyUrl === 'string' && json.proxyUrl ? json.proxyUrl : parsed.proxyUrl,
        socksOnly: Boolean(json.socksOnly ?? parsed.socksOnly),
        raw: json.raw,
      };
    }
    return {
      proxyUrl: typeof json.proxyUrl === 'string' && json.proxyUrl ? json.proxyUrl : null,
      socksOnly: Boolean(json.socksOnly),
      raw: '',
    };
  } catch {
    return null;
  }
}

async function resolveViaWindowsRegistry(): Promise<ParsedProxyResult | null> {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 2_000, windowsHide: true },
    );
    const parsed = parseWindowsRegistryProxy(stdout);
    if (!parsed.enabled) return { proxyUrl: null, socksOnly: false, raw: '' };
    return { proxyUrl: parsed.proxyUrl, socksOnly: parsed.socksOnly, raw: parsed.raw };
  } catch {
    return null;
  }
}

export async function syncSystemProxy(
  targetUrl = `https://${'muse'}.${'ai'}/`,
  opts?: { force?: boolean },
): Promise<ResolvedProxyInfo> {
  if (isLoopbackUrl(targetUrl)) {
    return (
      lastInfo ?? {
        proxyUrl: null,
        socksOnly: false,
        raw: '',
        source: 'none',
        checkedAt: Date.now(),
      }
    );
  }

  const now = Date.now();
  if (!opts?.force && lastInfo && now - lastInfo.checkedAt < CACHE_TTL_MS) {
    return lastInfo;
  }

  if (pendingSync && !opts?.force) {
    return pendingSync;
  }

  const task = (async (): Promise<ResolvedProxyInfo> => {
    const envProxy = getExplicitEnvProxy();

    // 1. Prefer live OS/PAC proxy resolved by Electron desktop bridge (tracks runtime toggles like Clash/v2rayN).
    // When bridge is available, it is authoritative — never flap back to stale startup envProxy when disabled.
    const bridged = await resolveViaDesktopBridge(targetUrl);
    if (bridged) {
      const effectiveProxy = bridged.proxyUrl || null;
      applyGlobalProxy(effectiveProxy);
      const info: ResolvedProxyInfo = {
        proxyUrl: effectiveProxy,
        socksOnly: !effectiveProxy && bridged.socksOnly,
        raw: bridged.raw,
        source: 'bridge',
        checkedAt: Date.now(),
      };
      lastInfo = info;
      return info;
    }

    // 2. Explicit environment proxy variables (HTTPS_PROXY / HTTP_PROXY).
    if (envProxy) {
      applyGlobalProxy(envProxy);
      const info: ResolvedProxyInfo = {
        proxyUrl: envProxy,
        socksOnly: false,
        raw: envProxy,
        source: 'env',
        checkedAt: Date.now(),
      };
      lastInfo = info;
      return info;
    }

    // 3. Fallback: Windows Registry system proxy when Hub runs standalone on Windows.
    const reg = await resolveViaWindowsRegistry();
    if (reg) {
      applyGlobalProxy(reg.proxyUrl);
      const info: ResolvedProxyInfo = {
        proxyUrl: reg.proxyUrl,
        socksOnly: reg.socksOnly,
        raw: reg.raw,
        source: 'win-registry',
        checkedAt: Date.now(),
      };
      lastInfo = info;
      return info;
    }

    applyGlobalProxy(null);
    const info: ResolvedProxyInfo = {
      proxyUrl: null,
      socksOnly: false,
      raw: '',
      source: 'none',
      checkedAt: Date.now(),
    };
    lastInfo = info;
    return info;
  })();

  pendingSync = task;
  try {
    return await task;
  } finally {
    if (pendingSync === task) pendingSync = null;
  }
}

export function getLastProxyInfo(): ResolvedProxyInfo | null {
  return lastInfo;
}

export function formatProxyNetworkHint(): string {
  const info = lastInfo;
  if (info?.socksOnly) {
    return '（检测到系统仅启用了 SOCKS 代理，请在代理软件开启 HTTP/混合代理端口或 TUN 模式后重试）';
  }
  if (process.platform === 'win32' && !info?.proxyUrl) {
    return '（如使用了 Clash / v2rayN 等代理工具，请确认已开启「系统代理」或 TUN 模式后重试）';
  }
  return '';
}

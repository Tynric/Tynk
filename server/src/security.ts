import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';

const EXACT_LOCAL_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

export function isLoopbackAddress(ip: string | undefined | null): boolean {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function isExactLocalHostHeader(host: string | undefined | null): boolean {
  if (!host) return false;
  return EXACT_LOCAL_HOST_RE.test(host.trim());
}

export function parseOriginHost(origin: string | undefined | null): string | null {
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.host.toLowerCase();
  } catch {
    return null;
  }
}

export function isSameSiteBrowserRequest(
  origin: string | undefined | null,
  host: string | undefined | null,
  secFetchSite: string | undefined | null,
): boolean {
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  if (!origin) return true;
  const originHost = parseOriginHost(origin);
  if (!originHost || !host) return false;
  return originHost === host.trim().toLowerCase();
}

export function isAllowedCorsOrigin(origin: string | undefined | null, port: number): string | null {
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    if (!isLocal) return null;
    const allowedPorts = new Set([String(port), '5173', '5174', '4173']);
    const p = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    if (allowedPorts.has(p)) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Constant-time secret string comparison using SHA-256 digests so length differences
 * never leak via timing or throw in crypto.timingSafeEqual.
 */
export function safeTokenEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/**
 * Signed short-lived per-file media URL tokens so external tools never receive the master ACCESS_TOKEN.
 */
export function signMediaToken(
  roomId: string,
  filePath: string,
  secret: string,
  ttlSeconds = 60 * 60 * 6,
): { exp: number; sig: string } {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const normalized = filePath.replace(/^\/+/, '');
  const payload = `media:v1:${roomId}:${normalized}:${exp}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { exp, sig };
}

export function verifyMediaToken(
  roomId: string,
  filePath: string,
  expRaw: string | undefined | null,
  sigRaw: string | undefined | null,
  secret: string,
): boolean {
  if (!expRaw || !sigRaw || !secret) return false;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const normalized = filePath.replace(/^\/+/, '');
  const payload = `media:v1:${roomId}:${normalized}:${exp}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return safeTokenEqual(sigRaw, expected);
}

/**
 * Active/executable MIME types that must never render inline on the Hub origin.
 */
const ACTIVE_DANGEROUS_EXTS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.svgz',
  '.xml',
  '.xsl',
  '.xslt',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.swf',
  '.mhtml',
]);

export function safeInlineMediaHeaders(
  filePath: string,
  mimeType: string,
): { contentType: string; extraHeaders: Record<string, string> } {
  const ext = path.extname(filePath).toLowerCase();
  const lowerMime = mimeType.toLowerCase();
  const isDangerous =
    ACTIVE_DANGEROUS_EXTS.has(ext) ||
    lowerMime.includes('text/html') ||
    lowerMime.includes('image/svg') ||
    lowerMime.includes('application/xhtml') ||
    lowerMime.includes('application/xml') ||
    lowerMime.includes('text/xml') ||
    lowerMime.includes('javascript');

  if (isDangerous) {
    const safeName = path.basename(filePath).replace(/["\r\n\\]/g, '_');
    return {
      contentType: 'application/octet-stream',
      extraHeaders: {
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      },
    };
  }

  return {
    contentType: mimeType,
    extraHeaders: {
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; media-src 'self'; img-src 'self' data:; style-src 'none'; script-src 'none'; sandbox",
    },
  };
}

/**
 * Safe non-executable extensions allowed for OS `open` (everything else downgrades to `reveal`).
 */
const SAFE_OS_OPEN_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.heic', '.heif', '.tiff', '.tif',
  '.mp4', '.mov', '.webm', '.mkv', '.m4v',
  '.mp3', '.wav', '.m4a', '.ogg', '.aac', '.flac',
  '.pdf', '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.yaml', '.yml', '.toml', '.ini', '.log',
  '.srt', '.vtt', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.rtf',
  '.ts', '.tsx', '.css', '.scss', '.less', '.py', '.rb', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.swift', '.kt', '.sql',
]);

export function effectiveOpenLocalMode(fullPath: string, requested: 'open' | 'reveal'): 'open' | 'reveal' {
  if (requested === 'reveal') return 'reveal';
  const ext = path.extname(fullPath).toLowerCase();
  if (!ext || !SAFE_OS_OPEN_EXTS.has(ext)) {
    return 'reveal';
  }
  return 'open';
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateOrReservedIpv4(ip);
  if (version === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::' || norm === '::1') return true;
    if (norm.startsWith('::ffff:')) {
      return isPrivateOrReservedIpv4(norm.slice('::ffff:'.length));
    }
    if (norm.startsWith('fc') || norm.startsWith('fd')) return true; // ULA
    if (norm.startsWith('fe8') || norm.startsWith('fe9') || norm.startsWith('fea') || norm.startsWith('feb')) {
      return true; // Link-local
    }
    if (norm.startsWith('ff')) return true; // Multicast
    return false;
  }
  return true;
}

/**
 * SSRF guard: validates URL scheme, rejects localhost/private/metadata IPs after DNS lookup.
 */
export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('无效的 URL 格式');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http/https 链接');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL 不允许包含内嵌凭据');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    throw new Error('禁止访问本机或内网地址');
  }
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new Error('禁止访问本机、私网或云元数据 IP 地址');
    }
    return parsed;
  }
  const records = await dns.lookup(hostname, { all: true, verbatim: true }).catch(() => []);
  if (records.length === 0) {
    throw new Error(`无法解析目标主机: ${hostname}`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('目标域名解析到本机或内网地址，已拦截');
    }
  }
  return parsed;
}

/**
 * Fetch external URL with manual redirect validation to prevent redirect-based SSRF.
 */
export async function fetchSafeExternalUrl(
  rawUrl: string,
  init: RequestInit = {},
  maxRedirects = 5,
): Promise<Response> {
  let current = rawUrl;
  for (let i = 0; i <= maxRedirects; i++) {
    await assertSafeExternalUrl(current);
    const resp = await fetch(current, { ...init, redirect: 'manual' });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) return resp;
      current = new URL(location, current).toString();
      continue;
    }
    return resp;
  }
  throw new Error('重定向次数过多');
}

/**
 * Simple in-memory per-IP sliding window rate limiter.
 */
export function createRateLimiter(maxHits: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string): boolean => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const list = (hits.get(key) || []).filter((ts) => ts > cutoff);
    if (list.length >= maxHits) {
      hits.set(key, list);
      return false;
    }
    list.push(now);
    hits.set(key, list);
    if (hits.size > 2000) {
      for (const [k, v] of hits.entries()) {
        if (!v.length || v[v.length - 1] <= cutoff) hits.delete(k);
      }
    }
    return true;
  };
}

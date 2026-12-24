import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from '../data-dir.js';

export interface MuseQuotaInfo {
  percentUsed: number;
  percentRemaining: number;
  tierName?: string;
  tierCode?: string;
  isPaid?: boolean;
  quotaStatus?: string;
  resetsAt?: number;
  statusSubtitle?: string;
  usageRowLabel?: string;
  usageRowValueLabel?: string;
  topupBalance?: number;
  topupTotal?: number;
  topupUsedPercent?: number;
  topupRemainingTokens?: number;
  topupTotalTokens?: number;
  topupRowLabel?: string;
  topupRowValueLabel?: string;
  fetchedAt: number;
  error?: string;
}

export interface StoredMuseCloudAccount {
  identityRevision?: string;
  id: string;
  name: string;
  cookieHeader: string;
  nodeId: string;
  enabled: boolean;
  viewerId?: string;
  vmName?: string;
  quota?: MuseQuotaInfo;
  lastTestedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface PublicMuseCloudAccount {
  id: string;
  name: string;
  enabled: boolean;
  hasCookie: boolean;
  cookieNames: string[];
  identityRevision?: string;
  viewerId?: string;
  vmName?: string;
  quota?: MuseQuotaInfo;
  lastTestedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

const DATA_FILE = resolveDataPath('muse-cloud.json');

/**
 * Parse cookies from any common paste format:
 * 1. Raw Cookie header: `hatch_sess=...; hatch_gw=...` (with or without leading `Cookie:`)
 * 2. cURL command: `-H 'cookie: ...'` or `-b '...'`
 * 3. JSON export from Cookie-Editor / Chrome DevTools: `[{"name":"hatch_sess","value":"..."}]`
 * 4. Key-value JSON object: `{"hatch_sess":"..."}`
 */
export function parseMuseCookieInput(raw: string): { cookieHeader: string; cookieNames: string[] } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Cookie 不能为空 · Cookie input cannot be empty');

  const pairs = new Map<string, string>();

  // Try JSON formats first
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.name === 'string' && typeof item.value === 'string') {
            const name = item.name.trim();
            if (name) pairs.set(name, item.value.trim());
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && k.trim()) pairs.set(k.trim(), v.trim());
        }
      }
    } catch {
      // Fall through to header/cURL parser
    }
  }

  // Try cURL extraction if no JSON cookies found
  let headerSource = trimmed;
  if (pairs.size === 0 && /\bcurl\b/i.test(trimmed)) {
    const match =
      /(?:-H|--header)\s+['"]cookie:\s*([^'"]+)['"]/i.exec(trimmed) ||
      /(?:-b|--cookie)\s+['"]([^'"]+)['"]/i.exec(trimmed);
    if (match?.[1]) {
      headerSource = match[1].trim();
    }
  }

  if (pairs.size === 0) {
    const cleaned = headerSource.replace(/^cookie:\s*/i, '').replace(/[\r\n]+/g, '; ');
    for (const part of cleaned.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      if (name && val && !/^path$|^domain$|^expires$|^max-age$|^samesite$|^secure$|^httponly$/i.test(name)) {
        pairs.set(name, val);
      }
    }
  }

  if (pairs.size === 0) {
    throw new Error('未能识别有效的 Cookie，请粘贴 Cookie 头、cURL 命令或 Cookie-Editor JSON');
  }

  const cookieNames = Array.from(pairs.keys());
  const cookieHeader = Array.from(pairs.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return { cookieHeader, cookieNames };
}

function readAll(): StoredMuseCloudAccount[] {
  try {
    if (!fs.existsSync(DATA_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter((item) => item && typeof item.id === 'string' && typeof item.cookieHeader === 'string');
  } catch {
    return [];
  }
}

function writeAll(list: StoredMuseCloudAccount[]): void {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${DATA_FILE}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, DATA_FILE);
}

function toPublic(a: StoredMuseCloudAccount): PublicMuseCloudAccount {
  const cookieNames = a.cookieHeader
    .split(';')
    .map((p) => p.split('=')[0]?.trim())
    .filter((x): x is string => Boolean(x));
  return {
    id: a.id,
    name: a.name,
    enabled: a.enabled,
    hasCookie: Boolean(a.cookieHeader.trim()),
    cookieNames,
    identityRevision: a.identityRevision,
    viewerId: a.viewerId,
    vmName: a.vmName,
    quota: a.quota,
    lastTestedAt: a.lastTestedAt,
    lastError: a.lastError,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  };
}

export function listPublicMuseCloudAccounts(): PublicMuseCloudAccount[] {
  return readAll().map(toPublic);
}

export function getMuseCloudAccountById(id?: string): StoredMuseCloudAccount | null {
  if (!id) return null;
  return readAll().find((a) => a.id === id) ?? null;
}

let museRoundRobinCursor = 0;

export function listEnabledMuseCloudAccounts(): StoredMuseCloudAccount[] {
  return readAll().filter((a) => a.enabled && a.cookieHeader.trim());
}

const cooling = new Map<string,number>();
export function markMuseExhausted(id:string) { cooling.set(id,Date.now()+15*60000); }
export function availableMuseAccount(preferredId?:string) {
  return usableMuseAccounts().find(a=>!preferredId||a.id===preferredId);
}
function usableMuseAccounts(){
  return listEnabledMuseCloudAccounts().filter(a=>{
    const q=a.quota
    return (cooling.get(a.id)??0)<=Date.now() && !(q && !q.error && Date.now()-q.fetchedAt<300000 &&
      q.percentRemaining<=0 && (q.topupRemainingTokens ?? 0)<=0)
  });
}

export function findDefaultMuseCloudAccount(): StoredMuseCloudAccount | null {
  return listEnabledMuseCloudAccounts()[0] ?? null;
}

export function selectMuseCloudAccount(preferredId?: string): StoredMuseCloudAccount | null {
  if (preferredId) return availableMuseAccount(preferredId) ?? null;
  const enabled = usableMuseAccounts();
  if (enabled.length === 0) return null;
  const chosen = enabled[museRoundRobinCursor % enabled.length]!;
  museRoundRobinCursor = (museRoundRobinCursor + 1) % enabled.length;
  return chosen;
}

export function findMuseCloudAccountByViewerId(viewerId?: string): StoredMuseCloudAccount | null {
  const target = viewerId?.trim();
  if (!target) return null;
  return readAll().find((a) => a.viewerId && a.viewerId.trim() === target) ?? null;
}

export function nextMuseCloudAccountName(preferred?: string): string {
  const existing = new Set(readAll().map((a) => a.name.trim().toLowerCase()));
  const base = preferred?.trim();
  if (base && !existing.has(base.toLowerCase())) return base;
  for (let i = 1; i < 1000; i++) {
    const candidate = `Muse ${i}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }
  return `Muse ${Date.now().toString(36).slice(-4)}`;
}

export function hasConfiguredMuseCloud(): boolean {
  return listEnabledMuseCloudAccounts().length > 0;
}

export function upsertMuseCloudAccount(input: {
  id?: string;
  name: string;
  cookieInput?: string;
  enabled?: boolean;
}): PublicMuseCloudAccount {
  const list = readAll();
  const cleanName = input.name.trim();
  if (!cleanName) throw new Error('请填写账号名称 · Account name is required');

  const existing = input.id ? list.find((a) => a.id === input.id) : undefined;
  const hasNewCookie = Boolean(input.cookieInput && input.cookieInput.trim());
  let cookieHeader = existing?.cookieHeader ?? '';
  if (hasNewCookie) {
    cookieHeader = parseMuseCookieInput(input.cookieInput!).cookieHeader;
  }
  if (!cookieHeader) {
    throw new Error('请粘贴 muse.ai 登录 Cookie · Please paste your muse.ai Cookie');
  }

  const now = Date.now();
  const id = existing?.id ?? `muse-${crypto.randomBytes(5).toString('hex')}`;
  if (hasNewCookie) {
    cooling.delete(id);
  }
  const record: StoredMuseCloudAccount = {
    id,
    name: cleanName,
    cookieHeader,
    nodeId: existing?.nodeId ?? crypto.randomUUID(),
    enabled: input.enabled ?? existing?.enabled ?? true,
    viewerId: hasNewCookie ? undefined : existing?.viewerId,
    identityRevision: hasNewCookie ? crypto.randomUUID() : existing?.identityRevision,
    vmName: hasNewCookie ? undefined : existing?.vmName,
    quota: hasNewCookie ? undefined : existing?.quota,
    lastTestedAt: hasNewCookie ? undefined : existing?.lastTestedAt,
    lastError: hasNewCookie ? undefined : existing?.lastError,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  const next = existing ? list.map((a) => (a.id === existing.id ? record : a)) : [...list, record];
  writeAll(next);
  return toPublic(record);
}

export function updateMuseCloudAccountStatus(
  id: string,
  patch: Partial<Pick<StoredMuseCloudAccount, 'name' | 'viewerId' | 'vmName' | 'quota' | 'lastTestedAt' | 'lastError' | 'enabled'>>,
): PublicMuseCloudAccount | null {
  const list = readAll();
  const idx = list.findIndex((a) => a.id === id);
  if (idx < 0) return null;
  const cleanPatch: typeof patch = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v !== undefined || k === 'lastError') {
      (cleanPatch as Record<string, unknown>)[k] = v;
    }
  }
  if (typeof cleanPatch.name === 'string') {
    const trimmed = cleanPatch.name.trim();
    if (trimmed) cleanPatch.name = trimmed;
    else delete cleanPatch.name;
  }
  const updated: StoredMuseCloudAccount = {
    ...list[idx]!,
    ...cleanPatch,
    updatedAt: Date.now(),
  };
  list[idx] = updated;
  writeAll(list);
  return toPublic(updated);
}

export function deleteMuseCloudAccount(id: string): boolean {
  const list = readAll();
  const next = list.filter((a) => a.id !== id);
  if (next.length === list.length) return false;
  writeAll(next);
  return true;
}

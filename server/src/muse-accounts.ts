import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { parseMuseQuota } from './muse-usage.js';
import type { LiveClientQuota } from './usage-sync.js';

const tokens = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional();
const balance = z
  .object({
    totalTokens: tokens,
    remainingTokens: tokens,
    usedTokens: tokens,
    approximate: z.boolean().optional(),
    weeklyUsedPercent: z.number().min(0).max(100).optional(),
    weeklyResetLabel: z
      .string()
      .regex(/^(?:[1-9]|1[0-2])月(?:[1-9]|[12]\d|3[01])日$/)
      .optional(),
    extraUsedPercent: z.number().min(0).max(100).optional(),
    neverExpires: z.boolean().optional(),
    freePlan: z.boolean().optional(),
  })
  .strict();
const report = z
  .object({
    manualSnapshot: z.boolean().optional(),
    sentAt: z.number().int().positive(),
    asOfMs: z.number().int().positive().optional(),
    balance: balance.optional(),
    status: z.enum(['ok', 'login', 'unavailable']),
  })
  .strict();
type Binding = { id: string; digest?: string; manual?: { sentAt: number; quota: LiveClientQuota } };
const hash = (key: string) => createHash('sha256').update(key).digest('hex');
const lifetime = 300_000;
type Snapshot = Record<string, LiveClientQuota>;

// Keep key digests and the last manual snapshot outside chat and public history. Automatic readings expire.
export class MuseAccounts {
  private file: string;
  private bindings: Binding[] = [];
  private latest = new Map<string, { sentAt: number; quota: LiveClientQuota }>();
  private listeners = new Set<(s: Snapshot) => void>();
  private expiry?: ReturnType<typeof setTimeout>;
  constructor(
    dir: string,
    private active: (id: string) => boolean,
  ) {
    this.file = path.join(dir, 'muse-accounts.json');
    if (fs.existsSync(this.file)) {
      try {
        const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (!Array.isArray(saved)) throw Error();
        this.bindings = saved.filter((item) => typeof item?.id === 'string');
        for (const b of this.bindings) if (b.manual?.quota?.manualSnapshot) this.latest.set(b.id, b.manual);
      } catch {
        console.warn('Could not read Muse bindings. Please reconnect Muse accounts.');
      }
    }
  }

  bind(id: string, mode: 'local' | 'remote' | 'off', save?: (key: string) => void) {
    const key = mode === 'remote' ? randomBytes(32).toString('hex') : undefined;
    if (key) save?.(key);
    const next = this.bindings.filter((b) => b.id !== id && (mode !== 'local' || b.digest) && this.active(b.id));
    if (mode !== 'off') next.push({ id, digest: key ? hash(key) : undefined });
    this.save(next);
    this.latest.delete(id);
    this.publish();
    return key;
  }

  private save(next: Binding[]) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.' + randomBytes(6).toString('hex');
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, this.file);
    this.bindings = next;
  }

  receive(key: string, body: unknown) {
    const digest = hash(key);
    const digestBuf = Buffer.from(digest, 'hex');
    const b = this.bindings.find((item) => {
      if (!item.digest) return false;
      try {
        const itemBuf = Buffer.from(item.digest, 'hex');
        return itemBuf.length === digestBuf.length && timingSafeEqual(itemBuf, digestBuf);
      } catch {
        return false;
      }
    });
    if (!b || !this.active(b.id)) return 403;
    const result = report.safeParse(body);
    const now = Date.now();
    if (!result.success || Math.abs(now - result.data.sentAt) > lifetime) return 400;
    const data = result.data;
    const last = this.latest.get(b.id);
    if ((last?.sentAt ?? 0) >= data.sentAt) return 409;
    const parsed = parseMuseQuota(data, now);
    if (data.status === 'ok' && (!data.balance || !parsed.synced)) return 400;
    if (data.status === 'ok' && last?.quota.synced && parsed.updatedAt < last.quota.updatedAt) return 409;
    const login = data.status === 'login';
    const quota: LiveClientQuota =
      data.status === 'ok'
        ? {
            ...parsed,
            source: 'muse-remote',
            checkedAt: now,
            manualSnapshot: data.manualSnapshot,
            note: data.manualSnapshot ? '手动上报 · 历史读数' : '成员自行上报 · 每 2 分钟',
            noteEn: data.manualSnapshot ? 'Manual snapshot' : 'Self-reported · Every 2 min',
          }
        : {
            source: 'muse-remote',
            synced: false,
            checkedAt: now,
            updatedAt: now,
            note: login ? '请在对方环境运行 muse login' : '对方暂未查到额度',
            noteEn: login ? 'Run muse login on the reporting device' : 'No quota on the reporting device',
          };
    const reading = { sentAt: data.sentAt, quota };
    if (quota.manualSnapshot || b.manual) {
      this.save(
        this.bindings.map((item) =>
          item === b ? { ...b, manual: quota.manualSnapshot ? reading : undefined } : item,
        ),
      );
    }
    this.latest.set(b.id, reading);
    this.publish();
    return 200;
  }

  snapshot(now = Date.now()): Snapshot {
    const result: Snapshot = {};
    for (const b of this.bindings) {
      if (!this.active(b.id)) continue;
      const key = 'muse:' + b.id;
      const q = this.latest.get(b.id)?.quota;
      const waiting: LiveClientQuota = {
        source: b.digest ? 'muse-remote' : 'muse-local',
        synced: false,
        updatedAt: q?.updatedAt ?? 0,
        note: q ? '已超过 5 分钟未上报' : '等待成员上报',
        noteEn: q ? 'No report for 5 min' : 'Waiting for first report',
      };
      result[key] = !q || (!q.manualSnapshot && now - (q.checkedAt ?? 0) >= lifetime) ? waiting : q;
    }
    return result;
  }

  subscribe(fn: (s: Snapshot) => void) {
    this.listeners.add(fn);
    fn(this.snapshot());
    return () => {
      this.listeners.delete(fn);
    };
  }

  private publish() {
    const now = Date.now();
    const snapshot = this.snapshot(now);
    for (const fn of this.listeners) fn(snapshot);
    clearTimeout(this.expiry);
    const times = Object.values(snapshot)
      .map((q) => (q.checkedAt ?? 0) + lifetime)
      .filter((t) => t > now);
    if (times.length) this.expiry = setTimeout(() => this.publish(), Math.min(...times) - now).unref();
  }
}

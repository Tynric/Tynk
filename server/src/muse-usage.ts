import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import { buildChildEnv, lookupBinary } from './cli-binary.js';
import type { LiveClientQuota, QuotaWindow } from './usage-sync.js';

const exec = promisify(execFile);
export const MUSE_INTERVAL_MS = 120_000;

function unavailable(note: string, noteEn: string): LiveClientQuota {
  return { source: 'muse-cli', synced: false, note, noteEn, updatedAt: Date.now() };
}

function object(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

// Only expose quota data. Do not forward account metadata, login URLs or CLI errors to the UI.
export function parseMuseQuota(raw: unknown, now = Date.now()): LiveClientQuota {
  const data = object(raw);
  const allowance = object(data.allowance ?? data.usage ?? data);
  // Subscription-window percentages and session counters are not token balances.
  const balance = object(allowance.balance ?? allowance);
  const count = (value: unknown) => (typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value);
  const [total, left, used] = [balance.totalTokens, balance.remainingTokens, balance.usedTokens].map(count);
  const invalid = (n: unknown) => n !== undefined && (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0);
  const missing = () =>
    unavailable(
      '未取得实际 Token 数，请使用网页上报或填写实际数字',
      'No token count. Use the web reporter or enter the actual balance.',
    );
  const weekly = object(allowance.weekly);
  const percent = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : undefined;
  const weeklyUsedPercent = percent(balance.weeklyUsedPercent ?? weekly.usedPercent);
  const extraUsedPercent = percent(balance.extraUsedPercent);
  const reset = balance.weeklyResetLabel;
  const weeklyResetLabel =
    typeof reset === 'string' && /^(?:[1-9]|1[0-2])月(?:[1-9]|[12]\d|3[01])日$/.test(reset) ? reset : undefined;
  if (
    [total, left, used].some(invalid) ||
    (left === undefined && used === undefined && weeklyUsedPercent === undefined && extraUsedPercent === undefined)
  )
    return missing();
  let totalTokens = total as number | undefined;
  let remainingTokens = left as number | undefined;
  let usedTokens = used as number | undefined;
  if (remainingTokens !== undefined && usedTokens !== undefined) {
    const sum = remainingTokens + usedTokens;
    if (invalid(sum) || (totalTokens !== undefined && totalTokens !== sum)) return missing();
    totalTokens = sum;
  }
  if (totalTokens !== undefined && (usedTokens !== undefined || remainingTokens !== undefined)) {
    if (remainingTokens === undefined) remainingTokens = totalTokens - usedTokens!;
    usedTokens = totalTokens - remainingTokens;
    if (remainingTokens < 0 || usedTokens < 0) return missing();
  }
  const windows: QuotaWindow[] = [];
  if (weeklyUsedPercent !== undefined) {
    const resetsAt =
      typeof weekly.resetsAtMs === 'number' && weekly.resetsAtMs > now && weekly.resetsAtMs < 8.64e15
        ? weekly.resetsAtMs
        : undefined;
    windows.push({
      label: '周限额',
      labelEn: 'Weekly limit',
      usedPercent: weeklyUsedPercent,
      remainingPercent: Math.round((100 - weeklyUsedPercent) * 100) / 100,
      resetsAt,
    });
  }
  if (extraUsedPercent !== undefined) {
    windows.push({
      label: '额外额度',
      labelEn: 'Additional allowance',
      usedPercent: extraUsedPercent,
      remainingPercent: Math.round((100 - extraUsedPercent) * 100) / 100,
    });
  } else if (totalTokens && remainingTokens !== undefined) {
    const pct = Math.round((remainingTokens / totalTokens) * 10000) / 100;
    windows.push({
      label: 'Token 余额',
      labelEn: 'Token balance',
      remainingPercent: pct,
      usedPercent: Math.round((100 - pct) * 100) / 100,
    });
  }
  const stamp = allowance.asOfMs ?? allowance.observedAtMs ?? data.asOfMs;
  const updatedAt =
    typeof stamp === 'number' && Number.isSafeInteger(stamp) && stamp > 0 ? Math.min(stamp, now) : now;
  return {
    source: 'muse-cli',
    synced: true,
    updatedAt,
    windows,
    balance: {
      totalTokens,
      remainingTokens,
      usedTokens,
      approximate: balance.approximate === true,
      weeklyUsedPercent,
      weeklyResetLabel,
      extraUsedPercent,
      neverExpires: balance.neverExpires === true,
      freePlan: balance.freePlan === true,
    },
    note: 'Muse CLI · 每 2 分钟同步',
    noteEn: 'Muse CLI · Syncs every 2 min',
  };
}

export async function readMuseQuota(): Promise<LiveClientQuota> {
  const bin = lookupBinary('muse');
  if (!bin) return unavailable('未检测到 Muse CLI', 'Muse CLI not found');
  try {
    const { stdout } = await exec(bin, ['usage', '--json'], {
      cwd: os.homedir(),
      timeout: 10_000,
      maxBuffer: 128 * 1024,
      env: buildChildEnv({ MUSE_NO_AUTO_UPDATE: '1', NO_COLOR: '1' }, bin),
    });
    return parseMuseQuota(JSON.parse(stdout));
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    const msg = (e.stderr ?? '') + (e.stdout ?? '');
    if (/not logged in|muse login|unauthenticated|login expired/i.test(msg))
      return unavailable('请在终端运行 muse login，登录后自动同步', 'Run muse login in Terminal to enable sync.');
    if (/no usage data|first use/i.test(msg)) return parseMuseQuota(null);
    if (/unknown (command|subcommand|option)|unrecognized subcommand/i.test(msg))
      return unavailable('请更新 Muse CLI 以支持额度查询', 'Update Muse CLI to enable usage queries.');
    return unavailable('Muse 额度同步失败，稍后自动重试', 'Could not sync Muse quota. Will retry automatically.');
  }
}

type Listener = (quota: LiveClientQuota) => void;

// A single clock and CLI request serve every open owner window, including manual refreshes.
export function createMuseFeed(read = readMuseQuota) {
  const listeners = new Set<Listener>();
  let cache: { checked: number; value: LiveClientQuota } | undefined;
  let pending: Promise<LiveClientQuota> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule() {
    clearTimeout(timer);
    if (!listeners.size || !cache) return;
    const delay = Math.max(0, cache.checked + MUSE_INTERVAL_MS - Date.now());
    timer = setTimeout(() => void get(true), delay);
    timer.unref();
  }

  function get(force = false): Promise<LiveClientQuota> {
    if (pending) return pending;
    if (!force && cache && Date.now() - cache.checked < MUSE_INTERVAL_MS) return Promise.resolve(cache.value);
    const checked = Date.now();
    pending = read()
      .then((value) => {
        value = { ...value, checkedAt: checked };
        cache = { checked, value };
        for (const notify of listeners) notify(value);
        return value;
      })
      .finally(() => {
        pending = undefined;
        schedule();
      });
    return pending;
  }

  function subscribe(notify: Listener) {
    listeners.add(notify);
    if (!pending && cache && Date.now() - cache.checked < MUSE_INTERVAL_MS) {
      notify(cache.value);
      schedule();
    } else void get();
    return () => {
      listeners.delete(notify);
      if (!listeners.size) clearTimeout(timer);
    };
  }
  return { get, subscribe };
}

export const museFeed = createMuseFeed();

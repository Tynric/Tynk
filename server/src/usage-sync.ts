import fs from 'node:fs';
import { museFeed } from './muse-usage.js';
import { fetchMuseCloudQuota } from './muse-cloud/client.js';
import { listEnabledMuseCloudAccounts, updateMuseCloudAccountStatus, type MuseQuotaInfo } from './muse-cloud/store.js';
import os from 'node:os';
import path from 'node:path';
import { buildChildEnv, lookupBinary, needsWindowsShell } from './cli-binary.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface QuotaWindow {
  label: string;
  labelEn?: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: number;
}

export interface LiveClientQuota {
  source: 'codex-local' | 'agy-cli' | 'grok-cli' | 'muse-cli' | 'muse-remote' | 'muse-local' | 'muse-cloud' | 'hub-only';
  synced: boolean;
  note: string;
  noteEn?: string;
  updatedAt: number;
  checkedAt?: number;
  manualSnapshot?: boolean;
  balance?: {
    remainingTokens?: number; totalTokens?: number; usedTokens?: number; approximate?: boolean;
    weeklyUsedPercent?: number; weeklyResetLabel?: string; extraUsedPercent?: number;
    neverExpires?: boolean; freePlan?: boolean;
  };
  windows?: QuotaWindow[];
  lastSessionTokens?: {
    input: number;
    cachedInput?: number;
    output: number;
    total: number;
  };
}

function collectRecentJsonl(dir: string, out: { p: string; m: number }[] = [], depth = 0): { p: string; m: number }[] {
  if (depth > 4 || !fs.existsSync(dir)) return out;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectRecentJsonl(full, out, depth + 1);
      } else if (entry.name.endsWith('.jsonl')) {
        try {
          out.push({ p: full, m: fs.statSync(full).mtimeMs });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
  return out;
}

function formatWindowLabel(minutes?: number, fallback = '额度窗口', fallbackEn = 'Quota window'): { zh: string; en: string } {
  if (!minutes) return { zh: fallback, en: fallbackEn };
  if (minutes >= 10000) return { zh: '每周额度', en: 'Weekly quota' };
  if (minutes >= 1440) {
    const d = Math.round(minutes / 1440);
    return { zh: `${d}天额度`, en: `${d}-day quota` };
  }
  if (minutes >= 60) {
    const h = Math.round(minutes / 60);
    return { zh: `${h}小时额度`, en: `${h}-hour quota` };
  }
  return { zh: `${minutes}分钟额度`, en: `${minutes}-min quota` };
}

function readCodexLocalQuota(): LiveClientQuota {
  const now = Date.now();
  const sessionsDir = path.join(os.homedir(), '.codex', 'sessions');
  const files = collectRecentJsonl(sessionsDir).sort((a, b) => b.m - a.m).slice(0, 8);

  for (const f of files) {
    try {
      const lines = fs.readFileSync(f.p, 'utf-8').trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.includes('rate_limits') && !line.includes('token_count')) continue;
        const parsed = JSON.parse(line);
        const payload = parsed?.payload ?? parsed;
        if (payload?.type !== 'token_count') continue;

        const windows: QuotaWindow[] = [];
        const rl = payload.rate_limits;
        for (const [key, fallback, fallbackEn] of [
          ['primary', '5小时额度', '5-hour quota'],
          ['secondary', '每周额度', 'Weekly quota'],
        ] as const) {
          const w = rl?.[key];
          if (!w || typeof w.used_percent !== 'number') continue;
          const resetsAtMs = typeof w.resets_at === 'number' ? w.resets_at * 1000 : undefined;
          // If the reset window has already passed, usage has reset to 0%
          const expired = resetsAtMs !== undefined && resetsAtMs <= now;
          const used = expired ? 0 : Math.min(100, Math.max(0, Math.round(w.used_percent)));
          const lbl = formatWindowLabel(w.window_minutes, fallback, fallbackEn);
          windows.push({
            label: lbl.zh,
            labelEn: lbl.en,
            usedPercent: used,
            remainingPercent: 100 - used,
            resetsAt: expired ? undefined : resetsAtMs,
          });
        }

        const usage = payload.info?.total_token_usage;
        const lastSessionTokens = usage
          ? {
              input: Number(usage.input_tokens || 0),
              cachedInput: Number(usage.cached_input_tokens || 0),
              output: Number(usage.output_tokens || 0),
              total: Number(usage.total_tokens || 0),
            }
          : undefined;

        if (windows.length > 0 || lastSessionTokens) {
          return {
            source: 'codex-local',
            synced: true,
            note: '已从本机 Codex 会话实时同步官方额度',
            noteEn: 'Synced live official quota from local Codex sessions',
            updatedAt: f.m,
            windows,
            lastSessionTokens,
          };
        }
      }
    } catch {
      // try next session file
    }
  }

  return {
    source: 'codex-local',
    synced: false,
    note: '本机暂无近期 Codex 会话记录，发起一次 @Codex 后自动同步',
    noteEn: 'No recent local Codex sessions yet; starts syncing after your first @Codex message',
    updatedAt: now,
  };
}

async function readGrokCliQuota(): Promise<LiveClientQuota> {
  const now = Date.now();
  const grokBin = lookupBinary('grok');
  if (!grokBin) {
    return {
      source: 'grok-cli',
      synced: false,
      note: '未检测到本机 Grok CLI',
      noteEn: 'Local Grok CLI not detected',
      updatedAt: now,
    };
  }

  try {
    const { stdout, stderr } = await execFileAsync(grokBin, ['usage', '--json'], {
      timeout: 2500,
      env: buildChildEnv({}, grokBin),
      shell: needsWindowsShell(grokBin),
    });
    const raw = (stdout || '').trim();
    if (raw.startsWith('{') || raw.startsWith('[')) {
      const data = JSON.parse(raw);
      const windows: QuotaWindow[] = [];
      const usedPct =
        typeof data.used_percent === 'number'
          ? data.used_percent
          : typeof data.percent_used === 'number'
            ? data.percent_used
            : undefined;
      if (usedPct !== undefined) {
        const used = Math.min(100, Math.max(0, Math.round(usedPct)));
        windows.push({ label: '套餐额度', labelEn: 'Plan quota', usedPercent: used, remainingPercent: 100 - used });
      }
      return {
        source: 'grok-cli',
        synced: windows.length > 0,
        note: windows.length > 0 ? '已从本机 Grok CLI 实时同步' : '已连接 Grok CLI，暂未返回百分比窗口',
        noteEn:
          windows.length > 0
            ? 'Synced live quota from local Grok CLI'
            : 'Connected to Grok CLI; no percentage window returned yet',
        updatedAt: now,
        windows,
      };
    }
    const msg = (stderr || stdout || '').trim();
    const authExpired = msg.includes('login') || msg.includes('auth');
    return {
      source: 'grok-cli',
      synced: false,
      note: authExpired
        ? '本机 Grok 登录已过期，终端执行 grok login 后即可同步'
        : '需保持 Grok 客户端运行（或在 grok 内跑 /usage 查看）',
      noteEn: authExpired
        ? 'Local Grok login expired; run `grok login` in your terminal to sync'
        : 'Keep the Grok client running (or run /usage inside grok to check quota)',
      updatedAt: now,
    };
  } catch (err: any) {
    const msg = String(err?.stderr || err?.stdout || err?.message || '');
    const authExpired = msg.includes('login') || msg.includes('auth');
    return {
      source: 'grok-cli',
      synced: false,
      note: authExpired
        ? '本机 Grok 登录已过期，终端执行 grok login 后即可同步'
        : 'Grok CLI 暂不支持后台直接查套餐额度（可在终端打开 grok 后输入 /usage 查看）',
      noteEn: authExpired
        ? 'Local Grok login expired; run `grok login` in your terminal to sync'
        : 'Grok CLI does not support background quota checks yet (open grok in terminal and run /usage)',
      updatedAt: now,
    };
  }
}

let cachedAgyQuota: { ts: number; gemini: LiveClientQuota; claude: LiveClientQuota; antigravity: LiveClientQuota } | null = null;

async function readAgyCliQuotas(force = false): Promise<{
  gemini: LiveClientQuota;
  claude: LiveClientQuota;
  antigravity: LiveClientQuota;
}> {
  const now = Date.now();
  if (!force && cachedAgyQuota && now - cachedAgyQuota.ts < 60_000) {
    return {
      gemini: cachedAgyQuota.gemini,
      claude: cachedAgyQuota.claude,
      antigravity: cachedAgyQuota.antigravity,
    };
  }

  const agyBin = lookupBinary('agy');
  if (!agyBin) {
    const fallback = (label: string): LiveClientQuota => ({
      source: 'hub-only',
      synced: false,
      note: `${label} 未检测到本机 agy CLI，暂无法同步官方额度`,
      noteEn: `Local agy CLI not detected for ${label}; unable to sync official quota`,
      updatedAt: now,
    });
    return {
      gemini: fallback('Gemini'),
      claude: fallback('Claude'),
      antigravity: fallback('Antigravity'),
    };
  }

  try {
    const { stdout, stderr } = await execFileAsync(agyBin, ['usage'], {
      timeout: 15_000,
      env: buildChildEnv({}, agyBin),
      shell: needsWindowsShell(agyBin),
    });
    const clean = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '\n');
    const geminiWindows: QuotaWindow[] = [];
    const claudeWindows: QuotaWindow[] = [];
    const allWindows: QuotaWindow[] = [];

    for (const rawLine of clean.split('\n')) {
      const line = rawLine.trim();
      const m = line.match(/^(.*?)(?:\t+|\s{2,})(Weekly|Five Hour)\s+Limit\s+Remaining(?:\t+|\s+)(\d+)%(?:(?:\t+|\s+)(.+))?$/i);
      if (!m) continue;
      const group = m[1].trim();
      const isFive = m[2].toLowerCase().includes('five');
      const period = isFive ? '5小时额度' : '每周额度';
      const periodEn = isFive ? '5-hour quota' : 'Weekly quota';
      const rem = Math.min(100, Math.max(0, Number(m[3])));
      const resetRaw = (m[4] || '').trim();
      let resetsAt: number | undefined;
      if (resetRaw) {
        const parsed = Date.parse(resetRaw.replace(' CST', ' +0800'));
        if (Number.isFinite(parsed)) resetsAt = parsed;
      }

      const win: QuotaWindow = {
        label: period,
        labelEn: periodEn,
        usedPercent: 100 - rem,
        remainingPercent: rem,
        resetsAt,
      };

      const isGemini = /gemini/i.test(group);
      const isClaude = /claude/i.test(group);
      if (isGemini) {
        geminiWindows.push(win);
        allWindows.push({ ...win, label: `Gemini ${period}`, labelEn: `Gemini ${periodEn}` });
      } else if (isClaude) {
        claudeWindows.push(win);
        allWindows.push({ ...win, label: `Claude ${period}`, labelEn: `Claude ${periodEn}` });
      } else {
        allWindows.push({ ...win, label: `${group} ${period}`, labelEn: `${group} ${periodEn}` });
      }
    }

    // Put 5h window before Weekly window for quick reading
    const sortWins = (ws: QuotaWindow[]) =>
      ws.sort((a, b) => (a.label.includes('5小时') ? -1 : b.label.includes('5小时') ? 1 : 0));

    const res = {
      gemini: {
        source: 'agy-cli' as const,
        synced: geminiWindows.length > 0,
        note: geminiWindows.length > 0 ? '已通过本机 Antigravity CLI (agy usage) 实时同步官方额度' : 'agy usage 暂未返回 Gemini 额度',
        noteEn:
          geminiWindows.length > 0
            ? 'Synced live official quota via local Antigravity CLI (agy usage)'
            : 'agy usage returned no Gemini quota yet',
        updatedAt: now,
        windows: sortWins(geminiWindows),
      },
      claude: {
        source: 'agy-cli' as const,
        synced: claudeWindows.length > 0,
        note: claudeWindows.length > 0 ? '已通过本机 Antigravity CLI (agy usage) 实时同步官方额度' : 'agy usage 暂未返回 Claude 额度',
        noteEn:
          claudeWindows.length > 0
            ? 'Synced live official quota via local Antigravity CLI (agy usage)'
            : 'agy usage returned no Claude quota yet',
        updatedAt: now,
        windows: sortWins(claudeWindows),
      },
      antigravity: {
        source: 'agy-cli' as const,
        synced: allWindows.length > 0,
        note: allWindows.length > 0 ? '已通过本机 Antigravity CLI (agy usage) 实时同步官方额度' : 'agy usage 暂未返回额度数据',
        noteEn:
          allWindows.length > 0
            ? 'Synced live official quota via local Antigravity CLI (agy usage)'
            : 'agy usage returned no quota data yet',
        updatedAt: now,
        windows: allWindows,
      },
    };
    cachedAgyQuota = { ts: now, ...res };
    return res;
  } catch (err: any) {
    if (cachedAgyQuota) {
      return {
        gemini: cachedAgyQuota.gemini,
        claude: cachedAgyQuota.claude,
        antigravity: cachedAgyQuota.antigravity,
      };
    }
    const errSnippet = String(err?.message || err).slice(0, 80);
    const fail: LiveClientQuota = {
      source: 'agy-cli',
      synced: false,
      note: `agy usage 同步失败：${errSnippet}`,
      noteEn: `agy usage sync failed: ${errSnippet}`,
      updatedAt: now,
    };
    return { gemini: fail, claude: fail, antigravity: fail };
  }
}

let cachedUsage: { ts: number; data: Record<string, LiveClientQuota> } | null = null;

const MUSE_CLOUD_QUOTA_TTL_MS = 5 * 60_000;

function museCloudQuotaToLive(q: MuseQuotaInfo): LiveClientQuota {
  if (q.error) {
    return {
      source: 'muse-cloud',
      synced: false,
      note: `Muse 额度刷新失败：${q.error}`,
      noteEn: `Muse quota refresh failed: ${q.error}`,
      updatedAt: q.fetchedAt || Date.now(),
    };
  }
  const windows: QuotaWindow[] = [
    {
      label: '周限额',
      labelEn: 'Weekly limit',
      usedPercent: q.percentUsed,
      remainingPercent: q.percentRemaining,
      resetsAt: q.resetsAt ? q.resetsAt * 1000 : undefined,
    },
  ];
  if (q.topupUsedPercent !== undefined || q.topupRemainingTokens !== undefined) {
    const extraUsed =
      q.topupUsedPercent ??
      (q.topupTotal && q.topupBalance !== undefined
        ? Math.max(0, Math.min(100, Math.round(((q.topupTotal - q.topupBalance) / q.topupTotal) * 1000) / 10))
        : 0);
    windows.push({
      label: '额外额度',
      labelEn: 'Additional allowance',
      usedPercent: extraUsed,
      remainingPercent: Math.max(0, Math.min(100, Math.round((100 - extraUsed) * 10) / 10)),
    });
  }
  return {
    source: 'muse-cloud',
    synced: true,
    note: '已从 Muse 云端直连实时同步',
    noteEn: 'Synced live via Muse Cloud Direct',
    updatedAt: q.fetchedAt || Date.now(),
    windows,
    balance: {
      remainingTokens: q.topupRemainingTokens,
      totalTokens: q.topupTotalTokens,
      approximate: true,
      weeklyUsedPercent: q.percentUsed,
      weeklyResetLabel: q.statusSubtitle,
      extraUsedPercent: q.topupUsedPercent,
      neverExpires: q.topupRemainingTokens !== undefined,
      freePlan: q.isPaid === false,
    },
  };
}

async function getMuseCloudQuotas(force: boolean): Promise<Record<string, LiveClientQuota>> {
  const accounts = listEnabledMuseCloudAccounts();
  if (accounts.length === 0) return {};
  const now = Date.now();
  const entries = await Promise.all(
    accounts.map(async (acc): Promise<[string, LiveClientQuota] | null> => {
      const stale =
        force ||
        !acc.quota ||
        Boolean(acc.quota.error) ||
        now - acc.quota.fetchedAt > MUSE_CLOUD_QUOTA_TTL_MS ||
        (acc.quota.topupRemainingTokens === undefined && acc.quota.topupRowValueLabel === undefined);
      let quota = acc.quota;
      if (stale) {
        const res = await fetchMuseCloudQuota(acc).catch((err) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : String(err),
        }));
        if (res.ok && res.quota) {
          quota = res.quota;
          updateMuseCloudAccountStatus(acc.id, { quota });
        } else if (!quota) {
          quota = {
            percentUsed: 0,
            percentRemaining: 100,
            fetchedAt: Date.now(),
            error: res.error || '刷新失败',
          };
        }
      }
      return quota ? [`muse-cloud:${acc.id}`, museCloudQuotaToLive(quota)] : null;
    }),
  );
  const out: Record<string, LiveClientQuota> = {};
  for (const item of entries) {
    if (item) out[item[0]] = item[1];
  }
  return out;
}

export async function getAllLiveClientQuotas(force = false): Promise<Record<string, LiveClientQuota>> {
  const [other, muse, museCloud] = await Promise.all([
    getOtherQuotas(force),
    museFeed.get(force),
    getMuseCloudQuotas(force),
  ]);
  return { ...other, muse, ...museCloud };
}

async function getOtherQuotas(force: boolean): Promise<Record<string, LiveClientQuota>> {
  const now = Date.now();
  if (!force && cachedUsage && now - cachedUsage.ts < 25_000) {
    return cachedUsage.data;
  }

  const [codex, grok, agy] = await Promise.all([
    Promise.resolve(readCodexLocalQuota()),
    readGrokCliQuota(),
    readAgyCliQuotas(force),
  ]);

  const hubOnly = (label: string): LiveClientQuota => ({
    source: 'hub-only',
    synced: false,
    note: `${label} 为免 API 外部客户端，未开放官方额度接口（仅统计本平台协作 Token）`,
    noteEn: `${label} is an external client without an official quota API (tracking local workspace tokens only)`,
    updatedAt: now,
  });

  const hasStandaloneClaude = Boolean(lookupBinary('claude'));
  const hasStandaloneGemini = Boolean(lookupBinary('gemini'));
  const data: Record<string, LiveClientQuota> = {
    codex,
    grok,
    'grok-bot': grok,
    'claude-code': hasStandaloneClaude && !agy.claude.synced ? hubOnly('Claude Code') : agy.claude,
    'gemini-cli': hasStandaloneGemini && !agy.gemini.synced ? hubOnly('Gemini CLI') : agy.gemini,
    cursor: hubOnly('Cursor'),
    antigravity: agy.antigravity,
  };

  cachedUsage = { ts: now, data };
  return data;
}

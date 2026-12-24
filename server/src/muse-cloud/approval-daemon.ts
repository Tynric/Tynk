#!/usr/bin/env node
/**
 * Standalone 24/7 Muse Auto-Approval Daemon.
 * - Zero open inbound ports, zero web UI, zero SQLite dependency (~40MB RAM).
 * - Connects outbound to Muse Sentinel for all enabled accounts in muse-cloud.json.
 * - Supports HTTP, HTTPS, and SOCKS5/SOCKS5h proxies via MUSE_PROXY (or HTTPS_PROXY/HTTP_PROXY).
 * - Hot-reloads muse-cloud.json and muse-approval-rules.json on SIGHUP or file change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir, resolveDataPath } from '../data-dir.js';
import { syncSystemProxy } from '../net-proxy.js';
import { isAllSessionsApprovalEnabled } from './approvals.js';
import {
  onGlobalMuseWatcherEvent,
  stopGlobalMuseApprovalWatchers,
  syncGlobalMuseApprovalWatchers,
} from './client.js';
import { setupProxyForDaemon } from './socks-bridge.js';
import { listEnabledMuseCloudAccounts } from './store.js';

function ts(): string {
  return new Date().toISOString();
}

function log(msg: string): void {
  console.log(`[${ts()}] ${msg}`);
}

function loadEnvFileIfPresent(): void {
  const candidates = [
    process.env.MUSE_ENV_FILE?.trim(),
    path.resolve(process.cwd(), '.env'),
    path.resolve(resolveDataDir(), '.env'),
  ].filter((p): p is string => Boolean(p));

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const idx = line.indexOf('=');
        if (idx <= 0) continue;
        const key = line.slice(0, idx).trim();
        let val = line.slice(idx + 1).trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (key && !(key in process.env)) {
          process.env[key] = val;
        }
      }
      log(`Loaded env from ${file}`);
      break;
    } catch {
      // ignore unreadable .env
    }
  }
}

function readFileMtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function summarizeApprovalLogs(rulesPath: string, lastSeenTime: number): number {
  try {
    if (!fs.existsSync(rulesPath)) return lastSeenTime;
    const data = JSON.parse(fs.readFileSync(rulesPath, 'utf8')) as {
      logs?: Array<{ time?: number; status?: string; member?: string; method?: string; host?: string }>;
    };
    const logs = Array.isArray(data?.logs) ? data.logs : [];
    const newer = logs
      .filter((l) => typeof l?.time === 'number' && l.time > lastSeenTime)
      .sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
    let latest = lastSeenTime;
    for (const item of newer) {
      log(
        `[approval] ${item.member || 'Muse'} | ${item.status || 'unknown'} | ${item.method || ''} ${item.host || ''}`.trim(),
      );
      if (typeof item.time === 'number' && item.time > latest) latest = item.time;
    }
    return latest;
  } catch {
    return lastSeenTime;
  }
}

async function checkOutboundIp(): Promise<void> {
  if (process.env.MUSE_SKIP_IP_CHECK === '1') return;
  try {
    const res = await fetch('https://api.ipify.org?format=json', {
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      const data = (await res.json()) as { ip?: string };
      if (data?.ip) {
        log(`Outbound egress IP verified: ${data.ip}`);
        return;
      }
    }
    log(`Outbound IP check returned HTTP ${res.status}`);
  } catch (err) {
    log(`Outbound IP check skipped/failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  loadEnvFileIfPresent();

  const dataDir = resolveDataDir();
  const cloudFile = resolveDataPath('muse-cloud.json');
  const rulesFile = resolveDataPath('muse-approval-rules.json');
  log(`Starting Muse Auto-Approval Daemon (dataDir=${dataDir})`);

  const rawProxy =
    process.env.MUSE_PROXY?.trim() ||
    process.env.HTTPS_PROXY?.trim() ||
    process.env.https_proxy?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    process.env.http_proxy?.trim() ||
    '';
  const proxyBridge = await setupProxyForDaemon(rawProxy);
  log(`Proxy mode: ${proxyBridge.displayLabel}`);
  await syncSystemProxy(undefined, { force: true });
  await checkOutboundIp();

  onGlobalMuseWatcherEvent((ev) => {
    if (ev.kind === 'connected') {
      log(`[watcher] ✓ ${ev.accountName} connected${ev.detail ? ` (VM: ${ev.detail})` : ''}`);
    } else if (ev.kind === 'disconnected') {
      log(`[watcher] ↻ ${ev.accountName} disconnected, reconnecting…`);
    } else {
      log(`[watcher] ⚠ ${ev.accountName} error: ${ev.detail || 'unknown'}`);
    }
  });

  const printPolicyBanner = () => {
    const enabled = listEnabledMuseCloudAccounts();
    const allSessions = isAllSessionsApprovalEnabled();
    log(
      `Accounts enabled: ${enabled.length} (${enabled.map((a) => a.name).join(', ') || 'none'}) | allSessions=${allSessions}`,
    );
    if (!allSessions) {
      log(
        `WARNING: allSessions is false in ${rulesFile}. Enable "All-session approval watching" in Tynk and sync muse-approval-rules.json, otherwise watchers remain idle.`,
      );
    }
  };

  let reloadTimer: ReturnType<typeof setInterval> | null = null;
  let shuttingDown = false;
  const shutdown = async (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Received ${sig}; stopping Muse approval watchers…`);
    if (reloadTimer) clearInterval(reloadTimer);
    stopGlobalMuseApprovalWatchers();
    await proxyBridge.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  printPolicyBanner();
  syncGlobalMuseApprovalWatchers();

  let lastCloudMtime = readFileMtime(cloudFile);
  let lastRulesMtime = readFileMtime(rulesFile);
  let lastLoggedApprovalTime = Date.now();

  reloadTimer = setInterval(() => {
    const cloudMtime = readFileMtime(cloudFile);
    const rulesMtime = readFileMtime(rulesFile);
    if (rulesMtime !== lastRulesMtime) {
      lastRulesMtime = rulesMtime;
      lastLoggedApprovalTime = summarizeApprovalLogs(rulesFile, lastLoggedApprovalTime);
      syncGlobalMuseApprovalWatchers();
    }
    if (cloudMtime !== lastCloudMtime) {
      lastCloudMtime = cloudMtime;
      log('Detected muse-cloud.json change; reloading watchers…');
      printPolicyBanner();
      syncGlobalMuseApprovalWatchers();
    }
  }, 10_000);

  const onReload = () => {
    log('Received SIGHUP; reloading Muse accounts & approval rules…');
    printPolicyBanner();
    syncGlobalMuseApprovalWatchers();
  };
  process.on('SIGHUP', onReload);
}

main().catch((err) => {
  console.error(`[${ts()}] Fatal startup error:`, err);
  process.exit(1);
});

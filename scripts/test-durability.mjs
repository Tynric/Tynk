// D0 Durability, Reconnect & Sync Scale Baseline Harness (synthetic fixtures only).
// Usage:
//   node scripts/test-durability.mjs [--strict] [--storage=json|sqlite] [--save-report=path]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { arch, platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.env.TYNK_TEST_BUILD || resolve(__dirname, '..'));
const fixtureDir = join(__dirname, 'fixtures', 'tynk-25');

const args = new Set(process.argv.slice(2));
const strictMode = args.has('--strict');
const storageArg = process.argv.slice(2).find((a) => a.startsWith('--storage='))?.split('=')[1];
const saveReportArg = process.argv.slice(2).find((a) => a.startsWith('--save-report='))?.split('=')[1];
const storageEngine = storageArg || process.env.TYNK_STORAGE_ENGINE || 'default';

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function setupSimulatedClis(binDir) {
  mkdirSync(binDir, { recursive: true });
  for (const name of ['gemini', 'qwen', 'kimi', 'agy', 'claude', 'grok', 'codex']) {
    writeFileSync(
      join(binDir, name),
      `#!/bin/sh\necho "sim-${name}-ok"\n`,
      { mode: 0o700 },
    );
  }
}

function setupTempGitRepo(repoDir, env) {
  mkdirSync(repoDir, { recursive: true });
  const git = (...gitArgs) =>
    execFileSync(
      'git',
      [
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...gitArgs,
      ],
      { cwd: repoDir, env },
    );
  git('init', '-q');
  writeFileSync(join(repoDir, 'demo.js'), 'export const fixture = 1;\n');
  git('add', 'demo.js');
  git('commit', '-qm', 'init fixture');
}

function seedFixture25(dataDir, repoDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const rawState = readFileSync(join(fixtureDir, 'state.json'), 'utf8').replaceAll(
    '__REPO_ROOT__',
    repoDir,
  );
  writeFileSync(join(dataDir, 'state.json'), rawState, { mode: 0o600 });

  const trashData = JSON.parse(readFileSync(join(fixtureDir, 'message-trash.json'), 'utf8'));
  for (const batch of trashData) {
    batch.movedAt = Date.now() - 60_000;
  }
  writeFileSync(join(dataDir, 'message-trash.json'), JSON.stringify(trashData, null, 2), {
    mode: 0o600,
  });

  const wsRaw = readFileSync(join(fixtureDir, 'team-workspaces.json'), 'utf8')
    .replaceAll('__REPO_ROOT__', repoDir)
    .replaceAll('__NODE_EXEC__', process.execPath);
  writeFileSync(join(dataDir, 'team-workspaces.json'), wsRaw, { mode: 0o600 });
}

async function createIsolatedInstance(prefix, extraEnv = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const bin = join(home, '.local', 'bin');
  const cwd = join(home, 'server');
  const dataDir = join(home, 'data');
  const repoDir = join(home, 'repo');
  mkdirSync(cwd, { recursive: true });
  setupSimulatedClis(bin);
  const env = {
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    GIT_CONFIG_NOSYSTEM: '1',
    TMPDIR: home,
    ROUNDTABLE_TOKEN: 'isolated-durability-fixture',
    TYNK_LISTEN: '127.0.0.1',
    ...(storageEngine !== 'default' ? { TYNK_STORAGE_ENGINE: storageEngine } : {}),
    ...extraEnv,
  };
  setupTempGitRepo(repoDir, env);
  return { home, bin, cwd, dataDir, repoDir, env };
}

async function startHub(inst, port) {
  const env = { ...inst.env, PORT: String(port) };
  const hub = spawn(process.execPath, [join(root, 'server/dist/index.js')], {
    cwd: inst.cwd,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  hub.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (hub.exitCode !== null) {
      throw new Error(`Hub exited early (code=${hub.exitCode}): ${stderr}`);
    }
    const ok = await fetch(`${url}/api/auth/status`).then((r) => r.ok).catch(() => false);
    if (ok) return { hub, url, stderr: () => stderr };
    await sleep(50);
  }
  hub.kill('SIGKILL');
  throw new Error(`Hub failed to start on ${url}: ${stderr}`);
}

async function stopHubGracefully(hub) {
  if (!hub || hub.exitCode !== null) return;
  hub.kill('SIGTERM');
  await Promise.race([once(hub, 'exit'), sleep(5000)]);
  if (hub.exitCode === null) {
    hub.kill('SIGKILL');
    await once(hub, 'exit').catch(() => {});
  }
}

async function apiJson(url, path, body, method = body ? 'POST' : 'GET', headers = {}) {
  const res = await fetch(`${url}/api/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, json };
}

class SseReader {
  constructor(url, headers = {}) {
    this.url = url;
    this.headers = headers;
    this.controller = new AbortController();
    this.events = [];
    this.totalBytes = 0;
    this.lastEventId = '';
    this.done = null;
  }

  async connect() {
    const headers = { Accept: 'text/event-stream', ...this.headers };
    if (this.lastEventId) headers['Last-Event-ID'] = this.lastEventId;
    const res = await fetch(this.url, { headers, signal: this.controller.signal });
    if (!res.ok || !res.body) throw new Error(`SSE connect failed: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let currentEvent = 'message';
    let currentData = [];
    let currentId = '';
    let blockBytes = 0;

    this.done = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          this.totalBytes += value.byteLength;
          buffer += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, nl).replace(/\r$/, '');
            buffer = buffer.slice(nl + 1);
            blockBytes += Buffer.byteLength(line, 'utf8') + 1;
            if (line === '') {
              if (currentData.length > 0) {
                const rawData = currentData.join('\n');
                if (currentId) this.lastEventId = currentId;
                this.events.push({
                  event: currentEvent,
                  id: currentId || undefined,
                  data: rawData,
                  bytes: blockBytes,
                  at: Date.now(),
                });
              }
              currentEvent = 'message';
              currentData = [];
              currentId = '';
              blockBytes = 0;
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              currentData.push(line.slice(5).trimStart());
            } else if (line.startsWith('id:')) {
              currentId = line.slice(3).trim();
            }
          }
        }
      } catch (err) {
        if (err?.name !== 'AbortError') throw err;
      }
    })();
  }

  async waitFor(predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.events.find(predicate);
      if (found) return found;
      await sleep(15);
    }
    throw new Error(`Timed out waiting for SSE event after ${timeoutMs}ms`);
  }

  async close() {
    this.controller.abort();
    await this.done?.catch(() => {});
  }
}

async function verifyFixture25AndIsolation() {
  const inst = await createIsolatedInstance('tynk-d0-fixture-');
  const repoStatePath = join(root, 'data', 'state.json');
  const repoStateBefore = existsSync(repoStatePath) ? statSync(repoStatePath).mtimeMs : null;
  let hub;
  try {
    seedFixture25(inst.dataDir, inst.repoDir);
    const port = await freePort();
    const started = await startHub(inst, port);
    hub = started.hub;
    const { url } = started;

    // 1. Verify actual data path is inside temp dir via local backup API & file inspection.
    const backupRes = await apiJson(url, 'backup', { confirm: true });
    assert.equal(backupRes.status, 200, `Expected backup 200, got ${backupRes.status}`);
    const backupReal = realpathSync(backupRes.json.file);
    assert(
      backupReal.startsWith(inst.dataDir + '/'),
      `Backup must reside inside temp dataDir (${inst.dataDir}), got ${backupReal}`,
    );

    // 2. Verify snapshot covers all Tynk 2.5 entities cleanly.
    const snapRes = await apiJson(url, 'snapshot');
    assert.equal(snapRes.status, 200);
    const snap = snapRes.json;

    // Rooms & thread hierarchy
    assert.equal(snap.rooms.length, 3);
    const mainRoom = snap.rooms.find((r) => r.id === 'room-main');
    const thread2 = snap.rooms.find((r) => r.id === 'room-thread-2');
    assert(mainRoom, 'room-main present');
    assert.deepEqual(thread2?.thread?.dependsOn, ['room-thread-1']);

    // Same-name different-seat agents & whispers
    const codexSeats = snap.agents.filter((a) => a.roomId === 'room-main' && a.name === 'Codex');
    assert.equal(codexSeats.length, 2, 'Two Codex seats must both be preserved');
    const dm1 = snap.messages.find((m) => m.id === 'msg-dm-seat1');
    const dm2 = snap.messages.find((m) => m.id === 'msg-dm-seat2');
    assert.equal(dm1?.whisperSeatId, 'seat-codex-1');
    assert.equal(dm2?.whisperSeatId, 'seat-codex-2');

    // Archived resource summary (archiveCount present, raw archive hidden)
    const archRes = snap.resources.find((r) => r.id === 'res-archive-1');
    assert.equal(archRes?.archiveCount, 2);
    assert.equal(archRes?.archive, undefined);

    // Project memory (active + expired both loaded)
    assert.equal(mainRoom.memory?.items?.length, 2);

    // Map nodes & edges
    assert.equal(snap.mapNodes.length, 3);
    assert.equal(snap.mapEdges.length, 2);

    // Room tasks + Team tasks (running & approval)
    assert.equal(snap.tasks.length, 2);
    const team = snap.teams?.find((t) => t.id === 'room-main');
    assert(team, 'team present for room-main');
    assert.equal(team.tasks.find((t) => t.id === 'team-task-running')?.phase, 'running');
    assert.equal(team.tasks.find((t) => t.id === 'team-task-approval')?.phase, 'approval');

    // 3. Separate verification of message-trash.json via /api/message-trash
    const trashRes = await apiJson(url, 'message-trash', { op: 'list' });
    assert.equal(trashRes.status, 200);
    assert.equal(trashRes.json.items?.length, 1);
    assert.equal(trashRes.json.items[0].id, 'trash-batch-fixture-1');
    assert.equal(trashRes.json.items[0].count, 2);

    // 4. Separate verification of team-workspaces.json via /api/rooms/room-main/command
    const wsRes = await apiJson(url, 'rooms/room-main/command', { op: 'workspace' });
    assert.equal(wsRes.status, 200);
    assert.deepEqual(wsRes.json.files, ['demo.js']);
    assert.equal(wsRes.json.check, 'syntax');
    assert.equal(wsRes.json.writeback, false);

    // Confirm repo data dir was untouched
    const repoStateAfter = existsSync(repoStatePath) ? statSync(repoStatePath).mtimeMs : null;
    assert.equal(repoStateAfter, repoStateBefore, 'Workspace repo data/state.json must never be touched');

    return {
      ok: true,
      isolatedDataDirVerified: true,
      rooms: snap.rooms.length,
      sameNameSeats: codexSeats.length,
      messages: snap.messages.length,
      archivedMessages: archRes.archiveCount,
      memoryNotes: mainRoom.memory.items.length,
      mapNodes: snap.mapNodes.length,
      mapEdges: snap.mapEdges.length,
      teamTasks: team.tasks.length,
      trashBatches: trashRes.json.items.length,
      workspaceFiles: wsRes.json.files.length,
    };
  } finally {
    await stopHubGracefully(hub);
    rmSync(inst.home, { recursive: true, force: true });
  }
}

async function runCrashDurabilityBaseline() {
  const inst = await createIsolatedInstance('tynk-d0-crash-');
  const sendCount = 20;
  let hub;
  try {
    seedFixture25(inst.dataDir, inst.repoDir);
    const port1 = await freePort();
    const s1 = await startHub(inst, port1);
    hub = s1.hub;

    const sentIds = [];
    for (let i = 0; i < sendCount; i++) {
      const res = await apiJson(s1.url, 'rooms/room-main/messages', {
        senderName: 'Human',
        senderType: 'human',
        content: `crash-probe-${i}`,
        commandId: `cmd-crash-${i}`,
      });
      assert.equal(res.status, 201, `Send ${i} failed: ${res.status}`);
      sentIds.push(res.json.id);
    }

    // Immediately SIGKILL right after HTTP 201 acknowledgment (no graceful SIGTERM flush).
    hub.kill('SIGKILL');
    await once(hub, 'exit');
    hub = null;

    // Restart Hub against the same temporary data directory.
    const port2 = await freePort();
    const s2 = await startHub(inst, port2);
    hub = s2.hub;

    const snapRes = await apiJson(s2.url, 'snapshot');
    assert.equal(snapRes.status, 200);
    const presentIds = new Set(snapRes.json.messages.map((m) => m.id));
    const survived = sentIds.filter((id) => presentIds.has(id)).length;
    const lost = sendCount - survived;

    return { sent: sendCount, survived, lost };
  } finally {
    await stopHubGracefully(hub);
    rmSync(inst.home, { recursive: true, force: true });
  }
}

async function runReconnectDuplicateBaseline() {
  const inst = await createIsolatedInstance('tynk-d0-reconn-');
  let hub;
  let sse1;
  let sse2;
  try {
    seedFixture25(inst.dataDir, inst.repoDir);
    const port = await freePort();
    const started = await startHub(inst, port);
    hub = started.hub;
    const { url } = started;

    sse1 = new SseReader(`${url}/api/events`);
    await sse1.connect();
    await sse1.waitFor((e) => e.event === 'snapshot');

    // Send 3 messages, then retry the 3rd with the exact same commandId (simulating disconnect before HTTP ack).
    const baseMsgs = [];
    for (let i = 0; i < 3; i++) {
      const res = await apiJson(url, 'rooms/room-main/messages', {
        senderName: 'Human',
        senderType: 'human',
        content: `reconn-msg-${i}`,
        commandId: `cmd-reconn-${i}`,
      });
      assert.equal(res.status, 201);
      baseMsgs.push(res.json);
    }
    const retryRes = await apiJson(url, 'rooms/room-main/messages', {
      senderName: 'Human',
      senderType: 'human',
      content: 'reconn-msg-2',
      commandId: 'cmd-reconn-2',
    });
    assert(retryRes.status === 200 || retryRes.status === 201);

    await sleep(120);
    const lastId = sse1.lastEventId;
    await sse1.close();
    sse1 = null;

    // Send 2 more messages while client is disconnected.
    for (let i = 3; i < 5; i++) {
      const res = await apiJson(url, 'rooms/room-main/messages', {
        senderName: 'Human',
        senderType: 'human',
        content: `reconn-msg-${i}`,
        commandId: `cmd-reconn-${i}`,
      });
      assert.equal(res.status, 201);
    }

    // Reconnect SSE (with Last-Event-ID if previously provided).
    sse2 = new SseReader(`${url}/api/events`, lastId ? { 'Last-Event-ID': lastId } : {});
    await sse2.connect();
    await sleep(200);

    const snapRes = await apiJson(url, 'snapshot');
    const reconnMsgs = snapRes.json.messages.filter((m) => m.content.startsWith('reconn-msg-'));
    const uniqueContents = new Set(reconnMsgs.map((m) => m.content));
    const serverDuplicateCount = reconnMsgs.length - uniqueContents.size;
    const reconnectFullSnapshots = sse2.events.filter((e) => e.event === 'snapshot').length;
    const reconnectDeltaEvents = sse2.events.filter(
      (e) => e.event !== 'snapshot' && e.event !== 'ping',
    ).length;

    return {
      expectedUniqueMessages: 5,
      actualMessagesOnServer: reconnMsgs.length,
      serverDuplicateCount,
      usedLastEventId: Boolean(lastId),
      reconnectFullSnapshots,
      reconnectDeltaEvents,
    };
  } finally {
    await sse1?.close();
    await sse2?.close();
    await stopHubGracefully(hub);
    rmSync(inst.home, { recursive: true, force: true });
  }
}

async function runScale10kBaseline() {
  const inst = await createIsolatedInstance('tynk-d0-scale-');
  const historyCount = 10_000;
  const burstCount = 100;
  let hub;
  let sse;
  try {
    seedFixture25(inst.dataDir, inst.repoDir);
    // Augment state.json with 10,000 synthetic public messages in room-main.
    const statePath = join(inst.dataDir, 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    const mainRoom = state.rooms.find((r) => r.id === 'room-main');
    let seq = mainRoom.seqCounter;
    const baseTs = 1765001000000;
    for (let i = 0; i < historyCount; i++) {
      seq += 1;
      state.messages.push({
        id: `msg-hist-${i}`,
        seq,
        roomId: 'room-main',
        senderName: i % 2 === 0 ? 'Human' : 'Claude',
        senderType: i % 2 === 0 ? 'human' : 'agent',
        content: `Synthetic history message #${i} — payload padding to approximate realistic conversation length.`,
        mentions: [],
        messageType: 'chat',
        createdAt: baseTs + i * 10,
      });
    }
    mainRoom.seqCounter = seq;
    writeFileSync(statePath, JSON.stringify(state), { mode: 0o600 });

    const port = await freePort();
    const started = await startHub(inst, port);
    hub = started.hub;
    const { url } = started;

    sse = new SseReader(`${url}/api/events`);
    await sse.connect();
    const initEvent = await sse.waitFor((e) => e.event === 'snapshot', 10_000);
    const initialSnapshotBytes = initEvent.bytes;
    const bytesAfterInit = sse.totalBytes;
    const eventCountAfterInit = sse.events.length;

    const latenciesMs = [];
    for (let i = 0; i < burstCount; i++) {
      const t0 = performance.now();
      const res = await apiJson(url, 'rooms/room-main/messages', {
        senderName: 'Human',
        senderType: 'human',
        content: `burst-msg-${i}`,
        commandId: `cmd-burst-${i}`,
      });
      const dt = performance.now() - t0;
      assert.equal(res.status, 201, `Burst send ${i} failed: ${res.status}`);
      latenciesMs.push(dt);
      // Small spacing so SSE events flush cleanly across frames as in real typing/agent bursts
      await sleep(5);
    }

    // Allow SSE debounce/flush to complete
    await sleep(300);

    const postInitEvents = sse.events.slice(eventCountAfterInit);
    const postInitFullSnapshotCount = postInitEvents.filter((e) => e.event === 'snapshot').length;
    const postInitDeltaEventCount = postInitEvents.filter(
      (e) => e.event !== 'snapshot' && e.event !== 'ping',
    ).length;
    const subsequentSseBytes = sse.totalBytes - bytesAfterInit;

    return {
      historyMessages: historyCount,
      newMessages: burstCount,
      initialSnapshotBytes,
      subsequentSseBytes,
      postInitFullSnapshotCount,
      postInitDeltaEventCount,
      writeLatencyMs: {
        min: Number(Math.min(...latenciesMs).toFixed(2)),
        p50: percentile(latenciesMs, 50),
        p95: percentile(latenciesMs, 95),
        p99: percentile(latenciesMs, 99),
        max: Number(Math.max(...latenciesMs).toFixed(2)),
      },
    };
  } finally {
    await sse?.close();
    await stopHubGracefully(hub);
    rmSync(inst.home, { recursive: true, force: true });
  }
}

const report = {
  timestamp: new Date().toISOString(),
  environment: {
    platform: platform(),
    arch: arch(),
    node: process.version,
    storageEngine,
  },
  reproCommand: `node scripts/test-durability.mjs${storageArg ? ` --storage=${storageArg}` : ''}${strictMode ? ' --strict' : ''}`,
  fixtureVerification: await verifyFixture25AndIsolation(),
  baselines: {
    crashDurability: await runCrashDurabilityBaseline(),
    reconnectDedup: await runReconnectDuplicateBaseline(),
    scale10kPlus100: await runScale10kBaseline(),
  },
};

console.log(JSON.stringify(report, null, 2));

if (saveReportArg) {
  writeFileSync(resolve(saveReportArg), JSON.stringify(report, null, 2) + '\n');
}

if (strictMode) {
  assert.equal(
    report.baselines.crashDurability.lost,
    0,
    `Strict mode failed: ${report.baselines.crashDurability.lost} acknowledged messages lost on SIGKILL`,
  );
  assert.equal(
    report.baselines.reconnectDedup.serverDuplicateCount,
    0,
    `Strict mode failed: ${report.baselines.reconnectDedup.serverDuplicateCount} duplicate messages on retry/reconnect`,
  );
  assert.equal(
    report.baselines.scale10kPlus100.postInitFullSnapshotCount,
    0,
    `Strict mode failed: ${report.baselines.scale10kPlus100.postInitFullSnapshotCount} post-init full snapshots emitted during 100 new messages`,
  );
  console.log('PASS  strict 3.0 durability, dedup, and incremental sync assertions');
} else {
  console.log('PASS  D0 fixture verification & baseline capture complete');
}

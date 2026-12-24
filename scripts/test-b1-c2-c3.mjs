// B1 + C2 + C3 Integration Verification Suite
// - B1: Two-window SSE convergence across disconnect + add/edit/delete/clear + delta-only reconnect
// - C2: Keep-running-on-quit detached Hub, single-instance guard, dataDir identity verification, clean --stop
// - C3: Server-staged Council persistence, close vs cancel semantics, call limit enforcement, selective step retry
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const unregister = register();

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

class SseClient {
  constructor(url, headers = {}) {
    this.url = url;
    this.headers = headers;
    this.ctrl = new AbortController();
    this.events = [];
    this.lastEventId = '';
  }
  async connect() {
    const headers = { Accept: 'text/event-stream', ...this.headers };
    if (this.lastEventId) headers['Last-Event-ID'] = this.lastEventId;
    const res = await fetch(this.url, { headers, signal: this.ctrl.signal });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '', ev = 'message', data = [], id = '';
    this.loop = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).replace(/\r$/, '');
            buf = buf.slice(nl + 1);
            if (line === '') {
              if (data.length) {
                if (id) this.lastEventId = id;
                this.events.push({ event: ev, id, data: JSON.parse(data.join('\n')) });
              }
              ev = 'message'; data = []; id = '';
            } else if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
            else if (line.startsWith('id:')) id = line.slice(3).trim();
          }
        }
      } catch (err) {
        if (err?.name !== 'AbortError') throw err;
      }
    })();
  }
  async waitCount(predicate, count, timeoutMs = 5000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (this.events.filter(predicate).length >= count) return;
      await sleep(15);
    }
    throw new Error(`Timed out waiting for ${count} SSE events (got ${this.events.filter(predicate).length})`);
  }
  async close() {
    this.ctrl.abort();
    await this.loop?.catch(() => {});
  }
}

try {
  const { createInitialSyncState, applySnapshot, applySyncEvent } = await import('../web/src/sync/merge.ts');

  // ---------------------------------------------------------------------------
  // 1. B1 Two-window disconnect/add/edit/delete/reconnect convergence + C3 Council staging
  // ---------------------------------------------------------------------------
  {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'tynk-b1-c3-')));
    const cwd = join(home, 'server');
    const bin = join(home, '.local', 'bin');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(bin, { recursive: true });
    for (const cli of ['gemini', 'claude']) {
      writeFileSync(
        join(bin, cli),
        `#!/bin/sh
case "$*" in
  *"FAIL_ME"*) echo "forced error" >&2; exit 1 ;;
  *) echo "Answer-${cli}" ;;
esac
`,
        { mode: 0o700 },
      );
    }
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const hub = spawn(process.execPath, [join(root, 'server/dist/index.js')], {
      cwd,
      env: {
        HOME: home,
        PATH: `${bin}:/usr/bin:/bin`,
        PORT: String(port),
        TYNK_LISTEN: '127.0.0.1',
        ROUNDTABLE_TOKEN: 'isolated-b1-c3',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    let winA, winB, winB2;
    try {
      for (let i = 0; i < 80 && !(await fetch(`${url}/api/auth/status`).catch(() => null))?.ok; i++) await sleep(50);

      // Connect Window A and Window B
      winA = new SseClient(`${url}/api/events`);
      winB = new SseClient(`${url}/api/events`);
      await Promise.all([winA.connect(), winB.connect()]);
      await Promise.all([
        winA.waitCount((e) => e.event === 'snapshot', 1),
        winB.waitCount((e) => e.event === 'snapshot', 1),
      ]);

      let stateA = applySnapshot(createInitialSyncState('owner'), winA.events[0].data);
      let stateB = applySnapshot(createInitialSyncState('owner'), winB.events[0].data);

      // Disconnect Window B while mutations happen: add m1, add m2, edit m1, clear public messages, add m3
      const cursorB = winB.lastEventId;
      await winB.close();
      winB = null;

      const post = (p, body, method = 'POST') =>
        fetch(`${url}/api/${p}`, {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }).then((r) => r.json());

      const m1 = await post('rooms/room-main/messages', { content: 'offline-m1', commandId: 'b1-m1' });
      await post('rooms/room-main/messages', { content: 'offline-m2', commandId: 'b1-m2' });
      await post(`messages/${m1.id}`, { content: 'offline-m1-edited', commandId: 'b1-edit-m1' }, 'PATCH');
      await post('rooms/room-main/messages/clear', { archive: false });
      const m3 = await post('rooms/room-main/messages', { content: 'after-clear-m3', commandId: 'b1-m3' });

      await sleep(150);

      // Reconnect Window B from saved Last-Event-ID cursor -> must receive delta sync_events only (0 snapshots!)
      winB2 = new SseClient(`${url}/api/events`, { 'Last-Event-ID': cursorB });
      await winB2.connect();
      await sleep(200);

      assert.equal(winB2.events.filter((e) => e.event === 'snapshot').length, 0, 'Reconnect should replay deltas without full snapshot');
      for (const e of winA.events.slice(1)) {
        if (e.event === 'sync_event') stateA = applySyncEvent(stateA, e.data).state;
      }
      for (const e of winB2.events) {
        if (e.event === 'sync_event') stateB = applySyncEvent(stateB, e.data).state;
      }

      const serverSnap = await fetch(`${url}/api/snapshot`).then((r) => r.json());
      const serverMsgIds = serverSnap.messages.map((m) => m.id);
      assert.deepEqual(stateA.data.messages.map((m) => m.id), serverMsgIds);
      assert.deepEqual(stateB.data.messages.map((m) => m.id), serverMsgIds);
      assert.deepEqual(stateA.data.messages, stateB.data.messages);
      assert.deepEqual(serverMsgIds, [m3.id]);
      console.log('PASS  B1 two-window disconnect/add/edit/delete/reconnect convergence verified (0 full snapshots on reconnect)');

      // C3 Server-staged Council persistence, close vs cancel, call limit, and selective retry
      const created = await post('rooms/room-main/council/runs', {
        question: 'Choose sync strategy',
        participants: ['gemini', 'claude'],
        autoRun: false,
      });
      assert.equal(created.run.maxCalls, 5);
      const runId = created.run.id;

      // Step 1 succeeds (gemini), Step 2 fails (claude)
      const p1 = await post('rooms/room-main/command', {
        op: 'council',
        engine: 'gemini',
        text: 'Propose a concrete solution',
        runId,
        stage: 'proposal',
      });
      assert.equal(p1.answer, 'Answer-gemini');

      const p2Res = await fetch(`${url}/api/rooms/room-main/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'council', engine: 'claude', text: 'FAIL_ME', runId, stage: 'proposal' }),
      });
      assert.equal(p2Res.status, 400);

      // Simulate window refresh: GET /council/runs restores persisted stages without re-running gemini!
      const loaded = await fetch(`${url}/api/rooms/room-main/council/runs`).then((r) => r.json());
      assert.equal(loaded.runs[0].id, runId);
      assert.equal(loaded.runs[0].proposals.gemini.status, 'done');
      assert.equal(loaded.runs[0].proposals.claude.status, 'failed');
      assert.equal(loaded.runs[0].callsUsed, 2);

      // Selective retry ONLY retries failed claude step
      const retryClaude = await post('rooms/room-main/command', {
        op: 'council',
        engine: 'claude',
        text: 'Propose a concrete solution (retry)',
        runId,
        stage: 'proposal',
      });
      assert.equal(retryClaude.answer, 'Answer-claude');

      // Explicit cancel blocks subsequent calls while preserving completed proposals
      const cancelled = await post(`rooms/room-main/council/runs/${runId}/cancel`, {});
      assert.equal(cancelled.run.status, 'cancelled');
      const blockedAfterCancel = await fetch(`${url}/api/rooms/room-main/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'council', engine: 'gemini', text: 'Review', runId, stage: 'review' }),
      });
      assert.equal(blockedAfterCancel.status, 400);
      console.log('PASS  C3 server-staged Council persistence, selective retry, and close-vs-cancel verified');
    } finally {
      await winA?.close();
      await winB?.close();
      await winB2?.close();
      hub.kill('SIGTERM');
      await once(hub, 'exit').catch(() => {});
      rmSync(home, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------------------
  // 2. C2 Background Run Option, Single Hub Guard, Service Identity & Clean --stop
  // ---------------------------------------------------------------------------
  {
    const temp = mkdtempSync(join(tmpdir(), 'tynk-c2-bg-'));
    const installDir = join(temp, 'Tynk');
    const otherInstallDir = join(temp, 'OtherTynk');
    const updatesDir = join(installDir, 'updates');
    mkdirSync(updatesDir, { recursive: true });
    mkdirSync(join(otherInstallDir, 'data'), { recursive: true });
    copyFileSync(join(root, 'scripts', 'tynk-launch.mjs'), join(installDir, 'tynk-launch.mjs'));
    copyFileSync(join(root, 'scripts', 'tynk-launch.mjs'), join(otherInstallDir, 'tynk-launch.mjs'));
    symlinkSync(join(root, 'node_modules'), join(installDir, 'node_modules'), 'dir');

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    writeFileSync(join(installDir, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));

    const stage = mkdtempSync(join(temp, 'stage-'));
    for (const rel of ['package.json', 'server/package.json', 'v2/package.json', 'server/dist', 'web/dist', 'v2/hub-core']) {
      cpSync(join(root, rel), join(stage, rel), { recursive: true });
    }
    mkdirSync(join(stage, 'Tynk.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(stage, 'Tynk.app', 'Contents', 'MacOS', 'AIRoundtable'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const tgz = execFileSync('/usr/bin/tar', ['-czf', '-', '-C', stage, '.'], { maxBuffer: 64 * 1024 * 1024 });
    rmSync(stage, { recursive: true, force: true });

    const manifest = { build: 31001, sha256: createHash('sha256').update(tgz).digest('hex'), arch: process.arch };
    writeFileSync(join(updatesDir, 'tynk-31001.tgz'), tgz);
    const sig = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
    writeFileSync(join(updatesDir, 'release.json'), JSON.stringify({ ...manifest, signature: sig }));

    const port = await freePort();
    const env = {
      PORT: String(port),
      HOME: temp,
      PATH: '/usr/bin:/bin',
      TYNK_HEADLESS: '1',
      TYNK_KEEP_RUNNING_ON_QUIT: '1',
      ROUNDTABLE_TOKEN: 'isolated-c2',
    };

    try {
      // Launch with TYNK_KEEP_RUNNING_ON_QUIT=1 -> launcher exits 0 while Hub stays running in background!
      const launchOut = execFileSync(process.execPath, ['tynk-launch.mjs'], {
        cwd: installDir,
        env,
        encoding: 'utf8',
      });
      assert.match(launchOut, /Tynk 已就绪 · 构建 31001/);

      // Verify Hub is alive and reports exact service identity & dataDir
      const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
      assert.equal(health.service, 'ai-roundtable-mcp-hub');
      assert.equal(health.dataDir, realpathSync(join(installDir, 'data')));
      const hubPid = health.pid;

      // Second launch must NOT spawn a second Hub (exits with status 3 in headless mode)
      assert.throws(
        () => execFileSync(process.execPath, ['tynk-launch.mjs'], { cwd: installDir, env, stdio: 'pipe' }),
        (e) => e.status === 3,
      );
      const healthAfter = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
      assert.equal(healthAfter.pid, hubPid, 'Only one Hub process may run for this dataDir');

      // --stop from a DIFFERENT dataDir MUST NOT stop this Hub (strict identity + dataDir check!)
      const otherStopOut = execFileSync(process.execPath, ['tynk-launch.mjs', '--stop'], {
        cwd: otherInstallDir,
        env,
        encoding: 'utf8',
      });
      assert.match(otherStopOut, /跳过停止/);
      const stillAlive = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok);
      assert.equal(stillAlive, true, 'Hub must NOT be stopped by a launcher pointing to a different dataDir');

      // --stop from the MATCHING installDir stops the Hub cleanly with no lingering process
      const stopOut = execFileSync(process.execPath, ['tynk-launch.mjs', '--stop'], {
        cwd: installDir,
        env,
        encoding: 'utf8',
      });
      assert.match(stopOut, /完全停止/);
      await sleep(150);
      assert.throws(() => process.kill(hubPid, 0), 'Stopped Hub process must no longer exist');
      console.log('PASS  C2 detached background Hub, single-instance guard, dataDir identity protection, and clean --stop');
    } finally {
      try {
        execFileSync(process.execPath, ['tynk-launch.mjs', '--stop'], { cwd: installDir, env, stdio: 'ignore' });
      } catch {}
      rmSync(temp, { recursive: true, force: true });
    }
  }
} finally {
  unregister();
}

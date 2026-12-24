import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-r2-4-'));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Hub did not become healthy');
}

let hub;
try {
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');

  hub = spawn(tsxBin, [path.join(root, 'server', 'src', 'index.ts')], {
    cwd: path.join(root, 'server'),
    env: {
      ...process.env,
      PORT: String(port),
      TYNK_DATA_DIR: dataDir,
      TYNK_STORAGE_ENGINE: 'sqlite',
      HOME: tmp,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForHealth(baseUrl);

  // Create long task with maxCalls = 1
  const created = await (
    await fetch(`${baseUrl}/api/rooms/room-main/long-tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Strict Single Call Task', maxCalls: 1, maxDurationMs: 60000 }),
    })
  ).json();
  const taskId = created.run.id;

  // Fire 5 concurrent authorize-step requests simultaneously!
  let executedCount = 0;
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, idx) =>
      (async () => {
        const res = await fetch(`${baseUrl}/api/long-tasks/${taskId}/authorize-step`, {
          method: 'POST',
        });
        if (!res.ok) return { idx, allowed: false, status: res.status };
        const body = await res.json();
        // Simulate async CLI work before checkpoint
        executedCount++;
        await new Promise((r) => setTimeout(r, 80));
        const checkpoint = await fetch(`${baseUrl}/api/long-tasks/${taskId}/checkpoint`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            summary: `worker-${idx}`,
            by: 'SimWorker',
            consumeCall: true,
            stepToken: body.stepToken,
          }),
        });
        assert.equal(checkpoint.status, 200);
        return { idx, allowed: true, status: res.status, stepToken: body.stepToken };
      })(),
    ),
  );

  const allowed = results.filter((r) => r.allowed);
  assert.equal(
    allowed.length,
    1,
    `CONCURRENCY BUG: maxCalls=1 but ${allowed.length} concurrent callers were authorized!`,
  );
  assert.equal(executedCount, 1, `Expected 1 execution, got ${executedCount}`);

  // A subsequent sequential call must also be rejected (409)
  const afterRes = await fetch(`${baseUrl}/api/long-tasks/${taskId}/authorize-step`, { method: 'POST' });
  assert.equal(afterRes.status, 409);

  async function post(path, data = {}, expected = 200) {
    const response = await fetch(baseUrl + '/api/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  const last = await post(`long-tasks/${taskId}/checkpoint`, {
    summary: `worker-${allowed[0].idx}`, by: 'SimWorker', stepToken: allowed[0].stepToken,
  });
  assert.equal(last.replayed, true);
  assert.equal(last.run.callsUsed, 1);

  const test = await post('rooms/room-main/long-tasks', { title: 'Receipt test', maxCalls: 4 }, 201);
  const op = (name, body, expected) => post(`long-tasks/${test.run.id}/${name}`, body, expected);
  const a = await op('authorize-step');
  const b = await op('authorize-step');
  const args = { stepToken: a.stepToken, summary: 'Persist once', by: 'worker' };
  for (const stepToken of [undefined, null, '', 'invalid', allowed[0].stepToken]) {
    await op('checkpoint', { ...args, stepToken }, stepToken === null ? 400 : 409);
  }
  const receipts = await Promise.all(Array.from({ length: 8 }, () => op('checkpoint', args)));
  assert.equal(receipts.filter(r => !r.replayed).length, 1);
  assert.equal(new Set(receipts.map(r => r.checkpointId)).size, 1);
  assert.ok(receipts.every(r => r.run.callsUsed === 1 && r.run.checkpoints.length === 1));
  assert.deepEqual(receipts[0].run.reservedSteps, [b.stepToken]);
  await op('checkpoint', { ...args, summary: 'Conflicting payload' }, 409);
  const second = await op('checkpoint', { ...args, stepToken: b.stepToken });
  assert.equal(second.run.callsUsed, 2);
  assert.notEqual(second.checkpointId, receipts[0].checkpointId);
  const c = await op('authorize-step');
  const d = await op('authorize-step');
  const resolution = { stepToken: c.stepToken, decision: 'called' };
  await op('resolve-step', resolution, 409);
  await op('takeover');
  await op('complete', {}, 400);
  await op('resume', {}, 409);
  assert.equal((await op('resolve-step', resolution)).run.callsUsed, 3);
  assert.equal((await op('resolve-step', resolution)).replayed, true);
  await op('resolve-step', { ...resolution, decision: 'unused' }, 409);
  const released = await op('resolve-step', { stepToken: d.stepToken, decision: 'unused' });
  assert.equal(released.run.callsUsed, 3);
  assert.equal(released.run.reservedSteps, undefined);
  await op('resume');
  await op('checkpoint', { ...args, stepToken: d.stepToken }, 409);
  assert.equal((await op('checkpoint', args)).checkpointId, receipts[0].checkpointId);
  console.log('PASS  concurrent retry, conflict, manual reconciliation and late checkpoint handling');

  console.log('PASS  R2-4 maxCalls=1 strictly allows exactly 1 execution under 5x concurrent requests');
} finally {
  if (hub && !hub.killed) {
    hub.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!hub.killed) hub.kill('SIGKILL');
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-r2-5-'));

function runLockChild({ dataDir, delayBeforeReclaimMs = 0, holdMs = 500, port }) {
  return new Promise((resolve) => {
    const code = `
      import { acquireDataDirLock } from ${JSON.stringify(path.join(root, 'server', 'src', 'storage', 'data-lock.ts'))};
      const holdMs = ${holdMs};
      const delayMs = ${delayBeforeReclaimMs};
      const sleepSync = (ms) => {
        if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      };
      try {
        const handle = acquireDataDirLock({
          dataDir: process.env.TYNK_DATA_DIR,
          port: ${port},
          role: 'hub',
          ...(delayMs > 0 ? { _testHookBeforeReclaim: () => sleepSync(delayMs) } : {}),
        });
        console.log(JSON.stringify({ acquired: true, pid: process.pid, port: ${port} }));
        setTimeout(() => {
          handle.release();
          process.exit(0);
        }, holdMs);
      } catch (err) {
        console.log(JSON.stringify({ acquired: false, code: err?.code, message: err?.message, pid: process.pid }));
        process.exit(3);
      }
    `;
    const child = spawn(tsxBin, ['-e', code], {
      cwd: root,
      env: { ...process.env, TYNK_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d.toString()));
    child.stderr.on('data', (d) => (err += d.toString()));
    child.on('close', (exitCode) => {
      let parsed = null;
      try {
        parsed = JSON.parse(out.trim().split('\n').at(-1) || '{}');
      } catch {}
      resolve({ exitCode, parsed, out, err });
    });
  });
}

try {
  // Scenario 1: Deterministic adversarial TOCTOU timing on stale lock reclaim
  // Seed a dead PID lock file, launch Process A (pauses 250ms right after observing stale lock)
  // and Process B (starts 40ms later with 0 delay, reclaims and holds for 600ms).
  // ONLY ONE process may acquire the lock!
  {
    const dataDir = path.join(tmp, 'race-stale');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'hub.lock.json'),
      JSON.stringify({ pid: 999999, port: 4999, dataDir, role: 'hub', startedAt: Date.now() - 60000 }),
    );

    const pA = runLockChild({ dataDir, delayBeforeReclaimMs: 250, holdMs: 600, port: 5101 });
    await new Promise((r) => setTimeout(r, 40));
    const pB = runLockChild({ dataDir, delayBeforeReclaimMs: 0, holdMs: 600, port: 5102 });

    const [resA, resB] = await Promise.all([pA, pB]);
    const winners = [resA, resB].filter((r) => r.parsed?.acquired === true);
    assert.equal(
      winners.length,
      1,
      `LOCK RACE BUG: expected exactly 1 lock winner on stale reclaim, got ${winners.length}: A=${JSON.stringify(resA.parsed)} B=${JSON.stringify(resB.parsed)}`,
    );
  }

  // Scenario 2: 8-way parallel storm against a stale lock -> strictly 1 winner!
  {
    const dataDir = path.join(tmp, 'race-storm');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'hub.lock.json'),
      JSON.stringify({ pid: 999998, port: 4998, dataDir, role: 'hub', startedAt: Date.now() - 60000 }),
    );
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        runLockChild({ dataDir, delayBeforeReclaimMs: (i % 3) * 20, holdMs: 500, port: 5200 + i }),
      ),
    );
    const winners = results.filter((r) => r.parsed?.acquired === true);
    assert.equal(
      winners.length,
      1,
      `STORM LOCK BUG: expected exactly 1 winner out of 8 parallel processes, got ${winners.length}`,
    );
  }

  console.log('PASS  R2-5 race-free dataDir lock holds mutual exclusion under adversarial stale-lock reclaim & 8-way storm');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

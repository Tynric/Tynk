import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-r2-2-'));

try {
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const script = `
    import assert from 'node:assert/strict';
    import { WorkspaceStore } from ${JSON.stringify(path.join(root, 'server', 'src', 'store.ts'))};

    const store = new WorkspaceStore({ dataDir: process.env.TYNK_DATA_DIR });
    const room = store.listRooms()[0];
    const seat = store.registerAgent({ roomId: room.id, name: 'Worker1', clientType: 'claude-code' });
    const now = Date.now();

    // Seed team with running task + active needs_verification attempt
    store.saveTeam(room.id, {
      id: room.id,
      version: 1,
      mode: 'autonomous',
      paused: false,
      rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'],
      capacity: 4,
      budget: 10,
      spent: 0,
      agents: [{ id: seat.id, name: seat.name, channel: 'cli', skills: [], subscriptions: [], rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'], lastSeen: now, disabled: false, readyAt: 0, watchUntil: 0 }],
      tasks: [{
        id: 'task-r2-2',
        goal: 'g1',
        title: 'Atomic Resolve Task',
        criteria: 'done',
        kind: 'work',
        phase: 'running',
        requires: [],
        rights: ['discuss', 'code'],
        priority: 1,
        created: now,
        readyAt: now,
        offered: seat.id,
        worker: seat.id,
        failures: 0,
        skip: [],
        run: 'att-r2-2',
        revision: 1,
        reviews: [],
        depth: 0,
        risk: 'normal',
      }],
      runs: [{ id: 'att-r2-2', task: 'task-r2-2', member: seat.id, step: 'execute', started: now - 1000, lease: now + 60000, last: now - 1000, revision: 1 }],
      notes: [],
      assets: [],
    });

    store.claimTaskAttempt({ attemptId: 'att-r2-2', taskId: 'task-r2-2', roomId: room.id, seatId: seat.id, step: 'execute', workerPid: process.pid });
    store.markTaskAttemptRunning('att-r2-2', { externalCallDispatched: true, workerPid: process.pid });
    store.finishTaskAttempt('att-r2-2', 'needs_verification', { errorReason: 'interrupted' });

    // Inject ENOSPC on commitStorage (this used to happen on saveTeam AFTER finishTaskAttempt already committed!)
    const storage = store.getStorage();
    storage.beforeCommitHook = () => {
      throw new Error('ENOSPC: simulated disk full on resolve commit');
    };

    assert.equal(typeof store.resolveTaskAttempt, 'function', 'WorkspaceStore.resolveTaskAttempt must exist for atomic single-tx resolution');
    assert.throws(
      () => store.resolveTaskAttempt('att-r2-2', 'mark_completed', { summary: 'Confirmed' }),
      /ENOSPC/,
    );
    storage.beforeCommitHook = undefined;

    // After failed write: attempt MUST STILL be needs_verification and team task MUST STILL be running!
    const afterFailAttempt = store.getTaskAttempt('att-r2-2');
    const afterFailTask = store.getTeam(room.id).tasks.find((t) => t.id === 'task-r2-2');
    assert.equal(afterFailAttempt.status, 'needs_verification', 'Attempt status mutated despite failed commit!');
    assert.equal(afterFailTask.phase, 'running', 'Team task phase mutated despite failed commit!');

    // Now retry resolveTaskAttempt without disk error -> MUST SUCCEED cleanly!
    const res = store.resolveTaskAttempt('att-r2-2', 'mark_completed', { summary: 'Confirmed on retry' });
    assert.equal(res.attempt.status, 'completed');
    assert.equal(res.teamTaskSynced, true);
    assert.equal(res.teamTaskPhase, 'done');
    assert.equal(store.getTeam(room.id).tasks.find((t) => t.id === 'task-r2-2').phase, 'done');
    assert.equal(store.getTaskAttempt('att-r2-2').status, 'completed');

    store.close();
    console.log('PASS  R2-2 atomic single-tx attempt resolution rolls back cleanly on ENOSPC and retries safely');
  `;

  const out = execFileSync(tsxBin, ['-e', script], {
    cwd: root,
    env: { ...process.env, TYNK_DATA_DIR: dataDir, TYNK_STORAGE_ENGINE: 'sqlite' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.stdout.write(out);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

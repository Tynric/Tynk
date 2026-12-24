// 3.5 Long-Task Checkpoints, Call/Time Budgets, Pause, Human Takeover & Moderated Team Experience Suite
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'tsx/esm/api';

const unregister = register();
try {
  const { WorkspaceStore } = await import('../server/src/store.ts');
  const { LongTaskAndExperienceStore } = await import('../server/src/long-tasks.ts');

  const dir = mkdtempSync(join(tmpdir(), 'tynk-35-longtasks-'));
  const dataDir = join(dir, 'data');
  const ws = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
  const lt = new LongTaskAndExperienceStore(dataDir);

  try {
    const roomId = 'room-main';
    ws.updateRoom(roomId, { cliPermission: 'read_only' });
    const seat = ws.registerAgent({ roomId, name: 'Codex', clientType: 'codex', permissionLevel: 'read_only' });

    // The checkpoint and its receipt must roll back together, then survive a fresh connection.
    const receiptRun = lt.createLongTask({ roomId, title: 'Atomic receipt', maxCalls: 3 });
    const { stepToken } = lt.authorizeAutomatedStep(receiptRun.id);
    const request = { stepToken, by: 'Worker', summary: 'Atomic result' };
    const fault = new DatabaseSync(join(dataDir, 'tynk-long-tasks.sqlite'));
    try {
      fault.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON long_task_step_receipts BEGIN SELECT RAISE(ABORT, 'test failure'); END");
      assert.throws(() => lt.recordCheckpoint(receiptRun.id, request), /test failure/);
      assert.equal(lt.getLongTask(receiptRun.id).callsUsed, 0);
      assert.deepEqual(lt.getLongTask(receiptRun.id).reservedSteps, [stepToken]);
      fault.exec('DROP TRIGGER fail_receipt');
    } finally {
      fault.close();
    }
    const cp = lt.commitCheckpoint(receiptRun.id, request);
    const reopened = new LongTaskAndExperienceStore(dataDir);
    try {
      const retry = reopened.commitCheckpoint(receiptRun.id, request);
      assert.equal(retry.checkpointId, cp.checkpointId);
      assert.equal(retry.replayed, true);
      assert.equal(retry.run.callsUsed, 1);
      assert.equal(retry.run.checkpoints.length, 1);
    } finally {
      reopened.close();
    }

    // 1. Long task with checkpoints + call limit enforcement
    const t0 = 1_765_000_000_000;
    const run = lt.createLongTask({
      roomId,
      title: 'Refactor persistence layer',
      maxCalls: 2,
      maxDurationMs: 60_000,
      now: t0,
    });
    const cp1 = lt.recordCheckpoint(run.id, { summary: 'Checkpoint 1: schema ready', by: 'Codex', now: t0 + 10_000 });
    assert.equal(cp1.status, 'running');
    assert.equal(cp1.callsUsed, 1);
    assert.equal(cp1.checkpoints.length, 1);

    // 2. Pause blocks automated continuation, resume restores running state
    const paused = lt.pauseLongTask(run.id, t0 + 15_000);
    assert.equal(paused.status, 'paused');
    assert.equal(paused.elapsedMs, 15_000);
    assert.throws(
      () => lt.recordCheckpoint(run.id, { summary: 'Should block while paused', by: 'Codex', now: t0 + 20_000 }),
      /paused/i,
    );
    const resumed = lt.resumeLongTask(run.id, { now: t0 + 25_000 });
    assert.equal(resumed.status, 'running');

    // 3. Call limit hit (2/2) -> transitions to budget_exceeded and blocks further automated calls!
    const cp2 = lt.recordCheckpoint(run.id, { summary: 'Checkpoint 2: tests drafted', by: 'Codex', now: t0 + 30_000 });
    assert.equal(cp2.status, 'budget_exceeded');
    assert.match(cp2.budgetReason, /call_limit_reached/);
    assert.throws(
      () => lt.recordCheckpoint(run.id, { summary: 'Exceed call cap', by: 'Codex', now: t0 + 35_000 }),
      /budget/i,
    );

    // 4. Time limit enforcement on a second long task
    const timeRun = lt.createLongTask({
      roomId,
      title: 'Long benchmark',
      maxCalls: 10,
      maxDurationMs: 5_000,
      now: t0,
    });
    const timeExceeded = lt.recordCheckpoint(timeRun.id, {
      summary: 'Took 6 seconds',
      by: 'Codex',
      now: t0 + 6_000,
    });
    assert.equal(timeExceeded.status, 'budget_exceeded');
    assert.match(timeExceeded.budgetReason, /time_limit_reached/);

    // 5. Human takeover stops automated calls and allows human checkpoint + completion
    const taken = lt.takeoverLongTask(run.id, { by: 'Human', note: 'Finishing final edge case manually', now: t0 + 40_000 });
    assert.equal(taken.status, 'human_takeover');
    assert.throws(
      () => lt.recordCheckpoint(run.id, { summary: 'Agent should not overwrite human takeover', by: 'Codex', now: t0 + 41_000 }),
      /human takeover/i,
    );
    const humanCp = lt.recordCheckpoint(run.id, {
      summary: 'Human verified edge cases',
      by: 'Human',
      isHuman: true,
      now: t0 + 42_000,
    });
    assert.equal(humanCp.checkpoints.length, 3);
    const done = lt.completeLongTask(run.id, 'Shipped cleanly', 'Human', t0 + 45_000);
    assert.equal(done.status, 'completed');
    assert.equal(done.checkpoints.length, 4);

    // 6. Team experience requires user review, supports revoke & delete, and NEVER expands permissions!
    const proposed = lt.proposeExperience({
      roomId,
      title: 'Always run PRAGMA wal_checkpoint before atomic DB rename',
      content: 'Prevents orphan WAL sidecars during migration swaps.',
      proposedBy: 'Codex',
    });
    assert.equal(proposed.status, 'pending_review');
    assert.equal(proposed.grantsPermissions, false);
    assert.equal(lt.listExperiences(roomId, { approvedOnly: true }).length, 0, 'Unreviewed experience must not be active');

    const approved = lt.approveExperience(proposed.id, 'Human');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.grantsPermissions, false);
    assert.equal(lt.listExperiences(roomId, { approvedOnly: true }).length, 1);

    // Verify room & agent permissions were NOT widened by approving experience!
    assert.equal(ws.getRoom(roomId).cliPermission, 'read_only');
    assert.equal(ws.getSnapshot().agents.find((a) => a.id === seat.id).permissionLevel, 'read_only');

    // Revoke immediately removes it from active list
    const revoked = lt.revokeExperience(proposed.id, 'Human', 'Superseded by newer rule');
    assert.equal(revoked.status, 'revoked');
    assert.equal(lt.listExperiences(roomId, { approvedOnly: true }).length, 0);

    // Delete removes it permanently
    assert.equal(lt.deleteExperience(proposed.id), true);
    assert.equal(lt.listExperiences(roomId).length, 0);

    console.log('PASS  3.5 long-task checkpoints, call/time limits, pause, human takeover, and moderated team experience verified');
  } finally {
    lt.close();
    ws.close();
    rmSync(dir, { recursive: true, force: true });
  }
} finally {
  unregister();
}

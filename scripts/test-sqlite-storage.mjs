// A1 + A2 Verification Suite:
// - Verified 2.5 JSON -> SQLite migration (double import, interrupted import, corrupt file, backup preservation)
// - Transactional sendMessage pilot (idempotent commandId, 409 conflict, disk write failure zero phantom state, post-commit crash retry)
// - Full write path persistence across restarts (rooms, agents, messages, tasks, teams, artifacts, resources, map)
// - Task attempt exclusivity, stale attempt rejection, and 3-point crash recovery (needs_verification)
// - Visibility-scoped contiguous sequence numbers & deletion payload scrubbing
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'tsx/esm/api';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixtureStatePath = resolve(__dirname, 'fixtures', 'tynk-25', 'state.json');

const unregister = register();

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

try {
  const { WorkspaceStore, CommandConflictError } = await import('../server/src/store.ts');
  const { AttemptAlreadyClaimedError, StaleAttemptError } = await import('../server/src/storage/protocol.ts');

  // ---------------------------------------------------------------------------
  // 1. Corrupt state.json must abort cleanly, leave no empty DB, preserve original
  // ---------------------------------------------------------------------------
  {
    const dir = makeTempDir('tynk-a1-corrupt-');
    try {
      const dataDir = join(dir, 'data');
      mkdirSync(dataDir, { recursive: true });
      const rawCorrupt = '{"rooms": [broken json';
      writeFileSync(join(dataDir, 'state.json'), rawCorrupt, { mode: 0o600 });

      assert.throws(() => new WorkspaceStore({ dataDir, storageEngine: 'sqlite' }), /corrupted|invalid/i);
      assert.equal(existsSync(join(dataDir, 'tynk.sqlite')), false, 'Must never create empty SQLite DB on corrupt input');
      assert.equal(readFileSync(join(dataDir, 'state.json'), 'utf8'), rawCorrupt, 'Original corrupt file must remain untouched');
      console.log('PASS  A1 corrupt state.json aborts without creating empty DB');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Interrupted import cleanup + verified first migration + idempotent second open
  // ---------------------------------------------------------------------------
  {
    const dir = makeTempDir('tynk-a1-migrate-');
    try {
      const dataDir = join(dir, 'data');
      mkdirSync(dataDir, { recursive: true });
      const fixtureRaw = readFileSync(fixtureStatePath, 'utf8').replaceAll('__REPO_ROOT__', join(dir, 'repo'));
      const fixtureSha = crypto.createHash('sha256').update(fixtureRaw).digest('hex');
      writeFileSync(join(dataDir, 'state.json'), fixtureRaw, { mode: 0o600 });
      // Simulate leftover partial temp DB from a previously killed import
      writeFileSync(join(dataDir, 'tynk.sqlite.importing-interrupted-1'), 'partial-garbage');

      const store1 = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
      try {
        const rep = store1.getStorage().migrationReport;
        assert.equal(rep.migrated, true);
        assert.equal(rep.sourceSha256, fixtureSha);
        assert.ok(rep.preMigrateBackupPath && existsSync(rep.preMigrateBackupPath));
        assert.equal(
          crypto.createHash('sha256').update(readFileSync(rep.preMigrateBackupPath)).digest('hex'),
          fixtureSha,
          'Pre-migration backup SHA-256 must match original state.json',
        );
        assert.equal(existsSync(join(dataDir, 'state.json.migrated')), true);
        assert.equal(
          readdirSync(dataDir).some((f) => f.startsWith('tynk.sqlite.importing-')),
          false,
          'Stale importing temp files must be cleaned up',
        );

        const snap = store1.getSnapshot();
        assert.equal(snap.rooms.length, 3);
        assert.equal(snap.agents.filter((a) => a.name === 'Codex').length, 2);
        assert.equal(snap.messages.find((m) => m.id === 'msg-dm-seat1')?.whisperSeatId, 'seat-codex-1');
        assert.equal(snap.messages.find((m) => m.id === 'msg-dm-seat2')?.whisperSeatId, 'seat-codex-2');
        assert.equal(snap.resources.find((r) => r.id === 'res-archive-1')?.archiveCount, 2);
        assert.equal(snap.mapNodes.length, 3);
        assert.equal(snap.mapEdges.length, 2);
        assert.equal(snap.teams?.length, 1);
      } finally {
        store1.close();
      }

      // Open a second time -> must NOT re-import or duplicate records
      const store2 = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
      try {
        assert.equal(store2.getStorage().migrationReport.migrated, false);
        assert.equal(store2.getSnapshot().messages.length, 8);
        assert.equal(store2.getSnapshot().rooms.length, 3);
        console.log('PASS  A1 interrupted import recovery, verified migration, and idempotent reopen');
      } finally {
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Disk write failure zero phantom state + idempotent commandId + 409 conflict + post-commit crash retry
  // ---------------------------------------------------------------------------
  {
    const dir = makeTempDir('tynk-a1-tx-');
    try {
      const dataDir = join(dir, 'data');
      const store = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
      const emitted = [];
      store.on('update', (e) => emitted.push(e.event));
      store.on('sync_event', (e) => emitted.push('sync:' + e.eventType));

      const beforeCount = store.getSnapshot().messages.length;
      const beforeSeq = store.getRoom('room-main').seqCounter;

      // Inject simulated disk write failure before commit
      store.getStorage().beforeCommitHook = () => {
        throw new Error('ENOSPC: simulated disk full');
      };
      assert.throws(
        () =>
          store.sendMessage({
            roomId: 'room-main',
            senderName: 'Human',
            senderType: 'human',
            content: 'must-not-stick',
            commandId: 'cmd-disk-fail',
          }),
        /ENOSPC/,
      );
      store.getStorage().beforeCommitHook = undefined;

      // Zero phantom state in memory and zero events emitted
      assert.equal(store.getSnapshot().messages.length, beforeCount);
      assert.equal(store.getRoom('room-main').seqCounter, beforeSeq);
      assert.equal(emitted.length, 0, 'No SSE/sync event may fire on failed commit');

      // Simulate commit succeeding, then crash/abort before client receives HTTP response
      store.getStorage().afterCommitHook = () => {
        throw new Error('SIMULATED_CRASH_AFTER_COMMIT');
      };
      assert.throws(
        () =>
          store.sendMessage({
            roomId: 'room-main',
            senderName: 'Human',
            senderType: 'human',
            content: 'committed-before-crash',
            commandId: 'cmd-crash-retry',
          }),
        /SIMULATED_CRASH_AFTER_COMMIT/,
      );
      store.getStorage().afterCommitHook = undefined;
      store.close();

      // Reopen store (simulating restart) and retry with the exact same commandId
      const restarted = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
      try {
        const retried = restarted.sendMessage({
          roomId: 'room-main',
          senderName: 'Human',
          senderType: 'human',
          content: 'committed-before-crash',
          commandId: 'cmd-crash-retry',
        });
        assert.equal(retried.content, 'committed-before-crash');
        const matches = restarted.getSnapshot().messages.filter((m) => m.content === 'committed-before-crash');
        assert.equal(matches.length, 1, 'Retried command after post-commit crash must leave exactly 1 copy');

        // Same commandId with DIFFERENT content must be rejected with CommandConflictError
        assert.throws(
          () =>
            restarted.sendMessage({
              roomId: 'room-main',
              senderName: 'Human',
              senderType: 'human',
              content: 'tampered-different-content',
              commandId: 'cmd-crash-retry',
            }),
          CommandConflictError,
        );
        console.log('PASS  A1 disk write rollback, post-commit crash retry dedup, and command conflict rejection');
      } finally {
        restarted.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------------------
  // 4. A2 All write paths + Task Attempt Exclusivity + 3-point interruption + Visibility/Privacy Scrubbing
  // ---------------------------------------------------------------------------
  {
    const dir = makeTempDir('tynk-a2-all-');
    try {
      const dataDir = join(dir, 'data');
      const store = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });

      // Exercise all write paths
      const room2 = store.createRoom({ name: 'Project Two' });
      store.updateRoom(room2.id, {
        memory: { version: 1, items: [{ id: 'm1', text: 'Persist memory', at: Date.now() }] },
      });
      const seat1 = store.registerAgent({ roomId: room2.id, name: 'Codex', clientType: 'codex' });
      const seat2 = store.registerAgent({ roomId: room2.id, name: 'Claude', clientType: 'claude-code' });
      const pubMsg = store.sendMessage({
        roomId: room2.id,
        senderName: 'Human',
        senderType: 'human',
        content: 'Public message 1',
      });
      const privMsg = store.sendMessage({
        roomId: room2.id,
        senderName: 'Human',
        senderType: 'human',
        content: 'Top-secret whisper for seat1',
        whisperTo: seat1.name,
        whisperSeatId: seat1.id,
      });
      const pubMsg2 = store.sendMessage({
        roomId: room2.id,
        senderName: 'Human',
        senderType: 'human',
        content: 'Public message 2',
      });
      store.editMessage(pubMsg.id, 'Public message 1 edited');
      store.toggleReaction(pubMsg.id, '👍', 'Human');
      const task = store.createTask({ roomId: room2.id, title: 'Ship A2', createdBy: 'Human' });
      store.updateTask(task.id, { status: 'in_progress', assignee: 'Codex', actorName: 'Human' });
      store.writeArtifact({ roomId: room2.id, title: 'Design.md', content: '# Design', author: 'Human' });
      const res = store.addResource({ roomId: room2.id, name: 'spec.md', content: 'spec body' });
      store.addMapNode({ roomId: room2.id, type: 'branch', summary: 'SQLite branch', createdBy: 'Human' });

      // Verify contiguous scopeSeq on 'public' scope (no false gap caused by private whisper!)
      const pubEvents = store.listSyncEventsAfter('public', 0, 500).events;
      assert.ok(pubEvents.length >= 5);
      for (let i = 0; i < pubEvents.length; i++) {
        assert.equal(pubEvents[i].scopeSeq, i + 1, 'public scopeSeq must be strictly contiguous with no gaps');
      }
      assert.doesNotMatch(JSON.stringify(pubEvents), /Top-secret whisper/, 'Private whisper must never enter public scope');

      // Verify seat1 sees BOTH public messages AND its whisper with contiguous scopeSeq; seat2 sees public messages and ZERO seat1 whispers!
      const seat1Events = store.listSyncEventsAfter(`seat:${seat1.id}`, 0, 500).events;
      const seat2Events = store.listSyncEventsAfter(`seat:${seat2.id}`, 0, 500).events;
      assert.match(JSON.stringify(seat1Events), /Top-secret whisper/);
      assert.match(JSON.stringify(seat1Events), /Public message 2/);
      assert.match(JSON.stringify(seat2Events), /Public message 2/);
      assert.doesNotMatch(JSON.stringify(seat2Events), /Top-secret whisper/);
      for (let i = 0; i < seat1Events.length; i++) {
        assert.equal(seat1Events[i].scopeSeq, i + 1, 'seat1 scopeSeq must be strictly contiguous');
      }

      // Verify getScopedSnapshot enforces visibility boundaries too!
      const pubSnap = store.getScopedSnapshot('public');
      assert.doesNotMatch(JSON.stringify(pubSnap.messages), /Top-secret whisper/);
      const seat1Snap = store.getScopedSnapshot(`seat:${seat1.id}`);
      assert.match(JSON.stringify(seat1Snap.messages), /Top-secret whisper/);
      const seat2Snap = store.getScopedSnapshot(`seat:${seat2.id}`);
      assert.doesNotMatch(JSON.stringify(seat2Snap.messages), /Top-secret whisper/);

      // Clear public messages and verify historical sync_events payloads are scrubbed!
      store.clearRoomMessages(room2.id, false);
      const ownerEventsAfterClear = store.listSyncEventsAfter('owner', 0, 500).events;
      assert.doesNotMatch(
        JSON.stringify(ownerEventsAfterClear),
        /Public message 1 edited|Public message 2/,
        'Deleted message content must be scrubbed from sync_events',
      );
      // Private whisper still retained in room
      assert.equal(store.getSnapshot().messages.some((m) => m.id === privMsg.id), true);

      // Task attempt exclusivity & stale runner protection
      const att1 = store.claimTaskAttempt({
        taskId: 'task-exclusive-1',
        roomId: room2.id,
        seatId: seat1.id,
        step: 'execute',
      });
      // Competing runner must fail atomically
      assert.throws(
        () =>
          store.claimTaskAttempt({
            taskId: 'task-exclusive-1',
            roomId: room2.id,
            seatId: seat2.id,
            step: 'execute',
          }),
        AttemptAlreadyClaimedError,
      );
      store.finishAttempt?.(att1.attemptId, 'failed'); // verify helper on store
      store.finishTaskAttempt(att1.attemptId, 'failed', { errorReason: 'first try failed' });

      // New attempt succeeds after terminal status
      const att2 = store.claimTaskAttempt({
        taskId: 'task-exclusive-1',
        roomId: room2.id,
        seatId: seat2.id,
        step: 'execute',
      });
      // Stale runner (att1) attempting to submit result or heartbeat must be rejected!
      assert.throws(() => store.heartbeatTaskAttempt(att1.attemptId, 60_000), StaleAttemptError);
      assert.throws(
        () => store.finishTaskAttempt(att1.attemptId, 'completed', { outcomeSummary: 'stale override' }),
        StaleAttemptError,
      );
      assert.equal(store.getTaskAttempt(att2.attemptId)?.status, 'claimed');

      // 3-point interruption test:
      // Point B: claimed, external call NOT dispatched (att2)
      // Point C: running, external call ALREADY dispatched (att3)
      const att3 = store.claimTaskAttempt({
        taskId: 'task-external-unknown',
        roomId: room2.id,
        seatId: seat1.id,
        step: 'execute',
      });
      store.markTaskAttemptRunning(att3.attemptId, {
        externalCallDispatched: true,
        providerSessionId: 'sess-ext-1',
        workerPid: 999999,
      });

      store.close();

      // Restart Hub -> boot reconciliation must distinguish Point B vs Point C!
      const reopened = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
      try {
        const snap = reopened.getSnapshot();
        assert.ok(snap.rooms.some((r) => r.id === room2.id));
        assert.equal(reopened.getRoom(room2.id)?.memory?.items?.[0]?.text, 'Persist memory');
        assert.ok(snap.tasks.some((t) => t.id === task.id && t.status === 'in_progress'));
        assert.ok(snap.artifacts.some((a) => a.roomId === room2.id && a.title === 'Design.md'));
        assert.ok(snap.resources.some((r) => r.id === res.id));
        assert.ok(snap.mapNodes.some((n) => n.roomId === room2.id && n.summary === 'SQLite branch'));

        // Point B (not dispatched) -> safely closed as 'failed', allowing a fresh claim
        assert.equal(reopened.getTaskAttempt(att2.attemptId)?.status, 'failed');
        const freshAfterB = reopened.claimTaskAttempt({
          taskId: 'task-exclusive-1',
          roomId: room2.id,
          seatId: seat2.id,
          step: 'execute',
        });
        assert.equal(freshAfterB.status, 'claimed');

        // Point C (external call dispatched, outcome unknown) -> marked 'needs_verification', blocking auto re-claim!
        const recC = reopened.getTaskAttempt(att3.attemptId);
        assert.equal(recC?.status, 'needs_verification');
        assert.throws(
          () =>
            reopened.claimTaskAttempt({
              taskId: 'task-external-unknown',
              roomId: room2.id,
              seatId: seat1.id,
              step: 'execute',
            }),
          AttemptAlreadyClaimedError,
          'needs_verification attempt must block automatic re-dispatch',
        );

        // Online SQLite backup test (includes WAL data)
        const backup = await reopened.backupStateAsync();
        assert.equal(backup.format, 'sqlite');
        assert.ok(existsSync(backup.file));
        const bdb = new DatabaseSync(backup.file);
        try {
          const roomCount = bdb.prepare('SELECT COUNT(*) as c FROM rooms').get().c;
          assert.equal(roomCount, 2);
        } finally {
          bdb.close();
        }
        console.log('PASS  A2 full write persistence, attempt exclusivity, needs_verification, privacy scrubbing, and online backup');
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
} finally {
  unregister();
}

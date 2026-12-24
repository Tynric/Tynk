// B0 Independent Sync Merge Engine Test Suite
// Verifies: add, edit, delete, duplicate, out-of-order, gap, cross-epoch, unauthorized event, and multi-window convergence.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const __dirname = dirname(fileURLToPath(import.meta.url));
const samples = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'tynk-30', 'protocol-samples.json'), 'utf8'));

const unregister = register();
try {
  const {
    createInitialSyncState,
    applySnapshot,
    applySyncEvent,
    applySyncBatch,
    hasPendingGap,
  } = await import('../web/src/sync/merge.ts');

  const baseSnapshot = {
    rooms: [
      {
        id: 'room-main',
        name: 'Main',
        group: 'Fixtures',
        leadName: 'Human',
        workspacePath: '',
        description: '',
        mode: 'orchestrated',
        paused: false,
        turnLock: 0,
        autoTurnsUsed: 0,
        seqCounter: 7,
        createdAt: 1765000000000,
      },
    ],
    agents: [],
    messages: [],
    tasks: [],
    artifacts: [],
    resources: [],
    mapNodes: [],
    mapEdges: [],
    sync: samples.initialSnapshotMeta,
  };

  // 1. Add -> Edit -> Private -> Delete using A0 protocol samples
  {
    let state = applySnapshot(createInitialSyncState('owner'), baseSnapshot);
    assert.equal(state.workspaceEpoch, 'ep_fixture_0001');
    assert.equal(state.lastAppliedScopeSeq, 10);

    // Apply evt-11 (add), evt-12 (edit), evt-13 (private whisper), evt-14 (delete)
    const r1 = applySyncEvent(state, samples.events[0]);
    assert.equal(r1.action, 'applied');
    assert.equal(r1.state.data.messages.length, 1);
    assert.equal(r1.state.data.messages[0].content, 'Initial incremental event');
    state = r1.state;

    // Duplicate delivery of evt-11 must be ignored idempotently
    const dup = applySyncEvent(state, samples.events[0]);
    assert.equal(dup.action, 'ignored_duplicate');
    assert.equal(dup.state.data.messages.length, 1);

    // Edit evt-12
    const r2 = applySyncEvent(state, samples.events[1]);
    assert.equal(r2.action, 'applied');
    assert.equal(r2.state.data.messages[0].content, 'Initial incremental event (edited)');
    assert.equal(r2.state.data.messages[0].edited, true);
    state = r2.state;

    // Private whisper evt-13 visible to owner
    const r3 = applySyncEvent(state, samples.events[2]);
    assert.equal(r3.action, 'applied');
    assert.equal(r3.state.data.messages.length, 2);
    state = r3.state;

    // Delete evt-14 removes msg-11, keeps msg-13-dm
    const r4 = applySyncEvent(state, samples.events[3]);
    assert.equal(r4.action, 'applied');
    assert.deepEqual(r4.state.data.messages.map((m) => m.id), ['msg-13-dm']);
    state = r4.state;

    // Cross-epoch / reset event triggers resync_required
    const r5 = applySyncEvent(state, samples.events[4]);
    assert.equal(r5.action, 'resync_required');
    assert.equal(r5.state.needsResync, true);
    console.log('PASS  B0 add, edit, delete, duplicate, and cross-epoch/reset detection');
  }

  // 2. Out-of-order buffering & drainage + large gap detection
  {
    let state = applySnapshot(createInitialSyncState('owner'), baseSnapshot);
    // Deliver seq 12 before seq 11
    const ooo = applySyncEvent(state, samples.events[1]);
    assert.equal(ooo.action, 'buffered');
    assert.equal(hasPendingGap(ooo.state), true);
    assert.equal(ooo.state.lastAppliedScopeSeq, 10);
    assert.equal(ooo.state.data.messages.length, 0);

    // Now seq 11 arrives -> both 11 and 12 drain in exact order!
    const drained = applySyncEvent(ooo.state, samples.events[0]);
    assert.equal(drained.action, 'applied');
    assert.equal(drained.appliedCount, 2);
    assert.equal(drained.state.lastAppliedScopeSeq, 12);
    assert.equal(hasPendingGap(drained.state), false);
    assert.equal(drained.state.data.messages[0].content, 'Initial incremental event (edited)');

    // Large unrecoverable gap (seq 100 after seq 12) triggers resync_required
    const hugeGap = applySyncEvent(drained.state, { ...samples.events[0], scopeSeq: 100 });
    assert.equal(hugeGap.action, 'resync_required');
    assert.equal(hugeGap.resyncReason, 'gap_detected');
    console.log('PASS  B0 out-of-order reorder buffer and gap resync detection');
  }

  // 3. Unauthorized event rejection (public & wrong seat scope reject seat-codex-1 private whisper)
  {
    const pubState = applySnapshot(createInitialSyncState('public'), {
      ...baseSnapshot,
      sync: { ...samples.initialSnapshotMeta, scope: 'public' },
    });
    const seat2State = applySnapshot(createInitialSyncState('seat:seat-codex-2'), {
      ...baseSnapshot,
      sync: { ...samples.initialSnapshotMeta, scope: 'seat:seat-codex-2' },
    });
    const privEvt = samples.events[2]; // private_seat seat-codex-1
    assert.equal(applySyncEvent(pubState, privEvt).action, 'ignored_unauthorized');
    assert.equal(applySyncEvent(seat2State, privEvt).action, 'ignored_unauthorized');
    assert.equal(pubState.data.messages.length, 0);
    assert.equal(seat2State.data.messages.length, 0);

    // Authorized seat-codex-1 accepts it
    const seat1State = applySnapshot(createInitialSyncState('seat:seat-codex-1'), {
      ...baseSnapshot,
      sync: { ...samples.initialSnapshotMeta, scope: 'seat:seat-codex-1', scopeSeq: 12 },
    });
    const okSeat1 = applySyncEvent(seat1State, privEvt);
    assert.equal(okSeat1.action, 'applied');
    assert.equal(okSeat1.state.data.messages.length, 1);
    console.log('PASS  B0 unauthorized private event rejection and authorized seat acceptance');
  }

  // 4. Cross-epoch non-reset event triggers epoch_mismatch
  {
    const state = applySnapshot(createInitialSyncState('owner'), baseSnapshot);
    const foreign = { ...samples.events[0], workspaceEpoch: 'ep_different_epoch' };
    const res = applySyncEvent(state, foreign);
    assert.equal(res.action, 'resync_required');
    assert.equal(res.resyncReason, 'epoch_mismatch');
    assert.equal(res.state.data.messages.length, 0);
    console.log('PASS  B0 cross-epoch event triggers epoch_mismatch resync');
  }

  // 5. Multi-window convergence (live stream vs disconnected/reconnected + out-of-order + duplicate replay)
  {
    const stream = samples.events.slice(0, 4); // seq 11, 12, 13, 14
    const winA = applySyncBatch(applySnapshot(createInitialSyncState('owner'), baseSnapshot), stream);

    // Window B gets 11, disconnects, reconnects with duplicate 11 + out-of-order 13, 12, 14
    let winB = applySnapshot(createInitialSyncState('owner'), baseSnapshot);
    winB = applySyncEvent(winB, stream[0]).state;
    winB = applySyncBatch(winB, [stream[0], stream[2], stream[1], stream[3]]).state;

    assert.equal(winA.state.lastAppliedScopeSeq, winB.lastAppliedScopeSeq);
    assert.deepEqual(winA.state.data, winB.data);
    console.log('PASS  B0 multi-window state convergence under disconnect, duplicates, and reordering');
  }
} finally {
  unregister();
}

// 3.2-B Dynamic Member Addition & Handover Verification Suite
// Verifies: manual replacement when member unavailable, dependency preservation,
// maxRuns preservation, independent review enforcement, and ZERO private whisper leakage.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'tsx/esm/api';

const unregister = register();
try {
  const { WorkspaceStore } = await import('../server/src/store.ts');
  const { performMemberHandover } = await import('../server/src/handover.ts');

  const dir = mkdtempSync(join(tmpdir(), 'tynk-32b-handover-'));
  const store = new WorkspaceStore({ dataDir: join(dir, 'data'), storageEngine: 'sqlite' });
  try {
    const roomId = 'room-main';
    const executor = store.registerAgent({ roomId, name: 'Codex', clientType: 'codex', role: 'Dev' });
    const reviewer = store.registerAgent({ roomId, name: 'Claude', clientType: 'claude-code', role: 'Reviewer' });

    // Seed public decision AND private whisper to executor (which must NEVER leak into handover!)
    store.sendMessage({
      roomId,
      senderName: 'Human',
      senderType: 'human',
      content: '[DECISION] Keep SQLite WAL enabled.',
    });
    store.sendMessage({
      roomId,
      senderName: 'Human',
      senderType: 'human',
      content: 'SECRET-PRIVATE-WHISPER-TOKEN-999',
      whisperTo: executor.name,
      whisperSeatId: executor.id,
    });

    // Create a tracked room task with independent reviewer
    const roomTask = store.createTask({
      roomId,
      title: 'Implement migration',
      acceptanceCriteria: 'All tests pass',
      assignee: executor.name,
      reviewer: reviewer.name,
      createdBy: 'Human',
    });

    // Seed a Swarm team with maxRuns=6, independent reviewer, and dependent tasks (t2 requires t1)
    store.teamAction(roomId, { op: 'goal', text: 'Ship 3.2 feature' });
    const team = store.getTeam(roomId);
    team.swarm = { executor: executor.id, reviewer: reviewer.id, maxRuns: 6 };
    const planTask = team.tasks[0];
    const t1 = {
      ...planTask,
      id: 'team-t1',
      title: 'Step 1',
      kind: 'work',
      phase: 'ready',
      requires: [],
      preferred: executor.id,
      preferredReviewer: reviewer.id,
    };
    const t2 = {
      ...planTask,
      id: 'team-t2',
      title: 'Step 2',
      kind: 'work',
      phase: 'waiting',
      requires: ['team-t1'],
      preferred: executor.id,
      preferredReviewer: reviewer.id,
    };
    team.tasks.push(t1, t2);
    store.teamAction(roomId);

    // Mark original executor unavailable (muted)
    store.updateAgent(executor.id, { muted: true });

    // 1. Handing over executor role to the independent reviewer MUST be rejected!
    assert.throws(
      () =>
        performMemberHandover(store, {
          roomId,
          fromSeatId: executor.id,
          toSeatId: reviewer.id,
          reason: 'Try collapsing reviewer into executor',
        }),
      /独立复核|independent reviewer/i,
    );

    // 2. Dynamically add a new replacement member and hand over cleanly
    const result = performMemberHandover(store, {
      roomId,
      fromSeatId: executor.id,
      newMember: { name: 'Gemini', clientType: 'gemini-cli', role: 'Backup Dev', skills: ['ts'] },
      reason: 'Codex seat unavailable',
    });

    assert.equal(result.ok, true);
    assert.equal(result.toSeatName, 'Gemini');
    assert.equal(result.preservedMaxRuns, 6);
    assert.deepEqual(result.preservedDependencies['team-t2'], ['team-t1']);
    assert.ok(result.reassignedTeamTaskIds.includes('team-t1'));
    assert.ok(result.reassignedTeamTaskIds.includes('team-t2'));
    assert.deepEqual(result.reassignedRoomTaskIds, [roomTask.id]);

    // Verify independent review & maxRuns preserved on team
    const updatedTeam = store.getTeam(roomId);
    assert.equal(updatedTeam.swarm.executor, result.toSeatId);
    assert.equal(updatedTeam.swarm.reviewer, reviewer.id);
    assert.equal(updatedTeam.swarm.maxRuns, 6);
    assert.deepEqual(updatedTeam.tasks.find((t) => t.id === 'team-t2').requires, ['team-t1']);

    // Verify tracked room task kept reviewer intact and switched assignee
    const updatedRoomTask = store.listTasks(roomId).find((t) => t.id === roomTask.id);
    assert.equal(updatedRoomTask.assignee, 'Gemini');
    assert.equal(updatedRoomTask.reviewer, reviewer.name);

    // Verify ZERO private whisper leakage in handover brief, team notes, or public handoff message!
    assert.match(result.handoverBrief, /Keep SQLite WAL enabled/);
    assert.doesNotMatch(result.handoverBrief, /SECRET-PRIVATE-WHISPER-TOKEN-999/);
    assert.doesNotMatch(JSON.stringify(updatedTeam.notes), /SECRET-PRIVATE-WHISPER-TOKEN-999/);
    const pubMsgs = store.listRoomMessages(roomId);
    assert.doesNotMatch(JSON.stringify(pubMsgs), /SECRET-PRIVATE-WHISPER-TOKEN-999/);

    console.log('PASS  3.2-B dynamic member replacement, dependency/maxRuns/independent-review preservation, and private-chat isolation');
  } finally {
    store.close();
  }

  // Verify handover team state actually persisted to SQLite across restart!
  const reopened = new WorkspaceStore({ dataDir: join(dir, 'data'), storageEngine: 'sqlite' });
  try {
    const persistedTeam = reopened.getTeam('room-main');
    assert.ok(persistedTeam, 'Team must persist across restart');
    assert.equal(persistedTeam.swarm.maxRuns, 6);
    const geminiSeat = reopened.getSnapshot().agents.find((a) => a.name === 'Gemini');
    assert.ok(geminiSeat);
    assert.equal(persistedTeam.swarm.executor, geminiSeat.id);
    assert.equal(persistedTeam.tasks.find((t) => t.id === 'team-t2').preferred, geminiSeat.id);
    console.log('PASS  3.2-B handover persistence across SQLite restart verified');
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
} finally {
  unregister();
}

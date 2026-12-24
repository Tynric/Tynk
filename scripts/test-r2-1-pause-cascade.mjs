import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-r2-1-'));

try {
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const script = `
    import assert from 'node:assert/strict';
    import { WorkspaceStore } from ${JSON.stringify(path.join(root, 'server', 'src', 'store.ts'))};

    const store = new WorkspaceStore({ dataDir: process.env.TYNK_DATA_DIR });
    const parent = store.listRooms()[0];
    store.registerAgent({ roomId: parent.id, name: 'Worker1', clientType: 'claude-code' });

    const { roomId: childId } = store.threadAction(parent.id, {
      op: 'create',
      kind: 'project',
      name: 'ChildSubproject',
    });
    const { roomId: grandId } = store.threadAction(childId, {
      op: 'create',
      kind: 'thread',
      name: 'GrandThread',
    });

    // Give parent and child active teams
    store.teamAction(parent.id, { op: 'goal', text: 'Parent goal' });
    store.teamAction(childId, { op: 'goal', text: 'Child goal' });

    assert.equal(store.getRoom(parent.id).paused, false);
    assert.equal(store.getRoom(childId).paused, false);
    assert.equal(store.getRoom(grandId).paused, false);

    // Inject ENOSPC on the 2nd commit (simulating parent commit succeeding and child commit failing)
    // With atomic single-transaction pause cascade, there must only be 1 commit total!
    const storage = store.getStorage();
    let commitsDuringPause = 0;
    storage.beforeCommitHook = () => {
      commitsDuringPause++;
      if (commitsDuringPause === 2) {
        throw new Error('ENOSPC: simulated disk full on cascading child write');
      }
    };

    try {
      store.updateRoom(parent.id, { paused: true });
    } catch {
      // If it threw on 2nd commit, parent must NOT be paused while child is still unpaused!
    } finally {
      storage.beforeCommitHook = undefined;
    }

    const pRoom = store.getRoom(parent.id);
    const cRoom = store.getRoom(childId);
    const gRoom = store.getRoom(grandId);

    // Invariant 1: Parent, child, and grandchild must NEVER be split-brain (all paused OR none paused).
    assert.equal(cRoom.paused, pRoom.paused, 'Split-brain: parent.paused=' + pRoom.paused + ' but child.paused=' + cRoom.paused);
    assert.equal(gRoom.paused, pRoom.paused, 'Split-brain: parent.paused=' + pRoom.paused + ' but grandchild.paused=' + gRoom.paused);
    // Invariant 2: Must commit in a single atomic transaction (commitsDuringPause === 1)
    assert.equal(commitsDuringPause, 1, 'Expected 1 atomic commit for parent+descendants pause, got ' + commitsDuringPause);
    assert.equal(pRoom.paused, true);
    assert.equal(cRoom.thread.pausedByParent, true);
    assert.equal(gRoom.thread.pausedByParent, true);
    assert.equal(store.getTeam(parent.id).paused, true);
    assert.equal(store.getTeam(childId).paused, true);

    // Now inject ENOSPC on the 1st commit during resume -> ZERO rooms or pausedByParent flags may mutate!
    storage.beforeCommitHook = () => {
      throw new Error('ENOSPC: simulated disk full on resume');
    };
    assert.throws(() => store.updateRoom(parent.id, { paused: false }), /ENOSPC/);
    storage.beforeCommitHook = undefined;

    assert.equal(store.getRoom(parent.id).paused, true);
    assert.equal(store.getRoom(childId).paused, true);
    assert.equal(store.getRoom(childId).thread.pausedByParent, true, 'pausedByParent mutated before commit!');
    assert.equal(store.getRoom(grandId).paused, true);
    assert.equal(store.getRoom(grandId).thread.pausedByParent, true, 'grandchild pausedByParent mutated before commit!');

    // Clean resume succeeds atomically in 1 commit
    commitsDuringPause = 0;
    storage.beforeCommitHook = () => { commitsDuringPause++; };
    store.updateRoom(parent.id, { paused: false });
    storage.beforeCommitHook = undefined;
    assert.equal(commitsDuringPause, 1);
    assert.equal(store.getRoom(parent.id).paused, false);
    assert.equal(store.getRoom(childId).paused, false);
    assert.equal(store.getRoom(grandId).paused, false);
    assert.equal(store.getTeam(parent.id).paused, false);
    assert.equal(store.getTeam(childId).paused, false);

    store.close();
    console.log('PASS  R2-1 atomic single-transaction parent/descendant/team pause & resume verified');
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

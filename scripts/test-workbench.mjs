// 3.3 Engineering Workbench Verification Suite
// Verifies: read-only logs, file diff, test results, read-only file preview,
// strict per-panel worktree binding (main repo vs isolated Git worktree), and private-chat exclusion.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'tsx/esm/api';

const unregister = register();
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'tynk-33-workbench-')));
const prevHome = process.env.HOME;
process.env.HOME = temp;

try {
  const { WorkspaceStore } = await import('../server/src/store.ts');
  const { checkout } = await import('../server/src/worktrees.ts');
  const { getEngineeringWorkbench, readWorkbenchFilePreview } = await import('../server/src/workbench.ts');

  const repoDir = join(temp, 'demo-repo');
  mkdirSync(repoDir, { recursive: true });
  const git = (...args) =>
    execFileSync(
      'git',
      ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=t@example.invalid', ...args],
      { cwd: repoDir, env: { ...process.env, HOME: temp } },
    );

  git('init', '-q');
  writeFileSync(join(repoDir, 'app.js'), 'export const v = 1;\n');
  git('add', 'app.js');
  git('commit', '-qm', 'initial');

  const store = new WorkspaceStore({ dataDir: join(temp, 'data'), storageEngine: 'sqlite' });
  try {
    store.updateRoom('room-main', { workspacePath: repoDir });
    const seat = store.registerAgent({ roomId: 'room-main', name: 'Codex', clientType: 'codex' });

    // Create an isolated worktree bound to a child thread room
    let branchRoomId;
    let branchWorktreePath;
    await checkout(repoDir, (wtPath) => {
      branchWorktreePath = realpathSync(wtPath);
      const branch = store.createRoom({ name: 'Isolated Feature Branch', workspacePath: wtPath });
      branch.thread = {
        kind: 'thread',
        parentId: 'room-main',
        dependsOn: [],
        waiting: false,
        autoClose: true,
      };
      store.updateRoom(branch.id, { workspacePath: wtPath });
      branchRoomId = branch.id;
      return branch.id;
    });

    // Make DIFFERENT edits in main repo vs isolated worktree!
    writeFileSync(join(repoDir, 'app.js'), 'export const v = "main-edit";\n');
    writeFileSync(join(branchWorktreePath, 'app.js'), 'export const v = "worktree-branch-edit";\n');
    writeFileSync(join(branchWorktreePath, 'branch-only.txt'), 'only in worktree\n');

    // Add task test verdict & private whisper to branch room
    const branchSeat = store.registerAgent({ roomId: branchRoomId, name: 'Codex', clientType: 'codex' });
    store.sendMessage({
      roomId: branchRoomId,
      senderName: 'Human',
      senderType: 'human',
      content: 'PRIVATE-WORKBENCH-SECRET',
      whisperTo: branchSeat.name,
      whisperSeatId: branchSeat.id,
    });
    const tBranch = store.createTask({ roomId: branchRoomId, title: 'Branch Unit Tests', createdBy: 'Human' });
    store.updateTask(tBranch.id, {
      status: 'done',
      actorName: 'Human',
      payload: {
        kind: 'review',
        taskId: tBranch.id,
        verdict: 'approved',
        testResult: { command: 'npm test', passed: true, summary: 'All 12 branch tests passed' },
      },
    });
    const att = store.claimTaskAttempt({
      taskId: tBranch.id,
      roomId: branchRoomId,
      seatId: branchSeat.id,
      step: 'execute',
    });
    store.finishTaskAttempt(att.attemptId, 'completed', { outcomeSummary: 'Branch patch verified' });

    // Query workbenches for BOTH main room and isolated worktree room
    const wbMain = await getEngineeringWorkbench(store, 'room-main');
    const wbBranch = await getEngineeringWorkbench(store, branchRoomId);

    // Every single panel in room-main MUST bind strictly to repoDir
    assert.equal(wbMain.boundWorktreePath, realpathSync(repoDir));
    assert.equal(wbMain.logs.boundWorktreePath, realpathSync(repoDir));
    assert.equal(wbMain.fileDiff.boundWorktreePath, realpathSync(repoDir));
    assert.equal(wbMain.testResults.boundWorktreePath, realpathSync(repoDir));
    assert.equal(wbMain.isIsolatedWorktree, false);
    assert.match(wbMain.fileDiff.diff, /main-edit/);
    assert.doesNotMatch(wbMain.fileDiff.diff, /worktree-branch-edit/);

    // Every single panel in branchRoomId MUST bind strictly to branchWorktreePath
    assert.equal(wbBranch.boundWorktreePath, branchWorktreePath);
    assert.equal(wbBranch.logs.boundWorktreePath, branchWorktreePath);
    assert.equal(wbBranch.fileDiff.boundWorktreePath, branchWorktreePath);
    assert.equal(wbBranch.testResults.boundWorktreePath, branchWorktreePath);
    assert.equal(wbBranch.isIsolatedWorktree, true);
    assert.match(wbBranch.fileDiff.diff, /worktree-branch-edit/);
    assert.doesNotMatch(wbBranch.fileDiff.diff, /main-edit/);
    assert.ok(wbBranch.fileDiff.files.includes('branch-only.txt'));

    // Logs & test results present and private whispers strictly excluded
    assert.ok(wbBranch.logs.entries.some((e) => e.text.includes('Branch patch verified')));
    assert.doesNotMatch(JSON.stringify(wbBranch.logs), /PRIVATE-WORKBENCH-SECRET/);
    assert.equal(wbBranch.testResults.results.length, 1);
    assert.equal(wbBranch.testResults.results[0].passed, true);
    assert.equal(wbBranch.testResults.results[0].command, 'npm test');

    // Read-only file preview respects bound worktree and blocks traversal
    const prev = readWorkbenchFilePreview(store, branchRoomId, 'branch-only.txt');
    assert.equal(prev.boundWorktreePath, branchWorktreePath);
    assert.equal(prev.content, 'only in worktree\n');
    assert.throws(() => readWorkbenchFilePreview(store, branchRoomId, '../escape.txt'), /Invalid/);
    assert.throws(() => readWorkbenchFilePreview(store, 'room-main', 'branch-only.txt'));

    // Verify Private Hub data directory is blocked even when room workspacePath is its parent folder!
    const rootRoom = store.createRoom({ name: 'Parent Root', workspacePath: temp });
    assert.throws(() => readWorkbenchFilePreview(store, rootRoom.id, 'data/tynk.sqlite'), /Private Hub data/);

    console.log('PASS  3.3 worktree-bound read-only logs, file diff, test results, file preview, and isolation verified');
  } finally {
    store.close();
  }
} finally {
  process.env.HOME = prevHome;
  rmSync(temp, { recursive: true, force: true });
  unregister();
}

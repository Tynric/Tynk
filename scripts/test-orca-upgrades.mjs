import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ExecutionSessionManager } from '../server/dist/session-runtime.js';
import { checkout, exportBranch, preview } from '../server/dist/worktrees.js';
import { execWorkbenchCommand, listWorkbenchCommandHistory } from '../server/dist/workbench.js';
import { TriggerManager } from '../server/dist/triggers.js';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function testP0SessionRuntime() {
  const mgr = new ExecutionSessionManager();

  // 1. Lifecycle + reconnectMode transitions
  const s1 = mgr.startSession({
    roomId: 'room-p0',
    seatId: 'seat-1',
    agentName: 'Codex',
    clientType: 'codex',
    cwd: '/tmp',
    pid: 12345,
    providerSupportsResume: true,
  });
  assert.equal(s1.status, 'running');
  assert.equal(s1.reconnectMode, 'attach_process');

  mgr.updateSession(s1.sessionId, { providerSessionId: 'thr_abc123' });
  mgr.appendOutput(s1.sessionId, 'hello stdout\n', 'stdout');
  mgr.appendOutput(s1.sessionId, 'warn stderr\n', 'stderr');
  const out = mgr.getSessionOutput(s1.sessionId);
  assert.ok(out && out.entries.length === 2);

  // 2. Interactive approval bridge (approve + idempotent + conflict)
  const approvalPromise = mgr.requestApproval(s1.sessionId, {
    method: 'item/commandExecution/requestApproval',
    summary: 'Run npm test',
    timeoutMs: 5000,
  });
  const waiting = mgr.listRoomSessions('room-p0').find((x) => x.sessionId === s1.sessionId);
  assert.equal(waiting?.status, 'waiting_approval');
  assert.equal(waiting?.pendingApprovals.length, 1);
  const approvalId = waiting.pendingApprovals[0].approvalId;

  const resolved = mgr.resolveApproval(s1.sessionId, approvalId, {
    decision: 'approve',
    decidedBy: 'Human',
  });
  assert.equal(resolved.status, 'approved');
  const resVal = await approvalPromise;
  assert.equal(resVal.decision, 'approve');

  // Idempotent repeat
  const repeat = mgr.resolveApproval(s1.sessionId, approvalId, { decision: 'approve' });
  assert.equal(repeat.status, 'approved');

  // Conflicting decision throws answer_conflict
  assert.throws(
    () => mgr.resolveApproval(s1.sessionId, approvalId, { decision: 'deny' }),
    /answer_conflict/,
  );

  // Finish -> resume_provider because providerSupportsResume + providerSessionId
  const done1 = mgr.finishSession(s1.sessionId, { status: 'completed', exitCode: 0 });
  assert.equal(done1?.reconnectMode, 'resume_provider');

  // 3. Private whisper isolation
  const priv = mgr.startSession({
    roomId: 'room-p0',
    seatId: 'seat-2',
    agentName: 'Claude',
    clientType: 'claude-code',
    cwd: '/tmp',
    isPrivate: true,
  });
  assert.equal(mgr.listRoomSessions('room-p0').some((x) => x.sessionId === priv.sessionId), false);
  assert.equal(mgr.getSessionOutput(priv.sessionId), null);
  assert.ok(mgr.getSessionOutput(priv.sessionId, { includePrivate: true }));
  const donePriv = mgr.finishSession(priv.sessionId, { status: 'completed', exitCode: 0 });
  assert.equal(donePriv?.reconnectMode, 'history_only');

  console.log('✓ P0 ExecutionSessionManager & Interactive Approval Bridge passed');
}

async function testP1WorktreeIncludeAndExportBranch() {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-orca-wt-'));
  let createdWt = '';
  try {
    git(tmpRepo, ['init']);
    git(tmpRepo, ['config', 'user.email', 'test@tynk.local']);
    git(tmpRepo, ['config', 'user.name', 'Tynk Test']);
    fs.writeFileSync(path.join(tmpRepo, '.gitignore'), '.env.local\n');
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), 'initial\n');
    fs.writeFileSync(path.join(tmpRepo, '.env.local'), 'SECRET_KEY=local-dev\n');
    fs.writeFileSync(
      path.join(tmpRepo, '.worktreeinclude'),
      ['# comment line', '.env.local', '../outside.txt', '.git/config'].join('\n') + '\n',
    );
    git(tmpRepo, ['add', '.gitignore', 'README.md', '.worktreeinclude']);
    git(tmpRepo, ['commit', '-m', 'init']);

    createdWt = await checkout(tmpRepo, (wtPath) => wtPath);
    assert.ok(fs.existsSync(path.join(createdWt, '.env.local')), '.env.local should be copied via .worktreeinclude');
    assert.equal(
      fs.readFileSync(path.join(createdWt, '.env.local'), 'utf8'),
      'SECRET_KEY=local-dev\n',
    );
    assert.equal(fs.existsSync(path.join(createdWt, '..', 'outside.txt')), false);

    // Edit file in worktree and export to a named Git branch without touching main
    fs.writeFileSync(path.join(createdWt, 'README.md'), 'updated-in-worktree\n');
    const snap = await preview(createdWt);
    assert.equal(snap.empty, false);

    const exported = await exportBranch(
      tmpRepo,
      createdWt,
      snap.revision,
      'feat/orca-export',
      'Export from isolated worktree',
      () => true,
    );
    assert.equal(exported.branch, 'feat/orca-export');
    assert.ok(exported.commit.length >= 7);

    // Verify commit exists on new branch and has updated README
    const branchContent = git(tmpRepo, ['show', 'feat/orca-export:README.md']);
    assert.equal(branchContent, 'updated-in-worktree');

    // Verify main working tree is completely untouched
    assert.equal(fs.readFileSync(path.join(tmpRepo, 'README.md'), 'utf8'), 'initial\n');
    assert.equal(git(tmpRepo, ['status', '--porcelain']), '');

    console.log('✓ P1 Worktree .worktreeinclude & exportBranch passed');
  } finally {
    if (createdWt && fs.existsSync(createdWt)) {
      try {
        git(tmpRepo, ['worktree', 'remove', '--force', createdWt]);
      } catch {
        fs.rmSync(createdWt, { recursive: true, force: true });
      }
    }
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
}

async function testP2WorkbenchExec() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-orca-wb-'));
  try {
    const rooms = new Map([
      ['room-ok', { id: 'room-ok', workspacePath: tmpDir, paused: false, cliPermission: 'default' }],
      ['room-paused', { id: 'room-paused', workspacePath: tmpDir, paused: true, cliPermission: 'default' }],
      ['room-ro', { id: 'room-ro', workspacePath: tmpDir, paused: false, cliPermission: 'read_only' }],
      ['room-off', { id: 'room-off', workspacePath: tmpDir, paused: false, cliPermission: 'disabled' }],
    ]);
    const mockStore = { getRoom: (id) => rooms.get(id) };

    const rec = await execWorkbenchCommand(mockStore, 'room-ok', { command: 'echo hello-orca && pwd' });
    assert.equal(rec.exitCode, 0);
    assert.ok(rec.stdout.includes('hello-orca'));
    assert.ok(rec.stdout.includes(fs.realpathSync(tmpDir)));
    assert.equal(listWorkbenchCommandHistory('room-ok').length, 1);

    await assert.rejects(() => execWorkbenchCommand(mockStore, 'room-paused', { command: 'echo hi' }), /paused/i);
    await assert.rejects(() => execWorkbenchCommand(mockStore, 'room-ro', { command: 'echo hi' }), /read-only|disabled/i);
    await assert.rejects(() => execWorkbenchCommand(mockStore, 'room-off', { command: 'echo hi' }), /read-only|disabled/i);

    console.log('✓ P2 Workbench worktree-bound command runner passed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testP3Triggers() {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-orca-trg-'));
  const sentMessages = [];
  const createdBudgets = [];
  const mockStore = {
    getRoom: (id) => (id === 'room-t' ? { id: 'room-t', name: 'T', paused: false } : undefined),
    sendMessage: (input) => {
      const msg = { id: `msg_${sentMessages.length + 1}`, ...input };
      sentMessages.push(msg);
      return msg;
    },
  };
  const mockBudgets = {
    create: (opts, goalText) => {
      const run = { id: `run_${createdBudgets.length + 1}`, opts, goalText };
      createdBudgets.push(run);
      return run;
    },
  };

  let mgr1;
  let mgr2;
  try {
    mgr1 = new TriggerManager(tmpData, mockStore, mockBudgets);
    const created = mgr1.createTrigger({
      roomId: 'room-t',
      name: 'GitHub PR Review',
      kind: 'webhook',
      actionMode: 'message',
      targetAgent: 'Codex',
      promptTemplate: 'Please review this PR:\n{{payload}}',
    });
    assert.ok(created.secret && created.secret.length >= 32);
    assert.equal(created.trigger.hasSecret, true);
    assert.equal('secret' in created.trigger, false);

    assert.equal(mgr1.verifyWebhookSecret(created.trigger.id, 'wrong-secret'), false);
    assert.equal(mgr1.verifyWebhookSecret(created.trigger.id, created.secret), true);

    const fired1 = mgr1.fireTrigger(created.trigger.id, {
      source: 'webhook',
      payload: {
        action: 'opened',
        pull_request: { number: 42, title: 'Add session bridge', html_url: 'https://github.com/org/repo/pull/42' },
      },
    });
    assert.equal(fired1.ok, true);
    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].content.startsWith('@Codex [Trigger: GitHub PR Review]'));
    assert.ok(sentMessages[0].content.includes('GitHub PR #42'));

    assert.equal(sentMessages[0].senderType, 'system');
    assert.equal(sentMessages[0].automation.execute, false);
    assert.equal(sentMessages[0].automation.source, 'webhook');
    // Team goal trigger
    const goalTrg = mgr1.createTrigger({
      roomId: 'room-t',
      name: 'Linear Bug Triage',
      kind: 'webhook',
      actionMode: 'team_goal',
      maxCalls: 5,
      promptTemplate: 'Investigate issue: {{payload}}',
    });
    const fired2 = mgr1.fireTrigger(goalTrg.trigger.id, {
      source: 'webhook',
      payload: { type: 'Issue', action: 'create', data: { identifier: 'ENG-108', title: 'Fix timeout' } },
    });
    assert.equal(fired2.budgetRunId, undefined);
    assert.equal(createdBudgets.length, 0);
    mgr1.updateTrigger(goalTrg.trigger.id, {allowWebhookExecution:true});
    assert.ok(mgr1.fireTrigger(goalTrg.trigger.id, {
      source: 'webhook',
      payload: { type: 'Issue', action: 'create', data: { identifier: 'ENG-108', title: 'Fix timeout' } },
    }).budgetRunId);
    assert.equal(createdBudgets.length, 1);
    assert.equal(createdBudgets[0].opts.maxCalls, 5);
    assert.ok(createdBudgets[0].goalText.includes('[ENG-108] Fix timeout'));

    // Persistence reload check
    mgr2 = new TriggerManager(tmpData, mockStore, mockBudgets);
    const reloaded = mgr2.listRoomTriggers('room-t');
    assert.equal(reloaded.length, 2);
    assert.equal(reloaded.find((t) => t.id === created.trigger.id)?.fireCount, 1);

    console.log('✓ P3 TriggerManager webhooks, team_goal dispatch & persistence passed');
  } finally {
    mgr1?.close();
    mgr2?.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

await testP0SessionRuntime();
await testP1WorktreeIncludeAndExportBranch();
await testP2WorkbenchExec();
await testP3Triggers();
console.log('\nALL ORCA UPGRADE TESTS PASSED');

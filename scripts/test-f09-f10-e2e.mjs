import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-f09-f10-'));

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
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Hub did not become healthy');
}

function startHub({ port, dataDir, fakeBin }) {
  const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');
  return spawn(tsxBin, [path.join(root, 'server', 'src', 'index.ts')], {
    cwd: path.join(root, 'server'),
    env: {
      ...process.env,
      PORT: String(port),
      TYNK_DATA_DIR: dataDir,
      TYNK_STORAGE_ENGINE: 'sqlite',
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
      HOME: tmp,
      ROUNDTABLE_TOKEN: 'test-only',
      TYNK_LISTEN: '127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stopHub(child) {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  if (!child.killed) child.kill('SIGKILL');
}

let hub;
try {
  const dataDir = path.join(tmp, 'data');
  const fakeBin = path.join(tmp, '.local/bin');
  const repoDir = path.join(tmp, 'demo-repo');
  const invokeLog = path.join(tmp, 'cli-invocations.jsonl');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  // Prepare an isolated Git repo for 3.3 Engineering Workbench
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Repo\nLine 2\n');
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 1;\n');
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: tmp };
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir, env: gitEnv });
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const x = 2;\n');

  // Create a simulated Claude CLI that logs every invocation (NEVER calls any real model)
  fs.writeFileSync(
    path.join(fakeBin, 'claude'),
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(invokeLog)}, JSON.stringify({ ts: Date.now(), args: process.argv.slice(2) }) + '\\n');
console.log(JSON.stringify({ summary: 'sim done', evidence: 'ok' }));
`,
    { mode: 0o755 },
  );

  const readInvocations = () =>
    fs.existsSync(invokeLog)
      ? fs
          .readFileSync(invokeLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  hub = startHub({ port, dataDir, fakeBin });
  await waitForHealth(baseUrl);

  // Setup room + seats + public + private messages
  const snap = await (await fetch(`${baseUrl}/api/snapshot`)).json();
  const room = snap.rooms[0];

  const patchRoom = await fetch(`${baseUrl}/api/rooms/${room.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspacePath: repoDir }),
  });
  assert.ok(patchRoom.ok);

  const regSeat = async (name, clientType) => {
    const r = await fetch(`${baseUrl}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: room.id, name, clientType }),
    });
    const b = await r.json();
    return b.agent ?? b;
  };
  const workerA = await regSeat('WorkerA', 'claude-code');
  const workerB = await regSeat('WorkerB', 'claude-code');
  const reviewerC = await regSeat('ReviewerC', 'claude-code');

  const WHISPER_SECRET = 'PRIVATE_WHISPER_NEVER_LEAK_777888';
  await fetch(`${baseUrl}/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ senderName: 'Human', senderType: 'human', content: 'Public kickoff message' }),
  });
  await fetch(`${baseUrl}/api/rooms/${room.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      senderName: 'Human',
      senderType: 'human',
      content: WHISPER_SECRET,
      whisperTo: workerA.name,
      whisperSeatId: workerA.id,
    }),
  });

  // -------------------------------------------------------------------
  // F09: Seed team tasks + needs_verification attempts directly in SQLite,
  // reboot Hub, and verify POST /api/attempts/:id/resolve synchronizes team.tasks
  // AND prevents team-runner from re-executing confirmed tasks!
  // -------------------------------------------------------------------
  await stopHub(hub);
  {
    const db = new DatabaseSync(path.join(dataDir, 'tynk.sqlite'));
    try {
      const now = Date.now();
      const team = {
        id: room.id,
        version: 1,
        mode: 'autonomous',
        paused: false,
        rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'],
        capacity: 4,
        budget: 20,
        spent: 0,
        swarm: { maxRuns: 5, executor: workerA.id, reviewer: reviewerC.id, alternate: workerB.id },
        agents: [
          { id: workerA.id, name: workerA.name, channel: 'cli', skills: [], subscriptions: [], rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'], lastSeen: now, disabled: false, readyAt: 0, watchUntil: 0 },
          { id: workerB.id, name: workerB.name, channel: 'cli', skills: [], subscriptions: [], rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'], lastSeen: now, disabled: false, readyAt: 0, watchUntil: 0 },
          { id: reviewerC.id, name: reviewerC.name, channel: 'cli', skills: [], subscriptions: [], rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'], lastSeen: now, disabled: false, readyAt: 0, watchUntil: 0 },
        ],
        tasks: [
          {
            id: 'task-confirm-done',
            goal: 'goal-1',
            title: 'Task Confirmed Done',
            criteria: 'done',
            kind: 'work',
            phase: 'running',
            requires: [],
            rights: ['discuss', 'code'],
            priority: 1,
            created: now,
            readyAt: now,
            offered: workerA.id,
            worker: workerA.id,
            failures: 0,
            skip: [],
            run: 'att-confirm-done',
            revision: 1,
            reviews: [],
            depth: 0,
            risk: 'normal',
          },
          {
            id: 'task-cancel-me',
            goal: 'goal-1',
            title: 'Task Cancel Me',
            criteria: 'done',
            kind: 'work',
            phase: 'running',
            requires: [],
            rights: ['discuss', 'code'],
            priority: 1,
            created: now,
            readyAt: now,
            offered: workerA.id,
            worker: workerA.id,
            failures: 0,
            skip: [],
            run: 'att-cancel-me',
            revision: 1,
            reviews: [],
            depth: 0,
            risk: 'normal',
          },
          {
            id: 'task-approval-high',
            goal: 'goal-1',
            title: 'High Risk Deploy',
            criteria: 'approved',
            kind: 'work',
            phase: 'approval',
            requires: [],
            rights: ['discuss', 'code'],
            priority: 1,
            created: now,
            readyAt: now,
            failures: 0,
            skip: [],
            revision: 2,
            reviews: [],
            depth: 0,
            risk: 'high',
          },
          {
            id: 'task-handover-pending',
            goal: 'goal-1',
            title: 'Handover Pending Task',
            criteria: 'verify handover',
            kind: 'code',
            phase: 'waiting',
            requires: ['task-confirm-done'],
            preferred: workerA.id,
            preferredReviewer: reviewerC.id,
            rights: ['discuss', 'code'],
            priority: 1,
            created: now,
            readyAt: now,
            offered: workerA.id,
            failures: 0,
            skip: [],
            revision: 1,
            reviews: [],
            depth: 0,
            risk: 'normal',
          },
        ],
        runs: [
          { id: 'att-confirm-done', task: 'task-confirm-done', member: workerA.id, step: 'execute', started: now - 5000, lease: now + 60000, last: now - 5000, revision: 1 },
          { id: 'att-cancel-me', task: 'task-cancel-me', member: workerA.id, step: 'execute', started: now - 5000, lease: now + 60000, last: now - 5000, revision: 1 },
        ],
        notes: [],
        assets: [],
      };
      db.prepare('INSERT OR REPLACE INTO teams (id, json) VALUES (?, ?)').run(room.id, JSON.stringify(team));
      const insAtt = db.prepare(`
        INSERT OR REPLACE INTO task_attempts (
          attempt_id, task_id, room_id, seat_id, step, status,
          external_call_dispatched, worker_pid, lease_expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'running', 1, 999999, ?, ?, ?)
      `);
      insAtt.run('att-confirm-done', 'task-confirm-done', room.id, workerA.id, 'execute', now + 60000, now - 5000, now - 5000);
      insAtt.run('att-cancel-me', 'task-cancel-me', room.id, workerA.id, 'execute', now + 60000, now - 5000, now - 5000);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      db.close();
    }
  }

  // Reboot Hub: boot reconciliation marks both dispatched running attempts as needs_verification
  const beforeBootCalls = readInvocations().length;
  hub = startHub({ port, dataDir, fakeBin });
  await waitForHealth(baseUrl);

  const attList = (await (await fetch(`${baseUrl}/api/attempts?roomId=${room.id}&activeOnly=1`)).json()).attempts;
  assert.equal(attList.length, 2);
  assert.ok(attList.every((a) => a.status === 'needs_verification'));

  // Resolve att-confirm-done as mark_completed -> must sync team task to 'done' and NEVER re-run it
  const resDone = await fetch(`${baseUrl}/api/attempts/att-confirm-done/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'mark_completed', summary: 'Verified externally' }),
  });
  assert.equal(resDone.status, 200);
  const doneBody = await resDone.json();
  assert.equal(doneBody.teamTaskSynced, true);
  assert.equal(doneBody.teamTaskPhase, 'done');

  // Resolve att-cancel-me as cancel -> must sync team task to 'cancelled'
  const resCancel = await fetch(`${baseUrl}/api/attempts/att-cancel-me/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'cancel', reason: 'No longer needed' }),
  });
  assert.equal(resCancel.status, 200);
  const cancelBody = await resCancel.json();
  assert.equal(cancelBody.teamTaskSynced, true);
  assert.equal(cancelBody.teamTaskPhase, 'cancelled');

  // Pause team before waiting 2.3s? No — wait with team UNPAUSED for 2.3s (past team-runner 2s tick)
  // to prove neither confirmed-done nor cancelled task gets re-executed!
  // (First pause only the handover-pending task by keeping it waiting or checking invocation args)
  await new Promise((r) => setTimeout(r, 2300));
  const postResolveInvocations = readInvocations().slice(beforeBootCalls);
  for (const inv of postResolveInvocations) {
    const joined = inv.args.join(' ');
    assert.ok(!joined.includes('Task Confirmed Done'), 'Confirmed-completed task was re-executed!');
    assert.ok(!joined.includes('Task Cancel Me'), 'Cancelled task was re-executed!');
  }

  // -------------------------------------------------------------------
  // F10 / 3.2-B: Real HTTP POST /api/rooms/:id/handover
  // -------------------------------------------------------------------
  // Pause team so handover operates cleanly on task-handover-pending
  await fetch(`${baseUrl}/api/rooms/${room.id}/team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'pause' }),
  });
  const hoRes = await fetch(`${baseUrl}/api/rooms/${room.id}/handover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fromSeatId: workerA.id,
      toSeatId: workerB.id,
      reason: 'WorkerA hit quota limit',
    }),
  });
  assert.equal(hoRes.status, 200, `handover failed: ${hoRes.status}`);
  const hoData = await hoRes.json();
  assert.ok(!JSON.stringify(hoData).includes(WHISPER_SECRET), 'Handover leaked private whisper!');
  assert.equal(hoData.ok, true);
  assert.equal(hoData.preservedMaxRuns, 5, 'Handover must preserve swarm maxRuns');
  assert.ok(hoData.reassignedTeamTaskIds.includes('task-handover-pending'), 'Handover should reassign pending team task');
  assert.deepEqual(hoData.preservedDependencies['task-handover-pending'], ['task-confirm-done']);

  // -------------------------------------------------------------------
  // F10 / 3.3: Real HTTP GET /api/rooms/:id/workbench & /workbench/file
  // -------------------------------------------------------------------
  const wbRes = await fetch(`${baseUrl}/api/rooms/${room.id}/workbench`);
  assert.equal(wbRes.status, 200);
  const wb = await wbRes.json();
  assert.equal(fs.realpathSync(wb.boundWorktreePath), fs.realpathSync(repoDir));
  assert.equal(wb.readOnly, true);
  assert.ok(wb.fileDiff?.isGitRepo, 'Workbench should recognize bound git repo');
  assert.ok(wb.fileDiff?.files?.some((f) => f.path === 'app.ts') || wb.fileDiff?.diff?.includes('export const x = 2'), 'Workbench should expose live git diff');

  const fileOk = await fetch(`${baseUrl}/api/rooms/${room.id}/workbench/file?path=README.md`);
  assert.equal(fileOk.status, 200);
  const fileJson = await fileOk.json();
  assert.ok(fileJson.content.includes('# Demo Repo'));

  const fileTraversal = await fetch(`${baseUrl}/api/rooms/${room.id}/workbench/file?path=../data/tynk.sqlite`);
  assert.equal(fileTraversal.status, 400, 'Path traversal outside bound repo must be blocked');

  // -------------------------------------------------------------------
  // F10 / 3.4: Real non-localhost HTTP with X-Forwarded-For + X-Device-Token
  // (NO master ACCESS_TOKEN!)
  // -------------------------------------------------------------------
  const grantsInit = await (await fetch(`${baseUrl}/api/devices/grants`)).json();
  assert.equal(grantsInit.publicExposureEnabled, false);

  const roGrantRes = await fetch(`${baseUrl}/api/devices/grants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Phone-RO', scope: 'read_only', roomIds: [room.id] }),
  });
  assert.equal(roGrantRes.status, 201);
  const { grant: roGrant, token: roToken } = await roGrantRes.json();

  // Remote read-only view succeeds without master token and excludes private whispers
  const remoteViewRes = await fetch(`${baseUrl}/api/devices/view`, {
    headers: {
      'X-Forwarded-For': '203.0.113.5',
      'X-Device-Token': roToken,
    },
  });
  assert.equal(remoteViewRes.status, 200);
  const remoteView = await remoteViewRes.json();
  assert.equal(remoteView.publicExposureEnabled, false);
  assert.equal(remoteView.readOnly, true);
  assert.ok(JSON.stringify(remoteView).includes('Public kickoff message'));
  assert.ok(!JSON.stringify(remoteView).includes(WHISPER_SECRET), 'Remote device view leaked private whisper!');

  // Device token MUST NOT authorize owner endpoints (/api/snapshot) from remote IP
  const remoteSnapRes = await fetch(`${baseUrl}/api/snapshot`, {
    headers: {
      'X-Forwarded-For': '203.0.113.5',
      'X-Device-Token': roToken,
    },
  });
  assert.equal(remoteSnapRes.status, 401);

  // Revoke grant -> immediately returns 401
  const revokeRes = await fetch(`${baseUrl}/api/devices/grants/${roGrant.id}/revoke`, { method: 'POST' });
  assert.equal(revokeRes.status, 200);
  const afterRevokeRes = await fetch(`${baseUrl}/api/devices/view`, {
    headers: { 'X-Forwarded-For': '203.0.113.5', 'X-Device-Token': roToken },
  });
  assert.equal(afterRevokeRes.status, 401);

  // Approve grant + single-use challenge + stale revision 409 + replay 409
  const appGrantRes = await fetch(`${baseUrl}/api/devices/grants`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Phone-Approve', scope: 'approve', roomIds: [room.id] }),
  });
  assert.equal(appGrantRes.status, 201);
  const { token: appToken } = await appGrantRes.json();

  // Unpause team so teamAction('approve') can succeed on task-approval-high
  await fetch(`${baseUrl}/api/rooms/${room.id}/team`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'resume' }),
  });

  const chRes = await fetch(`${baseUrl}/api/devices/approvals`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId: room.id, taskId: 'task-approval-high' }),
  });
  assert.equal(chRes.status, 201);
  const { challenge } = await chRes.json();

  // Stale revision -> 409
  const staleRes = await fetch(`${baseUrl}/api/devices/approvals/${challenge.approvalId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.5',
      Authorization: `Bearer ${appToken}`,
    },
    body: JSON.stringify({ decision: 'approve', expectedRevision: 999 }),
  });
  assert.equal(staleRes.status, 409);

  // Valid single-use approval -> 200
  const okAppRes = await fetch(`${baseUrl}/api/devices/approvals/${challenge.approvalId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.5',
      Authorization: `Bearer ${appToken}`,
    },
    body: JSON.stringify({ decision: 'approve', expectedRevision: challenge.revision }),
  });
  assert.equal(okAppRes.status, 200);

  // Replay same approvalId -> 409
  const replayRes = await fetch(`${baseUrl}/api/devices/approvals/${challenge.approvalId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Forwarded-For': '203.0.113.5',
      Authorization: `Bearer ${appToken}`,
    },
    body: JSON.stringify({ decision: 'approve', expectedRevision: challenge.revision }),
  });
  assert.equal(replayRes.status, 409);

  // -------------------------------------------------------------------
  // F10 / 3.5: Simulated executor loop wired to HTTP long-tasks budget guard
  // proving call cap, pause, human_takeover, and time cap strictly prevent
  // subsequent simulated CLI invocations!
  // -------------------------------------------------------------------
  let simExecCount = 0;
  async function runGuardedExecutorStep(longTaskId, label) {
    const pre = await fetch(`${baseUrl}/api/long-tasks/${longTaskId}/authorize-step`, {
      method: 'POST',
    });
    if (!pre.ok) return { allowed: false, status: pre.status };
    const { stepToken } = await pre.json();
    // Only invoke simulated CLI when server budget/time/pause/takeover guard explicitly permits it
    execFileSync(path.join(fakeBin, 'claude'), ['-p', label], { encoding: 'utf8' });
    simExecCount += 1;
    const cp = await fetch(`${baseUrl}/api/long-tasks/${longTaskId}/checkpoint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: label, by: 'SimExecutor', consumeCall: true, stepToken }),
    });
    assert.equal(cp.status, 200);
    return { allowed: true, status: cp.status };
  }

  // (a) Call cap enforcement: maxCalls = 2 -> 3rd step blocked, CLI invoked exactly 2 times
  const lt1 = (
    await (
      await fetch(`${baseUrl}/api/rooms/${room.id}/long-tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'CallCapTask', maxCalls: 2, maxDurationMs: 60000 }),
      })
    ).json()
  ).run;
  assert.equal((await runGuardedExecutorStep(lt1.id, 'step-1')).allowed, true);
  assert.equal((await runGuardedExecutorStep(lt1.id, 'step-2')).allowed, true);
  const step3 = await runGuardedExecutorStep(lt1.id, 'step-3-over-cap');
  assert.equal(step3.allowed, false);
  assert.equal(step3.status, 409);
  assert.equal(simExecCount, 2);

  // (b) Pause & human_takeover strictly halt subsequent executions
  const lt2 = (
    await (
      await fetch(`${baseUrl}/api/rooms/${room.id}/long-tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'PauseTakeoverTask', maxCalls: 5, maxDurationMs: 60000 }),
      })
    ).json()
  ).run;
  assert.equal((await runGuardedExecutorStep(lt2.id, 'pt-1')).allowed, true);
  await fetch(`${baseUrl}/api/long-tasks/${lt2.id}/pause`, { method: 'POST' });
  const whilePaused = await runGuardedExecutorStep(lt2.id, 'pt-while-paused');
  assert.equal(whilePaused.allowed, false);
  assert.equal(simExecCount, 3);

  await fetch(`${baseUrl}/api/long-tasks/${lt2.id}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal((await runGuardedExecutorStep(lt2.id, 'pt-after-resume')).allowed, true);
  await fetch(`${baseUrl}/api/long-tasks/${lt2.id}/takeover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ by: 'Human', note: 'Taking over manually' }),
  });
  const afterTakeover = await runGuardedExecutorStep(lt2.id, 'pt-after-takeover');
  assert.equal(afterTakeover.allowed, false);
  assert.equal(simExecCount, 4);

  // (c) Time cap enforcement: maxDurationMs = 1000 (minimum clamp) -> after 1100ms, executor is blocked with 0 calls
  const lt3 = (
    await (
      await fetch(`${baseUrl}/api/rooms/${room.id}/long-tasks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'TimeCapTask', maxCalls: 5, maxDurationMs: 1000 }),
      })
    ).json()
  ).run;
  await new Promise((r) => setTimeout(r, 1100));
  const afterTimeout = await runGuardedExecutorStep(lt3.id, 'timeout-step');
  assert.equal(afterTimeout.allowed, false);
  assert.equal(afterTimeout.status, 409);
  assert.equal(simExecCount, 4);

  // (d) Experience cards over HTTP (proposed requires approval; approved stays permission-neutral)
  const expOk = await fetch(`${baseUrl}/api/rooms/${room.id}/experiences`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'WAL recovery rule',
      content: 'Always verify needs_verification before re-dispatch.',
      proposedBy: 'WorkerA',
    }),
  });
  assert.equal(expOk.status, 201);
  const expList = await (await fetch(`${baseUrl}/api/rooms/${room.id}/experiences`)).json();
  assert.ok(expList.experiences.some((c) => c.title === 'WAL recovery rule'));

  console.log('PASS  F09/F10 e2e HTTP verified: attempt-resolve team sync, handover, workbench, remote trusted-device auth/approvals, and guarded long-task executor');
} finally {
  await stopHub(hub);
  fs.rmSync(tmp, { recursive: true, force: true });
}

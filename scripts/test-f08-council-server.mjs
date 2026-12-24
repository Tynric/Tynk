import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-f08-'));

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

let child;
try {
  const dataDir = path.join(tmp, 'data');
  const fakeBin = path.join(tmp, 'fake-bin');
  const logFile = path.join(tmp, 'cli-invocations.jsonl');
  const failOnceFlag = path.join(tmp, 'fail-claude-once');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  for (const name of ['gemini', 'claude']) {
    fs.writeFileSync(
      path.join(fakeBin, name),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
const stage = args.includes('Propose a concrete solution')
  ? 'proposal'
  : args.includes('Review the other proposals')
    ? 'review'
    : 'synthesis';
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ engine: ${JSON.stringify(name)}, stage, ts: Date.now() }) + '\\n');
const slow = args.includes('SLOW_CANCEL_TEST');
const failFlag = ${JSON.stringify(failOnceFlag)};
async function main() {
  await new Promise((r) => setTimeout(r, slow ? 1200 : 120));
  if (${JSON.stringify(name)} === 'claude' && stage === 'proposal' && fs.existsSync(failFlag)) {
    fs.unlinkSync(failFlag);
    process.stderr.write('simulated transient failure\\n');
    process.exit(1);
  }
  if (stage === 'proposal') console.log('Proposal-${name}-ok');
  else if (stage === 'review') console.log('Review-${name}-ok');
  else console.log('Synthesis-ok');
}
main();
`,
      { mode: 0o755 },
    );
  }

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');

  child = spawn(tsxBin, [path.join(root, 'server', 'src', 'index.ts')], {
    cwd: path.join(root, 'server'),
    env: {
      ...process.env,
      PORT: String(port),
      TYNK_DATA_DIR: dataDir,
      TYNK_STORAGE_ENGINE: 'sqlite',
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
      HOME: tmp,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForHealth(baseUrl);

  const readLog = () =>
    fs.existsSync(logFile)
      ? fs
          .readFileSync(logFile, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  // 1. Start Council -> no client connection held open -> server finishes all 3 stages autonomously
  const createRes = await fetch(`${baseUrl}/api/rooms/room-main/council/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: 'Should we use WAL mode?',
      participants: ['gemini', 'claude'],
      autoRun: true,
    }),
  });
  assert.equal(createRes.status, 201);
  const { run: startedRun } = await createRes.json();
  assert.equal(startedRun.maxCalls, 5);

  // Simulate closing window (no active SSE/HTTP requests while server advances all stages)
  const deadline = Date.now() + 8000;
  let completedRun;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const r = await fetch(`${baseUrl}/api/rooms/room-main/council/runs/${startedRun.id}`);
    const body = await r.json();
    if (body.run.status === 'completed') {
      completedRun = body.run;
      break;
    }
  }
  assert.ok(completedRun, 'Server-driven council run did not reach completed status');
  assert.equal(completedRun.callsUsed, 5);
  assert.equal(completedRun.proposals.gemini.status, 'done');
  assert.equal(completedRun.proposals.claude.status, 'done');
  assert.equal(completedRun.reviews.gemini.status, 'done');
  assert.equal(completedRun.reviews.claude.status, 'done');
  assert.equal(completedRun.synthesis.status, 'done');
  assert.equal(completedRun.synthesis.text, 'Synthesis-ok');
  assert.equal(readLog().length, 5);

  // Reopening / listing runs must return persisted results without triggering any new CLI calls
  const listRes = await fetch(`${baseUrl}/api/rooms/room-main/council/runs`);
  const listData = await listRes.json();
  assert.equal(listData.runs[0].id, startedRun.id);
  assert.equal(listData.runs[0].status, 'completed');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(readLog().length, 5, 'Listing persisted council run must not re-run any stage');

  // 2. Cancel mid-Round 1 -> must abort in-flight subprocesses and schedule ZERO Round 2 / synthesis calls
  const beforeCancelLogLen = readLog().length;
  const slowRes = await fetch(`${baseUrl}/api/rooms/room-main/council/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: 'SLOW_CANCEL_TEST cancel during round 1',
      participants: ['gemini', 'claude'],
      autoRun: true,
    }),
  });
  const { run: slowRun } = await slowRes.json();
  await new Promise((r) => setTimeout(r, 250));
  const cancelRes = await fetch(`${baseUrl}/api/rooms/room-main/council/runs/${slowRun.id}/cancel`, {
    method: 'POST',
  });
  assert.equal(cancelRes.status, 200);
  const { run: cancelledRun } = await cancelRes.json();
  assert.equal(cancelledRun.status, 'cancelled');

  // Wait longer than the slow CLI duration to ensure NO review or synthesis stage ever runs
  await new Promise((r) => setTimeout(r, 1500));
  const cancelEntries = readLog().slice(beforeCancelLogLen);
  assert.equal(
    cancelEntries.some((e) => e.stage === 'review' || e.stage === 'synthesis'),
    false,
    `Cancelled run unexpectedly scheduled later stages: ${JSON.stringify(cancelEntries)}`,
  );

  // 3. Selective single-step retry within maxCalls + hard cap enforcement
  fs.writeFileSync(failOnceFlag, '1');
  const beforeRetryLogLen = readLog().length;
  const failRunRes = await fetch(`${baseUrl}/api/rooms/room-main/council/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: 'Retry single failed step test',
      participants: ['gemini', 'claude'],
      autoRun: true,
    }),
  });
  const { run: failRun } = await failRunRes.json();

  let failedState;
  const failDeadline = Date.now() + 6000;
  while (Date.now() < failDeadline) {
    await new Promise((r) => setTimeout(r, 150));
    const r = await fetch(`${baseUrl}/api/rooms/room-main/council/runs/${failRun.id}`);
    const b = await r.json();
    if (b.run.status === 'failed') {
      failedState = b.run;
      break;
    }
  }
  assert.ok(failedState, 'Run with 1 failed proposal should stop in failed state');
  assert.equal(failedState.proposals.gemini.status, 'done');
  assert.equal(failedState.proposals.claude.status, 'failed');
  assert.equal(failedState.callsUsed, 2);

  // Retry ONLY claude's failed proposal -> gemini must NOT be re-run!
  const retryRes = await fetch(`${baseUrl}/api/rooms/room-main/council/runs/${failRun.id}/retry-step`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine: 'claude', stage: 'proposal' }),
  });
  assert.equal(retryRes.status, 200);
  const { run: afterRetry } = await retryRes.json();
  assert.equal(afterRetry.proposals.claude.status, 'done');
  assert.equal(afterRetry.callsUsed, 3);
  const retryEntries = readLog().slice(beforeRetryLogLen);
  assert.equal(retryEntries.filter((e) => e.engine === 'gemini').length, 1, 'Completed gemini proposal must not be re-run');
  assert.equal(retryEntries.filter((e) => e.engine === 'claude').length, 2, 'Only claude proposal should have been retried');

  // Consume remaining 2 calls (total 5 == maxCalls), then verify 6th call is rejected with 409!
  const r4 = await fetch(`${baseUrl}/api/rooms/room-main/council/runs/${failRun.id}/retry-step`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine: 'gemini', stage: 'review' }),
  });
  assert.equal(r4.status, 200);
  const r5 = await fetch(`${baseUrl}/api/rooms/room-main/council/runs/${failRun.id}/retry-step`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine: 'claude', stage: 'review' }),
  });
  assert.equal(r5.status, 200);
  const r6 = await fetch(`${baseUrl}/api/rooms/room-main/council/runs/${failRun.id}/retry-step`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine: 'gemini', stage: 'synthesis' }),
  });
  assert.equal(r6.status, 409, 'Exceeding maxCalls must be blocked with 409');

  console.log('PASS  F08 server-driven Council survives window close, cancels cleanly, retries single step, and enforces maxCalls');
} finally {
  if (child && !child.killed) {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!child.killed) child.kill('SIGKILL');
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

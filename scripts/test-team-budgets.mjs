// Build the Hub first. All workers use an isolated HOME and a counting CLI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-team-budget-'));
const bin = path.join(tmp, '.local/bin');
fs.mkdirSync(bin, { recursive: true });
fs.writeFileSync(
  path.join(bin, 'claude'),
  `#!${process.execPath}
const fs = require('node:fs');
const dir = process.env.TYNK_DATA_DIR;
const { task } = JSON.parse(process.argv.at(-1).split('\\n').at(-1));
fs.appendFileSync(dir + '/calls', JSON.stringify([task.id,task.step,task.run]) + '\\n');
const reply = {text:'ok', pass: true, evidence:'fixture'};
if (task.kind === 'plan') {
  reply.steps = ['A','B'].map(title => ({title,criteria:'ok',risk:title === 'A' ? (process.env.CRASH === 'single' ? 'high' : 'normal') : 'low'}));
} else if (task.step === 'review' && task.revision === 1) reply.pass = false;
const now = Date.now();
while (fs.existsSync(dir + '/wait') && (task.kind !== 'plan' || process.env.CRASH === 'during') && Date.now()-now < 8000)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,40);
console.log(JSON.stringify(reply));`,
  { mode: 0o755 },
);

const hook = path.join(tmp, 'crash.mjs');
fs.writeFileSync(
  hook,
  `
import { LongTaskAndExperienceStore as Ledger } from '${pathToFileURL(path.join(root, 'server/dist/long-tasks.js'))}';
const phase = process.env.CRASH;
const name = phase === 'reserved' ? 'authorizeAutomatedStep' : 'settleTeamStep';
const original = Ledger.prototype[name];
Ledger.prototype[name] = function(...args) {
  if (phase !== 'response') original.apply(this,args);
  process.kill(process.pid, 'SIGKILL');
};
`,
);

let hub, base, dir;
const url = '/api/rooms/room-main/long-tasks';
const calls = () =>
  fs.existsSync(dir + '/calls')
    ? fs
        .readFileSync(dir + '/calls', 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : [];
const req = async (route, body, status) => {
  const res = await fetch(
    base + route,
    body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
  );
  const data = await res.json();
  assert.ok(status ? res.status === status : res.ok, route + ' ' + res.status + ' ' + JSON.stringify(data));
  return data;
};
const until = async (fn, label) => {
  for (let i = 0; i < 150; i++) {
    if (await fn()) return;
    await wait(60);
  }
  throw new Error('Timeout: ' + label + ' ' + JSON.stringify(calls()) + ' ' + JSON.stringify(await req(url)));
};
const read = async () => (await req(url)).runs[0];
const stop = async (signal = 'SIGTERM') => {
  if (!hub || hub.exitCode !== null || hub.signalCode) return;
  const done = once(hub, 'exit');
  hub.kill(signal);
  await done;
};
async function start(crash = '') {
  const sock = net.createServer().listen(0, '127.0.0.1');
  await once(sock, 'listening');
  const port = sock.address().port;
  await new Promise((resolve) => sock.close(resolve));
  base = 'http://127.0.0.1:' + port;
  const preload = ['reserved', 'response', 'settled'].includes(crash) ? ['--import', hook] : [];
  hub = spawn(process.execPath, [...preload, path.join(root, 'server/dist/index.js')], {
    cwd: tmp,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      HOME: tmp,
      PATH: bin + ':/usr/bin:/bin',
      TMPDIR: tmp,
      PORT: String(port),
      TYNK_LISTEN: '127.0.0.1',
      TYNK_DATA_DIR: dir,
      TYNK_STORAGE_ENGINE: 'sqlite',
      ROUNDTABLE_TOKEN: 'test-only',
      CRASH: crash,
    },
  });
  await until(
    () =>
      fetch(base + '/api/health')
        .then((r) => r.ok)
        .catch(() => false),
    'health',
  );
}
async function prepare(phase) {
  dir = path.join(tmp, phase);
  fs.mkdirSync(dir);
  fs.writeFileSync(dir + '/wait', '');
  await start(phase);
  for (const name of ['Worker1', 'Worker2'])
    await req('/api/agents', { name, roomId: 'room-main', clientType: 'claude-code' });
}
const goal = { title: 'Parallel audit', teamScope: 'goal', goalText: 'Audit both', maxCalls: 2 };
try {
  await prepare('normal');
  await req(url, { ...goal, goalText: undefined, taskId: 'missing' }, 400);
  const { run } = await req(url, goal, 201);
  const route = '/api/long-tasks/' + run.id;
  await until(() => calls().length >= 2, 'first worker');
  const active = await read();
  assert.equal(active.callsUsed, 1);
  assert.equal(active.reservedSteps.length, 1);
  const token = active.reservedSteps[0];
  assert.equal(active.teamSteps[token].attemptId, calls()[1][2]);
  assert.equal(active.teamSteps[token].state, 'live');
  const live = (await req('/api/attempts?activeOnly=1')).attempts[0];
  assert.equal(live.recovery.strategy, 'reattach_live_process');
  await req('/api/attempts/' + live.attemptId + '/resolve', { action: 'retry' }, 409);
  await req(route + '/authorize-step', {}, 409);
  await req(route + '/checkpoint', { stepToken: token, summary: 'external' }, 409);
  await req(route + '/complete', {}, 400);
  await req(route + '/takeover', {});
  await req(route + '/resolve-step', { stepToken: token, decision: 'unused' }, 409);
  await req(route + '/pause', {});
  await req(route + '/resume', {}, 409);
  await wait(2100);
  assert.equal(calls().length, 2);
  fs.unlinkSync(dir + '/wait');
  await until(async () => (await read()).callsUsed === 2, 'settlement during takeover');
  assert.equal((await read()).status, 'human_takeover');
  await req(route + '/resume', { newMaxCalls: 6 });
  await until(async () => (await read()).callsUsed === 6, 'execution, review and rework');
  const final = await read();
  assert.equal(final.status, 'budget_exceeded');
  assert.equal(new Set(calls().map((c) => c[2])).size, 6);
  assert.deepEqual(final.checkpoints.map((c) => c.teamStep.step).sort(), [
    'execute',
    'execute',
    'plan',
    'review',
    'review',
    'rework',
  ]);
  const done = (await req('/api/attempts')).attempts;
  assert.equal(done.length, 6);
  assert.ok(done.every((a) => a.status === 'completed'));
  await req(route + '/complete', {});
  await stop();
  console.log('PASS shared goal, parallel workers, live takeover, review and rework');
  await prepare('single');
  fs.unlinkSync(dir + '/wait');
  const teamUrl = '/api/rooms/room-main/team';
  await req(teamUrl, { op: 'goal', text: 'Unbound goal' });
  await until(
    async () => (await req('/api/snapshot')).teams[0].tasks.some((t) => t.title === 'B' && t.phase === 'done'),
    'unbound work',
  );
  const task = (await req('/api/snapshot')).teams[0].tasks.find((t) => t.title === 'A');
  assert.equal(task.phase, 'approval');
  const input = { teamScope: 'task', taskId: task.id, title: 'A', maxCalls: 1, maxDurationMs: 1000 };
  const one = (await req(url, input)).run;
  await req(url, input, 400);
  const limit = '/api/long-tasks/' + one.id;
  await req(limit + '/pause', {});
  await req(teamUrl, { op: 'approve', task: task.id });
  await wait(1300);
  assert.equal(calls().length, 2);
  await req(limit + '/resume', {});
  await until(async () => (await read()).callsUsed === 1, 'single approval');
  assert.equal(calls().length, 3);
  assert.equal((await read()).checkpoints[0].teamStep.taskId, task.id);
  await stop();
  console.log('PASS explicit single task binding, approval, pause and unrelated work');
  for (const phase of ['reserved', 'during', 'response', 'settled']) {
    await prepare(phase);
    const exited = once(hub, 'exit');
    await req(url, goal).catch((e) => {
      if (!(e instanceof TypeError)) throw e;
    });
    if (phase === 'during') {
      await until(() => calls().length === 1, 'dispatch');
      await stop('SIGKILL');
    }
    await until(() => hub.signalCode === 'SIGKILL', 'forced interruption');
    await exited;
    fs.unlinkSync(dir + '/wait');
    await start();
    const interrupted = await read();
    const attempt = (await req('/api/attempts')).attempts[0];
    assert.equal(attempt.status, phase === 'reserved' ? 'failed' : 'needs_verification');
    assert.equal(interrupted.callsUsed, phase === 'settled' ? 1 : 0);
    await wait(2200);
    assert.equal(calls().length, phase === 'reserved' ? 0 : 1);
    const prefix = '/api/long-tasks/' + interrupted.id;
    const resolve = '/api/attempts/' + attempt.attemptId + '/resolve';
    if (phase !== 'settled') {
      assert.equal(interrupted.status, 'human_takeover');
      const stepToken = interrupted.reservedSteps[0];
      assert.equal(interrupted.teamSteps[stepToken].attemptId, attempt.attemptId);
      assert.equal(interrupted.teamSteps[stepToken].state, phase === 'reserved' ? 'not_sent' : 'unknown');
      assert.equal(attempt.recovery.strategy, 'history_only');
      if (phase === 'reserved') await req(prefix + '/resolve-step', { stepToken, decision: 'called' }, 409);
      else assert.equal(attempt.budgetPending, true);
      await req(prefix + '/resume', {}, 409);
      if (phase !== 'reserved') await req(resolve, { action: 'retry' }, 409);
      const decision = phase === 'reserved' ? 'unused' : 'called';
      await req(prefix + '/resolve-step', { stepToken, decision });
      assert.equal((await req(prefix + '/resolve-step', { stepToken, decision })).replayed, true);
      assert.equal((await read()).callsUsed, calls().length);
    }
    if (phase !== 'reserved') await req(resolve, { action: 'cancel' });
    await stop();
    console.log('PASS crash at', phase);
  }
} finally {
  await stop('SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true });
}

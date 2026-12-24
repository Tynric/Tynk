import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from '../v2/node_modules/playwright-core/index.mjs';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-3x-ui-e2e-'));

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

function startHub({ port, dataDir }) {
  return spawn(process.execPath, [path.join(root, 'server/dist/index.js')], {
    cwd: path.join(root, 'server'),
    env: {
      ...process.env,
      PORT: String(port),
      TYNK_LISTEN: '127.0.0.1',
      ROUNDTABLE_TOKEN: 'ui-test-only',
      TYNK_DATA_DIR: dataDir,
      TYNK_STORAGE_ENGINE: 'sqlite',
      HOME: tmp,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

async function stopHub(child) {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 400));
  if (!child.killed) child.kill('SIGKILL');
}

let hub;
let browser;
try {
  const dataDir = path.join(tmp, 'data');
  const repoDir = path.join(tmp, 'demo-repo');
  // Never fall through to a globally installed CLI when the test creates seats.
  fs.mkdirSync(path.join(tmp, '.local/bin'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.local/bin/claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  // Prepare isolated Git repo for Engineering Workbench UI
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Workbench E2E Repo\n');
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 1;\n');
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: tmp };
  execFileSync('git', ['init', '-q'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['config', 'user.email', 'e2e@example.invalid'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['config', 'user.name', 'E2E'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir, env: gitEnv });
  fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const v = 2;\n');

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  hub = startHub({ port, dataDir });
  await waitForHealth(baseUrl);

  // Bind workspace, register two members, send one public message & one private whisper
  await fetch(`${baseUrl}/api/rooms/room-main`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspacePath: repoDir }),
  });

  const reg = async (name) => {
    const r = await fetch(`${baseUrl}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId: 'room-main', name, clientType: 'claude-code' }),
    });
    const b = await r.json();
    return b.agent ?? b;
  };
  const alice = await reg('Alice');
  const bob = await reg('Bob');
  const charlie = await reg('Charlie');

  const PUBLIC_MSG = 'PUBLIC_E2E_UPDATE_ALPHA_123';
  const PRIVATE_SECRET = 'PRIVATE_WHISPER_E2E_SECRET_999';

  await fetch(`${baseUrl}/api/rooms/room-main/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ senderName: 'Human', senderType: 'human', content: PUBLIC_MSG }),
  });
  await fetch(`${baseUrl}/api/rooms/room-main/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      senderName: 'Human',
      senderType: 'human',
      content: PRIVATE_SECRET,
      whisperTo: alice.name,
      whisperSeatId: alice.id,
    }),
  });

  await fetch(baseUrl + '/api/rooms/room-main', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({paused:true}),
  });

  // Seed a team task + dispatched running attempt directly in SQLite, then restart Hub
  // so boot reconciliation produces a real `needs_verification` attempt for RecoveryBanner UI!
  await stopHub(hub);
  {
    const db = new DatabaseSync(path.join(dataDir, 'tynk.sqlite'));
    try {
      const now = Date.now();
      const team = {
        id: 'room-main',
        version: 1,
        mode: 'autonomous',
        paused: true,
        rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'],
        capacity: 4,
        budget: 20,
        spent: 0,
        swarm: { maxRuns: 7, executor: alice.id, reviewer: charlie.id },
        agents: [
          { id: alice.id, name: alice.name, channel: 'cli', skills: [], subscriptions: [], rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'], lastSeen: now, disabled: false, readyAt: 0, watchUntil: 0 },
          { id: bob.id, name: bob.name, channel: 'cli', skills: [], subscriptions: [], rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'], lastSeen: now, disabled: false, readyAt: 0, watchUntil: 0 },
          { id: charlie.id, name: charlie.name, channel: 'cli', skills: [], subscriptions: [], rights: ['discuss', 'plan', 'review', 'code', 'sync', 'integrate'], lastSeen: now, disabled: false, readyAt: 0, watchUntil: 0 },
        ],
        tasks: [
          {
            id: 'task-rec-1',
            goal: 'goal-1',
            title: 'Interrupted Build Task',
            criteria: 'verify output',
            kind: 'work',
            phase: 'running',
            requires: [],
            rights: ['discuss', 'code'],
            priority: 1,
            created: now,
            readyAt: now,
            offered: alice.id,
            worker: alice.id,
            failures: 0,
            skip: [],
            run: 'att-rec-1',
            revision: 1,
            reviews: [],
            depth: 0,
            risk: 'normal',
          },
          {
            id: 'task-ho-1',
            goal: 'goal-1',
            title: 'Pending Handover Task',
            criteria: 'continue after handover',
            kind: 'work',
            phase: 'ready',
            requires: [],
            preferred: alice.id,
            offered: alice.id,
            rights: ['discuss', 'code'],
            priority: 1,
            created: now,
            readyAt: now,
            failures: 0,
            skip: [],
            revision: 1,
            reviews: [],
            depth: 0,
            risk: 'normal',
          },
        ],
        runs: [
          { id: 'att-rec-1', task: 'task-rec-1', member: alice.id, step: 'execute', started: now - 3000, lease: now + 60000, last: now - 3000, revision: 1 },
        ],
        notes: [],
        assets: [],
      };
      db.prepare('INSERT OR REPLACE INTO teams (id, json) VALUES (?, ?)').run('room-main', JSON.stringify(team));
      db.prepare(`
        INSERT OR REPLACE INTO task_attempts (
          attempt_id, task_id, room_id, seat_id, step, status,
          external_call_dispatched, worker_pid, lease_expires_at, created_at, updated_at
        ) VALUES ('att-rec-1', 'task-rec-1', 'room-main', ?, 'execute', 'running', 1, 999999, ?, ?, ?)
      `).run(alice.id, now + 60000, now - 3000, now - 3000);
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      db.close();
    }
  }

  hub = startHub({ port, dataDir });
  await waitForHealth(baseUrl);

  const pageErrors = [];
  browser = await chromium.launch({
    executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(8000);
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(baseUrl);

  // Switch to Overview tab (TeamProgress)
  await page.getByRole('button', { name: 'Overview', exact: true }).first().click();

  // 1. C1 Recovery Banner UI: confirm interrupted attempt completed
  const banner = page.getByRole('region', { name: /interrupted tasks needing verification/i });
  await banner.waitFor();
  await banner.getByText('Interrupted Build Task').waitFor();
  await banner.getByRole('button', { name: 'Confirm completed' }).click();
  await banner.getByText(/Marked completed and synchronized/i).waitFor();

  // 2. 3.2-B Member Handover UI
  const handoverSummary = page.locator('summary', { hasText: /Member Handover/i });
  await handoverSummary.click();
  await page.getByLabel('From member').selectOption(alice.id);
  await page.getByLabel('Replacement member').selectOption(bob.id);
  await page.getByLabel('Handover reason').fill('Quota reached on Alice');
  await page.getByRole('button', { name: 'Hand over tasks' }).click();
  await page.getByText(/Handed over to Bob/i).waitFor();

  // 3. 3.5 Long Tasks & Team Experience UI
  const longTaskDetails = page.locator('details', { hasText: /Long Tasks, Budgets & Team Experience/i });
  await longTaskDetails.locator('summary').click();
  await longTaskDetails.getByLabel('Long task title').fill('E2E Budgeted Audit');
  await longTaskDetails.getByRole('button', { name: 'Track budget' }).click();
  await longTaskDetails.getByText('E2E Budgeted Audit').waitFor();
  await longTaskDetails.getByText('Awaiting next step', { exact: true }).waitFor();
  const runUrl = baseUrl + '/api/rooms/room-main/long-tasks';
  const budget = (await (await fetch(runUrl)).json()).runs.find(r => r.title === 'E2E Budgeted Audit');
  const reserve = await fetch(baseUrl + '/api/long-tasks/' + budget.id + '/authorize-step', {method: 'POST'});
  assert.equal(reserve.status, 200);
  await longTaskDetails.getByText('Awaiting results', { exact: true }).waitFor({ timeout: 10000 });
  await longTaskDetails.getByRole('button', { name: 'Pause', exact: true }).click();
  await longTaskDetails.getByText('Paused', { exact: true }).waitFor();
  await longTaskDetails.getByRole('button', { name: 'Take over', exact: true }).click();
  await longTaskDetails.getByText('Human takeover', { exact: true }).waitFor();

  assert.equal(await longTaskDetails.getByRole('button', { name: 'Resume', exact: true }).isDisabled(), true);
  page.once('dialog', dialog => void dialog.accept());
  await longTaskDetails.getByRole('button', { name: 'Count call' }).click();
  await longTaskDetails.getByText(/Call confirmed/).waitFor();
  assert.equal((await (await fetch(runUrl)).json()).runs.find(r => r.id === budget.id).callsUsed, 1);
  await longTaskDetails.getByRole('button', { name: 'Resume', exact: true }).click();
  await longTaskDetails.getByText('Awaiting next step', { exact: true }).waitFor();

  await longTaskDetails.getByLabel('Budget scope').selectOption('task-ho-1');
  await longTaskDetails.getByLabel('Max calls').fill('1');
  await longTaskDetails.getByRole('button', { name: 'Apply limit' }).click();
  await longTaskDetails.getByText('Task · Pending Handover Task').waitFor();
  const bound = (await (await fetch(runUrl)).json()).runs.find(r => r.taskId === 'task-ho-1');
  assert.equal(bound.maxCalls, 1);
  assert.equal(bound.teamScope, 'task');
  await longTaskDetails.getByLabel('Budget scope').selectOption('new-goal');
  await longTaskDetails.getByLabel('Team goal').fill('Paused goal');
  assert.equal(await longTaskDetails.getByRole('button', { name: 'Start team goal' }).isDisabled(), true);
  await longTaskDetails.getByLabel('Budget scope').selectOption('');
  await longTaskDetails.getByRole('button', { name: /Team Experience/i }).click();
  await longTaskDetails.getByLabel('Experience title').fill('Check WAL before rename');
  await longTaskDetails.getByLabel('Experience content').fill('Always checkpoint WAL before replacing sqlite files.');
  await longTaskDetails.getByRole('button', { name: 'Propose experience' }).click();
  await longTaskDetails.getByText('Check WAL before rename').waitFor();
  await longTaskDetails.getByRole('button', { name: 'Approve', exact: true }).click();
  await longTaskDetails.getByText('Approved', { exact: true }).waitFor();
  await longTaskDetails.getByRole('button', { name: 'Revoke', exact: true }).click();
  await longTaskDetails.getByText('Revoked', { exact: true }).waitFor();
  await longTaskDetails.getByRole('button', { name: 'Delete', exact: true }).click();
  await longTaskDetails.getByText('No experience cards yet.').waitFor();

  // 4. 3.3 Engineering Workbench UI
  const wbSummary = page.locator('summary', { hasText: /Engineering Workbench/i });
  await wbSummary.click();
  await page.getByText(/index\.ts/i).first().waitFor();

  // 5. 3.4 Trusted Devices UI in Settings + Companion View (?device_view=1)
  await page.getByTitle('Settings & Profile').click();
  const settings = page.locator('.tynk-settings');
  await settings.getByRole('button', { name: /Environment|Network/i }).first().click();
  await settings.getByText(/Public exposure off by default/i).waitFor();
  await settings.getByLabel('Device label').fill('E2E Phone');
  await settings.getByRole('button', { name: 'Issue token' }).click();
  const tokenEl = settings.getByTestId('issued-device-token');
  await tokenEl.waitFor();
  const deviceToken = (await tokenEl.textContent()).trim();
  assert.ok(deviceToken.startsWith('td_'), `Unexpected device token format: ${deviceToken}`);

  // Open ?device_view=1 in a separate isolated browser context (simulating a second device)
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const phonePage = await phoneCtx.newPage();
  phonePage.setDefaultTimeout(8000);
  phonePage.on('pageerror', (err) => pageErrors.push(err.message));

  await phonePage.goto(`${baseUrl}/?device_view=1`);
  await phonePage.getByLabel('Trusted device token').fill(deviceToken);
  await phonePage.getByRole('button', { name: 'Open read-only view' }).click();
  await phonePage.getByText(PUBLIC_MSG, { exact: true }).waitFor();
  const phoneBodyText = await phonePage.locator('body').innerText();
  assert.equal(phoneBodyText.includes(PRIVATE_SECRET), false, 'DeviceCompanionView leaked private whisper!');

  // Revoke from desktop Settings -> phone refresh must immediately show revoked error
  await settings.getByRole('button', { name: 'Revoke', exact: true }).click();
  await settings.getByText('No active trusted devices.').waitFor();
  await phonePage.getByRole('button', { name: 'Refresh' }).click();
  await phonePage.getByText(/revoked/i).waitFor();

  await phoneCtx.close();
  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
  console.log('PASS  3.x Playwright UI E2E verified: RecoveryBanner, MemberHandover, EngineeringWorkbench, LongTasks/Experience, TrustedDevices + ?device_view=1');
} finally {
  await browser?.close();
  await stopHub(hub);
  fs.rmSync(tmp, { recursive: true, force: true });
}

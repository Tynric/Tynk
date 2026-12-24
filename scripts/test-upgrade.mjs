// Integration test with an isolated hub, disposable Git repository and simulated CLIs.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '../v2/node_modules/playwright-core/index.mjs';

const root = resolve(process.env.TYNK_TEST_BUILD || '.');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'tynk-system-')));
const bin = join(home, '.local/bin'),
  cwd = join(home, 'server'),
  repo = join(home, 'Git 示例');
for (const dir of [bin, cwd, repo]) mkdirSync(dir, { recursive: true });
const councilLog = join(home, 'council-calls.jsonl');
for (const name of ['gemini', 'qwen', 'kimi', 'agy', 'claude', 'grok', 'codex']) {
  writeFileSync(
    join(bin, name),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(councilLog)}, JSON.stringify({ engine: ${JSON.stringify(name)}, text: args }) + '\\n');
if (args.includes('Propose a concrete solution')) {
  console.log('Proposal-${name}');
} else if (args.includes('Review the other proposals')) {
  console.log('Reviewed-${name}');
} else if (args.includes('Synthesize a decision memo')) {
  console.log('FixtureRecommendation');
} else {
  process.exit(1);
}
`,
    { mode: 0o700 },
  );
}
writeFileSync(join(bin, 'muse'), '#!/bin/sh\necho "{}"\n', { mode: 0o700 });
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = String(probe.address().port);
await new Promise((done) => probe.close(done));
const url = 'http://127.0.0.1:' + port;
const env = {
  HOME: home,
  PATH: bin + ':/usr/bin:/bin',
  GIT_CONFIG_NOSYSTEM: '1',
  TMPDIR: home,
  ROUNDTABLE_TOKEN: 'isolated',
  PORT: port,
  TYNK_LISTEN: '127.0.0.1',
};
const git = (...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=t@example.invalid',
      ...args,
    ],
    { cwd: repo, env },
  );
let hub, browser, page;
async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(url + '/api/' + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Error(path + ' ' + res.status + ' ' + data.error);
  return data;
}
const room = async (id = 'room-main') => (await api('snapshot')).rooms.find((r) => r.id === id);
const command = (body, id = 'room-main') => api('rooms/' + id + '/command', body);
const shot = (name) => page.screenshot({ path: join(tmpdir(), 'tynk-' + name + '.png') });
try {
  git('init', '-q');
  writeFileSync(join(repo, 'demo.js'), '// initial\n');
  git('add', 'demo.js');
  git('commit', '-qm', 'first');
  hub = spawn(process.execPath, [join(root, 'server/dist/index.js')], {
    cwd,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 80 && !(await fetch(url + '/api/auth/status').catch(() => null))?.ok; i++)
    await sleep(100);
  await api('rooms/room-main', { workspacePath: repo }, 'PATCH');
  const before = await room();
  const health = await api('diagnostics');
  assert.equal(health.port, +port);
  assert((await api('diagnostics/mcp', {})).ok);
  assert.equal((await api('snapshot')).agents.length, 0);
  await assert.rejects(api('backup', {}), /400/);
  const calls = [],
    errors = [];
  browser = await chromium.launch({
    executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  page = await browser.newPage({ viewport: { width: 1260, height: 800 }, colorScheme: 'dark' });
  page.setDefaultTimeout(6000);
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  page.on('request', (r) => {
    if (!r.url().endsWith('/command')) return;
    const b = r.postDataJSON();
    if (b.op === 'council') calls.push(b);
  });
  await page.route('**/api/health', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const p of Object.values(json.installedClis)) assert(p.startsWith(bin + '/'));
    json.installedClis = { gemini: json.installedClis.gemini, claude: json.installedClis.claude };
    return route.fulfill({ response, json });
  });
  page.on('dialog', (d) => d.accept());
  await page.goto(url);
  const box = page.getByLabel('消息输入框');
  const d = page.locator('dialog.quick-dialog[open]');
  const btn = (name) => d.getByRole('button', { name, exact: true });
  const open = async (s) => {
    await box.fill('/' + s);
    await page.locator('.command-list').waitFor();
    await box.press('Enter');
    await d.waitFor();
  };
  const close = async () => {
    await btn('Close').click();
    await d.waitFor({ state: 'hidden' });
  };
  await page.getByTitle('Settings & Profile').click();
  const settings = page.locator('.tynk-settings');
  const setting = (name) => settings.getByRole('button', { name, exact: true });
  await setting('Knowledge').click();
  await page.locator('html[data-tynk-layout=knowledge]').waitFor();
  await setting('Appearance').click();
  await setting('Light').click();
  await page.locator('html[data-theme=light]').waitFor();
  await setting('System').click();
  await page.locator('html[data-theme=dark]').waitFor();
  await setting('Application').click();
  await setting('Try a team demo').click();
  for (const action of [
    'Split work',
    'Start both tasks',
    'Run independent review',
    'Request changes',
    'Review again',
    'Accept result',
    'Finish demo',
  ])
    await setting(action).click();
  await setting('Archive').click();
  await page.getByRole('button', { name: 'Back up now' }).click();
  await page.getByText(/Saved locally. Keep this file private/).waitFor();
  await shot('settings-dark');
  await page.keyboard.press('Escape');
  await open('memory public-note');
  await d.getByLabel('Expiration').selectOption('7');
  await btn('Save note').click();
  await btn('Edit note').waitFor();
  const note = (await room()).memory.items[0];
  assert(note.expires > Date.now());
  assert.equal(note.text, 'public-note');
  await assert.rejects(
    command({ op: 'memory', text: 'stale', id: note.id, version: 0 }),
    /Memory changed/,
  );
  await btn('Edit note').click();
  await d.getByLabel('Project note').fill('updated-note');
  await btn('Update').click();
  await d.getByText('updated-note', { exact: true }).waitFor();
  await close();
  await open('council Choose an approach');
  await btn('Start council').click();
  await d.getByLabel('Recommendation', { exact: true }).waitFor();
  const loggedCalls = readFileSync(councilLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) =>
      /Propose a concrete solution|Review the other proposals|Synthesize a decision memo/.test(entry.text),
    );
  assert.equal(loggedCalls.length, 5);
  for (const { engine, text } of loggedCalls.slice(0, 2)) assert.doesNotMatch(text, /Proposal-|updated-note/);
  for (const { engine, text } of loggedCalls.slice(2, 4)) {
    assert(!text.includes('Proposal-' + engine));
    assert.match(text, /Proposal-/);
  }
  assert.match(loggedCalls[4].text, /Reviewed-claude/);
  assert.match(loggedCalls[4].text, /Reviewed-gemini/);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await shot('council-dark');
  await page.setViewportSize({ width: 390, height: 800 });
  assert(await d.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await shot('council-mobile');
  await page.setViewportSize({ width: 1260, height: 800 });
  await btn('Insert in draft').click();
  assert.match(await box.inputValue(), /FixtureRecommendation/);
  assert.equal((await room()).seqCounter, before.seqCounter);
  await command({ op: 'memory', text: '', id: note.id, version: 2 });
  assert.deepEqual((await room()).memory.items, []);
  await open('workspace');
  await d.getByLabel('Allowed files').fill('demo.js');
  await d.getByLabel('Validation').selectOption('syntax');
  await btn('Save permissions').click();
  await btn('Revoke').waitFor();
  const saved = await command({ op: 'workspace' });
  assert.equal(saved.writeback, false);
  assert.equal(saved.check, 'syntax');
  assert.deepEqual(saved.files, ['demo.js']);
  await assert.rejects(
    command({
      op: 'workspace',
      root: repo,
      version: saved.version,
      change: 'save',
      files: ['../other.js'],
    }),
    /400/,
  );
  await btn('Revoke').click();
  await btn('Revoke').waitFor({ state: 'hidden' });
  await close();
  assert.deepEqual((await command({ op: 'workspace' })).files, []);
  await assert.rejects(
    command({ op: 'workspace', root: repo, version: saved.version, change: 'save', files: ['demo.js'] }),
    /Settings changed/,
  );
  console.log('Memory edits, council isolation, draft, dark and mobile, file permission checks passed.');
  const { roomId } = await api('rooms/room-main/threads', {
    op: 'create',
    workspace: 'worktree',
    requestId: 'test-branch',
    name: 'Test branch',
  });
  const branch = await room(roomId);
  const cmd = (op, props = {}) => command({ op, ...props }, roomId);
  const edit = (text) => writeFileSync(join(branch.workspacePath, 'demo.js'), text);
  const check = () => readFileSync(join(repo, 'demo.js'), 'utf8');
  const long = '// source\n'.repeat(2100) + '// end of change\n';
  edit(long);
  const { revision, diff, files } = await cmd('diff');
  assert.deepEqual(files, ['demo.js']);
  assert(!diff.includes('end of change'));
  assert.match((await cmd('file_diff', { revision, file: files[0] })).diff, /end of change/);
  await assert.rejects(cmd('land_worktree', { revision }), /Review this revision/);
  await cmd('approve_worktree', { revision });
  edit('// updated\n');
  await assert.rejects(cmd('land_worktree', { revision }), /新改动/);
  assert.equal(check(), '// initial\n');
  assert.match((await cmd('diff')).diff, /updated/);
  await page.evaluate((id) => localStorage.setItem('rt_active_room_id', id), roomId);
  await page.reload();
  await page.getByRole('button', { name: 'Review changes' }).click();
  await d.getByLabel('Changed files').selectOption('demo.js');
  await d
    .locator('pre')
    .filter({ hasText: /updated/ })
    .waitFor();
  await d.locator('.patch-add').waitFor();
  await page.waitForFunction(() => !document.querySelector('dialog[open] select')?.disabled);
  await shot('delivery-dark');
  await btn('Accept this revision').click();
  await btn('Merge and keep worktree').click();
  await d.getByText(/Merged locally/).waitFor();
  assert.equal(check(), '// updated\n');
  const { backup } = (await room(roomId)).landing;
  writeFileSync(join(repo, 'demo.js'), '// later edit\n');
  await assert.rejects(cmd('undo_land', { backup }), /400/);
  assert.equal(check(), '// later edit\n');
  writeFileSync(join(repo, 'demo.js'), '// updated\n');
  await btn('Restore').click();
  await d.getByText(/Restored\./).waitFor();
  assert.equal(check(), '// initial\n');
  assert.equal((await room(roomId)).landing, undefined);
  assert.equal((await cmd('diff')).empty, false);
  assert.deepEqual(errors, []);
  console.log(
    'Full per-file patch, stale approval refusal, local merge, protected restore and retained worktree passed.',
  );
} catch (e) {
  if (page) {
    await shot('upgrade-failed').catch(() => {});
    console.error(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(-1100),
    );
  }
  throw e;
} finally {
  await browser?.close();
  if (hub?.pid && hub.exitCode == null) {
    const done = once(hub, 'exit');
    hub.kill();
    await done;
  }
  rmSync(home, { recursive: true, force: true });
}

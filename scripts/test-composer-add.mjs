// Run after npm run build. Four simulated seats, no external clients or model calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '../v2/node_modules/playwright-core/index.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-contacts-'));
const socket = net.createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const base = 'http://127.0.0.1:' + port;
const room = '/api/rooms/room-main';
const req = async (url, body, method = body ? 'POST' : 'GET') => {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  assert.ok(res.ok, JSON.stringify(data));
  return data;
};
let hub, browser;
async function start() {
  hub = spawn(process.execPath, [path.resolve('server/dist/index.js')], {
    cwd: tmp,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      HOME: tmp,
      PATH: '/usr/bin:/bin',
      PORT: String(port),
      TYNK_LISTEN: '127.0.0.1',
      TYNK_STORAGE_ENGINE: 'sqlite',
      TYNK_DATA_DIR: path.join(tmp, 'data'),
      ROUNDTABLE_TOKEN: 'fixture',
    },
  });
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(base + '/api/health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      return;
    await sleep(80);
  }
  throw Error('Test Hub failed to start');
}
async function stop() {
  if (!hub || hub.exitCode !== null || hub.signalCode) return;
  const done = once(hub, 'exit');
  hub.kill('SIGTERM');
  await done;
}
try {
  const dir = path.join(tmp, '.codex/plugins/cache/example/documents/1/.codex-plugin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ interface: { displayName: 'Documents', shortDescription: 'Documents test' } }),
  );
  const folder = path.join(tmp, 'samples');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'report.md'), 'visible text');
  fs.writeFileSync(path.join(folder, '.env'), 'hidden');
  await start();
  await req(room, { mode: 'manual' }, 'PATCH');
  browser = await chromium.launch({
    executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  const page = await browser.newPage({ viewport: { width: 1300, height: 830 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() =>
    localStorage.setItem('rt_user_prefs', JSON.stringify({ language: 'zh', userName: '我' })),
  );
  await page.goto(base);
  const button = (name) => page.getByRole('button', { name, exact: true });
  const plus = button('添加');
  const panel = page.getByRole('region', { name: '添加到消息' });
  const item = (name) => panel.getByText(name, { exact: true });
  const pick = async (name) => {
    await plus.click();
    await item(name).click();
  };
  const input = page.locator('footer textarea');
  await input.waitFor();
  await pick('文件和文件夹');
  const chooser = page.waitForEvent('filechooser');
  await item('浏览文件夹').click();
  await (await chooser).setFiles(folder);
  assert.equal(await page.getByText(/\.env/).count(), 0);
  await button('samples/report.md').click();
  await page.getByText('visible text', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('checkbox', { name: 'samples/report.md' }).check();
  await button('附加 · 1').click();
  await button('report.md').click();
  await page.getByText('visible text', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await pick('录制技能');
  await button('开始录制').click();
  await pick('目标');
  await input.fill('测试长期目标');
  const send = async (el) => {
    const result = page.waitForResponse(
      (r) => r.url().endsWith('/messages') && r.request().method() === 'POST',
    );
    await el.press('Enter');
    const r = await result;
    assert.ok(r.ok(), await r.text());
    return r.json();
  };
  const message = await send(input);
  const ref = message.content.match(/\[media: (.+?)\]/)[1];
  assert.equal(
    await (await fetch(base + room + '/raw-file?path=' + encodeURIComponent(ref))).text(),
    'visible text',
  );
  assert.equal((await req('/api/snapshot')).rooms.find((r) => r.id === 'room-main').chatGoal, '测试长期目标');
  await button('录制中 1').click();
  assert.equal(await page.getByPlaceholder('操作步骤').inputValue(), '测试长期目标');
  await page.getByPlaceholder('技能名称').fill('整理报告');
  await button('保存并附加').click();
  await page
    .getByText(/^\$recorded-/)
    .first()
    .waitFor();
  await pick('Documents');
  await pick('计划');
  await input.fill('整理报告');
  const plan = await send(input);
  assert.ok(
    plan.content.includes('[$plan]') &&
      plan.content.includes('plugin://documents') &&
      plan.content.includes('$recorded-'),
  );
  await pick('附加 Tynk');
  const context = page.getByRole('dialog', { name: '附加 Tynk' });
  await context.getByRole('checkbox').first().check();
  await button('附加 · 1').click();
  await page.getByRole('button', { name: /^移除Tynk-/ }).click();
  await button('新对话').click();
  await plus.click();
  await item('Documents').waitFor();
  if (process.env.TYNK_PREVIEW) await page.screenshot({ path: '/tmp/tynk-add-menu.png' });
  await page.keyboard.press('Escape');
  const key = page.waitForEvent('filechooser');
  await page.keyboard.press('Meta+u');
  await (await key).setFiles(path.join(folder, 'report.md'));
  await button('移除report.md').click();
  await pick('文件和文件夹');
  await page.getByLabel('选择附件文件').setInputFiles(path.join(folder, 'report.md'));
  const draft = page.getByLabel('消息输入框');
  await draft.fill('检查附件');
  const first = await send(draft);
  assert.ok(first.content.includes('report.md'));
  assert.equal(
    (await fetch(base + '/api/rooms/' + first.roomId + '/raw-file?path=' + encodeURIComponent(ref))).ok,
    false,
  );
  assert.deepEqual(errors, []);
  console.log(
    'PASS composer menu, folders, preview, removal, goal, record, plugin, plan, context, shortcut, new chat and room isolation',
  );
} finally {
  await browser?.close();
  await stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}

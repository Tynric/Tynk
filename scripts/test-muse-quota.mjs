// Uses a private HOME, a fake CLI and an isolated Hub. No Muse account or model call required.
import assert from 'node:assert/strict';
import { MuseAccounts } from '../server/dist/muse-accounts.js';
import vm from 'node:vm';
import { mock } from 'node:test';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '../v2/node_modules/playwright-core/index.mjs';
import { parseMuseQuota, createMuseFeed, MUSE_INTERVAL_MS } from '../server/dist/muse-usage.js';

const screenshotText =
  '设置 免费版 已使用 36% 周限额重置时间：12月22日 额外的使用额度 已使用 1%（剩余 206 亿个词元） 从不过期 升级 连接器';
const now = Date.now();
function sample(usedPercent, totalTokens = 5_000_000_000) {
  return {
    allowance: {
      asOfMs: now - 15000,
      tier: 'private-tier',
      totalTokens,
      usedTokens: (totalTokens * usedPercent) / 100,
    },
  };
}
const test = parseMuseQuota(sample(37));
assert.equal(test.updatedAt, now - 15000);
assert.equal(test.windows[0].remainingPercent, 63);
assert.equal(test.balance.remainingTokens, 3_150_000_000);
assert.equal(JSON.stringify(test).includes('private-tier'), false);
assert.equal(parseMuseQuota(sample(103)).synced, false);
assert.equal(
  parseMuseQuota({ allowance: { window: { usedPercent: 3 }, weekly: { usedPercent: 3 } } }).windows.length,
  1,
);
assert.equal(parseMuseQuota({ balance: { remainingTokens: 0 } }).windows.length, 0);
assert.equal(parseMuseQuota({ balance: { remainingTokens: '30000000000' } }).balance.totalTokens, undefined);
assert.equal(parseMuseQuota({ balance: { remainingTokens: 300, usedTokens: 100 } }).balance.totalTokens, 400);
assert.equal(
  parseMuseQuota({ balance: { remainingTokens: 300, usedTokens: 100, totalTokens: 401 } }).synced,
  false,
);
assert.equal(parseMuseQuota({ balance: { usedTokens: 3.5 } }).synced, false);
assert.equal(parseMuseQuota({ balance: { remainingTokens: 1, totalTokens: 0 } }).synced, false);
assert.equal(MUSE_INTERVAL_MS, 120000);
mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
try {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-bindings-'));
  try {
    const registry = new MuseAccounts(config, () => true);
    const key = registry.bind('worker', 'remote');
    const payload = { sentAt: Date.now(), status: 'ok', balance: { usedTokens: 38, totalTokens: 100 } };
    assert.equal(registry.receive(key, payload), 200);
    assert.equal(registry.receive(key, payload), 409);
    assert.equal(registry.receive(key, { ...payload, member: 'other' }), 400);
    assert.equal(registry.snapshot()['muse:worker'].windows[0].remainingPercent, 62);
    mock.timers.tick(300001);
    assert.equal(registry.snapshot()['muse:worker'].synced, false);
    const recovered = new MuseAccounts(config, () => true);
    assert.equal(recovered.receive(key, { ...payload, sentAt: Date.now() }), 200);
    assert.equal(fs.readFileSync(path.join(config, 'muse-accounts.json'), 'utf8').includes(key), false);
    mock.timers.tick(1);
    assert.equal(recovered.receive(key, { ...payload, sentAt: Date.now(), manualSnapshot: true }), 200);
    mock.timers.tick(310000);
    assert.equal(new MuseAccounts(config, () => true).snapshot()['muse:worker'].manualSnapshot, true);
    recovered.bind('worker', 'off');
    assert.equal(recovered.receive(key, payload), 403);
  } finally {
    fs.rmSync(config, { recursive: true, force: true });
  }
  let count = 0;
  const feed = createMuseFeed(async () => parseMuseQuota(sample(++count)));
  const a = [],
    b = [];
  const stopA = feed.subscribe((q) => a.push(q));
  const stopB = feed.subscribe((q) => b.push(q));
  await Promise.all([feed.get(), feed.get(true)]);
  assert.equal(count, 1);
  mock.timers.tick(119999);
  assert.equal(count, 1);
  mock.timers.tick(1);
  assert.equal(count, 2);
  await feed.get();
  assert.deepEqual(a, b);
  assert.equal(a.length, 2);
  stopA();
  mock.timers.tick(120000);
  await feed.get();
  assert.equal(a.length, 2);
  assert.equal(b.length, 3);
  stopB();
  mock.timers.tick(360000);
  assert.equal(count, 3);
  console.log('PASS actual token balances, one 120s clock, shared refresh and stop on last disconnect');
} finally {
  mock.timers.reset();
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-muse-test-'));
const dir = path.join(tmp, '.local', 'bin');
fs.mkdirSync(dir, { recursive: true });
const fake = path.join(dir, 'muse');
fs.writeFileSync(
  fake,
  `#!/bin/sh
[ "$*" = "usage --json" ] && [ "$MUSE_NO_AUTO_UPDATE" = 1 ] || exit 2
echo query >> "$HOME/calls"
if [ -f "$HOME/logout" ]; then
  echo 'not logged in: run muse login first; do-not-expose-this' >&2
  exit 1
fi
cat "$HOME/response"
`,
  { mode: 0o755 },
);
const setSample = (pct) => fs.writeFileSync(path.join(tmp, 'response'), JSON.stringify(sample(pct)));
setSample(37);
const socket = net.createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const url = 'http://127.0.0.1:' + port;
const hub = spawn(process.execPath, [path.resolve('server/dist/index.js')], {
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
let browser;
try {
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(url + '/api/health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    await sleep(80);
  }
  const health = await (await fetch(url + '/api/health')).json();
  assert.equal(health.installedClis.muse, fake);
  const member = await fetch(url + '/api/agents', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: 'room-main', clientType: 'muse', name: 'Muse' }),
  });
  assert.equal(member.ok, true);
  browser = await chromium.launch({
    executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  const page = await browser.newPage({ viewport: { width: 1380, height: 900 } });
  page.setDefaultTimeout(6500);
  await page.addInitScript(() =>
    localStorage.setItem('rt_user_prefs', JSON.stringify({ language: 'zh', userName: '我' })),
  );
  await page.goto(url);
  await page.locator('.timeline').waitFor();
  if (!(await page.locator('.members').count())) await page.locator('.roster-toggle').first().click();
  await page.locator('.members').getByText('Muse', { exact: true }).click({ button: 'right' });
  const panel = page
    .locator('div.fixed')
    .filter({ has: page.getByTitle('刷新额度') })
    .last();
  const expectText = (text) => panel.getByText(text, { exact: true }).waitFor();
  await panel.getByText('绑定额度来源').click();
  await panel.getByRole('button', { name: '绑定本机账号' }).click();
  await expectText('63%');
  await expectText('3,150,000,000 Tokens');
  await panel.getByText(/每 2 分钟同步/).waitFor();
  assert.equal(fs.readFileSync(path.join(tmp, 'calls'), 'utf8'), 'query\n');
  if (process.env.MUSE_PREVIEW) await panel.screenshot({ path: process.env.MUSE_PREVIEW });
  const refresh = async () => (await fetch(url + '/api/usage?client=muse&refresh=1')).json();
  setSample(61);
  const fresh = await refresh();
  assert.deepEqual(Object.keys(fresh), ['muse']);
  await expectText('39%'); // only SSE can deliver a refresh from a separate HTTP client
  fs.writeFileSync(path.join(tmp, 'logout'), '');
  const failed = await refresh();
  assert.equal(failed.muse.synced, false);
  assert.ok(!JSON.stringify(failed).includes('do-not-expose-this'));
  await panel.getByText(/muse login/).waitFor();
  assert.equal(await panel.getByText('39%').count(), 0);
  fs.unlinkSync(path.join(tmp, 'logout'));
  setSample(50);
  await page.getByTitle('刷新额度').click();
  await expectText('50%');
  await page.keyboard.press('Escape');
  const remoteNames = ['Muse-London', 'Muse-Tokyo'];
  const ids = [];
  for (const [i, name] of remoteNames.entries()) {
    const response = await fetch(url + '/api/agents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ roomId: 'room-main', clientType: 'muse', name }),
    });
    const seat = await response.json();
    ids.push(seat.museQuotaId);
    await page.locator('.members').getByText(name, { exact: true }).click({ button: 'right' });
    await panel.getByText('绑定额度来源').click();
    assert.equal(await panel.getByText('50%').count(), 0);
    await panel.getByLabel('对方可访问的 Hub 地址').fill(url);
    await panel.getByRole('button', { name: '生成上报工具' }).click();
    await panel.getByText('等待成员上报').waitFor();
    const status = await panel.getByRole('status').innerText();
    const file = path.join(tmp, 'Downloads', status.split('node ').at(-1));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const home = path.join(tmp, name);
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.copyFileSync(fake, path.join(home, '.local', 'bin', 'muse'));
    fs.writeFileSync(
      path.join(home, 'response'),
      JSON.stringify(sample(i ? 96 : 13, i ? 30000000000 : 12500000000)),
    );
    const run = async () =>
      (
        await once(
          spawn(process.execPath, [file, '--once'], {
            env: { HOME: home, PATH: '/usr/bin:/bin' },
            stdio: ['ignore', 'ignore', 'inherit'],
          }),
          'exit',
        )
      )[0];
    assert.equal(await run(), 0);
    await expectText(i ? '4%' : '87%');
    await panel.getByText('管理自行上报').click();
    if (i) {
      // Use a fixture page and a stub extension transport. Execute the actual exported reader and worker.
      const web = await browser.newPage();
      web.setDefaultTimeout(5000);
      await web.setContent('<p id="left">8.1 亿</p><p id="limit">9,000,000,000</p><p id="percent">45%</p>');
      const folder = path.dirname(file);
      let worker;
      const chrome = {
        action: { onClicked: { addListener() {} } },
        runtime: {
          id: 'fixture',
          onMessage: {
            addListener(fn) {
              worker = fn;
            },
          },
        },
      };
      vm.runInNewContext(fs.readFileSync(path.join(folder, 'worker.js'), 'utf8'), { chrome, fetch, AbortSignal });
      await web.exposeFunction(
        'pushReading',
        (msg) => new Promise((resolve) => worker(msg, { id: 'fixture', tab: { id: 1 } }, resolve)),
      );
      await web.evaluate(() => {
        window.chrome.runtime = { sendMessage: window.pushReading };
        const attach = Element.prototype.attachShadow;
        Element.prototype.attachShadow = function () {
          return attach.call(this, { mode: 'open' });
        };
        window.setInterval = (fn, ms) => {
          window.readAgain = fn;
          window.period = ms;
          return 1;
        };
      });
      await web.addScriptTag({ path: path.join(folder, 'parse.js') });
      await web.addScriptTag({ path: path.join(folder, 'reader.js') });
      const choose = (label) => web.getByRole('button', { name: label, exact: true }).click();
      await choose('剩余');
      await web.locator('#percent').click();
      await web.getByText(/不能选百分比/).waitFor();
      await web.locator('#left').click();
      await choose('开始上报');
      await expectText('约 8.1 亿个词元');
      assert.equal(await panel.getByText('4%').count(), 0);
      assert.equal(await web.evaluate(() => window.period), 120000);
      await web.getByText(/已上报 ·/).waitFor();
      await web.evaluate(() => {
        document.getElementById('left').textContent = '789,000,000';
        return window.readAgain();
      });
      await expectText('789,000,000 Tokens');
      await choose('关闭并停止');
      await web.addScriptTag({ path: path.join(folder, 'reader.js') });
      await choose('剩余');
      await web.locator('#left').click();
      await choose('总额');
      await web.locator('#limit').click();
      await choose('开始上报');
      await expectText('8.77%');
      await choose('关闭并停止');
      await web.evaluate((text) => {
        document.body.innerHTML = '<article></article>';
        document.querySelector('article').textContent = text;
      }, screenshotText);
      await web.addScriptTag({ path: path.join(folder, 'reader.js') });
      await choose('识别额度卡片');
      await web.locator('article').click();
      await choose('开始上报');
      await expectText('36%');
      await expectText('1%');
      await expectText('约 206 亿个词元');
      await web.close();
      console.log('PASS browser picker, compact units, partial reading, changed counter and dynamic total');
    }
    if (process.env.MUSE_PREVIEW) await panel.screenshot({ path: process.env.MUSE_PREVIEW + '.remote.png' });
    if (i) {
      const accounts = await (await fetch(url + '/api/usage/muse/accounts')).json();
      assert.equal(accounts['muse:' + ids[0]].windows[0].remainingPercent, 87);
      assert.equal(accounts['muse:' + ids[1]].windows[0].remainingPercent, 64);
      assert.equal(accounts['muse:' + ids[1]].balance.totalTokens, undefined);
      assert.equal(accounts['muse:' + ids[1]].balance.remainingTokens, 20600000000);
      await panel.getByText('管理自行上报').click();
      await panel.getByRole('button', { name: '解除绑定' }).click();
      await panel.getByText('绑定额度来源').waitFor();
      assert.equal(await run(), 1);
      await panel.getByRole('button', { name: '生成手机链接' }).click();
      const mobileLink = await panel.getByLabel('专属手机链接').inputValue();
      const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
      mobile.setDefaultTimeout(5000);
      await mobile.goto(mobileLink);
      await mobile.getByLabel('额度文字').fill(screenshotText);
      await mobile.getByText('剩余 约 206 亿 个词元').waitFor();
      if (process.env.MUSE_PREVIEW) await mobile.screenshot({ path: process.env.MUSE_PREVIEW + '.mobile.png' });
      await mobile.getByRole('button', { name: '确认上报' }).click();
      await mobile.getByText(/已上报/).waitFor();
      await expectText('约 206 亿个词元');
      await expectText('从不过期');
      await panel.getByText(/12月22日/).waitFor();
      assert.doesNotMatch(await panel.innerText(), /5小时|总额\s*\d+/);
      await mobile.close();
      console.log('PASS mobile snapshot pasted, two separate pools and no inferred total');
    }
    await page.keyboard.press('Escape');
  }
  console.log(
    'PASS two remote environments, isolated usage, exported reporter, stale expiry, restart and revocation',
  );
  await page.getByTitle('点击打开设置与个人资料').click();
  await page
    .getByRole('button', { name: /模型与 CLI/ })
    .first()
    .click();
  await page.getByText('Muse 免费 App / 网页版直连', { exact: true }).waitFor();
  assert.equal(await page.getByRole('region', { name: 'Muse 多账号额度' }).count(), 0);
  const snap = await (await fetch(url + '/api/snapshot')).json();
  assert.ok(!snap.messages.some((m) => m.content.includes('额度')));
  console.log('PASS Muse CLI, owner SSE, login failure, manual refresh, member menu and settings');
} finally {
  await browser?.close();
  if (hub.exitCode === null && hub.signalCode === null) {
    const done = once(hub, 'exit');
    hub.kill();
    await done;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

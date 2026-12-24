import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:net';
const temp = mkdtempSync(join(tmpdir(), 'tynk-release-test-'));
const cwd = join(temp, 'Tynk'),
  updates = join(cwd, 'updates');
const probe = createServer().listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
await new Promise((done) => probe.close(done));
const api = 'http://127.0.0.1:' + port;
let child, output;
const read = (path) => JSON.parse(readFileSync(join(cwd, path), 'utf8'));
async function start() {
  output = '';
  child = spawn(process.execPath, ['tynk-launch.mjs'], {
    cwd,
    env: { PORT: String(port), TYNK_HEADLESS: '1', HOME: temp, PATH: '/usr/bin:/bin' },
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (part) => (output += part));
  for (let i = 0; i < 120; i++) {
    if (child.exitCode != null) throw Error(output);
    if (output.includes('已就绪')) {
      const page = await fetch(api);
      assert.match(await page.text(), /assets\/index-/);
      const data = await (await fetch(api + '/api/snapshot')).json();
      if (created) assert.ok(data.rooms.some((r) => r.id === created));
      return read('current.json').build;
    }
    await sleep(100);
  }
  throw Error(output);
}
async function stop() {
  if (child?.exitCode == null && child?.pid) {
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    await done;
  }
}
let created;
try {
  execFileSync('ditto', ['-x', '-k', resolve(process.argv[2]), temp]);
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', join(cwd, 'Tynk.app')]);
  const conflict = createServer().listen(port, '127.0.0.1');
  await once(conflict, 'listening');
  try {
    assert.throws(
      () =>
        execFileSync(process.execPath, ['tynk-launch.mjs'], {
          cwd,
          env: { PORT: String(port), TYNK_HEADLESS: '1', HOME: temp, PATH: '/usr/bin:/bin' },
          stdio: 'pipe',
        }),
      (e) => e.status === 2,
    );
    assert(!existsSync(join(cwd, 'running.pid')));
  } finally {
    await new Promise((done) => conflict.close(done));
  }
  const initial = read('updates/release.json').build;
  const bytes = readFileSync(join(updates, 'tynk-' + initial + '.tgz'));
  const listed = execFileSync('tar', ['-tzf', '-'], {
    input: bytes,
    encoding: 'utf8',
    maxBuffer: 10000000,
  });
  assert.doesNotMatch(listed, /^\.\/(data\/|\.env|.*\.pem$|.*\/access-token\.txt$)/m);
  assert.equal(await start(), initial);
  execFileSync('/usr/bin/codesign', [
    '--verify',
    '--strict',
    join(cwd, 'versions', read('current.json').dir, 'Tynk.app'),
  ]);
  assert.throws(
    () =>
      execFileSync(process.execPath, ['tynk-launch.mjs'], {
        cwd,
        env: { PORT: String(port), TYNK_HEADLESS: '1', HOME: temp, PATH: '/usr/bin:/bin' },
        stdio: 'pipe',
      }),
    (e) => e.status === 3,
  );
  const res = await fetch(api + '/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '升级验证' }),
  });
  assert.ok(res.ok);
  created = (await res.json()).id;
  assert.ok(created);
  // Quit inside the pending persistence interval.
  await stop();
  assert(read('data/state.json').rooms.some((r) => r.id === created));
  await start();
  const request = (path, body) =>
    fetch(api + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const response = await request('/api/backup', { confirm: true });
  assert(response.ok);
  const backup = await response.json();
  assert(backup.name.startsWith('state-'));
  assert(read('data/backups/' + backup.name).rooms.some((r) => r.id === created));
  const later = await (await request('/api/rooms', { name: 'later' })).json();
  await stop();
  const restore = (name) =>
    execFileSync(process.execPath, ['tynk-launch.mjs', '--restore', name], {
      cwd,
      env: { PORT: String(port), HOME: temp, PATH: '/usr/bin:/bin' },
      stdio: 'pipe',
    });
  const badName = backup.name.replace(/-[0-9a-f]{64}/, '-' + 'f'.repeat(64));
  writeFileSync(join(cwd, 'data/backups', badName), '{}');
  assert.throws(() => restore(badName), /校验失败/);
  assert(read('data/state.json').rooms.some((r) => r.id === later.id));
  restore(backup.name);
  const restored = read('data/state.json');
  assert(!restored.rooms.some((r) => r.id === later.id));
  assert(restored.rooms.every((r) => r.paused));
  console.log('退出前保存、状态备份、恢复校验和暂停保护通过');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(cwd, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
  const put = (build, payload) => {
    const manifest = {
      build,
      sha256: createHash('sha256').update(payload).digest('hex'),
      arch: process.arch,
    };
    writeFileSync(join(updates, 'tynk-' + build + '.tgz'), payload);
    const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
    writeFileSync(join(updates, 'release.json'), JSON.stringify({ ...manifest, signature }));
  };
  assert.equal(await start(), initial);
  assert.match(output, /签名无效/);
  await stop();
  put(initial + 1, bytes);
  writeFileSync(join(updates, 'tynk-' + (initial + 1) + '.tgz'), 'tampered');
  assert.equal(await start(), initial);
  assert.match(output, /校验失败/);
  await stop();
  put(initial + 1, bytes);
  assert.equal(await start(), initial + 1);
  assert.ok(existsSync(join(cwd, 'data', 'before-' + (initial + 1) + '.json')));
  await stop();
  const bad = join(temp, 'broken');
  mkdirSync(bad);
  execFileSync('tar', ['-xzf', '-', '-C', bad], { input: bytes });
  writeFileSync(
    join(bad, 'server/dist/index.js'),
    "import {writeFileSync} from 'node:fs';writeFileSync('../data/state.json','{}');process.exit(1)",
  );
  put(initial + 2, execFileSync('tar', ['-czf', '-', '-C', bad, '.'], { maxBuffer: 18000000 }));
  assert.equal(await start(), initial + 1);
  assert.equal(read('current.json').rejected, initial + 2);
  console.log('首次启动、签名拒绝、篡改拒绝、升级、数据保留、启动失败切回通过');
} finally {
  await stop();
  rmSync(temp, { recursive: true, force: true });
}

// F03 Regression & Verification Suite:
// Tests canonical dataDir exclusive lock across:
// 1. Same dataDir started on port A (detached), then attempted on port B -> MUST be blocked
// 2. Symlink alias pointing to same dataDir on port C -> MUST be blocked
// 3. Offline --restore while background Hub is running -> MUST be blocked
// 4. Simultaneous parallel launches on same dataDir -> at most 1 succeeds
// 5. SIGKILL crash leaves stale lock -> next launch reclaims cleanly and boots
// 6. Different dataDir runs independently without interference
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'tynk-f03-lock-')));
const installA = join(temp, 'InstallA');
const installB = join(temp, 'InstallB');
const symlinkAlias = join(temp, 'InstallA-Alias');

function buildSignedInstall(targetDir, tgz, pubPem, manifest, sig) {
  mkdirSync(join(targetDir, 'updates'), { recursive: true });
  mkdirSync(join(targetDir, 'data'), { recursive: true });
  copyFileSync(join(root, 'scripts', 'tynk-launch.mjs'), join(targetDir, 'tynk-launch.mjs'));
  symlinkSync(join(root, 'node_modules'), join(targetDir, 'node_modules'), 'dir');
  writeFileSync(join(targetDir, 'public.pem'), pubPem);
  writeFileSync(join(targetDir, 'updates', `tynk-${manifest.build}.tgz`), tgz);
  writeFileSync(join(targetDir, 'updates', 'release.json'), JSON.stringify({ ...manifest, signature: sig }));
}

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
const stage = mkdtempSync(join(temp, 'stage-'));
for (const rel of ['package.json', 'server/package.json', 'v2/package.json', 'server/dist', 'web/dist', 'v2/hub-core']) {
  cpSync(join(root, rel), join(stage, rel), { recursive: true });
}
mkdirSync(join(stage, 'Tynk.app', 'Contents', 'MacOS'), { recursive: true });
writeFileSync(join(stage, 'Tynk.app', 'Contents', 'MacOS', 'AIRoundtable'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const tgz = execFileSync('/usr/bin/tar', ['-czf', '-', '-C', stage, '.'], { maxBuffer: 64 * 1024 * 1024 });
rmSync(stage, { recursive: true, force: true });
const manifest = { build: 31010, sha256: createHash('sha256').update(tgz).digest('hex'), arch: process.arch };
const sig = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');

buildSignedInstall(installA, tgz, pubPem, manifest, sig);
buildSignedInstall(installB, tgz, pubPem, manifest, sig);
symlinkSync(installA, symlinkAlias, 'dir');

const portA = await freePort();
const portB = await freePort();
const portC = await freePort();
const portD = await freePort();
const portE = await freePort();
const portF = await freePort();

const baseEnv = (port) => ({
  PORT: String(port),
  HOME: temp,
  PATH: '/usr/bin:/bin',
  TYNK_HEADLESS: '1',
  TYNK_KEEP_RUNNING_ON_QUIT: '1',
  ROUNDTABLE_TOKEN: 'isolated-f03',
});

const trackedPids = new Set();

async function waitForHealth(port, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (r.ok) {
        const j = await r.json();
        if (j?.pid) trackedPids.add(j.pid);
        return j;
      }
    } catch {}
    await sleep(50);
  }
  return null;
}

try {
  // 1. Start detached background Hub on port A
  execFileSync(process.execPath, ['tynk-launch.mjs'], { cwd: installA, env: baseEnv(portA), stdio: 'pipe' });
  const hA = await waitForHealth(portA);
  assert.ok(hA?.ok, 'Hub A must be healthy');

  // 2. Attempt to launch SAME installA on a DIFFERENT port B -> MUST fail (status 3) and port B must NOT start!
  let blockedPortB = false;
  try {
    execFileSync(process.execPath, ['tynk-launch.mjs'], { cwd: installA, env: baseEnv(portB), stdio: 'pipe' });
  } catch (err) {
    blockedPortB = err.status === 3;
  }
  const hB = await waitForHealth(portB, 300);
  assert.equal(blockedPortB, true, 'Launching second Hub for same dataDir on different port B must be rejected with exit code 3');
  assert.equal(hB, null, 'Port B must NOT have a running Hub');

  // 3. Attempt to launch via SYMLINK alias on port C -> MUST ALSO be rejected!
  let blockedSymlink = false;
  try {
    execFileSync(process.execPath, ['tynk-launch.mjs'], { cwd: symlinkAlias, env: baseEnv(portC), stdio: 'pipe' });
  } catch (err) {
    blockedSymlink = err.status === 3;
  }
  assert.equal(blockedSymlink, true, 'Symlink alias pointing to same canonical dataDir must be blocked');

  // 4. Offline --restore while background Hub is running -> MUST be rejected!
  const backupRes = await fetch(`http://127.0.0.1:${portA}/api/backup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  const backup = await backupRes.json();
  assert.throws(
    () =>
      execFileSync(process.execPath, ['tynk-launch.mjs', '--restore', backup.name], {
        cwd: installA,
        env: baseEnv(portB),
        stdio: 'pipe',
      }),
    /运行|lock|占用/i,
    'Offline --restore must refuse while background Hub holds dataDir lock',
  );

  // 5. Different dataDir (installB) MUST run independently on port D!
  execFileSync(process.execPath, ['tynk-launch.mjs'], { cwd: installB, env: baseEnv(portD), stdio: 'pipe' });
  const hD = await waitForHealth(portD);
  assert.ok(hD?.ok && hD.pid !== hA.pid, 'Different dataDir must run independently');

  // 6. Crash (SIGKILL) Hub A -> stale lock must be cleanly reclaimed by next launch on port E!
  process.kill(hA.pid, 'SIGKILL');
  for (let i = 0; i < 40; i++) {
    try { process.kill(hA.pid, 0); await sleep(50); } catch { break; }
  }
  execFileSync(process.execPath, ['tynk-launch.mjs'], { cwd: installA, env: baseEnv(portE), stdio: 'pipe' });
  const hE = await waitForHealth(portE);
  assert.ok(hE?.ok && hE.pid !== hA.pid, 'Next launch after SIGKILL crash must reclaim stale lock');

  // Stop Hub E cleanly so we can test simultaneous parallel launches!
  execFileSync(process.execPath, ['tynk-launch.mjs', '--stop'], { cwd: installA, env: baseEnv(portE), stdio: 'pipe' });
  await sleep(150);

  // 7. Simultaneous parallel launches on installA (portE & portF at the exact same time) -> at most 1 succeeds!
  const p1 = spawn(process.execPath, ['tynk-launch.mjs'], { cwd: installA, env: baseEnv(portE), stdio: 'ignore' });
  const p2 = spawn(process.execPath, ['tynk-launch.mjs'], { cwd: installA, env: baseEnv(portF), stdio: 'ignore' });
  const [[c1], [c2]] = await Promise.all([once(p1, 'exit'), once(p2, 'exit')]);
  const [liveE, liveF] = await Promise.all([waitForHealth(portE, 800), waitForHealth(portF, 800)]);
  const liveCount = Number(Boolean(liveE?.ok)) + Number(Boolean(liveF?.ok));
  assert.equal(liveCount, 1, `Simultaneous launches must yield exactly 1 running Hub (got ${liveCount}, codes=${c1},${c2})`);

  console.log('PASS  F03 canonical dataDir lock (different port, symlink, online restore block, crash reclaim, parallel race, independent dir)');
} finally {
  for (const [dir, p] of [[installA, portA], [installA, portB], [installA, portE], [installA, portF], [installB, portD]]) {
    try {
      execFileSync(process.execPath, ['tynk-launch.mjs', '--stop'], { cwd: dir, env: baseEnv(p), stdio: 'ignore' });
    } catch {}
  }
  for (const pid of trackedPids) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  rmSync(temp, { recursive: true, force: true });
}

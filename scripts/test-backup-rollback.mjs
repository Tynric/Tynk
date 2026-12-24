// A3 Isolated Upgrade, Rollback & Dual-Format (SQLite + 2.5 JSON) Backup/Restore Drill.
// Uses only temporary installation directories and synthetic data; never touches release/ or live data/.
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
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const fixtureStatePath = join(__dirname, 'fixtures', 'tynk-25', 'state.json');

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((done) => probe.close(done));
  return port;
}

function makeSignedReleaseTgz(tempWorkDir, serverEntryOverride = null) {
  const stage = mkdtempSync(join(tempWorkDir, 'stage-'));
  try {
    for (const rel of ['package.json', 'server/package.json', 'v2/package.json', 'server/dist', 'web/dist', 'v2/hub-core']) {
      cpSync(join(root, rel), join(stage, rel), { recursive: true });
    }
    // Symlink node_modules so the isolated staging tarball is fast and small without touching network
    mkdirSync(join(stage, 'Tynk.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(stage, 'Tynk.app', 'Contents', 'MacOS', 'AIRoundtable'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    if (serverEntryOverride) {
      writeFileSync(join(stage, 'server', 'dist', 'index.js'), serverEntryOverride);
    }
    return execFileSync('/usr/bin/tar', ['-czf', '-', '-C', stage, '.'], { maxBuffer: 64 * 1024 * 1024 });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const temp = mkdtempSync(join(tmpdir(), 'tynk-a3-drill-'));
const installDir = join(temp, 'Tynk');
const updatesDir = join(installDir, 'updates');
const dataDir = join(installDir, 'data');
mkdirSync(updatesDir, { recursive: true });
mkdirSync(dataDir, { recursive: true });
copyFileSync(join(root, 'scripts', 'tynk-launch.mjs'), join(installDir, 'tynk-launch.mjs'));
symlinkSync(join(root, 'node_modules'), join(installDir, 'node_modules'), 'dir');

// Symlink node_modules at temp/Tynk/versions parent resolution isn't needed if NODE_PATH points to repo node_modules
const nodePath = [join(root, 'node_modules'), join(root, 'server', 'node_modules')].join(':');
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
writeFileSync(join(installDir, 'public.pem'), publicKey.export({ type: 'spki', format: 'pem' }));

function publishUpdate(build, tgzBytes) {
  const manifest = {
    build,
    sha256: createHash('sha256').update(tgzBytes).digest('hex'),
    arch: process.arch,
  };
  writeFileSync(join(updatesDir, `tynk-${build}.tgz`), tgzBytes);
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
  writeFileSync(join(updatesDir, 'release.json'), JSON.stringify({ ...manifest, signature }));
}

const port = await freePort();
const api = `http://127.0.0.1:${port}`;
const baseEnv = {
  PORT: String(port),
  TYNK_HEADLESS: '1',
  HOME: temp,
  PATH: '/usr/bin:/bin',
  NODE_PATH: nodePath,
  ROUNDTABLE_TOKEN: 'isolated-a3-drill',
};

let proc;
async function startLauncher() {
  let out = '';
  proc = spawn(process.execPath, ['tynk-launch.mjs'], {
    cwd: installDir,
    env: baseEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (c) => (out += c.toString()));
  proc.stderr.on('data', (c) => (out += c.toString()));
  const ready = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('Launcher timeout:\n' + out)), 15000);
    proc.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Launcher exited (${code}):\n${out}`));
    });
    const check = () => {
      const m = out.match(/Tynk 已就绪 · 构建 (\d+)/);
      if (m) {
        clearTimeout(timer);
        resolveReady(Number(m[1]));
      }
    };
    proc.stdout.on('data', check);
    proc.stderr.on('data', check);
  });
  return { build: ready, output: out };
}

async function stopLauncher() {
  if (!proc || proc.exitCode !== null) return;
  proc.kill('SIGTERM');
  await once(proc, 'exit');
  proc = null;
}

function runRestore(name) {
  return execFileSync(process.execPath, ['tynk-launch.mjs', '--restore', name], {
    cwd: installDir,
    env: baseEnv,
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

try {
  // 1. Seed a Tynk 2.5 state.json + independent device permissions file (team-workspaces.json)
  const fixtureRaw = readFileSync(fixtureStatePath, 'utf8').replaceAll('__REPO_ROOT__', join(temp, 'repo'));
  writeFileSync(join(dataDir, 'state.json'), fixtureRaw, { mode: 0o600 });
  const devicePerms = JSON.stringify({ 'room-main': { root: '/synthetic', files: ['demo.js'], test: ['node', '--check', './demo.js'], writeback: false } });
  writeFileSync(join(dataDir, 'team-workspaces.json'), devicePerms, { mode: 0o600 });

  // Publish Tynk 3.0 build 30001
  const goodTgz = makeSignedReleaseTgz(temp);
  publishUpdate(30001, goodTgz);

  // 2. First boot upgrades 2.5 state.json -> 3.0 tynk.sqlite cleanly
  const boot1 = await startLauncher();
  assert.equal(boot1.build, 30001);
  assert.ok(existsSync(join(dataDir, 'before-30001.json')), 'Upgrade must snapshot pre-upgrade 2.5 state.json');
  assert.ok(existsSync(join(dataDir, 'tynk.sqlite')), '3.0 must create tynk.sqlite');
  assert.equal(existsSync(join(dataDir, 'state.json')), false, 'Stale state.json must not remain at active path for old 2.5 to read silently');
  assert.ok(existsSync(join(dataDir, 'state.json.migrated')), 'Original 2.5 state.json preserved as .migrated');

  // Create new data in 3.0 and take an online SQLite backup
  const newRoomRes = await fetch(api + '/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Tynk 3.0 New Project' }),
  });
  assert.equal(newRoomRes.status, 201);
  const newRoom = await newRoomRes.json();

  const backupRes = await fetch(api + '/api/backup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(backupRes.status, 200);
  const sqliteBackupInfo = await backupRes.json();
  assert.equal(sqliteBackupInfo.format, 'sqlite');
  assert.match(sqliteBackupInfo.name, /^state-\d{13}-[0-9a-f]{64}\.sqlite$/);

  // Add another room AFTER the backup so we can prove restore rolls it back AND preserves a prior backup copy
  const postBackupRoomRes = await fetch(api + '/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Post-Backup Room' }),
  });
  assert.equal(postBackupRoomRes.status, 201);
  const postBackupRoom = await postBackupRoomRes.json();
  await stopLauncher();

  // Record epoch before restore & seed an active task_attempt to prove restore invalidates it
  let epochBeforeRestore;
  {
    const db = new DatabaseSync(join(dataDir, 'tynk.sqlite'));
    epochBeforeRestore = db.prepare("SELECT value FROM workspace_meta WHERE key = 'workspace_epoch'").get().value;
    db.prepare(
      `INSERT INTO task_attempts (attempt_id, task_id, room_id, seat_id, step, status, external_call_dispatched, created_at, updated_at)
       VALUES ('att-before-restore', 't1', 'room-main', 'seat-codex-1', 'execute', 'running', 1, 1, 1)`,
    ).run();
    db.close();
  }

  // 3. Broken upgrade candidate (30002) corrupts DB & exits before tynk-ready -> must roll back to 30001 cleanly!
  const brokenTgz = makeSignedReleaseTgz(
    temp,
    "import { writeFileSync } from 'node:fs'; writeFileSync('../data/tynk.sqlite', 'corrupt-by-30002'); process.exit(1);",
  );
  publishUpdate(30002, brokenTgz);
  const bootRollback = await startLauncher();
  assert.equal(bootRollback.build, 30001, 'Failed 30002 build must roll back to 30001');
  const currentMeta = JSON.parse(readFileSync(join(installDir, 'current.json'), 'utf8'));
  assert.equal(currentMeta.rejected, 30002);
  const snapAfterRollback = await (await fetch(api + '/api/snapshot')).json();
  assert.ok(snapAfterRollback.rooms.some((r) => r.id === postBackupRoom.id), 'Rollback must preserve pre-upgrade 30001 data');
  await stopLauncher();
  console.log('PASS  A3 2.5->3.0 upgrade, failed candidate rollback, and rejected build tracking');

  // 4. Tampered SQLite backup must be rejected without touching live DB
  const badBackupName = sqliteBackupInfo.name.replace(/-[0-9a-f]{64}\.sqlite$/, '-' + '0'.repeat(64) + '.sqlite');
  writeFileSync(join(dataDir, 'backups', badBackupName), 'tampered');
  assert.throws(() => runRestore(badBackupName), /校验失败/);

  // 5. Restore valid SQLite backup -> backs up Post-Backup Room first, pauses all rooms/teams, rotates epoch, invalidates attempts, preserves local device permissions!
  const restoreOut = runRestore(sqliteBackupInfo.name);
  assert.match(restoreOut, /恢复前备份 state-\d{13}-[0-9a-f]{64}\.sqlite/);
  const priorBackupName = restoreOut.match(/恢复前备份 (state-\d{13}-[0-9a-f]{64}\.sqlite)/)[1];
  {
    // Verify prior backup actually contains Post-Backup Room (recoverable copy of newer data!)
    const priorDb = new DatabaseSync(join(dataDir, 'backups', priorBackupName));
    const hasPostBackup = priorDb.prepare('SELECT id FROM rooms WHERE id = ?').get(postBackupRoom.id);
    priorDb.close();
    assert.ok(hasPostBackup, 'Pre-restore backup must contain newer data for recovery');

    // Verify restored live DB state
    const liveDb = new DatabaseSync(join(dataDir, 'tynk.sqlite'));
    const epochAfterRestore = liveDb.prepare("SELECT value FROM workspace_meta WHERE key = 'workspace_epoch'").get().value;
    assert.notEqual(epochAfterRestore, epochBeforeRestore, 'Restore must rotate workspace_epoch');
    const rooms = liveDb.prepare('SELECT json FROM rooms').all().map((r) => JSON.parse(r.json));
    assert.ok(rooms.some((r) => r.id === newRoom.id));
    assert.ok(!rooms.some((r) => r.id === postBackupRoom.id));
    assert.ok(rooms.every((r) => r.paused === true), 'All restored rooms must be paused');
    const teams = liveDb.prepare('SELECT json FROM teams').all().map((r) => JSON.parse(r.json));
    assert.ok(teams.every((t) => t.paused === true), 'All restored teams must be paused');
    const activeAttempts = liveDb
      .prepare("SELECT COUNT(*) as c FROM task_attempts WHERE status IN ('queued','claimed','running','waiting_approval','needs_verification')")
      .get().c;
    assert.equal(activeAttempts, 0, 'Restore must invalidate active task attempts');
    const eventCount = liveDb.prepare('SELECT COUNT(*) as c FROM sync_events').get().c;
    assert.equal(eventCount, 0, 'Restore must invalidate old sync cursors/events');
    liveDb.close();
  }
  assert.equal(readFileSync(join(dataDir, 'team-workspaces.json'), 'utf8'), devicePerms, 'Local device permissions boundary must be preserved');
  console.log('PASS  A3 SQLite consistent backup restore (prior backup, pause, epoch rotation, attempt invalidation, local permissions preserved)');

  // 6. Restore legacy 2.5 pre-migrate JSON backup -> 3.0 restarts cleanly from it with all rooms paused!
  const legacyBackupName = readdirSync(join(dataDir, 'backups')).find((f) => f.startsWith('pre-migrate-') && f.endsWith('.json'));
  assert.ok(legacyBackupName, 'Pre-migrate 2.5 JSON backup should exist in data/backups/');
  runRestore(legacyBackupName);
  assert.equal(existsSync(join(dataDir, 'tynk.sqlite')), false);
  assert.ok(existsSync(join(dataDir, 'state.json')));

  const bootFromLegacy = await startLauncher();
  assert.equal(bootFromLegacy.build, 30001);
  const snapLegacy = await (await fetch(api + '/api/snapshot')).json();
  assert.ok(!snapLegacy.rooms.some((r) => r.id === newRoom.id));
  assert.ok(snapLegacy.rooms.every((r) => r.paused === true), 'Rooms restored from 2.5 JSON backup must start paused');
  await stopLauncher();
  console.log('PASS  A3 legacy 2.5 JSON backup restore into 3.0 runtime');
} finally {
  await stopLauncher();
  rmSync(temp, { recursive: true, force: true });
}

// Installed outside the versioned payload. Trust only the public key supplied at installation.
import {
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  copyFileSync,
  rmSync,
  realpathSync,
  lstatSync,
  linkSync,
  statSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID, verify } from 'node:crypto';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { execFileSync, fork, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
process.umask(0o077);
const root = dirname(fileURLToPath(import.meta.url));
const data = join(root, 'data'),
  releases = join(root, 'versions'),
  inbox = join(root, 'updates');
const current = join(root, 'current.json');
const port = Number(process.env.PORT || 4321);
for (const d of [data, releases, inbox]) mkdirSync(d, { recursive: true });
const realData = realpathSync(data);
const dataLockFile = join(realData, 'hub.lock.json');
const lock = join(root, 'running.pid');
const hubPidFile = join(root, 'hub.pid');
const keepRunningOnQuit = process.env.TYNK_KEEP_RUNNING_ON_QUIT === '1';

function readDataLock() {
  try {
    if (!existsSync(dataLockFile)) return null;
    const raw = JSON.parse(readFileSync(dataLockFile, 'utf8'));
    if (!raw || typeof raw.pid !== 'number') return null;
    return raw;
  } catch {
    return null;
  }
}

const reclaimLockDir = join(realData, '.hub.lock.reclaim');
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

function acquireMaintenanceLock() {
  const token = randomUUID();
  const tmpPath = join(realData, `.hub.lock.tmp.${process.pid}.${token}`);
  writeFileSync(
    tmpPath,
    JSON.stringify({ pid: process.pid, port, dataDir: realData, role: 'maintenance', startedAt: Date.now(), token }),
    { flag: 'wx', mode: 0o600, flush: true },
  );
  const makeRelease = () => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        const cur = readDataLock();
        if (cur?.pid === process.pid && cur?.token === token) rmSync(dataLockFile, { force: true });
      } catch {}
    };
    process.once('exit', release);
    return release;
  };
  try {
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        linkSync(tmpPath, dataLockFile);
        return makeRelease();
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const holder = readDataLock();
        if (holder && holder.pid !== process.pid && isPidAlive(holder.pid)) {
          throw Error(`数据目录正被运行中的服务占用（PID ${holder.pid}，端口 ${holder.port ?? '未知'}），请先停止后再操作。`);
        }
        let gotMutex = false;
        try {
          mkdirSync(reclaimLockDir, { mode: 0o700 });
          gotMutex = true;
        } catch (me) {
          if (me.code !== 'EEXIST') throw me;
          try {
            if (Date.now() - statSync(reclaimLockDir).mtimeMs > 5000) {
              rmSync(reclaimLockDir, { recursive: true, force: true });
            }
          } catch {}
          sleepSync(15);
          continue;
        }
        if (gotMutex) {
          try {
            const latest = readDataLock();
            if (latest && latest.pid !== process.pid && isPidAlive(latest.pid)) {
              throw Error(`数据目录正被运行中的服务占用（PID ${latest.pid}，端口 ${latest.port ?? '未知'}），请先停止后再操作。`);
            }
            rmSync(dataLockFile, { force: true });
            linkSync(tmpPath, dataLockFile);
            return makeRelease();
          } finally {
            try { rmSync(reclaimLockDir, { recursive: true, force: true }); } catch {}
          }
        }
      }
    }
    throw Error('无法获取数据目录独占锁');
  } finally {
    try { rmSync(tmpPath, { force: true }); } catch {}
  }
}

async function verifyHubIdentity(targetPort, expectedDataDir) {
  try {
    const res = await fetch(`http://127.0.0.1:${targetPort}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return { matched: false };
    const info = await res.json();
    if (info?.ok !== true || info?.service !== 'ai-roundtable-mcp-hub' || typeof info?.dataDir !== 'string') {
      return { matched: false };
    }
    const actualDir = existsSync(info.dataDir) ? realpathSync(info.dataDir) : info.dataDir;
    const expectedDir = existsSync(expectedDataDir) ? realpathSync(expectedDataDir) : expectedDataDir;
    return {
      matched: actualDir === expectedDir,
      pid: Number(info.pid) || undefined,
      dataDir: actualDir,
    };
  } catch {
    return { matched: false };
  }
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Explicit Full Stop (--stop): verifies service identity & dataDir before shutting down.
if (process.argv[2] === '--stop') {
  const activeLock = readDataLock();
  const candidatePorts = [...new Set([port, ...(activeLock?.port ? [Number(activeLock.port)] : [])])];
  let identity = { matched: false };
  let targetPort = port;
  for (const p of candidatePorts) {
    const check = await verifyHubIdentity(p, realData);
    if (check.matched) {
      identity = check;
      targetPort = p;
      break;
    }
  }
  if (!identity.matched) {
    console.log('未发现绑定当前数据目录的运行中 Tynk Hub，已跳过停止以保护其他服务。');
    process.exit(0);
  }
  const res = await fetch(`http://127.0.0.1:${targetPort}/api/system/shutdown`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dataDir: realData }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);
  if (!res?.ok) throw Error('无法安全停止当前 Tynk Hub（身份或数据目录校验未通过）');
  for (let i = 0; i < 60 && identity.pid && isPidAlive(identity.pid); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (existsSync(hubPidFile)) rmSync(hubPidFile, { force: true });
  console.log('Tynk Hub 已完全停止。');
  process.exit(0);
}

// Explicit lossless SQLite -> JSON downgrade export (--export-json, offline only).
if (process.argv[2] === '--export-json') {
  const releaseLock = acquireMaintenanceLock();
  try {
    const dbPath = join(realData, 'tynk.sqlite');
    if (!existsSync(dbPath)) throw Error('当前数据目录不存在 tynk.sqlite');
    const backupsDir = join(realData, 'backups');
    mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
    const preBackup = await backupSqliteFile(dbPath, backupsDir, 'pre-downgrade');
    const db = new DatabaseSync(dbPath);
    try {
      const check = db.prepare('PRAGMA quick_check').get();
      if (check?.quick_check !== 'ok') throw Error('SQLite 数据库完整性校验失败');
      const parseRows = (sql) => db.prepare(sql).all().map((r) => JSON.parse(r.json));
      const exported = {
        rooms: parseRows('SELECT json FROM rooms ORDER BY created_at ASC, rowid ASC').map((r) => ({ ...r, paused: true })),
        agents: parseRows('SELECT json FROM agents ORDER BY last_seen_at DESC, rowid ASC'),
        messages: parseRows('SELECT json FROM messages ORDER BY created_at ASC, rowid ASC'),
        tasks: parseRows('SELECT json FROM tasks ORDER BY created_at ASC, rowid ASC'),
        teams: parseRows('SELECT json FROM teams ORDER BY rowid ASC').map((t) => ({ ...t, paused: true })),
        artifacts: parseRows('SELECT json FROM artifacts ORDER BY updated_at DESC, rowid ASC'),
        resources: parseRows('SELECT json FROM resources ORDER BY created_at DESC, rowid ASC'),
        mapNodes: parseRows('SELECT json FROM map_nodes ORDER BY created_at ASC, rowid ASC'),
        mapEdges: parseRows('SELECT json FROM map_edges ORDER BY created_at ASC, rowid ASC'),
      };
      const tmpJson = join(realData, `state.json.export-${process.pid}-${randomUUID()}`);
      writeFileSync(tmpJson, JSON.stringify(exported, null, 2), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(tmpJson, join(realData, 'state.json'));
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    rmSync(dbPath + '-wal', { force: true });
    rmSync(dbPath + '-shm', { force: true });
    renameSync(dbPath, join(realData, `tynk.sqlite.downgraded-${Date.now()}`));
    rmSync(join(realData, 'state.json.migrated'), { force: true });
    console.log('已备份原 SQLite 至', preBackup.name, '并导出暂停态兼容 state.json。');
  } finally {
    releaseLock();
  }
  process.exit(0);
}

function lockInstance() {
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const pid = Number(readFileSync(lock));
    if (!Number.isSafeInteger(pid) || pid < 1) throw Error('启动锁无效');
    try {
      process.kill(pid, 0);
      console.error('Tynk 已经运行');
      process.exit(3);
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
    rmSync(lock);
    writeFileSync(lock, String(process.pid), { flag: 'wx' });
  }
  process.once('exit', () => {
    if (existsSync(lock) && Number(readFileSync(lock)) === process.pid) rmSync(lock);
  });
}
if (!Number.isInteger(port) || port < 1 || port > 65535)
  throw Error('Set PORT to 1–65535 / 请指定有效端口 1–65535');

// Check canonical dataDir exclusive lock BEFORE starting or spawning a second Hub (even on another port or symlink!).
if (process.argv[2] !== '--restore') {
  const activeLock = readDataLock();
  if (activeLock && activeLock.pid !== process.pid && isPidAlive(activeLock.pid)) {
    const targetPort = activeLock.port || port;
    if (process.env.TYNK_HEADLESS) {
      console.error(`Tynk 已经运行（数据目录被 PID ${activeLock.pid} / 端口 ${targetPort} 持有）`);
      process.exit(3);
    }
    const existingHub = await verifyHubIdentity(targetPort, realData);
    const savedRelease = existsSync(current) ? JSON.parse(readFileSync(current, 'utf8')) : null;
    if (existingHub.matched && savedRelease?.dir) {
      const app = join(releases, savedRelease.dir, 'Tynk.app');
      try {
        execFileSync('/usr/bin/open', [app, '--args', '-TynHubPort', String(targetPort)]);
      } catch {
        console.warn(`Open in browser / 请在浏览器打开 http://127.0.0.1:${targetPort}`);
      }
      process.exit(0);
    }
    console.error(`Tynk 已经运行（PID ${activeLock.pid}）`);
    process.exit(3);
  }
  const existingHub = await verifyHubIdentity(port, realData);
  if (existingHub.matched) {
    if (process.env.TYNK_HEADLESS) {
      console.error('Tynk 已经运行');
      process.exit(3);
    }
    const savedRelease = existsSync(current) ? JSON.parse(readFileSync(current, 'utf8')) : null;
    if (savedRelease?.dir) {
      const app = join(releases, savedRelease.dir, 'Tynk.app');
      try {
        execFileSync('/usr/bin/open', [app, '--args', '-TynHubPort', String(port)]);
      } catch {
        console.warn(`Open in browser / 请在浏览器打开 http://127.0.0.1:${port}`);
      }
      process.exit(0);
    }
  }
}
lockInstance();
const probe = createServer();
probe.listen(port, '127.0.0.1');
try {
  await once(probe, 'listening');
} catch (error) {
  if (error.code !== 'EADDRINUSE') throw error;
  console.error(
    `Port ${port} is in use. Check for a running Hub, or set PORT to a free port. / 端口 ${port} 已占用，请检查已有 Hub 或指定空闲 PORT。`,
  );
  process.exit(2);
}
await new Promise((resolve) => probe.close(resolve));
function removeSqliteWithSidecars(dbFile) {
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbFile + suffix, { force: true });
}

async function backupSqliteFile(sourceDbPath, destDir, prefix = 'state') {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const tmp = join(destDir, `.backup-${randomUUID()}.sqlite`);
  const db = new DatabaseSync(sourceDbPath);
  try {
    await sqliteBackup(db, tmp);
  } finally {
    db.close();
  }
  const bytes = readFileSync(tmp);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const name = `${prefix}-${Date.now()}-${digest}.sqlite`;
  const finalPath = join(destDir, name);
  renameSync(tmp, finalPath);
  return { name, path: finalPath, sha256: digest };
}

// Restore offline only, after acquiring canonical dataDir exclusive maintenance lock.
if (process.argv[2] === '--restore') {
  acquireMaintenanceLock();
  const name = process.argv[3] || '';
  const jsonMatch = /^(?:state|pre-migrate)-\d{13}-([0-9a-f]{64})\.json$/.exec(name);
  const sqliteMatch = /^(?:state|pre-downgrade)-\d{13}-([0-9a-f]{64})\.sqlite$/.exec(name);
  const expected = jsonMatch?.[1] || sqliteMatch?.[1];
  if (!expected) throw Error('请指定由 Tynk 生成的完整备份文件名（.sqlite 或 .json）');
  const file = join(data, 'backups', name);
  if (!existsSync(file) || !lstatSync(file).isFile()) throw Error('无效的备份文件');
  const bytes = readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== expected)
    throw Error('备份校验失败，保留当前项目。');

  const backupsDir = join(data, 'backups');
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const liveSqlite = join(data, 'tynk.sqlite');
  const liveJson = join(data, 'state.json');

  if (sqliteMatch) {
    // Validate and sanitize a temporary copy of the SQLite backup before touching live files.
    const tmpDb = join(data, `tynk.sqlite.restore-${process.pid}-${randomUUID()}`);
    writeFileSync(tmpDb, bytes, { flag: 'wx', mode: 0o600, flush: true });
    let db;
    try {
      db = new DatabaseSync(tmpDb);
      const check = db.prepare('PRAGMA quick_check').get();
      if (check?.quick_check !== 'ok') throw Error('SQLite 备份完整性校验失败');
      const schemaRow = db.prepare("SELECT value FROM workspace_meta WHERE key = 'schema_version'").get();
      if (!schemaRow?.value || !String(schemaRow.value).startsWith('3.')) {
        throw Error('备份版本不受支持');
      }
      const roomRows = db.prepare('SELECT id, json FROM rooms').all();
      if (!roomRows.length) throw Error('备份中没有任何项目');

      // Pause all rooms & teams, invalidate old task attempts, and rotate workspace epoch & cursors.
      db.exec('BEGIN IMMEDIATE');
      try {
        const updRoom = db.prepare('UPDATE rooms SET json = ? WHERE id = ?');
        for (const row of roomRows) {
          const room = JSON.parse(row.json);
          room.paused = true;
          updRoom.run(JSON.stringify(room), row.id);
        }
        const teamRows = db.prepare('SELECT id, json FROM teams').all();
        const updTeam = db.prepare('UPDATE teams SET json = ? WHERE id = ?');
        for (const row of teamRows) {
          const team = JSON.parse(row.json);
          team.paused = true;
          updTeam.run(JSON.stringify(team), row.id);
        }
        const now = Date.now();
        db.prepare(
          `UPDATE task_attempts
           SET status = 'cancelled',
               error_reason = 'Invalidated by backup restore',
               updated_at = ?,
               finished_at = ?
           WHERE status IN ('queued', 'claimed', 'running', 'waiting_approval', 'needs_verification')`,
        ).run(now, now);
        db.exec('DELETE FROM sync_events');
        db.exec('DELETE FROM sync_scopes');
        db.exec('DELETE FROM command_receipts');
        db.prepare('INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)').run(
          'workspace_epoch',
          `ep_${randomUUID()}`,
        );
        db.prepare('INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)').run('commit_seq', '0');
        db.prepare('INSERT OR REPLACE INTO workspace_meta (key, value) VALUES (?, ?)').run(
          'epoch_reason',
          `restored:${name}`,
        );
        db.prepare('INSERT OR IGNORE INTO sync_scopes (scope, last_seq, min_retained_seq) VALUES (?, 0, 1)').run('owner');
        db.prepare('INSERT OR IGNORE INTO sync_scopes (scope, last_seq, min_retained_seq) VALUES (?, 0, 1)').run('public');
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch {}
        throw err;
      }
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      db.close();
      db = undefined;
      rmSync(tmpDb + '-wal', { force: true });
      rmSync(tmpDb + '-shm', { force: true });
    } catch (err) {
      try { db?.close(); } catch {}
      removeSqliteWithSidecars(tmpDb);
      throw err;
    }

    // Back up current live state before swapping.
    if (existsSync(liveSqlite)) {
      const prior = await backupSqliteFile(liveSqlite, backupsDir, 'state');
      console.log('恢复前备份', prior.name);
    }
    if (existsSync(liveJson)) {
      const previous = readFileSync(liveJson);
      const digest = createHash('sha256').update(previous).digest('hex');
      const prior = 'state-' + Date.now() + '-' + digest + '.json';
      writeFileSync(join(backupsDir, prior), previous, { flag: 'wx', mode: 0o600, flush: true });
      console.log('恢复前备份', prior);
      rmSync(liveJson, { force: true });
    }
    removeSqliteWithSidecars(liveSqlite);
    renameSync(tmpDb, liveSqlite);
    console.log('已恢复 SQLite 备份，所有项目暂时暂停，旧游标与执行凭据已失效。请重启 Tynk，核对后再恢复执行。');
    process.exit(0);
  }

  // Legacy JSON backup restore path (compatible with both 2.5 and 3.0).
  const saved = JSON.parse(bytes.toString('utf8'));
  if (
    !saved.rooms?.length ||
    ![
      'rooms',
      'agents',
      'teams',
      'messages',
      'tasks',
      'resources',
      'artifacts',
      'mapNodes',
      'mapEdges',
    ].every((key) => Array.isArray(saved[key]))
  )
    throw Error('备份结构无效');
  // Never launch restored assignments or run old automation without user review.
  for (const room of saved.rooms) room.paused = true;
  for (const team of saved.teams) team.paused = true;
  if (existsSync(liveSqlite)) {
    const prior = await backupSqliteFile(liveSqlite, backupsDir, 'state');
    console.log('恢复前备份', prior.name);
    removeSqliteWithSidecars(liveSqlite);
    rmSync(liveJson + '.migrated', { force: true });
  }
  if (existsSync(liveJson)) {
    const previous = readFileSync(liveJson);
    const digest = createHash('sha256').update(previous).digest('hex');
    const prior = 'state-' + Date.now() + '-' + digest + '.json';
    writeFileSync(join(backupsDir, prior), previous, { flag: 'wx', mode: 0o600, flush: true });
    console.log('恢复前备份', prior);
  }
  const tmp = liveJson + '.restore-' + process.pid;
  writeFileSync(tmp, JSON.stringify(saved, null, 2), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(tmp, liveJson);
  console.log('已恢复，所有项目暂时暂停。请重启 Tynk，核对后再恢复执行。');
  process.exit(0);
}
function record(state) {
  writeFileSync(current + '.tmp', JSON.stringify(state));
  renameSync(current + '.tmp', current);
}
const state = existsSync(current) ? JSON.parse(readFileSync(current, 'utf8')) : { build: 0 };
const feed = process.env.TYNK_UPDATE_URL;
async function download(name, limit) {
  if (!feed) return readFileSync(join(inbox, name));
  const url = new URL(name, feed.endsWith('/') ? feed : feed + '/');
  if (url.protocol !== 'https:') throw Error('更新地址须使用 HTTPS');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw Error('无法读取更新');
  let length = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    if ((length += chunk.length) > limit) throw Error('更新文件过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function prepare() {
  if (!feed && !existsSync(join(inbox, 'release.json'))) return;
  const { build, sha256, signature, arch } = JSON.parse(
    (await download('release.json', 4096)).toString(),
  );
  if (
    !Number.isSafeInteger(build) ||
    build < 1 ||
    arch !== process.arch ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    throw Error('更新清单无效或架构不匹配');
  const signed = Buffer.from(JSON.stringify({ build, sha256, arch }));
  if (!verify(null, signed, readFileSync(join(root, 'public.pem')), Buffer.from(signature, 'base64')))
    throw Error('更新签名无效');
  if (build <= state.build || build === state.rejected) return;
  const bytes = await download('tynk-' + build + '.tgz', 128 * 1024 * 1024);
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw Error('更新校验失败');
  const dir = mkdtempSync(join(releases, build + '-'));
  try {
    execFileSync('/usr/bin/tar', ['-xzf', '-', '-C', dir], { input: bytes });
    for (const file of [
      'server/dist/index.js',
      'web/dist/index.html',
      'v2/hub-core/engine.js',
      'Tynk.app/Contents/MacOS/AIRoundtable',
    ]) {
      if (!realpathSync(join(dir, file)).startsWith(dir + '/')) throw Error('组件路径无效');
    }
    symlinkSync('../../data', join(dir, 'data'), 'dir');
    const sqliteFile = join(data, 'tynk.sqlite');
    if (existsSync(sqliteFile)) {
      const db = new DatabaseSync(sqliteFile);
      try {
        await sqliteBackup(db, join(data, 'before-' + build + '.sqlite'));
      } finally {
        db.close();
      }
    }
    const file = join(data, 'state.json');
    if (existsSync(file)) copyFileSync(file, join(data, 'before-' + build + '.json'));
    return { build, dir: dir.slice(releases.length + 1) };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
let candidate;
try {
  candidate = await prepare();
} catch (e) {
  if (!state.build) throw e;
  console.warn('跳过更新', e.message);
}
let child;
async function start(release) {
  if (!release.dir) throw Error('没有可启动的版本，请检查更新包。');
  const cwd = join(releases, release.dir, 'server');
  const allowDetach = keepRunningOnQuit || process.env.TYNK_FOLLOW_APP === '1';
  child = fork(join(cwd, 'dist/index.js'), [], {
    cwd,
    detached: allowDetach,
    stdio: allowDetach ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'inherit',
    env: {
      ...process.env,
      PORT: String(port),
      TYNK_LISTEN: '127.0.0.1',
      TYNK_RELEASE_BUILD: String(release.build),
      TYNK_REJECTED_BUILD: release.rejected ? String(release.rejected) : '',
      TYNK_KEEP_RUNNING: keepRunningOnQuit ? '1' : '0',
    },
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.once('exit', (code) => {
      clearTimeout(timeout);
      const err = Error('服务未能启动');
      err.exitCode = code;
      reject(err);
    });
    child.once('error', reject);
    child.on('message', (msg) => {
      if (msg.type === 'tynk-ready' && msg.port === port) {
        clearTimeout(timeout);
        resolve();
      }
    });
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child?.kill('SIGTERM'));
let release = candidate || state;
try {
  await start(release);
} catch (e) {
  if (e?.exitCode === 3) {
    console.error('Tynk 已经运行（同一数据目录已有运行中实例）');
    process.exit(3);
  }
  if (candidate) {
    const sqliteSnapshot = join(data, 'tynk.sqlite');
    const sqliteBackupFile = join(data, 'before-' + candidate.build + '.sqlite');
    const jsonSnapshot = join(data, 'state.json');
    const jsonBackupFile = join(data, 'before-' + candidate.build + '.json');
    if (existsSync(sqliteBackupFile)) {
      if (existsSync(sqliteSnapshot)) {
        try {
          const fdb = new DatabaseSync(sqliteSnapshot);
          try {
            await sqliteBackup(fdb, join(data, 'failed-' + candidate.dir + '.sqlite'));
          } finally {
            fdb.close();
          }
        } catch {
          copyFileSync(sqliteSnapshot, join(data, 'failed-' + candidate.dir + '.sqlite'));
        }
      }
      removeSqliteWithSidecars(sqliteSnapshot);
      copyFileSync(sqliteBackupFile, sqliteSnapshot + '.restoring');
      renameSync(sqliteSnapshot + '.restoring', sqliteSnapshot);
    } else if (existsSync(jsonBackupFile)) {
      // A 2.5 -> 3.0 migration may have written tynk.sqlite or renamed state.json before failing readiness.
      if (existsSync(sqliteSnapshot)) {
        copyFileSync(sqliteSnapshot, join(data, 'failed-' + candidate.dir + '.sqlite'));
        removeSqliteWithSidecars(sqliteSnapshot);
      }
      if (existsSync(jsonSnapshot)) copyFileSync(jsonSnapshot, join(data, 'failed-' + candidate.dir + '.json'));
      rmSync(jsonSnapshot + '.migrated', { force: true });
      copyFileSync(jsonBackupFile, jsonSnapshot + '.restoring');
      renameSync(jsonSnapshot + '.restoring', jsonSnapshot);
    }
  }
  if (!candidate || !state.build) throw e;
  console.warn('更新启动失败，切回上次版本');
  release = { ...state, rejected: candidate.build };
  await start(release);
}
record(release);
if (child?.pid) {
  try {
    writeFileSync(hubPidFile, String(child.pid), { mode: 0o600 });
  } catch {}
}
console.log('Tynk 已就绪 · 构建', release.build);
async function shouldKeepRunningNow() {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1200) });
    if (res.ok) {
      const info = await res.json();
      if (info?.service === 'ai-roundtable-mcp-hub' && typeof info.keepRunningOnQuit === 'boolean') {
        return info.keepRunningOnQuit;
      }
    }
  } catch {
    // Hub may already be stopped (e.g., via Stop Hub & Quit)
    return false;
  }
  if (process.platform === 'darwin' && process.env.TYNK_FOLLOW_APP === '1') {
    try {
      const val = execFileSync('/usr/bin/defaults', ['read', 'com.roundtable.desktop', 'TynkKeepRunningOnQuit'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return val === '1' || val.toLowerCase() === 'true';
    } catch {
      // fall through
    }
  }
  return keepRunningOnQuit;
}
let viewer;
if (!process.env.TYNK_HEADLESS) {
  const app = join(releases, release.dir, 'Tynk.app');
  const args = [app, '--args', '-TynHubPort', String(port)];
  if (process.env.TYNK_FOLLOW_APP === '1') {
    // Wait only for the instance started by this launcher. Closing its window keeps
    // the menu bar alive. Quit honors the live keep-running preference toggled in the UI.
    viewer = spawn('/usr/bin/open', ['-n', '-W', ...args], { stdio: 'ignore' });
    viewer.once('error', async () => {
      process.exitCode = 1;
      if (!(await shouldKeepRunningNow())) child.kill('SIGTERM');
    });
    viewer.once('exit', async (code) => {
      if (code) process.exitCode = 1;
      if (await shouldKeepRunningNow()) {
        child.disconnect?.();
        child.unref();
        process.exit(0);
      } else {
        child.kill('SIGTERM');
      }
    });
  } else {
    try {
      execFileSync('/usr/bin/open', [...(port === 4321 ? [] : ['-n']), ...args]);
    } catch {
      console.warn(`Open in browser / 请在浏览器打开 http://127.0.0.1:${port}`);
    }
  }
}
if (keepRunningOnQuit && process.env.TYNK_HEADLESS) {
  child.disconnect?.();
  child.unref();
  process.exit(0);
}
child.once('exit', (code, signal) => {
  if (existsSync(hubPidFile)) rmSync(hubPidFile, { force: true });
  if (viewer?.exitCode === null) viewer.kill();
  process.exitCode ||= code ?? (signal === 'SIGTERM' ? 0 : 1);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const root = process.cwd();
const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-r2-6-'));

try {
  const installDir = path.join(tmp, 'install');
  const dataDir = path.join(installDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts', 'tynk-launch.mjs'), path.join(installDir, 'tynk-launch.mjs'));

  // 1. Seed a real SQLite workspace
  const seedScript = `
    import { WorkspaceStore } from ${JSON.stringify(path.join(root, 'server', 'src', 'store.ts'))};
    const store = new WorkspaceStore({ dataDir: process.env.TYNK_DATA_DIR });
    const room = store.listRooms()[0];
    store.sendMessage({
      roomId: room.id,
      senderName: 'Human',
      senderType: 'human',
      content: 'PRE_DOWNGRADE_DATA_42',
    });
    store.close();
  `;
  execFileSync(tsxBin, ['-e', seedScript], {
    cwd: root,
    env: { ...process.env, TYNK_DATA_DIR: dataDir, TYNK_STORAGE_ENGINE: 'sqlite' },
    encoding: 'utf8',
  });

  // 2. Run --export-json (generates data/backups/pre-downgrade-<ts>-<sha256>.sqlite)
  execFileSync(process.execPath, [path.join(installDir, 'tynk-launch.mjs'), '--export-json'], {
    cwd: installDir,
    env: { ...process.env, PORT: '4899' },
    encoding: 'utf8',
  });

  const backups = fs.readdirSync(path.join(dataDir, 'backups'));
  const preDowngrade = backups.find((f) => f.startsWith('pre-downgrade-') && f.endsWith('.sqlite'));
  assert.ok(preDowngrade, `Expected pre-downgrade-*.sqlite in backups, found: ${backups.join(', ')}`);

  // 3. Restore that exact pre-downgrade backup using standard --restore command!
  execFileSync(process.execPath, [path.join(installDir, 'tynk-launch.mjs'), '--restore', preDowngrade], {
    cwd: installDir,
    env: { ...process.env, PORT: '4899' },
    encoding: 'utf8',
  });

  // 4. Verify tynk.sqlite is restored with PRE_DOWNGRADE_DATA_42 and rooms paused
  const db = new DatabaseSync(path.join(dataDir, 'tynk.sqlite'));
  try {
    const msgs = db.prepare('SELECT json FROM messages').all().map((r) => JSON.parse(r.json));
    const rooms = db.prepare('SELECT json FROM rooms').all().map((r) => JSON.parse(r.json));
    assert.equal(msgs.some((m) => m.content === 'PRE_DOWNGRADE_DATA_42'), true, 'Restored DB missing PRE_DOWNGRADE_DATA_42');
    assert.equal(rooms.every((r) => r.paused === true), true, 'Restored rooms must start paused');
  } finally {
    db.close();
  }

  console.log('PASS  R2-6 standard --restore directly restores pre-downgrade-*.sqlite backup safely');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

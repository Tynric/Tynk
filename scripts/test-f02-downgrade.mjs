// F02 Regression & Verification Test:
// 1. JSON mode creates ORIGINAL room, message, same-name seat whispers, child thread, archive -> close.
// 2. SQLite mode opens -> migrates -> adds AFTER_SQLITE message -> close.
// 3. Direct switch to JSON mode MUST THROW (never silently create empty workspace or load stale JSON).
// 4. Explicit safe downgrade (exportSqliteToJsonDowngrade) backs up SQLite first, exports verified state.json
//    with paused rooms/teams, moves tynk.sqlite aside cleanly, preserving AFTER_SQLITE + all 2.5/3.0 data.
// 5. Re-opening in JSON mode sees all data paused; re-upgrading to SQLite preserves everything losslessly.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'tsx/esm/api';

const unregister = register();
const dir = mkdtempSync(join(tmpdir(), 'tynk-f02-downgrade-'));
const dataDir = join(dir, 'data');

try {
  const { WorkspaceStore } = await import('../server/src/store.ts');
  const { exportSqliteToJsonDowngrade } = await import('../server/src/storage/sqlite-storage.ts');

  let origRoomId;
  let childRoomId;
  let preMsgId;
  let whisperMsgId;
  let postMsgId;
  let seat1Id;
  let archiveResId;

  // Step 1: Create state in legacy JSON mode
  {
    const jsonStore = new WorkspaceStore({ dataDir, storageEngine: 'json' });
    const orig = jsonStore.createRoom({ name: 'ORIGINAL' });
    origRoomId = orig.id;
    const s1 = jsonStore.registerAgent({ roomId: origRoomId, name: 'Codex', clientType: 'codex' });
    seat1Id = s1.id;
    const preMsg = jsonStore.sendMessage({
      roomId: origRoomId,
      senderName: 'Human',
      senderType: 'human',
      content: 'msg-before-migrate',
    });
    preMsgId = preMsg.id;
    const archMsg = jsonStore.sendMessage({
      roomId: origRoomId,
      senderName: 'Human',
      senderType: 'human',
      content: 'msg-to-archive',
    });
    const cleared = jsonStore.clearRoomMessages(origRoomId, true, archMsg.seq);
    archiveResId = cleared.archivedResourceId;
    const pubAgain = jsonStore.sendMessage({
      roomId: origRoomId,
      senderName: 'Human',
      senderType: 'human',
      content: 'msg-before-migrate-live',
    });
    preMsgId = pubAgain.id;
    const dm = jsonStore.sendMessage({
      roomId: origRoomId,
      senderName: 'Human',
      senderType: 'human',
      content: 'private-whisper-before-migrate',
      whisperTo: s1.name,
      whisperSeatId: s1.id,
    });
    whisperMsgId = dm.id;
    const child = jsonStore.threadAction(origRoomId, { op: 'create', name: 'Child Branch', kind: 'thread', members: ['Codex'] });
    childRoomId = child.roomId;
    jsonStore.close();
  }

  // Step 2: Open in SQLite mode -> migrate -> add a new post-migration message
  {
    const sqliteStore = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
    assert.ok(sqliteStore.getRoom(origRoomId), 'ORIGINAL room must survive migration');
    assert.ok(sqliteStore.getSnapshot().messages.some((m) => m.id === preMsgId));
    assert.equal(sqliteStore.getSnapshot().messages.find((m) => m.id === whisperMsgId)?.whisperSeatId, seat1Id);
    const postMsg = sqliteStore.sendMessage({
      roomId: origRoomId,
      senderName: 'Human',
      senderType: 'human',
      content: 'msg-after-sqlite-migration',
    });
    postMsgId = postMsg.id;
    sqliteStore.close();
  }

  // Step 3: Direct switch to JSON without explicit downgrade MUST THROW (never silently create empty workspace!)
  assert.throws(
    () => new WorkspaceStore({ dataDir, storageEngine: 'json' }),
    /SQLite|迁移|降级|export-json/i,
    'Switching directly to JSON when tynk.sqlite / migration marker exists must be blocked',
  );

  // Step 4: Explicit lossless downgrade exports verified state.json + backs up SQLite first
  const downgrade = await exportSqliteToJsonDowngrade(dataDir);
  assert.ok(existsSync(downgrade.preDowngradeBackupPath), 'Pre-downgrade SQLite backup must exist');
  assert.ok(existsSync(downgrade.jsonPath), 'Exported state.json must exist');
  assert.equal(existsSync(join(dataDir, 'tynk.sqlite')), false, 'Active tynk.sqlite moved aside cleanly');
  const bdb = new DatabaseSync(downgrade.preDowngradeBackupPath);
  try {
    const hasPost = bdb.prepare('SELECT id FROM messages WHERE id = ?').get(postMsgId);
    assert.ok(hasPost, 'Pre-downgrade SQLite backup must retain post-migration message');
  } finally {
    bdb.close();
  }

  // Step 5: Open downgraded workspace in JSON mode -> ALL data preserved & paused!
  {
    const downgradedJson = new WorkspaceStore({ dataDir, storageEngine: 'json' });
    const snap = downgradedJson.getSnapshot();
    assert.equal(downgradedJson.getRoom(origRoomId)?.name, 'ORIGINAL');
    assert.equal(downgradedJson.getRoom(childRoomId)?.thread?.parentId, origRoomId);
    assert.ok(snap.rooms.every((r) => r.paused === true), 'Downgraded rooms must start paused so no tasks auto-rerun');
    assert.ok(snap.messages.some((m) => m.id === preMsgId));
    assert.ok(snap.messages.some((m) => m.id === postMsgId), 'Post-migration message must be preserved in JSON downgrade');
    assert.equal(snap.messages.find((m) => m.id === whisperMsgId)?.whisperSeatId, seat1Id);
    assert.equal(snap.resources.find((r) => r.id === archiveResId)?.archiveCount, 2);
    downgradedJson.close();
  }

  // Step 6: Re-upgrade back to SQLite -> lossless round-trip!
  {
    const reUpgraded = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
    const snap = reUpgraded.getSnapshot();
    assert.equal(reUpgraded.getRoom(origRoomId)?.name, 'ORIGINAL');
    assert.ok(snap.messages.some((m) => m.id === postMsgId));
    assert.equal(snap.messages.find((m) => m.id === whisperMsgId)?.whisperSeatId, seat1Id);
    assert.equal(snap.resources.find((r) => r.id === archiveResId)?.archiveCount, 2);
    assert.ok(readdirSync(join(dataDir, 'backups')).some((f) => f.startsWith('pre-downgrade-')));
    reUpgraded.close();
  }

  console.log('PASS  F02 direct JSON switch blocked, explicit lossless downgrade + backup + re-upgrade verified');
} finally {
  rmSync(dir, { recursive: true, force: true });
  unregister();
}

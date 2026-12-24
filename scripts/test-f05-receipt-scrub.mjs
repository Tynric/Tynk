import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-f05-'));

try {
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');
  const script = `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import { DatabaseSync } from 'node:sqlite';
    import { WorkspaceStore } from ${JSON.stringify(path.join(root, 'server', 'src', 'store.ts'))};

    const dataDir = process.env.TYNK_DATA_DIR;
    const store = new WorkspaceStore({ dataDir });
    const room1 = store.listRooms()[0];
    const room2 = store.createRoom({ name: 'RoomTwo' });

    const secret1 = 'SECRET_PUBLIC_BODY_ALPHA_98765';
    const secret1Edited = 'SECRET_EDITED_BODY_BETA_54321';
    const secret2 = 'SECRET_ROOM2_BODY_GAMMA_11223';
    const legacySecret = 'SECRET_LEGACY_RECEIPT_DELTA_77889';

    // 1. Send with commandId, then edit with commandId
    let wakeCount = 0;
    store.on('update', (evt) => { if (evt.event === 'message_created') wakeCount++; });

    const msg1 = store.sendMessage({
      roomId: room1.id,
      senderName: 'Human',
      senderType: 'human',
      content: secret1,
      commandId: 'cmd-send-1',
    });
    assert.equal(wakeCount, 1);

    store.editMessage(msg1.id, secret1Edited, 'cmd-edit-1');

    // Also send a message in room2 with commandId (to test deleteRoom)
    const msg2 = store.sendMessage({
      roomId: room2.id,
      senderName: 'Human',
      senderType: 'human',
      content: secret2,
      commandId: 'cmd-send-room2',
    });
    assert.equal(wakeCount, 2);

    // Simulate a legacy command_receipt row created before room_id/object_id columns existed
    // (inserted via raw SQL directly on the db)
    const legacyMsg = store.sendMessage({
      roomId: room1.id,
      senderName: 'Human',
      senderType: 'human',
      content: legacySecret,
      commandId: 'cmd-legacy-1',
    });
    const dbDirect = new DatabaseSync(path.join(dataDir, 'tynk.sqlite'));
    try {
      const cols = dbDirect.prepare('PRAGMA table_info(command_receipts)').all().map((c) => c.name);
      if (cols.includes('room_id') && cols.includes('object_id')) {
        dbDirect.prepare('UPDATE command_receipts SET room_id = NULL, object_id = NULL WHERE command_id = ?').run('cmd-legacy-1');
      }
    } finally {
      dbDirect.close();
    }

    // 2. Clear room1 messages (permanent clear, archive=false) and delete room2
    store.clearRoomMessages(room1.id, false);
    store.deleteRoom(room2.id);

    // 3. Verify SQLite tables (command_receipts, sync_events, messages) contain ZERO deleted bodies
    const checkDb = new DatabaseSync(path.join(dataDir, 'tynk.sqlite'));
    try {
      const receipts = checkDb.prepare('SELECT command_id, result_json FROM command_receipts').all();
      const events = checkDb.prepare('SELECT payload_json FROM sync_events').all();
      const messages = checkDb.prepare('SELECT json FROM messages').all();
      const allText = [
        ...receipts.map((r) => String(r.result_json)),
        ...events.map((e) => String(e.payload_json)),
        ...messages.map((m) => String(m.json)),
      ].join('\\n');

      for (const forbidden of [secret1, secret1Edited, secret2, legacySecret]) {
        assert.ok(
          !allText.includes(forbidden),
          'Deleted message body leaked in SQLite tables: ' + forbidden,
        );
      }
    } finally {
      checkDb.close();
    }

    // 4. Retrying old commandIds must NOT return deleted text, must NOT recreate messages, and must NOT wake agents
    const wakeBeforeRetry = wakeCount;
    const msgCountBeforeRetry = store.listRoomMessages(room1.id).length;

    const retrySend = store.sendMessage({
      roomId: room1.id,
      senderName: 'Human',
      senderType: 'human',
      content: secret1,
      commandId: 'cmd-send-1',
    });
    assert.ok(!JSON.stringify(retrySend).includes(secret1), 'Retry of cleared send command leaked deleted content');
    assert.equal(retrySend.redacted, true, 'Retry of cleared send command should indicate redacted');
    assert.equal(retrySend.deleted, true, 'Retry of cleared send command should indicate deleted');
    assert.equal(wakeCount, wakeBeforeRetry, 'Retry of cleared command must NOT wake agents');
    assert.equal(store.listRoomMessages(room1.id).length, msgCountBeforeRetry, 'Retry of cleared command must NOT recreate message');

    const retryEdit = store.editMessage(msg1.id, secret1Edited, 'cmd-edit-1');
    assert.ok(!JSON.stringify(retryEdit).includes(secret1Edited), 'Retry of cleared edit command leaked deleted content');
    assert.equal(retryEdit.redacted, true, 'Retry of cleared edit command should indicate redacted');

    // Conflicting payload with same commandId must still throw CommandConflictError
    let conflictThrown = false;
    try {
      store.sendMessage({
        roomId: room1.id,
        senderName: 'Human',
        senderType: 'human',
        content: 'DIFFERENT_PAYLOAD',
        commandId: 'cmd-send-1',
      });
    } catch (err) {
      conflictThrown = err?.name === 'CommandConflictError' || err?.code === 'COMMAND_CONFLICT';
    }
    assert.equal(conflictThrown, true, 'Reusing scrubbed commandId with different payload must still conflict');

    store.close();
    console.log('PASS  F05 command_receipts scrubbed on clear/delete (including legacy rows) with safe idempotent retries');
  `;

  const out = execFileSync(tsxBin, ['-e', script], {
    cwd: root,
    env: { ...process.env, TYNK_DATA_DIR: dataDir, TYNK_STORAGE_ENGINE: 'sqlite' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  process.stdout.write(out);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

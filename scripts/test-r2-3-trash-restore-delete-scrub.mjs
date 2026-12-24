import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const root = process.cwd();
const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-r2-3-'));

try {
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const script = `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    import { DatabaseSync } from 'node:sqlite';
    import { WorkspaceStore } from ${JSON.stringify(path.join(root, 'server', 'src', 'store.ts'))};

    const dataDir = process.env.TYNK_DATA_DIR;
    const store = new WorkspaceStore({ dataDir });
    const room = store.listRooms()[0];
    const SECRET_BODY = 'TRASH_RESTORE_THEN_PURGE_SECRET_889900';

    // 1. Send message
    store.sendMessage({
      roomId: room.id,
      senderName: 'Human',
      senderType: 'human',
      content: SECRET_BODY,
      commandId: 'cmd-r2-3-send',
    });

    // 2. Move to trash
    store.clearRoomMessages(room.id, 'trash');
    const batches = store.listMessageTrash();
    assert.equal(batches.length, 1);

    // 3. Restore from trash
    store.restoreMessageTrash(batches[0].id);
    assert.equal(store.listRoomMessages(room.id).some((m) => m.content === SECRET_BODY), true);

    // 4. Permanently delete (archive = false)
    store.clearRoomMessages(room.id, false);
    assert.equal(store.listRoomMessages(room.id).length, 0);

    // 5. Inspect EVERY table in tynk.sqlite -> ZERO trace of SECRET_BODY!
    const db = new DatabaseSync(path.join(dataDir, 'tynk.sqlite'));
    try {
      const syncRows = db.prepare('SELECT event_type, object_id, payload_json FROM sync_events').all();
      const receiptRows = db.prepare('SELECT command_id, result_json FROM command_receipts').all();
      const msgRows = db.prepare('SELECT json FROM messages').all();
      for (const row of syncRows) {
        assert.ok(
          !String(row.payload_json).includes(SECRET_BODY),
          'SECRET_BODY leaked in sync_events (' + row.event_type + ', object_id=' + row.object_id + ')',
        );
      }
      for (const row of receiptRows) {
        assert.ok(
          !String(row.result_json).includes(SECRET_BODY),
          'SECRET_BODY leaked in command_receipts (' + row.command_id + ')',
        );
      }
      for (const row of msgRows) {
        assert.ok(!String(row.json).includes(SECRET_BODY), 'SECRET_BODY leaked in messages');
      }
    } finally {
      db.close();
    }

    store.close();
    console.log('PASS  R2-3 restored-then-deleted message body completely scrubbed from sync_events & command_receipts');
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

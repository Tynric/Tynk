import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { register } from 'tsx/esm/api';

// No server, agents, real state or external requests. Each Hono call uses an
// in-memory request with a simulated local or forwarded connection.
const cwd = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'tynk-trash-'));
mkdirSync(join(dir, 'server'));
process.chdir(join(dir, 'server'));
const unregister = register();
const stores = [];
try {
  const { WorkspaceStore, workspaceStore: store } = await import('../server/src/store.ts');
  stores.push(store);
  const { registerMessageTrash } = await import('../server/src/message-trash-api.ts');
  const { trashFile } = await import('../server/src/message-trash.ts');
  const { listProjectFiles, readProjectFile, writeProjectFile } = await import('../server/src/workspace-fs.ts');
  const makeApi = (workspace) => {
    const app = new Hono();
    registerMessageTrash(app, workspace);
    return async (body, expected = 200, headers = {}) => {
      const response = await app.request('http://localhost/api/message-trash', {
        method: 'POST',
        headers: { 'content-type': 'application/json', host: 'localhost', ...headers },
        body: JSON.stringify(body),
      }, { incoming: { socket: { remoteAddress: '127.0.0.1' } } });
      assert.equal(response.status, expected);
      return response.json();
    };
  };

  const api = makeApi(store);
  const roomId = 'room-main';
  const seat = store.registerAgent({ roomId, name: 'Fixture', clientType: 'custom' });
  const send = (content, extra = {}) =>
    store.sendMessage({ senderType: 'human', senderName: 'Owner', content, roomId, ...extra });
  const dm = send('private-only', { whisperTo: seat.name, whisperSeatId: seat.id });
  send('private-legacy-reply', { replyToId: dm.id, senderType: 'system', senderName: 'System' });
  const first = send('public-moved @Fixture');
  store.setDelivery(first, seat, 'queued');
  const second = send('public-followup', { replyToId: first.id });
  store.updateRoom(roomId, { compact: { seq: first.seq, text: 'old-summary' } });
  const move = { op: 'move', roomId, expectedSeq: second.seq, expectedCount: 2 };
  const list = { op: 'list' };
  await api(list, 403, { 'x-forwarded-for': '192.0.2.1' });
  await api(move, 403, { origin: 'https://example.invalid' });
  await api(move, 415, { 'content-type': 'text/plain' });
  await api({ ...move, expectedSeq: undefined }, 400);
  await api({ ...move, expectedSeq: 0 }, 409);
  await api({ ...move, expectedCount: 1 }, 409);
  assert.equal(store.getSnapshot().messages.length, 4);
  assert.ok(!existsSync(trashFile));
  const result = await api(move);
  assert.equal(result.clearedCount, 2);
  assert.equal(result.retainedCount, 2);
  assert.equal(store.getRoom(roomId).compact, undefined);
  assert.equal(store.listResources(roomId).length, 0);
  const stored = readFileSync(trashFile, 'utf8');
  assert.equal(statSync(trashFile).mode & 0o777, 0o600);
  assert.match(stored, /public-moved/);
  assert.doesNotMatch(stored, /private-|delivery/);
  assert.doesNotMatch(JSON.stringify(store.getSnapshot()), /public-moved|public-followup/);
  if (existsSync(join(dir, 'data/state.json'))) {
    assert.doesNotMatch(readFileSync(join(dir, 'data/state.json'), 'utf8'), /public-moved/);
  } else {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dir, 'data/tynk.sqlite'));
    try {
      const msgs = db.prepare('SELECT json FROM messages').all().map((r) => r.json).join('\n');
      assert.doesNotMatch(msgs, /public-moved/);
    } finally {
      db.close();
    }
  }
  const summary = await api(list);
  assert.doesNotMatch(JSON.stringify(summary), /public-|private-/);
  const [item] = summary.items;
  assert.equal(item.count, 2);
  assert.equal(item.expiresAt - item.movedAt, 7 * 86400000);
  await api({ op: 'restore', id: item.id, roomId: 'another' }, 400);
  await api({ op: 'delete', id: item.id }, 403, { host: 'example.invalid' });

  // The default workspace contains the data directory. It is still private.
  symlinkSync(join(dir, 'data'), join(dir, 'alias'));
  symlinkSync(trashFile, join(dir, 'linked.json'));
  assert.throws(() => readProjectFile(roomId, 'data/message-trash.json'), /Private Hub data/);
  assert.throws(() => readProjectFile(roomId, 'linked.json'), /Private Hub data/);
  assert.throws(() => writeProjectFile(roomId, 'alias/backups/other.json', '{}'), /Private Hub data/);
  assert.throws(() => listProjectFiles(roomId, 'alias'), /Private Hub data/);
  assert.ok(listProjectFiles(roomId).files.every((f) => !['data','alias','linked.json'].includes(f.name)));
  writeProjectFile(roomId, 'ordinary/data/test.txt', 'ok');
  assert.equal(readProjectFile(roomId, 'ordinary/data/test.txt').content, 'ok');
  console.log('PASS  local JSON only, private data protection and public-only trash');

  const restarted = new WorkspaceStore();
  stores.push(restarted);
  const after = makeApi(restarted);
  assert.equal(restarted.getSnapshot().messages.length, 2);
  assert.deepEqual(await after(list), summary);
  const events = [];
  restarted.on('update', (e) => events.push(e.event));
  const restore = { op: 'restore', id: item.id };
  // A new installation may reuse room-main. Never restore into a different
  // project, and reconcile message numbers if the owner restored an older backup.
  const room = restarted.getRoom(roomId);
  const originalCreation = room.createdAt;
  room.createdAt++;
  assert.deepEqual((await after(list)).items, []);
  await after(restore, 500);
  room.createdAt = originalCreation;
  room.seqCounter = dm.seq;
  const flush = restarted.flushPending;
  restarted.flushPending = () => { throw Error('simulated disk failure'); };
  await after(restore, 500);
  restarted.flushPending = flush;
  assert.equal(room.seqCounter, dm.seq);
  assert.deepEqual(await after(list), summary);
  assert.equal(restarted.getSnapshot().messages.length, 2);
  assert.equal((await after(restore)).restoredCount, 2);
  assert.equal(room.seqCounter, second.seq);
  await after(restore, 404);
  assert.equal(events.includes('message_created'), false);
  assert.doesNotMatch(JSON.stringify(restarted.checkAgentInbox(seat.name, roomId)), /public-moved/);
  const restored = new WorkspaceStore();
  stores.push(restored);
  assert.deepEqual(restored.listRoomMessages(roomId).map((m) => m.id), [first.id, second.id]);
  assert.equal(restored.listRoomMessages(roomId)[1].replyTo.id, first.id);
  assert.equal(restored.listRoomMessages(roomId)[0].delivery, undefined);
  assert.deepEqual(restored.listMessageTrash(), []);
  console.log('PASS  restart, rollback and immediate restore without replay');

  const freshApi = makeApi(restored);
  await freshApi(move);
  const [batch] = JSON.parse(readFileSync(trashFile, 'utf8'));
  batch.movedAt = Date.now() - 7 * 86400000;
  writeFileSync(trashFile, JSON.stringify([batch]));
  await freshApi({ op: 'restore', id: batch.id }, 404);
  assert.deepEqual(JSON.parse(readFileSync(trashFile, 'utf8')), []);
  const secondRoom = restored.createRoom({ name: 'Second' });
  for (const id of [roomId, secondRoom.id]) {
    restored.sendMessage({ roomId: id, senderName: 'Owner', senderType: 'human', content: 'deletable' });
    restored.clearRoomMessages(id, 'trash');
  }
  assert.equal(restored.listMessageTrash().length, 2);
  assert.ok(restored.deleteRoom(secondRoom.id));
  const [remaining] = restored.listMessageTrash();
  assert.equal(remaining.roomId, roomId);
  assert.equal(JSON.parse(readFileSync(trashFile, 'utf8')).length, 1);
  await freshApi({ op: 'delete', id: remaining.id });
  await freshApi({ op: 'restore', id: remaining.id }, 404);
  assert.deepEqual(JSON.parse(readFileSync(trashFile, 'utf8')), []);
  console.log('PASS  seven-day expiry, project removal and permanent deletion');
} finally {
  for (const store of stores) store.flushPending();
  unregister();
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
}

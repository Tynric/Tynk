import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { register } from 'tsx/esm/api';

// Importing store.ts creates a singleton. Set the working directory first so that
// loading, persistence, and the restart check all target the same isolated data.
const previous = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'tynk-privacy-'));
const cwd = join(dir, 'server');
mkdirSync(cwd);
process.chdir(cwd);
const unregister = register();
try {
  const { workspaceStore: store, WorkspaceStore } = await import('../server/src/store.ts');
  const roomId = 'room-main';
  const seat = store.registerAgent({ roomId, name: 'Fixture', clientType: 'custom' });
  const human = (content, extra = {}) =>
    store.sendMessage({ roomId, senderType: 'human', senderName: 'Owner', content, ...extra });
  const dm = human('[DECISION] private-one', { whisperTo: seat.name, whisperSeatId: seat.id });
  const response = store.sendMessage({
    roomId, senderType: 'agent', senderName: seat.name, content: '[DECISION] private-two', replyToId: dm.id,
  });
  assert.equal(response.whisperTo, 'Owner');
  assert.throws(() => human('public reply?', { replyToId: dm.id }));
  assert.throws(() => human('invalid recipient', { whisperTo: seat.name, whisperSeatId: 'other-seat' }));
  store.updateAgent(seat.id, { muted: true });
  assert.throws(() => human('muted recipient', { whisperTo: seat.name }));
  store.updateAgent(seat.id, { muted: false });
  assert.equal(store.listRoomMessages(roomId).length, 0);
  assert.equal(store.listRoomMessages(roomId, { viewerName: 'Other' }).length, 0);
  assert.equal(store.listRoomMessages(roomId, { viewerName: seat.name }).length, 2);
  assert.doesNotMatch(JSON.stringify(store.getSnapshot().mapNodes), /private-/);

  // Simulate legacy replies which had no explicit whisper flag.
  const reference = store.sendMessage({
    roomId, senderName: 'System', senderType: 'system', content: 'private-legacy', replyToId: dm.id,
  });
  store.sendMessage({
    roomId, senderName: 'System', senderType: 'system', content: 'private-nested', replyToId: reference.id,
  });
  const first = human('[DECISION] public-one @Fixture');
  const next = human('public-two', { replyToId: first.id });
  store.setDelivery(first, seat, 'queued');
  for (const text of [store.exportRoomMarkdown(roomId).markdown, store.getDecisionLogMarkdown(roomId).markdown]) {
    assert.doesNotMatch(text, /private-/);
    assert.match(text, /public-one/);
  }
  assert.throws(() => store.clearRoomMessages(roomId, true, first.seq));
  assert.equal(store.getSnapshot().messages.length, 6);
  const result = store.clearRoomMessages(roomId, true, next.seq);
  assert.equal(result.retainedCount, 4);
  assert.equal(result.clearedCount, 2);
  assert.equal(store.getSnapshot().messages.length, 4);
  assert.ok(result.archivedResourceId);
  assert.equal(store.listResources(roomId)[0].archiveCount, 2);
  assert.equal(store.listResources(roomId)[0].archive, undefined);
  assert.doesNotMatch(JSON.stringify(store.listResources(roomId)), /private-/);
  assert.equal(store.clearRoomMessages(roomId, false).clearedCount, 0);
  assert.equal(store.getSnapshot().messages.length, 4);
  store.addResource({ roomId, name: '对话归档-legacy.md', content: 'private-old', uploadedBy: 'System' });
  assert.equal(store.listResources(roomId).length, 1);
  const latest = human('public-three');
  assert.equal(latest.seq, next.seq + 1);
  await sleep(450);
  const restarted = new WorkspaceStore();
  const events = [];
  restarted.on('update', (event) => events.push(event.event));
  const restore = (id = roomId) => restarted.restoreRoomArchive(id, result.archivedResourceId);
  assert.throws(() => restore('different-room'));
  assert.equal(restore().restoredCount, 2);
  assert.equal(restore().restoredCount, 0);
  assert.deepEqual(restarted.listRoomMessages(roomId).map((m) => m.id), [first.id, next.id, latest.id]);
  assert.equal(restarted.listRoomMessages(roomId)[0].delivery, undefined);
  assert.equal(events.includes('message_created'), false);
  const inbox = restarted.checkAgentInbox(seat.name, roomId);
  assert.doesNotMatch(JSON.stringify(inbox), /public-one|public-two/);
  assert.equal(restarted.getSnapshot().messages.length, 7);
  console.log('PASS  private replies, public export, archive, restart, idempotent restore and no replay');

  // Exercise the registered MCP tools entirely in memory. The stdio bridge
  // shares their room projection, but the dashboard still needs the raw notes.
  const other = store.createRoom({ name: 'Other project', workspacePath: '/fixture/private-path' });
  const now = Date.now();
  store.updateRoom(other.id, {
    compact: { seq: 0, text: 'private-summary' },
    memory: { version: 1, items: [
      { id: 'a', text: 'private-active', at: now },
      { id: 'b', text: 'private-expired', at: now - 2, expires: now - 1 },
    ] },
  });
  assert.doesNotMatch(JSON.stringify(store.projectContext(roomId)), /private-/);
  assert.match(JSON.stringify(store.projectContext(other.id)), /private-active/);
  assert.doesNotMatch(JSON.stringify(store.projectContext(other.id)), /private-expired/);
  const { createRoundtableMcpServer } = await import('../server/src/mcp.ts');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const server = createRoundtableMcpServer();
  const client = new Client({ name: 'fixture', version: '1' });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError);
      assert.doesNotMatch(result.content[0].text, /private-|"memory"|"compact"/);
      return JSON.parse(result.content[0].text);
    };
    const joined = await call('register_agent', { roomId: other.id, name: 'OtherFixture' });
    assert.equal(joined.room.id, other.id);
    const { rooms } = await call('list_rooms');
    assert.equal(rooms.find((room) => room.id === other.id).agentCount, 1);
    assert.equal(store.getRoom(other.id).memory.items.length, 2);
    console.log('PASS  MCP room metadata, isolated project memory and expired notes');
  } finally {
    await client.close();
    await server.close();
  }
} finally {
  await sleep(400);
  unregister();
  process.chdir(previous);
  rmSync(dir, { recursive: true, force: true });
}

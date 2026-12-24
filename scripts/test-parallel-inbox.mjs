import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
const prev = process.cwd(),
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-batch-'));
fs.mkdirSync(path.join(dir, 'server'));
process.chdir(path.join(dir, 'server'));
process.env.HOME = dir;
process.env.TYNK_DATA_DIR = path.join(dir, 'data');
const { workspaceStore: s } = await import('../server/dist/store.js');
const { createRoundtableMcpServer } = await import('../server/dist/mcp.js');
const client = new Client({ name: 'batch', version: '1' });
const [left, right] = InMemoryTransport.createLinkedPair();
const hub = createRoundtableMcpServer();
try {
  await hub.connect(right);
  await client.connect(left);
  const roomId = 'room-main';
  s.updateRoom(roomId, { mode: 'orchestrated', leadName: 'Lead', turnLock: 80 });
  const [lead, a, b] = ['Lead', 'A', 'B'].map((name) =>
    s.registerAgent({ roomId, name, clientType: 'custom' }),
  );
  const jobs = ['A', 'B'].map((member) => ({
    member,
    task: 'only-' + member,
    scope: '只读',
    check: '证据',
  }));
  const cmd = { roomId, agentName: 'Lead', commandId: 'stable', jobs };
  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    assert.ok(!res.isError, res.content[0].text);
    return JSON.parse(res.content[0].text);
  };
  const d = await call('dispatch_tasks', cmd);
  assert.deepEqual(d.recipients, [a.id, b.id]);
  assert.deepEqual(await call('dispatch_tasks', cmd), d);
  const batch = s.listRoomMessages(roomId).find((m) => m.id === d.id);
  assert.equal(s.listRoomMessages(roomId).filter((m) => m.dispatch).length, 1);
  const inbox = await call('check_inbox', { roomId, agentName: 'A' });
  const work = inbox.items[0].newMessages.at(-1);
  assert.ok(work.content.includes('only-A') && !work.content.includes('only-B'));
  const wait = await call('wait_for_messages', {
    roomId,
    agentName: 'B',
    onlyMentionedOrAssigned: true,
    timeoutSeconds: 1,
  });
  assert.equal(wait.messages.at(-1).dispatch.length, 1);
  assert.ok(!JSON.stringify(wait.messages).includes('only-A'));
  const reply = (agentName) =>
    call('send_message', {
      roomId,
      agentName,
      content: '完成 ' + agentName,
      replyToSeq: d.seq,
      commandId: 'reply-' + agentName,
    });
  await reply('B');
  assert.ok(!batch.roundupId);
  await reply('A');
  await reply('A');
  assert.equal(s.listRoomMessages(roomId).filter((m) => m.roundupFor === d.id).length, 1);
  assert.ok(batch.delivery[a.id].finishedAt >= batch.delivery[a.id].receivedAt);
  assert.deepEqual(await call('dispatch_tasks', cmd), d);
  const quick = { ...cmd, commandId: 'quick', join: 'report' };
  for (const [n, last] of ['[RESULT] 数据齐全', '未验证', '[PASS]'].entries()) {
    const q = s.dispatchTasks({ ...quick, commandId: 'quick' + n });
    for (const [name, content] of [
      ['A', '[RESULT] 检查通过'],
      ['B', last],
    ])
      s.sendMessage({ roomId, senderType: 'agent', senderName: name, content, replyToId: q.id });
    const summary = s.listRoomMessages(roomId).find((x) => x.roundupFor === q.id);
    assert.deepEqual(summary.routedSeatIds, n ? [lead.id] : []);
  }
  assert.throws(() =>
    s.dispatchTasks({ ...quick, jobs: jobs.map((j) => ({ ...j, scope: '修改代码' })) }),
  );
  const next = s.dispatchTasks({ ...cmd, commandId: 'second' });
  const m = s.listRoomMessages(roomId).find((x) => x.id === next.id);
  s.setDelivery(m, a, 'processing', undefined, Date.now());
  assert.equal(s.checkAgentInbox('A', roomId).hasWork, false);
  s.setDelivery(m, b, 'processing');
  s.setDelivery(m, b, 'received');
  assert.equal(s.checkAgentInbox('B', roomId).hasWork, true);
  assert.equal(s.checkAgentInbox('B', roomId).hasWork, false);
  assert.throws(() => s.dispatchTasks({ ...cmd, commandId: 'bad', agentName: 'B' }));
  const dispatchText = (content) =>
    s.sendMessage({ roomId, senderName: 'Lead', senderType: 'agent', content });
  const lines = dispatchText('@A 只读：检查首页\n@B 请测试购物车');
  assert.equal(lines.dispatch.length, 2);
  assert.equal(lines.dispatch[0].scope, '只读');
  assert.ok(!dispatchText('@A 先检查首页\n@B 完成后再测试购物车').dispatch);
  assert.ok(!dispatchText('> @A 请检查首页\n> @B 请测试购物车').dispatch);
  for (const name of ['A', 'B'])
    s.sendMessage({
      roomId,
      senderName: name,
      senderType: 'agent',
      content: '已完成检查',
      replyToId: lines.id,
    });
  assert.equal(s.listRoomMessages(roomId).filter((m) => m.roundupFor === lines.id).length, 1);
  const c = s.registerAgent({ roomId, name: 'C', clientType: 'custom' });
  const graph = {
    ...cmd,
    commandId: 'graph',
    jobs: [{ ...jobs[0], member: 'C', task: '复核', after: ['a', 'B'] }, ...jobs],
  };
  for (const after of [['C'], ['D'], ['A', 'a']])
    assert.throws(() =>
      s.dispatchTasks({ ...graph, jobs: [{ ...graph.jobs[0], after }, ...jobs] }),
    );
  assert.throws(() =>
    s.dispatchTasks({ ...graph, jobs: [graph.jobs[0], { ...jobs[0], after: ['C'] }, jobs[1]] }),
  );
  const g = await call('dispatch_tasks', graph);
  const inboxC = () => call('check_inbox', { roomId, agentName: 'C' });
  assert.equal((await inboxC()).hasWork, false);
  const answer = (senderName, content, id = g.id) =>
    s.sendMessage({ roomId, senderType: 'agent', senderName, content, replyToId: id });
  assert.throws(() => answer('C', '[RESULT] 抢答'));
  answer('B', '[RESULT] 乙通过');
  assert.equal((await inboxC()).hasWork, false);
  answer('A', '[RESULT] 甲通过');
  const handoff = (await inboxC()).items[0].newMessages;
  assert.equal(handoff.length, 1);
  assert.match(handoff[0].content, /甲通过.*\n.*乙通过/);
  assert.ok(!handoff[0].content.includes('only-A'));
  assert.equal((await inboxC()).hasWork, false);
  answer('C', '复核完成');
  assert.equal(s.listRoomMessages(roomId).filter((m) => m.roundupFor === g.id).length, 1);
  const packet =
    '[DISPATCH]\nC | 复核 | 只读 | 核实 | B\nB | 对比 | 只读 | 对齐 | A\nA | 检查 | 只读 | 有证据\n[/DISPATCH]';
  const bad = dispatchText(packet);
  s.setDelivery(bad, a, 'failed');
  assert.equal(bad.delivery[c.id].status, 'skipped');
  assert.ok(bad.roundupId);
  const partial = dispatchText(packet);
  answer('A', '[RESULT] 已核实', partial.id);
  s.summarizeReview(roomId, partial.id);
  answer('B', '[RESULT] 迟到', partial.id);
  assert.equal(partial.delivery[c.id].status, 'skipped');
  assert.equal((await inboxC()).hasWork, false);
  const missing = dispatchText(packet);
  answer('A', '无法核实', missing.id);
  assert.equal(missing.delivery[b.id].status, 'skipped');
  assert.ok(missing.roundupId);
  const pending = s.dispatchTasks({ ...graph, commandId: 'waiting' });
  const waitForC = s.waitForMessages({
    roomId,
    agentName: 'C',
    sinceSeq: pending.seq,
    onlyMentionedOrAssigned: true,
    timeoutSeconds: 1,
  });
  answer('A', '[RESULT] upstream-A', pending.id);
  answer('B', '[RESULT] upstream-B', pending.id);
  const ready = await waitForC;
  assert.equal(ready.messages.length, 1);
  assert.equal(ready.messages[0].dispatch[0].name, 'C');
  assert.match(ready.messages[0].content, /upstream-A/);
  assert.equal((await inboxC()).hasWork, false);
  answer('C', '复核完成', pending.id);
  const webhook = s.dispatchTasks({ ...graph, commandId: 'webhook' });
  answer('A', '[RESULT] upstream-A', webhook.id);
  answer('B', '[RESULT] upstream-B', webhook.id);
  const released = s.listRoomMessages(roomId).find((x) => x.id === webhook.id);
  s.setDelivery(released, c, 'received');
  assert.equal((await inboxC()).hasWork, true);
  assert.equal((await inboxC()).hasWork, false);
  answer('C', '复核完成', webhook.id);
  console.log('PASS dependency graph, cursor, cycle rejection, failure cascade, partial join');
  console.log(
    'PASS MCP typed dispatch, single delivery, private task inputs, retry after completion, one join',
  );
} finally {
  await client.close();
  await hub.close();
  process.chdir(prev);
  fs.rmSync(dir, { recursive: true, force: true });
}

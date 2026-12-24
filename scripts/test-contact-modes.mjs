// Run after npm run build. Four simulated seats, no external clients or model calls.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from '../v2/node_modules/playwright-core/index.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-contacts-'));
const socket = net.createServer().listen(0, '127.0.0.1');
await once(socket, 'listening');
const port = socket.address().port;
await new Promise((resolve) => socket.close(resolve));
const base = 'http://127.0.0.1:' + port;
const room = '/api/rooms/room-main';
const req = async (url, body, method = body ? 'POST' : 'GET') => {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  assert.ok(res.ok, JSON.stringify(data));
  return data;
};
let hub, browser;
async function start() {
  hub = spawn(process.execPath, [path.resolve('server/dist/index.js')], {
    cwd: tmp,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: {
      HOME: tmp,
      PATH: '/usr/bin:/bin',
      PORT: String(port),
      TYNK_LISTEN: '127.0.0.1',
      TYNK_STORAGE_ENGINE: 'sqlite',
      TYNK_DATA_DIR: path.join(tmp, 'data'),
      ROUNDTABLE_TOKEN: 'fixture',
    },
  });
  for (let i = 0; i < 100; i++) {
    if (
      await fetch(base + '/api/health')
        .then((r) => r.ok)
        .catch(() => false)
    )
      return;
    await sleep(80);
  }
  throw Error('Test Hub failed to start');
}
async function stop() {
  if (!hub || hub.exitCode !== null || hub.signalCode) return;
  const done = once(hub, 'exit');
  hub.kill('SIGTERM');
  await done;
}
const patch = (body) => req(room, body, 'PATCH');
const names = ['林总', '小周', '小唐', '小许'];
const ids = [];
async function send(sender, content, expected, extra = {}) {
  const msg = await req(room + '/messages', {
    senderType: sender === null ? 'human' : 'agent',
    senderName: names[sender] ?? '我',
    content,
    ...extra,
  });
  assert.deepEqual([...msg.routedSeatIds].sort(), expected.map((i) => ids[i]).sort(), content);
  return msg;
}
try {
  await start();
  for (const name of names)
    ids.push(
      (await req('/api/agents', { roomId: 'room-main', name, clientType: 'custom', initialStatus: 'online' }))
        .id,
    );
  const seat = (index, body) => req('/api/agents/' + ids[index], body, 'PATCH');
  await seat(1, { reportsTo: names[0] });
  await seat(2, { reportsTo: names[1] });
  await seat(3, { reportsTo: 'Human' });
  await patch({ mode: 'orchestrated', leadName: names[1] });
  await send(null, '请先检查登录流程。', [1]);
  await send(2, '检查完了，登录页还有一处提示需要修改。', [1]);
  await patch({ mode: 'hierarchy', leadName: names[0] });
  await send(null, '今天能交付吗？', [0, 3]);
  const internal = await send(2, '登录提示已修改，测试通过。', [1]);
  await send(1, '登录流程已复核，可以交付。', [0]);
  const report = await send(0, '可以。登录和支付流程都已通过复核。', [], { replyToId: internal.id });
  await send(3, '正式环境的发布窗口在今晚八点。', []);
  const question = await send(null, '@小唐 你测过移动端吗？', [2]);
  const reply = await send(2, '已在手机上验证。', [], { replyToId: question.id });
  await send(null, '再看一下平板。', [2], { replyToId: reply.id });
  await patch({ mode: 'roundtable' });
  await send(null, '大家对上线时间有什么建议？', [0, 1, 2, 3]);
  const review = await send(1, '@小唐 @小许 请分别复核登录和支付。', [2, 3]);
  assert.equal(review.requesterSeatId, ids[1]);
  const summaries = async () => (await req('/api/snapshot')).messages.filter(m => m.roundupFor === review.id);
  const firstReview = await send(2, '登录验证通过。', [], {replyToId: review.id});
  assert.equal(firstReview.reviewFor, review.id);
  await send(3, '收到', [], {replyToId: review.id});
  assert.equal((await summaries()).length, 0);
  await stop();
  await start();
  await send(3, '@小周 支付失败，需修复。', [], {replyToId: review.id});
  const [summary] = await summaries();
  assert.deepEqual(summary.routedSeatIds, [ids[1]]);
  assert.ok(summary.content.includes('登录验证通过') && summary.content.includes('支付失败'));
  await send(3, '补充说明。', [], {replyToId: review.id});
  await send(1, '支付问题修复后再上线。', [], {replyToId: summary.id});
  assert.equal((await summaries()).length, 1);
  const consult=await send(1,'@小唐 请复核移动端登录结果',[2]);
  assert.equal(consult.requesterSeatId,ids[1]);
  await send(2,'收到',[],{replyToId:consult.id});
  const handoff = await send(2, '移动端已测。\n小许，请检查平板。', [3], { replyToId: consult.id });
  assert.equal(handoff.answerFor, undefined);
  const acked=(await req('/api/snapshot')).messages.find(m=>m.id===consult.id);
  assert.equal(acked.delivery[ids[2]].status,'received');
  const answer=await send(2,'登录和退出均通过，未复现白屏。',[1],{replyToId:consult.id});
  assert.equal(answer.answerFor,consult.id);
  await send(1,'已汇总两端的结论。',[],{replyToId:answer.id});
  await send(2,'补充记录，已存档。',[],{replyToId:consult.id});
  const mutedAsk=await send(1,'@小唐 现在能上线吗？',[2]);
  await seat(1,{muted:true});
  await send(2,'可以上线。',[],{replyToId:mutedAsk.id});
  await seat(1,{muted:false});
  await send(1,'> @小唐 请复核旧版\n@小许 请检查新版',[3]);
  await send(2,'这是示例 `@小许`，并非任务。',[]);
  await send(1,'请参考下面示例\n```js\n@all 请复核\n```',[]);
  await send(1, '  ~~~text\n@all 请复核\n  ~~~', []);
  await send(null,'@小唐 请检查邮件 qa@example.com',[2]);
  await send(1, '我建议八点。', []);
  await seat(3, { muted: true });
  await send(null, '还有其他意见吗？', [0, 1, 2]);
  await seat(3, { muted: false });
  const direct = await send(null, '请单独检查。', [2], { whisperTo: names[2], whisperSeatId: ids[2] });
  const privateReply = await send(2, '单独检查完成。', [], { replyToId: direct.id });
  await patch({ mode: 'manual' });
  await send(null, '只做记录。', []);
  await send(null, '@小周 明天继续。', [1]);
  await patch({ mode: 'pipeline', leadName: names[1] });
  await send(null, '请检查文档。', [1]);
  await send(1, '@小唐 请接手下一步。', [2]);
  await send(null, '准备好了吗？', [2]);
  const privatePeer = await send(2, '@小许 私下确认一下。', [3], { whisperTo: names[3] });
  await send(null, '继续下一步。', [2]);
  await stop();
  await start();
  await send(null, '检查交接记录。', [2]);
  assert.equal((await summaries()).length, 1);
  const reviewed = (await req('/api/snapshot')).messages.find(m => m.id === review.id);
  assert.equal(reviewed.roundupId, summary.id);
  const savedAsk=(await req('/api/snapshot')).messages.find(m=>m.id===consult.id);
  assert.equal(savedAsk.delivery[ids[2]].replyId,answer.id);
  console.log('PASS addressed consultation, single return, silence, quoted mentions and receipt persistence');
  assert.equal((await patch({ mode: 'orchestrated' })).leadName, names[1]);
  assert.equal((await patch({ mode: 'hierarchy' })).leadName, names[0]);
  const inbox = await req('/api/inbox/' + encodeURIComponent(names[0]) + '?roomId=room-main');
  const pending = inbox.items.flatMap((i) => i.newMessages.map((m) => m.content));
  assert.ok(pending.includes('大家对上线时间有什么建议？'));
  assert.ok(!pending.includes('请先检查登录流程。') && !pending.includes('只做记录。'));
  console.log(
    'PASS recipient lists, hierarchy, roundtable, manual, private replies, pipeline handoff, restart and pending inbox',
  );

  browser = await chromium.launch({
    executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() =>
    localStorage.setItem('rt_user_prefs', JSON.stringify({ language: 'zh', userName: '我' })),
  );
  await page.goto(base);
  const message = (m) => page.locator('#tynk-msg-' + m.id);
  const structure = page.getByLabel('切换管理架构');
  const lead = page.getByLabel('主要对接人');
  const more = page.getByRole('button', { name: /内部沟通/ });
  await message(report).waitFor();
  await message(reply).waitFor();
  await message(privateReply).waitFor();
  assert.equal(await message(internal).count(), 0);
  await message(report).locator('.turn-quote').click();
  await message(internal).waitFor();
  await page.getByRole('button', { name: '只看对接' }).click();
  await message(internal).waitFor({ state: 'detached' });
  await more.click();
  await message(internal).waitFor();
  await page.getByRole('button', { name: '只看对接' }).click();
  await message(internal).waitFor({ state: 'detached' });
  await structure.selectOption('roundtable');
  await message(internal).waitFor();
  const early = await send(1, '@小唐 @小许 请分别复核库存和优惠。', [2, 3]);
  await send(2, '库存已核对。', [], {replyToId: early.id});
  await message(early).getByRole('button', {name:'先汇总'}).click();
  await message(early).getByRole('button', {name:'查看汇总'}).waitFor();
  const repeated = await req(room + '/reviews/' + early.id + '/summarize', {});
  await send(3, '优惠核对完毕。', [], {replyToId: early.id});
  const late = (await req('/api/snapshot')).messages.filter(m => m.roundupFor === early.id);
  assert.equal(late.length, 1);
  assert.equal(late[0].id, repeated.id);
  assert.ok(late[0].content.includes('小许 · 尚未答复'));
  await message(review).getByText('多人会审 · 2/2').waitFor();
  await message(review).getByRole('button', {name:'查看汇总'}).click();
  await message(summary).locator('summary').click();
  await message(summary).getByText(/支付失败/).waitFor();
  await message(summary).getByRole('button', {name:'查看会审请求'}).click();
  await message(consult).getByRole('button', {name:'查看回复'}).click();
  await message(answer).getByText(/已回传给/).waitFor();
  assert.equal(await lead.count(), 0);
  assert.equal(await message(privatePeer).count(), 0);
  await page.getByText('全员讨论 · 4').waitFor();
  await structure.selectOption('orchestrated');
  await more.waitFor();
  assert.equal(await lead.inputValue(), names[1]);
  await lead.selectOption(names[2]);
  await message(internal).waitFor();
  await structure.selectOption('hierarchy');
  await message(internal).waitFor({ state: 'detached' });
  assert.equal(await lead.inputValue(), names[0]);
  await structure.selectOption('pipeline');
  await page.getByText('当前接手', { exact: true }).waitFor();
  assert.equal(await lead.inputValue(), names[2]);
  await send(2, '@小许 请接手发布。', [3]);
  await page.waitForFunction(() => document.querySelector('[aria-label="主要对接人"]')?.value === '小许');
  await send(null, '现在谁负责？', [3]);
  await lead.selectOption(names[0]);
  await page.waitForFunction(() => document.querySelector('[aria-label="主要对接人"]')?.value === '林总');
  await send(null, '手动调整后由谁接手？', [0]);
  await structure.selectOption('manual');
  await page.getByText('@ 或回复指定成员').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await structure.selectOption('hierarchy');
  await more.waitFor();
  assert.ok(await page.locator('.contact-bar').evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  assert.deepEqual(errors, []);
  console.log(
    'PASS Chinese UI, contact-only history, direct exceptions, full transcript, per-mode lead and narrow viewport',
  );
  await page.setViewportSize({ width: 1320, height: 900 });
  const button = (name) => page.getByRole('button', { name, exact: true });
  await button('新对话').click();
  const draft = page.getByLabel('消息输入框');
  const content = '请整理本周的任务清单';
  await draft.fill(content);
  await button('选择对话成员').click();
  const panel = page.getByRole('dialog', { name: '组建团队' });
  for (const name of names) await panel.getByRole('checkbox', { name }).check();
  await button('圆桌讨论').click();
  if (process.env.TYNK_PREVIEW) await panel.screenshot({ path: '/tmp/tynk-round.png' });
  await button('完成').click();
  assert.equal(await draft.inputValue(), content);
  await button('管理架构').click();
  await button('分层管理').click();
  await panel.getByLabel('负责人', { exact: true }).selectOption({ label: names[0] });
  const manager = (i) => panel.getByLabel(names[i] + ' 的上级');
  await manager(2).selectOption({ label: names[1] });
  await manager(3).selectOption({ label: '我' });
  assert.equal(await manager(1).locator('option').filter({ hasText: names[2] }).count(), 0);
  if (process.env.TYNK_PREVIEW) await panel.screenshot({ path: '/tmp/tynk-tree.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await button('完成').click();
  await page.setViewportSize({ width: 1320, height: 900 });
  page.once('dialog', (d) => void d.accept());
  const sent = page.waitForResponse(
    (r) => r.ok() && r.url().endsWith('/messages') && r.request().method() === 'POST',
  );
  await draft.press('Enter');
  const msg = await (await sent).json();
  const snapshot = await req('/api/snapshot');
  const created = snapshot.rooms.find((r) => r.name === content);
  assert.equal(created.mode, 'hierarchy');
  const peers = snapshot.agents.filter((a) => a.roomId === created.id);
  assert.equal(peers.length, 4);
  const peer = (i) => peers.find((a) => a.name === names[i]);
  assert.equal(peer(2).reportsTo, names[1]);
  assert.deepEqual(msg.routedSeatIds.sort(), [peer(0).id, peer(3).id].sort());
  const branchLayout = {
    mode: 'roundtable',
    leadName: names[1],
    members: [1, 2].map((i) => ({ id: ids[i], name: names[i] })),
  };
  const branch = await req(room + '/threads', {
    op: 'create',
    kind: 'thread',
    name: '仅两人讨论',
    layout: branchLayout,
  });
  const question2 = await req('/api/rooms/' + branch.roomId + '/messages', {
    senderType: 'human',
    senderName: '我',
    queueOffline: true,
    content: '请各自给出建议。',
  });
  assert.equal(question2.routedSeatIds.length, 2);
  const invalid = await fetch(base + '/api/rooms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'invalid',
      layout: {
        mode: 'hierarchy',
        leadName: names[0],
        members: ids.map((id, i) => ({
          id,
          name: names[i],
          reportsTo: ['Human', names[2], names[1], 'Human'][i],
        })),
      },
    }),
  });
  assert.equal(invalid.status, 400);
  assert.ok(!(await req('/api/snapshot')).rooms.some((r) => r.name === 'invalid'));
  assert.deepEqual(errors, []);
  await button('新对话').click();
  await button('添加').click();
  await page.getByRole('region',{name:'添加到消息'}).getByText('目标',{exact:true}).click();
  await draft.fill('取消离线排队后保留这条草稿');
  page.once('dialog', (d) => void d.dismiss());
  await draft.press('Enter');
  await page.getByText('消息未发送，已保留草稿。', { exact: true }).waitFor();
  assert.equal(await page.locator('footer textarea').inputValue(), '取消离线排队后保留这条草稿');
  const cancelled=(await req('/api/snapshot')).rooms.find(r=>r.name==='取消离线排队后保留这条草稿');
  assert.ok(cancelled && !cancelled.chatGoal);
  await button('移除目标').waitFor();
  console.log(
    'PASS new chat team picker, hierarchy, narrow viewport, first message, roundtable branch, cycle rejection',
  );
  const linked = [];
  for (const name of ['旧名','新名']) {
    const project=await req('/api/rooms',{name:'test-'+name,leadName:'旧名'});
    const seat=await req('/api/agents',{roomId:project.id,name,clientType:'muse',providerId:'fixture-muse'});
    const child=await req('/api/agents',{roomId:project.id,name:'助手',clientType:'custom'});
    await req('/api/agents/'+child.id,{reportsTo:'旧名'},'PATCH');
    linked.push({project,seat,child});
  }
  const rename = name=>req('/api/agents/'+linked[0].seat.id,{name,employee:true},'PATCH');
  const before=(await req('/api/snapshot')).agents.length;
  await assert.rejects(rename('助手'),/同名/);
  await rename('新名');
  await rename('正式名');
  await stop();
  await start();
  const saved=await req('/api/snapshot');
  assert.equal(saved.agents.length,before);
  for (const {project,seat,child} of linked) {
    assert.equal(saved.agents.find(a=>a.id===seat.id).name,'正式名');
    assert.equal(saved.agents.find(a=>a.id===child.id).reportsTo,'正式名');
    assert.equal(saved.rooms.find(r=>r.id===project.id).leadName,'正式名');
  }
  console.log('PASS employee rename, legacy split, duplicate rejection, hierarchy and restart');
} finally {
  await browser?.close();
  await stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}

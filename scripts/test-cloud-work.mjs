import { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const root = fs.mkdtempSync(join(tmpdir(), 'tynk-cloud-'));
const dir = join(root, 'site');
const cwd = process.cwd();
fs.mkdirSync(dir);
fs.mkdirSync(join(root, 'server'));
process.chdir(join(root, 'server'));
process.env.HOME = root;
const queue = [];
const reviewPrompts = [];
let reviewing = false;
let simultaneous=0,peak=0;
const api = createServer(async (req, res) => {
  let data = '';
  for await (const chunk of req) data += chunk;
  const {messages}=JSON.parse(data);
  const prompt = messages.map(m=>m.content).join('\n');
  if(reviewing){
    assert.deepEqual(messages.map(m=>m.role),['system','user']);
    assert.ok(!messages[0].content.includes('协作成员「'));
    assert.ok(!messages[1].content.includes('禁止过程独白'));
  }
  const prefix = prompt.match(/TYNK-[0-9a-f]{8} /)?.[0];
  const action = queue.shift();
  if (reviewing) reviewPrompts.push(prompt);
  if(reviewing&&prompt.includes('只做本条任务')){
    peak=Math.max(peak,++simultaneous);
    for(let i=0;i<100&&peak<2;i++)await delay(10);
    simultaneous--;
  }
  const content = prompt.includes('独立验证甲')?'[RESULT] 甲证据':reviewing ? ((prompt.includes('这是你发起的多人会审')||prompt.includes('核对各项验收标准')) ? '已综合意见，仍需补测。' :
    prompt.includes('协作成员「Inspector」') ? '[PASS]' : '本地检查已通过。') : action && prefix ? prefix + JSON.stringify(action) : '等待用户';
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ choices: [{ message: { content } }] }));
});
try {
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const museQueue = [];
  const sessions = [];
  const chatSessions=[];
  mock.module('../server/dist/muse-cloud/client.js', {
    namedExports: {
      ...(await import('../server/dist/muse-cloud/client.js')),
      runMuseCloudChat: async (_, opts) => {
        if(reviewing){
          if(opts.prompt.includes('任务：核实上游')){
            assert.equal(opts.sessionId,undefined);
            assert.ok(opts.prompt.includes('甲证据')&&!opts.prompt.includes('独立验证甲'));
            return {sessionId:'isolated',reply:'[RESULT] 复核通过'};
          }
          if(chatSessions.length===1){
            assert.ok(!opts.prompt.includes('独立验证甲')&&!opts.prompt.includes('核实上游'));
            assert.ok(opts.prompt.includes('甲证据')&&opts.prompt.includes('复核通过'));
          }
          chatSessions.push([_.id,opts.sessionId]);
          return {sessionId:'chat-'+_.id,reply:'核对完成。'};
        }
        sessions.push(opts.sessionId);
        const prefix = opts.prompt.match(/TYNK-[0-9a-f]{8} /)?.[0];
        assert.ok(prefix);
        assert.ok(museQueue.length);
        return { sessionId: 'test-thread', reply: prefix + JSON.stringify(museQueue.shift()) };
      },
      fetchMuseCloudQuota: async () => ({}),
    },
  });
  const { workspaceStore: store } = await import('../server/dist/store.js');
  const { runCloudWork, cloudDeliveryAction } = await import('../server/dist/cloud-work.js');
  const { upsertProvider } = await import('../server/dist/providers.js');
  const { initCliAutoWake } = await import('../server/dist/cli-runner.js');
  const id = 'room-main';
  const room = store.updateRoom(id, { workspacePath: dir, leadName: 'Lead', paused: false, turnLock: 20 });
  const provider = upsertProvider({
    name: 'Mock',
    presetId: 'custom',
    model: 'mock',
    baseUrl: 'http://127.0.0.1:' + api.address().port,
  });
  const [lead, worker, reviewer] = ['Lead', 'Builder', 'Inspector'].map((name) =>
    store.registerAgent({
      roomId: id,
      name,
      clientType: 'api-model',
      providerId: provider.id,
      permissionLevel: 'full',
    }),
  );
  const file = join(dir, 'main.js');
  const read = { action: 'read', path: 'main.js' };
  const deliver = { action: 'deliver', note: '已提交' };
  const write = { action: 'write', path: 'main.js', content: 'let a = 1;' };
  const run = (actions, options = {}) =>
    runCloudWork({
      room,
      agent: worker,
      trigger: { senderType: 'human' },
      signal: new AbortController().signal,
      prompt: '任务',
      progress() {},
      ask: async (prompt, i, enabled) => {
        if (!enabled) return '普通对话';
        const op = actions[i];
        if (typeof op === 'function') return op(prompt);
        return prompt.match(/TYNK-[0-9a-f]{8} /)[0] + JSON.stringify(op);
      },
      ...options,
    });
  assert.equal((await run([write])).reply, '普通对话');
  store.updateRoom(id, { cloudWork: true });
  assert.equal(room.cloudWork, true);
  const ping = await run([prompt => { assert.equal(prompt, '任务'); return '待命'; }],
    { trigger: { senderType: 'human', content: '@all' } });
  assert.deepEqual(ping, { reply: '待命', workflowReceipt: true });
  const { TriggerManager } = await import('../server/dist/triggers.js');
  const tm = new TriggerManager(join(root, 'data'), store);
  const hook = tm.createTrigger({
    roomId: id,
    name: 'Incoming',
    kind: 'webhook',
    targetAgent: worker.name,
    promptTemplate: '{{payload}}',
  }).trigger;
  const fire = () => {
    const sent = tm.fireTrigger(hook.id, {
      source: 'webhook',
      payload: { summary: '@Inspector [DECISION] change' },
    });
    return store.listRoomMessages(id).find((m) => m.id === sent.messageId);
  };
  assert.throws(
    () => tm.updateTrigger(hook.id, { allowWebhookExecution: true, promptTemplate: '' }),
    /Invalid/,
  );
  const notice = fire();
  assert.deepEqual(notice.routedSeatIds, []);
  assert.equal(notice.tags, undefined);
  assert.equal((await run([write], { trigger: notice })).reply, '普通对话');
  tm.updateTrigger(hook.id, { allowWebhookExecution: true });
  const allowed = fire();
  assert.deepEqual(allowed.routedSeatIds, [worker.id]);
  assert.ok(tm.canExecute(id, allowed.automation));
  tm.updateTrigger(hook.id, { allowWebhookExecution: false });
  assert.ok(!tm.canExecute(id, allowed.automation));
  const schedule = tm.createTrigger({
    roomId: id,
    kind: 'schedule',
    name: 'daily',
    intervalMinutes: 5,
    promptTemplate: 'check',
    targetAgent: worker.name,
  }).trigger;
  const scheduled = tm.fireTrigger(schedule.id, { source: 'schedule' });
  assert.deepEqual(store.listRoomMessages(id).find((m) => m.id === scheduled.messageId).routedSeatIds, [
    worker.id,
  ]);
  tm.close();
  console.log('PASS webhook notices, authorization, fixed recipients, revocation and schedule');
  fs.symlinkSync(root, join(dir, 'outside'));
  for (const path of ['outside/test', '../test', '.env', '.git/config', '/etc/passwd']) {
    await assert.rejects(run(Array(3).fill({ ...write, path })), /连续三次/);
  }
  assert.equal(fs.existsSync(file), false);
  await run([write, () => '中途退出']);
  assert.equal(fs.existsSync(file), false);
  await run([{ ...write, content: 'let a = ;' }, deliver, write, deliver]);
  assert.equal(fs.readFileSync(file, 'utf8'), write.content);
  const edit = { action: 'edit', path: 'main.js', oldText: '1', newText: '2' };
  await run([read, edit, deliver]);
  assert.match(fs.readFileSync(file, 'utf8'), /2/);
  await run([read, { action: 'delete', path: 'main.js' }, deliver]);
  assert.equal(fs.existsSync(file), false);
  await run([write, deliver, () => '停止'], {
    progress(msg) {
      if (msg.includes('deliver')) fs.writeFileSync(file, 'external');
    },
  });
  assert.equal(fs.readFileSync(file, 'utf8'), 'external');
  store.updateAgent(worker.id, { permissionLevel: 'read_only' });
  await assert.rejects(run([read, write, write, write]), /连续三次/);
  store.updateAgent(worker.id, { permissionLevel: 'full' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'external');
  fs.unlinkSync(file);
  console.log(
    'PASS opt-in, path restrictions, discard, syntax repair, create/edit/delete, conflict and read-only',
  );
  fs.writeFileSync(file, write.content);
  fs.writeFileSync(join(dir, 'old.md'), 'old');
  const changes = await run([
    read,
    edit,
    { action: 'read', path: 'old.md' },
    { action: 'delete', path: 'old.md' },
    { action: 'write', path: 'new.md', content: 'new' },
    deliver,
  ]);
  const receipt = store.sendMessage({
    roomId: id,
    senderName: worker.name,
    senderType: 'agent',
    workflowReceipt: true,
    cloudDelivery: changes.cloudDelivery,
    content: changes.reply,
  });
  assert.deepEqual(
    receipt.cloudDelivery.files.map((f) => f.change),
    ['modified', 'deleted', 'created'],
  );
  assert.equal(cloudDeliveryAction(id, receipt.id, false).changes[0].before, write.content);
  fs.writeFileSync(join(dir, 'new.md'), 'newer');
  assert.throws(() => cloudDeliveryAction(id, receipt.id, true), /已变化/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'let a = 2;');
  fs.writeFileSync(join(dir, 'new.md'), 'new');
  cloudDeliveryAction(id, receipt.id, true);
  assert.equal(fs.existsSync(join(dir, 'new.md')), false);
  assert.equal(fs.readFileSync(join(dir, 'old.md'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(file, 'utf8'), write.content);
  assert.throws(() => cloudDeliveryAction(id, receipt.id, true), /已恢复/);
  assert.equal(receipt.cloudDelivery.steps.length, 6);
  fs.unlinkSync(file);
  console.log('PASS delivery comparison, conflict rejection, rollback and replay protection');
  const cancel = new AbortController();
  await assert.rejects(
    run([write, deliver], {
      signal: cancel.signal,
      progress() {
        cancel.abort();
      },
    }),
    /abort/i,
  );
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(run(Array(16).fill({ action: 'list' })), /16轮/);
  await assert.rejects(
    run([write, deliver], {
      progress() {
        store.updateRoom(id, { cloudWork: false });
      },
    }),
    /权限/,
  );
  assert.equal(fs.existsSync(file), false);
  store.updateRoom(id, { cloudWork: true });
  console.log('PASS cancellation, budget and permission revocation');
  const checks = join(root, 'data', 'cloud-checks.json');
  const verifier = join(root, 'verify.cjs');
  fs.mkdirSync(join(root, 'data'), { recursive: true });
  fs.writeFileSync(
    verifier,
    `if(!require('node:fs').readFileSync('index.html','utf8').includes('Welcome')) process.exit(1)`,
  );
  fs.writeFileSync(checks, JSON.stringify({ [id]: { folder: dir, command: [process.execPath, verifier] } }));
  await run([{ ...write, path: 'index.html', content: '<html>Wrong</html>' }, deliver, () => '停止']);
  assert.equal(fs.existsSync(join(dir, 'index.html')), false);
  const askReview = () => store.sendMessage({
    roomId: id, senderType: 'agent', senderName: lead.name,
    content: '@Builder @Inspector 请分别复核页面和交互。',
  });
  const blocked = askReview();
  store.setDelivery(blocked, worker, 'skipped');
  assert.ok(!blocked.roundupId);
  store.setDelivery(blocked, reviewer, 'failed');
  const report = store.listRoomMessages(id).find(m => m.roundupFor === blocked.id);
  assert.ok(report && report.content.includes('已跳过') && report.content.includes('处理失败'));
  assert.deepEqual(report.routedSeatIds, [lead.id]);
  store.setDelivery(blocked, reviewer, 'failed');
  assert.equal(store.listRoomMessages(id).filter(m => m.roundupFor === blocked.id).length, 1);
  store.setDelivery(report, lead, 'skipped');
  const packet = '[DISPATCH]\nBuilder | 检查余额逻辑 | 只读 | 说明拒绝条件\nInspector | 核对交易文案 | 只读 | 给出反例\n[/DISPATCH]';
  const dispatch = content=>store.sendMessage({roomId:id,senderType:'agent',senderName:lead.name,content});
  store.updateRoom(id,{mode:'orchestrated',leadName:lead.name});
  for(const invalid of [packet.replace('Inspector','Builder'),packet.replace('Inspector','Missing'),packet.slice(0,-2)])
    assert.deepEqual(dispatch(invalid).routedSeatIds,[]);
  const slow=dispatch(packet);
  assert.equal(dispatch(packet).id,slow.id);
  assert.deepEqual(slow.routedSeatIds,[worker.id,reviewer.id]);
  const reply=(a,content)=>store.sendMessage({roomId:id,senderName:a.name,senderType:'agent',replyToId:slow.id,content});
  assert.deepEqual(reply(worker,'检查结束，@Inspector 请再核对。').routedSeatIds,[]);
  assert.ok(!slow.roundupId);
  store.flushOverdueDispatches(slow.createdAt+181000);
  assert.ok(slow.roundupId);
  assert.deepEqual(reply(reviewer,'已完成。@Lead 请确认。').routedSeatIds,[]);
  assert.equal(store.listRoomMessages(id).filter(m=>m.roundupFor===slow.id).length,1);
  store.setDelivery(store.listRoomMessages(id).find(m=>m.id===slow.roundupId),lead,'skipped');
  store.updateRoom(id,{mode:'roundtable'});
  initCliAutoWake();
  const site = { action: 'write', path: 'index.html', content: '<html><body>Welcome</body></html>' };
  queue.push(site, deliver, { action: 'read', path: site.path }, { action: 'approve', note: '核对首页通过' });
  const task = store.createTask({
    roomId: id,
    title: '创建主页',
    acceptanceCriteria: '显示 Welcome',
    createdBy: 'Human',
    assignee: worker.name,
    reviewer: reviewer.name,
  });
  for (let i = 0; i < 100 && task.status !== 'done'; i++) await delay(50);
  if (task.status !== 'done')
    console.log(
      queue,
      store
        .listRoomMessages(id)
        .slice(-6)
        .map((m) => m.content),
    );
  assert.equal(task.status, 'done');
  assert.equal(fs.readFileSync(join(dir, site.path), 'utf8'), site.content);
  assert.match(task.result, /本机预设验收通过/);
  fs.unlinkSync(checks);
  assert.equal(queue.length, 0);
  console.log('PASS local API adapter, automatic assignment, delivery and independent review without MCP');
  const { upsertMuseCloudAccount } = await import('../server/dist/muse-cloud/store.js');
  const account = upsertMuseCloudAccount({ name: 'Mock Muse', cookieInput: 'session=fixture' });
  const muse = store.registerAgent({
    roomId: id,
    name: 'MuseWorker',
    clientType: 'muse',
    providerId: account.id,
    permissionLevel: 'full',
  });
  museQueue.push(write, deliver, read, edit, deliver);
  queue.push(read, { action: 'changes', note: '改为2' }, read, { action: 'approve', note: '2 已验证' });
  await run(
    [
      {
        action: 'assign',
        title: '制作脚本',
        criteria: '变量为2',
        assignee: muse.name,
        reviewer: reviewer.name,
      },
      () => '已派单',
    ],
    { agent: lead },
  );
  const second = store.listTasks(id).find((t) => t.title === '制作脚本');
  assert.ok(second);
  for (let i = 0; i < 100 && second.status !== 'done'; i++) await delay(50);
  if (second.status !== 'done')
    console.log(
      store
        .listRoomMessages(id)
        .slice(-6)
        .map((m) => m.content),
    );
  assert.equal(second.status, 'done');
  const last = store
    .listRoomMessages(id)
    .filter((m) => m.cloudDelivery?.taskId === second.id)
    .at(-1);
  assert.ok(last);
  assert.throws(() => cloudDeliveryAction(id, last.id, true), /验收状态/);
  assert.deepEqual(sessions, [undefined, ...Array(4).fill('test-thread')]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'let a = 2;');
  console.log('PASS Muse session → API reviewer → automatic rework → verified approval');
  store.updateRoom(id, { cloudWork: false, mode: 'roundtable', turnLock: 50 });
  reviewing = true;
  const request = askReview();
  for (let i = 0; i < 100; i++) {
    if (request.roundupId && store.listRoomMessages(id).some(m => m.replyTo?.id === request.roundupId)) break;
    await delay(50);
  }
  assert.equal(request.delivery[worker.id].status, 'done');
  assert.equal(request.delivery[reviewer.id].status, 'skipped');
  assert.equal(reviewPrompts.length, 3);
  assert.ok(reviewPrompts[2].includes('本地检查已通过') && reviewPrompts[2].includes('已跳过'));
  assert.equal(store.listRoomMessages(id).filter(m => m.replyTo?.id === request.roundupId && m.senderName === lead.name).length, 1);
  console.log('PASS two API reviewers, silent PASS, one requester wake and failed review receipts');
  reviewPrompts.length=0;
  store.updateRoom(id,{mode:'orchestrated',leadName:lead.name});
  const batch=dispatch(packet);
  for(let i=0;i<120&&reviewPrompts.length<3;i++)await delay(50);
  assert.equal(reviewPrompts.length,3);
  assert.equal(peak,2);
  const builder=reviewPrompts.find(x=>x.includes('协作成员「Builder」'));
  assert.ok(builder.includes('检查余额逻辑')&&!builder.includes('核对交易文案'));
  assert.ok(reviewPrompts[2].includes('已跳过')&&reviewPrompts[2].includes('本地检查已通过'));
  assert.equal(store.listRoomMessages(id).filter(m=>m.roundupFor===batch.id).length,1);
  const {brief}=await import('../server/dist/chat-packets.js');
  const body='结论通过'+'长'.repeat(1985)+' src/a.ts';
  assert.ok(brief(body).includes('src/a.ts')&&brief(body).length<=350);
  console.log('PASS dispatch, isolation, timeout, late answer, 2 workers + 1 lead, history chars',8*body.length,'->',8*brief(body).length);
  const other=upsertMuseCloudAccount({name:'Second',cookieInput:'session=other'});
  const askMuse=async()=>{
    const msg=store.sendMessage({roomId:id,senderName:'User',senderType:'human',content:'@MuseWorker 核对 '+Math.random()});
    for(let i=0;i<100&&!['done','failed'].includes(msg.delivery?.[muse.id]?.status);i++)await delay(20);
    return msg.delivery?.[muse.id]?.status;
  };
  assert.equal(await askMuse(),'done');
  const chain=dispatch('[DISPATCH REPORT]\nBuilder | 独立验证甲 | 只读 | 证据\nMuseWorker | 核实上游 | 只读 | 比对 | Builder\n[/DISPATCH]');
  for(let i=0;i<150&&!chain.roundupId;i++)await delay(20);
  const joined=store.listRoomMessages(id).find(m=>m.roundupFor===chain.id);
  assert.ok(joined?.reportOnly && joined.content.includes('复核通过'));
  assert.deepEqual(joined.routedSeatIds,[]);
  console.log('PASS API → Muse dependency with direct report and no extra lead turn');
  assert.equal(await askMuse(),'done');
  store.updateAgent(muse.id,{providerId:other.id});
  assert.equal(await askMuse(),'done');
  upsertMuseCloudAccount({id:other.id,name:other.name,cookieInput:'session=changed'});
  assert.equal(await askMuse(),'done');
  upsertMuseCloudAccount({id:other.id,name:other.name,enabled:false});
  assert.equal(await askMuse(),'failed');
  assert.deepEqual(chatSessions,[[account.id,undefined],[account.id,'chat-'+account.id],[other.id,undefined],[other.id,undefined]]);
  console.log('PASS native system/user split, Muse sticky thread, account change, login change and disabled binding');
} finally {
  api.close();
  process.chdir(cwd);
  fs.rmSync(root, { recursive: true, force: true });
}

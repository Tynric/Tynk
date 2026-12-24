import { chromium } from '../v2/node_modules/playwright-core/index.mjs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const root = process.env.TYNK_TEST_BUILD || '.';
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path.startsWith('/api/')) {
    res.writeHead(req.method === 'GET' ? 200 : 405, { 'Content-Type': 'application/json' });
    if (path === '/api/health') {
      return res.end(JSON.stringify({
        mcpUrl: 'http://127.0.0.1/mcp', installedClis: { gemini: 'fixture', codex: 'fixture' },
      }));
    }
    return res.end(JSON.stringify(path === '/api/auth/status' ? { authenticated: true } : {}));
  }
  try {
    const file = path === '/' ? 'index.html' : path;
    const data = await readFile(join(root, 'web/dist', file));
    res.setHeader(
      'Content-Type',
      {
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.html': 'text/html',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
      }[extname(file)] || 'application/octet-stream',
    );
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({
  executablePath: process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
});
try {
  const page = await browser.newPage({ viewport: { width: 1300, height: 830 } });
  page.setDefaultTimeout(5500);
  let usage = 0;
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/usage') usage++;
  });
  const errors = [];
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  await page.addInitScript(() => {
    localStorage.setItem('rt_user_prefs', JSON.stringify({ language: 'zh', userName: '我' }));
    const rooms = ['工作台体验优化', '数据分析平台', '移动端适配', '产品设计'].map((name, i) => ({
      id: i ? 'room-' + i : 'room-main',
      name,
      workspacePath: '/tmp/test-only', paused: i === 2,
      createdAt: i,
      leadName: 'Codex',
      turnLock: 12,
      autoTurnsUsed: 1,
      seqCounter: i ? 0 : 300,
    }));
    const agents = ['Codex', 'Muse', 'Grok', 'Claude', 'Gemini'].map((name, i) => ({
      id: 'ag-' + i,
      roomId: 'room-main',
      name,
      clientType: ['codex', 'muse', 'grok', 'claude-code', 'gemini-cli'][i],
      status: i === 4 ? 'offline' : 'online',
      messageCount: 42,
    }));
    const contents = [
      '能把项目里最影响使用体验的问题整理一下吗？',
      '我看了最近的协作记录，建议先解决这两件事。\n\n- **对话切换**。保留每个项目的草稿，减少重复输入。\n- **进展查看**。把等待确认的任务放在前面。',
      '我来检查消息同步和历史加载，完成后会把结果发到这里。',
      '先从聊天开始，保留地图和进展的入口。',
      '已完成第一轮调整。现在可以在同一个工作区里切换项目、查看任务和搜索对话。\n\n下一步会验证长对话下的输入体验。',
    ];
    const messages = Array.from({ length: 300 }, (_, i) => {
      const agent = [null, agents[0], agents[1], null, agents[0]][i % 5];
      return {
        id: String(i),
        seq: i + 1,
        senderName: agent?.name || '我',
        senderType: agent ? 'agent' : 'human',
        clientType: agent?.clientType,
        roomId: 'room-main',
        mentions: [],
        tags: i === 10 ? ['DECISION'] : [],
        createdAt: Date.now() - (300 - i) * 60000,
        content: i === 10 ? '早期导航讨论' : contents[i % 5],
      };
    });
    window.snapshot = {
      rooms,
      agents,
      messages,
      tasks: [],
      mapNodes: [],
      mapEdges: [],
      artifacts: [],
      resources: [],
    };
    window.EventSource = class extends EventTarget {
      constructor() {
        super();
        window.events = this;
        setTimeout(() => window.emit('snapshot', window.snapshot), 0);
      }
      close() {}
    };
    window.emit = (name, data) =>
      window.events.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) }));
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const box = page.locator('footer textarea');
  await box.waitFor();
  await page.waitForTimeout(300);
  const shot = (name) => page.screenshot({ path: join(tmpdir(), 'tynk-' + name + '.png') });
  await shot(process.env.BASELINE ? 'before' : 'after');
  console.log(
    await page.evaluate(async () => {
      const t = document.querySelector('footer textarea');
      const samples = [];
      for (let i = 0; i < 14; i++) {
        await new Promise(requestAnimationFrame);
        const start = performance.now();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(
          t,
          'x'.repeat(i + 1),
        );
        t.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
        document.body.getBoundingClientRect();
        samples.push(performance.now() - start);
      }
      return {
        mounted: document.querySelectorAll('[id^=tynk-msg-]').length,
        dom: document.querySelectorAll('*').length,
        medianMs: samples.sort((a, b) => a - b)[7],
        maxMs: samples.at(-1),
      };
    }),
  );
  if (!process.env.BASELINE) {
    const title = (t) => page.getByTitle(t, { exact: true });
    const mounted = page.locator('[id^=tynk-msg-]');
    const timeline = page.locator('.timeline');
    assert.equal(await mounted.count(), 40);
    const lastReply = page.locator('#tynk-msg-299');
    const myBubble = await page.locator('#tynk-msg-298 .turn-body').boundingBox();
    const theirBubble = await lastReply.locator('.turn-body').boundingBox();
    assert.ok(myBubble.x > theirBubble.x && myBubble.y + myBubble.height < theirBubble.y);
    await page.evaluate(() => {
      window.snapshot.messages[299].delivery = {'ag-0': {name:'Codex',status:'skipped'}};
      window.emit('snapshot', window.snapshot);
    });
    await lastReply.getByText(/Codex · 已跳过/).waitFor();
    const original = await page.evaluate(() => {
      const message = window.snapshot.messages[299];
      delete message.delivery;
      const saved = message.content;
      message.content = Array.from({ length: 30 }, (_, i) => `${i + 1}. 进展更新`).join('\n');
      window.emit('snapshot', window.snapshot);
      return saved;
    });
    const expand = lastReply.getByRole('button', { name: '展开全文' });
    await expand.waitFor();
    const folded = await lastReply.boundingBox();
    await expand.click();
    await page.waitForTimeout(100);
    const opened = await lastReply.boundingBox();
    assert.ok(opened.height > folded.height && Math.abs(opened.y - folded.y) < 2);
    await lastReply.locator('.chat-expand').click();
    await page.evaluate((saved) => {
      window.snapshot.messages[299].content = saved;
      window.emit('snapshot', window.snapshot);
    }, original);
    await lastReply.locator('.chat-expand').waitFor({ state: 'detached' });
    console.log('PASS  chat bubble alignment and long reply expansion with stable scroll position');
    await page.route('**/api/rooms/room-main/deliveries/299/*', route => route.fulfill({json:route.request().url().endsWith('/preview') ?
      {changes:[{path:'test.md',before:'旧文件内容',after:'新文件内容'}],blocked:''}:{restored:true}}));
    await page.evaluate(()=>{
      window.snapshot.messages[299].cloudDelivery={id:'fixture',turns:3,steps:[{action:'read',ok:true},{action:'edit',ok:true},{action:'deliver',ok:true}],tested:false,files:[{path:'test.md',change:'modified',check:'非空文本'}]};
      window.emit('snapshot',window.snapshot);
    });
    await lastReply.getByText('执行记录').click();
    await lastReply.getByText('提交交付').waitFor();
    await lastReply.getByText('查看文件改动').click();
    const comparison=page.getByRole('dialog',{name:'交付对比'});
    await comparison.getByText('旧文件内容').waitFor();
    await comparison.getByText('新文件内容').waitFor();
    page.once('dialog',d=>void d.accept());
    await comparison.getByText('恢复交付前版本').click();
    await lastReply.getByText('已恢复原文件').waitFor();
    await page.evaluate(()=>{
      delete window.snapshot.messages[299].cloudDelivery;
      window.emit('snapshot',window.snapshot);
    });
    console.log('PASS delivery comparison dialog and confirmed restore');
    const jobsUrl='**/api/rooms/room-main/cloud-jobs';
    await page.route(jobsUrl, route=>route.fulfill({json:{jobs:[0,1,2].map(i=>({
      id:'work-'+i,agent:'ag-'+i,running:true,files:0,turn:i,queued:0
    }))}}));
    const setCloud = enabled => page.evaluate(value=>{
      window.snapshot.rooms[0].cloudWork=value;
      window.emit('snapshot',window.snapshot);
    },enabled);
    await setCloud(true);
    const bar=page.getByRole('group',{name:'执行中的任务'});
    await bar.waitFor();
    const instruction=bar.getByRole('textbox',{name:'补充执行要求'});
    for(const width of [1300,390]){
      await page.setViewportSize({width,height:830});
      const size=await bar.evaluate(el=>el.parentElement.getBoundingClientRect().height);
      console.log('Three active jobs',width,'px, collapsed height',size);
      assert.ok(size<=54);
      assert.equal(await instruction.count(),0);
      await bar.getByRole('button',{name:'Codex'}).click();
      await instruction.fill('保留草稿');
      await bar.getByRole('button',{name:'Muse'}).click();
      assert.equal(await instruction.inputValue(),'');
      await bar.getByRole('button',{name:'Codex'}).click();
      assert.equal(await instruction.inputValue(),'保留草稿');
      await instruction.press('Escape');
      assert.equal(await instruction.count(),0);
    }
    await page.setViewportSize({width:1300,height:830});
    await setCloud(false);
    await bar.waitFor({state:'detached'});
    await page.unroute(jobsUrl);
    console.log('PASS running tasks share one row, switch members, preserve drafts and collapse');
    const collaboration=page.getByRole('button',{name:'协作',exact:true});
    const musePanel={accounts:[{key:'m1',name:'Muse 1'}],active:1,rules:[],logs:[],pending:[]};
    await page.route('**/api/rooms/room-main/muse-approvals',route=>{
      if(route.request().method()==='POST'){
        const {op,host,account,mode,seat,id}=route.request().postDataJSON();
        if(op==='global')musePanel.global=mode;
        else if(op==='member')musePanel.overrides=[{seat,mode}];
        else if(op==='remember'){
          assert.equal(id,'site');
          musePanel.pending=[];
        }
        else if(op==='once'||op==='deny')musePanel.pending=musePanel.pending.filter(i=>i.id!==id);
        else {
        assert.equal(account,'m1');
        assert.equal(host,'docs.example.org');
        musePanel.rules=op==='trust'?[{account,host}]:[];}
      }
      return route.fulfill({json:musePanel});
    });
    await collaboration.click();
    const approvals=page.locator('details').filter({hasText:'Muse 自动审批'}).first();
    await approvals.locator('summary').first().click();
    await approvals.getByLabel('完整域名').fill('docs.example.org');
    page.once('dialog',d=>void d.accept());
    await approvals.getByText('信任站点',{exact:true}).click();
    await approvals.getByText('Muse 1 · docs.example.org').waitFor();
    await approvals.getByText('撤销',{exact:true}).click();
    await approvals.getByText('Muse 1 · docs.example.org').waitFor({state:'detached'});
    await approvals.locator('summary').first().click();
    console.log('PASS Muse site rule and revocation in chat');

    const cloud = page.getByRole('checkbox', { name: /云端 AI 项目协作/ });
    assert.equal(await cloud.isChecked(), false);
    const updates = [];
    await page.route('**/api/rooms/room-main', async route => {
      const patch = route.request().postDataJSON();
      updates.push(patch);
      await route.fulfill({ json: patch });
      await page.evaluate(patch => {
        Object.assign(window.snapshot.rooms[0], patch);
        window.emit('snapshot', window.snapshot);
      }, patch);
    });
    await cloud.click();
    await page.waitForSelector('label:has-text("云端 AI 项目协作") input:checked');
    await cloud.click();
    await page.waitForSelector('label:has-text("云端 AI 项目协作") input:not(:checked)');
    assert.deepEqual(updates, [{ cloudWork: true }, { cloudWork: false }]);
    const guided=page.getByRole('checkbox',{name:/团队自主协作/});
    await guided.click();
    await page.waitForSelector('label:has-text("团队自主协作") input:checked');
    await page.getByRole('combobox',{name:'每个目标执行上限'}).selectOption('32');
    await page.waitForFunction(()=>window.snapshot.rooms[0].teamLimit===32);
    const api=page.getByRole('checkbox',{name:/允许自动调用 API/});
    await api.click();
    await page.waitForFunction(()=>window.snapshot.rooms[0].teamApi===true);
    await api.click();
    await page.waitForFunction(()=>window.snapshot.rooms[0].teamApi===false);
    await guided.click();
    await page.waitForFunction(()=>window.snapshot.rooms[0].teamLimit===0);
    assert.deepEqual(updates.slice(2),[{teamLimit:16},{teamLimit:32},{teamApi:true},{teamApi:false},{teamLimit:0}]);
    await page.keyboard.press('Escape');
    await cloud.waitFor({state:'hidden'});
    await collaboration.click();
    await cloud.waitFor();
    await page.locator('.workspace-title h1').click();
    await cloud.waitFor({state:'hidden'});
    await page.unroute('**/api/rooms/room-main');
    console.log('PASS chat collaboration controls, permissions, limit and dismissal');
    const endpoint='**/api/rooms/room-main/team';
    await page.route(endpoint, route=>route.fulfill({json:{value:true}}));
    const card=async (task,label,op) => {
      await page.evaluate(task=>{
        window.snapshot.rooms[0].team={id:'room-main',mode:'auto',agents:[],notes:[],runs:[],assets:[],tasks:[
          {id:'item',title:'设计草稿',kind:'work',goal:'item',revision:1,requires:[],reviews:[],skip:[],...task}
        ]};
        window.emit('snapshot',window.snapshot);
      }, {guided:true,...task});
      const request=page.waitForRequest(endpoint);
      await page.getByRole('button',{name:label,exact:true}).click({timeout:4000});
      assert.equal((await request).postDataJSON().op,op);
    };
    await card({kind:'plan',phase:'approval',proposal:[{title:'设计',criteria:'完成',kind:'work',dependsOn:[],risk:'normal'}]},'批准并执行','approve_plan');
    await card({phase:'blocked',question:{text:'配色',token:'decision',choices:['蓝色']}},'蓝色','answer');
    await card({phase:'approval',finalGate:true},'整体验收通过','accept_goal');
    await card({phase:'approval',risk:'high',source:{request:'298',summary:'299'}},'批准执行','approve');
    await page.evaluate(()=>{
      const team=window.snapshot.rooms[0].team;
      team.tasks[0].phase='review';
      team.tasks[0].worker='a';
      team.agents=[{id:'a',name:'小唐',rights:['code','review']},{id:'b',name:'小许',rights:['review'],connection:'fixture'}];
      window.emit('snapshot',window.snapshot);
    });
    await page.getByText(/还需 2 份独立复核/).waitFor();
    const confirmIdentity=page.waitForRequest(endpoint);
    await page.getByLabel('小许 的账号关系').selectOption('new');
    assert.deepEqual((await confirmIdentity).postDataJSON(),{op:'identity',task:'item',revision:1,member:'b',ref:'fixture'});
    await page.getByRole('button',{name:'暂不增员'}).click();
    await page.getByText('暂不增员，继续等待').waitFor();
    console.log('PASS chat review source, authorization, identity confirmation and declined invitation');
    await page.evaluate(()=>{
      const t=window.snapshot.rooms[0].team;
      t.teamLimit=16;
      t.agents=[{id:'a',name:'设计师'},{id:'b',name:'评审员'}];
      t.tasks=[
        {id:'g',goal:'g',title:'首页设计',criteria:'可用',kind:'plan',phase:'done',guided:true,requires:[],reviews:[]},
        {id:'w',goal:'g',title:'首页',criteria:'窄屏可用',kind:'work',phase:'done',worker:'a',result:'已完成首页',evidence:'390px 通过',revision:2,requires:[],reviews:[{version:1,by:'b',pass:false,note:'修正边距'},{version:2,by:'b',pass:true,note:'边距合格'}]},
        {id:'g-final',goal:'g',title:'整体验收',guided:true,finalGate:true,kind:'work',phase:'approval',requires:['w'],reviews:[],revision:1}
      ];
      t.runs=[{task:'w',step:'execute'},{task:'w',step:'review'},{task:'w',step:'integrate'}];
      window.emit('snapshot',window.snapshot);
    });
    const live=page.getByRole('region',{name:'实时执行'});
    await live.locator('button[aria-expanded]').click();
    await live.getByText('执行 2/16 次').waitFor();
    assert.equal(await live.getByRole('progressbar').getAttribute('value'),'1');
    await live.getByText('去处理',{exact:true}).click();
    await page.waitForFunction(()=>document.activeElement?.id==='team-action-g-final');
    const download=page.waitForEvent('download');
    await page.getByText('下载交付报告',{exact:true}).click();
    const report=await readFile(await (await download).path(),'utf8');
    for(const expected of ['尚未通过','390px 通过','评审员 · 退回 · 修正边距','边距合格','执行 2 次','写回尝试 1 次'])assert.ok(report.includes(expected),expected);
    console.log('PASS per-goal counts, approval navigation, independent review and handoff report');
    await page.evaluate(()=>{delete window.snapshot.rooms[0].team;window.emit('snapshot',window.snapshot)});
    await page.unroute(endpoint);
    console.log('PASS plan, decision and acceptance cards');
    const before = usage;
    const roster = async () => { if (!await page.locator('.members').count()) await page.locator('.roster-toggle').first().click() };
    await roster();
    await page.locator('.members').getByText('Codex', { exact: true }).click({ button: 'right' });
    await title('刷新额度').waitFor();
    await page.waitForTimeout(300);
    assert.equal(usage - before, 1);
    await page.keyboard.press('Escape');
    await title('刷新额度').waitFor({ state: 'hidden' });
    await page.locator('.members').getByText('Muse',{exact:true}).click({button:'right'});
    const memberMode=page.getByRole('combobox',{name:'本项目成员'});
    await memberMode.selectOption('manual');
    await page.waitForFunction(()=>document.body.innerText.includes('待审批的读取每次都询问'));
    page.once('dialog',d=>void d.accept());
    await page.getByRole('combobox',{name:'全局默认'}).selectOption('managed');
    await page.waitForFunction(()=>document.querySelector('fieldset select')!==null);
    await page.waitForTimeout(150);
    assert.equal(await memberMode.inputValue(),'manual');
    assert.equal(musePanel.global,'managed');
    assert.equal(musePanel.overrides[0].seat,'ag-1');
    await page.keyboard.press('Escape');
    musePanel.pending=['ask1','ask2'].map(id=>({id,member:'Muse',seat:'ag-1',method:'GET',host:'docs.example.org',account:'m1',mode:'manual',eligible:true,canDeny:true}));
    await box.fill('保留输入');
    await page.evaluate(()=>window.dispatchEvent(new Event('muse-mode')));
    await page.getByText(/收起审批/).click();
    await page.getByText(/展开审批/).click();
    await page.getByRole('button',{name:'拒绝',exact:true}).first().click();
    await page.getByText('收起审批 · 1').waitFor();
    await page.getByRole('button',{name:'仅允许一次',exact:true}).click();
    await page.getByText(/收起审批/).waitFor({state:'detached'});
    musePanel.pending=[{id:'files',member:'Muse',seat:'ag-1',method:'files.upload',host:'remote_storage',account:'m1',mode:'managed',eligible:true,canDeny:true,uploadPreview:'1: report.pdf (128 B)'}];
    await page.evaluate(()=>window.dispatchEvent(new Event('muse-mode')));
    await page.getByText('1: report.pdf (128 B)').waitFor();
    assert.equal(await page.getByText('为此成员信任站点').count(),0);
    await page.getByRole('button',{name:'同意本次上传'}).click();
    await page.getByText(/收起审批/).waitFor({state:'detached'});
    musePanel.allSessions=true;
    musePanel.pending=[{id:'peer',room:'*',member:'Muse',seat:'global',method:'peer.receive_files',host:'peer_file_receipt',account:'m1',mode:'managed',eligible:true,canDeny:true,receivePreview:'Alice · report.pdf'}];
    await page.evaluate(()=>window.dispatchEvent(new Event('muse-mode')));
    await page.getByText('Alice · report.pdf').waitFor();
    assert.equal(await page.getByText('为此成员信任站点').count(),0);
    assert.equal(await page.getByText('全局信任此站点').count(),0);
    await page.getByRole('button',{name:'同意本次接收'}).click();
    await page.getByText(/收起审批/).waitFor({state:'detached'});
    musePanel.pending=[{id:'site',member:'Muse',room:'*',method:'GET',host:'trust.example.org',account:'m1',mode:'managed',eligible:true,canRemember:true}];
    await page.evaluate(()=>window.dispatchEvent(new Event('muse-mode')));
    page.once('dialog',d=>void d.accept());
    await page.getByRole('button',{name:'全局信任此站点'}).click();
    await page.getByText(/收起审批/).waitFor({state:'detached'});
    musePanel.pending=[{id:'hidden',member:'Muse',room:'*',method:'GET',host:'manual.example.org',account:'m1',eligible:false}];
    await page.evaluate(()=>window.dispatchEvent(new Event('muse-mode')));
    await page.getByRole('button',{name:'暂时隐藏'}).click();
    await page.getByText(/收起审批/).waitFor({state:'detached'});
    assert.equal(musePanel.pending.length,1);
    musePanel.pending=[];
    assert.equal(await box.inputValue(),'保留输入');
    await box.fill('');
    console.log('PASS Muse right-click defaults, member override, approval dock, collapse, deny and once with draft preserved');
    await page.getByRole('navigation').getByText('总控').click();
    await page.getByText('详细进展').click();
    await page.getByLabel('团队协作模式').waitFor();
    await page.getByRole('navigation').getByText('对话',{exact:true}).click();
    await box.fill('原始草稿');
    await title('数据分析平台').click();
    assert.equal(await box.inputValue(), '');
    await box.fill('项目二草稿');
    await shot('empty');
    await title('工作台体验优化').click();
    assert.equal(await box.inputValue(), '原始草稿');
    await roster();
    await page.locator('.members').getByText('Muse', { exact: true }).click();
    assert.equal(await box.inputValue(), '');
    await page.getByRole('checkbox').check();
    await box.fill('私密草稿');
    await title('返回群聊').click();
    assert.equal(await box.inputValue(), '原始草稿');
    await roster();
    await page.locator('.members').getByText('Muse', { exact: true }).click();
    assert.equal(await box.inputValue(), '私密草稿');
    assert.equal(await page.getByRole('checkbox').isChecked(), true);
    await title('返回群聊').click();
    await box.fill('@Mu');
    await page.locator('.mention-menu').getByRole('option', { name: /Muse/ }).waitFor();
    await box.press('Enter');
    assert.equal(await box.inputValue(), '@Muse ');
    await page.keyboard.press('Meta+k');
    const search = page.getByLabel('搜索项目、成员和消息');
    await search.fill('早期导航');
    await shot('search');
    await search.press('Enter');
    await page.locator('#tynk-msg-10').waitFor();
    await page.getByText('查看后续消息', { exact: false }).click();
    await page.locator('#tynk-msg-40').waitFor();
    await page.getByText('查看更早的消息', { exact: false }).click();
    await page.locator('#tynk-msg-10').waitFor();
    await title('回到最新消息').click();
    await page.locator('#tynk-msg-299').waitFor();
    await timeline.evaluate((t) => (t.scrollTop = 320));
    await title('回到最新消息').waitFor();
    await page.evaluate(() => {
      window.emit('agent_stream', {
        roomId: 'room-main',
        agentId: 'ag-0',
        agentName: 'Codex',
        clientType: 'codex',
        streamId: 's1',
        content: '同步中的文字',
      });
      window.snapshot.messages[281].content = '变更后的内容';
      window.snapshot.messages.push({ ...window.snapshot.messages[299], id: '300', content: '新回复' });
      window.emit('snapshot', window.snapshot);
    });
    await page.getByText('变更后的内容').waitFor();
    await page.waitForTimeout(100);
    assert.equal(await timeline.evaluate((t) => t.scrollTop), 320);
    await title('回到最新消息').getByText('1 条新消息').waitFor();
    await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view', { detail: 1 })));
    await page.getByLabel('团队协作模式').waitFor();
    await page.getByRole('navigation').getByText('对话',{exact:true}).click();
    assert.equal(await timeline.evaluate((t) => t.scrollTop), 320);
    await title('数据分析平台').click();
    await title('工作台体验优化').click();
    await title('回到最新消息').getByText('1 条新消息').waitFor();
    assert.equal(await timeline.evaluate((t) => t.scrollTop), 320);
    await title('回到最新消息').click();
    await page.locator('#tynk-msg-300').waitFor();
    await page.getByText('同步中的文字', { exact: false }).waitFor();
    await page.evaluate(() => window.emit('agent_stream', { streamId: 's1', done: true }));
    await title('筛选与状态').click();
    await page.getByRole('button', { name: '决策', exact: true }).click();
    assert.equal(await mounted.count(), 1);
    await title('筛选与状态').click();
    await page.getByText('清除筛选', { exact: false }).click();
    assert.equal(await mounted.count(), 40);
    await page.getByRole('navigation').getByText('总控').click();
    await page.getByText('详细进展', { exact: true }).click();
    await page.getByLabel('团队协作模式').waitFor();
    await page.getByRole('navigation').getByText('对话',{exact:true}).click();
    assert.equal(await box.inputValue(), '@Muse ');
    await page.evaluate(() => {
      const all = window.snapshot.messages;
      all[299].replyTo = { id: all[298].id, senderName: '我', preview: '测试' };
      all[298].delivery = {
        'ag-0': {
          name: 'Codex',
          status: 'done',
          receivedAt: all[298].createdAt + 70,
          firstAt: all[298].createdAt + 1300,
        },
      };
      window.emit('snapshot', window.snapshot);
    });
    await page.keyboard.press('Meta+j');
    const inbox = page.getByRole('dialog', { name: '通知中心' });
    await inbox.getByText('耗时', { exact: true }).click();
    await inbox.getByText('70 毫秒').waitFor();
    await inbox.getByText('1.3 秒').waitFor();
    await page.keyboard.press('Escape');
    await inbox.waitFor({ state: 'hidden' });
    const activity = title('通知中心  ⌘J');
    await page.evaluate(() => {
      window.snapshot.tasks.push({ id: 'notify-test', roomId: 'room-main', title: '通知测试', status: 'todo', createdAt: Date.now() });
      window.emit('snapshot', window.snapshot);
    });
    await activity.locator('span').waitFor();
    await activity.click();
    await inbox.getByRole('button', { name: '全部标为已读' }).click();
    await inbox.getByRole('button', { name: '关闭通知中心' }).click();
    await inbox.waitFor({ state: 'hidden' });
    assert.equal(await activity.locator('span').count(), 0);
    await activity.click();
    await inbox.getByRole('button', { name: '需处理', exact: true }).click();
    await inbox.getByText('通知测试').waitFor();
    await page.mouse.click(10, 10);
    await inbox.waitFor({ state: 'hidden' });
    await activity.click();
    await page.keyboard.press('Meta+j');
    await inbox.waitFor({ state: 'hidden' });
    await page.evaluate(() => {
      window.snapshot.tasks = window.snapshot.tasks.filter(t => t.id !== 'notify-test');
      window.emit('snapshot', window.snapshot);
    });
    console.log('PASS  activity close, Escape, backdrop, shortcut and unread badge');
    await page.keyboard.press('Meta+b');
    await title('展开侧栏  ⌘B').click();
    // Intercept every send. No external service, CLI or real user messages are involved.
    const sent = [];
    let offline = false;
    await page.route('**/api/rooms/*/messages', async (route) => {
      sent.push(route.request().postDataJSON());
      if (offline) return route.fulfill({ status: 409, json: { offline: ['Codex'] } });
      await route.fulfill({ status: 201, json: { ok: true } });
    });
    await title('移动端适配').click();
    await box.fill('这条消息还没有准备好');
    let prompt = '';
    page.once('dialog', (d) => {
      prompt = d.message();
      void d.dismiss();
    });
    await title('发送').click();
    assert.match(prompt, /恢复.*协作/);
    assert.equal(sent.length, 0);
    assert.equal(await box.inputValue(), '这条消息还没有准备好');
    await title('工作台体验优化').click();
    const sideRequests = [];
    await page.route('**/api/rooms/*/command', async (route) => {
      const body = route.request().postDataJSON();
      if (body.op !== 'side') return route.continue();
      sideRequests.push(body);
      await route.fulfill({ json: { answer: 'fixture-answer-' + sideRequests.length, engine: body.engine } });
    });
    const side = page.locator('dialog.side-dialog[open]');
    const openSide = async () => {
      await box.fill('/side');
      await page.locator('.command-list').waitFor();
      await box.press('Enter');
      await side.waitFor();
    };
    const askSide = async (question) => {
      const count = sideRequests.length;
      await side.getByLabel('侧聊问题').fill(question);
      await side.getByRole('button', { name: /^发给 / }).click();
      await side.getByText('fixture-answer-' + (count + 1), { exact: true }).waitFor();
      return sideRequests.at(-1);
    };
    await openSide();
    assert.equal((await askSide('general-context')).engine, 'gemini');
    await side.getByRole('button', { name: '关闭', exact: true }).click();
    // Select a private recipient in the group composer. Losing the seat must
    // block both clicking Send and the keyboard shortcut, preserving the draft.
    await title('选择一位成员，默认私聊').click();
    await page.getByRole('listbox', { name: '选择单独对话成员' }).getByRole('option').filter({ hasText: 'Muse' }).click();
    await openSide();
    assert.equal(await side.locator('.side-log pre').count(), 0);
    assert.doesNotMatch((await askSide('private-muse')).text, /general-context|fixture-answer/);
    await side.getByLabel('选择执行引擎').selectOption('codex');
    assert.equal(await side.locator('.side-log pre').count(), 0);
    const otherEngine = await askSide('codex-only');
    assert.equal(otherEngine.engine, 'codex');
    assert.doesNotMatch(otherEngine.text, /private-muse|fixture-answer/);
    await side.getByLabel('选择执行引擎').selectOption('auto');
    const sameEngine = await askSide('private-followup');
    assert.match(sameEngine.text, /private-muse/);
    assert.doesNotMatch(sameEngine.text, /codex-only|general-context/);
    await side.getByRole('button', { name: '关闭', exact: true }).click();
    await box.fill('仅 Muse 可见的草稿');
    await page.evaluate(() => {
      window.snapshot.agents[1].muted = true;
      window.emit('snapshot', window.snapshot);
    });
    await page.getByText(/收件人不可用，已保留草稿/).waitFor();
    assert.equal(await title('发送').isDisabled(), true);
    await box.press('Enter');
    assert.equal(await box.inputValue(), '仅 Muse 可见的草稿');
    assert.equal(sent.length, 0);
    await page.evaluate(() => {
      window.snapshot.agents[1].muted = false;
      window.emit('snapshot', window.snapshot);
    });
    await page.getByText(/收件人不可用，已保留草稿/).waitFor({ state: 'hidden' });
    await box.fill('');
    await title('切回群聊').click();
    await openSide();
    const general = await askSide('general-followup');
    assert.match(general.text, /general-context/);
    assert.doesNotMatch(general.text, /private-muse|private-followup|codex-only/);
    await side.getByRole('button', { name: '关闭', exact: true }).click();
    console.log('PASS  side chat history isolated by recipient and actual engine');
    await page.evaluate(() => {
      const m = window.snapshot.messages[299];
      window.snapshot.messages.push(
        {
          ...m,
          id: 'private-in',
          senderName: 'Muse',
          whisperTo: '我',
          mentions: ['Grok'],
          content: '私聊给我，提到 @Grok',
        },
        {
          ...m,
          id: 'private-out',
          senderType: 'human',
          senderName: '我',
          whisperTo: 'Muse',
          content: '给 Muse 的私聊',
        },
      );
      window.emit('snapshot', window.snapshot);
    });
    await page.locator('#tynk-msg-private-in').waitFor();
    await page.keyboard.press('Meta+k');
    await search.fill('给 Muse 的私聊');
    await page.getByText('没有匹配的结果').waitFor();
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      window.snapshot.resources.push({
        roomId: 'room-main', id: 'test-archive', name: '公开纪要.md',
        content: '归档中的讨论记录', archiveCount: 4, uploadedBy: 'System', createdAt: Date.now(),
      });
      window.emit('snapshot', window.snapshot);
    });
    await page.keyboard.press('Meta+k');
    await page.getByRole('button', { name: '资料', exact: true }).click();
    await search.fill('归档中的讨论记录');
    await page.getByRole('option', { name: /公开纪要/ }).click();
    await page.locator('pre').filter({ hasText: '归档中的讨论记录' }).waitFor();
    await page.route('**/api/rooms/room-main/resources/test-archive/restore', (route) =>
      route.fulfill({ json: { ok: true, restoredCount: 4 } }));
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: '还原到对话' }).click();
    await page.getByText('已还原 4 条公开消息到对话。').waitFor();
    assert.equal(sent.length, 0);
    await page.getByRole('button', { name: '关闭资料库' }).click();
    await roster();
    await page.locator('.members').getByText('Grok', { exact: true }).click();
    assert.equal(await page.locator('#tynk-msg-private-in').count(), 0);
    await title('返回群聊').click();
    async function replyTo(id) {
      const row = page.locator('#tynk-msg-' + id);
      await row.hover();
      await row.getByTitle('引用回复这条消息').click();
      await page.getByText('私密回复 @Muse', { exact: true }).waitFor();
      await box.fill('收到');
    }
    for (const id of ['private-in', 'private-out']) {
      await replyTo(id);
      const response = page.waitForResponse((r) => r.url().endsWith('/messages'));
      await title('发送').click();
      await response;
      assert.equal(sent.at(-1).whisperTo, 'Muse');
      assert.equal(sent.at(-1).whisperSeatId, 'ag-1');
      assert.equal(sent.at(-1).replyToId, id);
      await page.locator('.reply-strip').waitFor({ state: 'hidden' });
    }
    await replyTo('private-in');
    await page.evaluate(() => {
      window.snapshot.agents[1].muted = true;
      window.emit('snapshot', window.snapshot);
    });
    await page.getByText(/原私聊成员不可用/).waitFor();
    assert.equal(await title('发送').isDisabled(), true);
    await title('取消引用').click();
    await page.evaluate(() => {
      window.snapshot.agents[1].muted = false;
      window.emit('snapshot', window.snapshot);
    });
    offline = true;
    await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view', { detail: 1 })));
    page.once('dialog', (d) => void d.dismiss());
    await page.getByRole('button', { name: '请包工头更新' }).click();
    await page.getByText('已取消，请求未发送。').waitFor();
    assert.equal(sent.length, 3);
    await page.getByRole('navigation').getByText('对话',{exact:true}).click();
    const trashRequests = [];
    await page.route('**/api/message-trash', async (route) => {
      const body = route.request().postDataJSON();
      trashRequests.push(body);
      const now = Date.now();
      if (body.op === 'move') return route.fulfill({ json: { clearedCount: body.expectedCount, retainedCount: 2 } });
      if (body.op === 'list') return route.fulfill({ json: {
        items: ['fixture-restore', 'fixture-delete'].map((id, i) => ({
          roomId: 'room-main', id, count: 3 + i, movedAt: now, expiresAt: now + 7 * 86400000,
        })),
      } });
      return route.fulfill({ json: body.op === 'restore' ? { restoredCount: 3 } : { ok: true } });
    });
    await title('更多').first().click();
    const toTrash = page.getByRole('button', { name: /移入回收站/ });
    page.once('dialog', (d) => {
      prompt = d.message();
      void d.dismiss();
    });
    await toTrash.click();
    assert.match(prompt, /公开消息.*7 天.*私聊/);
    assert.equal(trashRequests.length, 0);
    page.once('dialog', (d) => void d.accept());
    await toTrash.click();
    await page.getByText(/已将 .* 条公开消息移入回收站/).waitFor();
    assert.deepEqual(trashRequests[0], {
      op: 'move', roomId: 'room-main', expectedSeq: 300,
      expectedCount: await page.evaluate(() => window.snapshot.messages.filter((m) => !m.whisperTo).length),
    });
    await title('点击打开设置与个人资料').click();
    const settings = page.locator('nav').filter({ has: page.getByPlaceholder('搜索设置...') });
    const openSection = (name) => settings.getByRole('button', { name, exact: true }).click();
    const hook = { id:'hook-test', name:'Test webhook', roomId:'room-main', kind:'webhook', actionMode:'message',
      promptTemplate:'Notify', enabled:true, hasSecret:true, fireCount:0 };
    await page.route('**/api/rooms/room-main/triggers',route=>route.fulfill({json:{triggers:[hook]}}));
    await page.route('**/api/triggers/hook-test',route=>{
      assert.equal(route.request().method(),'PATCH');
      Object.assign(hook,route.request().postDataJSON());
      return route.fulfill({json:{trigger:hook}});
    });
    await openSection('自动化触发');
    const authorize = page.getByRole('button',{name:'仅通知 · 授权执行'});
    page.once('dialog',d=>void d.dismiss());
    await authorize.click();
    assert.ok(!hook.allowWebhookExecution);
    page.once('dialog',d=>void d.accept());
    await authorize.click();
    await page.getByRole('button',{name:'自动执行 · 撤销授权'}).click();
    await authorize.waitFor();
    assert.equal(hook.allowWebhookExecution,false);
    console.log('PASS webhook consent, cancellation and revocation');
    const createTrigger = page.getByRole('button', { name: '新建触发器' });
    await createTrigger.click();
    const triggerName = page.getByPlaceholder('例如：GitHub PR 自动审查');
    await triggerName.fill('项目专属草稿');
    await page.getByLabel('选择项目', { exact: true }).selectOption('room-1');
    await triggerName.waitFor({ state: 'detached' });
    await openSection('工作台体验优化');
    await page.getByText('添加文件夹', { exact: true }).waitFor();
    await createTrigger.waitFor();
    assert.equal(await page.getByText('团队自主协作',{exact:true}).count(),0);
    assert.equal(await page.getByText('云端 AI 项目协作',{exact:true}).count(),0);
    console.log('PASS  automations, project switching and project settings');
    await page.getByRole('button', { name: '存档管理' }).click();
    const trash = page.getByRole('region', { name: '公开消息回收站' });
    await trash.getByText(/3 条公开消息/).waitFor();
    page.once('dialog', (d) => void d.accept());
    await trash.getByRole('button', { name: '恢复' }).first().click();
    await trash.getByText('已还原 3 条消息到原对话。').waitFor();
    assert.deepEqual(trashRequests.at(-1), { op: 'restore', id: 'fixture-restore' });
    page.once('dialog', (d) => void d.accept());
    await trash.getByRole('button', { name: '彻底删除' }).click();
    await trash.getByText('回收站为空').waitFor();
    assert.deepEqual(trashRequests.at(-1), { op: 'delete', id: 'fixture-delete' });
    await page.keyboard.press('Escape');
    console.log('PASS  public trash confirmation, archive settings, restore and permanent deletion');
    await page.evaluate(() => {
      const room = window.snapshot.rooms[0];
      room.thread = { parentId: 'room-1', kind: 'thread' };
      room.workspacePath = '/tmp/test-only-branch';
      window.emit('snapshot', window.snapshot);
    });
    await page.getByRole('button', { name: '查看改动' }).click();
    const review = page.getByRole('dialog', { name: '交付验收' });
    await review.getByRole('button', { name: '关闭' }).click();
    await review.waitFor({ state: 'detached' });
    await page.evaluate(() => {
      const room = window.snapshot.rooms[0];
      delete room.thread;
      room.workspacePath = '/tmp/test-only';
      window.emit('snapshot', window.snapshot);
    });
    console.log('PASS  worktree delivery review opens and closes');
    await box.fill('@Muse ');
    for (const [width, height] of [
      [960, 620],
      [390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await shot(String(width));
      assert.equal(
        await page.locator('.workspace-bar').evaluate((el) => el.scrollWidth <= el.clientWidth),
        true,
      );
      assert.equal(
        await page.locator('.compose').evaluate((el) => el.scrollWidth <= el.clientWidth),
        true,
      );
      await title('发送').waitFor();
      assert.ok(await timeline.evaluate((el) => el.scrollWidth <= el.clientWidth));
    }
    const mobileTurn = page.locator('.turn').filter({ has: page.locator('.turn-more') }).last();
    await mobileTurn.getByRole('button', { name: '消息操作' }).click();
    await mobileTurn.getByTitle('引用回复这条消息').waitFor();
    await mobileTurn.getByRole('button', { name: '消息操作' }).click();
    await title('打开侧栏').click();
    await page.getByTitle('数据分析平台', { exact: true }).filter({ visible: true }).click();
    assert.equal(await box.inputValue(), '项目二草稿');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
  server.close();
}

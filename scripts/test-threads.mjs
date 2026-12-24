import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function exerciseThreads({ roomId, api, page, tool, url }) {
  const post = (id, body) => api('rooms/' + id + '/threads', body);
  const message = (content, opts = {}) => api('rooms/' + roomId + '/messages', { content, ...opts });
  const error = async (id, body, method = 'POST', kind = '/threads') => {
    const res = await fetch(url + '/api/rooms/' + id + kind, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400);
  };
  const dm = await message('私密决定', {
    whisperTo: 'Muse',
    tags: ['DECISION'],
    senderType: 'agent',
    senderName: 'Grok',
  });
  const reply = await message('私聊引用', {
    replyToId: dm.id,
    tags: ['DECISION'],
    senderType: 'agent',
    senderName: 'Grok',
  });
  await error(roomId, { op: 'create', name: '不可用', sourceId: dm.id });
  await error(roomId, { op: 'create', name: '不可用', sourceId: reply.id });
  await error(roomId, { thread: { parentId: roomId } }, 'PATCH', '');
  await message('优先保证单手操作', { tags: ['DECISION'] });
  const orig = await message('优化首次登录的确认步骤');
  const branch = page.locator('#tynk-msg-' + orig.id);
  await page.getByRole('navigation').getByText('对话',{exact:true}).click();
  await branch.hover();
  await branch.getByTitle('从这条消息分叉').click();
  const form = page.locator('dialog.branch-form');
  await form.getByLabel('分支名称').fill('登录交互调研');
  await form.getByRole('button', { name: 'LocalTest' }).click();
  await form.getByRole('button', { name: '创建', exact: true }).click();
  await page.locator('h1').getByText('登录交互调研').waitFor();
  let snap = await api('snapshot');
  const parent = snap.rooms.find((r) => r.name === '登录交互调研');
  assert.equal(parent.thread.parentId, roomId);
  assert.deepEqual(
    snap.agents
      .filter((a) => a.roomId === parent.id)
      .map((a) => a.name)
      .sort(),
    ['Grok', 'Muse'],
  );
  assert.equal(parent.workspacePath, '');
  const monitor = tool('check_inbox', { agentName: 'Grok', waitSeconds: 6 });
  await sleep(80);
  const args = {
    agentName: 'Grok',
    roomId,
    op: 'create',
    name: '移动端原型',
    members: ['Grok'],
    requestId: 'fork-001',
    goal: '@Grok 准备导航原型',
    dependsOn: [parent.id],
  };
  const { roomId: child } = await tool('thread_action', args);
  assert.equal((await tool('thread_action', args)).roomId, child);
  await assert.rejects(
    tool('thread_action', { roomId: child, agentName: 'Grok', op: 'invite', members: ['Muse'] }),
  );
  await assert.rejects(
    tool('thread_action', {
      roomId,
      agentName: 'unknown',
      op: 'create',
      name: '无权创建',
      requestId: 'bad',
    }),
  );
  assert.ok(!(await api('snapshot')).teams.find((t) => t.id === child));
  await error(child, { op: 'goal', text: '绕过依赖' }, 'POST', '/team');
  await error(roomId, undefined, 'DELETE', '');
  await error(parent.id, undefined, 'DELETE', '');
  await error(roomId, { op: 'create', name: '跨项目', dependsOn: ['invalid'] });
  await page.getByRole('button', { name: '交付成果' }).click();
  await form.getByLabel('交付结论').fill('合并重复确认，主操作放在底部');
  await form.getByRole('button', { name: '确认交付' }).click();
  await page.locator('.co-sheet').waitFor();
  const box = (await monitor).teamWork?.find((b) => b.roomId === child);
  assert.ok(box);
  assert.match(JSON.stringify(box.decisions), /优先保证单手操作/);
  assert.match(JSON.stringify(box.decisions), /合并重复确认/);
  assert.doesNotMatch(JSON.stringify(box), /私密决定|私聊引用/);
  const act = (op, task, extra = {}) =>
    tool('team_action', { op, agentName: 'Grok', roomId: child, task, ...extra });
  const task = box.tasks[0].id;
  const { run } = await act('claim', task);
  await tool('thread_action', { roomId: child, agentName: 'Grok', op: 'invite', members: ['Muse'] });
  await act('submit', task, {
    run,
    text: '完成分工',
    steps: [
      { title: '优化底部操作区', criteria: '一步确认', risk: 'low', kind: 'work', preferred: 'Grok' },
    ],
  });
  const work = (await tool('check_inbox', { roomId: child, agentName: 'Grok' })).teamWork[0].tasks[0]
    .id;
  const lease = await act('claim', work);
  await error(child, { op: 'complete', summary: '提前关闭' });
  await page
    .locator('.co-sheet')
    .getByRole('button', { name: '分任务', exact:true })
    .click();
  // A new branch starts as a draft. Leaving it empty must not create a room.
  const draft = page.getByLabel('消息输入框');
  await draft.waitFor();
  const count = (await api('snapshot')).rooms.length;
  await draft.press('Escape');
  await page.locator('.workspace-title h1').waitFor();
  assert.equal((await api('snapshot')).rooms.length, count);
  await page.evaluate(() => dispatchEvent(new CustomEvent('tynk-view',{detail:0})));
  const chat = page.getByLabel('消息输入框');
  await chat.fill('/branch');
  await chat.press('Enter');
  await form.getByRole('button', { name: '子项目' }).click();
  await form.getByLabel('分支名称').fill('桌面端适配');
  await form.getByRole('button', { name: '创建', exact: true }).click();
  await page.locator('h1').getByText('桌面端适配').waitFor();
  const project = (await api('snapshot')).rooms.find((r) => r.name === '桌面端适配');
  const leaf = (await post(project.id, { name: '键盘与快捷键', op: 'create', members: ['Muse'] }))
    .room;
  await error(project.id, { op: 'create', kind: 'project', name: '过深' });
  await error(project.id, { op: 'complete', summary: '仍有工作' });
  await error(leaf.id, { op: 'promote' });
  await page.getByTitle('返回上级工作台').click();
  await page.locator('.co-branch-line').filter({ hasText: '键盘与快捷键' }).waitFor();
  await page.screenshot({ path: join(tmpdir(), 'tynk-threads.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.screenshot({ path: join(tmpdir(), 'tynk-threads-mobile.png') });
  await page.setViewportSize({ width: 1360, height: 860 });
  await page.locator('.co-branch-line').filter({hasText:'移动端原型'}).click();
  await page.locator('h1').getByText('移动端原型').waitFor();
  if (!await page.locator('.members').getByText('Muse',{exact:true}).count()) await page.locator('.roster-toggle').first().click()
  await page.locator('.members').getByText('Muse',{exact:true}).click();
  await page.getByTitle('返回群聊').waitFor();
  await page.evaluate(()=>dispatchEvent(new CustomEvent('tynk-view',{detail:4})));
  await page.locator('.co-branch-line').filter({hasText:'移动端原型'}).waitFor();
  await act('submit', work, {
    run: lease.run,
    text: '已实现单步确认',
    pass: true,
    evidence: '回归验证通过',
  });
  snap = await api('snapshot');
  assert.ok(snap.rooms.find((r) => r.id === child).thread.finishedAt);
  assert.equal(
    snap.messages.filter((m) => m.roomId === roomId && m.content.includes('已实现单步确认')).length,
    1,
  );
  assert.ok(snap.mapNodes.some((n) => n.roomId === roomId && n.summary === '移动端原型'));
  await post(child, { op: 'reopen' });
  await post(child, { op: 'promote' });
  const pause = async (id, paused) =>
    assert.ok(
      (
        await fetch(url + '/api/rooms/' + id, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ paused }),
        })
      ).ok,
    );
  await pause(child, true);
  await pause(roomId, true);
  let check = (await api('snapshot')).rooms;
  assert.equal(check.find((r) => r.id === leaf.id).thread.pausedByParent, true);
  await error(leaf.id, { paused: false }, 'PATCH', '');
  await error(leaf.id, { content: '测试暂停保护' }, 'POST', '/messages');
  await pause(roomId, false);
  check = (await api('snapshot')).rooms;
  assert.equal(check.find((r) => r.id === leaf.id).paused, false);
  assert.equal(check.find((r) => r.id === child).paused, true);
  await post(leaf.id, { op: 'complete', summary: '支持键盘操作' });
  await post(project.id, { op: 'complete' });
  await sleep(480);
  console.log('线程分叉、私聊隔离、MCP 创建和邀请、前置唤醒、自动汇总、项目嵌套通过');
  return { project: project.id, leaf: leaf.id, child };
}

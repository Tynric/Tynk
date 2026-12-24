import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

export async function exerciseCommands({ page, api, url, roomId, sandbox }) {
  const repo = join(sandbox, 'example');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git',['-c','core.hooksPath=/dev/null','-c','user.name=Fixture','-c','user.email=test@example.invalid',...args],{cwd:repo,env:{HOME:sandbox,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}});
  git('init','--quiet');
  git('commit','-qm','fixture','--allow-empty');
  writeFileSync(join(repo, 'README.md'), 'demo');
  await fetch(url + '/api/rooms/' + roomId, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspacePath: repo }),
  });
  const get = async () => (await api('snapshot')).rooms.find((r) => r.id === roomId);
  const before = await get();
  const box = page.getByLabel('消息输入框');
  const dialog = page.locator('dialog.quick-dialog[open]');
  const btn = (name) => dialog.getByRole('button', { name, exact: true });
  const open = async (name) => {
    await box.fill('/' + name);
    await page.locator('.command-list').waitFor();
    await box.press('Enter');
    await dialog.waitFor();
  };
  const close = async () => {
    await dialog.locator('header').getByRole('button',{name:'关闭',exact:true}).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  const shot = async (name) => page.screenshot({ path: join(tmpdir(), 'tynk-' + name + '.png') });
  await page.getByRole('navigation').getByText('对话',{exact:true}).click();
  await box.fill('/');
  for (const command of ['ask','skills','mcp','usage','side','review','branch','compact','archive','memory','council','workspace'])
    await page.locator('.command-list').getByTitle('/' + command,{exact:true}).waitFor();
  await box.press('ArrowUp');
  await box.press('ArrowDown');
  await page.locator('.command-list').getByRole('option', { name: /归档/ }).hover();
  await shot('slash');
  await box.press('Escape');
  assert.equal(await box.inputValue(), '');
  await box.fill('希望改进手机界面');
  await page.getByRole('button', { name: '添加', exact: true }).click();
  await page.getByRole('button', { name: /快捷操作/ }).click();
  await page
    .locator('.command-list')
    .getByRole('option', { name: /先问清楚/ })
    .click();
  await btn('本地模板提问（0 额度）').click();
  await dialog.getByText('操作步骤太多').click();
  await dialog.getByText('布局不适合小屏').click();
  await dialog.getByLabel('自由补充').fill('导航应能单手操作');
  await shot('interview');
  await btn('下一题').click();
  await btn('上一步').click();
  assert.equal(await dialog.getByLabel('自由补充').inputValue(), '导航应能单手操作');
  await btn('下一题').click();
  await btn('跳过').click();
  await btn('跳过').click();
  await btn('填入草稿').click();
  assert.match(await box.inputValue(), /单手操作/);
  assert.equal((await get()).seqCounter, before.seqCounter);
  await open('ask 测试追问');
  assert.equal(await dialog.getByLabel('初步需求').inputValue(), '测试追问');
  await dialog.getByRole('button', { name: /智能提问$/ }).click();
  await dialog.getByText('先支持哪个设备？').waitFor();
  await close();
  await open('skills');
  await btn('新建').click();
  await dialog.getByPlaceholder('code-review').fill('访谈');
  await dialog.getByPlaceholder('代码评审').fill('产品访谈');
  await dialog.getByPlaceholder(/Markdown 执行说明/).fill('整理验收指标');
  await dialog.getByPlaceholder('一句话触发说明').fill('客户需求整理');
  await btn('保存到 Tynk').click();
  await dialog.getByText('/访谈', { exact: true }).waitFor();
  await close();
  await open('skills');
  await dialog
    .locator('input[type=file]')
    .setInputFiles({
      name: 'SKILL.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(
        '---\nname: meeting\ndescription: 整理会议记录\n---\n请列出会议中的关键结论。',
      ),
    });
  await btn('保存到 Tynk').click();
  await dialog.getByText('/meeting', { exact: true }).waitFor();
  await close();
  await open('meeting');
  await btn('填入草稿').click();
  assert.match(await box.inputValue(), /请列出会议中的关键结论。/);
  await open('访谈');
  await btn('填入草稿').click();
  assert.match(await box.inputValue(), /整理验收指标/);
  await open('旧访谈');
  await dialog.getByLabel('初步需求').fill('设计工具');
  await btn('开始提问').click();
  await dialog.getByText('同事').click();
  await btn('整理需求').click();
  await btn('填入草稿').click();
  assert.match(await box.inputValue(), /用户是谁？ 同事[\s\S]*整理验收指标/);
  for (const cmd of ['mcp', 'usage', 'workspace', 'memory', 'council']) {
    await open(cmd);
    await close();
  }
  await open('side');
  await dialog.getByLabel('侧聊问题').fill('单独讨论');
  await dialog.getByRole('button', { name: /^(发给 |发送)/ }).click();
  await dialog.getByText('侧聊就绪').waitFor();
  await close();
  await open('review');
  await btn('独立审查').click();
  await dialog.getByText('审查完成').waitFor();
  await close();
  await open('压缩');
  await dialog.getByLabel('对话摘要').fill('已核对交付');
  await btn('保存摘要').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.equal((await get()).compact.text, '已核对交付');
  await open('compact');
  await btn('停用摘要').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.ok(!(await get()).compact);
  await box.fill('/branch');
  await box.press('Enter');
  await page.locator('dialog.branch-form').waitFor();
  await page.getByLabel('分支工作区').selectOption('current');
  await page.getByLabel('分支名称').fill('当前工作区副本');
  await page.locator('dialog.branch-form').getByRole('button', { name: '创建', exact: true }).click();
  await page.locator('h1').getByText('当前工作区副本').waitFor();
  assert.equal(
    (await api('snapshot')).rooms.find((r) => r.name === '当前工作区副本').workspacePath,
    repo,
  );
  await page.getByTitle('返回上级工作台').click();
  await page.getByRole('navigation').getByText('对话',{exact:true}).click();
  const checkout = await api('rooms/' + roomId + '/threads', {
    op: 'create',
    name: '隔离检出',
    workspace: 'worktree',
    requestId: 'test-checkout',
  });
  assert.ok(checkout.room.workspacePath.startsWith(join(sandbox, '.tynk/worktrees/')));
  assert.equal(checkout.room.cliPermission, before.cliPermission ?? 'default');
  const command = body => api('rooms/'+checkout.room.id+'/command',body);
  writeFileSync(join(checkout.room.workspacePath, 'result.txt'), 'child');
  const plan = await command({op:'diff'});
  assert.match(plan.status,/result.txt/);
  await assert.rejects(command({op:'land_worktree',revision:plan.revision}), /Review this revision first|请先确认/);
  await command({op:'approve_worktree',revision:plan.revision});
  assert.ok((await command({op:'land_worktree',revision:plan.revision})).ok);
  assert.ok((await command({op:'diff'})).empty);
  await open('archive');
  await btn('确认归档').click();
  await page.locator('.archive-list summary').click();
  await page.locator('.archive-list button').first().click();
  assert.equal((await get()).seqCounter, before.seqCounter);
  const bad = await fetch(url + '/api/rooms/' + roomId + '/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: 'https://invalid.example' },
    body: JSON.stringify({ op: 'side', text: 'x' }),
  });
  assert.equal(bad.status, 403);
  await page.setViewportSize({ width: 390, height: 844 });
  await box.fill('/');
  await shot('slash-mobile');
  await box.press('Escape');
  console.log('快捷菜单、技能、逐题澄清、模拟 Codex 选项与审查、快照隐私、压缩、归档恢复通过');
}

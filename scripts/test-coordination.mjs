// Run after npm run build. All Git activity stays inside the temporary fixture.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSilentPassReply, resolveMessageTargets } from '../server/dist/message-routing.js';
import { evaluatePermissionRequest } from '../server/dist/permission-rules.js';
import { checkout, preview, land } from '../server/dist/worktrees.js';

const seats = ['Muse', 'Grok', 'Grok Bot', 'Codex'].map((name, id) => ({ name, id }));
function route(content, extra = {}) {
  const mentions = Array.from(content.matchAll(/@([\w\u4e00-\u9fa5.-]+)/g), (m) => m[1]);
  return resolveMessageTargets(
    { mode: 'roundtable', leadName: 'Codex' },
    { senderType: 'agent', senderName: 'Codex', content, mentions, ...extra },
    seats,
  ).map((a) => a.name);
}
assert.deepEqual(route('@Muse 代码写好了，帮我复核'), ['Muse']);
assert.deepEqual(route('@Muse 接手 token 刷新逻辑'), ['Muse']);
assert.deepEqual(route('@Grok Bot 请检查图纸'), ['Grok Bot']);
assert.deepEqual(route('@Grok Bot 和 @Grok 一起检查'), ['Grok', 'Grok Bot']);
assert.deepEqual(route('@Grok2 请检查'), []);
assert.deepEqual(route('@Muse 收到'), []);
assert.deepEqual(route('@Grok Bot 收到'), []);
assert.deepEqual(route('@Muse接手这个任务'), ['Muse']);
assert.deepEqual(route('@Muse接手'), ['Muse']);
assert.deepEqual(route('@Muse 好的，我来检查'), ['Muse']);
assert.deepEqual(route('已写好，帮我验收', { whisperTo: 'Muse' }), ['Muse']);
assert.deepEqual(route('接手', { mentions: ['Muse'] }), ['Muse']);
assert.deepEqual(route('@Muse 收到', { senderType: 'human' }), ['Muse']);
// Anti-loop: standby / closing / "no reply needed" messages must NOT re-wake other agents
assert.deepEqual(
  route('@Muse 收到。你这单已收口，继续待命。拍板前维持现状，不部署。', { senderName: 'Grok Bot' }),
  [],
);
assert.deepEqual(
  route('[RESULT] 收到，我继续待命。@Grok Bot 下一步仍由你统筹等老板拍板；这条无需再回，有新派活再 @ 我。', {
    senderName: 'Muse',
    tags: ['RESULT'],
  }),
  [],
);
assert.deepEqual(
  route('收到。状态不变，本轮不派单，也不再回确认。', { senderName: 'Grok Bot' }),
  [],
);
// Real execution dispatch still wakes the target
assert.deepEqual(
  route('@Muse 启动命令就是下面这条，现在执行：npm run dev', { senderName: 'Grok Bot' }),
  ['Muse'],
);
// Silent [PASS] skip detection
assert.equal(isSilentPassReply('[PASS]'), true);
assert.equal(isSilentPassReply('PASS'), true);
assert.equal(isSilentPassReply('`[PASS]`'), true);
assert.equal(isSilentPassReply('无需回复'), true);
assert.equal(isSilentPassReply('[PASS] 但是我有新进展'), false);
// Standby recap / waiting-on-human brake / passive mention must NOT ping-pong wake teammates
assert.deepEqual(
  route(
    '对齐确认，我这边状态不变：模板已收齐，只差锚图。等 @Tynric 三选一：A 点授权卡；B 从 Mac 发图；C 第一条也由 @Muse 生成。',
    { senderName: 'Grok Bot' },
  ),
  [],
);
assert.deepEqual(
  route('好，我停下待命，不传链接也不生成。等 @Tynric 修好通道喊一声，我们再从当前状态继续。', {
    senderName: 'Muse',
  }),
  [],
);
assert.deepEqual(
  route('第一条等 @Tynric 点授权卡。\n@Muse 把第二条成片下载链接发我验收', {
    senderName: 'Grok Bot',
  }),
  ['Muse'],
);
// Permission rules engine: hard deny > safe auto-allow > ask
assert.equal(
  evaluatePermissionRequest({ roomId: 'r1', agentName: 'Codex', method: 'exec', summary: 'exec: rm -rf /' }).action,
  'deny',
);
assert.equal(
  evaluatePermissionRequest({ roomId: 'r1', agentName: 'Codex', method: 'exec', summary: 'exec: cat .env' }).action,
  'deny',
);
assert.equal(
  evaluatePermissionRequest({ roomId: 'r1', agentName: 'Codex', method: 'exec', summary: 'exec: git status' }).action,
  'allow',
);
assert.equal(
  evaluatePermissionRequest({ roomId: 'r1', agentName: 'Codex', method: 'exec', summary: 'exec: curl https://example.com' }).action,
  'ask',
);
console.log('路由与权限规则通过：明确派单、防复读、静默PASS、等人刹车、安全分级规则');

const dir = mkdtempSync(join(tmpdir(), 'tynk-git-'));
const originalHome = process.env.HOME;
process.env.HOME = dir;
process.env.GIT_CONFIG_NOSYSTEM = '1';
const main = join(dir, '示例 repo');
const git = (cwd, ...args) =>
  execFileSync(
    'git',
    [
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  ).trim();
const write = (cwd, name, value) => writeFileSync(join(cwd, name), value);
const read = (cwd, name) => readFileSync(join(cwd, name), 'utf8');
const apply = (wt, p) => land(main, wt, p.revision, () => true);
try {
  mkdirSync(main);
  git(main, 'init', '-q');
  await assert.rejects(
    checkout(main, (p) => p),
    /首次提交/,
  );
  write(main, 'a', 'base\n');
  write(main, 'b', 'old\n');
  write(main, '.gitignore', 'ignored\n');
  git(main, 'add', '.');
  git(main, 'commit', '-qm', 'initial');
  write(main, 'a', 'staging\n');
  git(main, 'add', 'a');
  write(main, 'a', 'latest\n');
  write(main, 'new.txt', 'hello\n');
  write(main, 'ignored', 'private');
  const before = git(main, 'write-tree'),
    head = git(main, 'rev-parse', 'HEAD');
  const wt = await checkout(main, (p) => p);
  assert.equal(read(wt, 'a'), 'latest\n');
  assert.equal(read(wt, 'new.txt'), 'hello\n');
  assert.ok(!existsSync(join(wt, 'ignored')));
  assert.ok((await preview(wt)).empty);
  write(wt, 'committed', 'first\n');
  git(wt, 'add', '.');
  git(wt, 'commit', '-qm', 'task');
  const p = await preview(wt);
  assert.match(p.stat, /committed/);
  write(wt, 'a', 'next\n');
  await assert.rejects(apply(wt, p), /重新查看/);
  const bytes = Buffer.from([0, 34, 255, 3]);
  write(wt, 'b.bin', bytes);
  write(wt, 'latin.txt', Buffer.from([0xff, 0x41, 0x0a]));
  write(wt, 'added', 'new\n');
  rmSync(join(wt, 'b'));
  const plan = await preview(wt);
  const result = await apply(wt, plan);
  assert.ok(result.ok && !result.cleaned);
  assert.equal(read(main, 'a'), 'next\n');
  assert.equal(read(main, 'committed'), 'first\n');
  assert.equal(read(main, 'added'), 'new\n');
  assert.equal(git(main, 'show', result.backup + ':a'), 'latest');
  assert.ok(!existsSync(join(main, 'b')));
  assert.deepEqual(readFileSync(join(main, 'b.bin')), bytes);
  assert.deepEqual(readFileSync(join(main, 'latin.txt')), Buffer.from([0xff, 0x41, 0x0a]));
  assert.equal(git(main, 'write-tree'), before);
  assert.equal(git(main, 'rev-parse', 'HEAD'), head);
  assert.ok((await preview(wt)).empty);
  await assert.rejects(apply(wt, plan));
  write(wt, 'added', 'again\n');
  await apply(wt, await preview(wt));
  assert.equal(read(main, 'added'), 'again\n');
  write(main, 'a', 'parent\n');
  write(wt, 'a', 'child\n');
  write(wt, 'other', 'child\n');
  await assert.rejects(apply(wt, await preview(wt)), /冲突/);
  assert.equal(read(main, 'a'), 'parent\n');
  assert.ok(!existsSync(join(main, 'other')));
  assert.equal(git(main, 'ls-files', '-u'), '');
  assert.equal(git(main, 'write-tree'), before);
  assert.equal(read(wt, 'a'), 'child\n');
  write(main, '.env', 'secret fixture');
  await assert.rejects(
    checkout(main, (p) => p),
    /凭据/,
  );
  console.log(
    'Git 通过：临时基线、暂存区保护、已提交及未提交变更、二进制、删除、过期预览、重复合入、冲突、备份',
  );
} finally {
  process.env.HOME = originalHome;
  rmSync(dir, { recursive: true, force: true });
}

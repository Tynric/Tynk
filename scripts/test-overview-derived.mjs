import assert from 'node:assert/strict';
import { build } from 'esbuild';

// Compile overviewDerived.ts in-memory and test chronological phases, rework loop, who->whom, outcomes & outputs
const res = await build({
  entryPoints: ['web/src/components/overviewDerived.ts'],
  bundle: true,
  format: 'esm',
  write: false,
});
const modUrl = 'data:text/javascript;base64,' + Buffer.from(res.outputFiles[0].text).toString('base64');
const { buildPhaseTimeline, extractProjectOutputs } = await import(modUrl);

const msgs = [
  {
    id: 'm1', seq: 1, roomId: 'r1', senderName: 'Tynric', senderType: 'human',
    content: '先讨论下视频导出方案', mentions: ['Codex'], messageType: 'chat', createdAt: 1000,
  },
  {
    id: 'm2', seq: 2, roomId: 'r1', senderName: 'Codex', senderType: 'agent',
    content: '[PHASE: building | 开始搭建导出模块]\n已写入 export.ts，commit a1b2c3d feat: add mp4 export',
    mentions: ['Tynric'], tags: ['RESULT'], messageType: 'chat', createdAt: 2000,
  },
  {
    id: 'm3', seq: 3, roomId: 'r1', senderName: 'Tynric', senderType: 'human',
    content: '@Carter 帮我验证播放 demo_3s.mp4', mentions: ['Carter'], messageType: 'chat', createdAt: 3000,
  },
  {
    id: 'm4', seq: 4, roomId: 'r1', senderName: 'Carter', senderType: 'agent',
    content: '验收失败，没收到视频附件，阻塞了', mentions: ['Tynric'], messageType: 'chat', createdAt: 4000,
  },
  {
    id: 'm5', seq: 5, roomId: 'r1', senderName: 'Tynric', senderType: 'human',
    content: '重新定一下方案，改用本地路径转发', mentions: ['Codex'], tags: ['DECISION'], messageType: 'chat', createdAt: 5000,
  },
];

const stages = buildPhaseTimeline(msgs, 'r1');
assert.equal(stages.length, 4);
// Chronological order!
assert.deepEqual(stages.map((s) => s.phase), ['planning', 'building', 'verifying', 'planning']);
assert.equal(stages[0].startSeq, 1);
assert.equal(stages[2].startSeq, 3);
assert.equal(stages[2].endSeq, 4);
assert.equal(stages[2].counts.blocked, 1);
// Rework / new round detected automatically when looping back after verifying!
assert.equal(stages[3].rework, true);
assert.equal(stages[3].interactions[0].from, 'Tynric');
assert.equal(stages[3].interactions[0].to, 'Codex');
assert.equal(stages[3].interactions[0].outcome, 'decision');

const outputs = extractProjectOutputs({
  room: { id: 'r1', name: 'Demo', createdAt: 0, mode: 'orchestrated', turnLock: 10, autoTurnsUsed: 0 },
  messages: msgs,
  artifacts: [{ id: 'a1', roomId: 'r1', title: '设计文档.md', type: 'markdown', currentVersion: 2, versions: [{ version: 2, content: 'hi', author: 'Codex', summary: '定稿', createdAt: 4500 }], updatedAt: 4500 }],
  resources: [],
  branches: [],
  recentCommits: [{ hash: 'deadbeef1234', subject: 'fix: video relay', date: '2026-12-21T06:00:00Z', author: 'Codex' }],
});

assert.ok(outputs.some((o) => o.category === 'code' && o.badge.includes('deadbee')));
assert.ok(outputs.some((o) => o.category === 'code' && o.badge.includes('a1b2c3d')));
assert.ok(outputs.some((o) => o.category === 'media' && o.title === 'demo_3s.mp4'));
assert.ok(outputs.some((o) => o.category === 'doc' && o.title === '设计文档.md' && o.badge === 'v2'));

console.log('PASS overviewDerived (chronological phases, rework detection, who->whom outcomes, auto outputs)');

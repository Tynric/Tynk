import assert from 'node:assert/strict';
import { project } from '../v2/hub-core/model.js';
import { mutate, inbox } from '../v2/hub-core/engine.js';
import { prompt, result } from '../v2/hub-core/prompt.js';
import { schedule } from '../v2/hub-core/schedule.js';

// End-to-end verification of Antigravity-style Swarm Mode (without requiring teamLimit):
// 1. User launches goal with swarm: true -> Lead agent receives Coordinator prompt
// 2. Lead agent consults subordinate agent via helper -> receives answer in instructions
// 3. Lead agent asks human user via question+choices -> user answers -> receives answer
// 4. Once info is complete, Lead agent outputs steps -> engine immediately decomposes & dispatches DAG
const p = project('Swarm Test', 'auto');
const leadId = mutate(p, { op: 'add', name: 'Coordinator', channel: 'cli', rights: ['discuss', 'plan', 'review'] });
const workerId = mutate(p, { op: 'add', name: 'Researcher', channel: 'cli', rights: ['discuss', 'review'] });
const coderId = mutate(p, { op: 'add', name: 'Builder', channel: 'cli', rights: ['discuss', 'code', 'review'] });

// Notice: p.teamLimit is NOT set! Swarm mode must work out of the box for local CLI teams.
assert.equal(p.teamLimit, undefined);

const goalId = mutate(p, { op: 'goal', text: '设计并实现新的导出功能', swarm: true, member: leadId });
schedule(p);
const planTask = p.tasks.find((t) => t.id === goalId);
assert.ok(planTask);
assert.equal(planTask.swarm, true);
assert.equal(planTask.guided, false);
assert.equal(planTask.offered, leadId);

// Verify Coordinator prompt instructs Antigravity-style Swarm flow
const leadAgent = p.agents.find((a) => a.id === leadId);
const leadInbox1 = inbox(p, leadAgent);
const pText = prompt(leadInbox1, leadInbox1.tasks[0]);
assert.ok(pText.includes('Swarm 协同模式'));
assert.ok(pText.includes('helper'));
assert.ok(pText.includes('choices'));

// Step A: Coordinator consults subordinate Researcher before planning
const run1 = mutate(p, { op: 'claim', task: goalId }, leadId);
const consultCmd = result(
  JSON.stringify({ text: '先让 Researcher 核查现有导出接口', question: '当前支持哪些导出格式？', helper: 'Researcher' }),
  planTask,
  run1,
);
mutate(p, consultCmd, leadId);
schedule(p);
assert.equal(planTask.phase, 'waiting');
assert.ok(planTask.helpId);

const helpTask = p.tasks.find((t) => t.id === planTask.helpId);
assert.equal(helpTask.offered, workerId);
const helpRun = mutate(p, { op: 'claim', task: helpTask.id }, workerId);
mutate(p, { op: 'submit', task: helpTask.id, run: helpRun, text: '目前只支持 TXT，需要新增 Markdown', pass: true, evidence: 'checked GoalSummary.tsx' }, workerId);
schedule(p);

// Coordinator resumes with Researcher's reply in instructions!
assert.equal(planTask.phase, 'ready');
assert.ok(planTask.instructions?.some((s) => s.includes('目前只支持 TXT')));

// Step B: Coordinator asks the user a clarifying decision with choices
const run2 = mutate(p, { op: 'claim', task: goalId }, leadId);
const askUserCmd = result(
  JSON.stringify({ text: '需确认导出格式偏好', question: '优先支持哪种格式？', choices: ['Markdown', 'PDF'] }),
  planTask,
  run2,
);
mutate(p, askUserCmd, leadId);
schedule(p);
assert.equal(planTask.phase, 'blocked');
assert.equal(planTask.question?.text, '优先支持哪种格式？');
assert.deepEqual(planTask.question?.choices, ['Markdown', 'PDF']);

// User answers
mutate(p, { op: 'answer', task: goalId, ref: planTask.question.token, text: 'Markdown' });
schedule(p);
assert.equal(planTask.phase, 'ready');
assert.ok(planTask.instructions?.some((s) => s.includes('Markdown')));

// Step C: Info is now complete -> Coordinator outputs steps -> IMMEDIATELY dispatches full Swarm DAG!
const run3 = mutate(p, { op: 'claim', task: goalId }, leadId);
const planCmd = result(
  JSON.stringify({
    text: '信息齐备，开始按 Swarm 流程分工推进',
    steps: [
      { title: '设计 Markdown 模板', criteria: '输出模板规范', kind: 'work', risk: 'low', dependsOn: [], preferred: 'Researcher' },
      { title: '实现 Markdown 导出', criteria: '支持下载 .md 文件', kind: 'work', risk: 'normal', dependsOn: [0], preferred: 'Builder' },
    ],
  }),
  planTask,
  run3,
);
mutate(p, planCmd, leadId);
schedule(p);

assert.equal(planTask.phase, 'done');
const steps = p.tasks.filter((t) => t.goal === goalId && t.kind !== 'plan' && !t.helpFor);
assert.equal(steps.length, 2);
assert.equal(steps[0].swarm, true);
assert.equal(steps[0].offered, workerId);
assert.equal(steps[1].phase, 'waiting');
assert.deepEqual(steps[1].requires, [steps[0].id]);

console.log('PASS Antigravity-style Swarm mode (consult teammate -> clarify with user -> auto-run full DAG)');

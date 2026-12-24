// From the project root: node --import tsx scripts/test-swarm-workflow.mjs
// Requires the hub-core build (tsc -p v2/tsconfig.hub.json). No CLI or live Hub.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
const root = process.cwd();
const sandbox = mkdtempSync(join(tmpdir(), 'tynk-swarm-'));
mkdirSync(join(sandbox, 'server'));
process.chdir(join(sandbox, 'server'));
process.env.HOME = sandbox;
delete process.env.TYNK_DENY;
try {
  const { workspaceStore: store } = await import('../server/src/store.ts');
  const { schedule, claim } = await import('../v2/hub-core/schedule.js');
  const { allocate, checkPlan, presets, progress, templateFrom, unavailable, workingSeats } =
    await import('../web/src/components/swarmWorkflow.ts');
  const tr = (en) => en;
  const room = store.getRoom('room-main');
  const names = ['Planner', 'Reviewer', 'Backup'];
  const members = names.map((name) =>
    store.registerAgent({ name, roomId: room.id, clientType: 'custom' }),
  );
  const api = store.registerAgent({ name: 'Paid', roomId: room.id, clientType: 'api-model' });
  assert.equal(unavailable(api, room, {}, tr), 'Chat only');
  assert.equal(
    unavailable({ ...members[0], clientType: 'codex' }, room, { codex: null }, tr),
    'CLI missing',
  );
  const workflow = allocate(presets(tr)[1].tasks, members, false);
  assert.deepEqual(workflow[2].dependsOn, [0, 1]);
  assert.equal(checkPlan(workflow, 'test', members, room, tr), '');
  assert.ok(checkPlan(workflow, 'test', members.slice(0, 1), room, tr));
  workflow[0].brief = 'Assess mock goal';
  const saved = templateFrom('demo', workflow, 'mock goal');
  assert.equal(saved.tasks[0].brief, 'Assess {{goal}}');
  assert.equal('id' in saved.tasks[0], false);
  assert.notEqual(allocate(saved.tasks, members, false)[0].id, workflow[0].id);

  const spec = {
    op: 'create',
    members: names,
    goal: 'mock',
    name: 'mock',
    requestId: 'mock-id',
    swarm: { executor: names[0], reviewer: names[1], alternate: names[2] },
  };
  assert.throws(() =>
    store.threadAction(room.id, { ...spec, swarm: { ...spec.swarm, reviewer: names[0] } }),
  );
  assert.throws(() => store.threadAction(room.id, { ...spec, members: ['Paid'], swarm: undefined }));
  assert.equal(store.listRooms().length, 1);
  const { roomId } = store.threadAction(room.id, spec);
  assert.equal(store.threadAction(room.id, spec).roomId, roomId);
  const later = store.threadAction(room.id, {
    ...spec,
    name: 'wait',
    requestId: 'wait',
    dependsOn: [roomId],
  }).roomId;
  assert.equal(store.getTeam(later).tasks.length, 0);
  const team = () => store.getTeam(roomId);
  const task = (i) => team().tasks[i];
  const act = (body, member) => store.teamAction(roomId, body, member);
  const { executor, reviewer, alternate } = team().swarm;
  assert.equal(task(0).offered, executor);
  const stalled = structuredClone(team());
  schedule(stalled, stalled.tasks[0].offeredAt + 100000);
  assert.equal(stalled.tasks[0].offered, alternate);
  const submit = (i, member, info) => {
    const id = task(i).id;
    const run = act({ op: 'claim', task: id }, member);
    assert.deepEqual([...workingSeats([{ team: team() }], [{ agentId: 'stream' }])], [member, 'stream']);
    act({ op: 'submit', task: id, run, text: 'mock', ...info }, member);
  };
  submit(0, executor, {
    steps: [{ title: 'Core', criteria: 'x', risk: 'core', preferred: 'Reviewer' }],
  });
  assert.equal(task(1).offered, executor);
  const capped = structuredClone(team());
  capped.swarm.maxRuns = 1;
  assert.throws(
    () =>
      claim(
        capped,
        capped.tasks[1],
        capped.agents.find((a) => a.id === executor),
      ),
    /Run limit/,
  );
  schedule(capped);
  assert.match(capped.tasks[1].stop, /Run limit/);
  assert.equal(capped.tasks[1].offered, undefined);
  capped.swarm.maxRuns = 5;
  schedule(capped);
  assert.equal(capped.tasks[1].offered, executor);
  submit(1, executor, { evidence: 'mock' });
  assert.equal(task(1).offered, reviewer);
  assert.throws(() => act({ op: 'invite', task: task(1).id, member: executor }));
  submit(1, reviewer, { pass: true });
  assert.equal(task(1).offered, alternate);
  submit(1, alternate, { pass: true });
  assert.equal(task(1).phase, 'done');
  const { metrics, remaining, memberKey } = await import('../web/src/components/agentMetrics.ts');
  const people = store.getSnapshot().agents;
  const person = people.find((a) => a.id === executor);
  const record = metrics([{ team: team() }], people).get(memberKey(person));
  assert.equal(record.reviewed, 1);
  assert.equal(record.first, 1);
  assert.equal(record.success, 1);
  assert.equal(record.done, 1);
  assert.equal(
    remaining(person, { custom: { windows: [{ remainingPercent: 36 }, { remainingPercent: 0 }] } }),
    0,
  );
  assert.equal(remaining({ ...person, manualRemainingPct: 23 }, {}), 23);
  assert.equal(store.getTeam(later).tasks[0].offered, store.getTeam(later).swarm.executor);
  assert.deepEqual(
    progress(
      [
        { id: roomId, team: team() },
        { id: later, team: store.getTeam(later) },
      ],
      [
        { roomId: later, status: 'todo' },
        { roomId: 'foreign', status: 'done' },
      ],
    ),
    { done: 1, total: 2 },
  );

  const id = store.threadAction(room.id, { ...spec, name: 'deps', requestId: 'deps' }).roomId;
  const t = (i) => store.getTeam(id).tasks[i];
  const doOp = (body, member) => store.teamAction(id, body, member);
  const planner = t(0).offered;
  const run = doOp({ op: 'claim', task: t(0).id }, planner);
  doOp(
    {
      op: 'submit',
      task: t(0).id,
      run,
      text: 'split',
      steps: [
        { title: 'A', criteria: 'a' },
        { title: 'B', criteria: 'b' },
        { title: 'C', criteria: 'c', dependsOn: [0] },
        { title: 'D', criteria: 'd', dependsOn: [2] },
        { title: 'E', criteria: 'e', dependsOn: [0], risk: 'high' },
        { title: 'F', criteria: 'f', dependsOn: [1] },
      ],
    },
    planner,
  );
  doOp({ op: 'cancel', task: t(1).id });
  assert.equal(t(3).phase, 'waiting');
  const resolve = { op: 'resolve_dependency', task: t(3).id, dependency: t(1).id };
  assert.throws(() => doOp({ ...resolve, replacement: t(4).id }));
  assert.throws(() => doOp({ ...resolve, waive: true }, planner));
  doOp({ ...resolve, replacement: t(2).id });
  assert.deepEqual(t(3).requires, [t(2).id]);
  assert.equal(t(3).stop, undefined);
  doOp({ ...resolve, task: t(5).id, waive: true });
  assert.equal(t(5).phase, 'approval');
  doOp({ op: 'cancel', task: t(3).id, cascade: true });
  assert.equal(t(4).phase, 'cancelled');
  assert.equal(t(6).phase, 'waiting');
  assert.notEqual(t(2).phase, 'cancelled');
  console.log(
    'Swarm role assignment, fallback, independent review, dependency repair and progress passed.',
  );
} finally {
  await wait(400);
  process.chdir(root);
  rmSync(sandbox, { recursive: true, force: true });
}

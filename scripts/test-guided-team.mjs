import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
const cwd = process.cwd()
const dir = fs.mkdtempSync(join(tmpdir(), 'tynk-guided-'))
fs.mkdirSync(join(dir, 'server'))
process.chdir(join(dir, 'server'))
process.env.HOME = dir
delete process.env.TYNK_DATA_DIR
const calls = []
const api = createServer(async (req, res) => {
  let data = ''
  for await (const chunk of req) data += chunk
  const input = JSON.parse(data).messages.at(-1).content
  const { task } = JSON.parse(input.split('\n').at(-1))
  calls.push('api-' + task.step)
  res.setHeader('content-type', 'application/json')
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              pass: true,
              text: task.helpFor ? 'Blue' : 'Independent review',
              evidence: 'verified',
            }),
          },
        },
      ],
    }),
  )
})
let store
try {
  await new Promise((r) => api.listen(0, '127.0.0.1', r))
  const queue = []
  mock.module('../server/dist/muse-cloud/client.js', {
    namedExports: {
      ...(await import('../server/dist/muse-cloud/client.js')),
      runMuseCloudChat: async (account, opts) => {
        const task = JSON.parse(opts.prompt.split('\n').at(-1)).task
        calls.push(account.name + '-' + task.kind)
        if (account.name === 'Primary') throw Error('429 quota exceeded')
        const next = queue.shift()
        if (!next) throw Error('unexpected request')
        return { reply: JSON.stringify(typeof next === 'function' ? await next(task) : next) }
      },
    },
  })
  const { upsertProvider } = await import('../server/dist/providers.js')
  const { upsertMuseCloudAccount } = await import('../server/dist/muse-cloud/store.js')
  const { workspaceStore } = await import('../server/dist/store.js')
  store = workspaceStore
  const { initTeamRunner } = await import('../server/dist/team-runner.js')
  const parent = store.getRoom('room-main')
  const register = (name, clientType, provider) =>
    store.registerAgent({
      roomId: parent.id,
      name,
      clientType,
      providerId: provider.id,
      permissionLevel: 'full',
    })
  const main = register(
    'Primary',
    'muse',
    upsertMuseCloudAccount({ name: 'Primary', cookieInput: 'session=test1' }),
  )
  register(
    'Backup',
    'muse',
    upsertMuseCloudAccount({ name: 'Backup', cookieInput: 'session=test2' }),
  )
  register(
    'Inspector',
    'api-model',
    upsertProvider({
      presetId: 'custom',
      name: 'Mock',
      model: 'local',
      baseUrl: 'http://127.0.0.1:' + api.address().port,
    }),
  )
  store.updateRoom(parent.id, { teamLimit: 32, teamApi: true, turnLock: 60 })
  const plan = { text: 'Plan', steps: [{ title: 'Draft', criteria: 'color' }] }
  queue.push(
    plan,
    plan,
    { text: 'need advice', question: 'color?', helper: 'Inspector' },
    (t) => ({ text: 'pick', question: t.instructions.at(-1), choices: ['yes', 'no'] }),
    { text: 'draft', evidence: 'done', pass: true },
    { text: 'corrected', evidence: 'fixed', pass: true },
  )
  const { roomId } = store.threadAction(parent.id, {
    op: 'create',
    name: 'test',
    kind: 'thread',
    goal: 'make design',
    members: ['Primary', 'Backup', 'Inspector'],
    swarm: { executor: 'Primary', alternate: 'Backup', reviewer: 'Inspector' },
  })
  const team = () => store.getTeam(roomId)
  const goal = () => team().tasks[0]
  const part = () => team().tasks[1]
  const gate = () => team().tasks.find((t) => t.finalGate)
  const act = (t, op, extra = {}) =>
    store.teamAction(roomId, { op, task: t.id, revision: t.revision, ...extra })
  const wait = async (pred) => {
    for (let i = 0; i < 200; i++) {
      if (pred()) return
      await delay(20)
    }
    throw Error(
      JSON.stringify({
        calls,
        tasks: team().tasks.map((t) => [t.title, t.phase, t.stop, t.offered, t.question]),
        last: team().notes.slice(-4),
      }),
    )
  }
  const { mutate } = await import('../v2/hub-core/engine.js')
  const { claim, schedule } = await import('../v2/hub-core/schedule.js')
  const copy = structuredClone(team())
  const task = copy.tasks[0]
  const member = copy.agents.find((a) => a.name === 'Primary')
  copy.teamLimit = 2
  task.offered = member.id
  const initial = claim(copy, task, member)
  mutate(copy, { op: 'steer', task: task.id, run: initial.id, text: 'change' })
  assert.throws(() =>
    mutate(
      copy,
      { op: 'submit', task: task.id, run: initial.id, text: 'stale', steps: plan.steps },
      member.id,
    ),
  )
  task.offered = member.id
  const second = claim(copy, task, member)
  mutate(copy, { op: 'enqueue', task: task.id, run: second.id, text: 'later' })
  mutate(
    copy,
    { op: 'submit', task: task.id, run: second.id, text: 'draft', steps: plan.steps },
    member.id,
  )
  assert.equal(task.checkpoint, 'draft')
  assert.deepEqual(task.instructions, ['change', 'later'])
  assert.ok(!task.proposal)
  schedule(copy)
  assert.match(task.stop, /上限/)
  task.offered = member.id
  assert.throws(() => claim(copy, task, member), /上限/)
  copy.teamLimit = 0
  schedule(copy)
  assert.match(task.stop, /关闭/)
  console.log('PASS stale submissions, queued drafts, disabled teams and run limits')
  const unclaimed = structuredClone(team())
  const parentTask = unclaimed.tasks[0]
  const helper = unclaimed.agents.find((a) => a.name === 'Inspector')
  const { create } = await import('../v2/hub-core/schedule.js')
  const help = create(unclaimed, 'help', 'discussion', 'choose', {
    guided: true,
    helpFor: parentTask.id,
    goal: parentTask.goal,
    preferred: helper.id,
    offered: helper.id,
  })
  parentTask.phase = 'waiting'
  parentTask.offered = undefined
  parentTask.helpId = help.id
  schedule(unclaimed, help.created + 91000)
  assert.equal(parentTask.question.text, 'choose')
  assert.equal(help.phase, 'cancelled')
  assert.ok(!help.offered)
  console.log('PASS unclaimed help request returns to the user when an offer times out')
  initTeamRunner({})
  await wait(() => goal().recovery)
  const transfer = { ref: goal().assignment, replacement: goal().owner,
    member: team().agents.find(a => a.name === 'Backup').id }
  assert.equal(goal().offered, undefined)
  act(goal(), 'reassign', transfer)
  assert.throws(() => act(goal(), 'reassign', transfer))
  await wait(() => goal().proposal)
  assert.equal(team().tasks.length, 1)
  assert.deepEqual(calls.slice(0, 2), ['Primary-plan', 'Backup-plan'])
  assert.throws(() => act(goal(), 'approve'))
  const old = goal()
  act(goal(), 'revise_plan', { text: 'simplify' })
  await wait(() => goal().proposal)
  assert.throws(() => act(old, 'approve_plan'))
  act(goal(), 'approve_plan')
  await wait(() => part().question)
  assert.match(part().question.text, /Blue/)
  const ref = part().question.token
  act(part(), 'answer', { ref, text: 'yes' })
  assert.throws(() => act(part(), 'answer', { ref, text: 'yes' }))
  await wait(() => gate().phase === 'approval')
  assert.equal(part().reviews.at(-1).pass, true)
  assert.ok(!store.getRoom(roomId).thread.finishedAt)
  act(gate(), 'return_goal', { dependency: part().id, text: 'correct color' })
  await wait(() => gate().phase === 'approval')
  assert.equal(part().result, 'corrected')
  act(gate(), 'accept_goal')
  assert.ok(team().tasks.every((t) => t.phase === 'done'))
  console.log(
    'PASS Swarm Muse quota takeover, plan revision/approval, API consultation, decision, independent review, rework and final acceptance',
  )
  const { runCloudWork } = await import('../server/dist/cloud-work.js')
  const { listCloudJobs, cloudJobControl } = await import('../server/dist/cloud-checkpoint.js')
  const root = join(dir, 'site')
  fs.mkdirSync(root)
  store.updateRoom(parent.id, { workspacePath: root })
  store.updateRoom(parent.id, { cloudWork: true })
  const trigger = { id: 'test-resume', senderType: 'human', content: 'create' }
  const work = (fn, account = 'first-account') =>
    runCloudWork({
      agent: main,
      account,
      room: parent,
      trigger,
      prompt: 'create',
      signal: new AbortController().signal,
      progress() {},
      ask: async (input, n) => input.match(/TYNK-[a-f0-9]{8} /)[0] + JSON.stringify(fn(input, n)),
    })
  const write = { action: 'write', path: 'demo.md', content: 'first' }
  await assert.rejects(
    work((_, n) => {
      if (n) throw Error('network')
      return write
    }),
    /network/,
  )
  const job = listCloudJobs(parent.id)[0]
  assert.ok(!job.running && job.files === 1)
  assert.equal(fs.existsSync(join(root, 'demo.md')), false)
  assert.throws(() => cloudJobControl('unrelated', job.id, 'discard'))
  await assert.rejects(
    work(() => assert.fail(), 'other-account'),
    /核对/,
  )
  fs.writeFileSync(join(root, 'demo.md'), 'external edit')
  await assert.rejects(
    work(() => assert.fail()),
    /基线已变化/,
  )
  fs.unlinkSync(join(root, 'demo.md'))
  await work((_, n) => ({ action: 'decision', question: 'continue?' }))
  assert.equal(listCloudJobs(parent.id)[0].question, 'continue?')
  cloudJobControl(parent.id, job.id, 'resume', 'yes')
  await work((input, n) => {
    if (n === 2) {
      assert.match(input, /yes/)
      cloudJobControl(parent.id, job.id, 'steer', 'change title')
      return { action: 'deliver', note: 'old' }
    }
    if (n === 3) {
      assert.match(input, /change title/)
      cloudJobControl(parent.id, job.id, 'queue', 'finish after edit')
      return { ...write, content: 'new' }
    }
    assert.match(input, /finish after edit/)
    return { action: 'deliver', note: 'done' }
  })
  assert.equal(fs.readFileSync(join(root, 'demo.md'), 'utf8'), 'new')
  assert.deepEqual(listCloudJobs(parent.id), [])
  console.log('PASS interrupted staged changes, disk resume, decision, steer, queue and cleanup')
} finally {
  api.close()
  store?.close()
  process.chdir(cwd)
  fs.rmSync(dir, { recursive: true, force: true })
}

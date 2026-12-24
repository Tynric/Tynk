// No external calls. Use a real temporary Git tree and the Hub's SQLite store.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
const cwd = process.cwd(),
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-review-'))
const root = path.join(dir, 'project')
try {
  for (const name of ['server', 'data', 'project']) fs.mkdirSync(path.join(dir, name))
  process.chdir(path.join(dir, 'server'))
  process.env.TYNK_DATA_DIR = path.join(dir, 'data')
  process.env.TYNK_STATE = path.join(dir, 'worker')
  process.env.HOME = dir
  const { workspaceStore: s } = await import('../server/dist/store.js')
  const { workspace } = await import('../v2/hub-core/workspace.js')
  const { codeConfig } = await import('../server/dist/team.js')
  const writes = await import('../server/dist/project-writes.js')
  const { writeProjectFile, readProjectFile } = await import('../server/dist/workspace-fs.js')
  const id = 'room-main'
  s.updateRoom(id, {
    mode: 'roundtable',
    workspacePath: root,
    teamLimit: 32,
    turnLock: 80,
    cliPermission: 'workspace_write',
  })
  const room = s.getRoom(id)
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', '-q')
  const file = path.join(root, 'payment.js')
  fs.writeFileSync(file, 'module.exports = false\n')
  fs.writeFileSync(
    path.join(root, 'payment.test.js'),
    "require('node:test')('payment',{skip:require('./payment.js')===null},()=>require('node:assert/strict').equal(require('./payment.js'),true))\n",
  )
  git('add', 'payment.js', 'payment.test.js')
  git(
    '-c',
    'user.email=test@example.invalid',
    '-c',
    'user.name=Fixture',
    'commit',
    '-qm',
    'fixture',
  )
  const { deviceAccess, deviceAction } = await import('../server/dist/device-access.js')
  const initial = deviceAccess(room, deviceAction.parse({ op: 'workspace' }))
  const saved = deviceAccess(
    room,
    deviceAction.parse({
      op: 'workspace',
      version: initial.version,
      root,
      change: 'save',
      check: 'node-test',
      files: ['payment.js'],
      writeback: true,
    }),
  )
  assert.equal(saved.check, 'node-test')
  const [lead, worker, reviewer, extra] = ['Lead', 'Builder', 'Reviewer', 'Other'].map((name, i) =>
    s.registerAgent({
      name,
      roomId: id,
      clientType: 'codex',
      permissionLevel: 'full',
      preferredModel: i === 2 ? 'B' : 'A',
    }),
  )
  const send = (a, content, original) =>
    s.sendMessage({
      roomId: id,
      senderType: 'agent',
      senderName: a.name,
      content,
      replyToId: original?.id,
    })
  const review = send(lead, '@Builder @Reviewer 请分别复核登录和支付。')
  send(worker, '登录验证通过。', review)
  send(reviewer, '支付失败。', review)
  const summary = s.listRoomMessages(id).find((m) => m.roundupFor === review.id)
  assert.ok(summary)
  const issue = '[ISSUE] 支付失败 | 下单后应返回成功'
  send(worker, issue, summary)
  send(lead, '> ' + issue, summary)
  const team = () => s.getTeam(id)
  assert.ok(!team()?.tasks?.some((t) => t.source))
  send(lead, issue, summary)
  send(lead, issue, summary)
  const task = () => team().tasks.find((t) => t.source)
  const gate = () => team().tasks.find((t) => t.finalGate)
  assert.equal(team().tasks.length, 2)
  assert.equal(task().phase, 'approval')
  const action = (op, opts = {}, a) =>
    s.teamAction(id, { task: task().id, op, ...opts }, a?.id, { runner: true })
  for (const a of [lead, worker, reviewer, extra]) {
    const ref = team().agents.find((x) => x.id === a.id).connection
    action('identity', { member: a.id, ref, replacement: a === extra ? reviewer.id : undefined })
  }
  assert.equal(team().agents[2].account, team().agents[3].account)
  action('invite', { member: worker.id })
  action('approve')
  const run = action('claim', {}, worker)
  const settings = codeConfig(room, worker),
    signal = new AbortController().signal
  const edits = [{ path: 'payment.js', content: 'module.exports = true\n' }]
  const simple = {
    ...settings,
    TYNK_REQUIRE_TEST: '1',
    TYNK_TEST: JSON.stringify([process.execPath, '--check', 'payment.js']),
  }
  await assert.rejects(workspace(simple).prepare(edits, signal), /功能测试/)
  const skipped = [{ path: 'payment.js', content: 'module.exports = null\n' }]
  await assert.rejects(workspace(settings).prepare(skipped, signal), /没有通过/)
  const candidate = await workspace(settings).prepare(edits, signal)
  action('submit', { run, text: 'payment fixed', ...candidate }, worker)
  assert.equal(task().phase, 'review')
  assert.equal(task().offered, reviewer.id)
  const vote = (a) =>
    action('submit', { run: action('claim', {}, a), pass: true, text: '已复核' }, a)
  vote(reviewer)
  assert.equal(task().offered, lead.id)
  assert.throws(() => vote(extra))
  vote(lead)
  const integrate = action('claim', {}, worker)
  await workspace(settings).integrate(candidate.change, signal, async () => {})
  action(
    'submit',
    { run: integrate, change: candidate.change, pass: true, text: '完成写回' },
    worker,
  )
  assert.equal(gate().phase, 'approval')
  const approved = { task: gate().id, revision: gate().revision }
  fs.writeFileSync(file, '// human edit\n')
  assert.throws(() => action('accept_goal', approved), /已变化/)
  assert.equal(gate().phase, 'waiting')
  assert.throws(() => action('accept_goal', approved))
  assert.equal(fs.readFileSync(file, 'utf8'), '// human edit\n')
  console.log(
    'PASS public review → unique repair → cross-model quorum → actual Git writeback → stale final acceptance rejected',
  )
  const formal = s.createTask({
    roomId: id,
    title: '支付按钮',
    assignee: worker.name,
    reviewer: lead.name,
    createdBy: 'Human',
    acceptanceCriteria: '点击后成功',
  })
  s.updateTask(formal.id, { status: 'in_progress', actorName: worker.name })
  assert.throws(
    () => s.updateTask(formal.id, { assignee: reviewer.name, actorName: lead.name }),
    /批准/,
  )
  s.updateTask(
    formal.id,
    { status: 'review', result: '版本校验', actorName: worker.name },
    { root: fs.realpathSync(root), files: candidate.files },
  )
  assert.throws(
    () => s.updateTask(formal.id, { status: 'done', reviewNote: '确认', actorName: 'Human' }),
    /已变化/,
  )
  const base = readProjectFile(id, 'payment.js')
  fs.writeFileSync(file, '// newer edit\n')
  assert.throws(() => writeProjectFile(id, 'payment.js', 'stale', base.version), /已变化/)
  const unlock = writes.reserveWrite(root, ['payment.js'])
  assert.throws(() => writeProjectFile(id, 'payment.js', 'bad'), /排队/)
  writeProjectFile(id, 'other.js', 'ok')
  assert.throws(() => writes.reserveWrite(root), /排队/)
  unlock()
  const release = writes.reserveWrite(root)
  assert.throws(() => writeProjectFile(id, 'other.js', 'bad'), /排队/)
  release(true)
  assert.throws(() => writes.checkWrite(root), /核对/)
  assert.throws(() => writes.acknowledgeWriter(root, 'old'))
  writes.acknowledgeWriter(root, writes.pendingWriter(root))
  writes.checkWrite(root)
  console.log('PASS scoped writes, exclusive writer and recovery after interrupted CLI')
} finally {
  process.chdir(cwd)
  fs.rmSync(dir, { recursive: true, force: true })
}

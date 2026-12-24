import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addAgent, base, project } from '../src/model.js'
import { claim, create, eligible, schedule } from '../src/schedule.js'
import { mutate } from '../src/engine.js'

function fixture() {
  const p = project('协作', 'desktop')
  p.teamLimit = 40
  const members = ['负责人', '协助者', '评审'].map((name) =>
    addAgent(p, { op: 'add', name, channel: 'codex', rights: base }),
  )
  const task = create(p, '支付', 'code', '验证退款', { guided: true, preferred: members[0].id })
  return { p, task, members }
}

test('用户点名和已接单的任务均不可自动改派，审批仅对当轮有效', () => {
  const {
    p,
    task: t,
    members: [a, b],
  } = fixture()
  mutate(p, { op: 'invite', task: t.id, member: a.id })
  schedule(p)
  schedule(p, Date.now() + 120000)
  assert.equal(t.offered, a.id)
  const invitation = t.assignment
  const r = claim(p, t, a)
  mutate(p, { op: 'fail', task: t.id, run: r.id, pass: true, text: '中断' }, a.id)
  a.disabled = true
  schedule(p)
  assert.ok(!t.offered)
  const change = {
    op: 'reassign',
    task: t.id,
    member: b.id,
    revision: t.revision,
    replacement: a.id,
    ref: invitation,
  }
  assert.throws(() => mutate(p, change))
  change.ref = t.assignment
  mutate(p, change)
  assert.throws(() => mutate(p, change))
  schedule(p)
  assert.equal(t.offered, b.id)
})

test('共编求助走授权写回，协助者不可验收自己的改动，原负责人继续', () => {
  const {
    p,
    task: t,
    members: [a, b, c],
  } = fixture()
  schedule(p)
  const r = claim(p, t, a)
  mutate(
    p,
    {
      op: 'submit',
      task: t.id,
      run: r.id,
      text: '保留进度',
      question: '请补测试',
      helper: b.id,
      assistCode: true,
    },
    a.id,
  )
  const h = p.tasks.find((x) => x.id === t.helpId)!
  assert.equal(h.kind, 'code')
  schedule(p)
  const hr = claim(p, h, b)
  mutate(
    p,
    { op: 'submit', run: hr.id, task: h.id, text: '测试', evidence: 'passed', change: 'test', pass: true },
    b.id,
  )
  schedule(p)
  assert.equal(h.offered, c.id)
  const review = claim(p, h, c)
  mutate(p, { op: 'submit', run: review.id, task: h.id, text: '通过', pass: true }, c.id)
  schedule(p)
  const integration = claim(p, h, b)
  mutate(
    p,
    { op: 'submit', run: integration.id, task: h.id, text: '完成', change: 'test', pass: true },
    b.id,
  )
  schedule(p)
  assert.equal(t.offered, a.id)
  assert.equal(eligible(p, t, b, 'review'), false)
  assert.equal(t.checkpoint, '保留进度')
})

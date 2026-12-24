import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addAgent, project, base } from '../src/model.js'
import { create, claim, schedule } from '../src/schedule.js'
import { mutate } from '../src/engine.js'
function team() {
  const p = project('接力', 'tests')
  const a = addAgent(p, { op: 'add', name: 'Muse', channel: 'muse', rights: base })
  const b = addAgent(p, { op: 'add', name: 'Grok', channel: 'grok', rights: base })
  const t = create(p, '调查', 'work', '说明依据', { preferred: a.id })
  const now = Date.now()
  schedule(p, now)
  return { p, t, a, b, now }
}
test('已在等待的队友接替未取件邀请，不抢已读任务', () => {
  const { p, t, a, b, now } = team()
  b.watchUntil = now + 25000
  t.received = now + 200
  schedule(p, now + 9000)
  assert.equal(t.offered, a.id)
  t.received = undefined
  schedule(p, now + 9000)
  assert.equal(t.offered, b.id)
})
test('心跳和重复断点不能无限续期，交接保留断点，旧提交失效', () => {
  const { p, t, a, b, now } = team()
  const r = claim(p, t, a, now)
  const progress = { op: 'progress' as const, task: t.id, run: r.id, text: '已完成第一步' }
  mutate(p, progress, a.id)
  r.last = now - 500
  mutate(p, progress, a.id)
  assert.equal(r.last, now - 500)
  assert.equal(r.updates?.length, 1)
  r.lease = now + 600000
  schedule(p, now + 301000)
  assert.equal(t.offered, b.id)
  assert.equal(t.recovery, r.id)
  assert.throws(() => mutate(p, { op: 'submit', task: t.id, run: r.id, text: '迟到' }, a.id))
})
test('有副作用的超时任务保留人工核对', () => {
  const { p, t, a, now } = team()
  const r = claim(p, t, a, now)
  t.risk = 'high'
  r.lease = now + 600000
  schedule(p, now + 301000)
  assert.equal(t.phase, 'blocked')
  assert.equal(t.offered, undefined)
})

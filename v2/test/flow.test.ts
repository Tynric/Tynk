import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WarmCodex } from '../src/warm.js'
import { Database } from '../src/db.js'
import { project, secret, addAgent, base, command } from '../src/model.js'
import { inbox } from '../src/engine.js'

test('复用进程时按任务隔离临时线程并上报首字', async () => {
  const fake = `
let n=0;const emit=x=>console.log(JSON.stringify(x))
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
const {id,method,params:p}=JSON.parse(line);if(id==null)return
if(method==='thread/start')return emit({id,result:{thread:{id:String(++n)},approvalPolicy:p.approvalPolicy,sandbox:{type:p.sandbox==='read-only'?'readOnly':'unsafe',networkAccess:false}}})
emit({id,result:{}})
if(method==='turn/start'){
const threadId=p.threadId
emit({method:'item/agentMessage/delta',params:{threadId}})
emit({method:'item/completed',params:{threadId,item:{type:'agentMessage',text:threadId+p.input[0].text}}})
emit({method:'turn/completed',params:{threadId,turn:{status:'completed'}}})
}
})`
  const session = new WarmCodex('/tmp', [process.execPath, '-e', fake])
  const signal = AbortSignal.timeout(5000)
  try {
    let first = 0
    for (const i of [1, 2]) assert.equal(await session.run('任务', signal, () => first++), i + '任务')
    assert.equal(first, 2)
  } finally {
    session.close()
  }
})

test('从目标到分工、接力、复核、依赖解锁及组织隔离', async () => {
  const url = process.env.TEST_DATABASE_URL ?? '',
    org = 'flow-' + secret(),
    db = await Database.open(':memory:', url, org)
  try {
    const p = project('研发', org)
    const [a, b, c] = ['Muse', 'Grok', '本地'].map((name, i) =>
      addAgent(p, {
        op: 'add',
        name,
        rights: base,
        channel: i === 0 ? 'muse' : i === 1 ? 'grok' : 'cli',
      }),
    )
    await db.add(p)
    const act = (cmd: object, who = 'admin') => db.act(p.id, command.parse(cmd), who)
    const read = () => db.read(p.id),
      task = (id: string) => read().then((s) => s.tasks.find((x) => x.id === id)!)
    const goal = await act({ op: 'goal', text: '@Muse 改造' })
    const plan = await act({ op: 'claim', task: goal }, a.id)
    const step = { title: '整理', criteria: '列出可核查的依据', preferred: b.name }
    await act(
      {
        op: 'submit',
        task: goal,
        run: plan,
        text: '拆分工作',
        steps: [step, step, { title: '发布说明', criteria: '摘要', dependsOn: [1], risk: 'low' }],
      },
      a.id,
    )
    const [, one, two] = (await read()).tasks
    assert.equal((await read()).tasks.length, 3)
    assert.equal(one.offered, b.id)
    assert.equal(two.phase, 'waiting')
    await act({ op: 'asset', task: one.id, name: '说明', text: '仅向指定成员分享', targets: [b.id] })
    assert.equal(inbox(await read(), b).tasks[0].materials.length, 1)
    assert.equal(inbox(await read(), c).assets.length, 0)
    const start = await act({ op: 'claim', task: one.id }, b.id)
    await act({ op: 'progress', text: '已整理一半', task: one.id, run: start }, b.id)
    await db.update(p.id, 'system', 'timeout', (s) => {
      s.runs.at(-1)!.lease = Date.now() - 1
    })
    const next = (await task(one.id)).offered!
    assert.notEqual(next, b.id)
    const replacement = (await read()).agents.find((m) => m.id === next)!
    const handed = inbox(await read(), replacement).tasks[0]
    assert.equal(handed.checkpoint, '已整理一半')
    assert.equal(handed.materials.length, 0)
    const finish = async (id: string, text: string) => {
      const who = (await task(id)).offered!
      const run = await act({ op: 'claim', task: id }, who)
      await act({ op: 'submit', task: id, run, text, pass: true, evidence: '已验证' }, who)
    }
    await finish(one.id, '结果 1')
    assert.equal((await task(one.id)).phase, 'review')
    await finish(one.id, '独立复核')
    assert.equal((await task(two.id)).phase, 'ready')
    await finish(two.id, '结果 2')
    assert.ok((await read()).tasks.every((x) => x.phase === 'done'))
    if (url) {
      const token = await db.rotate(p.id, b.id)
      const other = await Database.open(':memory:', url, org + '-other')
      try {
        assert.deepEqual(await other.list(), [])
        await assert.rejects(other.auth(token))
        await assert.rejects(other.read(p.id))
      } finally {
        await other.close()
      }
    }
  } finally {
    await db.close()
  }
})

test('密钥轮换终止旧长轮询，指定成员超时后替补接单，超出并发的工作保留', async () => {
  const db = await Database.open(':memory:', process.env.TEST_DATABASE_URL ?? '', 'rotate-' + secret())
  try {
    const p = project('轮换', db.org)
    p.capacity = 1
    const m = addAgent(p, { op: 'add', name: 'Muse', channel: 'muse' }),
      g = addAgent(p, { op: 'add', name: 'Grok', channel: 'grok' })
    await db.add(p)
    const key = await db.rotate(p.id, m.id)
    const binding = await db.auth(key)
    const pending = assert.rejects(db.poll(binding, 3), /凭证已失效/)
    for (let i = 0; i < 100; i++) {
      if ((await db.read(p.id)).agents[0].watchUntil > Date.now()) break
      await new Promise((ok) => setTimeout(ok, 5))
    }
    await db.rotate(p.id, m.id)
    await pending
    await db.act(p.id, { op: 'ask', text: '@Muse 首选' })
    await db.act(p.id, { op: 'ask', text: '第二项' })
    await db.update(p.id, 'system', 'elapsed', (s) => {
      s.tasks[0].offeredAt = 10
    })
    const state = await db.read(p.id)
    assert.equal(state.tasks[0].offered, g.id)
    assert.equal(state.tasks[1].offered, undefined)
    await db.act(p.id, { op: 'pause' })
    await assert.rejects(db.act(p.id, { op: 'claim', task: state.tasks[0].id }, g.id))
  } finally {
    await db.close()
  }
})

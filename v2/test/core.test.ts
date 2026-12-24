import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Database } from '../src/db.js'
import { project, addAgent, base, sample, command, active, secret } from '../src/model.js'
import { schedule, create } from '../src/schedule.js'
import { rehearse } from '../src/background.js'
import { appFor } from '../src/app.js'
import { serve } from '@hono/node-server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

test('协调服务', async (t) => {
  const db = await Database.open(':memory:', process.env.TEST_DATABASE_URL ?? '', 'test-' + secret())
  t.after(() => db.close())
  const p = project('测试', db.org),
    [a, b, c] = ['Muse', 'Grok', 'Codex'].map((name, i) =>
      addAgent(p, { op: 'add', name, rights: base, channel: i === 2 ? 'cli' : 'mcp' }),
    )
  const pid = p.id
  await db.add(p)
  const read = () => db.read(pid)
  await t.test('重复请求、并发接单、过期断点、迟到提交', async () => {
    const op = { op: 'ask', text: '@Muse 一起做个分析' }
    const task = await db.act(pid, op, 'admin', 'once')
    assert.equal(await db.act(pid, op, 'admin', 'once'), task)
    await assert.rejects(db.act(pid, { ...op, text: '另一个' }, 'admin', 'once'))
    const claim = { op: 'claim', task }
    const attempts = await Promise.allSettled([db.act(pid, claim, a.id), db.act(pid, claim, a.id)])
    assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1)
    const run = (await read()).tasks[0].run!
    await db.act(pid, { op: 'progress', task, run, text: '已找到 2 个问题' }, a.id)
    await db.update(pid, 'system', 'expire', (s) => (s.runs[0].lease = 1))
    const item = (await read()).tasks[0]
    assert.notEqual(item.offered, a.id)
    await assert.rejects(db.act(pid, { op: 'submit', task, run, text: '旧结果' }, a.id))
    const box = await db.poll({ project: pid, agent: item.offered! })
    assert.equal(box.tasks[0].checkpoint, '已找到 2 个问题')
    const run2 = await db.act(pid, claim, item.offered!)
    await db.act(pid, { op: 'submit', task, run: run2, text: '已接力' }, item.offered!)
    assert.equal((await read()).tasks[0].phase, 'done')
  })
  await t.test('模拟全链路、两人独立验收、人工批准及权限收回', async () => {
    const d = sample()
    await db.add(d)
    await db.act(d.id, { op: 'goal', text: '登录' })
    for (let i = 0; i < 12; i++) await db.update(d.id, 'admin', '演练', rehearse)
    const state = await db.read(d.id)
    assert.equal(state.tasks.length, 4)
    assert.ok(state.tasks.every((x) => x.phase === 'done'))
    assert.ok(state.tasks.every((x) => x.reviews.every((r) => r.by !== x.worker)))
    const [task, high] = await db.act(
      pid,
      command.parse({
        op: 'work',
        name: '发布',
        text: '测试',
        steps: [
          { title: '核验', criteria: '独立验证', risk: 'core' },
          { title: '发布', criteria: '检查发布范围', risk: 'high', dependsOn: [0] },
        ],
      }),
    )
    const current = async () => (await read()).tasks.find((x) => x.id === task)!
    const actors = new Set()
    for (let i = 0; i < 3; i++) {
      const who = (await current()).offered!
      actors.add(who)
      const run = await db.act(pid, { op: 'claim', task }, who)
      await db.act(pid, { op: 'submit', task, run, pass: true, text: '已核对' }, who)
    }
    assert.equal(actors.size, 3)
    assert.equal((await current()).phase, 'done')
    assert.equal((await read()).tasks.at(-1)?.phase, 'approval')
    await db.act(pid, { op: 'approve', task: high })
    const person = (await read()).tasks.at(-1)!.offered!
    await db.act(pid, { op: 'claim', task: high }, person)
    await db.act(pid, { op: 'scope', task: high, rights: [] })
    assert.equal((await read()).tasks.at(-1)?.phase, 'blocked')
  })
  await t.test('MCP 客户端握手、定向邀请、身份隔离和轮换', async () => {
    const key = secret(),
      app = appFor(db, key, 'http://127.0.0.1')
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
    await new Promise((r) => server.once('listening', r))
    const url = new URL('http://127.0.0.1:' + (server.address() as any).port + '/mcp')
    const token = await db.rotate(pid, a.id)
    const client = new Client({ name: 'test', version: '1' })
    try {
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: 'Bearer ' + token } },
        }),
      )
      const call = async (name: string, args = {}) => {
        const r = await client.callTool({ name, arguments: args })
        if (r.isError) throw Error((r.content as any)[0].text)
        return JSON.parse((r.content as any)[0].text)
      }
      await assert.rejects(call('check_inbox', { agentName: b.name }))
      const taskId = await db.act(pid, { op: 'ask', text: '@Muse 测试' })
      assert.equal((await call('check_inbox')).tasks[0].id, taskId)
      const { run } = await call('claim_task', { taskId })
      await call('submit_task', { taskId, run, text: '收到任务' })
      await db.rotate(pid, a.id)
      await assert.rejects(db.auth(token))
    } finally {
      await client.close()
      server.closeAllConnections()
      server.close()
    }
  })
})

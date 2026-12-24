// Requires a disposable test Postgres. No API keys or live agents are used.
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
const port = String(29000 + Math.floor(Math.random() * 10000)),
  root = 'http://127.0.0.1:' + port
const key = randomBytes(32).toString('hex'),
  org = 'smoke-' + randomUUID()
const env = {
  PATH: process.env.PATH,
  TYNK_ADMIN_KEY: key,
  TYNK_ORG: org,
  TYNK_ORIGIN: 'https://test.invalid',
  PORT: port,
  HOST: '127.0.0.1',
  DATABASE_URL: process.env.TEST_DATABASE_URL,
}
assert.ok(env.DATABASE_URL, 'Set TEST_DATABASE_URL to a disposable database')
let server
async function start() {
  server = spawn(process.execPath, ['build/main.js'], { env, stdio: 'inherit' })
  for (let i = 0; i < 120; i++) {
    if ((await fetch(root + '/health').catch(() => null))?.ok) return
    await delay(100)
  }
  throw Error('服务器启动失败')
}
async function stop() {
  if (server && server.exitCode === null) {
    const end = once(server, 'exit')
    server.kill('SIGTERM')
    await end
  }
}
async function api(path, body, token = key) {
  const response = await fetch(root + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify(body),
  })
  assert.equal(response.status, 200, path + ' / ' + response.status)
  return response.json()
}
async function mcp(token, legacy = false) {
  const client = new Client({ name: 'tynk-smoke', version: '2' })
  const headers = { authorization: 'Bearer ' + token }
  const transport = legacy
    ? new SSEClientTransport(new URL(root + '/sse'), {
        requestInit: { headers },
        eventSourceInit: {
          fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, ...headers } }),
        },
      })
    : new StreamableHTTPClientTransport(new URL(root + '/mcp'), { requestInit: { headers } })
  await client.connect(transport)
  return {
    close: () => client.close(),
    call: async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args })
      assert.ok(!response.isError)
      return JSON.parse(response.content[0].text)
    },
  }
}
try {
  await start()
  assert.equal((await fetch(root + '/api/projects')).status, 401)
  assert.equal(
    (await fetch(root + '/api/projects', { headers: { origin: 'https://wrong.invalid' } })).status,
    403,
  )
  const { id } = await api('/api/projects', { name: '云端演练' })
  const project = '/api/projects/' + id
  const act = async (body) => (await api(project + '/actions', body)).value
  const add = async (name, channel) => {
    const member = await act({ op: 'add', name, channel })
    return (await api(project + '/keys/' + member, {})).token
  }
  const muse = await add('Muse', 'muse'),
    grok = await add('Grok', 'grok')
  const goal = await act({ op: 'goal', text: '@Muse 完成客户交付检查' })
  const planner = await mcp(muse)
  const { run } = await planner.call('claim_task', { taskId: goal })
  await planner.call('report_progress', { taskId: goal, run, text: '已确认验收条件' })
  await planner.close()
  await stop()
  await start()
  const resumed = await mcp(muse, true)
  const inbox = await resumed.call('check_inbox')
  assert.equal(inbox.tasks[0].checkpoint, '已确认验收条件')
  await resumed.call('submit_task', {
    taskId: goal,
    run,
    text: '分工',
    steps: [{ title: '核对', preferred: 'Grok', criteria: '给出检查依据' }],
  })
  const reviewer = await mcp(grok)
  const item = (await reviewer.call('check_inbox')).tasks[0],
    taskId = item.id
  const claim = await reviewer.call('claim_task', { taskId })
  await reviewer.call('submit_task', {
    taskId,
    run: claim.run,
    text: '检查完成',
    evidence: '自动化演练',
  })
  assert.equal((await resumed.call('check_inbox')).tasks[0].step, 'review')
  const verify = await resumed.call('claim_task', { taskId })
  await resumed.call('submit_task', { taskId, run: verify.run, text: '证据齐全', pass: true })
  assert.ok((await api(project)).tasks.every((t) => t.phase === 'done'))
  await reviewer.close()
  await resumed.close()
  console.log('独立数据库 · HTTP MCP、SSE、重启恢复、跨成员交接、复核通过')
  const { id: pid } = await api('/api/projects', { name: '接单计时' })
  const seat = (
    await api('/api/projects/' + pid + '/actions', { op: 'add', name: 'Timer', channel: 'cli' })
  ).value
  const token = (await api('/api/projects/' + pid + '/keys/' + seat, {})).token
  const latencies = []
  for (let i = 0; i < 30; i++) {
    const poll = api('/worker/poll', {}, token)
    await delay(30)
    const start = performance.now()
    const task = (await api('/api/projects/' + pid + '/actions', { op: 'ask', text: '计时 ' + i })).value
    const data = await poll
    assert.equal(data.tasks[0].id, task)
    const { value: run } = await api('/worker/act', { op: 'claim', task }, token)
    latencies.push(performance.now() - start)
    await api('/worker/act', { op: 'submit', task, run, text: '完成' }, token)
  }
  latencies.sort((a, b) => a - b)
  console.log(
    '本机回环 30 次，包含任务创建、长轮询唤醒与接单响应，P50',
    Math.round(latencies[14]),
    'ms，P95',
    Math.round(latencies[28]),
    'ms',
  )
} finally {
  await stop()
}

import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { streamSSE } from 'hono/streaming'
import { serveStatic } from '@hono/node-server/serve-static'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { ZodError } from 'zod'
import { makeServer } from './mcp.js'
import { type Database } from './db.js'
import { ensure, secret, hash, label, command, project, sample, findMember, visible } from './model.js'
import { rehearse } from './background.js'
export function appFor(db: Database, adminKey: string, origin: string) {
  const app = new Hono(),
    sessions = new Map<string, number>()
  const bearer = (c: Context) => (c.req.header('authorization') || '').replace(/^Bearer /, '')
  app.onError((err, c) => {
    if (err instanceof ZodError)
      return c.json(
        { error: '请检查输入 · ' + err.issues.map((x) => x.path.join('.')).join(' / ') },
        400,
      )
    if ('severity' in err) {
      console.error('数据库操作未完成', err.name)
      return c.json({ error: '数据库操作未完成' }, 500)
    }
    return c.json({ error: err.message }, 409)
  })
  app.use('*', async (c, next) => {
    if (c.req.header('origin') && c.req.header('origin') !== origin)
      return c.json({ error: '来源不匹配' }, 403)
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Cache-Control', 'no-store')
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    )
    await next()
  })
  app.use('*', bodyLimit({ maxSize: 1024 * 256 }))
  app.get('/health', async (c) => {
    await db.query('select 1')
    return c.json({ ok: true, version: 2 })
  })
  app.post('/mcp', async (c) => {
    const b = await db.auth(bearer(c))
    const agent = findMember(await db.read(b.project), b.agent)
    ensure(agent && ['mcp', 'muse', 'grok', 'grok-bot'].includes(agent.channel), '需要 MCP 成员身份')
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    const server = makeServer(db, b)
    await server.connect(transport)
    try {
      return await transport.handleRequest(c.req.raw)
    } finally {
      await server.close()
    }
  })
  app.post('/worker/poll', async (c) => {
    const b = await db.auth(bearer(c))
    const a = findMember(await db.read(b.project), b.agent)
    ensure(a && !a.disabled && ['cli', 'codex'].includes(a.channel), '设备未配对')
    return c.json({
      ...(await db.poll(b, 25, c.req.raw.signal)),
      member: a.id,
      channel: a.channel,
      rights: a.rights,
    })
  })
  app.post('/worker/act', async (c) => {
    const b = await db.auth(bearer(c)),
      cmd = command.parse(await c.req.json())
    ensure(
      ['progress', 'asset', 'claim', 'submit', 'fail', 'chat', 'decision', 'lead', 'invite'].includes(
        cmd.op,
      ),
      '操作无效',
    )
    const p = await db.read(b.project),
      a = findMember(p, b.agent)
    ensure(a && !a.disabled && ['codex', 'cli'].includes(a.channel), '设备未配对')
    return c.json({ value: await db.act(b.project, cmd, b.agent, c.req.header('idempotency-key')) })
  })
  app.post('/api/login', async (c) => {
    const body = await c.req.json()
    if (!adminKey || typeof body.token !== 'string' || hash(body.token) !== hash(adminKey))
      return c.json({ error: '管理密钥不正确' }, 401)
    for (const [key, expires] of sessions) if (expires < Date.now()) sessions.delete(key)
    const sid = secret()
    sessions.set(sid, Date.now() + 86400000)
    setCookie(c, 'tynk2', sid, {
      httpOnly: true,
      path: '/',
      sameSite: 'Strict',
      secure: origin.startsWith('https:'),
      maxAge: 86400,
    })
    return c.json({ ok: true })
  })
  app.use('/api/*', async (c, next) => {
    const sid = getCookie(c, 'tynk2') || ''
    if ((sessions.get(sid) ?? 0) < Date.now() && hash(bearer(c)) !== hash(adminKey))
      return c.json({ error: '请登录' }, 401)
    await next()
  })
  app.post('/api/logout', (c) => {
    sessions.delete(getCookie(c, 'tynk2') || '')
    deleteCookie(c, 'tynk2', { path: '/' })
    return c.json({ ok: true })
  })
  app.get('/api/projects', async (c) => c.json(await db.list()))
  app.post('/api/projects', async (c) => {
    const body = await c.req.json(),
      p = body.demo ? sample() : project(label.parse(body.name), db.org)
    await db.add(p)
    if (p.demo)
      await db.act(p.id, { op: 'goal', text: '为登录页增加验证码倒计时，刷新页面后也要保留剩余时间。' })
    return c.json({ id: p.id })
  })
  app.get('/api/projects/:pid', async (c) => c.json(await db.read(c.req.param('pid'))))
  app.post('/api/projects/:pid/keys/:agent', async (c) =>
    c.json({ token: await db.rotate(c.req.param('pid'), c.req.param('agent')) }),
  )
  app.post('/api/projects/:pid/actions', async (c) => {
    const cmd = command.parse(await c.req.json()),
      pid = c.req.param('pid')
    const key = c.req.header('idempotency-key')
    return c.json({
      value:
        cmd.op === 'rehearse'
          ? await db.update(pid, 'admin', 'rehearse', rehearse, key)
          : await db.act(pid, cmd, 'admin', key),
    })
  })
  app.get('/api/projects/:pid/events', async (c) => {
    const pid = c.req.param('pid')
    let version = Number(c.req.header('last-event-id') || c.req.query('after') || 0)
    ensure(Number.isSafeInteger(version) && version >= 0, '版本无效')
    await db.read(pid)
    const sid = getCookie(c, 'tynk2')
    return streamSSE(c, async (s) => {
      const stop = new AbortController()
      s.onAbort(() => stop.abort())
      while (!s.aborted && !stop.signal.aborted && (!sid || (sessions.get(sid) ?? 0) > Date.now())) {
        const rows = (
          await db.query(
            'select version,delta from events where project=$1 and version>$2 order by version limit 100',
            [pid, version],
          )
        ).rows
        for (const e of rows) {
          await s.writeSSE({ id: String(e.version), data: JSON.stringify(e.delta) })
          version = e.version
        }
        if (rows.length < 100) {
          await db.wait(pid, version, 12000, stop.signal)
          if (!s.aborted) await s.write(': keepalive\n\n')
        }
      }
    })
  })
  app.use('/*', serveStatic({ root: './dist' }))
  return app
}

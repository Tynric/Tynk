import { createServer } from 'node:http'
import { getRequestListener } from '@hono/node-server'
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { appFor } from './app.js'
import { Database, home } from './db.js'
import { secret, ensure } from './model.js'
import { makeServer } from './mcp.js'
import { background } from './background.js'
process.umask(0o077)
const port = Number(process.env.PORT || 4322),
  host = process.env.HOST || '127.0.0.1'
const origin = process.env.TYNK_ORIGIN || 'http://127.0.0.1:' + port
const adminFile = join(home, 'admin.key')
let key = process.env.TYNK_ADMIN_KEY
ensure(new URL(origin).origin === origin, '请使用不带路径和尾部斜杠的完整来源地址')
if (host !== '127.0.0.1')
  ensure(
    key && origin.startsWith('https://') && process.env.DATABASE_URL,
    '独立部署需指定管理员密钥、HTTPS 入口和独立数据库',
  )
if (!key) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (!existsSync(adminFile)) writeFileSync(adminFile, secret(), { mode: 0o600, flag: 'wx' })
  key = readFileSync(adminFile, 'utf8').trim()
  console.log('管理密钥文件 · ' + adminFile)
}
ensure(key.length >= 32, '管理密钥至少 32 位')
const db = await Database.open()
const app = appFor(db, key, origin),
  listener = getRequestListener(app.fetch)
const streams = new Map<string, { transport: SSEServerTransport; token: string }>()
const server = createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', origin)
    if (u.pathname !== '/sse' && u.pathname !== '/messages') return await listener(req, res)
    if (req.headers.origin && req.headers.origin !== origin) throw Error()
    const token = (req.headers.authorization || '').replace(/^Bearer /, '')
    const b = await db.auth(token)
    if (u.pathname === '/sse' && req.method === 'GET') {
      const mcp = makeServer(db, b),
        transport = new SSEServerTransport('/messages', res)
      streams.set(transport.sessionId, { transport, token })
      res.on('close', () => {
        streams.delete(transport.sessionId)
        void mcp.close()
      })
      await mcp.connect(transport)
    } else {
      const s = streams.get(u.searchParams.get('sessionId') || '')
      ensure(s && s.token === token && req.method === 'POST', '无效会话')
      await s.transport.handlePostMessage(req, res)
    }
  } catch {
    if (!res.headersSent) res.writeHead(401)
    res.end()
  }
})
server.once('error', async () => {
  console.error('服务启动失败，请检查监听端口')
  stop()
  await db.close()
  process.exit(1)
})
const stop = background(db)
server.listen(port, host, () => console.log('Tynk 2.1 · ' + origin))
async function quit() {
  stop()
  server.close()
  server.closeAllConnections()
  await db.close()
  process.exit(0)
}
process.once('SIGTERM', quit)
process.once('SIGINT', quit)

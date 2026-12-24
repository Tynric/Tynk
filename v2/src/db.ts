import { PGlite } from '@electric-sql/pglite'
import { Pool } from 'pg'
import { EventEmitter } from 'node:events'
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensure, hash, secret, findMember, type Project, type Cmd, type Agent } from './model.js'
import { mutate, inbox } from './engine.js'
import { schedule, eligible, hold } from './schedule.js'

export const home = resolve(
  process.env.TYNK_HOME || fileURLToPath(new URL('../.local', import.meta.url)),
)
type Query = (q: string, params?: any[]) => Promise<{ rows: any[] }>
const ddl = [
  'create table if not exists projects(org text not null,id text primary key,version int not null,meta jsonb not null)',
  'create table if not exists objects(project text references projects(id),kind text, id text, pos int not null, body jsonb not null, primary key(project,kind,id))',
  "create unique index if not exists single_execution on objects(project,(body->>'task')) where kind='runs' and not (body ? 'ended')",
  'create table if not exists credentials(token_hash text primary key,project text references projects(id),agent text,unique(project,agent))',
  'create table if not exists events(project text references projects(id),version int,at bigint,actor text,op text,delta jsonb, primary key(project,version))',
  'create table if not exists receipts(project text references projects(id),actor text,key text,signature text,response jsonb,primary key(project,actor,key))',
]
const tables = ['tasks', 'agents', 'runs', 'assets', 'notes'] as const
export function meta(p: Project) {
  let { agents, runs, assets, tasks, notes, ...props } = p
  return props
}
export type Binding = { project: string; agent: string; digest?: string }
export class Database {
  events = new EventEmitter()
  cache = new Map<string, Project>()
  constructor(
    readonly org: string,
    readonly query: Query,
    readonly tx: <T>(fn: (query: Query) => Promise<T>) => Promise<T>,
    readonly close: () => Promise<void>,
  ) {
    this.events.setMaxListeners(0)
  }
  static async open(
    folder = home,
    url = process.env.DATABASE_URL,
    org = process.env.TYNK_ORG || 'default',
  ) {
    let db: Database
    if (url) {
      const pool = new Pool({ connectionString: url, max: 8 })
      db = new Database(
        org,
        (q, v) => pool.query(q, v),
        async (f) => {
          const c = await pool.connect()
          try {
            await c.query('BEGIN')
            const out = await f((q, v) => c.query(q, v))
            await c.query('COMMIT')
            return out
          } catch (err) {
            await c.query('ROLLBACK')
            throw err
          } finally {
            c.release()
          }
        },
        () => pool.end(),
      )
    } else {
      if (folder !== ':memory:') mkdirSync(folder, { recursive: true, mode: 0o700 })
      const file = resolve(folder, 'coordinator.pid')
      if (folder !== ':memory:') {
        try {
          writeFileSync(file, String(process.pid), { mode: 0o600, flag: 'wx' })
        } catch {
          throw Error('数据目录已有实例锁，请检查 ' + file + ' 中的进程是否仍在运行')
        }
      }
      const unlock = () => {
        if (folder !== ':memory:' && readFileSync(file, 'utf8') === String(process.pid)) unlinkSync(file)
      }
      const pg = new PGlite(folder === ':memory:' ? undefined : resolve(folder, 'postgres'))
      db = new Database(
        org,
        (q, v) => pg.query(q, v),
        (f) => pg.transaction((c) => f((q, v) => c.query(q, v))),
        async () => {
          await pg.close()
          unlock()
        },
      )
    }
    try {
      for (const stmt of ddl) await db.query(stmt)
    } catch (err) {
      await db.close()
      throw err
    }
    return db
  }
  async list() {
    return (
      await this.query("select meta from projects where org=$1 order by (meta->>'created')::bigint", [
        this.org,
      ])
    ).rows.map((x) => x.meta as ReturnType<typeof meta>)
  }
  async read(pid: string, q: Query = this.query, lock = false): Promise<Project> {
    const row = (
      await q('select meta,version from projects where org=$1 and id=$2' + (lock ? ' for update' : ''), [
        this.org,
        pid,
      ])
    ).rows[0]
    ensure(row, '项目不存在')
    const cached = this.cache.get(pid)
    if (cached && cached.version === row.version) return structuredClone(cached)
    if (!lock) return this.tx((client) => this.read(pid, client, true))
    const p = { ...row.meta, agents: [], tasks: [], runs: [], assets: [], notes: [] }
    for (const x of (await q('select kind,body from objects where project=$1 order by pos', [pid])).rows)
      p[x.kind].push(x.body)
    return p
  }
  async save(q: Query, p: Project, old: Project | undefined, actor: string, op: string) {
    p.version++
    const delta: any = { meta: meta(p) },
      data: any[] = []
    for (const table of tables) {
      const items = p[table]
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (old && JSON.stringify(old[table][i]) === JSON.stringify(item)) continue
        data.push({ kind: table, id: item.id, pos: i, body: item })
        ;(delta[table] ??= []).push(item)
      }
    }
    if (!old)
      await q('insert into projects(org,id,version,meta) values($1,$2,$3,$4)', [
        p.org,
        p.id,
        p.version,
        JSON.stringify(meta(p)),
      ])
    else
      await q('update projects set version=$2,meta=$3 where id=$1', [
        p.id,
        p.version,
        JSON.stringify(meta(p)),
      ])
    if (data.length)
      await q(
        'insert into objects select $1,kind,id,pos,body from jsonb_to_recordset($2::jsonb) as x(kind text,id text,pos int,body jsonb) on conflict(project,kind,id) do update set body=excluded.body,pos=excluded.pos',
        [p.id, JSON.stringify(data)],
      )
    await q('insert into events values($1,$2,$3,$4,$5,$6)', [
      p.id,
      p.version,
      Date.now(),
      actor,
      op,
      JSON.stringify(old ? delta : { reset: true }),
    ])
    return delta
  }
  async add(p: Project) {
    p.org = this.org
    await this.tx((q) => this.save(q, p, undefined, 'admin', 'create'))
    this.cache.set(p.id, structuredClone(p))
    return p
  }
  async auth(token: string): Promise<Binding> {
    const b = (
      await this.query(
        'select project,agent from credentials join projects on projects.id=project where token_hash=$1 and org=$2',
        [hash(token), this.org],
      )
    ).rows[0]
    ensure(b, '连接凭证无效')
    return { ...b, digest: hash(token) }
  }
  async rotate(pid: string, who: string) {
    const p = await this.read(pid)
    ensure(
      !p.demo && !p.archived && findMember(p, who)?.channel !== 'api' && findMember(p, who)?.id === who,
      '需要真实成员',
    )
    let token = secret()
    await this.query(
      'insert into credentials values($1,$2,$3) on conflict(project,agent) do update set token_hash=excluded.token_hash',
      [hash(token), pid, who],
    )
    this.events.emit(pid)
    return token
  }
  async update<T>(
    pid: string,
    actor: string,
    op: string,
    fn: (p: Project) => T,
    key?: string,
    signature = '',
  ) {
    let snapshot: Project | undefined
    const res = await this.tx(async (q) => {
      const p = await this.read(pid, q, true)
      if (key) {
        const entry = (
          await q('select signature,response from receipts where project=$1 and actor=$2 and key=$3', [
            pid,
            actor,
            key,
          ])
        ).rows[0]
        if (entry) {
          ensure(entry.signature === signature, '重复请求的参数不一致')
          return entry.response.value as T
        }
      }
      const old = structuredClone(p)
      const value = fn(p)
      for (const r of p.runs.filter((x) => !x.ended)) {
        const t = p.tasks.find((x) => x.id === r.task)!,
          a = findMember(p, r.member)!
        if (!eligible(p, t, a, r.step)) hold(p, t, r, '权限已改变，请重新核对', Date.now())
      }
      schedule(p)
      if (JSON.stringify(p) !== JSON.stringify(old)) {
        await this.save(q, p, old, actor, op)
        snapshot = p
      }
      if (key)
        await q('insert into receipts values($1,$2,$3,$4,$5)', [
          pid,
          actor,
          key,
          signature,
          JSON.stringify({ value }),
        ])
      return value
    })
    if (snapshot) {
      const s = snapshot as Project
      if ((this.cache.get(pid)?.version ?? 0) < s.version) this.cache.set(pid, s)
      this.events.emit(pid, s.version)
    }
    return res
  }
  async act(pid: string, c: Cmd, who = 'admin', key?: string) {
    return this.update(pid, who, c.op, (p) => mutate(p, c, who), key, hash(JSON.stringify(c)))
  }
  async wait(pid: string, version: number, ms: number, signal?: AbortSignal) {
    if (signal?.aborted || (this.cache.get(pid)?.version ?? 0) > version) return
    await new Promise<void>((done) => {
      const clear = () => {
        clearTimeout(timer)
        this.events.off(pid, clear)
        signal?.removeEventListener('abort', clear)
        done()
      }
      const timer = setTimeout(clear, ms)
      this.events.once(pid, clear)
      signal?.addEventListener('abort', clear, { once: true })
    })
  }
  async poll(b: Binding, seconds = 0, signal?: AbortSignal) {
    const until = Date.now() + Math.min(55, Math.max(0, seconds)) * 1000
    await this.update(b.project, b.agent, 'poll', (p) => {
      const a = findMember(p, b.agent)
      ensure(a && !a.disabled, '成员已停用')
      a.lastSeen = Date.now()
      a.watchUntil = Math.max(a.watchUntil, until)
    })
    for (;;) {
      const p = await this.read(b.project)
      const a = findMember(p, b.agent)
      ensure(a && !a.disabled, '成员已停用')
      if (b.digest)
        ensure(
          (
            await this.query(
              'select 1 from credentials where project=$1 and agent=$2 and token_hash=$3',
              [b.project, b.agent, b.digest],
            )
          ).rows.length,
          '凭证已失效',
        )
      const data = inbox(p, a)
      if (data.hasWork || data.paused || Date.now() >= until || signal?.aborted) {
        if (data.tasks.some((t) => !t.received))
          await this.update(b.project, b.agent, 'received', (state) => {
            for (const t of state.tasks) if (t.offered === b.agent) t.received ??= Date.now()
          })
        return data
      }
      await this.wait(b.project, p.version, Math.min(5000, until - Date.now()), signal)
    }
  }
}

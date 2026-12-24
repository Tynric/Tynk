import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { serve } from '@hono/node-server'
import { appFor } from '../src/app.js'
import { Database } from '../src/db.js'
import { addAgent, base, command, project, secret } from '../src/model.js'
import { workspace } from '../src/workspace.js'

test('本地执行与断线保护', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'tynk-worker-')),
    root = join(tmp, 'repo'),
    file = join(root, 'test.txt')
  mkdirSync(root)
  writeFileSync(file, 'old\n')
  const originalMode = statSync(file).mode & 0o777
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: root,
      encoding: 'utf8',
      stdio: 'pipe',
    })
  writeFileSync(join(root, 'second.txt'), 'other')
  git('init', '-q')
  git('add', 'test.txt', 'second.txt')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '--no-gpg-sign',
    '-qm',
    'fixture',
  )
  const db = await Database.open(':memory:', '')
  const p = project('真实进程模拟', db.org),
    a = addAgent(p, { op: 'add', name: '本地执行', channel: 'cli', rights: base })
  await db.add(p)
  const server = serve({
    fetch: appFor(db, secret(), 'http://127.0.0.1').fetch,
    hostname: '127.0.0.1',
    port: 0,
  })
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await db.close()
    rmSync(tmp, { recursive: true, force: true })
  })
  const env = {
    HOME: tmp,
    PATH: process.env.PATH,
    TYNK_ROOT: root,
    TYNK_STATE: join(tmp, 'cache'),
    TYNK_FILES: '["test.txt"]',
    TYNK_URL: 'http://127.0.0.1:' + (server.address() as any).port,
    TYNK_TOKEN: await db.rotate(p.id, a.id),
    TYNK_TEST: JSON.stringify([
      process.execPath,
      '-e',
      `if(process.env.TYNK_TOKEN||require('fs').readFileSync('test.txt','utf8')!=='new\\n')process.exit(1)`,
    ]),
    TYNK_COMMAND: JSON.stringify([
      process.execPath,
      '-e',
      `if(process.env.TYNK_TOKEN)process.exit(1);console.log(JSON.stringify({text:'交付新文本',changes:[{path:'test.txt',content:'new\\n'}]}))`,
    ]),
    TYNK_WRITEBACK: '1',
    TYNK_ONCE: '1',
  }
  const run = () =>
    promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/worker.ts'], { env, timeout: 20000 })
  await t.test('空闲长轮询被新增任务唤醒，隔离测试、复测及写回', async () => {
    const first = run()
    for (let i = 0; i < 100; i++) {
      if ((await db.read(p.id)).agents[0].watchUntil > Date.now()) break
      await delay(50)
    }
    assert.ok((await db.read(p.id)).agents[0].watchUntil > Date.now())
    const start = Date.now()
    await db.act(
      p.id,
      command.parse({
        op: 'work',
        name: '检查',
        text: '检查',
        steps: [{ title: '替换文本', criteria: '变为 new', risk: 'low', kind: 'code' }],
      }),
    )
    await first
    const item = (await db.read(p.id)).tasks.at(-1)!
    assert.equal(item.phase, 'integrate')
    const ms = (await db.read(p.id)).runs[0].started - start
    t.diagnostic('单次空闲唤醒至接单 ' + ms + ' ms')
    assert.ok(ms < 1500)
    assert.equal(readFileSync(file, 'utf8'), 'old\n')
    await run()
    assert.equal((await db.read(p.id)).tasks.at(-1)?.phase, 'done')
    assert.equal(readFileSync(file, 'utf8'), 'new\n')
    assert.equal(statSync(file).mode & 0o777, originalMode)
    assert.equal(git('worktree', 'list', '--porcelain').split('worktree ').length, 2)
  })
  await t.test('并行提案在已写回的基线上重新验证', async () => {
    Object.assign(process.env, env)
    const signal = new AbortController().signal
    writeFileSync(file, 'old\n')
    process.env.TYNK_FILES = '["second.txt"]'
    const marker = join(tmp, 'combined')
    process.env.TYNK_TEST = JSON.stringify([
      process.execPath,
      '-e',
      `const fs=require('fs');if(fs.readFileSync('second.txt','utf8')!=='next')process.exit(1);if(fs.readFileSync('test.txt','utf8')==='new\\n')fs.writeFileSync(${JSON.stringify(marker)},'verified')`,
    ])
    const second = workspace()
    const { change } = await second.prepare([{ path: 'second.txt', content: 'next' }], signal)
    Object.assign(process.env, env)
    const first = workspace()
    const item = await first.prepare([{ path: 'test.txt', content: 'new\n' }], signal)
    await first.integrate(item.change, signal, async () => true)
    await second.integrate(change, signal, async () => true)
    assert.equal(readFileSync(marker, 'utf8'), 'verified')
    assert.equal(readFileSync(join(root, 'second.txt'), 'utf8'), 'next')
    writeFileSync(join(root, 'second.txt'), 'other')
  })
  await t.test('文件并发编辑、越界文件、失败检查与权限变化', async () => {
    Object.assign(process.env, env)
    writeFileSync(file, 'old\n')
    const signal = new AbortController().signal,
      changes = [{ path: 'test.txt', content: 'new\n' }]
    const w = workspace()
    await assert.rejects(w.prepare([{ path: '../secrets', content: 'bad' }], signal))
    const { change } = await w.prepare(changes, signal)
    await assert.rejects(
      w.integrate(change, signal, async () => {
        throw Error('拒绝')
      }),
    )
    assert.equal(readFileSync(file, 'utf8'), 'old\n')
    writeFileSync(file, 'human\n')
    await assert.rejects(w.integrate(change, signal, async () => true))
    assert.equal(readFileSync(file, 'utf8'), 'human\n')
    writeFileSync(file, 'old\n')
    process.env.TYNK_TEST = JSON.stringify([process.execPath, '-e', 'process.exit(1)'])
    await assert.rejects(workspace().prepare(changes, signal))
    assert.equal(readFileSync(file, 'utf8'), 'old\n')
  })
})

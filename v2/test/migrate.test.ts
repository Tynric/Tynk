import { test } from 'node:test'
import assert from 'node:assert/strict'
import { convert, backup, restore } from '../src/migrate.js'
import { Database } from '../src/db.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
test('旧数据过滤、项目锁、冷启动持久化、恢复校验', async () => {
  const [p] = convert(
    {
      rooms: [{ id: 'one', name: '归档', workspacePath: '/private' }],
      messages: [
        { roomId: 'one', content: 'TOKEN=secret' },
        { roomId: 'one', content: 'private', whisperTo: 'M' },
      ],
    },
    'default',
  )
  assert.equal(p.notes.length, 1)
  assert.ok(!JSON.stringify(p).includes('secret'))
  assert.ok(p.archived && p.paused)
  const tmp = mkdtempSync(join(tmpdir(), 'tynk-restore-'))
  try {
    const db = await Database.open(tmp, '', 'default')
    try {
      await assert.rejects(Database.open(tmp, '', 'default'))
      await db.add(p)
    } finally {
      await db.close()
    }
    const fresh = await Database.open(tmp, '', 'default')
    try {
      assert.deepEqual(await fresh.read(p.id), p)
      const raw = JSON.parse(backup([await fresh.read(p.id)]))
      const [r] = restore(raw, 'new')
      assert.equal(r.org, 'new')
      assert.ok(r.paused)
      raw.projects[0].name = 'changed'
      assert.throws(() => restore(raw, 'new'))
    } finally {
      await fresh.close()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

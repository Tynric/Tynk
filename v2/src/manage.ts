import { readFileSync, writeFileSync } from 'node:fs'
import { Database } from './db.js'
import { convert, backup, restore } from './migrate.js'
import { ensure } from './model.js'
process.umask(0o077)
const [op, path] = process.argv.slice(2)
ensure(
  path && ['preview', 'import', 'backup', 'restore'].includes(op),
  '使用 preview | import | backup | restore 和文件名',
)
const org = process.env.TYNK_ORG || 'default'
const raw = op === 'backup' ? null : JSON.parse(readFileSync(path, 'utf8'))
const states = op === 'backup' ? [] : op === 'restore' ? restore(raw, org) : convert(raw, org)
if (op === 'preview' || op === 'import')
  console.log(
    '待导入归档',
    states.length,
    '公共消息',
    states.reduce((n, p) => n + p.notes.filter((x) => x.type !== 'status').length, 0),
    '产物版本',
    states.reduce((n, p) => n + p.assets.length, 0),
  )
if (op !== 'preview') {
  const db = await Database.open()
  try {
    const list = await db.list()
    if (op === 'backup') {
      const data = []
      for (const item of list) data.push(await db.read(item.id))
      writeFileSync(path, backup(data), { mode: 0o600, flag: 'wx' })
      console.log('已备份项目', data.length)
    } else {
      if (op === 'restore') ensure(!list.length, '只允许恢复到空组织')
      const pending = states.filter((p) => !list.some((x) => x.id === p.id))
      await db.tx(async (q) => {
        for (const p of pending) await db.save(q, p, undefined, 'admin', op)
      })
      console.log('新增暂停项目', pending.length, '跳过已存在项目', states.length - pending.length)
    }
  } finally {
    await db.close()
  }
}

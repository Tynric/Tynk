import { z } from 'zod'
import { hash, id, project, ensure, note, type Project } from './model.js'
const time = z.union([z.number(), z.string()]).optional()
const room = z.object({ id: z.string(), name: z.string(), createdAt: time })
const item = z.object({ roomId: z.string(), createdAt: time }).passthrough()
const legacy = z.object({
  rooms: z.array(room),
  messages: z.array(item),
  artifacts: z.array(item).default([]),
  tasks: z.array(item).default([]),
  mapNodes: z.array(item).default([]),
})
const timestamp = (v: unknown) => (typeof v === 'number' ? v : Date.parse(String(v)) || Date.now())
const sanitize = (v: unknown) =>
  String(v ?? '')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, '[私钥已隐藏]')
    .replace(/(?:bearer\s+|(?:token|key|password|secret)\s*[=:]\s*["']?)[^\s,"'&]+/gi, '[密钥已隐藏]')
    .replace(/\/Users\/[^\s]+/g, '[本地路径]')
export function convert(raw: unknown, org: string) {
  const data = legacy.parse(raw)
  return data.rooms
    .filter((r) => r.id !== '__pool__')
    .map((r) => {
      const p = project(sanitize(r.name), org)
      p.id = 'v1-' + hash(org + '\0' + r.id).slice(0, 32)
      p.paused = p.archived = true
      p.created = timestamp(r.createdAt)
      for (const m of data.messages.filter(
        (x) => x.roomId === r.id && !x.whisperTo && !x.private && !x.isPrivate,
      )) {
        p.notes.push({
          id: id(),
          by: '历史 · ' + sanitize(m.senderName),
          at: timestamp(m.createdAt),
          type: Array.isArray(m.tags) && m.tags.includes('DECISION') ? 'decision' : 'chat',
          text: sanitize(m.content),
        })
      }
      for (const a of data.artifacts.filter((x) => x.roomId === r.id && !x.whisperTo)) {
        for (const v of z
          .array(
            z.object({
              content: z.string(),
              author: z.string().optional(),
              version: z.number(),
              createdAt: time,
            }),
          )
          .parse(a.versions)) {
          p.assets.push({
            id: id(),
            name: sanitize(a.title),
            version: v.version,
            text: sanitize(v.content),
            by: sanitize(v.author),
            at: timestamp(v.createdAt),
            targets: [],
            source: 'v1',
          })
        }
      }
      for (const m of [...data.tasks, ...data.mapNodes].filter((x) => x.roomId === r.id && !x.whisperTo))
        p.notes.push({
          id: id(),
          by: '历史记录',
          type: 'status',
          text: sanitize(m.summary ?? m.title),
          at: timestamp(m.createdAt),
        })
      p.notes.sort((a, b) => a.at - b.at)
      return p
    })
}
export function backup(projects: Project[]) {
  const data = JSON.stringify(projects)
  return JSON.stringify({ format: 'tynk-v2.1', checksum: hash(data), projects })
}
export function restore(raw: unknown, org: string) {
  const bundle = z
    .object({ format: z.literal('tynk-v2.1'), checksum: z.string(), projects: z.array(z.any()) })
    .parse(raw)
  ensure(hash(JSON.stringify(bundle.projects)) === bundle.checksum, '备份校验失败')
  return bundle.projects.map((p: Project) => {
    ensure(
      [p.notes, p.agents, p.assets, p.runs, p.tasks].every(Array.isArray) && typeof p.name === 'string',
      '快照结构无效',
    )
    p.org = org
    p.version = 0
    p.paused = true
    for (const a of p.agents) {
      a.lastSeen = a.watchUntil = 0
      if (!p.demo) a.disabled = true
    }
    for (const t of p.tasks) {
      t.offered = undefined
      if (t.run) {
        const r = p.runs.find((r) => r.id === t.run)
        if (r) {
          r.ended = Date.now()
          r.reason = 'restore'
          t.hold = r.step
        }
        t.run = undefined
        t.phase = 'blocked'
        t.stop = '恢复前请核对原执行现场'
      }
    }
    note(p, 'system', '已从快照恢复，请重新配对并核对中断工作。')
    return p
  })
}

// All Hub writers share this registry, including rooms bound to the same folder.
// A marker surviving a restart is deliberately not cleared by a timeout.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const active = new Map<string, { root: string; paths?: string[] }>()
const key = (v: string) => createHash('sha256').update(v).digest('hex')
const marker = (root: string) =>
  path.resolve(process.env.TYNK_DATA_DIR || '../data', 'write-owners', key(root) + '.json')
const inside = (file: string, root: string) => file === root || file.startsWith(root + path.sep)
export function checkWrite(root: string, files?: string[]) {
  root = fs.realpathSync(root)
  const paths = files?.map((f) => path.resolve(root, f))
  if (paths?.some((f) => !inside(f, root))) throw Error('写入超出项目目录')
  for (const item of active.values()) {
    if (!inside(root, item.root) && !inside(item.root, root)) continue
    if (!paths || !item.paths || paths.some((p) => item.paths!.includes(p))) throw Error('项目写入排队中')
  }
  if (fs.existsSync(marker(root))) throw Error('上次写入未确认停止，请先核对项目')
}
// One pending callback per seat. An unlock wakes waiters in insertion order;
// each rechecks permissions and takes the lock before starting.
const waiters = new Map<string,{root:string;wake:()=>void}>()
export function onWriteRelease(root:string,seat:string,wake:()=>void){
  waiters.set(seat,{root:fs.realpathSync(root),wake})
}
function released(root:string){
  for(const [key,item] of waiters){
    if(!inside(root,item.root)&&!inside(item.root,root))continue
    waiters.delete(key)
    queueMicrotask(item.wake)
  }
}
export function reserveWrite(root: string, files?: string[]) {
  root = fs.realpathSync(root)
  checkWrite(root, files)
  const id = randomUUID()
  const file = marker(root)
  if (!files) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    fs.writeFileSync(file, JSON.stringify({ id, at: Date.now(), hub: process.pid }), {
      flag: 'wx',
      mode: 0o600,
    })
  }
  active.set(id, { root, paths: files?.map((f) => path.resolve(root, f)) })
  return (uncertain = false) => {
    if (!active.delete(id)) return
    try {
      if (!files && !uncertain && fs.existsSync(file) && JSON.parse(fs.readFileSync(file,'utf8')).id===id) fs.unlinkSync(file)
    } finally { released(root) }
  }
}
export function pendingWriter(folder?: string) {
  if (!folder || !fs.existsSync(folder)) return
  const root = fs.realpathSync(folder)
  if ([...active.values()].some((a) => a.root === root && !a.paths)) return
  const file = marker(root)
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')).id as string
}
export function acknowledgeWriter(folder: string, id: string) {
  if (!id || pendingWriter(folder) !== id) throw Error('写入状态已变化')
  fs.unlinkSync(marker(fs.realpathSync(folder)))
}
export function changedFiles(folder: string | undefined, versions?: Record<string, string | null>) {
  if (!versions) return []
  return Object.keys(versions).filter((name) => {
    try {
      if (!folder) return true
      const root = fs.realpathSync(folder),
        full = path.resolve(root, name)
      if (!inside(full, root)) return true
      if (versions[name] === null) return !!fs.lstatSync(full, { throwIfNoEntry: false })
      return (
        fs.realpathSync(full) !== full ||
        fs.statSync(full).size > 16 * 1024 * 1024 ||
        createHash('sha256').update(fs.readFileSync(full)).digest('hex') !== versions[name]
      )
    } catch {
      return true
    }
  })
}

import { createHash, randomUUID, randomBytes } from 'node:crypto'
import { z } from 'zod'
export const id = () => randomUUID(),
  secret = () => randomBytes(32).toString('base64url'),
  hash = (x: string) => createHash('sha256').update(x).digest('hex')
export const action = z.enum(['discuss', 'plan', 'review', 'code', 'sync', 'paid', 'integrate'])
export type Right = z.infer<typeof action>
export const channels = z.enum(['muse', 'grok', 'grok-bot', 'mcp', 'codex', 'cli', 'api', 'demo'])
export type Agent = {
  id: string
  name: string
  channel: z.infer<typeof channels>
  skills: string[]
  subscriptions: string[]
  rights: Right[]
  lastSeen: number
  disabled: boolean
  readyAt: number
  watchUntil: number
  slot?: string
  modelKey?: string
  connection?: string
  account?: string
  confirmedAccount?: string
  hosted?: boolean
  unavailable?: boolean
}
export type Phase =
  | 'ready'
  | 'waiting'
  | 'running'
  | 'review'
  | 'approval'
  | 'integrate'
  | 'done'
  | 'blocked'
  | 'cancelled'
export type Kind = 'plan' | 'discussion' | 'work' | 'code'
export type Run = {
  id: string
  task: string
  member: string
  step: 'execute' | 'review' | 'integrate'
  offeredAt?: number
  received?: number
  started: number
  lease: number
  last: number
  first?: number
  ended?: number
  reason?: string
  updates?: { at: number; text: string }[]
  checkpoint?: string
  device?: string
  account?: string
  modelKey?: string
  revision: number
  ref?: string
}
export type Task = {
  guided?: boolean
  swarm?: boolean
  proposal?: NonNullable<Cmd['steps']>
  finalGate?: boolean
  source?: { request: string; summary: string; issue: string }
  owner?: string
  pinned?: string
  lateReply?: string
  assignment?: string
  contributors?: string[]
  files?: Record<string,string>
  verification?: string
  stale?: boolean
  history?: {revision:number; evidence?:string; files?:Record<string,string>; result?:string}[]
  helpFor?: string
  helpId?: string
  question?: { text: string; choices: string[]; token: string }
  requests?: number
  instructions?: string[]
  queued?: string[]
  checkpoint?: string
  teamBudgetId?: string
  id: string
  coordination?: 'lead' | 'free' | 'autonomous'
  goal: string
  title: string
  criteria: string
  kind: Kind
  phase: Phase
  requires: string[]
  lead?: string
  preferred?: string
  preferredReviewer?: string
  rights: Right[]
  priority: number
  created: number
  readyAt: number
  offered?: string
  offeredAt?: number
  received?: number
  webhookAt?: number
  failures: number
  skip: string[]
  run?: string
  worker?: string
  result?: string
  evidence?: string
  change?: string
  revision: number
  reviews: { account?: string; modelKey?: string; by: string; note: string; pass: boolean; version: number }[]
  depth: number
  risk: 'low' | 'normal' | 'core' | 'high'
  approved?: boolean
  stop?: string
  recovery?: string
  hold?: Run['step']
  completed?: number
}
export type Note = {
  id: string
  by: string
  at: number
  text: string
  task?: string
  type: 'chat' | 'decision' | 'goal' | 'status' | 'result'
}
export type Asset = {
  id: string
  name: string
  by: string
  task?: string
  version: number
  text: string
  at: number
  targets: string[]
  source?: string
}
export type Project = {
  teamLimit?: number
  id: string
  swarm?: { executor: string; reviewer: string; alternate?: string; maxRuns?: number }
  capacity?: number
  name: string
  org: string
  version: number
  created: number
  paused: boolean
  archived: boolean
  mode: 'auto' | 'free' | 'lead' | 'autonomous'
  lead?: string
  rights: Right[]
  budget: number
  spent: number
  agents: Agent[]
  tasks: Task[]
  runs: Run[]
  notes: Note[]
  assets: Asset[]
  demo: boolean
}
export const base: Right[] = ['discuss', 'plan', 'review', 'code', 'sync', 'integrate']
export const project = (name: string, org: string, demo = false): Project => ({
  id: id(),
  name,
  org,
  version: 0,
  created: Date.now(),
  paused: false,
  archived: false,
  mode: 'auto',
  rights: [...base],
  budget: 0,
  spent: 0,
  agents: [],
  tasks: [],
  runs: [],
  notes: [],
  assets: [],
  demo,
})
export function ensure(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason)
}
export function allRights() {
  const rights: Right[] = process.env.TYNK_ALLOW_PAID === '1' ? [...base, 'paid'] : base
  const deny = process.env.TYNK_DENY?.split(',') ?? []
  return rights.filter((v) => !deny.includes(v))
}
export function allowed(p: Project, a: Agent, r: Right, t?: Task) {
  return (
    !a.disabled &&
    allRights().includes(r) &&
    p.rights.includes(r) &&
    a.rights.includes(r) &&
    (!t || t.rights.includes(r))
  )
}
export const text = z.string().trim().min(1).max(12000),
  label = text.max(100),
  rights = z.array(action).max(7)
export const stepSchema = z.object({
  title: label,
  kind: z.enum(['code', 'work']).default('work'),
  criteria: text.max(1200),
  dependsOn: z.array(z.number().int().min(0)).max(12).default([]),
  preferred: label.optional(),
  risk: z.enum(['low', 'normal', 'core', 'high']).default('normal'),
  rights: rights.optional(),
})
export const command = z.object({
  op: z.string().min(1).max(40),
  swarm: z.boolean().optional(),
  question: text.max(1200).optional(),
  choices: z.array(label).max(6).optional(),
  helper: label.optional(),
  assistCode: z.boolean().optional(),
  cascade: z.boolean().optional(),
  dependency: label.optional(),
  replacement: label.optional(),
  waive: z.boolean().optional(),
  task: label.optional(),
  member: label.optional(),
  run: label.optional(),
  revision: z.number().int().optional(),
  text: text.optional(),
  name: label.optional(),
  evidence: text.optional(),
  skills: z.array(label).max(32).optional(),
  subscriptions: z.array(label).max(32).optional(),
  rights: rights.optional(),
  channel: channels.optional(),
  mode: z.enum(['auto', 'free', 'lead', 'autonomous']).optional(),
  steps: z.array(stepSchema).max(12).optional(),
  first: z.boolean().optional(),
  pass: z.boolean().optional(),
  change: z.string().max(180).optional(),
  targets: z.array(label).max(32).optional(),
  maxRuns: z.number().int().min(1).max(500).optional(),
  capacity: z.number().int().min(1).max(32).optional(),
  budget: z.number().int().min(0).max(1000000).optional(),
  source: label.optional(),
  ref: label.optional(),
})
export type Cmd = z.infer<typeof command>
export function addAgent(p: Project, c: Cmd): Agent {
  const name = label.parse(c.name)
  ensure(
    !/^[a-f0-9-]{36}$/i.test(name) &&
      !p.agents.some((x) => x.name.toLowerCase() === name.toLowerCase()) &&
      !['human', 'system', 'admin'].includes(name.toLowerCase()),
    '成员名已使用',
  )
  const channel = channels.parse(c.channel)
  ensure((channel === 'demo') === p.demo, '演练与真实成员必须隔离')
  let a: Agent = {
    id: id(),
    name,
    channel,
    skills: c.skills ?? [],
    subscriptions: c.subscriptions ?? [],
    rights: c.rights ?? ['discuss', 'plan', 'review'],
    disabled: false,
    lastSeen: 0,
    readyAt: 0,
    watchUntil: 0,
  }
  p.agents.push(a)
  return a
}
export function note(
  p: Project,
  by: string,
  content: string,
  type: Note['type'] = 'status',
  task?: string,
) {
  p.notes.push({ id: id(), at: Date.now(), by, text: content, type, task })
}
export function active(p: Project, t: Task) {
  return p.runs.find((r) => r.id === t.run && !r.ended)
}
export function findMember(p: Project, name?: string) {
  return p.agents.find((a) => a.id === name) ?? p.agents.find((a) => a.name === name)
}
export function visible(p: Project, a: Agent) {
  return p.assets.filter(
    (f) =>
      allowed(
        p,
        a,
        'sync',
        p.tasks.find((t) => t.id === f.task),
      ) &&
      (!f.targets.length || f.targets.includes(a.id)),
  )
}
export function sample() {
  const p = project('登录体验改造', 'local', true)
  for (const [name, skills] of [
    ['Muse', '界面 设计 交互'],
    ['Codex', '登录 接口 后端'],
    ['Grok', '评审 测试 接口'],
  ])
    addAgent(p, { op: 'add', channel: 'demo', name, skills: skills.split(' '), rights: base })
  return p
}

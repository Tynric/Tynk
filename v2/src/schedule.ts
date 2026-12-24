import {
  allowed,
  active,
  ensure,
  id,
  note,
  findMember,
  base,
  type Project,
  type Task,
  type Run,
  type Agent,
  type Right,
  type Kind,
} from './model.js'
export function create(
  p: Project,
  title: string,
  kind: Kind,
  criteria: string,
  extra: Partial<Task> = {},
) {
  const now = Date.now(),
    key = id()
  const t: Task = {
    id: key,
    goal: key,
    title,
    criteria,
    kind,
    phase: 'ready',
    requires: [],
    rights: [...base, 'paid'],
    priority: 0,
    created: now,
    readyAt: now,
    failures: 0,
    skip: [],
    revision: 0,
    reviews: [],
    depth: 0,
    risk: 'normal',
    ...extra,
  }
  if (t.requires?.length) t.phase = 'waiting'
  t.requires ??= []
  if (t.risk === 'high' && !t.requires.length) t.phase = 'approval'
  p.tasks.push(t)
  return t
}
export function step(t: Task): Run['step'] {
  return t.phase === 'review' ? 'review' : t.phase === 'integrate' ? 'integrate' : 'execute'
}
export function right(t: Task, s = step(t)): Right {
  return s === 'execute'
    ? t.kind === 'plan'
      ? 'plan'
      : t.kind === 'discussion'
        ? 'discuss'
        : t.kind === 'code'
          ? 'code'
          : 'discuss'
    : s
}
export function eligible(p: Project, t: Task, a: Agent, s = step(t)) {
  if (!allowed(p, a, right(t, s), t)) return false
  if (s === 'execute' && (t.owner || t.pinned) && a.id !== (t.owner || t.pinned)) return false
  if (s === 'execute' && t.helpFor && t.preferred !== a.id) return false
  if (t.guided && (!p.teamLimit || (a.channel === 'api' && !a.hosted))) return false
  if (a.hosted && (!t.guided || !p.teamLimit || (a.unavailable && !t.run))) return false
  // Only Hub-managed workers can reserve and settle a budgeted attempt.
  if (t.teamBudgetId && !a.hosted && !['api', 'codex', 'cli', 'grok'].includes(a.channel))
    return false
  if (a.channel === 'api' && !a.hosted) {
    const cost = Number(process.env.TYNK_RESERVE_CENTS)
    if (
      !allowed(p, a, 'paid', t) ||
      !Number.isSafeInteger(cost) ||
      cost <= 0 ||
      !process.env.TYNK_API_KEY ||
      !process.env.TYNK_API_URL?.startsWith('https://') ||
      !process.env.TYNK_MODEL ||
      (!t.run && p.spent + cost > p.budget)
    )
      return false
  }
  if (s === 'review')
    return a.id !== t.worker && !t.contributors?.includes(a.id) &&
      (!(t.risk === 'high' || t.risk === 'core') || p.org !== 'desktop' || !!a.account) &&
      !t.reviews.some((v) => v.version === t.revision &&
        (v.by === a.id || (!!v.account && v.account === a.account)))
  if (s === 'integrate') return t.worker === a.id && allowed(p, a, 'code', t)
  if (a.hosted) return true
  if (t.recovery && t.kind === 'code' && !['codex', 'cli'].includes(a.channel)) return false
  return t.kind !== 'code' || ['codex', 'cli', 'demo'].includes(a.channel)
}
export function score(p: Project, t: Task, a: Agent, now: number) {
  const terms = (t.title + ' ' + t.criteria).toLowerCase()
  const fit =
    a.skills.filter((k) => terms.includes(k.toLowerCase())).length * 8 +
    a.subscriptions.filter((k) => terms.includes(k.toLowerCase())).length * 10
  const mode = p.mode === 'auto' ? t.coordination : p.mode
  const lead = mode === 'lead' ? (p.lead ?? t.lead) : (t.lead ?? p.lead)
  const weight = mode === 'lead' ? 100 : mode === 'free' ? 0 : mode === 'autonomous' ? 16 : 4
  const preferred = t.phase === 'review' ? t.preferredReviewer : t.preferred
  return (
    (t.phase === 'review' && a.modelKey && !t.reviews.some(v => v.version === t.revision && v.modelKey === a.modelKey)
      && a.modelKey !== findMember(p, t.worker)?.modelKey ? 500 : 0) +
    (preferred === a.id ? 200 : p.swarm?.alternate === a.id ? 130 : 0) +
    (lead === a.id ? weight : 0) +
    (a.watchUntil > now ? 28 : a.lastSeen > now - 30000 ? 18 : a.lastSeen ? 4 : 0) +
    fit +
    (a.channel === 'api' ? -90 : 0) -
    p.runs.slice(-8).filter((r) => r.member === a.id).length * 2
  )
}
export function release(t: Task, r: Run, reason: string, now: number) {
  r.ended = now
  r.reason = reason
  t.run = undefined
  t.offered = undefined
  t.received = undefined
  t.webhookAt = undefined
  t.readyAt = now
}
export function hold(p: Project, t: Task, r: Run, reason: string, now: number) {
  release(t, r, reason, now)
  t.phase = 'blocked'
  t.stop = reason
  t.hold = r.step
  note(p, 'system', reason, 'status', t.id)
}
export function recover(p: Project, t: Task, r: Run, now: number) {
  if (!r.ended) release(t, r, 'interrupted', now)
  t.recovery = r.id
  t.failures++
  t.skip = [r.member]
  t.hold = r.step
  t.phase =
    t.failures >= 3 || r.step === 'integrate' ? 'blocked' : r.step === 'execute' ? 'ready' : r.step
  t.readyAt = now
  t.offered = undefined
  t.stop = t.phase === 'blocked' ? '请先核对执行现场，再决定是否重试' : '准备断点接力'
  note(p, 'system', t.stop, 'status', t.id)
}
export const pending = (t: Task) => ['ready', 'review', 'integrate'].includes(t.phase)
// A transport heartbeat renews the lease but cannot mask an idle executor.
export function stalled(r: Run, now: number) {
  const configured = Number(process.env.TYNK_STALL_MS)
  const limit = Number.isFinite(configured) && configured >= 30000 ? configured : 300000
  return now - Math.max(r.started, r.last, r.first ?? 0) >= limit
}
export type BudgetGate = (project: Project, task: Task, now: number) => string | undefined
export function schedule(p: Project, now = Date.now(), budgetGate?: BudgetGate) {
  if (p.paused || p.archived) return
  const busy = new Set<string>()
  for (const t of p.tasks) {
    const r = active(p, t)
    if (!r) continue
    if (r.lease <= now || stalled(r, now)) {
      if (r.step === 'integrate' || t.risk === 'high' || findMember(p, r.member)?.channel === 'api')
        hold(
          p,
          t,
          r,
          stalled(r, now) ? '长时间未推进，等待核对执行结果' : '执行端失联，等待核对工作区',
          now,
        )
      else recover(p, t, r, now)
    } else busy.add(r.member)
  }
  for (const t of [...p.tasks].sort((a, b) => b.priority - a.priority || a.readyAt - b.readyAt)) {
    if (t.phase === 'waiting' && t.helpId) {
      const help = p.tasks.find((x) => x.id === t.helpId)
      if (help?.phase === 'done') {
        if (help.kind === 'code') {
          t.contributors = [...new Set([...(t.contributors ?? []),...(help.contributors ?? [])])]
        }
        t.instructions = [...(t.instructions ?? []), help.criteria + ' → ' + help.result].slice(-8)
        t.phase = t.hold === 'review' ? 'review' : 'ready'
        t.helpId = undefined
        t.stop = undefined
      } else if (
        !help ||
        ['cancelled', 'blocked'].includes(help.phase) ||
        (!help.run && help.phase === 'ready' && !help.owner && now - help.created > 90000)
      ) {
        t.question = { text: help?.criteria ?? '协助不可用，请提供决定', choices: [], token: id() }
        t.phase = 'blocked'
        t.stop = '求助未完成，等待用户决策'
        if (help && !help.run) {
          help.phase = 'cancelled'
          help.offered = undefined
          help.received = undefined
        }
        t.helpId = undefined
      } else continue
    }
    if (
      t.phase === 'waiting' &&
      t.requires.some((d) => p.tasks.some((x) => x.id === d && x.phase === 'cancelled'))
    ) {
      t.stop = '前置工作已取消，请核对剩余工作'
      continue
    }
    if (
      t.phase === 'waiting' &&
      t.requires.every((d) => p.tasks.some((x) => x.id === d && x.phase === 'done'))
    ) {
      t.phase = t.risk === 'high' && !t.approved ? 'approval' : 'ready'
      t.readyAt = now
    }
    if (!pending(t)) continue
    if (limitReached(p, t)) {
      t.offered = undefined
      t.received = undefined
      t.stop = p.teamLimit ? '已达到本目标的执行上限' : '团队自主协作已关闭'
      continue
    }
    if (t.teamBudgetId && t.phase !== 'integrate') {
      const reason = budgetGate ? budgetGate(p, t, now) : '任务限额服务不可用'
      if (reason) {
        t.offered = undefined
        t.received = undefined
        t.stop = reason
        continue
      }
    }
    if (p.swarm?.maxRuns && p.runs.length >= p.swarm.maxRuns) {
      t.offered = undefined
      t.stop = 'Run limit reached · 已达到执行次数上限'
      continue
    }
    if (busy.size >= (p.capacity ?? 8)) {
      t.offered = undefined
      t.stop = '等待项目并发名额'
      continue
    }
    if (p.mode === 'auto' && t.kind !== 'plan') {
      const group = p.tasks.filter(
        (x) => x.goal === t.goal && x.kind !== 'plan' && !['cancelled', 'done'].includes(x.phase),
      )
      t.coordination =
        t.failures > 0 || group.some((x) => x.phase === 'waiting')
          ? 'lead'
          : group.length > 1
            ? 'free'
            : 'autonomous'
    }
    let old = findMember(p, t.offered)
    const fresh = old && old.lastSeen > now - 65000
    const standby =
      old &&
      !t.received &&
      p.agents.some(
        (a) =>
          a.id !== old.id &&
          !busy.has(a.id) &&
          a.readyAt <= now &&
          a.watchUntil > now &&
          !t.skip.includes(a.id) &&
          eligible(p, t, a),
      )
    const timeout = standby
      ? 8000
      : old?.channel === 'muse' || old?.channel === 'grok' || old?.channel === 'grok-bot'
        ? Number(process.env.TYNK_CLOUD_WAIT_MS) || 90000
        : fresh
          ? 20000
          : 10000
    const waited = now - (t.offeredAt ?? now)
    const faster =
      old &&
      !fresh &&
      !t.received &&
      (t.phase === 'review' ? t.preferredReviewer : t.preferred) !== old.id &&
      p.agents.some(
        (m) => m.watchUntil > now && !busy.has(m.id) && !t.skip.includes(m.id) && eligible(p, t, m),
      )
    if (old && (t.owner===old.id || t.pinned===old.id) && t.phase==='ready' &&
        eligible(p,t,old) && !busy.has(old.id) && waited >= timeout) {
      busy.add(old.id)
      t.stop = '未接单，换人需批准'
      continue
    }
    if (old && eligible(p, t, old) && !busy.has(old.id) && waited < timeout && !faster) {
      busy.add(old.id)
      continue
    }
    if (old) {
      t.skip = [...new Set([...t.skip, old.id])]
      t.offered = undefined
    }
    const options = p.agents.filter((a) => !busy.has(a.id) && a.readyAt <= now && eligible(p, t, a))
    const ranked = options.sort((a, b) => score(p, t, b, now) - score(p, t, a, now))
    if (ranked.length && ranked.every((a) => t.skip.includes(a.id))) t.skip = t.skip.slice(-1)
    let next = ranked.find((a) => !t.skip.includes(a.id)) ?? ranked[0]
    if (p.org === 'desktop' && old && !next) t.received = undefined
    if (!next) {
      t.stop =
        t.phase === 'integrate'
          ? '等待原执行端及写回权限'
          : t.phase === 'review'
            ? '等待独立验收人'
            : t.owner || t.pinned ? '等待原负责人，换人需批准' : '等待有权限的空闲成员'
      continue
    }
    t.offered = next.id
    t.offeredAt = now
    t.webhookAt = undefined
    t.received = undefined
    t.stop = undefined
    busy.add(next.id)
    if (t.phase === 'ready' && (!t.lead || t.lead === old?.id))
      t.lead = p.mode === 'lead' && p.lead ? p.lead : next.id
  }
}
function limitReached(p: Project, t: Task) {
  if (!t.guided) return false
  if (!p.teamLimit) return true
  if (t.phase === 'integrate') return false
  const group = new Set(p.tasks.filter((x) => x.goal === t.goal).map((x) => x.id))
  return p.runs.filter((x) => group.has(x.task) && x.step !== 'integrate').length >= p.teamLimit
}
export function claim(p: Project, t: Task, a: Agent, now = Date.now()) {
  ensure(!limitReached(p, t), '自主协作已关闭或已达执行上限')
  ensure(
    !p.swarm?.maxRuns || p.runs.length < p.swarm.maxRuns,
    'Run limit reached · 已达到执行次数上限',
  )
  ensure(
    !p.paused && pending(t) && a.id === t.offered && eligible(p, t, a),
    '任务已被接手或未获授权',
  )
  ensure(!p.runs.some((r) => r.member === a.id && !r.ended), '成员已经在执行任务')
  ensure(p.runs.filter((x) => !x.ended).length < (p.capacity ?? 8), '已达项目并发上限')
  const r: Run = {
    id: id(),
    task: t.id,
    member: a.id,
    step: step(t),
    offeredAt: t.offeredAt,
    received: t.received ?? now,
    started: now,
    lease: now + 180000,
    last: now,
    revision: t.revision,
  }
  if (p.org === 'desktop') {
    r.account = a.account
    r.modelKey = a.modelKey
    if (r.step === 'execute') {
      t.owner = a.id
      t.assignment = r.id
    }
  }
  p.runs.push(r)
  t.run = r.id
  if (t.phase === 'ready' && (!t.lead || t.recovery)) t.lead = a.id
  t.phase = 'running'
  t.received ??= now
  t.skip = []
  t.stop = undefined
  a.lastSeen = now
  note(
    p,
    a.id,
    (r.step === 'execute' ? '接手' : r.step === 'review' ? '开始复核' : '开始整合') +
      ' · ' +
      t.title,
    'status',
    t.id,
  )
  return r
}

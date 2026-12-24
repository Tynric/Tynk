import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { resolveDataPath } from './data-dir.js'
import { availableMuseAccount } from './muse-cloud/store.js'
import { findDefaultProvider, getProviderById } from './providers.js'
import { z } from 'zod'
import {
  command,
  hash,
  ensure,
  project,
  type Agent,
  type Project,
  type Right,
} from '../../v2/hub-core/model.js'
import { mutate, inbox } from '../../v2/hub-core/engine.js'
import { schedule, eligible, hold, type BudgetGate } from '../../v2/hub-core/schedule.js'
import type { AgentSeat, Room } from './types.js'

// Read only from a machine-local allowlist. Room members cannot supply commands.
export function codeConfig(room: Room, seat: AgentSeat) {
  const permission = seat.cliPermission ?? room.cliPermission
  if (
    room.cliPermission === 'disabled' ||
    !['workspace_write', 'full_access'].includes(permission ?? '') ||
    !['write_files', 'full'].includes(seat.permissionLevel ?? 'full') ||
    !room.workspacePath
  )
    return
  const file = resolveDataPath('team-workspaces.json')
  if (!existsSync(file)) return
  try {
    const entry = z
      .object({
        root: z.string(),
        files: z.array(z.string()).min(1),
        test: z.array(z.string()).min(1),
        suites: z.array(z.object({paths:z.array(z.string()).min(1),command:z.array(z.string()).min(1)})).optional(),
        writeback: z.boolean().default(false),
      })
      .parse(JSON.parse(readFileSync(file, 'utf8'))[room.id])
    if (realpathSync(entry.root) !== realpathSync(room.workspacePath)) return
    return {
      TYNK_ROOT: entry.root,
      TYNK_FILES: JSON.stringify(entry.files),
      TYNK_TEST: JSON.stringify(entry.test),
      TYNK_SUITES: JSON.stringify(entry.suites ?? []),
      TYNK_WRITEBACK: entry.writeback ? '1' : '0',
    }
  } catch {
    return
  }
}
export function transition(
  room: Room,
  seats: AgentSeat[],
  previous?: Project,
  raw?: unknown,
  member?: string,
  watching: (id: string) => number = () => 0,
  budgetGate?: BudgetGate,
  runner = false,
) {
  const p = previous ? structuredClone(previous) : project(room.name, 'desktop')
  p.id = room.id
  p.name = room.name
  p.teamLimit = room.teamLimit || undefined
  // Existing rooms may predate the owner field. Restore actual claims, not
  // reviewer identities or transient offers, before scheduling another run.
  for (const task of p.tasks) {
    if (task.assignment || task.phase==='done' || task.phase==='cancelled') continue
    const last = p.runs.filter(r=>r.task===task.id && r.step==='execute').at(-1)
    if (last) {
      task.owner=last.member
      task.assignment=last.id
    }
  }
  const now = Date.now()
  const newGoal =
    !member && raw != null && typeof raw === 'object' && 'op' in raw && raw.op === 'goal'
  const stop =
    room.paused || Boolean(!newGoal && room.turnLock && room.autoTurnsUsed >= room.turnLock)
  if (stop !== p.paused) mutate(p, { op: stop ? 'pause' : 'resume' })
  const ids = new Set(seats.map((s) => s.id))
  for (const a of p.agents) if (!ids.has(a.id)) a.disabled = true
  for (const s of seats) {
    let a = p.agents.find((a) => a.id === s.id)
    const local = [
      'codex',
      'claude-code',
      'gemini-cli',
      'antigravity',
      'grok',
      'grok-bot',
      'qwen-code',
      'kimi-code',
      'api-model',
    ].includes(s.clientType)
    const channel: Agent['channel'] =
      s.clientType === 'codex'
        ? 'codex'
        : s.clientType === 'api-model'
          ? 'api'
          : s.clientType === 'grok' || s.clientType === 'grok-bot'
            ? 'grok'
            : local
              ? 'cli'
              : s.clientType === 'muse'
                ? 'muse'
                : 'mcp'
    if (!a) {
      a = {
        id: s.id,
        name: s.name,
        channel,
        skills: [],
        subscriptions: [],
        rights: [],
        lastSeen: 0,
        watchUntil: 0,
        readyAt: 0,
        disabled: false,
      }
      p.agents.push(a)
    }
    const rights: Right[] = ['discuss']
    if (s.permissionLevel !== 'chat_only') rights.push('plan', 'review')
    const api = s.clientType === 'api-model'
    const muse = s.clientType === 'muse'
    const hosted =
      !!room.teamLimit &&
      (muse ||
        (api &&
          !!room.teamApi &&
          process.env.TYNK_ALLOW_PAID !== '0' &&
          !process.env.TYNK_DENY?.split(',').includes('paid')))
    const unavailable =
      hosted &&
      (muse
        ? !availableMuseAccount(s.providerId)
        : !(s.providerId ? getProviderById(s.providerId) : findDefaultProvider()))
    const config = (hosted ? room.cloudWork && room.cliPermission !== 'read_only' : local)
      ? codeConfig(room, s)
      : undefined
    if (config) {
      rights.push('code')
      if (config.TYNK_WRITEBACK === '1') rights.push('integrate')
    }
    const account = muse ? availableMuseAccount(s.providerId) : undefined
    const provider = api ? (s.providerId ? getProviderById(s.providerId) : findDefaultProvider()) : undefined
    const connection = hash(JSON.stringify([s.clientType, s.providerId, account?.id, account?.identityRevision,
      provider?.id, provider?.identityRevision, account?.viewerId]))
    if (a.connection !== connection) a.confirmedAccount = undefined
    Object.assign(a, {
      modelKey: s.preferredModel || provider?.model || undefined,
      connection,
      account: account?.viewerId ? hash('muse:' + account.viewerId) : a.confirmedAccount,
      name: s.name,
      skills: Array.isArray(s.skills) ? s.skills.filter((v) => typeof v === 'string') : [],
      channel,
      hosted,
      unavailable,
      rights,
      disabled:
        s.muted ||
        s.clientType === 'simulator' ||
        (hosted && s.permissionLevel === 'chat_only') ||
        ((local || hosted) &&
          (room.cliPermission === 'disabled' || s.cliPermission === 'disabled')),
      watchUntil: watching(s.id),
      lastSeen: Math.max(a.lastSeen, s.lastSeenAt || 0),
    })
  }
  if (p.mode === 'lead') p.lead = p.agents.find((a) => !a.disabled && a.name === room.leadName)?.id
  let value: unknown
  if (raw) {
    const c = command.parse(raw)
    if (member) {
      const actor = p.agents.find((a) => a.id === member)
      ensure(actor && !actor.disabled && !stop, '成员或项目已暂停')
      ensure(
        ['claim', 'progress', 'submit', 'fail', 'invite', 'lead', 'subscribe'].includes(c.op),
        '成员无此权限',
      )
      if (actor.hosted) ensure(runner, '云端席位仅可由本机调度器操作')
      if (c.op === 'claim') {
        const target = p.tasks.find((t) => t.id === c.task)
        ensure(target?.offered === member, '邀请已更新')
        if (target.teamBudgetId) {
          ensure(runner && budgetGate, '限额任务仅可由本机团队执行器领取')
          if (target.phase !== 'integrate') {
            const reason = budgetGate(p, target, now)
            ensure(!reason, reason ?? '任务限额暂不可用')
          }
        }
      }
      if (c.op === 'submit' && c.steps?.length)
        ensure(actor.rights.includes('plan'), '没有分工权限')
    } else {
      ensure(
        [
          'reassign',
          'identity',
          'approve_plan',
          'revise_plan',
          'answer',
          'steer',
          'enqueue',
          'accept_goal',
          'return_goal',
          'goal',
          'policy',
          'invite',
          'lead',
          'cancel',
          'retry',
          'approve',
          'resolve_dependency',
        ].includes(c.op),
        '不支持该项目操作',
      )
      if (c.op === 'policy') {
        ensure(c.mode, '请选择模式')
        const lead = seats.find((s) => !s.muted && s.name === room.leadName)
        ensure(c.mode !== 'lead' || lead, '请先在左栏把白色安全帽交给统筹成员')
        c.member = c.mode === 'lead' ? lead!.id : 'none'
        delete c.rights
        delete c.budget
      }
      if (c.op === 'goal') {
        ensure(!stop, '项目暂停或已达轮次上限')
        delete c.rights
      }
    }
    if (c.op === 'identity') {
      const seat = p.agents.find(x=>x.id===c.member)
      ensure(!member && seat && seat.connection === c.ref, '连接已变化，请重新确认')
      ensure(!seat.account || seat.confirmedAccount, '服务商已确认账号')
      ensure(!p.runs.some(r=>r.member===seat.id && !r.ended),'复核进行中，无法更换账号')
      ensure(!seat.confirmedAccount || c.waive, '账号已确认，切换前请先撤销')
      const same = p.agents.find(x=>x.id===c.replacement)
      ensure(!c.replacement || (same && same.account && same.id !== seat.id), '请先确认关联账号')
      seat.account = seat.confirmedAccount = c.waive ? undefined : same?.account || hash('manual:' + crypto.randomUUID())
    } else value = mutate(p, c, member ?? 'admin')
  }
  for (const r of p.runs.filter((x) => !x.ended)) {
    const t = p.tasks.find((t) => t.id === r.task)!,
      a = p.agents.find((a) => a.id === r.member)!
    if (!eligible(p, t, a, r.step)) hold(p, t, r, '成员已停用或权限变化，请核对后重试', now)
  }
  schedule(p, now, budgetGate)
  return { p, value }
}
export function currentInbox(p: Project, member: string) {
  const a = p.agents.find((a) => a.id === member)
  if (!a || a.disabled || p.paused) return
  const box = inbox(p, a)
  if (!box.hasWork) return
  return box
}

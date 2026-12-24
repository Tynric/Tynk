import { prompt, result } from './prompt.js'
export { prompt, result } from './prompt.js'
import type { Database } from './db.js'
import {
  type Project,
  type Agent,
  type Task,
  type Cmd,
  command,
  active,
  ensure,
  findMember,
} from './model.js'
import { mutate, inbox } from './engine.js'
import { step, claim, pending, stalled } from './schedule.js'
export function rehearse(p: Project) {
  ensure(p.demo && !p.paused, '请仅在运行中的演练项目使用')
  const t = p.tasks.find((t) => t.run) || p.tasks.find((t) => t.offered)
  ensure(t, '当前没有待推进工作')
  const a = findMember(p, t.offered)!
  if (!t.run) return claim(p, t, a).id
  const r = active(p, t)!
  const common = {
    op: 'submit',
    run: r.id,
    task: t.id,
    pass: true,
    evidence: '模拟验收记录，仅供流程演练',
  }
  const plans = [
    {
      title: '确定登录交互和限制条件',
      kind: 'work',
      risk: 'low',
      preferred: 'Muse',
      criteria: '确定倒计时和失败提示',
    },
    {
      title: '实现倒计时与刷新校验',
      kind: 'work',
      preferred: 'Codex',
      dependsOn: [0],
      criteria: '刷新后保留剩余时间',
    },
    {
      title: '核对异常提示与重试路径',
      kind: 'work',
      preferred: 'Grok',
      dependsOn: [0],
      criteria: '错误与超时都能恢复',
    },
  ]
  const c =
    r.step === 'review'
      ? { ...common, text: '演练复核通过，前置条件与证据齐全。' }
      : t.kind === 'plan'
        ? { ...common, text: '先确认交互约定，再并行实现和核对。', steps: plans }
        : { ...common, text: '演练完成 · ' + t.title }
  mutate(p, command.parse(c), a.id)
}
export async function dispatch(db: Database, p: Project, t: Task, a: Agent) {
  if (!t.offered || !pending(t) || t.webhookAt) return
  if (a.channel === 'grok-bot') {
    const url = process.env['GROK_URL_' + a.id.replaceAll('-', '_')],
      token = process.env['GROK_KEY_' + a.id.replaceAll('-', '_')]
    if (!url?.startsWith('https://') || !token) return
    const notify = await db.update(p.id, 'system', 'wake', (s) => {
      const x = s.tasks.find((x) => x.id === t.id)!
      if (x.webhookAt || x.offered !== a.id || s.paused || !pending(x)) return false
      x.webhookAt = Date.now()
      return true
    })
    if (notify) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'check_inbox', taskId: t.id }),
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      if (!res.ok) throw new Error('Webhook 未被接受，将由巡检兜底')
    }
  }
  if (a.channel === 'api') {
    const { TYNK_API_URL: url, TYNK_API_KEY: key, TYNK_MODEL: model } = process.env
    const cost = Number(process.env.TYNK_RESERVE_CENTS)
    if (!url?.startsWith('https://') || !key || !model || !Number.isSafeInteger(cost) || cost <= 0)
      return
    const run = await db.update(p.id, a.id, 'reserve', (s) => {
      const x = s.tasks.find((x) => x.id === t.id)!
      ensure(s.spent + cost <= s.budget, '预算不足')
      const m = findMember(s, a.id)!
      const r = claim(s, x, m)
      s.spent += cost
      const box = inbox(s, m)
      return { id: r.id, box }
    })
    try {
      const box = run.box,
        item = box.tasks.find((i) => i.id === t.id)!
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt(box, item) }],
          max_tokens: 1500,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(110000),
      })
      if (!res.ok) throw Error()
      const answer: any = await res.json()
      await db.act(p.id, result(answer.choices[0].message.content, t, run.id), a.id)
    } catch {
      await db.act(
        p.id,
        { op: 'fail', task: t.id, run: run.id, text: 'API 调用异常，请核对本次费用与结果' },
        a.id,
      )
    }
  }
}
export function background(db: Database) {
  let pendingTick = false
  const timer = setInterval(async () => {
    if (pendingTick) return
    pendingTick = true
    try {
      for (const h of await db.list()) {
        if (h.paused || h.archived || h.demo) continue
        const p = await db.read(h.id)
        if (!p.tasks.some((t) => pending(t) || t.run)) continue
        if (
          p.runs.some((r) => !r.ended && stalled(r, Date.now())) ||
          p.tasks.some(
            (t) =>
              (t.run && (active(p, t)?.lease ?? 0) < Date.now()) ||
              (pending(t) && (!t.offered || Date.now() - (t.offeredAt ?? 0) > 10000)),
          )
        )
          await db.update(p.id, 'system', 'schedule', () => {})
        for (const t of p.tasks) {
          const a = findMember(p, t.offered)
          if (a && pending(t) && ['api', 'grok-bot'].includes(a.channel))
            void dispatch(db, p, t, a).catch(() =>
              console.error('外部通知未完成，请检查通道配置或巡检状态'),
            )
        }
      }
    } catch {
      console.error('调度重试中')
    } finally {
      pendingTick = false
    }
  }, 2000)
  return () => clearInterval(timer)
}

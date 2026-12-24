import {
  addAgent,
  allowed,
  active,
  ensure,
  id,
  note,
  findMember,
  label,
  text,
  stepSchema,
  visible,
  type Project,
  type Cmd,
  type Task,
  type Agent,
} from './model.js'
import {
  claim,
  create,
  eligible,
  hold,
  recover,
  release,
  schedule,
  stalled,
  step,
} from './schedule.js'
function finish(p: Project, t: Task) {
  t.phase = 'done'
  t.completed = Date.now()
  t.stop = undefined
  t.lead = undefined
  note(p, 'system', '已完成 · ' + t.title, 'status', t.id)
}
function addSteps(p: Project, t: Task, input: Cmd['steps']) {
  ensure(input?.length && t.depth < 3, '拆解需要 1 到 12 项有效工作')
  const ids: string[] = []
  const unique = new Map<string, string>()
  for (const part of input) {
    const s = stepSchema.parse(part)
    ensure(
      s.dependsOn.every((n) => n < ids.length),
      '依赖必须指向前面的工作，从 0 开始',
    )
    const key = JSON.stringify([s.title.trim(), s.kind, s.criteria, s.dependsOn, s.risk, s.rights])
    if (unique.has(key)) {
      ids.push(unique.get(key)!)
      continue
    }
    const pref = findMember(p, s.preferred)
    const task = create(p, s.title, s.kind, s.criteria, {
      guided: t.guided,
      swarm: t.swarm,
      requires: s.dependsOn.map((i) => ids[i]),
      goal: t.goal,
      teamBudgetId: t.teamBudgetId,
      depth: t.depth + 1,
      risk: s.risk,
      preferred: p.swarm?.executor ?? pref?.id,
      preferredReviewer: p.swarm?.reviewer,
      lead:
        p.mode === 'lead' ? p.lead : p.mode === 'auto' && s.dependsOn.length ? t.worker : undefined,
      rights: t.rights.filter((v) => !s.rights || s.rights.includes(v)),
    })
    unique.set(key, task.id)
    ids.push(task.id)
  }
  return ids
}
export function mutate(p: Project, c: Cmd, who: string = 'admin'): any {
  const now = Date.now(),
    admin = who === 'admin',
    a = findMember(p, who),
    t = p.tasks.find((x) => x.id === c.task)
  ensure(admin || (a && !a.disabled), '成员无效')
  ensure(!p.archived || (admin && c.op === 'activate'), '历史项目只读')
  if (admin) {
    if (c.op === 'activate') {
      p.archived = false
      p.paused = true
      return
    }
    if (c.op === 'add') {
      return addAgent(p, c).id
    }
    if (c.op === 'pause' || c.op === 'resume') {
      p.paused = c.op === 'pause'
      if (p.paused)
        for (const task of p.tasks) {
          const run = active(p, task)
          if (run) hold(p, task, run, '已暂停，恢复前需核对进度', now)
          task.offered = undefined
        }
      note(p, 'system', p.paused ? '已暂停派发，核对正在执行的工作' : '已恢复调度')
      return
    }
    if (c.op === 'policy') {
      if (c.mode === 'lead')
        ensure((c.member ?? p.lead) && c.member !== 'none', '指定统筹模式需要选择一位成员')
      if (c.rights) p.rights = c.rights
      if (c.capacity) p.capacity = c.capacity
      if (c.maxRuns && p.swarm) p.swarm.maxRuns = c.maxRuns
      if (c.budget !== undefined) p.budget = c.budget
      if (c.mode) {
        p.mode = c.mode
        for (const x of p.tasks)
          if (!x.run) {
            x.offered = undefined
            x.coordination = undefined
          }
      }
      if (c.member !== undefined) {
        ensure(c.member === 'none' || findMember(p, c.member), '未找到负责人')
        p.lead = c.member === 'none' ? undefined : c.member
      }
      note(p, 'system', '更新项目策略 · ' + p.mode + ' · ' + p.rights.join(', '))
      return
    }
    if (c.op === 'member') {
      let m = findMember(p, c.member)
      ensure(m, '未找到成员')
      if (c.rights) m.rights = c.rights
      if (c.pass !== undefined) m.disabled = !c.pass
      if (c.skills) m.skills = c.skills
      if (c.subscriptions) m.subscriptions = c.subscriptions
      note(p, 'system', '更新 ' + m.name + ' 的权限与配置 · ' + m.rights.join(', '))
      return
    }
    if (c.op === 'scope') {
      ensure(t && c.rights && !t.completed, '请指定有效任务与权限')
      t.rights = c.rights
      note(p, who, '调整任务权限 · ' + t.rights.join(', '), 'decision', t.id)
      return
    }
    if (c.op === 'approve_plan' || c.op === 'revise_plan') {
      ensure(
        t?.proposal && t.phase === 'approval' && t.revision === c.revision && !p.paused,
        '计划已变更或暂停',
      )
      if (c.op === 'revise_plan') {
        t.instructions = [...(t.instructions ?? []), text.parse(c.text)].slice(-8)
        t.proposal = undefined
        t.phase = 'ready'
        t.stop = undefined
        note(p, who, '调整计划 · ' + c.text, 'decision', t.id)
        return
      }
      const required = [...new Set(addSteps(p, t, t.proposal))]
      create(p, '整体验收 · ' + t.title, 'work', t.criteria, {
        guided: true,
        finalGate: true,
        goal: t.goal,
        requires: required,
        risk: 'high',
        teamBudgetId: t.teamBudgetId,
      })
      t.proposal = undefined
      finish(p, t)
      note(p, who, '计划获批 · ' + t.title, 'decision', t.id)
      return
    }
    if (c.op === 'accept_goal' || c.op === 'return_goal') {
      ensure(
        t?.finalGate && t.phase === 'approval' && t.revision === c.revision && !p.paused,
        '整体验收已更新',
      )
      const parts = t.requires.map((k) => p.tasks.find((x) => x.id === k))
      ensure(parts.length && parts.every((x) => x?.phase === 'done'), '仍有未完成的工作')
      if (c.op === 'return_goal') {
        const part = parts.find((x) => x?.id === c.dependency)
        ensure(part, '请指定返工项')
        const reason = text.parse(c.text)
        part.instructions = [...(part.instructions ?? []), '整体验收退回：' + reason].slice(-8)
        part.stale = true
        part.completed = undefined
        part.approved = false
        part.phase = part.risk === 'high' ? 'approval' : 'ready'
        part.preferred = part.worker
        part.change = undefined
        // Completed dependents used the returned result. Invalidate transitively.
        const invalid = new Set([part.id])
        for (let changed = true; changed;) {
          changed = false
          for (const item of parts) {
            if (!item || invalid.has(item.id) || !item.requires.some(k=>invalid.has(k))) continue
            invalid.add(item.id)
            changed = true
            item.phase = 'waiting'
            item.completed = undefined
            item.stale = true
            item.approved = false
            item.change = undefined
            item.stop = '前置项已退回，等待复验'
          }
        }
        part.failures = 0
        part.skip = []
        t.phase = 'waiting'
        t.revision++
        note(p, who, '返工 · ' + part.title + ' · ' + reason, 'decision', part.id)
      } else {
        t.result = c.text || '全部交付项验收通过'
        t.approved = true
        finish(p, t)
        note(p, who, '整体验收通过 · ' + t.result, 'decision', t.id)
      }
      return
    }
    if (c.op === 'answer') {
      ensure(
        t?.question && t.question.token === c.ref && t.phase === 'blocked' && !p.paused,
        '问题已处理或任务已暂停',
      )
      const answer = text.parse(c.text)
      t.instructions = [...(t.instructions ?? []), t.question.text + ' → ' + answer].slice(-8)
      t.question = undefined
      t.phase = t.hold === 'review' ? 'review' : 'ready'
      t.stop = undefined
      note(p, who, '决策 · ' + answer, 'decision', t.id)
      return
    }
    if (c.op === 'steer' || c.op === 'enqueue') {
      const run = t && active(p, t)
      ensure(
        (t?.guided || t?.swarm) && run && run.id === c.run && run.step !== 'integrate' && !p.paused,
        '本轮已结束或正在写回',
      )
      const input = text.parse(c.text)
      if (c.op === 'enqueue') {
        ensure((t.queued?.length ?? 0) < 5, '补充要求最多排队五条')
        t.queued = [...(t.queued ?? []), input]
      } else {
        ensure(!t.teamBudgetId && t.risk !== 'high', '受控任务请使用排队补充')
        release(t, run, 'steered', now)
        t.instructions = [...(t.instructions ?? []), ...(t.queued ?? []), input].slice(-8)
        t.queued = []
        t.phase = run.step === 'review' ? 'review' : 'ready'
        t.recovery = run.id
      }
      note(p, who, (c.op === 'enqueue' ? '排队补充 · ' : '即时调整 · ') + input, 'decision', t.id)
      return
    }
    if (c.op === 'reassign') {
      ensure(t && t.revision===c.revision && !p.paused && !t.run && !t.finalGate && !t.helpId &&
        ['ready','waiting','blocked','approval'].includes(t.phase) && !t.proposal &&
        t.assignment && t.assignment === c.ref && (t.owner || t.pinned) === c.replacement,
        '交接已变化，请重新核对')
      const next = findMember(p,c.member)
      ensure(next && next.id !== c.replacement && eligible(p,{...t, owner:undefined, pinned:undefined},next,'execute'),
        '接手人不可用或缺少权限')
      ensure(!t.question && (!t.hold || t.hold === 'execute'), '请先处理待核对事项')
      t.owner = undefined
      t.pinned = t.preferred = next.id
      t.assignment = id()
      t.offered = undefined
      t.received = undefined
      t.skip = []
      note(p,who,'批准交接给 ' + next.name + ' · ' + t.title,'decision',t.id)
      return
    }
    if (c.op === 'approve') {
      ensure(c.revision===undefined || c.revision===t?.revision,'任务版本已变化')
      ensure(!t?.proposal && !t?.finalGate, '请在项目卡片核对计划或交付')
      ensure(t?.phase === 'approval', '状态已更新')
      t.approved = true
      t.phase = 'ready'
      note(p, 'admin', '批准任务 · ' + t.title, 'decision', t.id)
      return
    }
    if (c.op === 'cancel') {
      ensure(t && t.phase !== 'done', '不可取消')
      const items = new Set([t])
      if (c.cascade) {
        // Pending dependants only. Never discard completed work or an unrelated run.
        for (const item of items)
          for (const child of p.tasks)
            if (child.phase === 'waiting' && child.requires.includes(item.id)) items.add(child)
      }
      for (const item of items) {
        if (item.phase === 'cancelled') continue
        const r = active(p, item)
        if (r) release(item, r, 'cancelled', now)
        item.phase = 'cancelled'
        item.offered = undefined
        item.stop = undefined
        note(p, who, '取消 · ' + item.title, 'status', item.id)
      }
      return
    }
    if (c.op === 'resolve_dependency') {
      const removed = p.tasks.find((x) => x.id === c.dependency)
      ensure(
        t?.phase === 'waiting' && removed?.phase === 'cancelled' && t.requires.includes(removed.id),
        '请刷新后核对已取消的前置工作',
      )
      // Only an earlier step in the same plan may replace an input. This preserves the DAG.
      const replacement = p.tasks.find((x) => x.id === c.replacement)
      if (c.waive) ensure(!c.replacement, '请指定一个处理方式')
      else
        ensure(
          replacement &&
            replacement.goal === t.goal &&
            replacement.kind !== 'plan' &&
            replacement.phase !== 'cancelled' &&
            p.tasks.indexOf(replacement) < p.tasks.indexOf(t) &&
            !t.requires.includes(replacement.id),
          '请指定同一目标下更早的有效任务',
        )
      t.requires = t.requires.filter((id) => id !== removed.id)
      if (replacement) t.requires.push(replacement.id)
      t.stop = undefined
      note(
        p,
        who,
        t.title +
          ' · ' +
          removed.title +
          (replacement ? ' → ' + replacement.title : ' · 已免除前置要求'),
        'decision',
        t.id,
      )
      return
    }
    if (c.op === 'retry') {
      ensure(!t?.question, '请先回答决策问题')
      ensure(t?.phase === 'blocked' && !p.paused, '请先恢复项目或核对状态')
      const r = p.runs.filter((x) => x.task === t.id).at(-1)
      t.failures = 0
      t.skip = []
      if (r && t.hold) {
        recover(p, t, r, now)
        t.failures = 0
        if (r.step === 'integrate') t.phase = 'integrate'
      } else t.phase = t.risk === 'high' ? 'approval' : 'ready'
      t.stop = undefined
      return
    }
  }
  if (c.op === 'subscribe' && a) {
    ensure(c.subscriptions, '请指定订阅')
    a.subscriptions = c.subscriptions
    return
  }
  if (c.op === 'chat' || c.op === 'decision' || c.op === 'goal' || c.op === 'ask') {
    ensure(admin || (a && allowed(p, a, 'discuss', t)), '缺少发言权限')
    const value = text.parse(c.text)
    if (c.op === 'goal' || c.op === 'ask') {
      ensure(admin, '只有用户可以直接启动新目标')
      const m = findMember(p, c.member) ?? p.agents.find((x) => value.includes('@' + x.name))
      const isSwarm = c.op === 'goal' && c.swarm === true
      const task = create(p, value.slice(0, 100), c.op === 'goal' ? 'plan' : 'discussion', value, {
        guided: !!p.teamLimit && c.op === 'goal',
        ...(isSwarm ? { swarm: true } : {}),
        ...(m && p.org === 'desktop' ? {pinned:m.id,assignment:id()} : {}),
        preferred: (c.op === 'goal' ? p.swarm?.executor : undefined) ?? m?.id ?? (isSwarm ? p.lead : undefined),
        rights: c.rights ?? [...p.rights],
      })
      note(p, who, value, 'goal', task.id)
      return task.id
    }
    if (c.op === 'chat' && admin) {
      const mentioned = p.agents.find((m) => value.includes('@' + m.name))
      if (mentioned) {
        const item = create(p, value.slice(0, 100), 'discussion', value, {
          preferred: mentioned.id,
          rights: [...p.rights],
        })
        note(p, who, value, 'chat', item.id)
        return item.id
      }
    }
    note(p, who, value, c.op, c.task)
    return
  }
  ensure(!p.paused, '项目已暂停')
  if (c.op === 'asset') {
    ensure(!c.task || t, '任务不存在')
    ensure(
      admin ||
        (a &&
          allowed(p, a, 'sync', t) &&
          t &&
          active(p, t)?.member === a.id &&
          active(p, t)!.id === c.run &&
          active(p, t)!.lease > now),
      '没有共享权限',
    )
    const name = label.parse(c.name)
    ensure(
      !/(^|[/\\])(\.env|\.git|id_rsa|id_ed25519)|\.(pem|key|p12)$|^[/\\]|\.\./i.test(name),
      '文件不允许同步',
    )
    const body = text.parse(c.text)
    ensure(
      !/-----BEGIN .*PRIVATE KEY-----|(?:API_KEY|TOKEN|PASSWORD|SECRET)\s*=/i.test(body),
      '疑似敏感内容',
    )
    ensure(!c.targets?.some((v) => !findMember(p, v)), '成员不存在')
    const item = {
      id: id(),
      name,
      text: body,
      targets: c.targets ?? [],
      by: who,
      task: t?.id,
      version: p.assets.filter((x) => x.name === name).length + 1,
      at: now,
      source: c.source,
    }
    p.assets.push(item)
    return item.id
  }
  if (c.op === 'work' && admin) {
    const goal = create(p, label.parse(c.name), 'plan', text.parse(c.text), {
      rights: p.rights.slice(),
    })
    goal.phase = 'done'
    goal.completed = now
    note(p, who, goal.title, 'goal', goal.id)
    return addSteps(p, goal, c.steps)
  }
  ensure(t, '任务不存在')
  if (c.op === 'lead' || c.op === 'invite') {
    ensure(
      admin ||
        (a &&
          allowed(p, a, 'plan', t) &&
          (t.lead === who ||
            active(p, t)?.member === who ||
            p.lead === who ||
            (!t.lead && !t.completed))),
      '无权移交',
    )
    const m = findMember(p, c.member)
    ensure(m && !m.disabled && !t.completed && t.phase !== 'cancelled', '无效成员或任务已完成')
    if (c.op === 'lead') {
      t.lead = m.id
      if (!t.run) t.offered = undefined
    } else {
      ensure(!t.run, '执行中不能抢占')
      if (t.phase === 'review') {
        ensure(eligible(p, t, m, 'review'), '请选择有权限且未参与本版执行或验收的成员')
        t.preferredReviewer = m.id
      } else {
        ensure(!(t.owner || t.pinned) || (t.owner || t.pinned) === m.id, '换人需要用户批准')
        t.preferred = m.id
        if (admin && p.org === 'desktop') {
          t.pinned = m.id
          t.assignment = id()
        }
      }
      t.offered = undefined
      t.skip = []
    }
    note(
      p,
      who,
      (c.op === 'lead' ? '统筹交给 ' : '邀请 ') + m.name + ' · ' + t.title,
      'status',
      t.id,
    )
    return
  }
  ensure(a, '需要成员身份')
  if (c.op === 'claim') {
    ensure(t.phase !== 'approval' && t.phase !== 'blocked' && t.phase !== 'waiting', '暂不可领取')
    if (
      t.offered !== a.id &&
      ['auto', 'free'].includes(p.mode) &&
      (!t.coordination || t.coordination === 'free') &&
      !t.preferred &&
      eligible(p, t, a) &&
      !t.skip.includes(a.id) &&
      !p.tasks.some((x) => x.offered === a.id) &&
      (!t.offered || now - (t.offeredAt ?? now) > 5000)
    ) {
      t.offered = a.id
      t.offeredAt = now
      t.received = now
      t.lead = a.id
    }
    return claim(p, t, a).id
  }
  const r = active(p, t)
  ensure(
    r &&
      r.id === c.run &&
      r.member === a.id &&
      r.lease > now &&
      !stalled(r, now) &&
      t.phase === 'running' &&
      eligible(p, t, a, r.step),
    '执行已过期或越权',
  )
  if (c.op === 'progress') {
    r.lease = now + 180000
    a.lastSeen = now
    if (c.first) r.first ??= now
    if (c.ref) r.ref = c.ref
    if (c.text?.trim() && c.text.trim() !== r.checkpoint) {
      r.checkpoint = c.text.trim()
      r.updates = [...(r.updates ?? []), { at: now, text: r.checkpoint.slice(0, 360) }].slice(-12)
      r.last = now
      r.first ??= now
    }
    return
  }
  if (c.op === 'fail') {
    if (c.text) {
      r.checkpoint = [r.checkpoint, c.text].filter(Boolean).join('\n').slice(-12000)
      note(p, who, c.text, 'status', t.id)
    }
    if (c.pass && r.step !== 'integrate' && t.risk !== 'high') recover(p, t, r, now)
    else hold(p, t, r, c.text ?? '等待核对执行状态', now)
    return
  }
  ensure(c.op === 'submit', '未知操作')
  const body = text.parse(c.text)
  r.first ??= now
  release(t, r, 'submitted', now)
  if ((t.guided || t.swarm) && t.queued?.length) {
    t.instructions = [...(t.instructions ?? []), ...t.queued].slice(-8)
    t.queued = []
    t.checkpoint = body.slice(0, 3500)
    t.phase = r.step === 'review' ? 'review' : 'ready'
    t.recovery = r.id
    note(p, who, '已保留本轮草稿，按排队要求继续', 'status', t.id)
    return
  }
  if ((t.guided || t.swarm) && c.question) {
    ensure(!t.helpFor && (t.requests ?? 0) < 3, '求助次数已满或禁止嵌套求助')
    t.requests = (t.requests ?? 0) + 1
    t.checkpoint = body.slice(0, 3500)
    t.hold = r.step
    if (c.helper) {
      const helper = findMember(p, c.helper)
      ensure(helper && helper.id !== a.id && allowed(p, helper, 'discuss', t), '求助成员不可用')
      const editing = c.assistCode && t.kind === 'code' && r.step === 'execute'
      if (editing) ensure(allowed(p,helper,'code',t) && allowed(p,helper,'integrate',t),'协助者无写回权限')
      const help = create(p, ('协助 · ' + t.title).slice(0,100), editing ? 'code' : 'discussion', c.question, {
        risk: editing ? t.risk : 'normal',
        contributors: editing ? [a.id] : undefined,
        guided: t.guided,
        swarm: t.swarm,
        helpFor: t.id,
        goal: t.goal,
        preferred: helper.id,
        teamBudgetId: t.teamBudgetId,
        rights: t.rights,
      })
      t.helpId = help.id
      t.phase = 'waiting'
      t.stop = '等待 ' + helper.name + ' 协助'
    } else {
      t.question = { text: c.question, choices: c.choices ?? [], token: id() }
      t.phase = 'blocked'
      t.stop = '等待用户决策'
    }
    note(p, who, c.question, 'status', t.id)
    return
  }
  if (r.step === 'review') {
    ensure(c.pass !== undefined && t.worker !== a.id, '独立验收必须给出结论')
    ensure(!r.account || a.account === r.account, '账号已变化，请重新复核')
    t.reviews.push({ account:r.account, modelKey:r.modelKey, by: a.id, note: body, pass: c.pass, version: t.revision })
    note(p, a.id, (c.pass ? '验收通过 · ' : '退回 · ') + body, 'result', t.id)
    if (!c.pass) {
      if (t.risk === 'high') t.approved = false
      t.hold = undefined
      t.phase = ++t.failures >= 3 ? 'blocked' : t.risk === 'high' ? 'approval' : 'ready'
      t.stop = t.phase === 'blocked' ? '多次返工，请检查原因' : undefined
      t.preferred = t.worker
      t.recovery = p.runs.filter((x) => x.task === t.id && x.step === 'execute').at(-1)?.id
      return
    }
    if (
      t.reviews.filter((x) => x.version === t.revision && x.pass).length <
      (t.risk === 'core' || t.risk === 'high' ? 2 : 1)
    ) {
      t.phase = 'review'
      return
    }
    if (t.change) t.phase = 'integrate'
    else finish(p, t)
    return
  }
  if (r.step === 'integrate') {
    ensure(c.change === t.change && c.pass, '合入版本不一致')
    note(p, a.id, body, 'result', t.id)
    finish(p, t)
    return
  }
  if (t.revision && t.result) t.history = [...(t.history ?? []),{
    revision:t.revision, evidence:t.evidence, files:t.files, result:t.result
  }]
  t.stale = undefined
  t.files = undefined
  t.worker = a.id
  if (p.org === 'desktop') t.contributors = [...new Set([...(t.contributors ?? []),a.id])]
  t.revision++
  t.result = body
  t.evidence = c.evidence
  t.change = t.kind === 'code' ? c.change : undefined
  note(p, a.id, body, 'result', t.id)
  if (t.kind === 'plan') {
    if (p.mode === 'auto' && c.steps?.length) {
      const policy =
        c.steps.length === 1
          ? '成员自主执行'
          : c.steps.some((s) => s.dependsOn.length)
            ? '分组统筹'
            : '自由并行'
      note(p, 'system', policy + ' · ' + c.steps.length + ' 项工作', 'status', t.id)
    }
    ensure(c.steps?.length, '请提供可执行分工，直接提问请使用讨论模式')
    if (t.guided) {
      ensure(
        c.steps.every((s, i) => s.dependsOn.every((n) => n < i)),
        '计划依赖无效',
      )
      t.proposal = c.steps
      t.phase = 'approval'
      t.stop = '等待计划审批'
      return
    }
    addSteps(p, t, c.steps)
    finish(p, t)
    return
  }
  if (t.kind === 'code') {
    ensure(c.pass && c.evidence && t.change, '代码交付必须含版本和已通过的测试记录')
  }
  if (t.kind === 'discussion' || (t.risk === 'low' && c.pass && c.evidence)) {
    if (t.change) t.phase = 'integrate'
    else finish(p, t)
  } else t.phase = 'review'
}
export function inbox(p: Project, a: Agent) {
  const offers = p.tasks.filter((t) => t.offered === a.id || active(p, t)?.member === a.id)
  const board = p.tasks
    .filter(
      (t) => !t.run && ['ready', 'review', 'integrate'].includes(t.phase) && eligible(p, t, a),
    )
    .map(({ id, title, phase, offered }) => ({ id, title, phase, offered }))
  return {
    project: p.id,
    board,
    mode: p.mode,
    paused: p.paused,
    hasWork: !p.paused && offers.length > 0,
    tasks: offers.map((t) => ({
      ...t,
      brief: p.tasks.find((x) => x.id === t.goal)?.criteria,
      materials: visible(p, a)
        .filter(
          (f) =>
            (!f.task || f.task === t.id || t.requires.includes(f.task)) &&
            (f.task || f.targets.includes(a.id) || t.criteria.includes(f.name)),
        )
        .filter(
          (f, i, all) => !all.slice(i + 1).some((x) => x.name === f.name && x.task === f.task),
        )
        .slice(-3)
        .map(({ name, text, version }) => ({ name, text, version })),
      inputs: t.requires
        .map((k) => p.tasks.find((x) => x.id === k))
        .map((x) => ({ title: x?.title, result: x?.result, evidence: x?.evidence })),
      step: active(p, t)?.step ?? step(t),
      checkpoint:
        t.checkpoint ?? p.runs.filter((r) => r.task === t.id && r.checkpoint).at(-1)?.checkpoint,
    })),
    members: p.agents
      .filter((m) => !m.disabled)
      .map(({ id, name, skills }) => ({ id, name, skills })),
    decisions: p.notes.filter((n) => n.type === 'decision').slice(-8),
    recent: p.notes
      .filter((n) => n.type !== 'status')
      .slice(-6)
      .map((n) => ({ ...n, text: n.text.slice(0, 1400) })),
    assets: visible(p, a).map(({ id, name, version }) => ({ id, name, version })),
  }
}

import type { LongTaskAndExperienceStore } from './long-tasks.js'
import {codexOptions} from './codex-options.js'
import { WarmCodex } from '../../v2/hub-core/warm.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceStore as store } from './store.js'
import { availableMuseAccount, markMuseExhausted } from './muse-cloud/store.js'
import { runMuseCloudChat } from './muse-cloud/client.js'
import { codeConfig, currentInbox } from './team.js'
import { detectInstalledClis, cliOccupied, drainQueuedLocal } from './cli-runner.js'
import { invoke, workspace } from '../../v2/hub-core/workspace.js'
import { prompt, result } from '../../v2/hub-core/prompt.js'
import {reserveWrite} from './project-writes.js'
import { ensure } from '../../v2/hub-core/model.js'

// Dedicated, admin-managed Codex home only. Never inherit a chat thread or workspace.
const sessions = new Map<string, { client: WarmCodex; timer?: NodeJS.Timeout }>()
async function warmTurn(
  member: string,
  home: string,
  binary: string,
  input: string,
  signal: AbortSignal,
  first: () => void,
) {
  let worker = sessions.get(member)
  if (!worker || worker.client.closed) {
    worker = {
      client: new WarmCodex(home, [
        binary,
        'app-server',
        '--disable',
        'apps',
        '--disable',
        'plugins',
        '--disable',
        'hooks',
        '-c',
        'web_search="disabled"',
      ]),
    }
    sessions.set(member, worker)
  }
  clearTimeout(worker.timer)
  try {
    return await worker.client.run(input, signal, first)
  } finally {
    worker.timer = setTimeout(() => {
      worker.client.close()
      if (sessions.get(member) === worker) sessions.delete(member)
    }, 180000)
    worker.timer.unref()
  }
}
process.once('exit', () => {
  for (const worker of sessions.values()) worker.client.close()
})
const live = new Map<string, AbortController>()
const activeAttempts = new Map<string, string>()
export function ownsTeamAttempt(seatId: string, attemptId: string) {
  return activeAttempts.get(seatId) === attemptId && live.get(seatId)?.signal.aborted === false
}
export function stopTeamRuns() {
  for (const controller of live.values()) controller.abort()
}
export function teamOccupied(id: string) {
  return live.has(id)
}
import type { ClientType } from './types.js'
import { findDefaultProvider, getProviderById } from './providers.js'
import { runApiModelThroughAdapter, runLocalCliThroughAdapter } from './adapters/registry.js'
import type { LocalCliAdapterKind } from './adapters/local-cli-adapter.js'

type ResolvedCli = {
  kind: 'codex' | 'claude' | 'gemini' | 'agy' | 'grok' | 'qwen' | 'kimi' | 'api' | 'muse'
  bin: string
  model?: string
  providerId?: string
}

function resolveSeatCli(
  clientType: ClientType,
  clis: ReturnType<typeof detectInstalledClis>,
  preferredModel?: string,
  providerId?: string,
): ResolvedCli | null {
  if (clientType === 'muse') {
    const account=availableMuseAccount(providerId)
    return account?{kind:'muse',bin:'',providerId:account.id}:null
  }
  if (clientType === 'api-model') {
    const prov = providerId ? getProviderById(providerId) : findDefaultProvider()
    return prov ? { kind: 'api', bin: '', model: preferredModel || prov.model, providerId: prov.id } : null
  }
  if (clientType === 'qwen-code') return clis.qwen ? { kind: 'qwen', bin: clis.qwen, model: preferredModel } : null
  if (clientType === 'kimi-code') return clis.kimi ? { kind: 'kimi', bin: clis.kimi, model: preferredModel } : null
  if (clientType === 'codex') return clis.codex ? { kind: 'codex', bin: clis.codex, model: preferredModel } : null
  if (clientType === 'claude-code') {
    if (clis.claude) return { kind: 'claude', bin: clis.claude, model: preferredModel }
    if (clis.agy) return { kind: 'agy', bin: clis.agy, model: preferredModel || 'claude-sonnet-5-5-medium' }
    return null
  }
  if (clientType === 'gemini-cli') {
    if (clis.gemini) return { kind: 'gemini', bin: clis.gemini, model: preferredModel }
    if (clis.agy) return { kind: 'agy', bin: clis.agy, model: preferredModel || 'gemini-4-neon-medium' }
    return null
  }
  if (clientType === 'antigravity') return clis.agy ? { kind: 'agy', bin: clis.agy, model: preferredModel } : null
  if (clientType === 'grok' || clientType === 'grok-bot')
    return clis.grok ? { kind: 'grok', bin: clis.grok, model: preferredModel } : null
  return null
}

async function run(roomId: string, member: string, task: string, cli: ResolvedCli, budgets: LongTaskAndExperienceStore) {
  const controller = new AbortController()
  live.set(member, controller)
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1800000)])
  let dir: string | undefined
  let run: string | undefined
  let attemptId: string | undefined
  let submittingBudgetedResult = false
  let reservation: { id: string; stepToken: string } | undefined
  const send = (op: string, body: { text?: string; pass?: boolean; first?: boolean; change?: string } = {}) =>
    store.teamAction(roomId, { ...body, op, task, run }, member, {
      runner: true,
      finishAttempt: op === 'submit' && attemptId ? {
        attemptId, status: 'completed', outcomeSummary: body.text?.slice(0, 200),
      } : undefined,
    })
  let failure = 'Workspace access failed · 请检查工作区授权和文件范围'
  let interval: NodeJS.Timeout | undefined
  try {
    dir = mkdtempSync(join(tmpdir(), 'tynk-room-'))
    run = send('claim') as string
    const room = store.getRoom(roomId)!
    const seat = store.getSnapshot().agents.find((a) => a.id === member)!
    const box = currentInbox(store.getTeam(roomId)!, member)!
    box.decisions.push(...store.memoryNotes(roomId))
    const t = box.tasks.find((x) => x.id === task)!
    try {
      store.claimTaskAttempt({
        attemptId: run,
        taskId: task,
        roomId,
        seatId: member,
        step: t.step,
        workerPid: process.pid,
      })
      attemptId = run
      activeAttempts.set(member, run)
    } catch {
      // Another active or needs_verification attempt already guards this task.
      send('fail', { pass: true, text: 'Attempt already active or pending verification · 存在未核对的活跃尝试，已阻止重复执行' })
      return
    }
    const settings = codeConfig(room, seat)
    interval = setInterval(() => {
      try {
        send('progress')
        if (attemptId) store.heartbeatTaskAttempt(attemptId, 180_000)
      } catch {
        controller.abort()
      }
    }, 30000)
    if (t.step === 'integrate') {
      ensure(settings, '未授权的写回')
      failure = 'Writeback interrupted · 写回未确认，请核对主目录和本地回执'
      if (attemptId) {
        store.markTaskAttemptRunning(attemptId, { externalCallDispatched: true, workerPid: process.pid })
      }
      const executor = workspace(settings)
      const release = reserveWrite(settings.TYNK_ROOT,executor.proposal(t.change!).map(x=>x.path))
      try {
        await executor.integrate(t.change!, signal, async () => {
        const authorized = codeConfig(room, seat)
        ensure(
          authorized && JSON.stringify(settings) === JSON.stringify(authorized),
          '工作区发生变化',
        )
        send('progress', { text: '组合复测通过，准备写回' })
      })
      } finally { release() }
      send('submit', { change: t.change, pass: true, text: '已复测并写回项目，尚未提交 Git。' })
      return
    }
    const critical = t.risk === 'high' || t.risk === 'core'
    const files = t.kind === 'code' && t.step === 'execute' && settings
      ? workspace({...settings,TYNK_REQUIRE_TEST:critical?'1':'0'}) : null
    if (t.kind === 'code' && t.step === 'execute') ensure(files, '无设备授权')
    const input =
      prompt(box, t) +
      (t.step === 'review' && t.change && settings ? '\n仅审阅本次交付的授权文件，请核对实际改动和证据。\n' +
        JSON.stringify(workspace(settings).proposal(t.change)) : '') +
      (files
        ? '\n请在 JSON 里提供 changes 数组，每项包含 path、content，给出完整文本。只可修改以下文件。\n' +
          JSON.stringify(files.initial)
        : '')
    const first = () => {
      try {
        send('progress', { first: true })
      } catch {
        controller.abort()
      }
    }
    const home = process.env.TYNK_CODEX_HOME
    failure = 'Model call failed · 请检查客户端登录和剩余额度'
    // No await between the final reservation, the durable dispatch marker and
    // the CLI/API call. Integration above never takes a model slot.
    if (t.teamBudgetId) {
      const { stepToken } = budgets.authorizeAutomatedStep(t.teamBudgetId, Date.now(), {
        attemptId, seatId: member, taskId: task,
        step: t.step === 'review' ? 'review' : t.kind === 'plan' ? 'plan' : t.revision > 0 ? 'rework' : 'execute',
      })
      reservation = { id: t.teamBudgetId, stepToken }
    }
    const marked = store.markTaskAttemptRunning(attemptId, { externalCallDispatched: true, workerPid: process.pid })
    if (reservation && !marked) throw new Error('Missing durable attempt')
    let raw: string
    if (cli.kind === 'codex') {
      raw =
        home && !seat.preferredModel && !codexOptions(room).length
          ? await warmTurn(member, home, cli.bin, input, signal, first)
          : await invoke(
              [
                cli.bin,
                '--ask-for-approval',
                'never',
                'exec',
                '--skip-git-repo-check',
                '--ignore-user-config',
                '--ignore-rules',
                '--ephemeral',
                '--sandbox',
                'read-only',
                '--disable',
                'plugins',
                '--disable',
                'apps',
                '--disable',
                'hooks',
                '-c',
                'web_search="disabled"',
                ...codexOptions(room),
                ...(seat.preferredModel ? ['-m', seat.preferredModel] : []),
                '-',
              ],
              dir,
              input,
              signal,
              true,
              first,
            )
    } else if (cli.kind === 'muse') {
      const account=availableMuseAccount(cli.providerId)
      ensure(account,'云端成员额度不足或授权已失效')
      let started=false
      try {
        const answer=await runMuseCloudChat(account,{
          approvalScope:{room:room.id,account,member:seat.name,seat:seat.id},
          prompt:input,sessionTitle:'Tynk · '+room.name+' · '+t.title,signal,
          onDelta:chunk=>{if(chunk && !started){started=true;first()}}
        })
        raw=answer.reply
        if (/^(?:quota exceeded|usage limit reached|额度已用尽|已达到使用上限)/i.test(raw.trim())) throw Error('quota exceeded')
      } catch(error){
        if (/quota|429|rate.limit|额度|用量上限/i.test(String(error))) {
          markMuseExhausted(account.id)
          failure='Muse 额度不足，暂缓使用该账号，等待用户确认换人'
        }
        throw error
      }
    } else if (cli.kind === 'api') {
      const prov = getProviderById(cli.providerId)
      ensure(prov, '未找到对应的 API 模型配置')
      let markedFirst = false
      const adapterRes = await runApiModelThroughAdapter(prov.id, {
        executionId: attemptId ?? run ?? task,
        kind: 'team',
        prompt: input,
        model: cli.model || prov.model,
        permission: seat.cliPermission ?? room.cliPermission ?? 'read_only',
        signal,
        onDelta: () => {
          if (!markedFirst) {
            markedFirst = true
            first()
          }
        },
      })
      if (!adapterRes.ok) throw new Error(adapterRes.errorMessage)
      raw = adapterRes.output
    } else {
      // Unified local CLI execution via LocalCliAdapter (agy / grok / kimi / claude / gemini / qwen)
      const adapterKindMap: Record<Exclude<ResolvedCli['kind'], 'codex' | 'api' | 'muse'>, LocalCliAdapterKind> = {
        agy: 'antigravity',
        grok: 'grok',
        kimi: 'kimi-code',
        claude: 'claude-code',
        gemini: 'gemini-cli',
        qwen: 'qwen-code',
      }
      const adapterKind = adapterKindMap[cli.kind]
      let markedFirst = false
      const adapterRes = await runLocalCliThroughAdapter(
        adapterKind,
        {
          executionId: attemptId ?? run ?? task,
          kind: 'team',
          prompt: input,
          cwd: dir,
          model: cli.model,
          permission: seat.cliPermission ?? room.cliPermission ?? 'default',
          signal,
          onDelta: () => {
            if (!markedFirst) {
              markedFirst = true
              first()
            }
          },
        },
        { binaryPath: cli.bin },
      )
      if (!adapterRes.ok) throw new Error(adapterRes.errorMessage)
      raw = adapterRes.output
    }
    if (reservation) {
      budgets.settleTeamStep(reservation.id, reservation.stepToken, attemptId)
      reservation = undefined
    }
    failure = 'Invalid response · 模型返回格式不符合任务要求'
    const out = result(raw, t, run)
    if (files && !out.question && !store.getTeam(roomId)?.tasks.find(x=>x.id===task)?.queued?.length) {
      failure = critical && JSON.parse(settings!.TYNK_TEST).includes('--check')
        ? '关键功能缺少自动化测试，请配置项目测试后重试'
        : 'Validation failed · 请核对允许修改的文件、验证命令和测试结果'
      send('progress', { text: '已生成候选修改，正在隔离测试' })
      Object.assign(
        out,
        await files.prepare(
          JSON.parse(raw.replace(/^\s*```(?:json)?|\s*```\s*$/g, '')).changes,
          signal,
        ),
      )
    }
    submittingBudgetedResult = !!t.teamBudgetId
    send('submit', out)
  } catch {
    // A failed transport or a failed ledger write cannot prove no call was made.
    // Leave both the attempt and slot for review, including after an abort.
    if ((reservation || submittingBudgetedResult) && attemptId) {
      // A later notification failure cannot undo a committed submission.
      if (store.getTaskAttempt(attemptId)?.status === 'completed') return
      const reason = reservation
        ? 'Verify the reserved call · 请在总控核对预占和执行结果'
        : 'Call counted, verify result · 已计次，请核对提交结果'
      if (reservation) {
        try { budgets.takeoverLongTask(reservation.id, { by: 'Hub', note: reason }) } catch {}
      }
      try { store.finishTaskAttempt(attemptId, 'needs_verification', { errorReason: reason }) } catch {}
      try { send('fail', { pass: false, text: reason }) } catch {}
      return
    }
    if (attemptId) {
      try {
        store.finishTaskAttempt(attemptId, signal.aborted ? 'cancelled' : 'failed', {
          errorReason: signal.aborted ? 'Interrupted · 任务停止或超时' : failure,
        })
      } catch {}
    }
    if (run)
      try {
        send('fail', {
          pass: true,
          text: signal.aborted ? 'Interrupted · 任务停止或超时，请核对执行记录' : failure,
        })
      } catch {}
  } finally {
    clearInterval(interval)
    activeAttempts.delete(member)
    live.delete(member)
    queueMicrotask(() => drainQueuedLocal(roomId, member))
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}
export function initTeamRunner(budgets: LongTaskAndExperienceStore) {
  let scheduled = false
  function tick() {
    scheduled = false
    for (const room of store.listRooms()) {
      const current = store.getTeam(room.id)
      if (!current || !current.tasks.some((t) => !['done', 'cancelled'].includes(t.phase))) continue
      try {
        store.teamAction(room.id)
      } catch {
        console.warn('项目状态未更新，稍后重试')
        continue
      }
      const p = store.getTeam(room.id)!
      if (p.paused) continue
      const clis = detectInstalledClis()
      const roomSeats = store.getSnapshot().agents.filter((s) => s.roomId === room.id)
      for (const task of p.tasks) {
        const member = task.offered
        if (!member || task.run || live.has(member) || cliOccupied(room.id, member)) continue
        if (store.listTaskAttempts({ taskId: task.id, activeOnly: true }).length > 0) continue
        const a = p.agents.find((s) => s.id === member)
        if (!a || a.disabled || (!a.hosted && !['codex', 'cli', 'grok', 'api'].includes(a.channel))) continue
        const seat = roomSeats.find((s) => s.id === member)
        if (!seat) continue
        const resolved = resolveSeatCli(seat.clientType, clis, seat.preferredModel, seat.providerId)
        if (resolved) void run(room.id, member, task.id, resolved, budgets).catch(() => console.warn('团队执行未开始'))
      }
    }
  }
  store.on('update', ({ event }) => {
    if (
      ![
        'team_updated',
        'room_updated',
        'room_deleted',
        'agent_updated',
        'agent_removed',
        'agent_stream',
      ].includes(event)
    )
      return
    for (const [member, controller] of live) {
      const team = store
        .listRooms()
        .map((r) => store.getTeam(r.id))
        .find((p) => p?.agents.some((a) => a.id === member))
      if (!team || team.paused || !team.runs.some((r) => r.member === member && !r.ended))
        controller.abort()
    }
    if (event !== 'agent_stream') wake()
  })
  function wake() {
    if (scheduled) return
    scheduled = true
    queueMicrotask(tick)
  }
  wake()
  setInterval(wake, 2000).unref()
  return wake
}

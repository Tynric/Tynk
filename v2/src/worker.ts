import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { ensure, id, type Cmd } from './model.js'
import { prompt, result } from './background.js'
import type { inbox } from './engine.js'
import { argv, invoke, workspace, stateDir } from './workspace.js'
import { WarmCodex } from './warm.js'
let session: WarmCodex | undefined
process.once('exit', () => session?.close())
for (const event of ['SIGINT', 'SIGTERM'])
  process.once(event, () => {
    session?.close()
    process.exit(0)
  })
process.umask(0o077)
const url = new URL(process.env.TYNK_URL || 'http://127.0.0.1:4322'),
  token = process.env.TYNK_TOKEN
ensure(
  token && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')),
  '请设置席位令牌和安全的服务地址',
)
async function post(path: string, cmd?: Cmd) {
  const nonce = id()
  for (let n = 0; ; n++) {
    const response = await fetch(new URL('/worker/' + path, url), {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'idempotency-key': nonce,
      },
      redirect: 'error',
      body: JSON.stringify(cmd ?? {}),
      signal: AbortSignal.timeout(cmd ? 12000 : 40000),
    }).catch(() => null)
    if (response && response.status < 500) {
      ensure(response.ok, '请求被拒绝，请核对席位和执行状态')
      return response.json() as Promise<any>
    }
    if (n >= 2) throw Error('无法连接协调服务')
    await sleep(500 * (n + 1))
  }
}
const act = async (c: Cmd) => (await post('act', c)).value
async function execute(box: ReturnType<typeof inbox> & { channel: string; member: string }) {
  let t = box.tasks[0]
  const task = t.id
  const folder = join(stateDir(), box.project, box.member)
  mkdirSync(folder, { recursive: true })
  if (t.run) {
    const receipt = join(folder, t.run + '.json')
    if (existsSync(receipt)) await act(JSON.parse(readFileSync(receipt, 'utf8')))
    else await sleep(3000)
    return
  }
  const run: string = await act({ op: 'claim', task })
  const controller = new AbortController(),
    signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(Number(process.env.TYNK_TIMEOUT_MS || 1800000)),
    ])
  const renew = (text?: string) => act({ op: 'progress', task, run, text })
  const timer = setInterval(() => void renew().catch(() => controller.abort()), 30000)
  const scratch = mkdtempSync(join(tmpdir(), 'tynk-prompt-'))
  let output: Cmd | undefined
  try {
    const latest = await post('poll')
    const current = latest.tasks.find((x: typeof t) => x.run === run)
    ensure(current, '执行租约已撤销')
    box = latest
    t = current
    if (t.step === 'integrate') {
      await workspace().integrate(t.change!, signal, () => renew('写回前再次核对权限'))
      output = {
        op: 'submit',
        task,
        run,
        pass: true,
        change: t.change,
        text: '复测通过，已写入本地工作区，未提交 Git。',
      }
    } else {
      const files = t.kind === 'code' && t.step === 'execute' ? workspace() : null
      const input =
        prompt(box, t) +
        (files
          ? '\n仅输出修改建议，JSON 增加 changes 数组，每项为 path 和 content，给出完整的新文本。只可修改下列文件，测试由本地执行器完成。\n' +
            JSON.stringify(files.initial)
          : '')
      const custom = process.env.TYNK_COMMAND
      ensure(custom || box.channel === 'codex', 'CLI 需要 TYNK_COMMAND')
      const args = custom
        ? argv(custom)
        : [
            'codex',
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
            '-',
          ]
      const first = () =>
        void act({ op: 'progress', task, run, first: true }).catch(() => controller.abort())
      let raw: string
      if (!custom && process.env.TYNK_CODEX_HOME) {
        if (!session || session.closed) session = new WarmCodex(process.env.TYNK_CODEX_HOME)
        raw = await session.run(input, signal, first)
      } else raw = await invoke(args, scratch, input, signal, true, first)
      output = result(raw, t, run)
      ensure(t.step !== 'review' || typeof output.pass === 'boolean', '缺少复核结论')
      if (t.kind === 'plan') {
        ensure(output.steps?.length, '缺少分工')
        ensure(
          output.steps.every((step, i) => step.dependsOn.every((j) => j < i)),
          '分工依赖错误',
        )
      }
      if (files) {
        await renew('已生成候选修改，正在隔离验证')
        Object.assign(
          output,
          await files.prepare(
            JSON.parse(raw.replace(/^\s*```(?:json)?|\s*```\s*$/g, '')).changes,
            signal,
          ),
        )
      }
    }
    writeFileSync(join(folder, run + '.json'), JSON.stringify(output), { mode: 0o600, flag: 'wx' })
  } catch (err) {
    console.error('执行未完成', err instanceof Error ? err.name : '')
    await act({
      op: 'fail',
      task,
      run,
      pass: t.step !== 'integrate' && t.risk !== 'high',
      text:
        t.step === 'integrate' ? '写回已停止，请核对目录、权限和交付版本' : '执行端未通过检查，已停止',
    })
    return
  } finally {
    clearInterval(timer)
    rmSync(scratch, { recursive: true, force: true })
  }
  await act(output)
}
do {
  try {
    const box = await post('poll')
    if (box.hasWork) await execute(box)
    else if (box.paused) await sleep(3000)
  } catch {
    console.error('执行端连接或交付失败，稍后重试')
    if (process.env.TYNK_ONCE) {
      process.exitCode = 1
      break
    }
    await sleep(4000)
  }
} while (!process.env.TYNK_ONCE)
session?.close()

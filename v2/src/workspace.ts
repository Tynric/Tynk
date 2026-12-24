import { setTimeout as sleep } from 'node:timers/promises'
import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  renameSync,
} from 'node:fs'
import { join, dirname, resolve, basename } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { z } from 'zod'
import { ensure, hash, id } from './model.js'

const env = {
  PATH: process.env.PATH,
  LANG: process.env.LANG,
  TMPDIR: tmpdir(),
  GIT_TERMINAL_PROMPT: '0',
}
export const argv = (v?: string) =>
  z
    .array(z.string().min(1))
    .min(1)
    .parse(JSON.parse(v || '[]'))
export function invoke(
  args: string[],
  cwd: string,
  input: string,
  signal: AbortSignal,
  model = false,
  onFirst?: () => void,
) {
  return new Promise<string>((ok, fail) => {
    const child = spawn(args[0], args.slice(1), {
      cwd,
      env: { ...env, HOME: model ? homedir() : cwd },
      signal,
      stdio: 'pipe',
      detached: process.platform !== 'win32',
    })
    let out = ''
    const terminate = () => {
      if (child.pid && process.platform !== 'win32')
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {}
      else child.kill('SIGKILL')
    }
    const abort = () => terminate()
    signal.addEventListener('abort', abort, { once: true })
    child.stdout.setEncoding('utf8').on('data', (b) => {
      if (!out) onFirst?.()
      if (out.length < 4000000) out += b
      else terminate()
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.stdin.end(input)
    child.on('error', fail)
    child.on('close', (code) => {
      signal.removeEventListener('abort', abort)
      if (code === 0 && out.length < 4000000) ok(out)
      else fail(Error('本地命令未通过，请在执行端核对'))
    })
  })
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env: { ...env, HOME: homedir(), GIT_LITERAL_PATHSPECS: '1' },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 4 * 1024 * 1024,
  })
export const stateDir = () => resolve(process.env.TYNK_STATE || join(homedir(), '.tynk', 'worker'))
const edits = z
  .array(z.object({ path: z.string(), content: z.string().max(180000) }))
  .min(1)
  .max(32)
const sensitive =
  /(^|\/)(\.|node_modules|credentials|secrets?|id_rsa|id_ed25519)|\.(pem|p12|key|pfx)$|-----BEGIN .*PRIVATE KEY-----|(?:API_KEY|TOKEN|PASSWORD|SECRET)\s*=/i
function read(root: string, path: string) {
  ensure(
    path.length > 0 &&
      !path.startsWith('/') &&
      !path.includes('\\') &&
      !path.includes('..') &&
      !sensitive.test(path),
    '文件未授权',
  )
  const f = join(realpathSync(root), path)
  ensure(
    realpathSync(f) === f && lstatSync(f).isFile() && lstatSync(f).size < 180000,
    '仅允许小型普通文件',
  )
  const value = readFileSync(f, 'utf8')
  ensure(
    !value.includes('\0') && !value.includes('\uFFFD') && !sensitive.test(value),
    '疑似敏感信息或非文本文件',
  )
  return value
}
export function workspace(settings: NodeJS.ProcessEnv = process.env) {
  ensure(settings.TYNK_ROOT, '需要配置仓库路径')
  const root = realpathSync(settings.TYNK_ROOT)
  const files = z
    .array(z.string())
    .min(1)
    .max(32)
    .parse(JSON.parse(settings.TYNK_FILES || '[]'))
  const checks = argv(settings.TYNK_TEST)
  const suites = z.array(z.object({
    paths:z.array(z.string()).min(1),command:z.array(z.string()).min(1)
  })).parse(JSON.parse(settings.TYNK_SUITES || '[]'))
  function selected(changes:z.infer<typeof edits>) {
    // Only explicit local mappings can narrow the default suite.
    if (!suites.length || changes.some(c=> /(^|\/)(shared|common|config|package[.-]|.*lock\.|.*config\.)/i.test(c.path)
      || !suites.some(s=>s.paths.includes(c.path)))) return [checks]
    return suites.filter(s=>changes.some(c=>s.paths.includes(c.path))).map(s=>argv(JSON.stringify(s.command)))
  }
  const plain = settings.TYNK_PLAIN === '1'
  if (plain) {
    let gitParent = false
    try {
      git(root, 'rev-parse', '--show-toplevel')
      gitParent = true
    } catch {}
    ensure(files.length === 1 && !gitParent && !existsSync(join(root, '.git')), '普通目录只支持单文件')
  } else {
    ensure(git(root, 'rev-parse', '--show-toplevel').trim() === root, '请选择 Git 根目录')
    git(root, 'ls-files', '--error-unmatch', '--', ...files)
  }
  const snapshot = () => files.map((path) => ({ path, content: read(root, path) }))
  const initial = snapshot()
  ensure(JSON.stringify(initial).length < 300000, '请缩小工作范围')
  // Only reproduce tracked edits already integrated by this executor.
  const ledger = join(stateDir(), 'repo-' + hash(root) + '.json')
  function overlay() {
    if (plain) return []
    const known: Record<string, string> = existsSync(ledger)
      ? JSON.parse(readFileSync(ledger, 'utf8'))
      : {}
    const dirty = git(root, 'status', '--porcelain=v1', '--untracked-files=no', '-z')
      .split('\0')
      .filter(Boolean)
    return dirty.map((row) => {
      ensure(row.startsWith(' M '), '存在未知变更或暂存内容')
      const path = row.slice(3),
        content = read(root, path)
      ensure(known[path] === hash(base + '\0' + content), '文件被外部修改')
      return { path, content }
    })
  }
  const base = plain ? 'plain' : git(root, 'rev-parse', 'HEAD').trim()
  const unchanged = () =>
    ensure(
      JSON.stringify(snapshot()) === JSON.stringify(initial) &&
        (plain || git(root, 'rev-parse', 'HEAD').trim() === base),
      '文件已改动，停止写回',
    )
  const dir = stateDir()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = join(dirname(root), '.tynk-' + hash(root).slice(0, 18) + '.lock')
  const config = () => hash(JSON.stringify({ root, base, initial, checks, ...(suites.length?{suites}:{}) }))
  function validate(input: unknown) {
    const changes = edits.parse(input)
    ensure(
      new Set(changes.map((x) => x.path)).size === changes.length &&
        changes.every(
          (x) => files.includes(x.path) && !sensitive.test(x.content) && !x.content.includes('\0'),
        ),
      '修改超出范围',
    )
    return changes
  }
  async function verify(changes: z.infer<typeof edits>, signal: AbortSignal) {
    unchanged()
    const applied = overlay()
    const dest = plain
      ? mkdtempSync(join(tmpdir(), 'tynk-'))
      : join(homedir(), '.codex', 'worktrees', 'tynk-' + id(), basename(root))
    if (!plain) {
      mkdirSync(dirname(dest), { recursive: true })
      git(root, 'worktree', 'add', '--detach', dest, base)
    }
    try {
      for (const f of applied) {
        read(dest, f.path)
        writeFileSync(join(dest, f.path), f.content)
      }
      for (const c of changes) {
        const f = join(dest, c.path)
        if (!plain) ensure(read(dest, c.path) === read(root, c.path), '基线不一致')
        else mkdirSync(dirname(f), { recursive: true })
        writeFileSync(f, c.content)
      }
      for (const test of selected(changes)) {
        const output = await invoke(test, dest, '', signal)
        if (test[1] === '--test' && test.includes('--test-reporter=tap'))
          ensure(/^# pass [1-9]\d*$/m.test(output), '没有通过的 Node 测试，请检查测试文件或跳过条件')
      }
      for (const c of changes) ensure(read(dest, c.path) === c.content, '测试改变了交付文件')
      return applied
    } finally {
      if (plain) rmSync(dest, { recursive: true, force: true })
      else {
        git(root, 'worktree', 'remove', '--force', dest)
        rmSync(dirname(dest), { recursive: true, force: true })
      }
    }
  }
  function proposal(change:string) {
    ensure(/^[a-f0-9]{64}$/.test(change),'无效版本')
    const raw=readFileSync(join(dir,change+'.json'),'utf8')
    const bundle=JSON.parse(raw)
    ensure(hash(raw)===change && bundle.config===config(),'基线变化或交付包不匹配')
    return validate(bundle.changes)
  }
  return {
    initial,
    proposal,
    async prepare(input: unknown, signal: AbortSignal) {
      const changes = validate(input)
      ensure(
        changes.some((x) => read(root, x.path) !== x.content),
        '修改为空',
      )
      const tests = selected(changes)
      const basic = tests.some(cmd=>cmd.includes('--check') || cmd.includes('--syntax-check'))
      ensure(!basic || settings.TYNK_REQUIRE_TEST !== '1','关键任务需配置功能测试，语法检查不足')
      await verify(changes, signal)
      const manifest = JSON.stringify({ config: config(), changes }),
        change = hash(manifest)
      writeFileSync(join(dir, change + '.json'), manifest, { mode: 0o600 })
      return {
        change,
        pass: true,
        files: Object.fromEntries(changes.map(x=>[x.path,hash(x.content)])),
        verification: basic ? '仅语法或格式检查' : tests[0] === checks ? '项目预设测试' : '按文件映射测试',
        evidence: `${basic ? '仅语法或格式检查' : '隔离检查通过'} · ${tests.map(cmd=>basename(cmd[0])).join(', ')} · ${changes.map((x) => x.path).join(', ')} · ${base.slice(0, 10)} · ${change.slice(0, 12)}`,
      }
    },
    async integrate(change: string, signal: AbortSignal, authorize: () => Promise<unknown>) {
      ensure(/^[a-f0-9]{64}$/.test(change) && settings.TYNK_WRITEBACK === '1', '未开启写回或版本无效')
      const changes = proposal(change)
      for (let i = 0; ; i++) {
        try {
          mkdirSync(lock, { mode: 0o700 })
          break
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i >= 360) throw e
          await sleep(250, undefined, { signal })
        }
      }
      try {
        const applied = await verify(changes, signal)
        await authorize()
        signal.throwIfAborted()
        unchanged()
        ensure(JSON.stringify(overlay()) === JSON.stringify(applied), '复测期间基线变化')
        const before = initial.filter((x) => changes.some((c) => c.path === x.path))
        writeFileSync(join(dir, change + '.before.json'), JSON.stringify(before), { mode: 0o600 })
        for (const x of changes) {
          const dest = join(root, x.path),
            tmp = dest + '.tynk-' + id()
          ensure(read(root, x.path) === before.find((v) => v.path === x.path)!.content, '检测到并发编辑')
          writeFileSync(tmp, x.content, { mode: lstatSync(dest).mode, flag: 'wx' })
          chmodSync(tmp, lstatSync(dest).mode & 0o777)
          renameSync(tmp, dest)
        }
        if (!plain) {
          const records = Object.fromEntries(
            [...applied, ...changes].map((f) => [f.path, hash(base + '\0' + f.content)]),
          )
          const temp = ledger + '.' + id()
          writeFileSync(temp, JSON.stringify(records), { mode: 0o600, flag: 'wx' })
          renameSync(temp, ledger)
        }
      } finally {
        rmSync(lock, { recursive: true })
      }
    },
  }
}

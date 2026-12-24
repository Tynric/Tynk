import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { homedir, tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensure } from './model.js'

// Reuse the app-server transport. A thread never crosses a task, role or permission boundary.
export class WarmCodex {
  private child: ChildProcessWithoutNullStreams
  private next = 0
  private waiters = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>()
  private active?: {
    thread: string
    turn?: string
    first?: () => void
    answer: string
    ok: (s: string) => void
    no: (e: Error) => void
  }
  private ready: Promise<void>
  private scratch = mkdtempSync(join(tmpdir(), 'tynk-codex-'))
  closed = false
  constructor(
    home: string,
    cmd = [
      'codex',
      'app-server',
      '--disable',
      'apps',
      '--disable',
      'plugins',
      '--disable',
      'hooks',
      '-c',
      'web_search="disabled"',
    ],
  ) {
    this.child = spawn(cmd[0], cmd.slice(1), {
      cwd: this.scratch,
      env: { PATH: process.env.PATH, HOME: homedir(), CODEX_HOME: home, LANG: process.env.LANG },
      stdio: 'pipe',
    })
    this.child.stderr.resume()
    this.child.once('error', () => this.close())
    this.child.once('exit', () => this.close())
    this.child.stdin.on('error', () => this.close())
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      try {
        this.receive(JSON.parse(line))
      } catch {
        this.close()
      }
    })
    this.ready = this.request('initialize', { clientInfo: { name: 'tynk', version: '2.1.0-rc.1' } }).then(
      () => this.send({ method: 'initialized' }),
    )
  }
  private send(data: object) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  }
  private request(method: string, params: object): Promise<any> {
    return new Promise((ok, no) => {
      ensure(!this.closed, '连接已关闭')
      const id = ++this.next
      this.waiters.set(id, { ok, no })
      this.send({ method, id, params })
    })
  }
  private receive({ id, method, params, result, error }: any) {
    if (id != null) {
      if (method) {
        this.send({ id, error: { code: -32601, message: 'Interactive requests disabled' } })
        return
      }
      const request = this.waiters.get(id)
      this.waiters.delete(id)
      if (error) request?.no(Error('本地请求失败'))
      else request?.ok(result)
      return
    }
    const a = this.active
    if (!a || params?.threadId !== a.thread) return
    const turn = params.turnId ?? params.turn?.id
    if (a.turn && turn !== a.turn) return
    if (method === 'turn/started') a.turn = turn
    if (
      method === 'item/agentMessage/delta' ||
      (method === 'item/completed' && params.item?.type === 'agentMessage')
    ) {
      a.first?.()
      a.first = undefined
      if (method === 'item/completed') a.answer = params.item.text
    }
    if (method === 'turn/completed') {
      this.active = undefined
      if (params.turn.status === 'completed' && a.answer) a.ok(a.answer)
      else a.no(Error('本轮无有效结果'))
    }
  }
  async run(input: string, signal: AbortSignal, onFirst: () => void) {
    ensure(!this.active && !this.closed, '会话不可用')
    const abort = () => this.close()
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, 20000)
    try {
      await this.ready
      const response = await this.request('thread/start', {
        cwd: this.scratch,
        ephemeral: true,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        config: { web_search: 'disabled' },
      })
      ensure(
        response.approvalPolicy === 'never' &&
          response.sandbox?.type === 'readOnly' &&
          response.sandbox.networkAccess === false,
        '客户端未提供要求的只读权限',
      )
      const thread = response.thread.id
      const answer = new Promise<string>((ok, no) => {
        this.active = { thread, first: onFirst, answer: '', ok, no }
      })
      const started = this.request('turn/start', {
        threadId: thread,
        input: [{ type: 'text', text: input, text_elements: [] }],
      }).then(() => clearTimeout(timer))
      const [text] = await Promise.all([answer, started])
      void this.request('thread/unsubscribe', { threadId: thread }).catch(() => {})
      return text
    } catch (e) {
      this.close()
      throw e
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }
  close() {
    if (this.closed) return
    this.closed = true
    const e = Error('本地会话已关闭')
    this.active?.no(e)
    this.waiters.forEach((w) => w.no(e))
    this.waiters.clear()
    this.child.kill()
    rmSync(this.scratch, { recursive: true, force: true })
  }
}

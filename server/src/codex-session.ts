import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { needsWindowsShell } from './cli-binary.js';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { assertPrivateSessionIsolation } from './recovery/index.js';
import { executionSessionManager } from './session-runtime.js';

interface CodexSessionOptions {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  model?: string;
  isPrivateWhisper?: boolean;
  runtimeSessionId?: string;
}

const sessions = new Map<string, CodexSession>();
const idleMs = 3 * 60_000;

class CodexTurn extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  session?: CodexSession;
  cancelled = false;
  private finished = false;

  event(payload: object) {
    if (!this.finished) this.stdout.write(JSON.stringify(payload) + '\n');
  }

  finish(code: number | null, error?: Error) {
    if (this.finished) return;
    this.finished = true;
    if (error) this.stderr.write(error.message);
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code);
  }

  kill() {
    this.cancelled = true;
    this.session?.dispose();
    this.finish(null);
  }
}

class CodexSession {
  readonly fingerprint: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  private nextId = 0;
  private threadId?: string;
  private turn?: CodexTurn;
  private turnId?: string;
  private runtimeSessionId?: string;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(readonly key: string, readonly options: CodexSessionOptions, fingerprint: string) {
    this.fingerprint = fingerprint;
    this.runtimeSessionId = options.runtimeSessionId;
    this.child = spawn(options.binary, ['app-server', ...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: 'pipe',
      shell: needsWindowsShell(options.binary),
      windowsHide: true,
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => this.receive(line));
    this.child.stderr.setEncoding('utf8').on('data', (text: string) => this.turn?.stderr.write(text));
    this.child.on('error', (error) => this.dispose(error));
    this.child.stdin.on('error', (error) => this.dispose(error));
    this.child.on('exit', () => this.dispose(new Error('Codex 会话已退出')));
  }

  private send(message: object) {
    if (this.disposed) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  private request<T>(method: string, params: object): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('Codex 会话已关闭'));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.nextId;
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
      this.send({ id, method, params });
    });
  }

  async run(turn: CodexTurn, prompt: string, runtimeSessionId?: string) {
    this.turn = turn;
    if (runtimeSessionId) this.runtimeSessionId = runtimeSessionId;
    turn.session = this;
    clearTimeout(this.idleTimer);
    const handshakeTimer = setTimeout(() => this.dispose(new Error('Codex 会话启动超时')), 20_000);
    try {
      if (!this.threadId) {
        await this.request('initialize', { clientInfo: { name: 'tyn', version: '1.0.0' } });
        this.send({ method: 'initialized' });
        const result = await this.request<{ thread: { id: string } }>('thread/start', {
          cwd: this.options.cwd,
          model: this.options.model,
          ephemeral: true,
          sandbox: 'workspace-write',
          approvalPolicy: 'on-request',
          approvalsReviewer: 'auto_review',
        });
        this.threadId = result.thread.id;
      }
      if (this.runtimeSessionId) {
        executionSessionManager.updateSession(this.runtimeSessionId, {
          pid: this.child.pid,
          providerSessionId: this.threadId,
          providerSupportsResume: true,
        });
      }
      clearTimeout(handshakeTimer);
      const result = await this.request<{ turn: { id: string } }>('turn/start', {
        threadId: this.threadId,
        input: [{ type: 'text', text: prompt }],
      });
      if (this.turn === turn) this.turnId = result.turn.id;
    } catch (error) {
      this.dispose(error instanceof Error ? error : new Error(String(error)));
    } finally {
      clearTimeout(handshakeTimer);
    }
  }

  private summarizeInteractiveRequest(method: string, params: unknown): string {
    if (params && typeof params === 'object') {
      const p = params as Record<string, unknown>;
      const cmd = typeof p.command === 'string'
        ? p.command
        : Array.isArray(p.command)
          ? p.command.join(' ')
          : typeof p.parsedCmd === 'string'
            ? p.parsedCmd
            : typeof p.reason === 'string'
              ? p.reason
              : '';
      if (cmd) return `${method}: ${cmd}`;
    }
    return `Codex interactive request: ${method}`;
  }

  private receive(line: string) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    if (message.method && message.id != null) {
      if (!this.runtimeSessionId) {
        this.send({ id: message.id, error: { code: -32601, message: 'Interactive request is unsupported in Tyn' } });
        return;
      }
      const reqId = message.id;
      const summary = this.summarizeInteractiveRequest(String(message.method), message.params);
      void executionSessionManager
        .requestApproval(this.runtimeSessionId, {
          method: String(message.method),
          summary,
          params: message.params,
        })
        .then((res) => {
          if (this.disposed) return;
          this.send({
            id: reqId,
            result: {
              decision: res.decision === 'approve' ? 'accept' : 'decline',
              approved: res.decision === 'approve',
              reason: res.reason,
            },
          });
        })
        .catch(() => {
          if (this.disposed) return;
          this.send({
            id: reqId,
            result: { decision: 'decline', approved: false, reason: 'Approval bridge error' },
          });
        });
      return;
    }
    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) pending?.reject(new Error(message.error.message || 'Codex 请求失败'));
      else pending?.resolve(message.result);
      return;
    }

    const turn = this.turn;
    const params = message.params;
    if (!turn || !params || params.threadId !== this.threadId) return;
    const incomingTurnId = params.turnId ?? params.turn?.id;
    if (this.turnId && incomingTurnId !== this.turnId) return;

    const item = params.item;
    if (message.method === 'turn/started') {
      this.turnId = incomingTurnId;
      turn.event({ type: 'turn.started' });
    } else if (message.method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      turn.event({ type: 'agent_message.delta', id: params.itemId, text: params.delta });
    } else if (message.method === 'item/completed' && item?.type === 'agentMessage') {
      turn.event({ type: 'item.completed', item: { type: 'agent_message', text: item.text } });
    } else if (message.method === 'item/started' && item?.type === 'commandExecution') {
      turn.event({ type: 'item.started', item: { type: 'command_execution' } });
    } else if (message.method === 'turn/completed') {
      this.turn = undefined;
      this.turnId = undefined;
      this.idleTimer = setTimeout(() => this.dispose(), idleMs);
      this.idleTimer.unref();
      if (params.turn.status === 'completed') turn.finish(0);
      else {
        this.dispose();
        turn.finish(1, new Error(params.turn.error?.message || 'Codex 未完成请求'));
      }
    }
  }

  getSessionInfo() {
    return {
      alive: !this.disposed && this.child.exitCode === null,
      pid: this.child.pid,
      threadId: this.threadId,
    };
  }

  dispose(error?: Error) {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.idleTimer);
    if (sessions.get(this.key) === this) sessions.delete(this.key);
    for (const pending of this.pending.values()) pending.reject(error ?? new Error('Codex 会话已关闭'));
    this.pending.clear();
    const turn = this.turn;
    this.turn = undefined;
    this.child.kill();
    turn?.finish(turn.cancelled ? null : 1, error);
  }
}

export function startCodexTurn(key: string, fingerprint: string, options: CodexSessionOptions, prompt: string) {
  assertPrivateSessionIsolation({
    isPrivateWhisper: Boolean(options.isPrivateWhisper),
    reusingPublicSession: true,
  });
  const turn = new CodexTurn();
  queueMicrotask(() => {
    if (turn.cancelled) return;
    let session = sessions.get(key);
    if (session && session.fingerprint !== fingerprint) {
      session.dispose();
      session = undefined;
    }
    const reuse = Boolean(session);
    if (!session) {
      session = new CodexSession(key, options, fingerprint);
      sessions.set(key, session);
    }
    console.log(`[codex-session] ${reuse ? 'Reusing' : 'Starting'} local app-server session`);
    turn.emit('spawn');
    void session.run(turn, prompt, options.runtimeSessionId);
  });
  return turn;
}

export function getActiveCodexSession(key: string) {
  return sessions.get(key)?.getSessionInfo() ?? null;
}

export function closeCodexRoomSessions(roomId: string) {
  for (const [key, session] of sessions) {
    if (key.startsWith(`${roomId}:`)) session.dispose();
  }
}

export function closeCodexSeatSession(roomId: string, agentId: string) {
  sessions.get(`${roomId}:${agentId}`)?.dispose();
}

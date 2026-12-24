import { spawn } from 'node:child_process';
import { buildChildEnv, lookupBinary, needsWindowsShell } from '../cli-binary.js';
import type { ClientType } from '../types.js';
import {
  classifyAdapterError,
  enforceAdapterPermission,
  type AdapterCapabilities,
  type ExecutionRequest,
  type ExecutionResult,
  type ModelExecutionAdapter,
} from './types.js';

export type LocalCliAdapterKind =
  | 'codex'
  | 'claude-code'
  | 'gemini-cli'
  | 'antigravity'
  | 'grok'
  | 'qwen-code'
  | 'kimi-code';

const BINARY_NAMES: Record<LocalCliAdapterKind, string> = {
  codex: 'codex',
  'claude-code': 'claude',
  'gemini-cli': 'gemini',
  antigravity: 'agy',
  grok: 'grok',
  'qwen-code': 'qwen',
  'kimi-code': 'kimi',
};

const LABELS: Record<LocalCliAdapterKind, string> = {
  codex: 'Codex CLI',
  'claude-code': 'Claude Code CLI',
  'gemini-cli': 'Gemini CLI',
  antigravity: 'Antigravity CLI',
  grok: 'Grok CLI',
  'qwen-code': 'Qwen Code CLI',
  'kimi-code': 'Kimi Code CLI',
};

export function resolveLocalCliBinary(name: string): string | null {
  return lookupBinary(name);
}

export function buildLocalCliArgs(
  kind: LocalCliAdapterKind,
  req: ExecutionRequest,
  cwd: string,
): { args: string[]; stdin?: string } {
  const prompt = req.system ? `${req.system}\n\n${req.prompt}` : req.prompt;
  switch (kind) {
    case 'codex': {
      const sandbox =
        req.permission === 'read_only'
          ? ['--sandbox', 'read-only']
          : req.permission === 'workspace_write'
            ? ['--sandbox', 'workspace-write']
            : [];
      return {
        args: [
          '--ask-for-approval',
          'never',
          'exec',
          '--skip-git-repo-check',
          '--ignore-user-config',
          '--ignore-rules',
          '--ephemeral',
          ...sandbox,
          '--disable',
          'plugins',
          '--disable',
          'apps',
          '--disable',
          'hooks',
          '-c',
          'web_search="disabled"',
          ...(req.model ? ['-m', req.model] : []),
          '-',
        ],
        stdin: prompt,
      };
    }
    case 'antigravity':
      return {
        args: [
          ...(req.model ? ['--model', req.model] : []),
          '--output-format',
          'text',
          '-p',
          prompt,
        ],
      };
    case 'grok':
      return {
        args: [
          ...(req.model ? ['-m', req.model] : []),
          '-p',
          prompt,
          '--cwd',
          cwd,
          '--output-format',
          'plain',
        ],
      };
    case 'kimi-code':
      return { args: ['-p', prompt, '--output-format', 'text'] };
    case 'claude-code':
    case 'gemini-cli':
    case 'qwen-code':
      return { args: ['-p', prompt] };
  }
}

export function createLocalCliAdapter(
  kind: LocalCliAdapterKind,
  capabilities: AdapterCapabilities,
  options?: { binaryPath?: string },
): ModelExecutionAdapter {
  const id = `cli:${kind}`;
  const label = LABELS[kind];

  return {
    id,
    label,
    kind: 'cli',
    describeCapabilities: () => ({ ...capabilities }),
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      const started = performance.now();
      const permCheck = enforceAdapterPermission(req.permission, capabilities);
      if (!permCheck.allowed) {
        return {
          ok: false,
          adapterId: id,
          errorCode: permCheck.errorCode,
          errorMessage: permCheck.reason,
          retryable: false,
          aborted: false,
          elapsedMs: Math.round(performance.now() - started),
        };
      }

      if (req.signal?.aborted) {
        return {
          ok: false,
          adapterId: id,
          errorCode: 'ABORTED',
          errorMessage: 'Execution cancelled · 执行已取消',
          retryable: true,
          aborted: true,
          elapsedMs: Math.round(performance.now() - started),
        };
      }

      const binPath = options?.binaryPath ?? resolveLocalCliBinary(BINARY_NAMES[kind]);
      if (!binPath) {
        return {
          ok: false,
          adapterId: id,
          errorCode: 'UNAVAILABLE',
          errorMessage: `Local CLI "${BINARY_NAMES[kind]}" not found on PATH · 未检测到本机 CLI (${BINARY_NAMES[kind]})`,
          retryable: false,
          aborted: false,
          elapsedMs: Math.round(performance.now() - started),
        };
      }

      const cwd = req.cwd || process.cwd();
      const { args, stdin } = buildLocalCliArgs(kind, req, cwd);

      return await new Promise<ExecutionResult>((resolve) => {
        req.onStatus?.(`Starting ${label}…`);
        const child = spawn(binPath, args, {
          cwd,
          env: buildChildEnv({}, binPath),
          stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          shell: needsWindowsShell(binPath),
          windowsHide: true,
        });

        let stdout = '';
        let stderr = '';
        let settled = false;
        let killTimer: NodeJS.Timeout | undefined;

        const finish = (res: ExecutionResult) => {
          if (settled) return;
          settled = true;
          if (killTimer) clearTimeout(killTimer);
          req.signal?.removeEventListener('abort', onAbort);
          resolve(res);
        };

        const onAbort = () => {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
          killTimer = setTimeout(() => {
            try {
              if (!child.killed) child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 1500);
          killTimer.unref();
        };

        if (req.signal) {
          if (req.signal.aborted) {
            onAbort();
          } else {
            req.signal.addEventListener('abort', onAbort, { once: true });
          }
        }

        if (stdin !== undefined && child.stdin) {
          child.stdin.on('error', () => {});
          child.stdin.end(stdin, 'utf8');
        }

        child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
          stdout += chunk;
          req.onDelta?.(stdout, chunk);
        });
        child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
        });

        child.once('error', (err) => {
          const classified = classifyAdapterError(err, Boolean(req.signal?.aborted));
          finish({
            ok: false,
            adapterId: id,
            errorCode: classified.errorCode,
            errorMessage: classified.errorMessage,
            retryable: classified.retryable,
            aborted: classified.errorCode === 'ABORTED',
            elapsedMs: Math.round(performance.now() - started),
          });
        });

        child.once('close', (code) => {
          const elapsedMs = Math.round(performance.now() - started);
          if (req.signal?.aborted) {
            finish({
              ok: false,
              adapterId: id,
              errorCode: 'ABORTED',
              errorMessage: 'Execution cancelled · 执行已取消',
              retryable: true,
              aborted: true,
              elapsedMs,
            });
            return;
          }
          const trimmed = stdout.trim();
          if (code === 0 && trimmed) {
            finish({
              ok: true,
              adapterId: id,
              output: trimmed,
              model: req.model,
              elapsedMs,
            });
            return;
          }
          const combinedErr = `${stderr}\n${stdout}`.trim() || `${label} exited with code ${code}`;
          const classified = classifyAdapterError(new Error(combinedErr), false);
          finish({
            ok: false,
            adapterId: id,
            errorCode: classified.errorCode,
            errorMessage: classified.errorMessage,
            retryable: classified.retryable,
            aborted: false,
            elapsedMs,
          });
        });
      });
    },
  };
}

export function clientTypeToLocalAdapterKind(clientType: ClientType): LocalCliAdapterKind | null {
  switch (clientType) {
    case 'codex':
    case 'claude-code':
    case 'gemini-cli':
    case 'antigravity':
    case 'qwen-code':
    case 'kimi-code':
      return clientType;
    case 'grok':
    case 'grok-bot':
      return 'grok';
    default:
      return null;
  }
}

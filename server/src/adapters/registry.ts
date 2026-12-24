import { setTimeout as sleep } from 'node:timers/promises';
import { getProviderById, findDefaultProvider, streamOpenAICompat, type StoredProvider } from '../providers.js';
import {
  classifyAdapterError,
  enforceAdapterPermission,
  type AdapterCapabilities,
  type ExecutionRequest,
  type ExecutionResult,
  type ModelExecutionAdapter,
} from './types.js';
import {
  createLocalCliAdapter,
  type LocalCliAdapterKind,
} from './local-cli-adapter.js';

export const CLI_CAPABILITY_MATRIX: Record<string, AdapterCapabilities> = {
  codex: {
    streaming: 'supported',
    readOnlySandbox: 'supported',
    workspaceWriteSandbox: 'supported',
    sessionResume: 'supported',
    cancellation: 'supported',
    quotaReporting: 'supported',
  },
  'claude-code': {
    streaming: 'supported',
    readOnlySandbox: 'unknown',
    workspaceWriteSandbox: 'unknown',
    sessionResume: 'unknown',
    cancellation: 'supported',
    quotaReporting: 'unknown',
  },
  'gemini-cli': {
    streaming: 'supported',
    readOnlySandbox: 'unknown',
    workspaceWriteSandbox: 'unknown',
    sessionResume: 'unknown',
    cancellation: 'supported',
    quotaReporting: 'unknown',
  },
  antigravity: {
    streaming: 'supported',
    readOnlySandbox: 'unknown',
    workspaceWriteSandbox: 'unknown',
    sessionResume: 'unknown',
    cancellation: 'supported',
    quotaReporting: 'supported',
  },
  grok: {
    streaming: 'supported',
    readOnlySandbox: 'unknown',
    workspaceWriteSandbox: 'unknown',
    sessionResume: 'unknown',
    cancellation: 'supported',
    quotaReporting: 'supported',
  },
  'qwen-code': {
    streaming: 'supported',
    readOnlySandbox: 'unknown',
    workspaceWriteSandbox: 'unknown',
    sessionResume: 'unknown',
    cancellation: 'supported',
    quotaReporting: 'unknown',
  },
  'kimi-code': {
    streaming: 'supported',
    readOnlySandbox: 'unknown',
    workspaceWriteSandbox: 'unknown',
    sessionResume: 'unknown',
    cancellation: 'supported',
    quotaReporting: 'unknown',
  },
  'api-model': {
    streaming: 'supported',
    readOnlySandbox: 'supported',
    workspaceWriteSandbox: 'unsupported',
    sessionResume: 'unsupported',
    cancellation: 'supported',
    quotaReporting: 'unknown',
  },
};

export function createOpenAICompatAdapter(
  providerResolver: () => StoredProvider | null,
  id = 'api-openai-compat',
  label = 'OpenAI-Compatible API',
): ModelExecutionAdapter {
  const caps: AdapterCapabilities = { ...CLI_CAPABILITY_MATRIX['api-model'] };
  return {
    id,
    label,
    kind: 'api',
    describeCapabilities: () => ({ ...caps }),
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      const started = performance.now();
      const permCheck = enforceAdapterPermission(req.permission, caps);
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
      const provider = providerResolver();
      if (!provider) {
        return {
          ok: false,
          adapterId: id,
          errorCode: 'UNAVAILABLE',
          errorMessage: '未配置可用的 API 模型提供商 · No API provider configured',
          retryable: false,
          aborted: false,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      try {
        req.onStatus?.(`Connecting to ${provider.name}…`);
        let prevLen = 0;
        const output = await streamOpenAICompat(provider, {
          prompt: req.prompt,
          system: req.system,
          model: req.model || provider.model,
          maxTokens: req.maxTokens,
          signal: req.signal,
          onDelta: (acc) => {
            const chunk = acc.slice(prevLen);
            prevLen = acc.length;
            req.onDelta?.(acc, chunk);
          },
        });
        return {
          ok: true,
          adapterId: id,
          output,
          model: req.model || provider.model,
          elapsedMs: Math.round(performance.now() - started),
        };
      } catch (err) {
        const classified = classifyAdapterError(err, Boolean(req.signal?.aborted));
        return {
          ok: false,
          adapterId: id,
          errorCode: classified.errorCode,
          errorMessage: classified.errorMessage,
          retryable: classified.retryable,
          aborted: classified.errorCode === 'ABORTED',
          elapsedMs: Math.round(performance.now() - started),
        };
      }
    },
  };
}

export interface MockAdapterOptions {
  id: string;
  label: string;
  capabilities: AdapterCapabilities;
  chunks?: string[];
  chunkDelayMs?: number;
  failWith?: Error | ((req: ExecutionRequest) => Error | null);
}

export function createMockAdapter(options: MockAdapterOptions): ModelExecutionAdapter {
  return {
    id: options.id,
    label: options.label,
    kind: 'mock',
    describeCapabilities: () => ({ ...options.capabilities }),
    async execute(req: ExecutionRequest): Promise<ExecutionResult> {
      const started = performance.now();
      const permCheck = enforceAdapterPermission(req.permission, options.capabilities);
      if (!permCheck.allowed) {
        return {
          ok: false,
          adapterId: options.id,
          errorCode: permCheck.errorCode,
          errorMessage: permCheck.reason,
          retryable: false,
          aborted: false,
          elapsedMs: Math.round(performance.now() - started),
        };
      }
      try {
        if (req.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
        const injected = typeof options.failWith === 'function' ? options.failWith(req) : options.failWith;
        if (injected) throw injected;

        req.onStatus?.(`${options.label} (${req.kind}) running…`);
        const chunks = options.chunks ?? [`[${options.id}:${req.kind}] `, req.prompt.slice(0, 48)];
        let acc = '';
        for (const chunk of chunks) {
          if (req.signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          if (options.chunkDelayMs) {
            await sleep(options.chunkDelayMs, undefined, { signal: req.signal });
          }
          acc += chunk;
          req.onDelta?.(acc, chunk);
        }
        return {
          ok: true,
          adapterId: options.id,
          output: acc,
          model: req.model ?? `${options.id}-v1`,
          elapsedMs: Math.round(performance.now() - started),
        };
      } catch (err) {
        const classified = classifyAdapterError(err, Boolean(req.signal?.aborted));
        return {
          ok: false,
          adapterId: options.id,
          errorCode: classified.errorCode,
          errorMessage: classified.errorMessage,
          retryable: classified.retryable,
          aborted: classified.errorCode === 'ABORTED',
          elapsedMs: Math.round(performance.now() - started),
        };
      }
    },
  };
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, ModelExecutionAdapter>();

  register(adapter: ModelExecutionAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  get(id: string): ModelExecutionAdapter | undefined {
    return this.adapters.get(id);
  }

  listDescriptors() {
    return Array.from(this.adapters.values()).map((a) => ({
      id: a.id,
      label: a.label,
      kind: a.kind,
      capabilities: a.describeCapabilities(),
    }));
  }

  async execute(adapterId: string, req: ExecutionRequest): Promise<ExecutionResult> {
    const adapter = this.adapters.get(adapterId);
    if (!adapter) {
      return {
        ok: false,
        adapterId,
        errorCode: 'UNAVAILABLE',
        errorMessage: `Adapter not registered: ${adapterId}`,
        retryable: false,
        aborted: false,
        elapsedMs: 0,
      };
    }
    return adapter.execute(req);
  }
}

export function runApiModelThroughAdapter(
  providerId: string | undefined,
  req: Omit<ExecutionRequest, 'permission'> & { permission?: ExecutionRequest['permission'] },
): Promise<ExecutionResult> {
  const adapter = createOpenAICompatAdapter(
    () => providerId ? getProviderById(providerId) : findDefaultProvider(),
    providerId ? `api:${providerId}` : 'api:default',
  );
  // API models are pure remote completions (read-only text only). Map default/full_access cleanly
  // without relaxing read_only or disabled restrictions.
  const effectivePerm = req.permission === 'disabled' ? 'disabled' : 'read_only';
  return adapter.execute({ ...req, permission: effectivePerm });
}

export function runLocalCliThroughAdapter(
  kind: LocalCliAdapterKind,
  req: ExecutionRequest,
  options?: { binaryPath?: string },
): Promise<ExecutionResult> {
  if (!options?.binaryPath) {
    const registered = defaultAdapterRegistry.get(`cli:${kind}`);
    if (registered) return registered.execute(req);
  }
  const caps = CLI_CAPABILITY_MATRIX[kind] ?? CLI_CAPABILITY_MATRIX['claude-code'];
  return createLocalCliAdapter(kind, caps, options).execute(req);
}

export const defaultAdapterRegistry = new AdapterRegistry();
defaultAdapterRegistry.register(createOpenAICompatAdapter(() => findDefaultProvider()));
for (const cliKind of [
  'codex',
  'claude-code',
  'gemini-cli',
  'antigravity',
  'grok',
  'qwen-code',
  'kimi-code',
] as LocalCliAdapterKind[]) {
  defaultAdapterRegistry.register(createLocalCliAdapter(cliKind, CLI_CAPABILITY_MATRIX[cliKind]));
}

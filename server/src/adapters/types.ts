import type { CliPermission } from '../types.js';

export type AdapterCapabilityState = 'supported' | 'unsupported' | 'unknown';

export interface AdapterCapabilities {
  streaming: AdapterCapabilityState;
  readOnlySandbox: AdapterCapabilityState;
  workspaceWriteSandbox: AdapterCapabilityState;
  sessionResume: AdapterCapabilityState;
  cancellation: AdapterCapabilityState;
  quotaReporting: AdapterCapabilityState;
}

export type AdapterErrorCode =
  | 'PERMISSION_DENIED'
  | 'CAPABILITY_UNKNOWN_BLOCKED'
  | 'AUTH_REQUIRED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'PROVIDER_ERROR'
  | 'UNAVAILABLE';

export interface ExecutionRequest {
  executionId: string;
  kind: 'chat' | 'team';
  prompt: string;
  system?: string;
  cwd?: string;
  model?: string;
  permission: CliPermission;
  maxTokens?: number;
  signal?: AbortSignal;
  onDelta?: (accumulated: string, chunk: string) => void;
  onStatus?: (statusText: string) => void;
}

export type ExecutionResult =
  | {
      ok: true;
      adapterId: string;
      output: string;
      model?: string;
      elapsedMs: number;
    }
  | {
      ok: false;
      adapterId: string;
      errorCode: AdapterErrorCode;
      errorMessage: string;
      retryable: boolean;
      aborted: boolean;
      elapsedMs: number;
    };

export interface ModelExecutionAdapter {
  readonly id: string;
  readonly label: string;
  readonly kind: 'cli' | 'api' | 'mock';
  describeCapabilities(): AdapterCapabilities;
  execute(req: ExecutionRequest): Promise<ExecutionResult>;
}

export function enforceAdapterPermission(
  permission: CliPermission,
  capabilities: AdapterCapabilities,
): { allowed: true } | { allowed: false; errorCode: AdapterErrorCode; reason: string } {
  if (permission === 'disabled') {
    return {
      allowed: false,
      errorCode: 'PERMISSION_DENIED',
      reason: 'Execution is disabled by project or member permission policy · 当前权限设置为禁用',
    };
  }
  if (permission === 'read_only' && capabilities.readOnlySandbox !== 'supported') {
    return {
      allowed: false,
      errorCode: 'CAPABILITY_UNKNOWN_BLOCKED',
      reason: `Read-only sandbox capability is ${capabilities.readOnlySandbox}; refusing to relax permission · 只读沙箱能力为 ${capabilities.readOnlySandbox}，拒绝擅自放宽权限`,
    };
  }
  if (permission === 'workspace_write' && capabilities.workspaceWriteSandbox !== 'supported') {
    return {
      allowed: false,
      errorCode: 'CAPABILITY_UNKNOWN_BLOCKED',
      reason: `Workspace-write sandbox capability is ${capabilities.workspaceWriteSandbox}; refusing to escalate permission · 工作区写入沙箱能力为 ${capabilities.workspaceWriteSandbox}，拒绝擅自放宽权限`,
    };
  }
  return { allowed: true };
}

export function classifyAdapterError(err: unknown, aborted = false): {
  errorCode: AdapterErrorCode;
  errorMessage: string;
  retryable: boolean;
} {
  const message = err instanceof Error ? err.message : String(err);
  if (aborted || (err instanceof Error && err.name === 'AbortError')) {
    return { errorCode: 'ABORTED', errorMessage: 'Execution cancelled · 执行已取消', retryable: true };
  }
  if (/timeout|timed out|ETIMEDOUT/i.test(message)) {
    return { errorCode: 'TIMEOUT', errorMessage: message, retryable: true };
  }
  if (/401|403|unauthorized|invalid api key|not logged in|login/i.test(message)) {
    return { errorCode: 'AUTH_REQUIRED', errorMessage: message, retryable: false };
  }
  return { errorCode: 'PROVIDER_ERROR', errorMessage: message, retryable: true };
}

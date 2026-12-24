import type { RecoveryTaskStatus, TaskAttemptRecord } from '../storage/protocol.js';

export type RecoveryAction =
  | 'reattach'
  | 'resume_provider_session'
  | 'view_history'
  | 'retry'
  | 'cancel'
  | 'approve'
  | 'reject'
  | 'mark_completed'
  | 'mark_failed';

export type RecoveryStrategy = 'reattach_live_process' | 'resume_provider_session' | 'history_only';

export interface RecoveryDecisionEntry {
  status: RecoveryTaskStatus;
  displayEn: string;
  displayZh: string;
  allowedActions: RecoveryAction[];
  mayIncurCost: boolean;
  costNoteEn: string;
  costNoteZh: string;
  autoResumeOnBoot: boolean;
}

export const RECOVERY_DECISION_TABLE: Record<RecoveryTaskStatus, RecoveryDecisionEntry> = {
  queued: {
    status: 'queued',
    displayEn: 'Queued (not started)',
    displayZh: '排队中（尚未启动）',
    allowedActions: ['retry', 'cancel', 'view_history'],
    mayIncurCost: false,
    costNoteEn: 'No external model call has started; starting or retrying will consume model usage.',
    costNoteZh: '尚未发出模型调用；启动或重试后才可能产生模型用量。',
    autoResumeOnBoot: false,
  },
  claimed: {
    status: 'claimed',
    displayEn: 'Interrupted before execution started',
    displayZh: '启动前中断（未调用模型）',
    allowedActions: ['retry', 'cancel', 'view_history'],
    mayIncurCost: false,
    costNoteEn: 'Interrupted before any external CLI/API call was dispatched; manual retry may incur normal usage.',
    costNoteZh: '在发出外部 CLI/模型调用前已中断；手动重试将按正常单次执行计费。',
    autoResumeOnBoot: false,
  },
  running: {
    status: 'running',
    displayEn: 'Running (attach if process alive, else verify before retry)',
    displayZh: '执行中（进程存活则重连，否则需核对）',
    allowedActions: ['reattach', 'cancel', 'view_history'],
    mayIncurCost: true,
    costNoteEn: 'Active execution is already using model/CLI resources; reattaching does not add extra calls.',
    costNoteZh: '当前执行已占用模型/CLI 用量；重新连接存活进程不会产生额外调用。',
    autoResumeOnBoot: false,
  },
  waiting_approval: {
    status: 'waiting_approval',
    displayEn: 'Waiting for human approval',
    displayZh: '等待人类批准',
    allowedActions: ['approve', 'reject', 'cancel', 'view_history'],
    mayIncurCost: false,
    costNoteEn: 'Paused at approval gate; never auto-executes on restart. Approving may trigger downstream execution.',
    costNoteZh: '停在审批门禁，重启绝不自动跳过；批准后继续执行可能产生后续用量。',
    autoResumeOnBoot: false,
  },
  completed: {
    status: 'completed',
    displayEn: 'Completed',
    displayZh: '已完成',
    allowedActions: ['view_history'],
    mayIncurCost: false,
    costNoteEn: 'Terminal state; no further model calls.',
    costNoteZh: '终态，不会再产生模型调用。',
    autoResumeOnBoot: false,
  },
  failed: {
    status: 'failed',
    displayEn: 'Failed (manual retry available)',
    displayZh: '已失败（可人工重试）',
    allowedActions: ['retry', 'cancel', 'view_history'],
    mayIncurCost: true,
    costNoteEn: 'Previous attempt failed; choosing manual retry starts a new attempt and may incur model usage.',
    costNoteZh: '上次尝试已失败；人工重试会启动新尝试，可能产生模型用量。',
    autoResumeOnBoot: false,
  },
  cancelled: {
    status: 'cancelled',
    displayEn: 'Cancelled',
    displayZh: '已取消',
    allowedActions: ['retry', 'view_history'],
    mayIncurCost: false,
    costNoteEn: 'Stopped by user or restore; manual retry starts a fresh attempt if requested.',
    costNoteZh: '已由用户或恢复流程取消；仅在人工重新发起时才产生用量。',
    autoResumeOnBoot: false,
  },
  needs_verification: {
    status: 'needs_verification',
    displayEn: 'Outcome unknown — verification required',
    displayZh: '结果未知 · 待核对',
    allowedActions: ['mark_completed', 'mark_failed', 'retry', 'cancel', 'view_history'],
    mayIncurCost: true,
    costNoteEn:
      'External call was dispatched before interruption; automatic retry is blocked to avoid duplicate billing, file writes, or merges. Manual retry may incur a second charge.',
    costNoteZh:
      '中断前已发出外部调用，结果未知；已禁止自动重发模型请求、重复写回或再次合并。人工选择重试可能产生二次费用。',
    autoResumeOnBoot: false,
  },
};

export interface RecoveryEvaluationInput {
  attempt: TaskAttemptRecord;
  isProcessAlive: boolean;
  providerSupportsSessionResume: boolean;
  isPrivateWhisper: boolean;
  publicSessionAvailable?: boolean;
  userRequestedSessionResume?: boolean;
}

export interface RecoveryEvaluation {
  strategy: RecoveryStrategy;
  effectiveStatus: RecoveryTaskStatus;
  decision: RecoveryDecisionEntry;
  canAutoDispatch: false;
  reasonEn: string;
  reasonZh: string;
  requiresManualRetry: boolean;
  sessionIsolationBlocked: boolean;
}

export class SessionIsolationError extends Error {
  readonly code = 'PRIVATE_SESSION_ISOLATION';
  constructor() {
    super('Private whisper conversations are forbidden from reusing public provider sessions');
    this.name = 'SessionIsolationError';
  }
}

export function assertPrivateSessionIsolation(input: {
  isPrivateWhisper: boolean;
  reusingPublicSession: boolean;
}): void {
  if (input.isPrivateWhisper && input.reusingPublicSession) {
    throw new SessionIsolationError();
  }
}

export function evaluateAttemptRecovery(input: RecoveryEvaluationInput): RecoveryEvaluation {
  const { attempt, isProcessAlive, providerSupportsSessionResume, isPrivateWhisper } = input;

  // Enforce private chat session boundary unconditionally.
  const sessionIsolationBlocked = Boolean(isPrivateWhisper && input.publicSessionAvailable);

  // 1. Live process still owned by this Hub -> reattach without spawning or billing again.
  if (attempt.status === 'running' && isProcessAlive) {
    return {
      strategy: 'reattach_live_process',
      effectiveStatus: 'running',
      decision: RECOVERY_DECISION_TABLE.running,
      canAutoDispatch: false,
      reasonEn: 'Worker process is still active; reattached to the existing execution without re-running.',
      reasonZh: '执行进程仍在运行，已重新连接到同一次执行，不会重复调用。',
      requiresManualRetry: false,
      sessionIsolationBlocked,
    };
  }

  // 2. Process is gone, attempt was waiting for approval -> preserve approval gate strictly.
  if (attempt.status === 'waiting_approval') {
    return {
      strategy: 'history_only',
      effectiveStatus: 'waiting_approval',
      decision: RECOVERY_DECISION_TABLE.waiting_approval,
      canAutoDispatch: false,
      reasonEn: 'Approval gate preserved across restart; review and approve or reject explicitly.',
      reasonZh: '重启后保留审批门禁，请核对后明确批准或拒绝。',
      requiresManualRetry: false,
      sessionIsolationBlocked,
    };
  }

  // 3. Process is gone, external call was dispatched -> outcome unknown ('needs_verification').
  // Optional provider session resume is only offered when explicitly requested by the user AND NOT private whisper reusing public state.
  if (attempt.status === 'needs_verification' || (attempt.status === 'running' && !isProcessAlive && attempt.externalCallDispatched)) {
    const canResumeProvider =
      Boolean(attempt.providerSessionId) &&
      providerSupportsSessionResume &&
      !isPrivateWhisper &&
      Boolean(input.userRequestedSessionResume);

    if (canResumeProvider) {
      return {
        strategy: 'resume_provider_session',
        effectiveStatus: 'needs_verification',
        decision: {
          ...RECOVERY_DECISION_TABLE.needs_verification,
          allowedActions: ['resume_provider_session', ...RECOVERY_DECISION_TABLE.needs_verification.allowedActions],
        },
        canAutoDispatch: false,
        reasonEn: `Provider session (${attempt.providerSessionId}) can be resumed upon explicit user confirmation.`,
        reasonZh: `经人工确认后可尝试恢复提供商会话（${attempt.providerSessionId}）。`,
        requiresManualRetry: true,
        sessionIsolationBlocked,
      };
    }

    return {
      strategy: 'history_only',
      effectiveStatus: 'needs_verification',
      decision: RECOVERY_DECISION_TABLE.needs_verification,
      canAutoDispatch: false,
      reasonEn: isPrivateWhisper
        ? 'Execution interrupted after external call; private chat cannot reuse public sessions. Verify outcome or retry manually.'
        : 'Execution interrupted after external call; live process is gone. Verify outcome before retrying manually.',
      reasonZh: isPrivateWhisper
        ? '外部调用已发出后中断；私聊禁止复用公共会话，请核对结果后决定是否人工重试。'
        : '外部调用已发出后进程结束，结果未知；请核对实际产物后再决定是否人工重试。',
      requiresManualRetry: true,
      sessionIsolationBlocked,
    };
  }

  // 4. Claimed or running BEFORE external call left process -> safe failed/interrupted history only.
  if (attempt.status === 'claimed' || (attempt.status === 'running' && !isProcessAlive && !attempt.externalCallDispatched)) {
    return {
      strategy: 'history_only',
      effectiveStatus: 'failed',
      decision: RECOVERY_DECISION_TABLE.failed,
      canAutoDispatch: false,
      reasonEn: 'Process ended before external CLI call started; safe to retry manually.',
      reasonZh: '外部 CLI 调用启动前进程已结束，可安全人工重试。',
      requiresManualRetry: true,
      sessionIsolationBlocked,
    };
  }

  // 5. All other statuses (queued, completed, failed, cancelled) -> history only, never auto-dispatch.
  const entry = RECOVERY_DECISION_TABLE[attempt.status];
  return {
    strategy: 'history_only',
    effectiveStatus: attempt.status,
    decision: entry,
    canAutoDispatch: false,
    reasonEn: entry.displayEn,
    reasonZh: entry.displayZh,
    requiresManualRetry: attempt.status === 'failed' || attempt.status === 'queued',
    sessionIsolationBlocked,
  };
}

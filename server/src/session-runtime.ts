import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { evaluatePermissionRequest, recordPermissionAudit } from './permission-rules.js';
import type { ClientType } from './types.js';

export type SessionStatus =
  | 'running'
  | 'waiting_approval'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'exited';

export type ReconnectMode = 'attach_process' | 'resume_provider' | 'history_only';

export interface SessionOutputEntry {
  at: number;
  stream: 'stdout' | 'stderr' | 'status';
  text: string;
}

export interface PendingApproval {
  approvalId: string;
  sessionId: string;
  roomId: string;
  agentName: string;
  method: string;
  summary: string;
  params?: unknown;
  status: 'pending' | 'approved' | 'denied' | 'timed_out';
  decisionReason?: string;
  decidedBy?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface ExecutionSessionView {
  sessionId: string;
  roomId: string;
  seatId: string;
  agentName: string;
  clientType: ClientType;
  cwd: string;
  pid?: number;
  providerSessionId?: string;
  providerSupportsResume: boolean;
  status: SessionStatus;
  reconnectMode: ReconnectMode;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  error?: string;
  outputLineCount: number;
  pendingApprovals: PendingApproval[];
}

interface InternalSession {
  sessionId: string;
  roomId: string;
  seatId: string;
  agentName: string;
  clientType: ClientType;
  cwd: string;
  pid?: number;
  providerSessionId?: string;
  providerSupportsResume: boolean;
  isPrivate: boolean;
  status: SessionStatus;
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  exitCode?: number | null;
  error?: string;
  output: SessionOutputEntry[];
  outputBytes: number;
  stopHandle?: () => void;
  approvals: Map<
    string,
    {
      record: PendingApproval;
      resolve: (res: { decision: 'approve' | 'deny'; reason?: string; decidedBy?: string }) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
}

const MAX_SESSIONS_PER_ROOM = 30;
const MAX_OUTPUT_ENTRIES = 200;
const MAX_OUTPUT_BYTES = 32 * 1024;
const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

function computeReconnectMode(s: InternalSession): ReconnectMode {
  if (s.status === 'running' || s.status === 'waiting_approval' || s.status === 'idle') {
    if (s.pid || s.stopHandle) return 'attach_process';
  }
  if (s.providerSupportsResume && s.providerSessionId) {
    return 'resume_provider';
  }
  return 'history_only';
}

function toView(s: InternalSession): ExecutionSessionView {
  return {
    sessionId: s.sessionId,
    roomId: s.roomId,
    seatId: s.seatId,
    agentName: s.agentName,
    clientType: s.clientType,
    cwd: s.cwd,
    pid: s.pid,
    providerSessionId: s.providerSessionId,
    providerSupportsResume: s.providerSupportsResume,
    status: s.status,
    reconnectMode: computeReconnectMode(s),
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    endedAt: s.endedAt,
    exitCode: s.exitCode,
    error: s.error,
    outputLineCount: s.output.length,
    pendingApprovals: Array.from(s.approvals.values()).map((a) => ({ ...a.record })),
  };
}

export class ExecutionSessionManager extends EventEmitter {
  private readonly sessions = new Map<string, InternalSession>();

  startSession(input: {
    sessionId?: string;
    roomId: string;
    seatId: string;
    agentName: string;
    clientType: ClientType;
    cwd: string;
    pid?: number;
    providerSessionId?: string;
    providerSupportsResume?: boolean;
    isPrivate?: boolean;
    stopHandle?: () => void;
  }): ExecutionSessionView {
    const now = Date.now();
    const sessionId = input.sessionId || `sess_${randomUUID().slice(0, 12)}`;
    const session: InternalSession = {
      sessionId,
      roomId: input.roomId,
      seatId: input.seatId,
      agentName: input.agentName,
      clientType: input.clientType,
      cwd: input.cwd,
      pid: input.pid,
      providerSessionId: input.providerSessionId,
      providerSupportsResume: Boolean(input.providerSupportsResume),
      isPrivate: Boolean(input.isPrivate),
      status: 'running',
      startedAt: now,
      updatedAt: now,
      output: [],
      outputBytes: 0,
      stopHandle: input.stopHandle,
      approvals: new Map(),
    };
    this.sessions.set(sessionId, session);
    this.pruneRoom(input.roomId);
    const view = toView(session);
    if (!session.isPrivate) this.emit('session_updated', view);
    return view;
  }

  updateSession(
    sessionId: string,
    patch: {
      pid?: number;
      providerSessionId?: string;
      providerSupportsResume?: boolean;
      status?: SessionStatus;
      stopHandle?: () => void;
    },
  ): ExecutionSessionView | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    if (patch.pid !== undefined) s.pid = patch.pid;
    if (patch.providerSessionId !== undefined) s.providerSessionId = patch.providerSessionId;
    if (patch.providerSupportsResume !== undefined) s.providerSupportsResume = patch.providerSupportsResume;
    if (patch.status !== undefined) s.status = patch.status;
    if (patch.stopHandle !== undefined) s.stopHandle = patch.stopHandle;
    s.updatedAt = Date.now();
    const view = toView(s);
    if (!s.isPrivate) this.emit('session_updated', view);
    return view;
  }

  appendOutput(sessionId: string, text: string, stream: 'stdout' | 'stderr' | 'status' = 'stdout') {
    const s = this.sessions.get(sessionId);
    if (!s || !text) return;
    const trimmed = text.length > 4096 ? text.slice(0, 4096) + '…' : text;
    const bytes = Buffer.byteLength(trimmed, 'utf8');
    s.output.push({ at: Date.now(), stream, text: trimmed });
    s.outputBytes += bytes;
    while (s.output.length > MAX_OUTPUT_ENTRIES || s.outputBytes > MAX_OUTPUT_BYTES) {
      const removed = s.output.shift();
      if (!removed) break;
      s.outputBytes -= Buffer.byteLength(removed.text, 'utf8');
    }
    s.updatedAt = Date.now();
  }

  finishSession(
    sessionId: string,
    outcome: {
      status: 'completed' | 'failed' | 'exited' | 'idle';
      exitCode?: number | null;
      error?: string;
    },
  ): ExecutionSessionView | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const now = Date.now();
    s.status = outcome.status;
    s.updatedAt = now;
    if (outcome.status !== 'idle') {
      s.endedAt = now;
      s.stopHandle = undefined;
    }
    if (outcome.exitCode !== undefined) s.exitCode = outcome.exitCode;
    if (outcome.error !== undefined) s.error = outcome.error;

    // Auto-deny any still-pending approvals when the underlying process ends
    if (outcome.status !== 'idle') {
      for (const entry of s.approvals.values()) {
        if (entry.record.status === 'pending') {
          clearTimeout(entry.timer);
          entry.record.status = 'denied';
          entry.record.decisionReason = 'Session ended before approval';
          entry.record.resolvedAt = now;
          entry.resolve({ decision: 'deny', reason: 'Session ended before approval', decidedBy: 'System' });
        }
      }
    }

    const view = toView(s);
    if (!s.isPrivate) this.emit('session_updated', view);
    return view;
  }

  requestApproval(
    sessionId: string,
    req: {
      method: string;
      summary: string;
      params?: unknown;
      timeoutMs?: number;
      skipRules?: boolean;
    },
  ): Promise<{ decision: 'approve' | 'deny'; reason?: string; decidedBy?: string }> {
    const s = this.sessions.get(sessionId);
    if (!s) {
      return Promise.resolve({ decision: 'deny', reason: 'Unknown session', decidedBy: 'System' });
    }
    const now = Date.now();
    const summary = req.summary.slice(0, 400);

    if (!req.skipRules) {
      const verdict = evaluatePermissionRequest({
        roomId: s.roomId,
        agentName: s.agentName,
        method: req.method,
        summary,
      });
      if (verdict.action === 'allow' || verdict.action === 'deny') {
        const decision = verdict.action === 'allow' ? 'approve' : 'deny';
        const reason = verdict.matchedRuleName
          ? `${verdict.action === 'allow' ? '规则自动放行' : '安全规则拦截'}：${verdict.matchedRuleName}`
          : undefined;
        recordPermissionAudit({
          roomId: s.roomId,
          agentName: s.agentName,
          method: req.method,
          summary,
          decision: verdict.action,
          matchedRuleId: verdict.matchedRuleId,
          matchedRuleName: verdict.matchedRuleName,
          autoApplied: true,
        });
        this.appendOutput(
          sessionId,
          `[approval auto-${decision}] ${summary}${reason ? ` (${reason})` : ''}`,
          'status',
        );
        return Promise.resolve({ decision, reason, decidedBy: 'RuleEngine' });
      }
    }

    const approvalId = `appr_${randomUUID().slice(0, 10)}`;
    const record: PendingApproval = {
      approvalId,
      sessionId,
      roomId: s.roomId,
      agentName: s.agentName,
      method: req.method,
      summary,
      params: req.params,
      status: 'pending',
      createdAt: now,
    };
    s.status = 'waiting_approval';
    s.updatedAt = now;
    this.appendOutput(sessionId, `[approval requested] ${record.summary}`, 'status');

    return new Promise((resolve) => {
      const timeoutMs = req.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (record.status !== 'pending') return;
        record.status = 'timed_out';
        record.decisionReason = 'Approval request timed out';
        record.resolvedAt = Date.now();
        this.refreshStatusAfterApproval(s);
        if (!s.isPrivate) this.emit('approval_resolved', { ...record });
        resolve({ decision: 'deny', reason: 'Approval request timed out', decidedBy: 'System' });
      }, timeoutMs);
      timer.unref?.();

      s.approvals.set(approvalId, { record, resolve, timer });
      if (!s.isPrivate) this.emit('approval_requested', { ...record });
    });
  }

  resolveApproval(
    sessionId: string,
    approvalId: string,
    resolution: { decision: 'approve' | 'deny'; reason?: string; decidedBy?: string },
  ): PendingApproval {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error('Session not found');
    const entry = s.approvals.get(approvalId);
    if (!entry) throw new Error('Approval request not found');
    const expectedStatus = resolution.decision === 'approve' ? 'approved' : 'denied';
    if (entry.record.status !== 'pending') {
      if (entry.record.status === expectedStatus) {
        return { ...entry.record };
      }
      throw new Error('answer_conflict: Approval already resolved with a different decision');
    }
    clearTimeout(entry.timer);
    entry.record.status = expectedStatus;
    entry.record.decisionReason = resolution.reason?.trim() || undefined;
    entry.record.decidedBy = resolution.decidedBy || 'Human';
    entry.record.resolvedAt = Date.now();
    recordPermissionAudit({
      roomId: s.roomId,
      agentName: s.agentName,
      method: entry.record.method,
      summary: entry.record.summary,
      decision: resolution.decision === 'approve' ? 'allow' : 'deny',
      autoApplied: false,
    });
    this.appendOutput(
      sessionId,
      `[approval ${expectedStatus}] by ${entry.record.decidedBy}${entry.record.decisionReason ? `: ${entry.record.decisionReason}` : ''}`,
      'status',
    );
    this.refreshStatusAfterApproval(s);
    entry.resolve(resolution);
    if (!s.isPrivate) this.emit('approval_resolved', { ...entry.record });
    return { ...entry.record };
  }

  listPendingApprovals(roomId?: string): PendingApproval[] {
    const out: PendingApproval[] = [];
    for (const s of this.sessions.values()) {
      if (s.isPrivate) continue;
      if (roomId && s.roomId !== roomId) continue;
      for (const entry of s.approvals.values()) {
        if (entry.record.status === 'pending') {
          out.push({ ...entry.record });
        }
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  stopSession(sessionId: string): ExecutionSessionView {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error('Session not found');
    if (s.stopHandle) {
      try {
        s.stopHandle();
      } catch {
        // Process may already be gone
      }
    }
    return this.finishSession(sessionId, { status: 'exited', error: 'Stopped by user' })!;
  }

  listRoomSessions(roomId: string, opts?: { includePrivate?: boolean }): ExecutionSessionView[] {
    const result: ExecutionSessionView[] = [];
    for (const s of this.sessions.values()) {
      if (s.roomId !== roomId) continue;
      if (s.isPrivate && !opts?.includePrivate) continue;
      result.push(toView(s));
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getSessionOutput(
    sessionId: string,
    opts?: { includePrivate?: boolean },
  ): { session: ExecutionSessionView; entries: SessionOutputEntry[] } | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    if (s.isPrivate && !opts?.includePrivate) return null;
    return {
      session: toView(s),
      entries: s.output.map((e) => ({ ...e })),
    };
  }

  private refreshStatusAfterApproval(s: InternalSession) {
    const hasPending = Array.from(s.approvals.values()).some((a) => a.record.status === 'pending');
    if (!hasPending && s.status === 'waiting_approval') {
      s.status = s.endedAt ? 'exited' : 'running';
      s.updatedAt = Date.now();
      if (!s.isPrivate) this.emit('session_updated', toView(s));
    }
  }

  private pruneRoom(roomId: string) {
    const roomSessions = Array.from(this.sessions.values())
      .filter((s) => s.roomId === roomId && s.endedAt !== undefined)
      .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    while (roomSessions.length > MAX_SESSIONS_PER_ROOM) {
      const oldest = roomSessions.shift();
      if (oldest) this.sessions.delete(oldest.sessionId);
    }
  }
}

export const executionSessionManager = new ExecutionSessionManager();

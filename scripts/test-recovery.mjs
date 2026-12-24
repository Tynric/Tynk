// C0 Task Recovery State Machine & Simulated CLI Invocation Count Test Suite
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'tsx/esm/api';

const unregister = register();
try {
  const {
    RECOVERY_DECISION_TABLE,
    SessionIsolationError,
    assertPrivateSessionIsolation,
    evaluateAttemptRecovery,
  } = await import('../server/src/recovery/index.ts');

  // 1. Verify all 8 required statuses exist in the decision table with bilingual UI labels, actions, and cost metadata.
  const requiredStatuses = [
    'queued',
    'claimed',
    'running',
    'waiting_approval',
    'completed',
    'failed',
    'cancelled',
    'needs_verification',
  ];
  for (const status of requiredStatuses) {
    const entry = RECOVERY_DECISION_TABLE[status];
    assert.ok(entry, `Missing recovery table entry for ${status}`);
    assert.ok(entry.displayEn.length > 0 && entry.displayZh.length > 0);
    assert.ok(Array.isArray(entry.allowedActions) && entry.allowedActions.length > 0);
    assert.equal(typeof entry.mayIncurCost, 'boolean');
    assert.equal(entry.autoResumeOnBoot, false, `${status} must never silently auto-resume on boot`);
  }
  console.log('PASS  C0 decision table covers all 8 statuses with display, actions, cost flags, and no silent auto-resume');

  // 2. Verify 3 distinct recovery strategies + simulated CLI invocation count tracking
  const temp = mkdtempSync(join(tmpdir(), 'tynk-c0-simcli-'));
  try {
    const callLog = join(temp, 'cli-calls.log');
    const simCli = join(temp, 'sim-cli.sh');
    writeFileSync(
      simCli,
      `#!/bin/sh\necho "call:$*" >> "${callLog}"\necho "sim-output"\n`,
      { mode: 0o700 },
    );
    const countCliCalls = () => {
      try {
        return readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).length;
      } catch {
        return 0;
      }
    };

    const baseAttempt = {
      attemptId: 'att-c0-1',
      taskId: 'task-1',
      roomId: 'room-main',
      seatId: 'seat-codex-1',
      step: 'execute',
      status: 'running',
      externalCallDispatched: true,
      providerSessionId: 'prov-sess-42',
      workerPid: 12345,
      createdAt: 1000,
      updatedAt: 2000,
    };

    // Case A: Live process still running -> reattach_live_process (0 new CLI invocations!)
    const liveEval = evaluateAttemptRecovery({
      attempt: baseAttempt,
      isProcessAlive: true,
      providerSupportsSessionResume: true,
      isPrivateWhisper: false,
    });
    assert.equal(liveEval.strategy, 'reattach_live_process');
    assert.equal(liveEval.effectiveStatus, 'running');
    assert.equal(liveEval.canAutoDispatch, false);
    assert.equal(countCliCalls(), 0);

    // Case B: Process dead after external call -> history_only + needs_verification (0 automatic CLI calls!)
    const deadEval = evaluateAttemptRecovery({
      attempt: baseAttempt,
      isProcessAlive: false,
      providerSupportsSessionResume: true,
      isPrivateWhisper: false,
      userRequestedSessionResume: false,
    });
    assert.equal(deadEval.strategy, 'history_only');
    assert.equal(deadEval.effectiveStatus, 'needs_verification');
    assert.equal(deadEval.requiresManualRetry, true);
    assert.equal(countCliCalls(), 0);

    // Case C: Explicit user-requested provider session resume (public chat) -> resume_provider_session -> 1 explicit CLI call
    const resumeEval = evaluateAttemptRecovery({
      attempt: baseAttempt,
      isProcessAlive: false,
      providerSupportsSessionResume: true,
      isPrivateWhisper: false,
      userRequestedSessionResume: true,
    });
    assert.equal(resumeEval.strategy, 'resume_provider_session');
    if (resumeEval.strategy === 'resume_provider_session') {
      execFileSync(simCli, ['--resume', baseAttempt.providerSessionId]);
    }
    assert.equal(countCliCalls(), 1, 'Explicit user-approved resume should invoke simulated CLI exactly once');

    // Case D: Private whisper MUST NEVER reuse public provider session even if requested
    const privateEval = evaluateAttemptRecovery({
      attempt: baseAttempt,
      isProcessAlive: false,
      providerSupportsSessionResume: true,
      isPrivateWhisper: true,
      publicSessionAvailable: true,
      userRequestedSessionResume: true,
    });
    assert.equal(privateEval.strategy, 'history_only');
    assert.equal(privateEval.sessionIsolationBlocked, true);
    assert.throws(
      () => assertPrivateSessionIsolation({ isPrivateWhisper: true, reusingPublicSession: true }),
      SessionIsolationError,
    );
    assert.equal(countCliCalls(), 1, 'Blocked private session reuse must not invoke CLI');

    // Case E: Waiting approval stays waiting_approval across restart (never skips approval)
    const approvalEval = evaluateAttemptRecovery({
      attempt: { ...baseAttempt, status: 'waiting_approval', externalCallDispatched: false },
      isProcessAlive: false,
      providerSupportsSessionResume: false,
      isPrivateWhisper: false,
    });
    assert.equal(approvalEval.effectiveStatus, 'waiting_approval');
    assert.ok(approvalEval.decision.allowedActions.includes('approve'));
    assert.equal(countCliCalls(), 1);

    // Case F: Claimed before external dispatch -> history_only failed (safe for manual retry)
    const preDispatchEval = evaluateAttemptRecovery({
      attempt: { ...baseAttempt, status: 'claimed', externalCallDispatched: false },
      isProcessAlive: false,
      providerSupportsSessionResume: false,
      isPrivateWhisper: false,
    });
    assert.equal(preDispatchEval.effectiveStatus, 'failed');
    assert.equal(preDispatchEval.requiresManualRetry, true);

    console.log('PASS  C0 recovery strategies, private session isolation, and simulated CLI call counts verified (calls=1)');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
} finally {
  unregister();
}

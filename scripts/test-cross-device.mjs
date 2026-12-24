// 3.4 Cross-Device Read-Only & Single-Use Revision-Bound Approval Verification Suite
// Verifies: trusted read-only device access, zero private whisper exposure, revocation immediately blocks reads,
// read-only devices cannot approve, single-use approval blocks replay, stale approvals rejected on newer revisions,
// and publicExposureEnabled defaults to false.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'tsx/esm/api';

const unregister = register();
try {
  const { WorkspaceStore } = await import('../server/src/store.ts');
  const { DeviceAuthError, TrustedDeviceManager } = await import('../server/src/trusted-devices.ts');

  const dir = mkdtempSync(join(tmpdir(), 'tynk-34-devices-'));
  const dataDir = join(dir, 'data');
  const store = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
  const devices = new TrustedDeviceManager(dataDir);

  try {
    const roomId = 'room-main';
    const seat = store.registerAgent({ roomId, name: 'Codex', clientType: 'codex' });
    store.sendMessage({ roomId, senderName: 'Human', senderType: 'human', content: 'Public status update' });
    store.sendMessage({
      roomId,
      senderName: 'Human',
      senderType: 'human',
      content: 'PRIVATE-WHISPER-NEVER-ON-PHONE',
      whisperTo: seat.name,
      whisperSeatId: seat.id,
    });

    // Seed an approval-gated team task at revision 1
    store.teamAction(roomId, { op: 'goal', text: 'Deploy schema' });
    const team = store.getTeam(roomId);
    const approvalTask = {
      ...team.tasks[0],
      id: 'task-appr-1',
      title: 'Apply writeback patch',
      kind: 'code',
      phase: 'approval',
      risk: 'high',
      revision: 1,
      approved: false,
    };
    team.tasks.push(approvalTask);
    store.teamAction(roomId);

    // 1. Trusted read-only device can read public rooms & pending approvals, ZERO private whispers, publicExposureEnabled=false
    const ro = devices.issueGrant({ label: 'iPad ReadOnly', scope: 'read_only', roomIds: [roomId] });
    const view = devices.getReadOnlyView(store, ro.token);
    assert.equal(view.readOnly, true);
    assert.equal(view.publicExposureEnabled, false);
    assert.equal(view.pendingApprovals.length, 1);
    assert.match(JSON.stringify(view.publicMessages), /Public status update/);
    assert.doesNotMatch(JSON.stringify(view), /PRIVATE-WHISPER-NEVER-ON-PHONE/);

    // 2. Read-only device CANNOT submit an approval
    const ch1 = devices.issueApprovalChallenge(store, { roomId, taskId: 'task-appr-1' });
    assert.throws(
      () => devices.submitApproval(store, ro.token, ch1.approvalId, { decision: 'approve' }),
      (e) => e instanceof DeviceAuthError && e.code === 'INSUFFICIENT_SCOPE',
    );

    // 3. Revoking read-only device IMMEDIATELY blocks further reads!
    assert.equal(devices.revokeGrant(ro.grant.id), true);
    assert.throws(
      () => devices.getReadOnlyView(store, ro.token),
      (e) => e instanceof DeviceAuthError && e.code === 'DEVICE_REVOKED',
    );

    // 4. Stale approval (revision 1) MUST BE REJECTED after task advances to revision 2!
    const approver = devices.issueGrant({ label: 'Phone Approver', scope: 'approve', roomIds: [roomId] });
    const liveTeam = store.getTeam(roomId);
    liveTeam.tasks.find((t) => t.id === 'task-appr-1').revision = 2;
    store.teamAction(roomId);

    assert.throws(
      () => devices.submitApproval(store, approver.token, ch1.approvalId, { decision: 'approve' }),
      (e) => e instanceof DeviceAuthError && e.code === 'STALE_REVISION',
    );
    assert.equal(store.getTeam(roomId).tasks.find((t) => t.id === 'task-appr-1').phase, 'approval');

    // 5. Fresh approval at revision 2 succeeds ONCE, and replaying it is rejected as ALREADY_CONSUMED!
    const ch2 = devices.issueApprovalChallenge(store, { roomId, taskId: 'task-appr-1' });
    assert.equal(ch2.expectedRevision, 2);
    const approved = devices.submitApproval(store, approver.token, ch2.approvalId, {
      decision: 'approve',
      expectedRevision: 2,
    });
    assert.equal(approved.ok, true);
    assert.notEqual(store.getTeam(roomId).tasks.find((t) => t.id === 'task-appr-1').phase, 'approval');

    assert.throws(
      () => devices.submitApproval(store, approver.token, ch2.approvalId, { decision: 'approve' }),
      (e) => e instanceof DeviceAuthError && e.code === 'APPROVAL_ALREADY_CONSUMED',
    );

    console.log('PASS  3.4 cross-device read-only, immediate revocation, stale-revision rejection, single-use approval, and no public exposure');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
} finally {
  unregister();
}

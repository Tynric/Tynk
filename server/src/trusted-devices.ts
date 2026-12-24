import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceStore } from './store.js';

export type DeviceGrantScope = 'read_only' | 'approve';

export interface StoredDeviceGrant {
  id: string;
  label: string;
  tokenHash: string;
  scope: DeviceGrantScope;
  roomIds?: string[];
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  lastUsedAt?: number;
}

export interface PublicDeviceGrant {
  id: string;
  label: string;
  scope: DeviceGrantScope;
  roomIds?: string[];
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  lastUsedAt?: number;
  active: boolean;
}

export interface ApprovalChallenge {
  approvalId: string;
  roomId: string;
  taskId: string;
  expectedRevision: number;
  createdAt: number;
  expiresAt: number;
  consumedAt?: number;
  consumedByDeviceId?: string;
  decision?: 'approve' | 'reject';
}

interface TrustedDeviceFile {
  publicExposureEnabled: false;
  grants: StoredDeviceGrant[];
  approvals: ApprovalChallenge[];
}

export class DeviceAuthError extends Error {
  constructor(
    readonly code:
      | 'INVALID_TOKEN'
      | 'DEVICE_REVOKED'
      | 'DEVICE_EXPIRED'
      | 'INSUFFICIENT_SCOPE'
      | 'ROOM_FORBIDDEN'
      | 'APPROVAL_NOT_FOUND'
      | 'APPROVAL_EXPIRED'
      | 'APPROVAL_ALREADY_CONSUMED'
      | 'STALE_REVISION'
      | 'TASK_NOT_WAITING_APPROVAL',
    message: string,
    readonly httpStatus: number,
  ) {
    super(message);
    this.name = 'DeviceAuthError';
  }
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class TrustedDeviceManager {
  private readonly filePath: string;

  constructor(dataDir?: string) {
    const dir = dataDir ?? path.resolve(process.cwd(), '../data');
    this.filePath = path.join(dir, 'trusted-devices.json');
  }

  private read(): TrustedDeviceFile {
    if (!fs.existsSync(this.filePath)) {
      return { publicExposureEnabled: false, grants: [], approvals: [] };
    }
    const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<TrustedDeviceFile>;
    return {
      publicExposureEnabled: false,
      grants: Array.isArray(raw.grants) ? raw.grants : [],
      approvals: Array.isArray(raw.approvals) ? raw.approvals : [],
    };
  }

  private write(data: TrustedDeviceFile) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify({ ...data, publicExposureEnabled: false }, null, 2), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    fs.renameSync(tmp, this.filePath);
  }

  issueGrant(input: {
    label: string;
    scope?: DeviceGrantScope;
    roomIds?: string[];
    expiresInMs?: number;
  }): { grant: PublicDeviceGrant; token: string } {
    const label = input.label.trim().slice(0, 80);
    if (!label) throw new Error('Device label is required');
    const scope: DeviceGrantScope = input.scope === 'approve' ? 'approve' : 'read_only';
    const token = `td_${crypto.randomBytes(24).toString('base64url')}`;
    const now = Date.now();
    const record: StoredDeviceGrant = {
      id: `dev-${crypto.randomUUID().slice(0, 10)}`,
      label,
      tokenHash: hashToken(token),
      scope,
      roomIds: input.roomIds?.length ? Array.from(new Set(input.roomIds)) : undefined,
      createdAt: now,
      expiresAt: input.expiresInMs && input.expiresInMs > 0 ? now + input.expiresInMs : undefined,
    };
    const db = this.read();
    db.grants.push(record);
    this.write(db);
    return { grant: this.toPublic(record, now), token };
  }

  listGrants(): PublicDeviceGrant[] {
    const now = Date.now();
    return this.read().grants.map((g) => this.toPublic(g, now));
  }

  revokeGrant(grantId: string): boolean {
    const db = this.read();
    const found = db.grants.find((g) => g.id === grantId);
    if (!found) return false;
    if (!found.revokedAt) {
      found.revokedAt = Date.now();
      this.write(db);
    }
    return true;
  }

  private toPublic(g: StoredDeviceGrant, now: number): PublicDeviceGrant {
    return {
      id: g.id,
      label: g.label,
      scope: g.scope,
      roomIds: g.roomIds,
      createdAt: g.createdAt,
      expiresAt: g.expiresAt,
      revokedAt: g.revokedAt,
      lastUsedAt: g.lastUsedAt,
      active: !g.revokedAt && (!g.expiresAt || g.expiresAt > now),
    };
  }

  authenticate(rawToken: string | undefined, requiredScope: DeviceGrantScope = 'read_only'): StoredDeviceGrant {
    const token = (rawToken || '').trim();
    if (!token) throw new DeviceAuthError('INVALID_TOKEN', 'Missing trusted device token', 401);
    const digest = hashToken(token);
    const db = this.read();
    const found = db.grants.find((g) => {
      if (g.tokenHash.length !== digest.length) return false;
      return crypto.timingSafeEqual(Buffer.from(g.tokenHash), Buffer.from(digest));
    });
    if (!found) throw new DeviceAuthError('INVALID_TOKEN', 'Invalid trusted device token', 401);
    if (found.revokedAt) {
      throw new DeviceAuthError('DEVICE_REVOKED', 'Device authorization has been revoked', 401);
    }
    const now = Date.now();
    if (found.expiresAt && found.expiresAt <= now) {
      throw new DeviceAuthError('DEVICE_EXPIRED', 'Device authorization has expired', 401);
    }
    if (requiredScope === 'approve' && found.scope !== 'approve') {
      throw new DeviceAuthError(
        'INSUFFICIENT_SCOPE',
        'This trusted device has read-only access and cannot submit approvals',
        403,
      );
    }
    found.lastUsedAt = now;
    this.write(db);
    return found;
  }

  getReadOnlyView(store: WorkspaceStore, rawToken: string | undefined) {
    const device = this.authenticate(rawToken, 'read_only');
    const allowedRooms = device.roomIds ? new Set(device.roomIds) : null;
    const snap = store.getSnapshot();
    const visibleRooms = snap.rooms
      .filter((r) => !allowedRooms || allowedRooms.has(r.id))
      .map((r) => ({
        id: r.id,
        name: r.name,
        group: r.group,
        paused: r.paused,
        mode: r.mode,
        seqCounter: r.seqCounter,
        createdAt: r.createdAt,
      }));
    const visibleRoomIds = new Set(visibleRooms.map((r) => r.id));

    // Strictly public messages only — NEVER expose whispers or whisper descendants!
    const publicMessages = visibleRooms.flatMap((r) =>
      store.listRoomMessages(r.id, { limit: 30 }).map((m) => ({
        id: m.id,
        seq: m.seq,
        roomId: m.roomId,
        senderName: m.senderName,
        senderType: m.senderType,
        content: m.content,
        tags: m.tags,
        createdAt: m.createdAt,
      })),
    );

    const pendingApprovals = (snap.teams ?? [])
      .filter((t) => visibleRoomIds.has(t.id))
      .flatMap((t) =>
        t.tasks
          .filter((task) => task.phase === 'approval')
          .map((task) => ({
            roomId: t.id,
            taskId: task.id,
            title: task.title,
            criteria: task.criteria,
            risk: task.risk,
            revision: task.revision,
          })),
      );

    return {
      readOnly: device.scope === 'read_only',
      publicExposureEnabled: false,
      device: this.toPublic(device, Date.now()),
      rooms: visibleRooms,
      publicMessages,
      pendingApprovals,
    };
  }

  issueApprovalChallenge(
    store: WorkspaceStore,
    input: { roomId: string; taskId: string; ttlMs?: number },
  ): ApprovalChallenge {
    const team = store.getTeam(input.roomId);
    const task = team?.tasks.find((t) => t.id === input.taskId);
    if (!task || task.phase !== 'approval') {
      throw new DeviceAuthError(
        'TASK_NOT_WAITING_APPROVAL',
        'Target task is not currently waiting for approval',
        409,
      );
    }
    const now = Date.now();
    const challenge: ApprovalChallenge = {
      approvalId: `appr-${crypto.randomUUID()}`,
      roomId: input.roomId,
      taskId: input.taskId,
      expectedRevision: task.revision,
      createdAt: now,
      expiresAt: now + (input.ttlMs ?? 15 * 60_000),
    };
    const db = this.read();
    db.approvals.push(challenge);
    this.write(db);
    return challenge;
  }

  submitApproval(
    store: WorkspaceStore,
    rawToken: string | undefined,
    approvalId: string,
    input: { decision: 'approve' | 'reject'; expectedRevision?: number },
  ): { ok: true; approval: ApprovalChallenge } {
    const device = this.authenticate(rawToken, 'approve');
    const db = this.read();
    const challenge = db.approvals.find((a) => a.approvalId === approvalId);
    if (!challenge) {
      throw new DeviceAuthError('APPROVAL_NOT_FOUND', 'Approval challenge not found', 404);
    }
    if (device.roomIds && !device.roomIds.includes(challenge.roomId)) {
      throw new DeviceAuthError('ROOM_FORBIDDEN', 'Device is not authorized for this room', 403);
    }
    if (challenge.consumedAt) {
      throw new DeviceAuthError(
        'APPROVAL_ALREADY_CONSUMED',
        'Single-use approval has already been consumed',
        409,
      );
    }
    const now = Date.now();
    if (challenge.expiresAt <= now) {
      throw new DeviceAuthError('APPROVAL_EXPIRED', 'Approval challenge has expired', 410);
    }

    const team = store.getTeam(challenge.roomId);
    const task = team?.tasks.find((t) => t.id === challenge.taskId);
    if (!task || task.phase !== 'approval') {
      throw new DeviceAuthError(
        'TASK_NOT_WAITING_APPROVAL',
        'Task is no longer awaiting approval',
        409,
      );
    }

    // Old approval MUST NEVER apply to a newer task revision!
    if (
      task.revision !== challenge.expectedRevision ||
      (input.expectedRevision !== undefined && input.expectedRevision !== task.revision)
    ) {
      throw new DeviceAuthError(
        'STALE_REVISION',
        `Stale approval rejected: expected revision ${challenge.expectedRevision}, current revision is ${task.revision}`,
        409,
      );
    }

    // Consume single-use token BEFORE mutating task state so replay is impossible;
    // roll back consumption if teamAction rejects cleanly.
    challenge.consumedAt = now;
    challenge.consumedByDeviceId = device.id;
    challenge.decision = input.decision;
    this.write(db);

    try {
      if (input.decision === 'approve') {
        store.teamAction(challenge.roomId, { op: 'approve', task: challenge.taskId });
      } else {
        store.teamAction(challenge.roomId, { op: 'cancel', task: challenge.taskId });
      }
    } catch (err) {
      delete challenge.consumedAt;
      delete challenge.consumedByDeviceId;
      delete challenge.decision;
      this.write(db);
      throw err;
    }

    return { ok: true, approval: challenge };
  }
}

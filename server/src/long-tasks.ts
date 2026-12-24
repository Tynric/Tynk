import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type LongTaskStatus =
  | 'running'
  | 'paused'
  | 'human_takeover'
  | 'budget_exceeded'
  | 'completed'
  | 'cancelled';

export interface TeamBudgetStep {
  attemptId: string;
  taskId: string;
  seatId: string;
  step: 'execute' | 'review' | 'rework' | 'plan';
}

type StepDecision = 'called' | 'unused';
interface CheckpointInput {
  summary: string;
  artifactRef?: string;
  by: string;
  consumeCall?: boolean;
  isHuman?: boolean;
  stepToken?: string;
  now?: number;
}

export interface LongTaskCheckpoint {
  decision?: StepDecision;
  teamStep?: TeamBudgetStep;
  id: string;
  seq: number;
  summary: string;
  artifactRef?: string;
  by: string;
  createdAt: number;
}

export interface LongTaskRun {
  id: string;
  roomId: string;
  taskId?: string;
  teamScope?: 'task' | 'goal';
  teamSteps?: Record<string, TeamBudgetStep>;
  title: string;
  status: LongTaskStatus;
  maxCalls: number;
  callsUsed: number;
  maxDurationMs: number;
  startedAt: number;
  elapsedMs: number;
  lastResumedAt?: number;
  checkpoints: LongTaskCheckpoint[];
  reservedSteps?: string[];
  reservedAt?: Record<string, number>;
  takeoverBy?: string;
  takeoverNote?: string;
  budgetReason?: string;
  updatedAt: number;
}

export type ExperienceStatus = 'pending_review' | 'approved' | 'revoked';

export interface TeamExperienceEntry {
  id: string;
  roomId: string;
  title: string;
  content: string;
  proposedBy: string;
  sourceTaskId?: string;
  status: ExperienceStatus;
  grantsPermissions: false;
  createdAt: number;
  reviewedAt?: number;
  reviewedBy?: string;
  revokedAt?: number;
  revokeReason?: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS long_task_runs (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  status TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_long_task_runs_room ON long_task_runs(room_id, updated_at);

CREATE TABLE IF NOT EXISTS long_task_step_receipts (
  run_id TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  PRIMARY KEY(run_id, token_hash)
);

CREATE TABLE IF NOT EXISTS team_experiences (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_experiences_room ON team_experiences(room_id, status);
`;

export class LongTaskAndExperienceStore {
  private readonly db: DatabaseSync;

  constructor(dataDir?: string) {
    const dir = dataDir ?? path.resolve(process.cwd(), '../data');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dbPath = path.join(dir, 'tynk-long-tasks.sqlite');
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = FULL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA_SQL);
  }

  close() {
    this.db.close();
  }

  private saveRun(run: LongTaskRun): LongTaskRun {
    this.db
      .prepare('INSERT OR REPLACE INTO long_task_runs (id, room_id, status, updated_at, json) VALUES (?, ?, ?, ?, ?)')
      .run(run.id, run.roomId, run.status, run.updatedAt, JSON.stringify(run));
    return run;
  }

  getLongTask(id: string): LongTaskRun | undefined {
    const row = this.db.prepare('SELECT json FROM long_task_runs WHERE id = ?').get(id) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as LongTaskRun) : undefined;
  }

  listLongTasks(roomId: string): LongTaskRun[] {
    const rows = this.db
      .prepare('SELECT json FROM long_task_runs WHERE room_id = ? ORDER BY updated_at DESC')
      .all(roomId) as Array<{ json: string }>;
    return rows.map((r) => JSON.parse(r.json) as LongTaskRun);
  }

  createLongTask(input: {
    roomId: string;
    taskId?: string;
    teamScope?: 'task' | 'goal';
    title: string;
    maxCalls?: number;
    maxDurationMs?: number;
    now?: number;
  }): LongTaskRun {
    const title = input.title.trim();
    if (!title) throw new Error('Long task title is required');
    if (input.teamScope && !input.taskId) throw new Error('Team budget requires a task');
    const maxCalls = Math.max(1, Math.min(200, Math.floor(input.maxCalls ?? 12)));
    const maxDurationMs = Math.max(1000, Math.min(24 * 3600_000, Math.floor(input.maxDurationMs ?? 30 * 60_000)));
    const now = input.now ?? Date.now();
    const run: LongTaskRun = {
      id: `lt-${crypto.randomUUID().slice(0, 10)}`,
      roomId: input.roomId,
      taskId: input.taskId,
      teamScope: input.teamScope,
      title,
      status: 'running',
      maxCalls,
      callsUsed: 0,
      maxDurationMs,
      startedAt: now,
      elapsedMs: 0,
      lastResumedAt: now,
      checkpoints: [],
      updatedAt: now,
    };
    return this.saveRun(run);
  }

  // Read-only except when the time limit expires between dispatches.
  teamBlockReason(id: string, roomId: string, taskId: string, goal: string, now: number) {
    const run = this.getLongTask(id);
    if (!run?.teamScope || run.roomId !== roomId || run.taskId !== (run.teamScope === 'goal' ? goal : taskId))
      return '限额记录不匹配，请核对工作区和限额库';
    if (run.status === 'human_takeover') return '限额已接管，请在总控核对';
    if (run.status === 'paused') return '限额已暂停';
    if (run.status !== 'running') return '已到限额，请在总控核对';
    if (Object.values(run.teamSteps ?? {}).some(s => s.taskId === taskId)) return '有待核对的调用';
    const elapsed = run.elapsedMs + Math.max(0, now - (run.lastResumedAt ?? now));
    if (elapsed >= run.maxDurationMs) {
      run.status = 'budget_exceeded';
      run.budgetReason = 'time_limit_reached';
      run.elapsedMs = elapsed;
      run.lastResumedAt = undefined;
      run.updatedAt = now;
      this.saveRun(run);
      return '已到限额，请在总控核对';
    }
    if (run.callsUsed + (run.reservedSteps?.length ?? 0) >= run.maxCalls) return '剩余额度已预占';
    return undefined;
  }

  authorizeAutomatedStep(id: string, now = Date.now(), teamStep?: TeamBudgetStep): { run: LongTaskRun; stepToken: string } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const run = this.getLongTask(id);
      if (!run) throw new Error(`Long task not found: ${id}`);
      if (run.status === 'completed' || run.status === 'cancelled') {
        throw new Error(`Long task is already ${run.status}`);
      }
      if (run.status === 'paused') {
        throw new Error('Long task is paused; automated execution is blocked');
      }
      if (run.status === 'human_takeover') {
        throw new Error('Long task is under human takeover; automated agents cannot continue');
      }
      if (run.status === 'budget_exceeded') {
        throw new Error(`Long task exceeded budget (${run.budgetReason}); human intervention required`);
      }
      if (!!run.teamScope !== !!teamStep) throw new Error('Team reservations require the team runner');
      if (teamStep && (Object.values(run.teamSteps ?? {}).some(s => s.taskId === teamStep.taskId) ||
          run.checkpoints.some(cp => cp.teamStep?.attemptId === teamStep.attemptId))) {
        throw new Error('Team attempt already reserved or settled');
      }
      const elapsed = run.elapsedMs + (run.lastResumedAt ? Math.max(0, now - run.lastResumedAt) : 0);
      const reserved = Array.isArray(run.reservedSteps) ? run.reservedSteps : [];
      const effectiveCalls = run.callsUsed + reserved.length;
      if (run.callsUsed >= run.maxCalls) {
        run.elapsedMs = elapsed;
        run.status = 'budget_exceeded';
        run.budgetReason = `call_limit_reached (${run.callsUsed}/${run.maxCalls})`;
        run.lastResumedAt = undefined;
        run.updatedAt = now;
        this.saveRun(run);
        this.db.exec('COMMIT');
        throw new Error(`Long task exceeded budget (${run.budgetReason}); human intervention required`);
      }
      if (effectiveCalls >= run.maxCalls) {
        this.db.exec('ROLLBACK');
        throw new Error(
          `Long task call budget is reserved by in-flight step(s) (${effectiveCalls}/${run.maxCalls})`,
        );
      }
      if (elapsed >= run.maxDurationMs) {
        run.elapsedMs = elapsed;
        run.status = 'budget_exceeded';
        run.budgetReason = `time_limit_reached (${elapsed}ms/${run.maxDurationMs}ms)`;
        run.lastResumedAt = undefined;
        run.updatedAt = now;
        this.saveRun(run);
        this.db.exec('COMMIT');
        throw new Error(`Long task exceeded budget (${run.budgetReason}); human intervention required`);
      }
      const stepToken = `step_${crypto.randomUUID()}`;
      run.reservedSteps = [...reserved, stepToken];
      if (teamStep) run.teamSteps = { ...run.teamSteps, [stepToken]: teamStep };
      run.reservedAt = { ...run.reservedAt, [stepToken]: now };
      run.updatedAt = now;
      this.saveRun(run);
      this.db.exec('COMMIT');
      return { run, stepToken };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Already committed or rolled back above
      }
      throw err;
    }
  }

  recordCheckpoint(id: string, input: CheckpointInput): LongTaskRun {
    return this.commitCheckpoint(id, input).run;
  }

  resolveReservation(id: string, stepToken: string, decision: StepDecision) {
    if (decision !== 'called' && decision !== 'unused') throw new Error('Invalid step decision');
    if (!stepToken) throw new Error('Missing step token');
    return this.commitCheckpoint(id, {
      by: 'Human', isHuman: true, stepToken, consumeCall: decision === 'called',
      summary: decision === 'called' ? 'Confirmed call' : 'Confirmed unused reservation',
    }, decision);
  }

  settleTeamStep(id: string, stepToken: string, attemptId: string) {
    return this.commitCheckpoint(id, {
      stepToken, summary: 'Model response received', by: 'Team runner',
    }, undefined, attemptId);
  }

  commitCheckpoint(id: string, input: CheckpointInput, decision?: StepDecision, attemptId?: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const run = this.getLongTask(id);
      if (!run) throw new Error(`Long task not found: ${id}`);
      const { stepToken } = input;
      const teamStep = stepToken ? run.teamSteps?.[stepToken] : undefined;
      if (run.teamScope && !decision && !attemptId) throw new Error('Only the team runner can settle team steps');
      const consume = decision ? decision === 'called' : !input.isHuman && input.consumeCall !== false;
      const reserved = [...(run.reservedSteps ?? [])];
      let receipt: { tokenHash: string; requestHash: string } | undefined;
      if (stepToken !== undefined) {
        if (!stepToken || (!decision && !consume)) throw new Error('Invalid step token or checkpoint mode');
        const tokenHash = crypto.createHash('sha256').update(stepToken).digest('hex');
        const requestHash = crypto.createHash('sha256')
          .update(JSON.stringify([decision ?? attemptId ?? 'checkpoint', input.by, input.summary, input.artifactRef ?? null]))
          .digest('hex');
        // A retry can arrive after pause, completion or the last budget slot was used.
        const prior = this.db.prepare(
          'SELECT request_hash, checkpoint_id FROM long_task_step_receipts WHERE run_id = ? AND token_hash = ?',
        ).get(id, tokenHash);
        if (prior) {
          if (prior.request_hash !== requestHash) throw new Error('Step already settled with different input');
          this.db.exec('COMMIT');
          return { run, checkpointId: String(prior.checkpoint_id), replayed: true };
        }
        const index = reserved.indexOf(stepToken);
        if (index < 0) throw new Error('Unknown or expired step token');
        if (attemptId && teamStep?.attemptId !== attemptId) throw new Error('Mismatched team attempt');
        reserved.splice(index, 1);
        if (run.teamSteps) delete run.teamSteps[stepToken];
        if (run.reservedAt) delete run.reservedAt[stepToken];
        run.reservedSteps = reserved.length ? reserved : undefined;
        receipt = { tokenHash, requestHash };
      } else if (consume && reserved.length) {
        // Older callers can still log unreserved work, but may not settle another worker's slot.
        throw new Error('Pass the stepToken returned by authorize-step');
      }

      if (run.status === 'completed' || run.status === 'cancelled') {
        throw new Error(`Long task is already ${run.status}`);
      }
      if (decision && run.status !== 'human_takeover') throw new Error('Take over the task before resolving a step');
      if (!input.isHuman && !attemptId && run.status === 'paused') {
        throw new Error('Long task is paused; automated checkpoints are blocked');
      }
      if (!input.isHuman && !attemptId && run.status === 'human_takeover') {
        throw new Error('Long task is under human takeover; automated agents cannot continue');
      }
      if (!input.isHuman && run.status === 'budget_exceeded' && !receipt) {
        throw new Error(`Long task exceeded budget (${run.budgetReason}); human intervention required`);
      }

      const now = input.now ?? Date.now();
      if (run.status === 'running' && run.lastResumedAt) {
        run.elapsedMs += Math.max(0, now - run.lastResumedAt);
        run.lastResumedAt = now;
      }
      if (consume) {
        if (run.callsUsed >= run.maxCalls) throw new Error('Long task exceeded call budget');
        run.callsUsed += 1;
      }

      const checkpoint: LongTaskCheckpoint = {
        id: `cp-${crypto.randomUUID()}`,
        decision,
        teamStep,
        seq: run.checkpoints.length + 1,
        summary: input.summary.trim().slice(0, 1200),
        artifactRef: input.artifactRef?.trim() || undefined,
        by: input.by.trim() || 'System',
        createdAt: now,
      };
      run.checkpoints.push(checkpoint);

      // A response already in flight still counts after pause or takeover, without resuming.
      if (!input.isHuman && run.status === 'running') {
        if (run.callsUsed >= run.maxCalls) {
          run.status = 'budget_exceeded';
          run.budgetReason = `call_limit_reached (${run.callsUsed}/${run.maxCalls})`;
          run.lastResumedAt = undefined;
        } else if (run.elapsedMs >= run.maxDurationMs) {
          run.status = 'budget_exceeded';
          run.budgetReason = `time_limit_reached (${run.elapsedMs}ms/${run.maxDurationMs}ms)`;
          run.lastResumedAt = undefined;
        }
      }

      run.updatedAt = now;
      this.saveRun(run);
      if (receipt) {
        this.db.prepare(
          'INSERT INTO long_task_step_receipts (run_id, token_hash, request_hash, checkpoint_id) VALUES (?, ?, ?, ?)',
        ).run(id, receipt.tokenHash, receipt.requestHash, checkpoint.id);
      }
      this.db.exec('COMMIT');
      return { run, checkpointId: checkpoint.id, replayed: false };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Already committed or rolled back
      }
      throw err;
    }
  }

  pauseLongTask(id: string, now = Date.now()): LongTaskRun {
    const run = this.getLongTask(id);
    if (!run) throw new Error(`Long task not found: ${id}`);
    if (run.status === 'running' && run.lastResumedAt) {
      run.elapsedMs += Math.max(0, now - run.lastResumedAt);
      run.lastResumedAt = undefined;
    }
    if (run.status !== 'completed' && run.status !== 'cancelled' && run.status !== 'human_takeover') {
      run.status = 'paused';
    }
    run.updatedAt = now;
    return this.saveRun(run);
  }

  resumeLongTask(id: string, options?: { newMaxCalls?: number; newMaxDurationMs?: number; now?: number }): LongTaskRun {
    const run = this.getLongTask(id);
    if (!run) throw new Error(`Long task not found: ${id}`);
    if (run.status === 'completed' || run.status === 'cancelled') {
      throw new Error(`Cannot resume terminal long task (${run.status})`);
    }
    if ((run.status === 'human_takeover' || run.teamScope) && run.reservedSteps?.length) {
      throw new Error('Resolve outstanding reservations before resuming');
    }
    if (run.status === 'running') return run;
    if (options?.newMaxCalls && options.newMaxCalls > run.maxCalls) {
      run.maxCalls = options.newMaxCalls;
    }
    if (options?.newMaxDurationMs && options.newMaxDurationMs > run.maxDurationMs) {
      run.maxDurationMs = options.newMaxDurationMs;
    }
    if (run.callsUsed >= run.maxCalls || run.elapsedMs >= run.maxDurationMs) {
      throw new Error('Raise call/time budget limits before resuming a budget-exceeded long task');
    }
    const now = options?.now ?? Date.now();
    run.status = 'running';
    run.budgetReason = undefined;
    run.lastResumedAt = now;
    run.updatedAt = now;
    return this.saveRun(run);
  }

  takeoverLongTask(id: string, input: { by: string; note?: string; now?: number }): LongTaskRun {
    const run = this.getLongTask(id);
    if (!run) throw new Error(`Long task not found: ${id}`);
    if (run.status === 'completed' || run.status === 'cancelled') {
      throw new Error(`Cannot take over terminal long task (${run.status})`);
    }
    const now = input.now ?? Date.now();
    if (run.status === 'running' && run.lastResumedAt) {
      run.elapsedMs += Math.max(0, now - run.lastResumedAt);
      run.lastResumedAt = undefined;
    }
    run.status = 'human_takeover';
    run.takeoverBy = input.by.trim() || 'Human';
    run.takeoverNote = input.note?.trim() || undefined;
    run.updatedAt = now;
    return this.saveRun(run);
  }

  completeLongTask(id: string, summary?: string, by = 'Human', now = Date.now()): LongTaskRun {
    const run = this.getLongTask(id);
    if (!run) throw new Error(`Long task not found: ${id}`);
    if (run.reservedSteps?.length) throw new Error('Resolve outstanding reservations before completing');
    if (run.status === 'running' && run.lastResumedAt) {
      run.elapsedMs += Math.max(0, now - run.lastResumedAt);
      run.lastResumedAt = undefined;
    }
    if (summary?.trim()) {
      run.checkpoints.push({
        id: `cp-${crypto.randomUUID().slice(0, 8)}`,
        seq: run.checkpoints.length + 1,
        summary: summary.trim().slice(0, 1200),
        by,
        createdAt: now,
      });
    }
    run.status = 'completed';
    run.updatedAt = now;
    return this.saveRun(run);
  }

  // ---- Moderated Team Experiences (never auto-applied, never expands permissions) ----
  private saveExperience(exp: TeamExperienceEntry): TeamExperienceEntry {
    const safe: TeamExperienceEntry = { ...exp, grantsPermissions: false };
    this.db
      .prepare('INSERT OR REPLACE INTO team_experiences (id, room_id, status, created_at, json) VALUES (?, ?, ?, ?, ?)')
      .run(safe.id, safe.roomId, safe.status, safe.createdAt, JSON.stringify(safe));
    return safe;
  }

  proposeExperience(input: {
    roomId: string;
    title: string;
    content: string;
    proposedBy: string;
    sourceTaskId?: string;
  }): TeamExperienceEntry {
    const title = input.title.trim().slice(0, 120);
    const content = input.content.trim().slice(0, 2400);
    if (!title || !content) throw new Error('Experience title and content are required');
    const now = Date.now();
    // Always enters pending_review first; requires explicit human approval before active use.
    return this.saveExperience({
      id: `exp-${crypto.randomUUID().slice(0, 10)}`,
      roomId: input.roomId,
      title,
      content,
      proposedBy: input.proposedBy.trim() || 'Agent',
      sourceTaskId: input.sourceTaskId,
      status: 'pending_review',
      grantsPermissions: false,
      createdAt: now,
    });
  }

  getExperience(id: string): TeamExperienceEntry | undefined {
    const row = this.db.prepare('SELECT json FROM team_experiences WHERE id = ?').get(id) as
      | { json: string }
      | undefined;
    return row ? (JSON.parse(row.json) as TeamExperienceEntry) : undefined;
  }

  listExperiences(roomId: string, options?: { approvedOnly?: boolean }): TeamExperienceEntry[] {
    const rows = options?.approvedOnly
      ? (this.db
          .prepare("SELECT json FROM team_experiences WHERE room_id = ? AND status = 'approved' ORDER BY created_at DESC")
          .all(roomId) as Array<{ json: string }>)
      : (this.db
          .prepare('SELECT json FROM team_experiences WHERE room_id = ? ORDER BY created_at DESC')
          .all(roomId) as Array<{ json: string }>);
    return rows.map((r) => JSON.parse(r.json) as TeamExperienceEntry);
  }

  approveExperience(id: string, reviewer = 'Human'): TeamExperienceEntry {
    const exp = this.getExperience(id);
    if (!exp) throw new Error(`Experience not found: ${id}`);
    const now = Date.now();
    exp.status = 'approved';
    exp.reviewedAt = now;
    exp.reviewedBy = reviewer;
    exp.revokedAt = undefined;
    exp.revokeReason = undefined;
    exp.grantsPermissions = false;
    return this.saveExperience(exp);
  }

  revokeExperience(id: string, reviewer = 'Human', reason?: string): TeamExperienceEntry {
    const exp = this.getExperience(id);
    if (!exp) throw new Error(`Experience not found: ${id}`);
    const now = Date.now();
    exp.status = 'revoked';
    exp.reviewedBy = reviewer;
    exp.revokedAt = now;
    exp.revokeReason = reason?.trim() || undefined;
    exp.grantsPermissions = false;
    return this.saveExperience(exp);
  }

  deleteExperience(id: string): boolean {
    const res = this.db.prepare('DELETE FROM team_experiences WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }
}

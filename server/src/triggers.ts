import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { WorkspaceStore } from './store.js';
import type { TeamBudgets } from './team-budgets.js';

export type TriggerKind = 'webhook' | 'schedule';
export type TriggerActionMode = 'message' | 'team_goal';

export interface AutomationTrigger {
  id: string;
  roomId: string;
  name: string;
  kind: TriggerKind;
  actionMode: TriggerActionMode;
  enabled: boolean;
  allowWebhookExecution?: boolean;
  targetAgent?: string;
  promptTemplate: string;
  intervalMinutes?: number;
  maxCalls?: number;
  secret?: string;
  createdAt: number;
  updatedAt: number;
  lastFiredAt?: number;
  fireCount: number;
  lastError?: string;
}

export type PublicAutomationTrigger = Omit<AutomationTrigger, 'secret'> & {
  hasSecret: boolean;
};

function sanitizePublic(t: AutomationTrigger): PublicAutomationTrigger {
  const { secret, ...rest } = t;
  return { ...rest, hasSecret: Boolean(secret) };
}

function summarizeWebhookPayload(payload: unknown): string {
  if (!payload || typeof payload !== 'object') {
    return typeof payload === 'string' ? payload.slice(0, 600) : '';
  }
  const obj = payload as Record<string, any>;
  // GitHub PR / Issue
  if (obj.pull_request?.title) {
    return `GitHub PR #${obj.pull_request.number ?? ''} (${obj.action ?? 'event'}): ${obj.pull_request.title}${obj.pull_request.html_url ? ` · ${obj.pull_request.html_url}` : ''}`;
  }
  if (obj.issue?.title) {
    return `GitHub Issue #${obj.issue.number ?? ''} (${obj.action ?? 'event'}): ${obj.issue.title}${obj.issue.html_url ? ` · ${obj.issue.html_url}` : ''}`;
  }
  // Linear webhook
  if (obj.type && obj.data?.title) {
    return `Linear ${obj.type} (${obj.action ?? 'event'}): ${obj.data.identifier ? `[${obj.data.identifier}] ` : ''}${obj.data.title}`;
  }
  if (typeof obj.summary === 'string' && obj.summary.trim()) {
    return obj.summary.trim().slice(0, 600);
  }
  if (typeof obj.text === 'string' && obj.text.trim()) {
    return obj.text.trim().slice(0, 600);
  }
  try {
    return JSON.stringify(payload).slice(0, 600);
  } catch {
    return '';
  }
}

export class TriggerManager {
  private readonly filePath: string;
  private triggers = new Map<string, AutomationTrigger>();
  private timers = new Map<string, ReturnType<typeof setInterval>>();

  constructor(
    dataDir: string,
    private readonly store: WorkspaceStore,
    private readonly teamBudgets?: TeamBudgets,
  ) {
    this.filePath = path.join(dataDir, 'tynk-triggers.json');
    this.load();
    this.syncTimers();
  }

  private load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(raw)) {
        for (const item of raw) {
          if (item && typeof item.id === 'string' && typeof item.roomId === 'string') {
            this.triggers.set(item.id, item as AutomationTrigger);
          }
        }
      }
    } catch {
      // Ignore corrupt trigger file; start empty
    }
  }

  private persist() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(this.triggers.values()), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  private syncTimers() {
    for (const [id, timer] of this.timers) {
      const t = this.triggers.get(id);
      if (!t || !t.enabled || t.kind !== 'schedule' || !t.intervalMinutes) {
        clearInterval(timer);
        this.timers.delete(id);
      }
    }
    for (const t of this.triggers.values()) {
      if (t.enabled && t.kind === 'schedule' && t.intervalMinutes && !this.timers.has(t.id)) {
        const ms = Math.max(1, Math.min(10080, t.intervalMinutes)) * 60_000;
        const timer = setInterval(() => {
          try {
            this.fireTrigger(t.id, { source: 'schedule' });
          } catch {
            // Error is recorded on trigger
          }
        }, ms);
        timer.unref?.();
        this.timers.set(t.id, timer);
      }
    }
  }

  listRoomTriggers(roomId: string): PublicAutomationTrigger[] {
    return Array.from(this.triggers.values())
      .filter((t) => t.roomId === roomId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(sanitizePublic);
  }

  createTrigger(input: {
    roomId: string;
    name: string;
    kind: TriggerKind;
    actionMode?: TriggerActionMode;
    targetAgent?: string;
    promptTemplate: string;
    intervalMinutes?: number;
    maxCalls?: number;
    allowWebhookExecution?: boolean;
    enabled?: boolean;
  }): { trigger: PublicAutomationTrigger; secret?: string } {
    const room = this.store.getRoom(input.roomId);
    if (!room) throw new Error('Room not found');
    const name = input.name.trim();
    const promptTemplate = input.promptTemplate.trim();
    if (!name || name.length > 80) throw new Error('Trigger name must be 1–80 characters');
    if (!promptTemplate || promptTemplate.length > 2000) throw new Error('Prompt template must be 1–2000 characters');
    if (input.kind === 'schedule') {
      if (!input.intervalMinutes || input.intervalMinutes < 1 || input.intervalMinutes > 10080) {
        throw new Error('Schedule intervalMinutes must be between 1 and 10080');
      }
    }
    const now = Date.now();
    const secret = input.kind === 'webhook' ? randomBytes(24).toString('hex') : undefined;
    const record: AutomationTrigger = {
      id: `trg_${randomUUID().slice(0, 12)}`,
      roomId: input.roomId,
      name,
      kind: input.kind,
      actionMode: input.actionMode === 'team_goal' ? 'team_goal' : 'message',
      allowWebhookExecution: input.kind === 'webhook' && input.allowWebhookExecution === true,
      enabled: input.enabled !== false,
      targetAgent: input.targetAgent?.trim() || undefined,
      promptTemplate,
      intervalMinutes: input.kind === 'schedule' ? Math.round(input.intervalMinutes!) : undefined,
      maxCalls: typeof input.maxCalls === 'number' && input.maxCalls > 0 ? Math.min(100, Math.round(input.maxCalls)) : undefined,
      secret,
      createdAt: now,
      updatedAt: now,
      fireCount: 0,
    };
    this.triggers.set(record.id, record);
    this.persist();
    this.syncTimers();
    return { trigger: sanitizePublic(record), secret };
  }

  updateTrigger(
    id: string,
    patch: {
      name?: string;
      allowWebhookExecution?: boolean;
      enabled?: boolean;
      targetAgent?: string | null;
      promptTemplate?: string;
      intervalMinutes?: number;
      maxCalls?: number | null;
    },
  ): PublicAutomationTrigger {
    const previous = this.triggers.get(id);
    if (!previous) throw new Error('Trigger not found');
    const existing = { ...previous };
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (!name || name.length > 80) throw new Error('Invalid trigger name');
      existing.name = name;
    }
    if (patch.allowWebhookExecution !== undefined && existing.kind === 'webhook')
      existing.allowWebhookExecution = patch.allowWebhookExecution === true;
    if (patch.enabled !== undefined) existing.enabled = Boolean(patch.enabled);
    if (patch.targetAgent !== undefined) existing.targetAgent = patch.targetAgent?.trim() || undefined;
    if (patch.promptTemplate !== undefined) {
      const tpl = patch.promptTemplate.trim();
      if (!tpl || tpl.length > 2000) throw new Error('Invalid prompt template');
      existing.promptTemplate = tpl;
    }
    if (patch.intervalMinutes !== undefined && existing.kind === 'schedule') {
      if (patch.intervalMinutes < 1 || patch.intervalMinutes > 10080) {
        throw new Error('Schedule intervalMinutes must be between 1 and 10080');
      }
      existing.intervalMinutes = Math.round(patch.intervalMinutes);
      const oldTimer = this.timers.get(id);
      if (oldTimer) {
        clearInterval(oldTimer);
        this.timers.delete(id);
      }
    }
    if (patch.maxCalls !== undefined) {
      existing.maxCalls = patch.maxCalls && patch.maxCalls > 0 ? Math.min(100, Math.round(patch.maxCalls)) : undefined;
    }
    existing.updatedAt = Date.now();
    this.triggers.set(id, existing);
    try {
      this.persist();
    } catch (err) {
      this.triggers.set(id, previous);
      this.syncTimers();
      throw err;
    }
    this.syncTimers();
    return sanitizePublic(existing);
  }

  deleteTrigger(id: string): boolean {
    const existed = this.triggers.delete(id);
    const timer = this.timers.get(id);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(id);
    }
    if (existed) this.persist();
    return existed;
  }

  verifyWebhookSecret(id: string, providedSecret: string): boolean {
    const t = this.triggers.get(id);
    if (!t || t.kind !== 'webhook' || !t.secret || !providedSecret) return false;
    const a = Buffer.from(t.secret, 'utf8');
    const b = Buffer.from(providedSecret, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  canExecute(roomId: string, event: {id: string; source: string; execute: boolean; target?: string}) {
    const t = this.triggers.get(event.id);
    return !!(event.execute && t && t.roomId === roomId && t.targetAgent === event.target &&
      (t.enabled || event.source === 'manual') && (t.kind === 'schedule' || t.allowWebhookExecution === true));
  }

  fireTrigger(
    id: string,
    opts?: { source?: 'webhook' | 'schedule' | 'manual'; payload?: unknown },
  ): { ok: true; trigger: PublicAutomationTrigger; messageId?: string; budgetRunId?: string } {
    const t = this.triggers.get(id);
    if (!t) throw new Error('Trigger not found');
    if (!t.enabled && opts?.source !== 'manual') {
      throw new Error('Trigger is disabled');
    }
    const room = this.store.getRoom(t.roomId);
    if (!room) throw new Error('Target room no longer exists');
    if (room.thread?.waiting || room.thread?.finishedAt || room.thread?.pausedByParent) throw Error('分支未开放');
    if (room.paused) {
      t.lastError = 'Skipped: room is paused';
      t.updatedAt = Date.now();
      this.persist();
      throw new Error('Target room is paused');
    }

    const source = opts?.source ?? t.kind;
    if (source !== 'manual' && source !== t.kind) throw Error('触发来源不匹配');
    const execute = t.kind === 'schedule' || t.allowWebhookExecution === true;
    const payloadSummary = opts?.payload !== undefined ? summarizeWebhookPayload(opts.payload).slice(0, 600) : '';
    const rendered = t.promptTemplate.includes('{{payload}}')
      ? t.promptTemplate.replace(/\{\{payload\}\}/g, () => payloadSummary || '(empty payload)')
      : payloadSummary
        ? `${t.promptTemplate}\n\n[Event payload]\n${payloadSummary}`
        : t.promptTemplate;

    const mentionPrefix = t.targetAgent ? `@${t.targetAgent} ` : '';
    const finalText = `${mentionPrefix}[Trigger: ${t.name}] ${rendered}`.trim();

    let messageId: string | undefined;
    let budgetRunId: string | undefined;

    try {
      if (execute && t.actionMode === 'team_goal') {
        if (!this.teamBudgets || !t.maxCalls) throw Error('团队目标需要有效的调用预算');
        const run = this.teamBudgets.create(
          {
            teamScope: 'goal',
            roomId: t.roomId,
            title: `[Trigger] ${t.name}`,
            maxCalls: t.maxCalls,
          },
          finalText,
        );
        budgetRunId = run.id;
      } else {
        const msg = this.store.sendMessage({
          roomId: t.roomId,
          senderName: 'Tynk',
          senderType: 'system',
          automation: { id: t.id, source, execute, target: t.targetAgent },
          content: finalText,
          messageType: 'system',
        });
        messageId = msg.id;
      }
      t.lastFiredAt = Date.now();
      t.fireCount += 1;
      t.lastError = undefined;
      t.updatedAt = t.lastFiredAt;
      this.persist();
      return { ok: true, trigger: sanitizePublic(t), messageId, budgetRunId };
    } catch (err) {
      t.lastError = err instanceof Error ? err.message : String(err);
      t.updatedAt = Date.now();
      this.persist();
      throw err;
    }
  }

  close() {
    for (const timer of this.timers.values()) clearInterval(timer);
    this.timers.clear();
  }
}

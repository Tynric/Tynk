import type { Room, AgentSeat } from '../types';
import type { LiveClientQuota } from '../store';
export function quotaFor(a: AgentSeat, usage: Record<string, LiveClientQuota>): LiveClientQuota | undefined {
  if (a.clientType !== 'muse') return usage[a.clientType];
  if (a.providerId && usage['muse-cloud:' + a.providerId]) {
    return usage['muse-cloud:' + a.providerId];
  }
  const linked = usage['muse:' + a.museQuotaId];
  return linked?.source === 'muse-local' ? usage.muse : linked;
}
export function remaining(a: AgentSeat, usage: Record<string, LiveClientQuota>) {
  const quota = quotaFor(a, usage);
  const windows = quota?.windows?.map((w) => w.remainingPercent).filter(Number.isFinite);
  if (a.clientType === 'muse') {
    // Independent pools have no shared percentage. Do not mark a member exhausted based on either pool alone.
    if (quota?.manualSnapshot || !quota?.synced || windows?.length !== 1) return undefined;
    if (quota.balance?.weeklyUsedPercent != null && quota.balance?.remainingTokens != null) return undefined;
    return windows[0];
  }
  return a.manualRemainingPct ?? (windows?.length ? Math.min(...windows) : undefined);
}
export const memberKey = (a: AgentSeat) => JSON.stringify([a.name.toLowerCase(), a.clientType]);
export function metrics(rooms: Room[], agents: AgentSeat[]) {
  const totals = new Map<
    string,
    {
      name: string;
      client: string;
      success: number;
      done: number;
      submitted: number;
      ms: number;
      reviewed: number;
      first: number;
      rework: number;
      interrupted: number;
      code: number;
    }
  >();
  const seats = new Map(agents.map((a) => [a.id, a]));
  const row = (id: string) => {
    const member = seats.get(id);
    if (!member) return;
    const key = memberKey(member);
    if (!totals.has(key))
      totals.set(key, {
        name: member.name,
        client: member.clientType,
        success: 0,
        done: 0,
        submitted: 0,
        ms: 0,
        reviewed: 0,
        first: 0,
        rework: 0,
        interrupted: 0,
        code: 0,
      });
    return totals.get(key)!;
  };
  for (const { team } of rooms) {
    if (!team?.tasks || !team.runs) continue;
    const tasks = new Map(team.tasks.map((t) => [t.id, t]));
    for (const run of team.runs) {
      const t = tasks.get(run.task);
      if (
        !t ||
        !run.ended ||
        run.step !== 'execute' ||
        t.kind === 'plan' ||
        t.phase === 'cancelled' ||
        run.reason === 'cancelled'
      )
        continue;
      const r = row(run.member);
      if (!r) continue;
      r.done++;
      r.ms += Math.max(0, run.ended - run.started);
      if (run.reason === 'submitted') r.submitted++;
      if (run.reason === 'interrupted') r.interrupted++;
    }
    for (const t of team.tasks) {
      if (t.kind === 'plan' || t.phase === 'cancelled') continue;
      if (t.worker && t.phase === 'done') {
        const r = row(t.worker);
        if (!r) continue;
        r.success++;
        if (t.kind === 'code') r.code++;
      }
      // Reviews belong to the executor of that attempt, even after reassignment.
      if (!t.reviews?.length) continue;
      const attempts = team.runs.filter(
        (r) => r.task === t.id && r.step === 'execute' && r.reason === 'submitted',
      );
      const versions = new Set(t.reviews.map((r) => r.version));
      for (const v of versions) {
        const submitted = attempts.find((r) => r.revision + 1 === v);
        const r = submitted && row(submitted.member);
        if (!r) continue;
        const failed = t.reviews.some((x) => x.version === v && !x.pass);
        if (failed) r.rework++;
        if (v === t.reviews[0].version && (failed || ['integrate', 'done'].includes(t.phase))) {
          r.reviewed++;
          if (!failed) r.first++;
        }
      }
    }
  }
  return totals;
}

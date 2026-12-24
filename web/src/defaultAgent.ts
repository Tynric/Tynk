import type { AgentSeat, ClientType } from './types';

export interface RosterEmployee {
  key: string;
  name: string;
  clientType: ClientType;
  online: boolean;
  working: boolean;
  sampleAgent: AgentSeat;
}

export function employeeKeyOf(agent: Pick<AgentSeat, 'clientType' | 'name'>): string {
  return `${agent.clientType}:${agent.name.toLowerCase()}`;
}

export function buildSortedEmployeeRoster(agents: AgentSeat[]): RosterEmployee[] {
  const map = new Map<string, RosterEmployee>();
  for (const a of agents) {
    if (a.clientType === 'simulator') continue;
    const key = employeeKeyOf(a);
    const online = !a.muted && (a.status === 'online' || a.status === 'waiting' || a.status === 'working');
    const working = !a.muted && a.status === 'working';
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        key,
        name: a.name,
        clientType: a.clientType,
        online,
        working,
        sampleAgent: a,
      });
    } else {
      if (online) existing.online = true;
      if (working) existing.working = true;
      if (a.lastSeenAt > existing.sampleAgent.lastSeenAt) {
        existing.sampleAgent = a;
      }
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name),
  );
}

export function resolveDefaultNewChatAgent(
  agents: AgentSeat[],
  defaultAgentKey?: string,
): RosterEmployee | null {
  const roster = buildSortedEmployeeRoster(agents);
  if (roster.length === 0) return null;
  if (defaultAgentKey) {
    const matched = roster.find((e) => e.key === defaultAgentKey);
    if (matched) return matched;
  }
  return roster[0];
}

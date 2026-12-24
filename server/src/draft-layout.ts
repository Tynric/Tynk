import { z } from 'zod';
import type { AgentSeat } from './types.js';

const name = z.string().trim().min(1).max(120);
export const draftLayout = z.object({
  mode: z.enum(['manual', 'roundtable', 'orchestrated', 'pipeline', 'hierarchy']),
  leadName: name,
  members: z
    .array(z.object({ id: z.string().min(1), name, reportsTo: name.optional() }))
    .min(1)
    .max(40),
});

export function layoutSeats(layout: z.infer<typeof draftLayout>, available: AgentSeat[]) {
  const { members, leadName, mode } = layout;
  const unique = new Set(members.map((m) => m.name.toLowerCase()));
  if (unique.size !== members.length || unique.has('human') || unique.has('system'))
    throw Error('请选择名称不同的成员，不能使用 Human 或 System。');
  const byName = new Map(members.map((m) => [m.name, m]));
  if (!byName.has(leadName)) throw Error('请从所选成员中指定负责人。');
  return members.map((m) => {
    const seat = available.find((a) => a.id === m.id && a.name === m.name);
    if (!seat || seat.clientType === 'simulator') throw Error('成员已变化，请重新选择。');
    const reportsTo = mode === 'hierarchy' ? m.reportsTo : undefined;
    if (mode === 'hierarchy') {
      if (m.name === leadName && reportsTo !== 'Human') throw Error('负责人应直接向你汇报。');
      const path = new Set<string>();
      let current = m.name;
      while (current !== 'Human') {
        if (path.has(current)) throw Error('上下级关系不能形成循环。');
        path.add(current);
        const next = byName.get(current)?.reportsTo;
        if (!next) throw Error('请为每位成员指定有效的上级。');
        current = next;
      }
    }
    return { ...seat, reportsTo };
  });
}

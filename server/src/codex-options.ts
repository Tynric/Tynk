import type { Room } from './types.js';

export function codexOptions(room: Room) {
  const args: string[] = [];
  if (room.codexFast) args.push('-c', 'service_tier="fast"');
  if (room.codexEffort && ['low', 'medium', 'high', 'xhigh'].includes(room.codexEffort))
    args.push('-c', 'model_reasoning_effort=' + JSON.stringify(room.codexEffort));
  return args;
}

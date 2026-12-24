import type { Room } from './types.js';

export function leadAccountabilityGuidance(room: Room | undefined, agentName: string): string | undefined {
  if (room?.mode === 'roundtable' || room?.mode === 'manual' || room?.mode === 'pipeline') return;
  if (room?.mode === 'hierarchy' && room.leadAccountability !== false) return '按组织架构分工。向自己的直属上级汇报进度、交付证据和阻塞点，直属上级是用户时直接向用户汇报。';
  const lead = room?.leadName?.trim();
  if (!room || !lead || lead.toLowerCase() === 'human' || room.leadAccountability === false) return undefined;
  if (lead.toLowerCase() === agentName.toLowerCase()) {
    return [
      '你是本项目的结果负责人。接到明确目标后，定验收标准、安排执行人和独立验收人。',
      '派单后仍由你跟进。消息已送达不等于已接单；查看任务卡，确认有人接单，并指定接下来由谁做什么。遇到离线或超期，决定改派、调整期限，或向人说明阻塞。',
      '交付后按标准核对产物和验证证据，安排验收或返工。最后回群向人报告结果、证据和未解决的问题。涉及方向取舍或额外权限时请人拍板。',
      '尊重暂停和轮次上限。普通问候直接简短回答；只有有真实工作可推进时才派单，不为保持活跃而互相催促。',
    ].join('\n');
  }
  return `${lead} 对项目最终结果负责。你接单后更新任务状态，交付时附产物位置和验证结果。有下一位时写明由谁接、需要做什么；没明确下一位就回报给包工头。遇到阻塞及时说明所需决定。`;
}

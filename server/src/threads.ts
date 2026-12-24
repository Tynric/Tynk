import { draftLayout } from './draft-layout.js';
import { z } from 'zod';
import type { ChatMessage } from './types.js';

export const threadArgs = {
  op: z.enum(['list', 'create', 'invite', 'complete', 'reopen', 'promote']),
  kind: z.enum(['thread', 'project']).optional(),
  name: z.string().trim().min(1).max(80).optional(),
  members: z.array(z.string().trim().min(1).max(120)).max(40).optional(),
  goal: z.string().trim().max(4000).optional(),
  sourceId: z.string().max(128).optional(),
  dependsOn: z.array(z.string().min(1)).max(12).optional(),
  summary: z.string().trim().max(3000).optional(),
  requestId: z.string().min(1).max(100).optional(),
};
const seatName = z.string().trim().min(1).max(120);
// Swarm assignments are a desktop action. Keep them out of the MCP tool schema.
export const threadCommand = z.object({
  ...threadArgs,
  layout: draftLayout.optional(),
  maxRuns: z.number().int().min(1).max(500).optional(),
  swarm: z
    .object({
      executor: seatName,
      reviewer: seatName,
      alternate: seatName.optional(),
    })
    .optional(),
});
export const threadTool = {
  ...threadArgs,
  op: z.enum(['list', 'create', 'invite']),
  kind: z.literal('thread').optional(),
  agentName: z.string().trim().min(1),
  roomId: z.string().min(1),
};
export const threadGuide =
  '在本人参与的项目里用 list 查看公开决策和分支。需要独立并行推进时 create 工作线程，带唯一 requestId、name、members（项目成员名）、goal（可选，启动分工）和 dependsOn（可选，同级线程 ID）。在子线程用 invite 邀请上级成员。返回的 roomId 用于 check_inbox 和 team_action。已验收的团队目标会自动汇总，勿重复派发。';

// Replies may indirectly quote a private message. Unknown ancestors are private by default.
export function publicContext(messages: ChatMessage[]) {
  const visible = new Set<string>();
  return messages.filter((m) => {
    if (m.whisperTo || (m.replyTo && !visible.has(m.replyTo.id))) return false;
    visible.add(m.id);
    return !m.workflowReceipt && m.senderType !== 'system';
  });
}

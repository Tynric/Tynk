import { z } from 'zod';
import type { MessageTag, PermissionLevel, StructuredPayload } from './types.js';

export const PROJECT_STATUS_DOC_TITLE = '项目状态.md';

export const PROJECT_STATUS_REQUIRED_SECTIONS = [
  '当前目标',
  '已完成',
  '进行中',
  '下一步',
  '阻塞点',
] as const;

export function createDefaultProjectStatusDoc(roomName: string, goal?: string): string {
  return [
    `## 当前目标`,
    `- ${goal?.trim() || `推进「${roomName}」的核心交付目标`}`,
    '',
    `## 已完成`,
    `- （暂无，完成任务后请附产物名或文件路径）`,
    '',
    `## 进行中`,
    `- （暂无，认领任务后请写明负责人）`,
    '',
    `## 下一步`,
    `- 明确首轮分工并启动执行`,
    '',
    `## 阻塞点`,
    `- 无`,
  ].join('\n');
}

export function validateProjectStatusDoc(content: string): { ok: true } | { ok: false; missing: string[]; error: string } {
  const missing: string[] = [];
  for (const section of PROJECT_STATUS_REQUIRED_SECTIONS) {
    const regex = new RegExp(`^#{1,4}\\s*.*${section}`, 'm');
    if (!regex.test(content)) {
      missing.push(section);
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      error: `PROJECT_STATUS_FORMAT_ERROR: 「${PROJECT_STATUS_DOC_TITLE}」必须保留固定 5 个模板段落（当前目标 / 已完成 / 进行中 / 下一步 / 阻塞点），缺少：${missing.join('、')}`,
    };
  }
  return { ok: true };
}

// ---- Structured Payload Schemas (4 fixed templates) ----

const HandoffPayloadSchema = z.object({
  kind: z.literal('handoff'),
  taskId: z.string().min(1, 'taskId（任务号）不能为空'),
  changedFiles: z.array(z.string().min(1)).describe('改动文件清单'),
  artifactRefs: z.array(z.string().min(1)).optional().default([]),
  remainingItems: z.array(z.string().min(1)).optional().default([]),
});

const ReviewPayloadSchema = z.object({
  kind: z.literal('review'),
  taskId: z.string().min(1, 'taskId（对应任务号）不能为空'),
  verdict: z.enum(['approved', 'rejected'], {
    errorMap: () => ({ message: 'verdict 必须为 approved（通过）或 rejected（打回）' }),
  }),
  testResult: z.object(
    {
      command: z.string().min(1, 'testResult.command（跑了什么测试）不能为空'),
      passed: z.boolean({ required_error: 'testResult.passed（过没过）必须为布尔值' }),
      summary: z.string().min(1, 'testResult.summary（测试结果摘要）不能为空'),
    },
    { required_error: '验收 payload 必须包含 testResult（测试结果）' }
  ),
  issues: z.array(z.string().min(1)).optional().default([]),
});

const StatusPayloadSchema = z.object({
  kind: z.literal('status'),
  currentNode: z.string().min(1, 'currentNode（当前节点）不能为空'),
  completed: z.array(z.string().min(1)),
  nextStep: z.string().min(1, 'nextStep（下一步）不能为空'),
  blockers: z.array(z.string().min(1)).optional().default([]),
});

const DeadendPayloadSchema = z.object({
  kind: z.literal('deadend'),
  branchNode: z.string().min(1, 'branchNode（分支节点）不能为空'),
  tried: z.string().min(1, 'tried（试过什么）不能为空'),
  reason: z.string().min(1, 'reason（失败/放弃原因）不能为空'),
});

export const StructuredPayloadSchema = z.discriminatedUnion('kind', [
  HandoffPayloadSchema,
  ReviewPayloadSchema,
  StatusPayloadSchema,
  DeadendPayloadSchema,
]);

export function validateStructuredPayload(
  raw: unknown
): { ok: true; data: StructuredPayload } | { ok: false; error: string; fieldErrors: string[] } {
  if (!raw || typeof raw !== 'object') {
    return {
      ok: false,
      error: 'PAYLOAD_INVALID: payload 必须是 JSON 对象，且 kind 为 handoff / review / status / deadend 之一',
      fieldErrors: ['payload: 必须为对象'],
    };
  }
  const parsed = StructuredPayloadSchema.safeParse(raw);
  if (!parsed.success) {
    const fieldErrors = parsed.error.issues.map((iss) => {
      const pathStr = iss.path.length > 0 ? `payload.${iss.path.join('.')}` : 'payload';
      return `${pathStr}: ${iss.message}`;
    });
    return {
      ok: false,
      error: `PAYLOAD_VALIDATION_FAILED: 结构化 payload 校验不通过，请修正后重发：\n- ${fieldErrors.join('\n- ')}`,
      fieldErrors,
    };
  }
  return { ok: true, data: parsed.data };
}

// ---- Message Tags ----

export const VALID_MESSAGE_TAGS: readonly MessageTag[] = ['DECISION', 'STATUS', 'RESULT', 'TODO'] as const;

export function extractMessageTags(content: string, explicitTags?: MessageTag[]): MessageTag[] {
  const set = new Set<MessageTag>();
  for (const t of explicitTags ?? []) {
    if ((VALID_MESSAGE_TAGS as readonly string[]).includes(t)) {
      set.add(t);
    }
  }
  const regex = /\[(DECISION|STATUS|RESULT|TODO)\]/gi;
  for (const match of content.matchAll(regex)) {
    const upper = match[1].toUpperCase() as MessageTag;
    if ((VALID_MESSAGE_TAGS as readonly string[]).includes(upper)) {
      set.add(upper);
    }
  }
  return Array.from(set);
}

// ---- Agent Permission Enforcement ----

export const PERMISSION_LABELS: Record<PermissionLevel, string> = {
  chat_only: '只聊（禁止读写文件与任务）',
  read_only: '只读文件（禁止写文件与改任务）',
  write_files: '可写文件（禁止派发新任务）',
  full: '全权限（可写文件 + 派发任务）',
};

const PERMISSION_RANK: Record<PermissionLevel, number> = {
  chat_only: 0,
  read_only: 1,
  write_files: 2,
  full: 3,
};

export function checkAgentPermission(
  current: PermissionLevel | undefined,
  required: PermissionLevel,
  toolName: string,
  agentName: string
): { allowed: true } | { allowed: false; error: string } {
  const level: PermissionLevel = current ?? 'full';
  if (PERMISSION_RANK[level] >= PERMISSION_RANK[required]) {
    return { allowed: true };
  }
  return {
    allowed: false,
    error: `PERMISSION_DENIED: 成员「${agentName}」当前权限为「${level}（${PERMISSION_LABELS[level]}）」，调用 ${toolName} 至少需要「${required}（${PERMISSION_LABELS[required]}）」权限。请由人类在工作台提升其权限档位后再试。`,
  };
}

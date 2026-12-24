import { create } from 'zustand';
import type { ChatMessage, Room } from '../types';
export type Skill = { id: string; title: string; content: string; questions?: string };
export type Question = { question: string; choices: string[]; multi?: boolean; reason?: string };
export type SwarmPlanTask = {
  name: string;
  role: string;
  brief: string;
  doneWhen: string;
  workspace: 'empty' | 'current' | 'worktree';
  member?: string;
  dependsOn?: number[];
};
export type Share = { id: string; at: number };
export type Snapshot = {
  title: string;
  at: number;
  messages: { name: string; text: string; at: number }[];
};
export type AssistantEngine = 'auto' | 'gemini' | 'qwen' | 'kimi' | 'agy' | 'claude' | 'grok' | 'codex';
export type ConcreteEngine = Exclude<AssistantEngine, 'auto'>;
export const ENGINE_ORDER: ConcreteEngine[] = [
  'gemini',
  'qwen',
  'kimi',
  'agy',
  'claude',
  'grok',
  'codex',
];
export const ENGINE_LABELS: Record<AssistantEngine, string> = {
  auto: '自动（优先非 Codex）',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  kimi: 'Kimi Code',
  agy: 'Antigravity',
  claude: 'Claude Code',
  grok: 'Grok CLI',
  codex: 'Codex',
};
export const builtin = [
  'ask',
  'review',
  'council',
  'memory',
  'workspace',
  'side',
  'branch',
  'compact',
  'mcp',
  'usage',
  'skills',
  'archive',
];
const storage = 'tynk:shortcuts:v1';
function saved(): { skills: Skill[]; archived: string[]; assistantEngine: AssistantEngine } {
  try {
    const { skills, archived, assistantEngine } = JSON.parse(localStorage.getItem(storage) || '{}');
    const engine: AssistantEngine =
      typeof assistantEngine === 'string' && assistantEngine in ENGINE_LABELS
        ? (assistantEngine as AssistantEngine)
        : 'auto';
    if (Array.isArray(skills) && Array.isArray(archived))
      return { skills, archived, assistantEngine: engine };
  } catch {}
  return { skills: [], archived: [], assistantEngine: 'auto' };
}
export const useQuick = create(() => saved());
export function saveQuick(patch: Partial<ReturnType<typeof saved>>) {
  const next = { ...useQuick.getState(), ...patch };
  try {
    localStorage.setItem(storage, JSON.stringify(next));
  } catch {
    throw Error('保存失败，请检查本机存储空间。');
  }
  useQuick.setState(next);
}
export function visibleMessages(messages: ChatMessage[], id: string) {
  const publicIds = new Set<string>();
  return messages.filter((m) => {
    if (m.roomId !== id || m.whisperTo || (m.replyTo && !publicIds.has(m.replyTo.id))) return false;
    publicIds.add(m.id);
    return !m.workflowReceipt && m.senderType !== 'system';
  });
}
export async function runQuick(room: Room, body: object, signal?: AbortSignal) {
  const res = await fetch('/api/rooms/' + encodeURIComponent(room.id) + '/command', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error || '操作未完成');
  return data as {
    questions: Question[];
    tasks?: SwarmPlanTask[];
    answer: string;
    engine?: ConcreteEngine;
    items: Share[];
    watching: string[];
    empty?: boolean;
    status?: string;
    stat?: string;
    diff?: string;
  } & Share;
}
export const effortLabels = { default: '默认', low: '低', medium: '中', high: '高', xhigh: '极高' };

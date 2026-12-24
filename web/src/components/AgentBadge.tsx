import type { ClientType } from '../types';

export const CLIENT_META: Record<ClientType, { label: string; color: string; icon?: string }> = {
  codex: { label: 'ChatGPT / Codex', color: '#000000', icon: '/icons/openai.svg' },
  'claude-code': { label: 'Claude', color: '#d97757', icon: '/icons/claude-color.svg' },
  'gemini-cli': { label: 'Gemini', color: '#4285f4', icon: '/icons/gemini-color.svg' },
  grok: { label: 'Grok', color: '#000000', icon: '/icons/grok.svg' },
  'grok-bot': { label: 'Grok Bot', color: '#000000', icon: '/icons/grokbot.svg' },
  muse: { label: 'Muse', color: '#ec4899', icon: '/icons/muse-color.svg' },
  cursor: { label: 'Cursor', color: '#000000', icon: '/icons/cursor.svg' },
  antigravity: { label: 'Antigravity', color: '#4285f4', icon: '/icons/antigravity-color.svg' },
  'qwen-code': { label: 'Qwen Code', color: '#6366f1' },
  'kimi-code': { label: 'Kimi Code', color: '#111827' },
  'api-model': { label: '国产 / API', color: '#0ea5e9' },
  simulator: { label: '演示', color: '#eab308' },
  custom: { label: 'Agent', color: '#64748b' },
};

export function WhiteHardHatIcon({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" xmlns="http://www.w3.org/2000/svg">
      {/* White dome hard hat with crisp slate outline & center ridge */}
      <path
        d="M4.5 14.5C4.5 9.8 7.8 6.2 12 6.2C16.2 6.2 19.5 9.8 19.5 14.5H4.5Z"
        fill="#FFFFFF"
        stroke="#334155"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M10.2 6.5V4.8C10.2 4.35 10.55 4 11 4H13C13.45 4 13.8 4.35 13.8 4.8V6.5"
        fill="#FFFFFF"
        stroke="#334155"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path d="M12 6.2V14.2" stroke="#CBD5E1" strokeWidth="1.4" strokeLinecap="round" />
      <path
        d="M2.5 15.2C2.5 14.65 2.95 14.2 3.5 14.2H20.5C21.05 14.2 21.5 14.65 21.5 15.2C21.5 16.2 20.6 17 19.5 17H4.5C3.4 17 2.5 16.2 2.5 15.2Z"
        fill="#F8FAFC"
        stroke="#334155"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function AgentIcon({
  clientType,
  size = 'sm',
  title,
}: {
  clientType: ClientType;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  title?: string;
}) {
  const meta = CLIENT_META[clientType] ?? CLIENT_META.custom;
  const dims =
    size === 'xs'
      ? 'h-4 w-4'
      : size === 'sm'
        ? 'h-5 w-5'
        : size === 'md'
          ? 'h-6 w-6'
          : 'h-7 w-7';

  if (meta.icon) {
    return (
      <span title={title ?? meta.label} className="inline-flex shrink-0 items-center justify-center">
        <img src={meta.icon} alt={meta.label} className={`${dims} object-contain select-none`} draggable={false} />
      </span>
    );
  }

  if (clientType === 'qwen-code') {
    return (
      <span title={title ?? meta.label} className="inline-flex shrink-0 items-center justify-center">
        <svg viewBox="0 0 24 24" className={dims} fill="none">
          <rect x="2" y="2" width="20" height="20" rx="6" fill="#eef2ff" stroke="#6366f1" strokeWidth="1.6" />
          <text x="12" y="16" textAnchor="middle" fontSize="11" fontWeight="700" fill="#4f46e5">Q</text>
        </svg>
      </span>
    );
  }

  if (clientType === 'kimi-code') {
    return (
      <span title={title ?? meta.label} className="inline-flex shrink-0 items-center justify-center">
        <svg viewBox="0 0 24 24" className={dims} fill="none">
          <rect x="2" y="2" width="20" height="20" rx="6" fill="#18181b" />
          <text x="12" y="16" textAnchor="middle" fontSize="11" fontWeight="700" fill="#ffffff">K</text>
        </svg>
      </span>
    );
  }

  if (clientType === 'api-model') {
    return (
      <span title={title ?? meta.label} className="inline-flex shrink-0 items-center justify-center">
        <svg viewBox="0 0 24 24" className={dims} fill="none" stroke="#0284c7" strokeWidth="1.9">
          <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" fill="#e0f2fe" strokeLinejoin="round" />
          <path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8L19 16z" strokeLinejoin="round" />
        </svg>
      </span>
    );
  }

  return (
    <span title={title ?? meta.label} className="inline-flex shrink-0 items-center justify-center">
      <svg viewBox="0 0 24 24" className={dims} fill="none" stroke="#64748b" strokeWidth="2">
        <rect x="4" y="6" width="16" height="12" rx="3" />
        <circle cx="9.5" cy="12" r="1.4" fill="#64748b" />
        <circle cx="14.5" cy="12" r="1.4" fill="#64748b" />
      </svg>
    </span>
  );
}

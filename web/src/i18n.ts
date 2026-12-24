import { useWorkspaceStore } from './store';

export type AppLanguage = 'en' | 'zh';

export function getAppLanguage(): AppLanguage {
  return useWorkspaceStore.getState().prefs.language === 'zh' ? 'zh' : 'en';
}

export function t(en: string, zh: string, lang?: AppLanguage): string {
  const active = lang ?? getAppLanguage();
  return active === 'zh' ? zh : en;
}

export function useI18n() {
  const lang: AppLanguage = useWorkspaceStore((s) => (s.prefs.language === 'zh' ? 'zh' : 'en'));
  const isEn = lang === 'en';
  const tr = (en: string, zh: string) => (isEn ? en : zh);
  return { lang, isEn, tr };
}

const QUOTA_NOTE_EN_MAP: Record<string, string> = {
  '已从本机 Codex 会话实时同步官方额度': 'Synced live official quota from local Codex sessions',
  '本机暂无近期 Codex 会话记录，发起一次 @Codex 后自动同步':
    'No recent local Codex sessions yet; starts syncing after your first @Codex message',
  '未检测到本机 Grok CLI': 'Local Grok CLI not detected',
  '已从本机 Grok CLI 实时同步': 'Synced live quota from local Grok CLI',
  '已连接 Grok CLI，暂未返回百分比窗口': 'Connected to Grok CLI; no percentage window returned yet',
  '本机 Grok 登录已过期，终端执行 grok login 后即可同步':
    'Local Grok login expired; run `grok login` in your terminal to sync',
  '需保持 Grok 客户端运行（或在 grok 内跑 /usage 查看）':
    'Keep the Grok client running (or run /usage inside grok to check quota)',
  'Grok CLI 暂不支持后台直接查套餐额度（可在终端打开 grok 后输入 /usage 查看）':
    'Grok CLI does not support background quota checks yet (open grok in terminal and run /usage)',
  '已通过本机 Antigravity CLI (agy usage) 实时同步官方额度':
    'Synced live official quota via local Antigravity CLI (agy usage)',
  'agy usage 暂未返回 Gemini 额度': 'agy usage returned no Gemini quota yet',
  'agy usage 暂未返回 Claude 额度': 'agy usage returned no Claude quota yet',
  'agy usage 暂未返回额度数据': 'agy usage returned no quota data yet',
};

export function localizeQuotaNote(
  quota: { note?: string; noteEn?: string } | undefined,
  lang?: AppLanguage,
): string {
  if (!quota?.note) return '';
  const active = lang ?? getAppLanguage();
  if (active === 'zh') return quota.note;
  if (quota.noteEn) return quota.noteEn;
  const exact = QUOTA_NOTE_EN_MAP[quota.note];
  if (exact) return exact;
  let m = quota.note.match(/^(.+?)\s*未检测到本机 agy CLI，暂无法同步官方额度$/);
  if (m) return `Local agy CLI not detected for ${m[1]}; unable to sync official quota`;
  m = quota.note.match(/^(.+?)\s*为免 API 外部客户端，未开放官方额度接口（仅统计本平台协作 Token）$/);
  if (m) return `${m[1]} is an external client without an official quota API (tracking local workspace tokens only)`;
  m = quota.note.match(/^agy usage 同步失败[：:]\s*(.+)$/);
  if (m) return `agy usage sync failed: ${m[1]}`;
  return quota.note;
}

export function localizeQuotaWindowLabel(
  win: { label: string; labelEn?: string },
  lang?: AppLanguage,
): string {
  const active = lang ?? getAppLanguage();
  if (active === 'zh') return win.label;
  if (win.labelEn) return win.labelEn;
  return win.label
    .replace(/每周额度/g, 'Weekly quota')
    .replace(/(\d+)天额度/g, '$1-day quota')
    .replace(/(\d+)小时额度/g, '$1-hour quota')
    .replace(/(\d+)分钟额度/g, '$1-min quota')
    .replace(/套餐额度/g, 'Plan quota')
    .replace(/额度窗口/g, 'Quota window');
}

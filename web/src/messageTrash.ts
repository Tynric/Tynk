import { t } from './i18n';

export type TrashItem = {
  id: string;
  roomId: string;
  count: number;
  movedAt: number;
  expiresAt: number;
};

type Move = { op: 'move'; roomId: string; expectedSeq: number; expectedCount: number };
type List = { op: 'list' };
type Change = { op: 'delete' | 'restore'; id: string };

export function messageTrash(action: Move): Promise<{
  clearedCount: number; retainedCount: number; archivedResourceId?: never;
}>;
export function messageTrash(action: List): Promise<{ items: TrashItem[] }>;
export function messageTrash(action: Change): Promise<{ restoredCount?: number }>;
export async function messageTrash(action: Move | List | Change) {
  const response = await fetch('/api/message-trash', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action),
  });
  if (response.status === 403)
    throw Error(t('Trash is available on the local desktop only.', '回收站仅限本机桌面端使用。'));
  if (response.status === 409)
    throw Error(t('Chat changed. Review it and confirm again.', '聊天内容已更新，请核对后重新确认。'));
  if (response.status === 404)
    throw Error(t('The project or trash item is no longer available.', '项目或回收站记录已不存在。'));
  if (!response.ok)
    throw Error(t('Could not access the local trash. Check disk space and permissions.', '无法访问本机回收站，请检查磁盘空间和文件权限。'));
  return response.json();
}

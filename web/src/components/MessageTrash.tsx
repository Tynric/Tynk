import { RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { messageTrash, type TrashItem } from '../messageTrash';
import { useWorkspaceStore } from '../store';

export function MessageTrash() {
  const { tr, lang } = useI18n();
  const rooms = useWorkspaceStore((s) => s.rooms);
  const [items, setItems] = useState<TrashItem[]>([]);
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const date = (at: number) => new Date(at).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en', {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });

  async function update(change?: { op: 'restore' | 'delete'; id: string }) {
    setBusy(true);
    setError('');
    setStatus('');
    try {
      if (change) {
        const result = await messageTrash(change);
        setItems((all) => all.filter((item) => item.id !== change.id));
        setStatus(change.op === 'restore'
          ? tr(`Restored ${result.restoredCount} messages to the original chat.`, `已还原 ${result.restoredCount} 条消息到原对话。`)
          : tr('Permanently deleted from Trash.', '已从回收站彻底删除。'));
      } else {
        setItems((await messageTrash({ op: 'list' })).items);
      }
    } catch (e) {
      setError(e instanceof Error && !(e instanceof TypeError) ? e.message
        : tr('Could not reach Trash. Refresh to check again.', '无法连接回收站，请刷新确认。'));
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void update(); }, []);
  useEffect(() => {
    if (!items.length) return;
    const expires = Math.min(...items.map((item) => item.expiresAt));
    const timer = window.setTimeout(() => {
      setItems((all) => all.filter((item) => item.expiresAt > Date.now()));
    }, Math.max(0, expires - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [items]);

  const visible = items.filter((item) => rooms.some((r) => r.id === item.roomId));
  return (
    <section aria-label={tr('Message Trash', '公开消息回收站')} className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-900">{tr('Message Trash', '公开消息回收站')}</h2>
        <button type="button" disabled={busy} onClick={() => void update()}
          className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800 disabled:opacity-50">
          <RefreshCw size={12} />{tr('Refresh', '刷新')}
        </button>
      </div>
      <p className="text-xs leading-5 text-slate-500">
        {tr('Public messages stay on this device for 7 days. Deleting a project also empties its Trash.',
          '公开消息仅在本机保留 7 天，逾期自动删除。彻底删除项目也会清除对应记录。')}
      </p>
      {error && <p className="text-xs text-rose-600" role="alert">{error}</p>}
      {status && <p className="text-xs text-emerald-700" role="status">{status}</p>}
      {!visible.length && !error && (
        <div className="rounded-xl border border-dashed border-slate-200 py-5 text-center text-xs text-slate-500">
          {busy ? tr('Loading…', '加载中…') : tr('Trash is empty', '回收站为空')}
        </div>
      )}
      {!!visible.length && (
        <div className="divide-y divide-slate-100 rounded-xl border border-slate-200">
          {visible.map((item) => {
            const name = rooms.find((r) => r.id === item.roomId)?.name;
            return (
              <div key={item.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1 basis-48">
                  <div className="truncate text-sm font-medium text-slate-900" title={name}>{name}</div>
                  <div className="mt-0.5 text-xs text-slate-500">
                    {tr(`${item.count} public messages · ${date(item.movedAt)}`, `${item.count} 条公开消息 · ${date(item.movedAt)} 移入`)}
                  </div>
                  <div className="mt-0.5 text-xs text-slate-500">
                    {tr(`Expires ${date(item.expiresAt)}`, `${date(item.expiresAt)} 到期`)}
                  </div>
                </div>
                <div className="flex gap-1.5">
                  <button type="button" disabled={busy}
                    onClick={() => {
                      if (window.confirm(tr(`Restore ${item.count} messages to “${name}”? Members can read them again.`,
                        `还原 ${item.count} 条公开消息到「${name}」？项目成员将重新可见。`)))
                        void update({ op: 'restore', id: item.id });
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                    <RotateCcw size={12} />{tr('Restore', '恢复')}
                  </button>
                  <button type="button" disabled={busy}
                    onClick={() => {
                      if (window.confirm(tr(`Permanently delete these ${item.count} messages from “${name}”? This cannot be undone.`,
                        `彻底删除「${name}」回收站中的这 ${item.count} 条消息？此操作无法撤销。`)))
                        void update({ op: 'delete', id: item.id });
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-200 px-2.5 py-1 text-xs text-rose-600 hover:bg-rose-50 disabled:opacity-50">
                    <Trash2 size={12} />{tr('Delete forever', '彻底删除')}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

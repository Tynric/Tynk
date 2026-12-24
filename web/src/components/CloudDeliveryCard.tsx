import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, ExternalLink, FolderOpen, RotateCcw, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type { ChatMessage } from '../types';

type Preview = { changes: { path: string; before: string | null; after: string | null }[]; blocked: string };

export function CloudDeliveryCard({
  delivery,
  roomId,
  messageId,
}: {
  delivery: NonNullable<ChatMessage['cloudDelivery']>;
  roomId: string;
  messageId: string;
}) {
  const { tr } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [restored, setRestored] = useState(false);
  const actions: Record<string, string> = {
    format: tr('Protocol', '指令解析'),
    list: tr('List files', '浏览目录'),
    read: tr('Read', '读取文件'),
    write: tr('Stage file', '暂存文件'),
    edit: tr('Edit', '编辑'),
    delete: tr('Stage deletion', '暂存删除'),
    check: tr('Check', '检查'),
    tasks: tr('Check tasks', '查询任务'),
    assign: tr('Assign', '派单'),
    deliver: tr('Deliver', '提交交付'),
    approve: tr('Approve', '验收'),
    changes: tr('Request changes', '退回返工'),
  };
  const labels = {
    created: tr('Added', '新增'),
    modified: tr('Edited', '修改'),
    deleted: tr('Deleted', '删除'),
  };

  async function request(action: 'preview' | 'restore') {
    if (busy) return;
    if (
      action === 'restore' &&
      !confirm(
        tr(
          'Restore all files to their previous versions? Newly created files will be removed.',
          '恢复本次交付前的所有文件？本次新增的文件将被移除，现有内容会先备份。',
        ),
      )
    )
      return;
    setBusy(true);
    setError('');
    if (action === 'preview') {
      setPreview(undefined);
      dialog.current?.showModal();
    }
    try {
      const res = await fetch(
        '/api/rooms/' +
          encodeURIComponent(roomId) +
          '/deliveries/' +
          encodeURIComponent(messageId) +
          '/' +
          action,
        { method: 'POST' },
      );
      const data = await res.json();
      if (!res.ok) throw Error(data.error || tr('Request failed', '请求失败'));
      if (action === 'preview') setPreview(data);
      else {
        setRestored(true);
        dialog.current?.close();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 min-w-0 rounded-xl border border-current/15 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <CheckCircle2 size={15} className="text-emerald-600" />
        <b>{restored ? tr('Restored', '已恢复原文件') : tr('Saved locally', '已写入本机')}</b>
        <span className="ml-auto opacity-70">
          {tr(
            `${delivery.files.length} files · ${delivery.turns} turns`,
            `${delivery.files.length} 个文件 · ${delivery.turns} 轮`,
          )}
        </span>
      </div>
      {!!delivery.steps?.length && (
        <details className="mt-2">
          <summary className="cursor-pointer opacity-80">{tr('Execution history', '执行记录')}</summary>
          <ol className="mt-2 space-y-1">
            {delivery.steps.map((step, i) => (
              <li key={i} className="flex gap-2">
                <span className="tabular-nums opacity-60">{i + 1}</span>
                <span>{actions[step.action] || step.action}</span>
                <span className={step.ok ? 'text-emerald-600' : 'text-amber-600'}>
                  {step.ok ? '✓' : tr('Failed', '未通过')}
                </span>
              </li>
            ))}
          </ol>
        </details>
      )}
      {delivery.files.map((f) => (
        <div key={f.path} className="mt-2 flex flex-wrap items-center gap-2">
          <span className="opacity-70">{labels[f.change]}</span>
          {f.change === 'deleted' || restored ? (
            <code className="break-all">{f.path}</code>
          ) : (
            <>
              <button
                type="button"
                onClick={() =>
                  void fetch(`/api/rooms/${encodeURIComponent(roomId)}/open-local-file`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: f.path, mode: 'open' }),
                  })
                }
                title={tr(`Open ${f.path} locally`, `本地打开 ${f.path}（可查看或修改）`)}
                className="inline-flex items-center gap-1 break-all rounded px-1 py-0.5 font-mono text-blue-700 hover:bg-blue-50 hover:underline"
              >
                <span>{f.path}</span>
                <ExternalLink size={11} className="shrink-0" />
              </button>
              <button
                type="button"
                onClick={() =>
                  void fetch(`/api/rooms/${encodeURIComponent(roomId)}/open-local-file`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ path: f.path, mode: 'reveal' }),
                  })
                }
                title={tr('Reveal in Finder', '在访达中定位')}
                className="inline-flex items-center rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <FolderOpen size={12} />
              </button>
            </>
          )}
          <span className="ml-auto opacity-70">{f.check}</span>
        </div>
      ))}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-current/10 pt-2">
        <span className="opacity-70">
          {delivery.tested
            ? tr('Preset checks passed', '预设验收脚本已通过')
            : tr('Built-in checks only', '仅运行内置检查')}
        </span>
        {!restored && (
          <button
            type="button"
            className="font-medium text-blue-600"
            disabled={busy}
            onClick={() => void request('preview')}
          >
            {tr('Compare files', '查看文件改动')}
          </button>
        )}
      </div>
      {createPortal(
        <dialog
          ref={dialog}
          aria-label={tr('Delivery comparison', '交付对比')}
          className="m-auto w-[min(94vw,960px)] rounded-2xl bg-white p-5 text-slate-900 shadow-xl backdrop:bg-black/30"
          onClick={(e) => {
            e.stopPropagation();
            if (e.target === e.currentTarget && !busy) dialog.current?.close();
          }}
          onClose={() => setPreview(undefined)}
        >
          <div className="flex items-center justify-between">
            <b>{tr('Delivery comparison', '交付对比')}</b>
            <button
              type="button"
              aria-label={tr('Close', '关闭对比')}
              onClick={() => dialog.current?.close()}
            >
              <X size={18} />
            </button>
          </div>
          {busy && <p role="status">{tr('Working…', '处理中…')}</p>}
          {error && (
            <p role="alert" className="mt-3 text-sm text-red-600">
              {error}
            </p>
          )}
          <div className="max-h-[62vh] overflow-auto">
            {preview?.changes.map((f) => (
              <div key={f.path} className="mt-4">
                <b className="break-all text-sm">{f.path}</b>
                <div className="mt-1 grid gap-2 sm:grid-cols-2">
                  {[f.before, f.after].map((value, i) => (
                    <div className="min-w-0 rounded-lg bg-slate-50 p-3" key={i}>
                      <b className="text-xs text-slate-500">
                        {i ? tr('After', '交付后') : tr('Before', '交付前')}
                      </b>
                      <pre className="mt-2 whitespace-pre-wrap break-all text-xs">
                        {value ?? tr('File absent', '文件不存在')}
                      </pre>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
          {preview &&
            (preview.blocked ? (
              <p className="mt-4 text-xs">{preview.blocked}</p>
            ) : (
              <button
                type="button"
                disabled={busy || !!error}
                onClick={() => void request('restore')}
                className="mt-4 flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm"
              >
                <RotateCcw size={14} />
                {tr('Restore previous files', '恢复交付前版本')}
              </button>
            ))}
        </dialog>,
        document.body,
      )}
    </div>
  );
}

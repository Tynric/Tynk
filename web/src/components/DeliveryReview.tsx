import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  GitBranch,
  GitMerge,
  MessageSquarePlus,
  RefreshCw,
  RotateCcw,
  Send,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store';
import type { DiffAnnotation, Room } from '../types';
import { runQuick } from './quick';

type Diff = { revision: string; files: string[]; diff: string; stat: string; empty: boolean };

export function DeliveryReview({ room, onClose }: { room: Room; onClose: () => void }) {
  const { tr } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(true);
  const [error, fail] = useState('');
  const [success, notice] = useState('');
  const [preview, set] = useState<Diff>();
  const [file, choose] = useState('');
  const [contents, read] = useState('');

  // Line-anchored diff annotation state
  const [draftLine, setDraftLine] = useState<{ line: number; side: 'add' | 'del' | 'context' } | null>(null);
  const [draftComment, setDraftComment] = useState('');
  const [reworkAssignee, setReworkAssignee] = useState('');

  // Export-to-branch state
  const [branchName, setBranchName] = useState(() => `tynk/${room.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'review'}`);
  const [commitMessage, setCommitMessage] = useState('');

  const agents = useWorkspaceStore((s) => s.agents);
  const roomAgents = agents.filter((a) => a.roomId === room.id && !a.muted);
  const annotations: DiffAnnotation[] = room.diffAnnotations ?? [];
  const openAnnotations = annotations.filter((a) => a.status === 'open');

  const accepted = !!preview?.revision && preview.revision === room.acceptedRevision;
  const evidence = room.team?.tasks.filter((t) => t.kind !== 'plan' && t.phase !== 'cancelled') ?? [];
  const manual = useWorkspaceStore((s) =>
    s.tasks.some((t) => t.roomId === room.id && t.status !== 'done'),
  );
  const pending = manual || !!room.team?.tasks.some((t) => !['done', 'cancelled'].includes(t.phase));
  const landing = room.landing;
  const disabled = busy || !preview || preview.empty || pending;

  const fetchPreview = async (signal?: AbortSignal) => {
    const data = (await runQuick(room, { op: 'diff' }, signal)) as unknown as Diff;
    if (!data.revision || !Array.isArray(data.files))
      throw Error(tr('This folder is not a Tynk worktree.', '当前目录不属于独立工作树。'));
    set(data);
    choose('');
    read('');
    setDraftLine(null);
  };

  useEffect(() => {
    const controller = new AbortController();
    const el = dialog.current!;
    el.showModal();
    fetchPreview(controller.signal)
      .catch((e) => {
        if (!controller.signal.aborted) fail(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => {
      controller.abort();
      el.close();
    };
  }, [room.id, room.workspacePath]);

  async function run(op: string, path?: string) {
    if (busy) return;
    if (
      op === 'undo_land' &&
      !confirm(
        tr(
          'Restore the previous state? The independent worktree is retained.',
          '恢复到合入前的状态？独立工作树将保留。',
        ),
      )
    )
      return;
    setBusy(true);
    fail('');
    notice('');
    try {
      if (op === 'file_diff') {
        const data = path ? await runQuick(room, { op, revision: preview?.revision, file: path }) : null;
        choose(path ?? '');
        read(data?.diff ?? '');
        setDraftLine(null);
      } else if (op === 'diff') {
        await fetchPreview();
      } else if (op === 'return') {
        if (room.thread?.finishedAt) {
          const response = await fetch('/api/rooms/' + encodeURIComponent(room.id) + '/threads', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ op: 'reopen' }),
          });
          if (!response.ok) throw Error((await response.json()).error);
        }
        useWorkspaceStore.getState().setCenterTab('chat');
        onClose();
      } else if (op === 'export_branch') {
        const cleanBranch = branchName.trim();
        if (!cleanBranch) throw Error(tr('Enter a branch name.', '请输入分支名称。'));
        const res = (await runQuick(room, {
          op: 'export_branch',
          revision: preview?.revision,
          branchName: cleanBranch,
          commitMessage: commitMessage.trim() || undefined,
        })) as unknown as { branch?: string; commit?: string };
        notice(
          tr(
            `Exported to branch ${res.branch ?? cleanBranch} (${String(res.commit || '').slice(0, 8)}). Main workspace untouched.`,
            `已导出到分支 ${res.branch ?? cleanBranch}（${String(res.commit || '').slice(0, 8)}），未改动主工作区。`,
          ),
        );
      } else {
        await runQuick(room, { op, revision: preview?.revision, backup: landing?.backup });
        if (op !== 'approve_worktree') await fetchPreview();
        notice(
          op === 'land_worktree'
            ? tr('Merged locally. No Git commit created.', '已合入本地，尚未提交 Git。')
            : op === 'undo_land'
              ? tr('Restored. The worktree is retained.', '已恢复主项目，保留独立工作树。')
              : tr('Revision accepted.', '已确认该版本。'),
        );
      }
    } catch (e) {
      fail((e as Error).message);
      if (op !== 'return' && op !== 'export_branch') set(undefined);
    } finally {
      setBusy(false);
    }
  }

  async function addAnnotation() {
    if (!draftLine || !file || !draftComment.trim() || busy) return;
    setBusy(true);
    fail('');
    notice('');
    try {
      await runQuick(room, {
        op: 'annotate_diff',
        file,
        line: draftLine.line,
        side: draftLine.side,
        comment: draftComment.trim(),
        revision: preview?.revision,
      });
      setDraftComment('');
      setDraftLine(null);
      notice(tr('Annotation added.', '已添加行级批注。'));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function toggleAnnotation(ann: DiffAnnotation) {
    if (busy) return;
    setBusy(true);
    fail('');
    try {
      await runQuick(room, {
        op: 'resolve_annotation',
        id: ann.id,
        resolved: ann.status === 'open',
      });
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function dispatchRework() {
    if (busy || openAnnotations.length === 0) return;
    setBusy(true);
    fail('');
    notice('');
    try {
      const res = (await runQuick(room, {
        op: 'dispatch_rework',
        assignee: reworkAssignee || undefined,
        revision: preview?.revision,
      })) as unknown as { count?: number };
      notice(
        tr(
          `Dispatched ${res.count ?? openAnnotations.length} annotation(s) for targeted rework.`,
          `已将 ${res.count ?? openAnnotations.length} 条批注派发至群聊进行定向返工。`,
        ),
      );
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return createPortal(
    <dialog
      className="quick-dialog"
      style={{ width: 'min(780px,95vw)' }}
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      aria-label={tr('Delivery review', '交付验收')}
    >
      <div>
        <header>
          <GitMerge size={18} />
          <b>{tr('Delivery review', '交付验收')}</b>
          <button disabled={busy} onClick={onClose} aria-label={tr('Close', '关闭')}>
            <X size={16} />
          </button>
        </header>
        <div className="qp-line">
          <b className="truncate">{room.name}</b>
          <span>{preview?.revision.split(':')[1]?.slice(0, 10)}</span>
          <button disabled={busy} onClick={() => run('diff')}>
            <RefreshCw className={busy ? 'animate-spin' : ''} size={14} />
            {tr('Refresh', '刷新')}
          </button>
        </div>
        {preview?.empty && <p>{tr('No changes since the last baseline.', '相对上次基线暂无改动。')}</p>}
        {preview && !preview.empty && (
          <>
            <select
              aria-label={tr('Changed files', '改动文件')}
              className="my-2 w-full rounded-lg border border-neutral-200 p-2"
              value={file}
              disabled={busy}
              onChange={(e) => run('file_diff', e.target.value)}
            >
              <option value="">
                {tr('Overview', '概览')} · {preview.files.length} {tr('files', '个文件')}
              </option>
              {preview.files.map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
            <Patch
              contents={file ? contents : [preview.stat, preview.diff].join('\n\n')}
              selectable={Boolean(file)}
              selectedLine={draftLine?.line}
              onSelectLine={(line, side) => setDraftLine({ line, side })}
            />
            <p className="text-xs text-neutral-500">
              {file
                ? tr('Click any diff line to add a line-anchored review note.', '点击任意差异行可添加行级批注。')
                : tr(
                    'Select a file for full patch and inline line annotations.',
                    '选择具体文件可查看完整差异并点击行级批注。',
                  )}
            </p>

            {file && draftLine && (
              <div className="my-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50/70 p-2 text-xs">
                <span className="font-mono text-amber-900">
                  {file}:{draftLine.line}
                </span>
                <input
                  type="text"
                  className="min-w-[200px] flex-1 rounded border border-amber-300 bg-white px-2 py-1 text-xs"
                  placeholder={tr('Describe the change needed on this line…', '输入该行需要修改的问题…')}
                  value={draftComment}
                  onChange={(e) => setDraftComment(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void addAnnotation();
                  }}
                />
                <button type="button" disabled={busy || !draftComment.trim()} onClick={() => void addAnnotation()}>
                  <MessageSquarePlus size={13} />
                  {tr('Add note', '添加批注')}
                </button>
                <button type="button" onClick={() => setDraftLine(null)}>
                  {tr('Cancel', '取消')}
                </button>
              </div>
            )}

            {annotations.length > 0 && (
              <div className="my-2 space-y-1.5 rounded-lg border border-neutral-200 bg-neutral-50 p-2 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <b>
                    {tr('Diff annotations', '行级审查批注')} ({openAnnotations.length}/{annotations.length})
                  </b>
                  {openAnnotations.length > 0 && (
                    <div className="flex items-center gap-1.5">
                      <select
                        aria-label={tr('Assignee', '指派成员')}
                        className="rounded border border-neutral-300 bg-white px-1.5 py-0.5 text-xs"
                        value={reworkAssignee}
                        onChange={(e) => setReworkAssignee(e.target.value)}
                      >
                        <option value="">{tr('Broadcast to room', '发送到项目群')}</option>
                        {roomAgents.map((a) => (
                          <option key={a.id} value={a.name}>
                            @{a.name}
                          </option>
                        ))}
                      </select>
                      <button type="button" disabled={busy} onClick={() => void dispatchRework()}>
                        <Send size={12} />
                        {tr('Dispatch rework', '派发定向返工')}
                      </button>
                    </div>
                  )}
                </div>
                <div className="max-h-32 space-y-1 overflow-auto">
                  {annotations.map((ann) => (
                    <div
                      key={ann.id}
                      className={`flex items-start justify-between gap-2 rounded border px-2 py-1 ${
                        ann.status !== 'open' ? 'border-neutral-200 bg-white/60 text-neutral-400 line-through' : 'border-amber-200 bg-white text-neutral-800'
                      }`}
                    >
                      <div className="min-w-0">
                        <span className="font-mono text-[11px] font-medium">
                          {ann.file}:{ann.line}
                        </span>{' '}
                        <span>{ann.body}</span>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        className="shrink-0 text-[11px] underline"
                        onClick={() => void toggleAnnotation(ann)}
                      >
                        {ann.status !== 'open' ? tr('Reopen', '重开') : tr('Resolve', '已解决')}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <details className="my-2 rounded-lg border border-neutral-200 p-2 text-xs">
              <summary className="cursor-pointer font-medium">
                <GitBranch size={13} className="mr-1 inline" />
                {tr('Export worktree to Git branch (without touching main)', '导出为独立 Git 分支（不改动主工作区）')}
              </summary>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  className="min-w-[160px] flex-1 rounded border border-neutral-300 px-2 py-1 font-mono text-xs"
                  placeholder={tr('Branch name (e.g. feat/fix)', '分支名（如 feat/fix）')}
                  value={branchName}
                  onChange={(e) => setBranchName(e.target.value)}
                />
                <input
                  type="text"
                  className="min-w-[180px] flex-1 rounded border border-neutral-300 px-2 py-1 text-xs"
                  placeholder={tr('Commit message (optional)', '提交说明（可选）')}
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                />
                <button type="button" disabled={disabled || !branchName.trim()} onClick={() => void run('export_branch')}>
                  <GitBranch size={13} />
                  {tr('Create branch', '创建分支')}
                </button>
              </div>
            </details>

            {evidence.length > 0 ? (
              <details>
                <summary>
                  {tr('Task evidence and reviews', '任务验证记录与复核意见')} · {evidence.length}
                </summary>
                {evidence.map((t) => (
                  <div key={t.id} className="py-1">
                    <b>{t.title}</b>
                    <p>{t.evidence || tr('No test evidence', '无测试记录')}</p>
                    {t.reviews.map((r, i) => (
                      <p key={i}>
                        {room.team?.agents.find((a) => a.id === r.by)?.name} · v{r.version} ·{' '}
                        {r.pass ? tr('Passed', '通过') : tr('Returned', '退回')} · {r.note}
                      </p>
                    ))}
                  </div>
                ))}
              </details>
            ) : (
              <p>
                {tr(
                  'No team test record. Verify these changes manually.',
                  '暂无团队测试记录，请手动核对改动。',
                )}
              </p>
            )}
            {room.acceptedRevision && !accepted && (
              <p role="alert">
                {tr('This revision has not been accepted.', '改动已更新，需要重新确认。')}
              </p>
            )}
            {pending && (
              <p role="alert">{tr('Wait for all team tasks to finish.', '请等待团队任务完成。')}</p>
            )}
          </>
        )}
        {landing && (
          <div className="qp-line">
            <span>
              {tr('Last backup', '上次备份')} · {new Date(landing.at).toLocaleString()}
              <br />
              {landing.backup}
            </span>
            <button disabled={busy || !preview?.empty} onClick={() => run('undo_land')}>
              <RotateCcw size={14} />
              {tr('Restore', '恢复备份')}
            </button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {success && <p role="status">{success}</p>}
        {preview && !preview.empty && (
          <footer>
            <button disabled={busy} onClick={() => run('return')}>
              {room.thread?.finishedAt
                ? tr('Reopen for changes', '重新打开返工')
                : tr('Back to discussion', '返回讨论')}
            </button>
            {accepted ? (
              <button className="qp-primary" disabled={disabled} onClick={() => run('land_worktree')}>
                <GitMerge size={14} />
                {tr('Merge and keep worktree', '合入并保留工作树')}
              </button>
            ) : (
              <button className="qp-primary" disabled={disabled} onClick={() => run('approve_worktree')}>
                <CheckCircle2 size={14} />
                {tr('Accept this revision', '确认验收此版本')}
              </button>
            )}
          </footer>
        )}
      </div>
    </dialog>,
    document.body,
  );
}

function Patch({
  contents,
  selectable,
  selectedLine,
  onSelectLine,
}: {
  contents: string;
  selectable?: boolean;
  selectedLine?: number;
  onSelectLine?: (line: number, side: 'add' | 'del' | 'context') => void;
}) {
  const lines = contents.split('\n');
  let newLineNo = 0;
  let oldLineNo = 0;

  return (
    <pre
      className="delivery-patch"
      style={{ fontSize: 12, fontFamily: 'ui-monospace,monospace', maxHeight: '32vh' }}
    >
      {lines.length > 3000
        ? contents
        : lines.map((line, i) => {
            const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
            if (hunkMatch) {
              oldLineNo = Number(hunkMatch[1]);
              newLineNo = Number(hunkMatch[2]);
            }
            const isAdd = line.startsWith('+') && !line.startsWith('+++');
            const isDel = line.startsWith('-') && !line.startsWith('---');
            const isHeader =
              line.startsWith('diff ') ||
              line.startsWith('index ') ||
              line.startsWith('--- ') ||
              line.startsWith('+++ ') ||
              line.startsWith('@@');

            let anchorLine = i + 1;
            let side: 'add' | 'del' | 'context' = 'context';
            if (!isHeader) {
              if (isAdd) {
                anchorLine = newLineNo || i + 1;
                newLineNo += 1;
                side = 'add';
              } else if (isDel) {
                anchorLine = oldLineNo || i + 1;
                oldLineNo += 1;
                side = 'del';
              } else if (newLineNo > 0) {
                anchorLine = newLineNo;
                newLineNo += 1;
                oldLineNo += 1;
              }
            }

            const canClick = Boolean(selectable && onSelectLine && !isHeader);
            const isSelected = canClick && selectedLine === anchorLine;
            return (
              <span
                key={i}
                onClick={canClick ? () => onSelectLine!(anchorLine, side) : undefined}
                style={
                  canClick
                    ? {
                        cursor: 'pointer',
                        display: 'block',
                        backgroundColor: isSelected ? 'rgba(251, 191, 36, 0.25)' : undefined,
                      }
                    : { display: 'block' }
                }
                className={
                  line.startsWith('@@')
                    ? 'patch-hunk'
                    : isAdd
                      ? 'patch-add'
                      : isDel
                        ? 'patch-del'
                        : ''
                }
              >
                {line}
              </span>
            );
          })}
    </pre>
  );
}

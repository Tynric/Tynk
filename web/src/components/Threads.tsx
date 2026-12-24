import { DeliveryReview } from './DeliveryReview';
import { GitStatus } from './GitStatus';
import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowUpRight,
  ChevronRight,
  CornerDownRight,
  Folder,
  GitBranch,
  Layers,
  Plus,
  X,
  Check,
  Clock3,
  Pause,
  ArrowUpLeft,
  Sparkles,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { t as translate, useI18n } from '../i18n';
import type { Room, ChatMessage } from '../types';
import { CompactOverview } from './CompactOverview';
import './threads.css';

type Editor = { parent: string; source?: ChatMessage; op: 'create' | 'complete' | 'invite' };
function edit(editor?: Editor) {
  useWorkspaceStore.setState({ threadEditor: editor });
}
function overview(id: string) {
  const state = useWorkspaceStore.getState();
  state.setActiveRoom(id);
  state.setCenterTab('overview');
}
function create(room: Room, source?: ChatMessage) {
  edit({
    op: 'create',
    parent: room.thread?.kind === 'thread' ? room.thread.parentId : room.id,
    source,
  });
}
async function change(id: string, body: object) {
  const response = await fetch('/api/rooms/' + encodeURIComponent(id) + '/threads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || translate('Action failed', '操作失败'));
  const room: Room = result.room;
  useWorkspaceStore.setState((s) => ({
    rooms: s.rooms.some((r) => r.id === room.id)
      ? s.rooms.map((r) => (r.id === room.id ? { ...r, ...room } : r))
      : [...s.rooms, room],
  }));
  return room;
}
export function BranchButton({ message }: { message: ChatMessage }) {
  if (message.whisperTo || message.senderType === 'system' || message.workflowReceipt) return null;
  return (
    <button
      type="button"
      title={translate('Fork from this message', '从这条消息分叉')}
      className="rounded p-1 text-slate-400 hover:bg-black/5 hover:text-blue-600"
      onClick={() => {
        const room = useWorkspaceStore.getState().rooms.find((r) => r.id === message.roomId);
        if (room) create(room, message);
      }}
    >
      <GitBranch size={13} />
    </button>
  );
}

export function ThreadEditor() {
  const { editor, rooms, agents } = useWorkspaceStore(
    useShallow((s) => ({ editor: s.threadEditor, rooms: s.rooms, agents: s.agents })),
  );
  const parent = rooms.find((r) => r.id === editor?.parent);
  if (!editor || !parent) return null;
  const pool = agents.filter(
    (a) => a.roomId === (editor.op === 'invite' ? parent.thread?.parentId : parent.id) && !a.muted,
  );
  const names = pool
    .filter(
      (a) => editor.op !== 'invite' || !agents.some((b) => b.name === a.name && b.roomId === parent.id),
    )
    .map((a) => a.name);
  return (
    <ThreadForm
      key={parent.id + editor.op}
      room={parent}
      editor={editor}
      names={names}
      siblings={rooms.filter((r) => r.thread?.parentId === parent.id)}
    />
  );
}
function ThreadForm({
  room,
  editor,
  names,
  siblings,
}: {
  room: Room;
  editor: Editor;
  names: string[];
  siblings: Room[];
}) {
  const { tr } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [requestId] = useState(
    () => crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
  );
  const [kind, setKind] = useState<'project' | 'thread'>('thread');
  const [name, rename] = useState(editor.source?.content.trim().slice(0, 28) ?? '');
  const [members, choose] = useState(editor.op === 'create' ? names : []);
  const [workspace, bind] = useState('empty');
  const original = useWorkspaceStore((s) =>
    s.rooms.find((r) => r.id === (editor.source?.roomId ?? room.id)),
  );
  const [deps, depend] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [busy, lock] = useState(false);
  const [error, fail] = useState('');
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector<HTMLElement>('input,textarea')?.focus();
    return () => el.close();
  }, []);
  const creating = editor.op === 'create',
    finishing = editor.op === 'complete';
  async function submit() {
    if (busy) return;
    lock(true);
    fail('');
    try {
      const result = await change(
        room.id,
        creating
          ? {
              op: 'create',
              name,
              kind,
              members,
              dependsOn: deps,
              workspace,
              sourceRoomId: original?.id,
              sourceId: editor.source?.id,
              goal: text,
              requestId,
            }
          : finishing
            ? { op: 'complete', summary: text }
            : { op: 'invite', members },
      );
      edit();
      if (creating) useWorkspaceStore.getState().setActiveRoom(result.id);
      if (finishing) overview(room.thread!.parentId);
    } catch (e) {
      lock(false);
      fail((e as Error).message);
    }
  }
  return (
    <dialog
      className="branch-form"
      ref={dialog}
      aria-label={
        creating
          ? tr('New branch', '新建分支')
          : finishing
            ? tr('Deliver result', '交付成果')
            : tr('Invite members', '邀请成员')
      }
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) edit();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) edit();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <header>
          <div>
            <small>{room.name}</small>
            <h2>
              {creating
                ? editor.source
                  ? tr('Fork from Message', '从消息分叉')
                  : kind === 'project'
                    ? tr('New Sub-project', '新建子项目')
                    : tr('New Thread', '新建工作线程')
                : finishing
                  ? tr('Deliver Result', '交付成果')
                  : tr('Invite Members', '邀请成员')}
            </h2>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={tr('Close', '关闭')}
            disabled={busy}
            onClick={() => edit()}
          >
            <X size={17} />
          </button>
        </header>
        {creating && (
          <>
            {!room.thread && (
              <div className="branch-switch">
                {(['thread', 'project'] as const).map((k) => (
                  <button type="button" key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>
                    {k === 'thread' ? <GitBranch size={15} /> : <Folder size={15} />}
                    {k === 'thread' ? tr('Thread', '工作线程') : tr('Sub-project', '子项目')}
                  </button>
                ))}
              </div>
            )}
            {editor.source && <blockquote>{editor.source.content.slice(0, 160)}</blockquote>}
            <input
              aria-label={tr('Name', '分支名称')}
              required
              maxLength={80}
              value={name}
              onChange={(e) => rename(e.target.value)}
              placeholder={
                kind === 'project' ? tr('Sub-project name', '子项目名称') : tr('Thread name', '线程名称')
              }
            />
            {original?.workspacePath && (
              <label>
                {tr('Workspace', '工作区')}
                <select
                  aria-label={tr('Workspace', '分支工作区')}
                  className="ml-2 rounded-lg border border-neutral-200 p-2"
                  value={workspace}
                  onChange={(e) => bind(e.target.value)}
                >
                  <option value="empty">{tr('Chat only', '独立空目录')}</option>
                  <option value="current">{tr('Local Checkout', '当前工作区')}</option>
                  <option value="worktree">{tr('Git Worktree', '新建 Git 工作树')}</option>
                </select>
                {workspace === 'worktree' && <GitStatus room={original} />}
              </label>
            )}
            <textarea
              aria-label={tr('Goal', '分支目标')}
              maxLength={4000}
              rows={3}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={tr('Optional goal…', '可选目标…')}
            />
          </>
        )}
        {finishing ? (
          <textarea
            aria-label={tr('Summary', '交付结论')}
            rows={5}
            maxLength={3000}
            placeholder={tr('Summarize deliverables and next steps…', '总结成果、依据与后续建议')}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        ) : (
          <>
            <fieldset>
              <legend>{tr('Members', '参与成员')}</legend>
              {names.map((n) => (
                <button
                  type="button"
                  key={n}
                  aria-pressed={members.includes(n)}
                  onClick={() =>
                    choose(members.includes(n) ? members.filter((x) => x !== n) : [...members, n])
                  }
                >
                  {members.includes(n) && <Check size={12} />}
                  {n}
                </button>
              ))}
              {!names.length && <p>{tr('No available members', '上级项目暂无可邀请的成员')}</p>}
            </fieldset>
            {creating && siblings.length > 0 && (
              <fieldset>
                <legend>{tr('Depends on', '前置工作')}</legend>
                {siblings.map((s) => (
                  <button
                    type="button"
                    key={s.id}
                    aria-pressed={deps.includes(s.id)}
                    onClick={() =>
                      depend(deps.includes(s.id) ? deps.filter((d) => d !== s.id) : [...deps, s.id])
                    }
                  >
                    {s.thread?.finishedAt ? <Check size={12} /> : <Clock3 size={12} />}
                    {s.name}
                  </button>
                ))}
              </fieldset>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" disabled={busy} onClick={() => edit()}>
            {tr('Cancel', '取消')}
          </button>
          <button
            className="branch-primary"
            disabled={busy || (creating ? !name.trim() : finishing ? !text.trim() : !members.length)}
          >
            {creating
              ? tr('Create', '创建')
              : finishing
                ? tr('Deliver', '确认交付')
                : tr('Invite', '加入分支')}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
function status(room: Room) {
  const t = room.thread;
  if (t?.finishedAt) return translate('Done', '已完成');
  if (room.paused) return translate('Paused', '已暂停');
  if (t?.waiting) return translate('Waiting on dependencies', '等前置');
  const tasks = room.team?.tasks ?? [];
  if (tasks.some((x) => ['blocked', 'approval'].includes(x.phase)))
    return translate('Needs attention', '需处理');
  if (tasks.some((x) => x.phase === 'review')) return translate('Reviewing', '验收中');
  if (tasks.some((x) => x.run)) return translate('Running', '执行中');
  if (tasks.some((x) => !['done', 'cancelled'].includes(x.phase))) return translate('Ready', '待接单');
  return translate('In discussion', '讨论中');
}
export function ThreadIcon({ room }: { room: Room }) {
  return room.thread?.finishedAt ? (
    <Check size={15} />
  ) : room.thread?.waiting ? (
    <Clock3 size={14} />
  ) : room.paused ? (
    <Pause size={14} />
  ) : (
    <GitBranch size={15} />
  );
}
export function BranchNav({ room }: { room: Room }) {
  const { tr } = useI18n();
  const active = useWorkspaceStore(
    (s) => !s.draftComposer && s.activeRoomId === room.id && s.centerTab === 'overview',
  );
  const startDraft = useWorkspaceStore((s) => s.startDraft);
  return (
    <div className="branch-nav">
      <button aria-current={active ? 'page' : undefined} onClick={() => overview(room.id)}>
        <Layers size={14} />
        {tr('Overview', '总控工作台')}
      </button>
      {!room.thread?.finishedAt && !room.thread?.waiting && (
        <button
          title={tr('New sub-task', '新建子任务')}
          onClick={() => startDraft({ kind: 'subtask', parentId: room.id })}
        >
          <Plus size={15} />
          {tr('New', '新建')}
        </button>
      )}
    </div>
  );
}
export function BranchBar({ room, rooms }: { room: Room; rooms: Room[] }) {
  const t = room.thread!;
  const parent = rooms.find((r) => r.id === t.parentId);
  const [error, fail] = useState('');
  const { tr } = useI18n();
  const [review, setReview] = useState(false);
  const hasWorktree =
    Boolean(room.workspacePath) &&
    Boolean(parent?.workspacePath) &&
    room.workspacePath !== parent?.workspacePath;

  async function run(op: string) {
    try {
      fail('');
      await change(room.id, { op });
    } catch (e) {
      fail((e as Error).message);
    }
  }

  return (
    <>
      <div className="branch-bar">
        <button title={tr('Parent overview', '返回上级工作台')} onClick={() => overview(t.parentId)}>
          <ArrowUpLeft size={14} />
          <span className="truncate">{parent?.name}</span>
        </button>
        <ChevronRight size={13} />
        <span>
          {t.kind === 'project' ? tr('Sub-project', '子项目') : tr('Thread', '工作线程')} ·{' '}
          {status(room)}
        </span>
        <div className="flex-1" />
        {hasWorktree && (
          <button onClick={() => setReview(true)}>{tr('Review changes', '查看改动')}</button>
        )}
        {t.finishedAt ? (
          <button onClick={() => run('reopen')}>{translate('Reopen', '重新打开')}</button>
        ) : (
          !t.waiting && (
            <>
              <button onClick={() => edit({ op: 'invite', parent: room.id })}>
                {translate('Invite', '邀请成员')}
              </button>
              {t.kind === 'thread' && !parent?.thread && (
                <button onClick={() => run('promote')}>
                  {translate('Promote to sub-project', '转为子项目')}
                </button>
              )}
              <button onClick={() => edit({ op: 'complete', parent: room.id })}>
                {translate('Deliver', '交付成果')}
              </button>
            </>
          )
        )}
      </div>
      {hasWorktree && review && <DeliveryReview room={room} onClose={() => setReview(false)} />}
      {error && <p className="py-1 text-center text-xs text-red-700">{error}</p>}
    </>
  );
}
export function BranchNotice({ room, rooms }: { room: Room; rooms: Room[] }) {
  const t = room.thread!;
  const waiting = rooms.filter((r) => t.dependsOn.includes(r.id) && !r.thread?.finishedAt);
  return (
    <div className="branch-notice">
      {t.pausedByParent ? (
        <b>
          {translate('Resume the parent project first.', '上级项目已暂停，请先在上级项目恢复协作。')}
        </b>
      ) : t.waiting ? (
        <>
          <b>{translate('Waiting for earlier work', '等待前置工作交付')}</b>
          {waiting.map((r) => (
            <button key={r.id} onClick={() => useWorkspaceStore.getState().setActiveRoom(r.id)}>
              {r.name} ↗
            </button>
          ))}
          {t.goal && <p>{t.goal}</p>}
        </>
      ) : (
        <>
          <b>{translate('Delivered to parent project', '已交付到上级项目')}</b>
          <p>{t.summary}</p>
        </>
      )}
    </div>
  );
}
export function Overview({
  room,
  rooms,
  initialSubTab = 'tasks',
}: {
  room: Room;
  rooms: Room[];
  initialSubTab?: 'tasks' | 'timeline' | 'decisions';
}) {
  const startDraft = useWorkspaceStore((s) => s.startDraft);
  return (
    <CompactOverview
      room={room}
      rooms={rooms}
      initialSubTab={initialSubTab}
      onCreateBranch={(r) => startDraft({ kind: 'subtask', parentId: r.id })}
    />
  );
}

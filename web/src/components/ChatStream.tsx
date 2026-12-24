import { modCombo } from './desktopBridge';
import {BranchButton,BranchBar,BranchNotice,Overview} from './Threads';
import {Layers} from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import { useMemo, useState, useCallback, useEffect, useRef, memo, lazy, Suspense } from 'react';
import { CollaborationMenu } from './CollaborationMenu';
import { ApprovalDock } from './ApprovalDock';
import { WriteRecovery } from './WriteRecovery';
import { TeamControls } from './TeamControls';
import { CloudDeliveryCard } from './CloudDeliveryCard';
import { ChatText } from './ChatText';
import {LiveWork} from './LiveWork';
import { managedMode } from '../../../v2/hub-core/contacts.js';
import { ContactBar, useContactView } from './ContactView';
import { useChatHistory } from './useChatHistory';
import { Composer, directMessageMember, mentionMember, replyTo } from './Composer';
import {
  PanelLeft,
  SlidersHorizontal,
  Ellipsis,
  Pause,
  ArrowDown,
  Copy,
  Check,
  UserRound,
  Users,
} from 'lucide-react';
import { projectStatusRequest } from '../project-status';
import { LeadAccountability } from './LeadAccountability';
import { ProjectPhaseBar, ProjectPhasePill } from './ProjectPhaseBar';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Activity,
  ArrowLeft,
  Blocks,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Download,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Lock,
  Menu,
  MessageSquare,
  Pencil,
  Pin,
  Play,
  Plus,
  Reply,
  ArchiveRestore,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { publicMessages, useWorkspaceStore } from '../store';
import { copyToClipboard } from '../clipboard';
import { messageTrash } from '../messageTrash';
import { useI18n } from '../i18n';
import { handleWindowDragDoubleClick, handleWindowDragMouseDown } from '../windowDrag';
import { AgentIcon, WhiteHardHatIcon } from './AgentBadge';
import { AgentUsageMenu, type UsageMenuState } from './AgentUsageMenu';
import { SkillsPopover } from './SkillsPopover';
const RightPanel = lazy(() => import('./RightPanel').then((m) => ({ default: m.RightPanel })));
import type { AgentSeat, ChatMessage, MessageTag, StructuredPayload, TaskStatus } from '../types';

const TAG_STYLE: Record<MessageTag, string> = {
  DECISION: 'bg-purple-50 text-purple-700 ring-1 ring-purple-200',
  STATUS: 'bg-blue-50 text-blue-700 ring-1 ring-blue-200',
  RESULT: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200',
  TODO: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200',
};

const TASK_CYCLE: Record<TaskStatus, TaskStatus> = {
  todo: 'in_progress',
  in_progress: 'review',
  review: 'done',
  done: 'todo',
};

function isAgentOnlineTop(agent: AgentSeat): boolean {
  if (agent.muted) return false;
  return agent.status === 'online' || agent.status === 'waiting' || agent.status === 'working';
}

function PayloadCard({ payload }: { payload: StructuredPayload }) {
  if (payload.kind === 'handoff') {
    return (
      <div className="mt-2.5 rounded-xl border border-blue-200/80 bg-blue-50/40 p-3 text-[11px] text-slate-700">
        <div className="mb-1.5 flex items-center justify-between font-semibold text-blue-800">
          <span>📦 结构化交活 · {payload.taskId}</span>
          <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px]">handoff</span>
        </div>
        {payload.changedFiles.length > 0 && (
          <div>
            改动文件：
            {payload.changedFiles.map((f) => (
              <code key={f} className="mx-0.5 rounded bg-white px-1 py-0.5">
                {f}
              </code>
            ))}
          </div>
        )}
        {payload.artifactRefs && payload.artifactRefs.length > 0 && (
          <div className="mt-1">产物引用：{payload.artifactRefs.join('、')}</div>
        )}
        {payload.remainingItems && payload.remainingItems.length > 0 && (
          <div className="mt-1 text-slate-500">未尽事项：{payload.remainingItems.join('；')}</div>
        )}
      </div>
    );
  }
  if (payload.kind === 'review') {
    const ok = payload.verdict === 'approved';
    return (
      <div
        className={`mt-2.5 rounded-xl border p-3 text-[11px] ${
          ok
            ? 'border-emerald-200 bg-emerald-50/50 text-emerald-900'
            : 'border-rose-200 bg-rose-50/50 text-rose-900'
        }`}
      >
        <div className="mb-1.5 flex items-center justify-between font-semibold">
          <span>
            {ok ? '✅ 验收通过' : '❌ 验收打回'} · {payload.taskId}
          </span>
          <span className="rounded bg-white/80 px-1.5 py-0.5 text-[10px]">
            测试：{payload.testResult.passed ? '通过' : '失败'}
          </span>
        </div>
        <div className="font-mono text-[10px] opacity-80">命令：{payload.testResult.command}</div>
        <div className="mt-1">摘要：{payload.testResult.summary}</div>
        {payload.issues && payload.issues.length > 0 && (
          <div className="mt-1">问题清单：{payload.issues.join('；')}</div>
        )}
      </div>
    );
  }
  if (payload.kind === 'status') {
    return (
      <div className="mt-2.5 rounded-xl border border-slate-200 bg-slate-50/80 p-3 text-[11px] text-slate-700">
        <div className="mb-1 font-semibold text-slate-800">📍 状态同步 · {payload.currentNode}</div>
        <div>下一步：{payload.nextStep}</div>
        {payload.blockers && payload.blockers.length > 0 && (
          <div className="mt-1 text-amber-700">阻塞点：{payload.blockers.join('；')}</div>
        )}
      </div>
    );
  }
  return (
    <div className="mt-2.5 rounded-xl border border-rose-200 bg-rose-50/40 p-3 text-[11px] text-rose-900">
      <div className="mb-1 font-semibold">🚧 分支放弃 · {payload.branchNode}</div>
      <div>尝试过：{payload.tried}</div>
      <div className="mt-0.5 font-medium">放弃原因：{payload.reason}</div>
    </div>
  );
}

const QUICK_REACTIONS = ['👍', '👀', '✅', '🔥', '❤️'];

const MessageBubble = memo(
  function MessageBubble({
    msg,
    userName,
    userAvatar,
    bubbleTheme,
    fontSize,
    roomAgents,
    onMessageResize,
    onEdit,
    onReact,
    onReply,
    onHandoff,
    onForwardMedia,
    onAvatarClick,
    onAvatarDoubleClick,
    onSelectWidgetOption,
  }: {
    msg: ChatMessage;
    userName: string;
    userAvatar: string;
    bubbleTheme: 'blue' | 'green' | 'slate';
    fontSize: 'sm' | 'md' | 'lg';
    roomAgents: AgentSeat[];
    onMessageResize: () => void;
    onEdit: (id: string, content: string) => void;
    onReact: (id: string, emoji: string) => void;
    onReply: (msg: ChatMessage) => void;
    onHandoff: (failureMsg: ChatMessage, targetAgentName: string) => Promise<void>;
    onForwardMedia: (relPath: string, targetAgentName: string) => Promise<void>;
    onAvatarClick: (senderName: string) => void;
    onAvatarDoubleClick: (senderName: string) => void;
    onSelectWidgetOption: (msg: ChatMessage, option: string) => Promise<void>;
  }) {
    const { tr } = useI18n();
    const [toolsOpen, setToolsOpen] = useState(false);
    const [copied, setCopied] = useState(false);
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(msg.content);
    const [retrying, setRetrying] = useState(false);
    const [retryError, setRetryError] = useState('');
    const [pickedWidgetOption, setPickedWidgetOption] = useState<string | null>(null);
    const retryWake = async (failureId = msg.id) => {
      setRetrying(true);
      setRetryError('');
      try {
        const response = await fetch(`/api/rooms/${msg.roomId}/wake-failures/${failureId}/retry`, {
          method: 'POST',
        });
        if (response.ok) setRetrying(false);
        else {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error || '重试请求失败');
        }
      } catch (error) {
        setRetryError(error instanceof Error ? error.message : '重试请求失败');
        setRetrying(false);
      }
    };
    const summarizeReview = async () => {
      setRetrying(true);
      setRetryError('');
      try {
        const response = await fetch(`/api/rooms/${msg.roomId}/reviews/${msg.id}/summarize`, { method: 'POST' });
        const body = await response.json();
        if (!response.ok) throw Error(body.error || tr('Summary unavailable', '汇总失败'));
        useWorkspaceStore.setState({ chatTarget: { room: msg.roomId, id: body.id } });
      } catch (err) {
        setRetryError(err instanceof Error ? err.message : tr('Summary unavailable', '汇总失败'));
      } finally {
        setRetrying(false);
      }
    };
    const handleHandoff = async (targetName: string) => {
      setRetrying(true);
      setRetryError('');
      try {
        await onHandoff(msg, targetName);
      } catch (error) {
        setRetryError(error instanceof Error ? error.message : '换人接力失败');
      } finally {
        setRetrying(false);
      }
    };
    const isHuman = msg.senderType === 'human';
    const isSystem = msg.senderType === 'system';
    const compact = msg.workflowReceipt || msg.tags?.includes('STATUS') || msg.payload?.kind === 'status';
    const label = (tag: MessageTag) => ({
      STATUS: tr('Status', '状态'), DECISION: tr('Decision', '决策'),
      TODO: tr('Todo', '待办'), RESULT: tr('Result', '成果'),
    })[tag];

    const saveEdit = () => {
      if (draft.trim() && draft !== msg.content) {
        onEdit(msg.id, draft);
      }
      setEditing(false);
    };

    const reviewers = msg.requesterSeatId && (msg.routedSeatIds?.length ?? 0) > 1 ? msg.routedSeatIds : undefined;
    const settled = reviewers?.filter(id =>
      ['done', 'failed', 'skipped'].includes(msg.delivery?.[id]?.status ?? '')
    ).length;
    const finished = msg.dispatch && settled === reviewers?.length &&
      reviewers?.every(id=>msg.delivery?.[id]?.finishedAt)
      ? Math.max(...reviewers.map(id=>msg.delivery![id].finishedAt!)) : undefined;
    const seconds=(ms:number)=> (Math.max(0,ms)/1000).toFixed(1)+'s';
    if (isSystem && msg.roundupFor) {
      const [heading, ...lines] = msg.content.split('\n');
      return (
        <details className="review-summary" open={msg.reportOnly||undefined}>
          <summary>{heading}</summary>
          <p>{lines.join('\n')}</p>
          <button type="button" className="underline" onClick={() =>
            useWorkspaceStore.setState({ chatTarget: { room: msg.roomId, id: msg.roundupFor! } })}>
            {heading.startsWith('并行') ? tr('View assignments','查看分工') : tr('View request', '查看会审请求')}
          </button>
        </details>
      );
    }
    if (isSystem) {
      const handoffChoices = msg.wakeFailureAgentId
        ? roomAgents.filter((a) => !a.muted && a.id !== msg.wakeFailureAgentId)
        : [];
      return (
        <div className="system-note flex justify-center py-0.5">
          <div className="max-w-xl rounded-xl bg-black/[0.045] px-4 py-2 text-center text-[11px] leading-relaxed text-slate-500">
            {msg.automation ? (
              <div className="whitespace-pre-wrap break-words">
                <b>{msg.automation.source === 'webhook' ? 'Webhook' : msg.automation.source === 'manual' ? tr('Manual test','手动测试') : tr('Schedule','定时任务')} · {msg.automation.execute ? tr('Authorized','已授权执行') : tr('Notice only','仅通知')}</b>
                <div>{msg.content}</div>
              </div>
            ) : <ChatText text={msg.content} onResize={onMessageResize} />}
            {msg.wakeFailureAgentId && (
              <div className="mt-1.5 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  className="font-medium text-blue-700 underline disabled:opacity-50"
                  disabled={retrying}
                  onClick={() => void retryWake()}
                >
                  {retrying ? tr('Retrying…', '正在处理…') : tr('Retry original message', '重试原消息')}
                </button>
                {handoffChoices.length > 0 && (
                  <select
                    aria-label={tr('Hand off to another member', '换其他成员接力')}
                    value=""
                    disabled={retrying}
                    onChange={(e) => {
                      if (e.target.value) void handleHandoff(e.target.value);
                    }}
                    className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-700 outline-none"
                  >
                    <option value="" disabled>
                      {tr('Hand off…', '换人接力…')}
                    </option>
                    {handoffChoices.map((a) => (
                      <option key={a.id} value={a.name}>
                        {tr(`Assign to @${a.name}`, `转给 @${a.name}`)}
                      </option>
                    ))}
                  </select>
                )}
                {retryError && (
                  <p role="alert" className="w-full text-red-700">
                    {retryError}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div className={'group turn ' + (isHuman ? 'human' : 'agent') + (compact ? ' is-update' : '')}>
        {isHuman ? (
          <span className="turn-avatar" aria-hidden="true">
            {userAvatar ? <img src={userAvatar} alt="" /> : <UserRound size={19} strokeWidth={1.7} />}
          </span>
        ) : (
          <button
            type="button"
            className="turn-avatar"
            aria-label={tr(
              `Click to mention @${msg.senderName}, double-click to send a private message`,
              `单击 @提醒 ${msg.senderName}，双击单独发消息`,
            )}
            title={tr(
              `Click: @${msg.senderName} · Double-click: direct private message`,
              `单击 @提醒 ${msg.senderName} · 双击单独发消息`,
            )}
            onClick={() => onAvatarClick(msg.senderName)}
            onDoubleClick={() => onAvatarDoubleClick(msg.senderName)}
          >
            <AgentIcon clientType={msg.clientType ?? 'custom'} size="md" />
          </button>
        )}
        <div className="turn-stack">
          <div className="turn-head" onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setToolsOpen(false);
          }} onKeyDown={(e) => { if (e.key === 'Escape') setToolsOpen(false); }}>
            <span className="font-medium turn-author">{isHuman ? userName : msg.senderName}</span>
            {msg.whisperTo && (
              <span className="inline-flex items-center gap-0.5 rounded bg-amber-100/80 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                <Lock className="h-2.5 w-2.5" />
                {tr(`Private @${msg.whisperTo}`, `私聊 @${msg.whisperTo}`)}
              </span>
            )}
            {msg.tags && msg.tags.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                {msg.tags.map((tag) => (
                  <span
                    key={tag}
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${TAG_STYLE[tag]}`}
                  >
                    {label(tag)}
                  </span>
                ))}
              </div>
            )}
            <span className="turn-time">
              {new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              {msg.edited ? tr(' · Edited', ' · 已编辑') : ''}
            </span>
            <button type="button" className="turn-more" aria-expanded={toolsOpen}
              aria-label={tr('Message actions', '消息操作')} onClick={() => setToolsOpen(!toolsOpen)}>
              <Ellipsis size={16} />
            </button>
            <div className="turn-actions" data-open={toolsOpen}>
              <button
                title={tr('Copy message', '复制消息')}
                onClick={async () => {
                  if (await copyToClipboard(msg.content)) {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1600);
                  }
                }}
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
              <div className="flex items-center rounded-full border border-slate-200/90 bg-white px-1 py-0.5 shadow-xs">
                {QUICK_REACTIONS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => onReact(msg.id, emoji)}
                    title={tr(`React with ${emoji}`, `贴一个 ${emoji}`)}
                    className="rounded-full px-1 py-0.5 text-[11px] leading-none transition hover:scale-125 hover:bg-slate-100"
                  >
                    {emoji}
                  </button>
                ))}
              </div>
              <BranchButton message={msg}/>
              <button
                type="button"
                onClick={() => onReply(msg)}
                title={tr('Reply to this message', '引用回复这条消息')}
                className="rounded p-1 text-slate-400 hover:bg-black/5 hover:text-blue-600"
              >
                <Reply className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setDraft(msg.content);
                  setEditing((v) => !v);
                }}
                title={tr('Edit message', '编辑消息')}
                className="rounded p-1 text-slate-400 hover:bg-black/5 hover:text-slate-700"
              >
                <Pencil className="h-3 w-3" />
              </button>
            </div>
          </div>

          {editing ? (
            <div className="w-full min-w-0 space-y-2 rounded-2xl bg-white p-3 shadow-sm">
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={4}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white"
              />
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setEditing(false)}
                  className="rounded px-2.5 py-1 text-xs text-slate-500 hover:bg-slate-100"
                >
                  {tr('Cancel', '取消')}
                </button>
                <button
                  onClick={saveEdit}
                  className="rounded bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-500"
                >
                  {tr('Save', '保存')}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className={'turn-body ' + bubbleTheme} data-size={fontSize}>
                {msg.replyTo && (
                  <button type="button" className="turn-quote"
                    title={tr('Jump to original message', '查看原消息')}
                    onClick={() => useWorkspaceStore.setState({ chatTarget: { room: msg.roomId, id: msg.replyTo!.id } })}>
                    <Reply size={12} />
                    <b>{msg.answerFor ? tr('Returned to ', '已回传给 ') : msg.reviewFor ? tr('Review for ', '会审答复 · ') : ''}{msg.replyTo.senderName}</b>
                    <span>{msg.replyTo.preview}</span>
                  </button>
                )}
                <ChatText
                  text={msg.cloudDelivery ? msg.content.split('\n\n本地写入校验\n')[0] : msg.content}
                  onResize={onMessageResize}
                  roomId={msg.roomId}
                  senderName={msg.senderName}
                  forwardTargets={roomAgents
                    .filter((a) => !a.muted && a.name !== msg.senderName)
                    .map((a) => ({ id: a.id, name: a.name }))}
                  onForwardMedia={onForwardMedia}
                />
                {msg.cloudDelivery && <CloudDeliveryCard delivery={msg.cloudDelivery} roomId={msg.roomId} messageId={msg.id} />}
                {msg.interactiveWidgets && msg.interactiveWidgets.length > 0 && (
                  <div className="mt-2.5 space-y-2 border-t border-slate-200/80 pt-2">
                    {msg.interactiveWidgets.map((widget) => (
                      <div key={widget.widgetId} className="space-y-1.5">
                        {widget.title && (
                          <div className="text-[11px] font-semibold text-slate-700">{widget.title}</div>
                        )}
                        <div className="flex flex-wrap gap-1.5">
                          {widget.options.map((opt) => {
                            const chosen = pickedWidgetOption === opt;
                            return (
                              <button
                                key={opt}
                                type="button"
                                disabled={pickedWidgetOption !== null}
                                onClick={async () => {
                                  setPickedWidgetOption(opt);
                                  try {
                                    await onSelectWidgetOption(msg, opt);
                                  } catch {
                                    setPickedWidgetOption(null);
                                  }
                                }}
                                className={`rounded-lg border px-2.5 py-1 text-xs font-medium transition ${
                                  chosen
                                    ? 'border-blue-500 bg-blue-600 text-white'
                                    : 'border-slate-200 bg-white text-slate-800 hover:border-blue-300 hover:bg-blue-50/70 hover:text-blue-700 disabled:opacity-50'
                                }`}
                              >
                                {opt}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {msg.payload && <PayloadCard payload={msg.payload} />}
              </div>
              {(msg.delivery || msg.dispatch || retryError) && (
                <div className="turn-receipts">
                  {msg.dispatch?.filter(row=>row.after?.length && !row.readyAt).map(row=>
                    <span key={row.seat} role="status">
                      {row.name} · {row.blocked ?? (tr('Waiting for ', '等待 ')+row.after!.join('、'))}
                    </span>
                  )}
                  {reviewers && (
                    <div className="review-progress">
                      <b>{msg.dispatch ? tr('Parallel tasks','并行分工') : tr('Review', '多人会审')} · {settled}/{reviewers.length}</b>
                      {finished && <span>{tr('Elapsed','总耗时')} {seconds(finished-msg.createdAt)}</span>}
                      <progress aria-label={tr('Review progress', '会审进度')} value={settled} max={reviewers.length} />
                      {!msg.roundupId && reviewers.some(id => msg.delivery?.[id]?.replyId) && (
                        <button type="button" className="underline" disabled={retrying}
                          title={msg.dispatch?.some(r=>r.after && !r.readyAt && !r.blocked)
                            ? tr('Summarize and skip tasks still waiting for inputs','立即汇总，跳过仍在等前置结果的任务')
                            : tr('Send current results once. Later replies stay in chat.', '立即回传已有结果，后续答复仍留在聊天里，不会再次汇总')}
                          onClick={() => void summarizeReview()}>
                          {msg.dispatch?.some(r=>r.after && !r.readyAt && !r.blocked) ? tr('Skip waiting tasks and summarize','跳过等待中的任务并汇总') : tr('Summarize now', '先汇总')}
                        </button>
                      )}
                      {msg.roundupId && (
                        <button type="button" className="underline" onClick={() =>
                          useWorkspaceStore.setState({ chatTarget: { room: msg.roomId, id: msg.roundupId! } })}>
                          {tr('View summary', '查看汇总')}
                        </button>
                      )}
                    </div>
                  )}
                  {Object.entries(msg.delivery ?? {}).map(([id, delivery]) => {
                    const readyAt = msg.dispatch?.find(row=>row.seat===id)?.readyAt;
                    return (
                    <div
                      key={id}
                      role="status"
                      data-status={delivery.status}
                    >
                      {delivery.name} ·{' '}
                      {
                        {
                          queued: tr('Queued', '待接收'),
                          received: tr('Received', '已接收'),
                          processing: tr('Processing', '处理中'),
                          done: tr('Done', '已回复'),
                          skipped: tr('Passed', '已跳过'),
                          failed: tr('Failed', '未处理'),
                        }[delivery.status]
                      }
                      {msg.dispatch && delivery.receivedAt && <span>
                        {readyAt && <> · {tr('Dependencies','等前置')} {seconds(readyAt-msg.createdAt)}</>}
                        {' · '}{tr('Queue','排队')} {seconds(delivery.receivedAt-(readyAt??msg.createdAt))}
                        {delivery.finishedAt && <> · {tr('Execution','处理')} {seconds(delivery.finishedAt-delivery.receivedAt)}</>}
                      </span>}
                      {delivery.replyId && (
                        <button type="button" className="ml-2 underline" onClick={() =>
                          useWorkspaceStore.setState({chatTarget:{room:msg.roomId,id:delivery.replyId!}})}>
                          {tr('View reply','查看回复')}
                        </button>
                      )}
                      {delivery.failureId && (
                        <button
                          type="button"
                          className="ml-2 underline disabled:opacity-50"
                          disabled={retrying}
                          onClick={() => void retryWake(delivery.failureId)}
                        >
                          {tr('Retry', '重试')}
                        </button>
                      )}
                    </div>
                  );})}
                  {retryError && (
                    <div role="alert" className="text-xs text-red-700">
                      {retryError}
                    </div>
                  )}
                </div>
              )}

              {/* iMessage-style Tapback Reaction Pills */}
              {msg.reactions && Object.keys(msg.reactions).length > 0 && (
                <div
                  className={`mt-1 flex flex-wrap gap-1 ${isHuman ? 'justify-end' : 'justify-start'}`}
                >
                  {Object.entries(msg.reactions).map(([emoji, actors]) => {
                    const mine = actors.some(
                      (a) => a.toLowerCase() === (userName || '我').toLowerCase(),
                    );
                    return (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() => onReact(msg.id, emoji)}
                        title={tr(`${actors.join(', ')} reacted with ${emoji} (click to toggle)`, `${actors.join('、')} 贴了 ${emoji}（点击切换）`)}
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] shadow-2xs transition hover:scale-105 ${
                          mine
                            ? 'border-blue-300 bg-blue-50 font-medium text-blue-700'
                            : 'border-slate-200/90 bg-white text-slate-600 hover:bg-slate-50'
                        }`}
                      >
                        <span>{emoji}</span>
                        <span className="max-w-[90px] truncate text-[10px]">
                          {actors.length === 1 ? actors[0] : actors.length}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  },
  (prev, next) =>
    prev.userName === next.userName &&
    prev.userAvatar === next.userAvatar &&
    prev.bubbleTheme === next.bubbleTheme &&
    prev.fontSize === next.fontSize &&
    prev.onEdit === next.onEdit &&
    prev.onReact === next.onReact &&
    prev.onReply === next.onReply &&
    prev.onHandoff === next.onHandoff &&
    prev.onForwardMedia === next.onForwardMedia &&
    prev.onAvatarClick === next.onAvatarClick &&
    prev.onAvatarDoubleClick === next.onAvatarDoubleClick &&
    prev.onSelectWidgetOption === next.onSelectWidgetOption &&
    prev.roomAgents.length === next.roomAgents.length &&
    prev.roomAgents.every((a, i) => a.id === next.roomAgents[i]?.id && a.name === next.roomAgents[i]?.name && a.muted === next.roomAgents[i]?.muted) &&
    (prev.msg === next.msg || JSON.stringify(prev.msg) === JSON.stringify(next.msg)),
);

export function ChatStream({ collapsed, onExpand }: { collapsed: boolean; onExpand: () => void }) {
  const { tr } = useI18n();
  const {
    rooms,
    agents,
    messages,
    tasks,
    artifacts,
    mapNodes,
    activeRoomId,
    selectedAgentId,
    centerTab,
    userName,
    prefs,
    setCenterTab,
    selectAgent,
    setShowConnectModal,
    setMobileSidebarOpen,
    updateRoom,
    sendHumanMessage,
    editMessage,
    toggleReaction,
    clearRoomMessages,
    createTask,
    updateTask,
  } = useWorkspaceStore(
    useShallow((s) => ({
      rooms: s.rooms,
      agents: s.agents,
      messages: s.messages,
      tasks: s.tasks,
      artifacts: s.artifacts,
      mapNodes: s.mapNodes,
      activeRoomId: s.activeRoomId,
      selectedAgentId: s.selectedAgentId,
      centerTab: s.centerTab,
      userName: s.userName,
      prefs: s.prefs,
      setCenterTab: s.setCenterTab,
      selectAgent: s.selectAgent,
      setShowConnectModal: s.setShowConnectModal,
      setMobileSidebarOpen: s.setMobileSidebarOpen,
      updateRoom: s.updateRoom,
      sendHumanMessage: s.sendHumanMessage,
      editMessage: s.editMessage,
      toggleReaction: s.toggleReaction,
      clearRoomMessages: s.clearRoomMessages,
      createTask: s.createTask,
      updateTask: s.updateTask,
    })),
  );

  const draftKey = JSON.stringify([activeRoomId, selectedAgentId]);
  const onReply = useCallback((m: ChatMessage) => replyTo(draftKey, m), [draftKey]);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [showMembers, setShowMembers] = useState(false);
  const [showSkills, setShowSkills] = useState(false);
  const [museDock,setMuseDock] = useState<HTMLDivElement|null>(null);
  const [usageMenu, setUsageMenu] = useState<UsageMenuState | null>(null);
  const [statusDocExpanded, setStatusDocExpanded] = useState(false);
  const [statusDocHint, setStatusDocHint] = useState('');
  const [activeTagFilter, setActiveTagFilter] = useState<MessageTag | 'ALL'>('ALL');
  const [copiedDecisions, setCopiedDecisions] = useState(false);
  const [dmTaskTitle, setDmTaskTitle] = useState('');
  const [showDmTasks, setShowDmTasks] = useState(false);
  const [showClearMenu, setShowClearMenu] = useState(false);
  const [filesDrawerOpen, setFilesDrawerOpen] = useState(false);
  const [chatToast, setChatToast] = useState('');
  const resourceCount = useWorkspaceStore((s) => s.resources.filter((r) => r.roomId === activeRoomId).length);
  const publicHistory = useMemo(
    () => publicMessages(messages.filter((m) => m.roomId === activeRoomId)),
    [messages, activeRoomId],
  );
  const allStreams = useWorkspaceStore(
    useShallow((s) =>
      s.centerTab === 'chat'
        ? Object.values(s.activeStreams).filter(
            (stream) =>
              stream.roomId === activeRoomId && !(stream.whisperSeatId && stream.replyingToHuman === false) &&
              (!selectedAgentId || stream.agentId === selectedAgentId),
          )
        : [],
    ),
  );

  const handleExportRoomMarkdown = async () => {
    try {
      const saveRes = await fetch(`/api/rooms/${activeRoomId}/export-markdown/save`, { method: 'POST' });
      if (saveRes.ok) {
        const saved = (await saveRes.json()) as { ok?: boolean; filename?: string; savedPath?: string };
        if (saved.ok && saved.filename) {
          setChatToast(tr(`Saved to Downloads: ${saved.filename}`, `已保存到下载文件夹：${saved.filename}`));
          setTimeout(() => setChatToast(''), 3000);
          return;
        }
      }
      const res = await fetch(`/api/rooms/${activeRoomId}/export-markdown`);
      if (!res.ok) throw Error();
      const data = (await res.json()) as { filename: string; markdown: string };
      await copyToClipboard(data.markdown);
      setChatToast(tr(`Copied Markdown (${data.filename})`, `已复制讨论纪要（${data.filename}）`));
      setTimeout(() => setChatToast(''), 2600);
    } catch {
      setChatToast(tr('Could not export public minutes.', '导出公开纪要失败。'));
      setTimeout(() => setChatToast(''), 3500);
    }
  };

  const handleClearChat = async (action: 'archive' | 'trash' | 'delete') => {
    if (!room) return;
    if (
      !window.confirm(
        action === 'trash'
          ? tr(
              `Move ${publicHistory.length} public messages from “${room?.name}” to local Trash? Restore them in Settings → Archive within 7 days. Private messages and their replies stay in chat.`,
              `将「${room?.name}」的 ${publicHistory.length} 条公开消息移入本机回收站？7 天内可在设置 → 存档管理恢复，逾期自动删除。私聊及其引用将保留。`,
            )
          : action === 'archive'
          ? tr(
              `Archive ${publicHistory.length} public messages from “${room?.name}” to shared files and clear them? Members can read the minutes. Private messages and their replies stay in chat.`,
              `将「${room?.name}」的 ${publicHistory.length} 条公开消息归档到共享资料并清空？成员可阅读纪要。私聊及其引用将保留在原对话。`,
            )
          : tr(
              `Permanently delete ${publicHistory.length} public messages in “${room?.name}”? Private messages and their replies stay in chat. This cannot be undone.`,
              `永久清空「${room?.name}」的 ${publicHistory.length} 条公开消息？私聊及其引用将保留。此操作无法撤销。`,
            ),
      )
    )
      return;
    setShowClearMenu(false);
    try {
      const res = action === 'trash'
        ? await messageTrash({
            op: 'move', roomId: activeRoomId, expectedSeq: room.seqCounter, expectedCount: publicHistory.length,
          })
        : await clearRoomMessages(activeRoomId, action === 'archive');
      if (activeRoomId !== useWorkspaceStore.getState().activeRoomId) return;
      setChatToast(
        action === 'trash'
          ? tr(`Moved ${res.clearedCount} public messages to Trash. Restore in Settings → Archive within 7 days.`,
              `已将 ${res.clearedCount} 条公开消息移入回收站。7 天内可在设置 → 存档管理恢复。`)
          : res.archivedResourceId
          ? tr(`Archived ${res.clearedCount} public messages. Kept ${res.retainedCount}.`,
              `已归档并清空 ${res.clearedCount} 条公开消息，保留 ${res.retainedCount} 条。`)
          : tr(`Cleared ${res.clearedCount} public messages. Kept ${res.retainedCount}.`,
              `已清空 ${res.clearedCount} 条公开消息，保留 ${res.retainedCount} 条。`),
      );
      if (res.archivedResourceId) {
        useWorkspaceStore.setState({
          centerTab: 'folder',
          libraryTarget: { room: activeRoomId, kind: 'resource', id: res.archivedResourceId },
        });
      }
    } catch (err) {
      setChatToast(err instanceof Error && !(err instanceof TypeError) ? err.message :
        tr('Could not confirm this change. Check the connection.', '无法确认操作结果，请检查连接。'));
    }
    setTimeout(() => setChatToast(''), 4500);
  };

  const room = rooms.find((r) => r.id === activeRoomId);
  const roomAgents = useMemo(
    () => agents.filter((a) => a.roomId === activeRoomId),
    [agents, activeRoomId],
  );
  const focusedAgent = useMemo(
    () => (selectedAgentId ? (roomAgents.find((a) => a.id === selectedAgentId) ?? null) : null),
    [selectedAgentId, roomAgents],
  );
  const avatarClickTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (avatarClickTimerRef.current !== null) {
        window.clearTimeout(avatarClickTimerRef.current);
      }
    };
  }, []);
  const handleAvatarClick = useCallback(
    (senderName: string) => {
      if (avatarClickTimerRef.current !== null) {
        window.clearTimeout(avatarClickTimerRef.current);
      }
      avatarClickTimerRef.current = window.setTimeout(() => {
        avatarClickTimerRef.current = null;
        mentionMember(draftKey, senderName);
      }, 220);
    },
    [draftKey],
  );
  const handleSelectWidgetOption = useCallback(
    async (sourceMsg: ChatMessage, option: string) => {
      if (!room) return;
      const body = `@${sourceMsg.senderName} ${option}`;
      await sendHumanMessage(room.id, body, sourceMsg.whisperTo ? sourceMsg.senderName : undefined, sourceMsg.id);
    },
    [room, sendHumanMessage],
  );
  const handleAvatarDoubleClick = useCallback(
    (senderName: string) => {
      if (avatarClickTimerRef.current !== null) {
        window.clearTimeout(avatarClickTimerRef.current);
        avatarClickTimerRef.current = null;
      }
      const target = roomAgents.find(
        (a) => !a.muted && a.name.toLowerCase() === senderName.toLowerCase(),
      );
      if (target) {
        directMessageMember(draftKey, target.id, Boolean(focusedAgent));
        return;
      }
      setChatToast(tr(`${senderName} is muted or unavailable for private messaging`, `${senderName} 当前已静音或不在房间内，无法单独发消息`));
      setTimeout(() => setChatToast(''), 2400);
    },
    [draftKey, roomAgents, focusedAgent, tr],
  );

  const focusedAgentTasks = useMemo(() => {
    if (!focusedAgent) return [];
    const lower = focusedAgent.name.toLowerCase();
    return tasks.filter((t) => t.roomId === activeRoomId && t.assignee?.toLowerCase() === lower);
  }, [tasks, activeRoomId, focusedAgent]);

  const matchingMessages = useMemo(() => {
    const all = messages.filter((m) => {
      if (m.roomId !== activeRoomId) return false;
      if (!m.whisperTo || m.senderType !== 'agent') return true;
      const recipient = m.whisperTo.toLowerCase();
      return ['human', userName.toLowerCase(), '我'].includes(recipient) ||
        (m.replyTo?.senderType === 'human' && m.replyTo.senderName.toLowerCase() === recipient);
    });
    if (focusedAgent) {
      const lower = focusedAgent.name.toLowerCase();
      const prefix = lower.split(/[-_\s]/)[0];
      return all.filter((m) => {
        if (m.senderName.toLowerCase() === lower) return true;
        if (m.whisperTo) return m.whisperTo.toLowerCase() === lower;
        if (
          m.mentions.some(
            (x) => x.toLowerCase() === lower || (prefix.length >= 3 && x.toLowerCase() === prefix),
          )
        ) {
          return true;
        }
        // Also include system activity logs about what this agent did (file edits, task updates)
        if (m.senderType === 'system' && m.content.toLowerCase().includes(lower)) {
          return true;
        }
        return false;
      });
    }
    if (activeTagFilter === 'ALL') return all;
    return all.filter((m) => (m.tags ?? []).includes(activeTagFilter));
  }, [messages, activeRoomId, activeTagFilter, focusedAgent, userName]);

  const view = useContactView(room, roomAgents, matchingMessages, allStreams, userName, !!focusedAgent);
  const roomMessages = view.visibleMessages;
  const roomStreams = view.streams;

  const focusedAgentArtifactCount = useMemo(() => {
    if (!focusedAgent) return 0;
    const lower = focusedAgent.name.toLowerCase();
    return artifacts.filter(
      (a) => a.roomId === activeRoomId && a.versions.some((v) => v.author.toLowerCase() === lower),
    ).length;
  }, [artifacts, activeRoomId, focusedAgent]);

  const decisionCount = useMemo(
    () =>
      publicHistory.filter((m) => (m.tags ?? []).includes('DECISION')).length,
    [publicHistory],
  );
  const statusArtifact = useMemo(
    () =>
      artifacts.find((a) => a.roomId === activeRoomId && (a.pinned || a.title === '项目状态.md')) ??
      null,
    [artifacts, activeRoomId],
  );
  const latestStatusVersion = statusArtifact
    ? statusArtifact.versions[statusArtifact.versions.length - 1]
    : null;
  const mapNodeCount = useMemo(
    () => mapNodes.filter((n) => n.roomId === activeRoomId).length,
    [mapNodes, activeRoomId],
  );
  const boundFolderCount =
    room?.workspacePaths && room.workspacePaths.length > 0
      ? room.workspacePaths.length
      : room?.workspacePath
        ? 1
        : 0;
  const isChatMode = room
    ? !room.thread &&
      boundFolderCount === 0 &&
      !rooms.some((r) => r.thread?.parentId === room.id)
    : false;
  const [upgradingFolder, setUpgradingFolder] = useState(false);
  const handleUpgradeToWorkMode = async () => {
    if (!room || upgradingFolder) return;
    setUpgradingFolder(true);
    try {
      const res = await fetch('/api/system/pick-folder', { method: 'POST' });
      const data = await res.json();
      if (data.ok && data.path) {
        const folderName = String(data.path).split('/').filter(Boolean).pop();
        const shouldRename = room.name.startsWith('新对话') && folderName;
        await updateRoom(room.id, {
          workspacePath: data.path,
          workspacePaths: [data.path],
          ...(shouldRename ? { name: folderName } : {}),
        });
      }
    } finally {
      setUpgradingFolder(false);
    }
  };

  const {
    scroller,
    onScroll,
    onMessageResize,
    first,
    page,
    hasNext,
    remaining,
    away,
    newCount,
    previous,
    next,
    latest,
    reset,
  } = useChatHistory(
    draftKey + view.key,
    activeRoomId,
    centerTab === 'chat' && !!room,
    roomMessages,
    activeTagFilter,
    setActiveTagFilter,
  );

  const workingAgents = roomAgents.filter(
    (a) =>
      !a.muted &&
      a.status === 'working' &&
      (!focusedAgent || focusedAgent.id === a.id) &&
      (!view.filtered || view.contactIds.has(a.id)) &&
      !allStreams.some((s) => s.agentId === a.id),
  );
  const isAnyStreaming = roomStreams.length > 0 || workingAgents.length > 0;

  const abortGeneration = useCallback(
    async (agentId?: string) => {
      if (!room) return;
      await fetch(`/api/rooms/${room.id}/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(agentId ? { agentId } : {}),
      }).catch(() => {});
    },
    [room],
  );

  const handleHandoff = useCallback(
    async (failureMsg: ChatMessage, targetName: string) => {
      if (!room) return;
      const origId = failureMsg.replyTo?.id;
      const orig = origId ? messages.find((m) => m.id === origId) : undefined;
      const rawBody = orig?.content ?? failureMsg.replyTo?.preview ?? '';
      if (!rawBody.trim()) throw new Error('找不到原消息内容，请手动重新发送。');
      const cleaned = rawBody.replace(/^@\S+\s+/, '').trim() || rawBody.trim();
      const sent = await sendHumanMessage(
        room.id,
        `@${targetName} ${cleaned}`,
        failureMsg.whisperTo || orig?.whisperTo ? targetName : undefined,
      );
      if (!sent) throw new Error('转交消息未能发出');
    },
    [room, messages, sendHumanMessage],
  );

  const handleForwardMedia = useCallback(
    async (relPath: string, targetName: string) => {
      if (!room) return;
      await sendHumanMessage(
        room.id,
        `@${targetName} 请查看并处理这个文件：[media: ${relPath}]`,
        focusedAgent?.name === targetName ? targetName : undefined,
      );
    },
    [room, sendHumanMessage, focusedAgent],
  );

  if (!room) {
    return (
      <main className="flex flex-1 items-center justify-center text-xs text-slate-500">
        正在加载项目...
      </main>
    );
  }

  const hasCoordinator = managedMode(room.mode ?? 'orchestrated');
  const currentLead = hasCoordinator ? room.leadName || 'Human' : 'Human';
  const openSteps = room.team?.tasks.filter((t) => !['done', 'cancelled'].includes(t.phase)) ?? [];
  const handleAskLeadUpdateStatus = async () => {
    setStatusDocHint('');
    if (!currentLead || currentLead === 'Human') {
      setStatusDocHint(tr('Assign an AI lead first.', '请先指定一位 AI 包工头。'));
      return;
    }
    if (room.paused) {
      setStatusDocHint(tr('Resume room first.', '请先恢复协作。'));
      return;
    }
    try {
      const sent = await sendHumanMessage(room.id, projectStatusRequest(currentLead));
      setStatusDocHint(
        sent
          ? tr(`Requested @${currentLead} to update status`, `已通知 @${currentLead} 更新状态`)
          : tr('Cancelled', '已取消'),
      );
    } catch {
      setStatusDocHint(tr('Request failed. Please retry.', '请求失败，请重试。'));
    }
    setTimeout(() => setStatusDocHint(''), 3000);
  };

  const handleExportDecisions = async () => {
    const res = await fetch(`/api/rooms/${activeRoomId}/decisions`);
    if (!res.ok) return;
    const data = await res.json();
    await copyToClipboard(data.markdown || '');
    setCopiedDecisions(true);
    setTimeout(() => setCopiedDecisions(false), 1800);
  };

  const handleCreateDmTask = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!focusedAgent || !dmTaskTitle.trim()) return;
    await createTask(room.id, {
      title: dmTaskTitle.trim(),
      assignee: focusedAgent.name,
      priority: 'medium',
    });
    setDmTaskTitle('');
    setShowDmTasks(true);
  };

  return (
    <main
      className={'tynk-main ' + (centerTab === 'chat' && prefs.chatBg === 'gray' ? 'muted-canvas' : '')}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
          setShowClearMenu(false);
          setShowMembers(false);
          setShowSkills(false);
          setToolsOpen(false);
          setFilesDrawerOpen(false);
          if (centerTab === 'folder') setCenterTab('chat');
        }
      }}
    >
      <header
        className="workspace-bar"
        data-sidebar-collapsed={collapsed ? 'true' : undefined}
        onMouseDown={handleWindowDragMouseDown}
        onDoubleClick={handleWindowDragDoubleClick}
      >
        <div className="workspace-title">
          <button
            type="button"
            onClick={() => setMobileSidebarOpen(true)}
            title={tr('Open sidebar', '打开侧栏')}
            className="icon-btn md:hidden"
          >
            <Menu size={18} />
          </button>
          {collapsed && (
            <button className="icon-btn hidden md:flex" title={tr(`Expand sidebar  ${modCombo('B')}`, `展开侧栏  ${modCombo('B')}`)} onClick={onExpand}>
              <PanelLeft size={18} />
            </button>
          )}
          {focusedAgent && (
            <button className="icon-btn" onClick={() => selectAgent(room.id, null)} title={tr('Back to room', '返回群聊')}>
              <ArrowLeft size={18} />
            </button>
          )}
          {focusedAgent && <AgentIcon clientType={focusedAgent.clientType} />}
          <h1 title={room.name} className="truncate">
            {focusedAgent?.name ?? room.name}
          </h1>
          {focusedAgent && (
            <span className="hidden truncate text-xs text-neutral-500 lg:block">
              {room.name} · {tr(`${focusedAgent.messageCount} msgs`, `发言 ${focusedAgent.messageCount}`)} · {tr(`${focusedAgentArtifactCount} docs`, `产出 ${focusedAgentArtifactCount}`)}
            </span>
          )}
        </div>
        {focusedAgent ? (
          <button className="text-xs font-medium text-slate-600 hover:text-slate-900" onClick={() => setShowDmTasks((v) => !v)}>
            {tr(`Tasks (${focusedAgentTasks.length})`, `任务 (${focusedAgentTasks.length})`)}
          </button>
        ) : (
          <>
            {isChatMode ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={upgradingFolder}
                  onClick={() => void handleUpgradeToWorkMode()}
                  title={tr('Bind a folder to upgrade into a project', '绑定文件夹转为项目')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-blue-300 hover:bg-blue-50/50 hover:text-blue-700 disabled:opacity-50"
                >
                  <FolderPlus size={14} />
                  <span>{upgradingFolder ? tr('Picking…', '选择中…') : tr('Folder', '文件夹')}</span>
                </button>
              </div>
            ) : (
              <nav aria-label={tr('Project views', '项目视图')}>
                {(
                  [
                    ['chat', tr('Chat', '对话'), MessageSquare, 0, centerTab === 'chat' || centerTab === 'folder'],
                    [
                      'overview',
                      tr('Overview', '总控'),
                      Layers,
                      openSteps.length,
                      centerTab === 'overview' || centerTab === 'progress' || centerTab === 'map',
                    ],
                  ] as const
                ).map(([tab, name, Icon, count, active], i) => (
                  <button
                    key={tab}
                    aria-current={active ? 'page' : undefined}
                    onClick={() => {
                      setCenterTab(tab);
                      setToolsOpen(false);
                    }}
                    title={name + '  ' + modCombo(String(i === 0 ? 1 : 5))}
                  >
                    <Icon size={15} />
                    {name}
                    {count > 0 && <small>{count}</small>}
                  </button>
                ))}
              </nav>
            )}
            <div className="project-actions">
              {centerTab === 'chat' && <CollaborationMenu key={room.id} room={room} dock={focusedAgent ? null : museDock} />}
              <button
                className="icon-btn"
                title={tr('Members', '项目成员')}
                onClick={() => {
                  setShowMembers((v) => !v);
                  setShowSkills(false);
                  setShowClearMenu(false);
                }}
              >
                <Users size={16} />
                {roomAgents.length}
              </button>
              {centerTab === 'chat' && (
                <button
                  className="icon-btn"
                  aria-pressed={toolsOpen}
                  onClick={() => setToolsOpen((v) => !v)}
                  title={tr('Filter & status', '筛选与状态')}
                >
                  <SlidersHorizontal size={16} />
                </button>
              )}
              <div className="relative">
                <button
                  className={`icon-btn ${(room.enabledSkills?.length ?? 0) > 0 || room.paused ? '!text-blue-600' : ''}`}
                  title={tr('More', '更多')}
                  onClick={() => {
                    setShowClearMenu((v) => !v);
                    setShowMembers(false);
                    setShowSkills(false);
                  }}
                >
                  <Ellipsis size={18} />
                </button>
                {showSkills && (
                  <SkillsPopover
                    roomId={room.id}
                    enabledIds={room.enabledSkills ?? []}
                    onToggle={(skillId) => {
                      const current = room.enabledSkills ?? [];
                      const next = current.includes(skillId)
                        ? current.filter((id) => id !== skillId)
                        : [...current, skillId];
                      void updateRoom(room.id, { enabledSkills: next });
                    }}
                    onClear={() => void updateRoom(room.id, { enabledSkills: [] })}
                    onClose={() => setShowSkills(false)}
                  />
                )}
              </div>
              {(showClearMenu || showMembers) && (
                <>
                  <div
                    className="fixed inset-0 z-20"
                    onClick={() => {
                      setShowMembers(false);
                      setShowClearMenu(false);
                    }}
                  />
                  <div className="project-menu">
                    {showMembers ? (
                      <>
                        {roomAgents.map((agent) => (
                          <button
                            key={agent.id}
                            onClick={() => selectAgent(room.id, agent.id)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              setShowMembers(false);
                              setUsageMenu({ agent, x: e.clientX, y: e.clientY });
                            }}
                          >
                            <AgentIcon clientType={agent.clientType} size="xs" />
                            <span className="truncate">{agent.name}</span>
                            {agent.name === currentLead && <WhiteHardHatIcon />}
                            <span
                              title={
                                isAgentOnlineTop(agent)
                                  ? agent.status === 'working'
                                    ? tr('Working', '工作中')
                                    : tr('Online', '在线')
                                  : tr('Offline', '离线')
                              }
                              className={`ml-auto h-2 w-2 shrink-0 rounded-full ${
                                isAgentOnlineTop(agent)
                                  ? agent.status === 'working'
                                    ? 'bg-emerald-500 animate-pulse'
                                    : 'bg-emerald-500'
                                  : 'bg-slate-300'
                              }`}
                            />
                          </button>
                        ))}
                        <button
                          onClick={() => {
                            setShowMembers(false);
                            setShowConnectModal(true, room.id);
                          }}
                        >
                          <Plus size={16} />
                          {tr('Add member', '添加成员')}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          onClick={() => {
                            setShowClearMenu(false);
                            setShowSkills(true);
                          }}
                        >
                          <Blocks size={15} />
                          <span>{tr('Skills', '项目技能')}</span>
                          {(room.enabledSkills?.length ?? 0) > 0 && (
                            <span className="ml-auto rounded-full bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-600">
                              {room.enabledSkills?.length}
                            </span>
                          )}
                        </button>
                        {!room.thread?.finishedAt && !room.thread?.pausedByParent && (
                          <button
                            onClick={() => {
                              setShowClearMenu(false);
                              void updateRoom(
                                room.id,
                                room.paused ? { paused: false, autoTurnsUsed: 0 } : { paused: true },
                              );
                            }}
                          >
                            {room.paused ? <Play size={15} /> : <Pause size={15} />}
                            {room.paused ? tr('Resume collaboration', '恢复协作') : tr('Pause collaboration', '暂停协作')}
                          </button>
                        )}
                        <div className="my-1 border-t border-slate-100" />
                        <button
                          onClick={() => {
                            setShowClearMenu(false);
                            void handleExportRoomMarkdown();
                          }}
                        >
                          <Download size={15} />
                          {tr('Export public minutes', '导出公开纪要')}
                        </button>
                        <button disabled={!publicHistory.length} onClick={() => void handleClearChat('archive')}>
                          <FolderOpen size={15} />
                          {tr('Archive public chat', '归档并清空公开消息')}
                        </button>
                        <button disabled={!publicHistory.length} onClick={() => void handleClearChat('trash')}>
                          <ArchiveRestore size={15} />
                          {tr('Move to Trash · 7 days', '移入回收站 · 7 天')}
                        </button>
                        <button className="text-red-700" disabled={!publicHistory.length} onClick={() => void handleClearChat('delete')}>
                          <Trash2 size={15} />
                          {tr('Delete public chat', '永久清空公开消息')}
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </header>

      {!room.paused && room.turnLock > 0 && room.autoTurnsUsed >= room.turnLock && (
        <div
          role="status"
          className="border-b border-amber-200 bg-amber-50 px-5 py-2 text-xs text-amber-800"
        >
          已到本轮 {room.turnLock} 条自动协作上限。发一条新消息即可继续。
        </div>
      )}

      {room.thread && !focusedAgent && <BranchBar room={room} rooms={rooms} />}
      {centerTab === 'chat' && !focusedAgent && room.team && openSteps.length > 0 && !room.paused && (
        <LiveWork team={room.team} />
      )}
      {/* Paused Banner */}
      {room.paused && !room.thread?.finishedAt && !room.thread?.pausedByParent && (
        <div className="flex items-center justify-between gap-2 border-b border-amber-100 bg-amber-50/70 px-5 py-2 text-xs text-amber-900">
          <span>协作已暂停，成员暂不接单。</span>
          <button
            onClick={() => updateRoom(room.id, { paused: false, autoTurnsUsed: 0 })}
            className="shrink-0 rounded-md bg-amber-200/70 px-2.5 py-1 font-medium text-amber-900 hover:bg-amber-200"
          >
            恢复协作
          </button>
        </div>
      )}

      {/* Unified 2-tab Center Views: 对话 / 总控（资料库通过聊天口抽屉打开） */}
      {(centerTab === 'progress' || centerTab === 'map') && !focusedAgent ? (
        <Suspense fallback={null}><RightPanel key={centerTab} /></Suspense>
      ) : centerTab === 'overview' && !focusedAgent ? (
        <Overview
          room={room}
          rooms={rooms}

        />
      ) : (
        <>
          {/* 1-on-1 Mode: Collapsible Quick Task Assignment Strip */}
          {focusedAgent && showDmTasks && (
            <div className="border-b border-slate-200/80 bg-[#f8f9fb] px-5 py-3">
              <div className="mx-auto max-w-3xl space-y-2.5">
                <form onSubmit={handleCreateDmTask} className="flex gap-2">
                  <input
                    value={dmTaskTitle}
                    onChange={(e) => setDmTaskTitle(e.target.value)}
                    placeholder={tr(`Assign a task to ${focusedAgent.name}…`, `给 ${focusedAgent.name} 布置新任务…`)}
                    className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500"
                  />
                  <button
                    type="submit"
                    className="shrink-0 rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-700"
                  >
                    + {tr('Add Task', '布置任务')}
                  </button>
                </form>

                {focusedAgentTasks.length > 0 && (
                  <div className="space-y-1">
                    {focusedAgentTasks.map((t) => (
                      <div
                        key={t.id}
                        className="flex items-center justify-between rounded-lg border border-slate-200/80 bg-white px-3 py-1.5 text-xs"
                      >
                        <button
                          onClick={() => void updateTask(t.id, { status: TASK_CYCLE[t.status] })}
                          className="flex items-center gap-2 text-left"
                        >
                          {t.status === 'done' ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                          ) : t.status === 'in_progress' ? (
                            <Clock className="h-3.5 w-3.5 text-amber-500" />
                          ) : (
                            <Circle className="h-3.5 w-3.5 text-slate-400" />
                          )}
                          <span
                            className={
                              t.status === 'done' ? 'text-slate-400 line-through' : 'text-slate-800'
                            }
                          >
                            {t.title}
                          </span>
                        </button>
                        <span className="text-[10px] text-slate-400">
                          {t.status === 'done'
                            ? tr('Done', '已完成')
                            : t.status === 'in_progress'
                              ? tr('Active', '进行中')
                              : t.status === 'review'
                                ? tr('Review', '待验收')
                                : tr('Todo', '待开始')}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {!focusedAgent && (!isChatMode || roomAgents.length > 1) && (
            <ContactBar
              room={room}
              agents={roomAgents}
              view={view}
              onChangeView={() => { view.toggle(); reset(); }}
              statusSlot={
                !isChatMode ? (
                  <ProjectPhasePill
                    room={room}
                    agents={roomAgents}
                    tasks={tasks.filter((t) => t.roomId === room.id)}
                    latestStatus={latestStatusVersion}
                    onOpenStatus={() => {
                      setToolsOpen((v) => !v);
                      setStatusDocExpanded(true);
                    }}
                  />
                ) : undefined
              }
            />
          )}
          {/* Project status and conversation filters */}
          {!focusedAgent && !toolsOpen && activeTagFilter !== 'ALL' && (
            <button className="history-btn" onClick={latest}>
              {tr(`Clear filter · ${activeTagFilter} ×`, `清除筛选 · ${activeTagFilter} ×`)}
            </button>
          )}
          {!focusedAgent && toolsOpen && (
            <div className="max-h-[40vh] overflow-auto border-b border-neutral-200 bg-white">
              {!isChatMode && (
                <ProjectPhaseBar
                  room={room}
                  agents={roomAgents}
                  tasks={tasks.filter((t) => t.roomId === room.id)}
                  latestStatus={latestStatusVersion}
                  onOpenStatus={() => setStatusDocExpanded((v) => !v)}
                />
              )}
              <div className="px-5 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setStatusDocExpanded((v) => !v)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50/70 px-2.5 py-1 text-xs font-medium text-blue-800 transition hover:bg-blue-100/70"
                  >
                    <Pin className="h-3 w-3 text-blue-600" />
                    <span>{tr('Project Status', '项目状态.md')}</span>
                    {statusArtifact && (
                      <span className="rounded bg-white/80 px-1 text-[10px] text-blue-600">
                        v{statusArtifact.currentVersion}
                      </span>
                    )}
                    {statusDocExpanded ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronRight className="h-3 w-3" />
                    )}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  {(['ALL', 'DECISION', 'STATUS', 'RESULT', 'TODO'] as const).map((tag) => (
                    <button
                      key={tag}
                      onClick={() => {
                        reset();
                        setActiveTagFilter(tag);
                      }}
                      className={`rounded-md px-2 py-0.5 text-[10px] font-medium transition ${
                        activeTagFilter === tag
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      {
                        {
                          ALL: tr('All', '全部'),
                          DECISION: tr('Decision', '决策'),
                          STATUS: tr('Status', '状态'),
                          RESULT: tr('Result', '成果'),
                          TODO: tr('Todo', '待办'),
                        }[tag]
                      }
                    </button>
                  ))}
                  {decisionCount > 0 && (
                    <button
                      onClick={() => void handleExportDecisions()}
                      className="ml-1 inline-flex items-center gap-1 rounded-md border border-purple-200 bg-purple-50 px-2 py-0.5 text-[10px] font-medium text-purple-700 hover:bg-purple-100"
                    >
                      <Download className="h-3 w-3" />
                      {copiedDecisions ? tr('Copied', '已复制') : tr(`Decisions (${decisionCount})`, `决策 (${decisionCount})`)}
                    </button>
                  )}
                </div>
              </div>

              {hasCoordinator && <LeadAccountability key={room.id} room={room} tasks={tasks} />}

              {statusDocExpanded && !latestStatusVersion && (
                <div className="p-2 text-xs text-neutral-600">
                  {tr('No project status yet. ', '尚无项目状态记录。')}
                  {hasCoordinator && <button className="underline" onClick={handleAskLeadUpdateStatus}>
                    {tr('Ask lead to update', '请统筹人更新')}
                  </button>}
                  {statusDocHint}
                </div>
              )}
              {statusDocExpanded && latestStatusVersion && (
                <div className="mt-2.5 rounded-xl border border-blue-200/80 bg-[#f8fbff] p-3.5">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="flex items-center gap-1.5 text-[11px] font-semibold text-blue-900">
                      <WhiteHardHatIcon className="h-4 w-4" />
                      {tr(
                        `Maintained by lead · updated by ${latestStatusVersion.author} at `,
                        `由包工头维护 · ${latestStatusVersion.author} 更新于 `,
                      )}
                      {new Date(latestStatusVersion.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                    {hasCoordinator && <button
                      onClick={() => void handleAskLeadUpdateStatus()}
                      className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 py-1 text-[11px] font-medium text-blue-700 transition hover:bg-blue-50"
                    >
                      <WhiteHardHatIcon className="h-3.5 w-3.5" />
                      {tr('Refresh status', '让包工头更新')}
                    </button>}
                  </div>

                  {statusDocHint && (
                    <div className="mb-2 rounded-lg border border-blue-200 bg-white px-2.5 py-1.5 text-[11px] text-blue-700">
                      {statusDocHint}
                    </div>
                  )}

                  <div className="markdown-body max-h-56 overflow-y-auto text-xs">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>
                      {latestStatusVersion.content}
                    </ReactMarkdown>
                  </div>
                </div>
              )}
              </div>
            </div>
          )}

          {!focusedAgent && room.workspacePath && <WriteRecovery key={room.id} room={room.id}/>}
          {!focusedAgent && (room.cloudWork || room.teamLimit || room.team?.tasks.some(t=>t.guided || t.swarm || t.owner || t.pinned)) &&
            <TeamControls key={room.id} room={room} streaming={isAnyStreaming}/>}
          {/* Chat Toast Notice */}
          {chatToast && (
            <div className="border-b border-blue-100 bg-blue-50/80 px-4 py-1.5 text-center text-[11px] font-medium text-blue-700">
              {chatToast}
            </div>
          )}

          <div className="relative min-h-0 flex-1">
            <div className="timeline" ref={scroller} onScroll={onScroll}>
              <div className="thread">
                {first > 0 && (
                  <button className="history-btn" onClick={previous}>
                    {tr(`Load earlier messages · ${first}`, `查看更早的消息 · ${first}`)}
                  </button>
                )}
                {!roomMessages.length && !roomStreams.length && (
                  <div className="empty-chat">
                    {focusedAgent ? (
                      <AgentIcon clientType={focusedAgent.clientType} size="lg" />
                    ) : (
                      <MessageSquare size={26} strokeWidth={1.5} />
                    )}
                    <h2>
                      {focusedAgent
                        ? tr(`Chat with ${focusedAgent.name}`, '与 ' + focusedAgent.name + ' 对话')
                        : activeTagFilter !== 'ALL'
                          ? tr('No matching messages', '没有匹配的消息')
                          : tr('What would you like to build?', '想一起完成什么？')}
                    </h2>
                    {focusedAgent ? (
                      <button onClick={() => setShowDmTasks(true)}>{tr('Assign task', '布置任务')}</button>
                    ) : activeTagFilter !== 'ALL' ? (
                      <button onClick={latest}>{tr('Show all messages', '显示全部消息')}</button>
                    ) : (
                      <div>
                        <button onClick={() => setShowConnectModal(true, room.id)}>
                          <Plus size={15} />
                          {tr('Add member', '添加成员')}
                        </button>
                        {!isChatMode && (
                          <button onClick={() => setCenterTab('overview')}>
                            <Layers size={15} />
                            {tr('Open overview', '打开总控')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {page.map((msg) => {
                  return (
                    <div key={msg.id} id={'tynk-msg-' + msg.id} className="rounded-xl">
                      <MessageBubble
                        msg={msg}
                        userName={userName}
                        userAvatar={prefs.userAvatar}
                        bubbleTheme={prefs.bubbleTheme}
                        fontSize={prefs.fontSize}
                        roomAgents={roomAgents}
                        onMessageResize={onMessageResize}
                        onEdit={editMessage}
                        onReact={toggleReaction}
                        onReply={onReply}
                        onHandoff={handleHandoff}
                        onForwardMedia={handleForwardMedia}
                        onAvatarClick={handleAvatarClick}
                        onAvatarDoubleClick={handleAvatarDoubleClick}
                        onSelectWidgetOption={handleSelectWidgetOption}
                      />
                    </div>
                  );
                })}
                {hasNext ? (
                  <button className="history-btn" onClick={next}>
                    {tr(`Load newer messages · ${remaining}`, `查看后续消息 · ${remaining}`)}
                  </button>
                ) : (
                  <>
                    {roomStreams.map((st) => (
                      <div className="turn agent" key={st.streamId}>
                        <button
                          type="button"
                          className="turn-avatar"
                          aria-label={tr(
                            `Click to mention @${st.agentName}, double-click to send a private message`,
                            `单击 @提醒 ${st.agentName}，双击单独发消息`,
                          )}
                          title={tr(
                            `Click: @${st.agentName} · Double-click: direct private message`,
                            `单击 @提醒 ${st.agentName} · 双击单独发消息`,
                          )}
                          onClick={() => handleAvatarClick(st.agentName)}
                          onDoubleClick={() => handleAvatarDoubleClick(st.agentName)}
                        >
                          <AgentIcon clientType={st.clientType} size="md" />
                        </button>
                        <div className="turn-stack">
                          <div className="turn-head">
                            <span className="font-medium turn-author">{st.agentName}</span>
                            <small>{st.statusText || tr('Streaming…', '正在输出…')}</small>
                            <button
                              type="button"
                              onClick={() => void abortGeneration(st.agentId)}
                              title={tr(`Stop ${st.agentName}`, `停止 ${st.agentName} 本次生成`)}
                              className="ml-auto inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-600 transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                            >
                              <Square size={9} fill="currentColor" />
                              {tr('Stop', '停止')}
                            </button>
                          </div>
                          <div className="turn-body" data-size={prefs.fontSize}>
                            <ChatText text={st.content} live onResize={onMessageResize} />
                          </div>
                        </div>
                      </div>
                    ))}
                    {workingAgents.map((a) => (
                      <div key={a.id} className="working-pill">
                        <AgentIcon clientType={a.clientType} size="xs" />
                        <span className="font-medium">{a.name}</span>
                        <span className="working-status inline-flex items-center gap-1.5">
                          <span className="tynk-thinking-dots" aria-hidden="true">
                            <span />
                            <span />
                            <span />
                          </span>
                          <small className="text-[11.5px] font-medium">{tr('Working…', '正在处理…')}</small>
                        </span>
                        <button
                          type="button"
                          onClick={() => void abortGeneration(a.id)}
                          title={tr(`Stop ${a.name}`, `停止 ${a.name} 本次执行`)}
                          className="ml-auto inline-flex items-center gap-1 rounded-lg border border-slate-200/90 bg-white px-2.5 py-0.5 text-[11px] font-medium text-slate-600 shadow-2xs transition hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                        >
                          <Square size={9} fill="currentColor" />
                          {tr('Stop', '停止')}
                        </button>
                      </div>
                    ))}
                  </>
                )}
              </div>
            </div>
            {away && (
              <button className="jump-latest" title={tr('Jump to latest', '回到最新消息')} onClick={latest}>
                <ArrowDown size={16} />
                {newCount > 0 && <span aria-live="polite">{tr(`${newCount} new`, `${newCount} 条新消息`)}</span>}
              </button>
            )}
          </div>
          {room.thread?.waiting || room.thread?.finishedAt || room.thread?.pausedByParent ? (
            <BranchNotice room={room} rooms={rooms} />
          ) : (
            <>
              <ApprovalDock roomId={room.id} />
              <div ref={setMuseDock} className="empty:hidden shrink-0" />
              <Composer
              room={room}
              agent={focusedAgent}
              agents={roomAgents}
              draftKey={draftKey}
              onSent={latest}
              fileCount={boundFolderCount + resourceCount}
              isChatMode={isChatMode}
              isStreaming={isAnyStreaming}
              onAbortAll={() => void abortGeneration()}
              onOpenFiles={() => setFilesDrawerOpen(true)}
            />
            </>
          )}
        </>
      )}
      {(filesDrawerOpen || centerTab === 'folder') && (
        <div
          className="fixed inset-0 z-40 flex items-end justify-center bg-slate-900/10 p-4 pb-20"
          onClick={() => {
            setFilesDrawerOpen(false);
            if (centerTab === 'folder') setCenterTab('chat');
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[min(640px,72dvh)] w-[min(540px,92vw)] flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-[#fafaf9] shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200/80 bg-white px-3.5 py-2.5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800">
                <FolderOpen size={14} className="text-slate-500" />
                <span>{tr('Files & Artifacts', '资料库与文件')}</span>
              </div>
              <button
                type="button"
                aria-label={tr('Close files', '关闭资料库')}
                onClick={() => {
                  setFilesDrawerOpen(false);
                  if (centerTab === 'folder') setCenterTab('chat');
                }}
                className="rounded-md p-1 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
              >
                <X size={14} />
              </button>
            </div>
            <Suspense fallback={<div className="p-6 text-center text-xs text-neutral-500">{tr('Loading…', '正在载入…')}</div>}>
              <RightPanel forceFolder />
            </Suspense>
          </div>
        </div>
      )}
      {usageMenu && <AgentUsageMenu menu={usageMenu} onClose={() => setUsageMenu(null)} />}
    </main>
  );
}

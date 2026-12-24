import { ComposerAdd,AddTray,prepareMessage,validateFiles,type Extras } from './ComposerAdd';
import { defaultContacts } from '../../../v2/hub-core/contacts.js';
import { useQuickCommands } from './QuickCommands';
import { memo, useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import {
  AtSign,
  ArrowUp,
  Reply,
  X,
  Lock,
  ChevronDown,
  LoaderCircle,
  Paperclip,
  Folder,
  FolderPlus,
  Sparkles,
  Square,
} from 'lucide-react';
import type { AgentSeat, Room, ChatMessage } from '../types';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import { teamAction } from './TeamProgress';
import { AgentIcon } from './AgentBadge';

interface Draft {
  text: string;
  goal: boolean;
  swarmLeadId?: string;
  whisper: boolean;
  directAgentId?: string;
  directWhisper?: boolean;
  reply?: ChatMessage;
  privateSeatId?: string;
  sending: boolean;
  additions?: Record<string, Extras>;
  error?: string;
}
const fresh: Draft = { text: '', goal: false, whisper: false, directWhisper: true, sending: false };
// Keep drafts in this window only, including the original recipient during a pending send.
const useDrafts = create<Record<string, Draft>>(() => ({}));
function patch(key: string, value: Partial<Draft>) {
  useDrafts.setState((s) => ({ [key]: { ...(s[key] ?? fresh), ...value } }));
}
export function startFirstMessage(roomId:string,text:string,extras:Extras){
 const key=JSON.stringify([roomId,null]);
 patch(key,{text,sending:true,additions:{group:extras}});
}
export function restoreFirstMessage(roomId: string, text: string, error: string) {
  patch(JSON.stringify([roomId,null]),{text,error,sending:false});
}
export function sentFirstMessage(roomId:string,text:string,extras:Extras){
 patch(JSON.stringify([roomId,null]),{text:'',error:'',sending:false,additions:{group:afterSend(extras,text)}});
}
function afterSend(x:Extras,text:string):Extras{
 return x.recording?{recording:text.trim()?[...x.recording,text.trim()]:x.recording}:{};
}
export function replyTo(key: string, reply: ChatMessage) {
  const { agents } = useWorkspaceStore.getState();
  const recipient = reply.senderType === 'human' ? reply.whisperTo : reply.senderName;
  const seat = reply.whisperTo
    ? agents.find((a) => a.roomId === reply.roomId && a.name.toLowerCase() === recipient?.toLowerCase())
    : undefined;
  if (useDrafts.getState()[key]?.sending) return;
  patch(key, { reply, privateSeatId: seat?.id, goal: false, error: undefined });
  document.querySelector<HTMLTextAreaElement>('.compose textarea')?.focus();
}
export function mentionMember(key: string, name: string) {
  const cleanName = name.trim();
  if (!cleanName) return;
  const current = useDrafts.getState()[key] ?? fresh;
  if (current.sending) return;
  const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const alreadyPresent = new RegExp(`(?:^|\\s)@${escaped}(?=$|\\s|[，。！？、,.!?:：])`, 'i').test(current.text);
  let nextText = current.text;
  if (!alreadyPresent) {
    const spacer = current.text.length > 0 && !/\s$/.test(current.text) ? ' ' : '';
    nextText = `${current.text}${spacer}@${cleanName} `;
  }
  patch(key, {
    text: nextText,
    directAgentId: undefined,
    goal: false,
    error: undefined,
  });
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLTextAreaElement>('.compose textarea');
    if (el) {
      el.focus();
      el.setSelectionRange(nextText.length, nextText.length);
    }
  });
}
export function directMessageMember(key: string, agentId: string, inFocusedAgentView = false) {
  if (!agentId) return;
  const current = useDrafts.getState()[key] ?? fresh;
  if (current.sending) return;
  if (inFocusedAgentView) {
    patch(key, {
      whisper: true,
      goal: false,
      error: undefined,
    });
  } else {
    patch(key, {
      directAgentId: agentId,
      directWhisper: true,
      goal: false,
      reply: undefined,
      privateSeatId: undefined,
      error: undefined,
    });
  }
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLTextAreaElement>('.compose textarea');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  });
}
export const Composer = memo(function Composer({
  room,
  agent,
  agents,
  draftKey,
  onSent,
  onOpenFiles,
  fileCount = 0,
  isChatMode = false,
  isStreaming = false,
  onAbortAll,
}: {
  room: Room;
  agent: AgentSeat | null;
  agents: AgentSeat[];
  draftKey: string;
  onSent: () => void;
  onOpenFiles?: () => void;
  fileCount?: number;
  isChatMode?: boolean;
  isStreaming?: boolean;
  onAbortAll?: () => void;
}) {
  const { tr } = useI18n();
  const { text, goal, swarmLeadId, whisper, directAgentId, directWhisper = true, reply, privateSeatId, sending, error, additions } = useDrafts(
    (s) => s[draftKey] ?? fresh,
  );
  const update = (value: Partial<Draft>) => patch(draftKey, value);
  const sendKey = useWorkspaceStore((s) => s.prefs.sendKey);
  const sendHuman = useWorkspaceStore((s) => s.sendHumanMessage);
  const updateRoom = useWorkspaceStore((s) => s.updateRoom);
  const selectAgent = useWorkspaceStore((s) => s.selectAgent);
  const allRooms = useWorkspaceStore((s) => s.rooms);
  const input = useRef<HTMLTextAreaElement>(null);
  const [mention, setMention] = useState<number | null>(null);
  const [toMenuOpen, setToMenuOpen] = useState(false);
  const [folderTrigger, setFolderTrigger] = useState<number | null>(null);
  const [folderChoice, setFolderChoice] = useState(0);
  const [pickingFolder, setPickingFolder] = useState(false);

  const [choice, setChoice] = useState(0);
  const [cursor, setCursor] = useState(0);
  const privateReply = Boolean(reply?.whisperTo);
  const directAgent =
    !agent && !privateReply && !goal && directAgentId
      ? agents.find((a) => a.id === directAgentId) ?? null
      : null;
  const hasDirectTarget = Boolean(!agent && !privateReply && !goal && directAgentId);
  const invalidTarget = hasDirectTarget && (!directAgent || directAgent.muted) || Boolean(agent?.muted && whisper);
  const recipient = privateReply ? agents.find((a) => a.id === privateSeatId) : agent ?? directAgent;
  const privateName = reply?.senderType === 'human' ? reply.whisperTo : reply?.senderName;
  const invalidReply =
    privateReply &&
    (!recipient ||
      recipient.muted ||
      recipient.name.toLowerCase() !== privateName?.toLowerCase() ||
      (agent && recipient.id !== agent.id));
  const sendPrivately = privateReply || Boolean(agent && whisper) || (hasDirectTarget && directWhisper);
  // The group draft is also used for direct sends and private replies.
  const sideRecipient = privateReply ? privateSeatId ?? reply?.id : hasDirectTarget ? directAgentId : agent?.id;
  const scope = sendPrivately ? 'private:'+sideRecipient : goal?'team':'group';
  const extras=additions?.[scope]??{};
  const changeExtras=(next:Extras)=>update({additions:{...useDrafts.getState()[draftKey]?.additions,[scope]:next}});
  const canSend=!!text.trim()||(!goal&&!!extras.files?.length&&extras.mode!=='goal');
  const quick = useQuickCommands(
    room,
    text,
    !!agent || sendPrivately,
    JSON.stringify([draftKey, sendPrivately, sideRecipient]),
    input,
    (value) => {
      setMention(null);
      setFolderTrigger(null);
      update({ text: value, error: undefined });
    },
    sending,
  );
  const roomFolders =
    room.workspacePaths && room.workspacePaths.length > 0
      ? room.workspacePaths
      : room.workspacePath
        ? [room.workspacePath]
        : [];
  const otherFolders = Array.from(
    new Set(
      allRooms.flatMap((r) =>
        r.id === room.id
          ? []
          : r.workspacePaths && r.workspacePaths.length > 0
            ? r.workspacePaths
            : r.workspacePath
              ? [r.workspacePath]
              : [],
      ),
    ),
  ).filter((p) => !roomFolders.includes(p));
  const folderQuery =
    folderTrigger !== null ? text.slice(folderTrigger + 2, cursor).toLowerCase() : '';
  const folderItems: Array<
    | { kind: 'folder'; path: string; name: string; local: boolean }
    | { kind: 'pick' }
  > = [
    ...roomFolders.map((p) => ({
      kind: 'folder' as const,
      path: p,
      name: p.split('/').filter(Boolean).pop() || p,
      local: true,
    })),
    ...otherFolders.map((p) => ({
      kind: 'folder' as const,
      path: p,
      name: p.split('/').filter(Boolean).pop() || p,
      local: false,
    })),
  ].filter(
    (item) =>
      !folderQuery ||
      item.name.toLowerCase().includes(folderQuery) ||
      item.path.toLowerCase().includes(folderQuery),
  );
  folderItems.push({ kind: 'pick' });
  const showFolderMenu = !quick.visible && folderTrigger !== null;

  const options = [
    { name: 'all', label: '所有人' },
    ...agents.map((a) => ({ name: a.name, label: a.name, clientType: a.clientType })),
  ].filter(
    (a) =>
      mention === null || a.name.toLowerCase().startsWith(text.slice(mention + 1, cursor).toLowerCase()),
  );
  const showMenu =
    !quick.visible &&
    !showFolderMenu &&
    mention !== null &&
    options.length > 0 &&
    !agent &&
    !goal &&
    !privateReply;
  function detect(nextText: string, pos: number) {
    const before = nextText.slice(0, pos);
    const fToken = before.match(/(?:^|\s)\/\/([^\s]*)$/);
    const mToken = fToken ? null : before.match(/(?:^|\s)@([^\s@]*)$/);
    setCursor(pos);
    setFolderChoice(0);
    setFolderTrigger(fToken ? pos - fToken[1].length - 2 : null);
    setChoice(0);
    setMention(mToken ? pos - mToken[1].length - 1 : null);
  }
  function insert(name: string) {
    const start = mention ?? (input.current?.selectionStart ?? cursor);
    const end = mention !== null ? cursor : (input.current?.selectionEnd ?? start);
    const spacer = mention === null && start > 0 && !/\s$/.test(text.slice(0, start)) ? ' ' : '';
    const prefix = text.slice(0, start) + spacer + '@' + name + ' ';
    update({ text: prefix + text.slice(end) });
    setMention(null);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(prefix.length, prefix.length);
    });
  }
  async function insertFolderPath(absPath: string, replaceStart: number, replaceEnd: number, sourceText: string) {
    const clean = absPath.trim().replace(/\/+$/, '') || absPath.trim();
    const prefix = sourceText.slice(0, replaceStart) + clean + ' ';
    update({ text: prefix + sourceText.slice(replaceEnd) });
    setFolderTrigger(null);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(prefix.length, prefix.length);
    });
  }
  async function pickExtraFolder() {
    if (pickingFolder) return;
    const start = folderTrigger ?? cursor;
    const end = cursor;
    const snapshot = text;
    setPickingFolder(true);
    try {
      const res = await fetch('/api/system/pick-folder', { method: 'POST' });
      const data = await res.json();
      if (data.ok && data.path) {
        await insertFolderPath(String(data.path), start, end, snapshot);
      } else {
        setFolderTrigger(null);
      }
    } catch {
      update({ error: '无法打开访达选择文件夹' });
      setFolderTrigger(null);
    } finally {
      setPickingFolder(false);
    }
  }
  function selectFolderItem(item: (typeof folderItems)[number]) {
    if (item.kind === 'pick') {
      void pickExtraFolder();
      return;
    }
    void insertFolderPath(item.path, folderTrigger ?? cursor, cursor, text);
  }
  function attach(files:File[]){
    const all=[...extras.files??[],...files];
    const problem=validateFiles(all);
    update({error:problem});
    if(!problem)changeExtras({...extras,files:all});
  }
  useLayoutEffect(() => {
    const el = input.current!;
    el.style.height = 'auto';
    el.style.height = Math.min(184, el.scrollHeight) + 'px';
  }, [text]);
  const send = async () => {
    if (quick.visible) {
      quick.invoke();
      return;
    }
    if (!canSend || sending || invalidReply || invalidTarget || (goal && room.paused)) return;
    setMention(null);
    update({ sending: true, error: '' });
    try {
      if (goal) {
        await teamAction(room.id, {
          op: 'goal',
          text: text.trim(),
          swarm: true,
          ...(swarmLeadId ? { member: swarmLeadId } : {}),
        });
      } else {
        const prepared=await prepareMessage(room.id,text,extras);
        const prefix = recipient ? '@' + recipient.name : '';
        const body =
          prefix && !text.toLowerCase().includes(prefix.toLowerCase())
            ? prefix + ' ' + prepared
            : prepared;
        if (sendPrivately && !recipient) throw Error(tr('Select a private recipient.', '请重新选择私聊收件人。'));
        if (!(await sendHuman(room.id, body, sendPrivately ? recipient?.name : undefined, reply?.id,
          sendPrivately ? recipient?.id : undefined, extras.mode === 'goal' ? text.trim() : undefined)))
          return;
        if (!sendPrivately && !room.thread && room.name.startsWith('新对话')) {
          const cleanTitle = body
            .replace(/^@\S+\s*/, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 18);
          if (cleanTitle) void updateRoom(room.id, { name: cleanTitle });
        }
      }
      changeExtras(afterSend(extras,text));
      update({ text: '', reply: undefined, privateSeatId: undefined, goal: false, swarmLeadId: undefined });
      onSent();
    } catch (e) {
      update({ error: e instanceof Error ? e.message : '消息未发出，请重试' });
    } finally {
      update({ sending: false });
    }
  };
  const contacts = defaultContacts(room, agents);
  const names = contacts.map(a => a.name).join('、');
  const groupHint = reply?.senderType === 'agent'
    ? tr('Reply to ' + reply.senderName, '回复 ' + reply.senderName)
    : room.mode === 'manual'
    ? tr('Use @ to request a reply. Plain text is a note.', '@ 点名或引用回复，普通消息仅记录')
    : room.mode === 'roundtable'
    ? tr('Ask all ' + contacts.length + ' members, or @ a specific member', '向全部 ' + contacts.length + ' 位成员提问，@ 可单独点名')
    : names ? tr('Ask ' + names + ', or @ another member', '发给 ' + names + '，也可 @ 其他成员')
    : tr('Choose a contact or @ a member', '请选择对接人或 @ 成员');
  return (
    <footer className="compose">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        {quick.content}
        {goal && !agent && !reply && (
          <div className="swarm-preflight">
            <span className="swarm-preflight-badge">
              <Sparkles size={12} />
              Swarm
            </span>
            <label className="swarm-preflight-lead">
              <span>{tr('Lead', '主控')}</span>
              <select
                aria-label={tr('Swarm lead agent', 'Swarm 主 Agent')}
                disabled={sending}
                value={swarmLeadId ?? ''}
                onChange={(e) => update({ swarmLeadId: e.target.value || undefined })}
              >
                <option value="">
                  {room.leadName && room.leadName !== 'Human'
                    ? tr(`Auto (${room.leadName})`, `自动（${room.leadName}）`)
                    : tr('Auto', '自动')}
                </option>
                {agents
                  .filter((a) => !a.muted)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
              </select>
            </label>
            <button
              type="button"
              className="swarm-preflight-close"
              title={tr('Exit Swarm mode', '退出 Swarm 模式')}
              onClick={() => update({ goal: false, swarmLeadId: undefined })}
            >
              <X size={13} />
            </button>
          </div>
        )}
        {!goal&&<AddTray value={extras} change={changeExtras} disabled={sending} room={sendPrivately?undefined:room}/>}
        {invalidReply && (
          <p role="alert" className="text-xs text-red-700">
            {tr('Original recipient unavailable. Cancel the reply to select another.', '原私聊成员不可用，请取消引用后重新选择收件人。')}
          </p>
        )}
        {invalidTarget && (
          <p role="alert" className="text-xs text-red-700">
            {tr('Recipient unavailable. Draft kept. Select a recipient to continue.', '收件人不可用，已保留草稿。请重新选择收件人。')}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-red-700">
            {error}
          </p>
        )}
        {reply && (
          <div className="reply-strip">
            <Reply size={14} />
            <span className="truncate">
              {reply.senderName} · {reply.content.slice(0, 100)}
            </span>
            <button
              type="button"
              title={tr('Cancel reply', '取消引用')}
              disabled={sending}
              onClick={() => update({
                reply: undefined, privateSeatId: undefined, error: undefined,
                ...(privateReply && text.trim() && (agent
                  ? { whisper: true }
                  : { directAgentId: privateSeatId || 'missing-private-seat', directWhisper: true })),
              })}
            >
              <X size={15} />
            </button>
          </div>
        )}
        {toMenuOpen && !agent && !privateReply && (
          <div className="mention-menu" role="listbox" aria-label="选择单独对话成员">
            <button
              type="button"
              role="option"
              aria-selected={!directAgent}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                update({ directAgentId: undefined });
                setToMenuOpen(false);
                input.current?.focus();
              }}
            >
              <AtSign size={15} className="text-slate-500" />
              <span className="flex-1">群聊（所有人）</span>
            </button>
            {agents
              .filter((a) => !a.muted)
              .map((a) => (
                <div key={a.id} className="flex items-center gap-1">
                  <button
                    type="button"
                    role="option"
                    aria-selected={directAgent?.id === a.id}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      update({ directAgentId: a.id, directWhisper: true, goal: false });
                      setToMenuOpen(false);
                      input.current?.focus();
                    }}
                    className="flex-1"
                  >
                    <AgentIcon clientType={a.clientType} size="xs" />
                    <span className="truncate">{a.name}</span>
                  </button>
                  <button
                    type="button"
                    title={tr(`Open DM with ${a.name}`, `打开与 ${a.name} 的独立单聊页`)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setToMenuOpen(false);
                      selectAgent(room.id, a.id);
                    }}
                    className="!w-auto shrink-0 !px-2 text-[11px] text-slate-400 hover:text-slate-800"
                  >
                    {tr('DM', '单聊')}
                  </button>
                </div>
              ))}
          </div>
        )}
        {showFolderMenu && (
          <div className="mention-menu folder-menu" role="listbox" aria-label={tr('Insert folder path', '选择文件夹')}>
            <div className="px-3 py-1.5 text-[11px] text-slate-500">
              {tr('Insert path only. Link folders in Files.', '仅插入路径。绑定项目请打开「资料库与文件」。')}
            </div>
            {folderItems.map((item, i) => {
              const active = Math.min(folderChoice, folderItems.length - 1) === i;
              if (item.kind === 'pick') {
                return (
                  <button
                    type="button"
                    key="__pick_extra__"
                    role="option"
                    aria-selected={active}
                    disabled={pickingFolder}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseMove={() => {
                      if (folderChoice !== i) setFolderChoice(i);
                    }}
                    onClick={() => selectFolderItem(item)}
                    className="border-t border-slate-100 text-blue-700"
                  >
                    <FolderPlus size={15} className="shrink-0" />
                    <span className="truncate font-medium">
                      {pickingFolder ? tr('Opening Finder…', '正在打开访达…') : tr('Insert another path…', '插入其他文件夹路径…')}
                    </span>
                  </button>
                );
              }
              return (
                <button
                  type="button"
                  key={item.path}
                  role="option"
                  aria-selected={active}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => {
                    if (folderChoice !== i) setFolderChoice(i);
                  }}
                  onClick={() => selectFolderItem(item)}
                  title={item.path}
                >
                  <Folder size={15} className="shrink-0 text-amber-500" />
                  <span className="min-w-0 flex-1 truncate text-left">
                    <b className="font-medium text-slate-800">{item.name}</b>
                    <span className="ml-2 font-mono text-[11px] text-slate-400">{item.path}</span>
                  </span>
                  {!item.local && (
                    <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                      {tr('Other', '其他项目')}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        {showMenu && (
          <>
            <div className="mention-menu" role="listbox">
              {options.map((a, i) => (
                <button
                  type="button"
                  key={a.name}
                  role="option"
                  aria-selected={choice === i}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => insert(a.name)}
                >
                  {'clientType' in a ? (
                    <AgentIcon clientType={a.clientType} size="xs" />
                  ) : (
                    <AtSign size={16} />
                  )}
                  {a.label}
                </button>
              ))}
            </div>
          </>
        )}
        <textarea
          ref={input}
          readOnly={sending}
          rows={1}
          value={text}
          aria-label="消息输入框"
          placeholder={
            extras.mode==='goal'?tr('Describe a persistent goal and success criteria','描述你的目标，并设定可衡量的预期成果'):extras.mode==='plan'?tr('What should we plan?','描述需要制定计划的任务'):invalidTarget
              ? tr('Choose a recipient to continue', '请重新选择收件人')
              : privateReply
              ? tr(`Private reply to ${privateName}`, '私密回复 ' + privateName)
              : goal
                ? tr('Describe your goal for Swarm…', '输入目标和验收标准…')
                : agent
                  ? tr(`Message ${agent.name} (${whisper ? 'private' : 'room visible'})`, '发给 ' + agent.name + (whisper ? '，仅对方可见' : '，群内可见'))
                  : directAgent
                    ? tr(`Direct to ${directAgent.name} (${directWhisper ? 'private' : 'room visible'})`, '单独发给 ' + directAgent.name + (directWhisper ? '（仅对方可见）' : '（群内可见）'))
                    : groupHint
          }
          onChange={(e) => {
            update({ text: e.target.value, error: '' });
            quick.changed(e.target.value);
            detect(e.target.value, e.target.selectionStart);
          }}
          onPaste={e=>{if(!goal&&!sending&&e.clipboardData.files.length){e.preventDefault();attach(Array.from(e.clipboardData.files))}}}
          onDragOver={e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault()}}
          onDrop={e=>{if(e.dataTransfer.files.length){e.preventDefault();if(!goal&&!sending)attach(Array.from(e.dataTransfer.files))}}}
          onBlur={() => {
            setMention(null);
            setToMenuOpen(false);
            if (!pickingFolder) setFolderTrigger(null);
            quick.blur();
          }}
          onClick={() => {
            setMention(null);
            setToMenuOpen(false);
            setFolderTrigger(null);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (quick.key(e)) return;
            if (showFolderMenu) {
              const clamped = Math.min(folderChoice, folderItems.length - 1);
              if (e.key === 'Escape') {
                e.preventDefault();
                setFolderTrigger(null);
                return;
              }
              if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
                e.preventDefault();
                const n = (clamped + (e.key === 'ArrowDown' ? 1 : -1) + folderItems.length) % folderItems.length;
                setFolderChoice(n);
                e.currentTarget.parentElement
                  ?.querySelectorAll('.folder-menu button')
                  [n]?.scrollIntoView({ block: 'nearest' });
                return;
              }
              if ((e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
                e.preventDefault();
                selectFolderItem(folderItems[clamped] ?? folderItems[0]);
                return;
              }
              if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) setFolderTrigger(null);
            }
            if (showMenu) {
              if (e.key === 'Escape') {
                e.preventDefault();
                setMention(null);
                            return;
              }
              if (['ArrowDown', 'ArrowUp'].includes(e.key)) {
                e.preventDefault();
                const n = (choice + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
                setChoice(n);
                e.currentTarget.parentElement
                  ?.querySelectorAll('.mention-menu button')
                  [n]?.scrollIntoView({ block: 'nearest' });
                return;
              }
              if ((e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
                e.preventDefault();
                insert(options[choice]?.name ?? options[0].name);
                return;
              }
              if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
                setMention(null);
                          }
            }
            if (e.key === 'Enter' && sendKey === 'enter' && e.ctrlKey && !e.metaKey && !e.altKey) {
              e.preventDefault();
              const el = e.currentTarget;
              const start = el.selectionStart ?? text.length;
              const end = el.selectionEnd ?? text.length;
              const next = text.slice(0, start) + '\n' + text.slice(end);
              update({ text: next });
              setCursor(start + 1);
              requestAnimationFrame(() => {
                el.setSelectionRange(start + 1, start + 1);
              });
              return;
            }
            if (
              e.key === 'Enter' &&
              (sendKey === 'shift-enter'
                ? e.shiftKey
                : sendKey === 'cmd-enter'
                  ? e.metaKey || e.ctrlKey
                  : !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
            ) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <div className="compose-tools">
          {!goal&&<ComposerAdd key={draftKey+scope} value={extras} change={changeExtras} disabled={sending} room={room} openFiles={onOpenFiles} openCommands={quick.openMenu} allowGoal={!sendPrivately} allowRecording={!sendPrivately} focus={()=>input.current?.focus()}/>}
          {!agent && !reply && (
            <div className="compose-modes">
              <button
                type="button"
                disabled={sending}
                aria-pressed={!goal && !hasDirectTarget}
                title={tr('Send a public message to the room', '发送公开消息，@ 成员可点名回复')}
                onClick={() => {
                  update({ goal: false, directAgentId: undefined });
                  setToMenuOpen(false);
                  input.current?.focus();
                }}
              >
                {tr('Group', '群聊消息')}
              </button>
              {agents.some((a) => !a.muted) && (
                <button
                  type="button"
                  disabled={sending}
                  aria-pressed={goal}
                  className="swarm-mode-btn inline-flex items-center gap-1"
                  title={tr(
                    'Swarm Mode: Lead agent clarifies with you or teammates if needed, then decomposes and runs the full workflow',
                    'Swarm 协同模式：主 Agent 在目标不清时先问你或问队友，信息齐备后拆解派单并跑完全程',
                  )}
                  onClick={() => {
                    setMention(null);
                    setToMenuOpen(false);
                    update({ goal: !goal, directAgentId: undefined });
                    input.current?.focus();
                  }}
                >
                  <Sparkles size={12} />
                  <span>Swarm</span>
                </button>
              )}
              {agents.some((a) => !a.muted) && (
                <button
                  type="button"
                  disabled={sending}
                  aria-pressed={hasDirectTarget || toMenuOpen}
                  title={tr('Choose one recipient. Private by default.', '选择一位成员，默认私聊')}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setToMenuOpen((v) => !v)}
                  className="inline-flex items-center gap-1"
                >
                  {directAgent ? (
                    <>
                      <AgentIcon clientType={directAgent.clientType} size="xs" />
                      <span>{tr('To ' + directAgent.name, '发给 ' + directAgent.name)}</span>
                    </>
                  ) : (
                    <>
                      <span>{tr('Direct', '单聊')}</span>
                      <ChevronDown size={12} />
                    </>
                  )}
                </button>
              )}
            </div>
          )}
          {directAgent && !agent && !privateReply && (
            <div className="flex items-center gap-1 text-xs">
              <button
                type="button"
                title={directWhisper ? '当前为仅对方可见，点击改为群内可见' : '当前为群内可见，点击改为仅对方可见'}
                onClick={() => update({ directWhisper: !directWhisper })}
                className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] transition ${
                  directWhisper
                    ? 'bg-amber-50 text-amber-800 hover:bg-amber-100'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                <Lock size={11} />
                <span>{directWhisper ? tr('Private', '私聊') : tr('Public', '公开')}</span>
              </button>
              <button
                type="button"
                title={tr('Back to group chat', '切回群聊')}
                onClick={() => update({ directAgentId: undefined })}
                className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X size={13} />
              </button>
            </div>
          )}
          {privateReply && (
            <span className="flex min-w-0 items-center gap-1 text-amber-800">
              <Lock size={13} />
              {tr(`Private reply @${privateName}`, `私密回复 @${privateName}`)}
            </span>
          )}
          {agent && !privateReply && (
            <label className="flex items-center gap-1">
              <input
                type="checkbox"
                disabled={sending}
                checked={whisper}
                onChange={(e) => update({ whisper: e.target.checked })}
              />
              {whisper ? tr('Private only', '仅对方可见') : tr('Send privately', '私密发送')}
            </label>
          )}
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {onOpenFiles && (
              <button
                type="button"
                className="icon-btn"
                title={fileCount > 0 ? tr(`Files & folders (${fileCount})`, `资料库与文件 (${fileCount})`) : tr('Files & folders', '资料库与文件')}
                aria-label={tr('Files & folders', '资料库与文件')}
                onClick={onOpenFiles}
                disabled={sending}
              >
                <Paperclip size={16} />
                {fileCount > 0 && <span className="text-[11px] font-medium">{fileCount}</span>}
              </button>
            )}
            {isStreaming && !canSend && onAbortAll ? (
              <button
                type="button"
                className="send !ml-0"
                title={tr('Stop generation', '停止当前生成')}
                aria-label={tr('Stop generation', '停止当前生成')}
                onClick={onAbortAll}
              >
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button
                type="submit"
                className={`send !ml-0 ${goal ? 'swarm-send' : ''}`}
                onMouseDown={(e) => {
                  if (quick.visible) e.preventDefault();
                }}
                title={goal ? tr('Start Swarm', '启动 Swarm 执行') : tr('Send', '发送')}
                aria-label={tr('Send', '发送')}
                disabled={!canSend || sending || !!invalidReply || invalidTarget || (goal && room.paused)}
              >
                {sending ? (
                  <LoaderCircle className="animate-spin" size={16} />
                ) : (
                  <ArrowUp size={19} strokeWidth={2.4} />
                )}
              </button>
            )}
          </div>
        </div>
      </form>
      {(room.paused || (!isChatMode && room.cliPermission === 'disabled') || sendPrivately || agent || directAgent) && (
        <div className="compose-details">
          <span>
            {room.paused
              ? goal
                ? tr('Resume room first', '请先恢复协作')
                : tr('Sending will resume', '发送即恢复协作')
              : !isChatMode && room.cliPermission === 'disabled'
                ? tr('CLI paused', '本机 CLI 已暂停')
                : sendPrivately
                  ? tr('Private', '私密消息')
                  : tr('Visible to room', '群内可见')}
          </span>
        </div>
      )}
    </footer>
  );
});

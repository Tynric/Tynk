import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { defaultContacts, managedMode } from '../../../v2/hub-core/contacts.js';
import type { AgentSeat, ChatMessage, CollaborationMode, Room } from '../types';
import { useWorkspaceStore, type ActiveStream } from '../store';
import { useI18n } from '../i18n';

export function useContactView(
  room: Room | undefined,
  agents: AgentSeat[],
  messages: ChatMessage[],
  streams: ActiveStream[],
  userName: string,
  focused: boolean,
) {
  const contacts = useMemo(() => (room ? defaultContacts(room, agents) : []), [room, agents]);
  const canFilter = !focused && managedMode(room?.mode) && contacts.length > 0;
  const key = JSON.stringify([room?.id, room?.mode, room?.leadName, contacts.map((a) => a.id).sort(), focused]);
  const [expanded, setExpanded] = useState<string>();
  const target = useWorkspaceStore((s) => (s.chatTarget?.room === room?.id ? s.chatTarget?.id : undefined));
  const internal = useMemo(() => {
    const hidden = new Set<string>();
    if (!canFilter) return hidden;
    const contactsByName = new Set(contacts.map((a) => a.name.toLowerCase()));
    const human = new Set(['human', userName.toLowerCase(), '我', 'all', '所有人', '全体']);
    const sent = new Set(messages.filter((m) => m.senderType === 'human').map((m) => m.id));
    for (const m of messages) {
      if (m.senderType !== 'agent' || m.whisperTo || contactsByName.has(m.senderName.toLowerCase())) continue;
      if (m.replyTo && (m.replyTo.senderType === 'human' || sent.has(m.replyTo.id))) continue;
      if (m.mentions?.some((name) => human.has(name.toLowerCase())) || m.tags?.includes('DECISION')) continue;
      hidden.add(m.id);
    }
    return hidden;
  }, [canFilter, contacts, messages, userName]);
  // Reveal internal messages before useChatHistory resolves a search result or a quote.
  const reveal = !!target && internal.has(target);
  useLayoutEffect(() => {
    if (reveal) setExpanded(key);
    else setExpanded((previous) => (previous === key ? previous : undefined));
  }, [key, reveal]);
  const all = expanded === key || reveal;
  const filtered = canFilter && !all;
  const contactIds = new Set(contacts.map((a) => a.id));
  const visibleStreams = streams.filter(
    (st) => st.replyingToHuman || st.whisperSeatId || contactIds.has(st.agentId),
  );
  return {
    key: filtered ? key : '',
    contacts,
    all,
    filtered,
    contactIds,
    hiddenCount: internal.size + streams.length - visibleStreams.length,
    visibleMessages: useMemo(
      () => (filtered ? messages.filter((m) => !internal.has(m.id)) : messages),
      [filtered, messages, internal],
    ),
    streams: filtered ? visibleStreams : streams,
    toggle: () => setExpanded(all ? undefined : key),
  };
}

export function ContactBar({
  room,
  agents,
  view,
  onChangeView,
  statusSlot,
}: {
  room: Room;
  agents: AgentSeat[];
  view: ReturnType<typeof useContactView>;
  onChangeView: () => void;
  statusSlot?: ReactNode;
}) {
  const { tr } = useI18n();
  const updateRoom = useWorkspaceStore((s) => s.updateRoom);
  const mode = room.mode ?? 'orchestrated';
  const options: Record<CollaborationMode, string> = {
    hierarchy: tr('Company', '分层公司'),
    orchestrated: tr('Lead', '负责人统筹'),
    roundtable: tr('Roundtable', '圆桌讨论'),
    pipeline: tr('Pipeline', '流水线交接'),
    manual: tr('Manual @', '手动点名'),
  };
  const contacts = view.contacts.map((a) => a.name);
  const lead =
    mode === 'pipeline'
      ? contacts[0]
      : agents.find((a) => !a.muted && a.name.toLowerCase() === room.leadName?.toLowerCase())?.name;
  const others = contacts.filter((n) => n !== lead);
  return (
    <div className="contact-bar">
      <select
        aria-label={tr('Management structure', '切换管理架构')}
        value={mode}
        onChange={(e) => void updateRoom(room.id, { mode: e.target.value as CollaborationMode })}
      >
        {Object.entries(options).map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
      <span className="contact-divider" />
      {mode === 'roundtable' ? (
        <span className="truncate" title={contacts.join('、')}>
          {tr('Everyone', '全员讨论')} · {contacts.length}
        </span>
      ) : mode === 'manual' ? (
        <span className="truncate">{tr('Mention or reply to a member', '@ 或回复指定成员')}</span>
      ) : (
        <div className="contact-people" title={contacts.join('、')}>
          <span>
            {mode === 'pipeline'
              ? tr('Current', '当前接手')
              : mode === 'hierarchy'
                ? tr('Reports', '直属汇报')
                : tr('Contact', '对接')}
          </span>
          <select
            aria-label={tr('Primary contact', '主要对接人')}
            value={lead ?? 'Human'}
            onChange={(e) => void updateRoom(room.id, { leadName: e.target.value })}
          >
            <option value="Human">{tr('Choose lead', '选择负责人')}</option>
            {agents
              .filter((a) => !a.muted)
              .map((a) => (
                <option key={a.id} value={a.name}>
                  {a.name}
                </option>
              ))}
          </select>
          {others.length > 0 && (
            <span className="truncate">
              {lead && '、'}
              {others.join('、')}
            </span>
          )}
        </div>
      )}
      <div className="contact-right">
        {statusSlot}
        {managedMode(mode) && contacts.length > 0 && (view.hiddenCount > 0 || view.all) && (
          <button type="button" className="contact-internal-btn" aria-pressed={view.all} onClick={onChangeView}>
            {view.all ? tr('Direct only', '只看对接') : tr('Internal', '内部沟通') + ' · ' + view.hiddenCount}
          </button>
        )}
      </div>
    </div>
  );
}

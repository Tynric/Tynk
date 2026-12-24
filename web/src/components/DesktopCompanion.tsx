import { taskKey, worktreeKey, deliveryKey, publicUpdates, useSnoozed } from './activity';
import { remaining } from './agentMetrics';
import { useEffect, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useWorkspaceStore } from '../store';
import { t } from '../i18n';
import { goTo } from './TeamProgress';
import { chime, nativeBridge, sendNative, useLayoutMode, useNotices, usesNativeChime } from './desktopBridge';
import './desktopLayout.css';

type Jump = { room: string; id: string; tab: 'chat' | 'progress' };
type Notice = Jump & { kind: 'attention' | 'done' | 'reply' };
type Workspace = ReturnType<typeof useWorkspaceStore.getState>;

function activity(state: Pick<Workspace, 'rooms' | 'messages' | 'tasks' | 'agents' | 'liveUsage'>) {
  const entries = new Map<string, Notice>();
  let active = 0;
  for (const room of state.rooms) {
    const key = worktreeKey(room, state.rooms);
    if (key) entries.set(key, { room: room.id, id: '', tab: 'chat', kind: 'attention' });
    for (const task of room.team?.tasks ?? []) {
      if (task.phase === 'cancelled') continue;
      if (task.phase === 'done' && task.kind === 'plan') continue;
      const attention =
        task.phase === 'approval' || task.phase === 'blocked' || (!task.offered && task.stop);
      if (attention || task.phase === 'done') {
        entries.set(taskKey(task), {
          room: room.id,
          id: task.id,
          tab: 'progress',
          kind: attention ? 'attention' : 'done',
        });
      } else if (!room.paused && task.run) active++;
    }
  }
  for (const task of state.tasks) {
    if (task.status === 'in_progress') active++;
    if (!task.assignee || task.status === 'review' || task.status === 'done')
      entries.set(task.id + '/' + task.status, {
        room: task.roomId,
        id: task.id,
        tab: 'progress',
        kind: task.status === 'done' ? 'done' : 'attention',
      });
  }
  for (const seat of state.agents) {
    const left = remaining(seat, state.liveUsage);
    if (left != null && left <= 15 && !seat.muted && state.rooms.some((r) => r.id === seat.roomId)) {
      entries.set('quota/' + seat.id, { room: seat.roomId, id: '', tab: 'chat', kind: 'attention' });
    }
  }
  for (const m of publicUpdates(state.messages)) {
    const failure = Object.values(m.delivery ?? {}).find((d) => d.status === 'failed');
    const failed = failure || m.wakeFailureAgentId;
    const done =
      m.tags?.includes('RESULT') &&
      !m.workflowReceipt &&
      (m.senderType === 'agent' || (m.senderType === 'system' && m.senderName === 'Tynk'));
    if (failed || done || m.senderType === 'agent')
      entries.set(deliveryKey(m), {
        room: m.roomId,
        id: m.id,
        tab: 'chat',
        kind: failed ? 'attention' : done ? 'done' : 'reply',
      });
  }
  return { entries, active };
}

function openTarget(target?: Jump) {
  const state = useWorkspaceStore.getState();
  if (!target || !state.rooms.some((r) => r.id === target.room)) return;
  if (
    state.threadEditor ||
    state.draftComposer ||
    state.showConnectModal ||
    state.showSettings ||
    document.querySelector('dialog[open]')
  ) {
    // Leave any open form intact. The notification remains in the activity center.
    return;
  }
  state.setActiveRoom(target.room);
  if (target.id) goTo(target.tab, target.id);
  else state.setCenterTab(target.tab);
}

export function DesktopCompanion() {
  const [layout] = useLayoutMode();
  const { deferred, now } = useSnoozed();
  const agents = useWorkspaceStore((s) => s.agents);
  const liveUsage = useWorkspaceStore((s) => s.liveUsage);
  const streams = useWorkspaceStore((s) => Object.keys(s.activeStreams).length);
  const [notices] = useNotices();
  const { connected, rooms, tasks, messages, language, sound } = useWorkspaceStore(
    useShallow((s) => ({
      connected: s.connected,
      rooms: s.rooms,
      tasks: s.tasks,
      messages: s.messages,
      language: s.prefs.language,
      sound: s.prefs.soundNotify,
    })),
  );
  const previous = useRef<Map<string, Notice> | null>(null);
  const disconnectedRooms = useRef<Workspace['rooms'] | undefined>(undefined);
  const first = useRef<Jump | undefined>(undefined);
  const lastSound = useRef(0);
  const lastStatus = useRef('');
  const pending = useRef<Notice | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    document.documentElement.dataset.tynkLayout = layout;
    return () => {
      delete document.documentElement.dataset.tynkLayout;
    };
  }, [layout]);
  useEffect(() => {
    if (!sound || usesNativeChime) return;
    const prime = () => void chime(true);
    window.addEventListener('pointerdown', prime, { once: true });
    return () => window.removeEventListener('pointerdown', prime);
  }, [sound]);
  useEffect(() => {
    const listener = (e: Event) => {
      const detail = (e as CustomEvent<Jump | undefined>).detail;
      openTarget(detail?.room ? detail : first.current);
    };
    window.addEventListener('tynk-notice-open', listener);
    return () => {
      window.removeEventListener('tynk-notice-open', listener);
      window.clearTimeout(timer.current);
      timer.current = undefined;
      pending.current = undefined;
    };
  }, [notices]);
  useEffect(() => {
    if (!nativeBridge && !sound) return;
    // EventSource fires 'open' before a reconnect snapshot. The previous
    // room array remains in the store until that fresh snapshot arrives.
    if (!connected) disconnectedRooms.current = rooms;
    const loaded = connected && rooms.length > 0 && rooms !== disconnectedRooms.current;
    const { entries, active } = activity({ rooms, tasks, messages, agents, liveUsage });
    for (const [id, until] of Object.entries(deferred)) if (until > now) entries.delete(id);
    const attention = Array.from(entries.values()).filter((e) => e.kind === 'attention');
    first.current = attention[0];
    const status = {
      connected,
      loaded,
      active: active + streams,
      attention: attention.length,
      language,
    };
    const key = JSON.stringify(status);
    if (lastStatus.current !== key) {
      sendNative('status', status);
      lastStatus.current = key;
    }
    const old = previous.current;
    previous.current = loaded ? entries : null;
    // The initial snapshot, reconnect and reload must never replay old notices.
    if (!old || !loaded) return;
    for (const [id, item] of entries) {
      if (old.has(id)) continue;
      if (sound && Date.now() - lastSound.current > 2500) {
        lastSound.current = Date.now();
        if (usesNativeChime) sendNative('chime');
        else void chime();
      }
      if (
        !nativeBridge ||
        notices === 'off' ||
        item.kind === 'reply' ||
        (notices === 'attention' && item.kind !== 'attention')
      )
        continue;
      if (pending.current?.kind !== 'attention') pending.current = item;
      if (timer.current !== undefined) continue;
      timer.current = window.setTimeout(() => {
        const target = pending.current;
        timer.current = undefined;
        pending.current = undefined;
        if (
          !target ||
          !useWorkspaceStore.getState().connected ||
          !previous.current ||
          !Array.from(previous.current.values()).some(
            (e) => e.room === target.room && e.id === target.id && e.kind === target.kind,
          )
        )
          return;
        // No project names, private messages, file paths or task text on the lock screen.
        sendNative('notify', {
          room: target.room,
          id: target.id,
          tab: target.tab,
          title:
            target.kind === 'attention'
              ? t('Action needed in Tynk', 'Tynk 有工作需要处理')
              : t('A result is ready in Tynk', 'Tynk 有新成果'),
        });
      }, 1200);
    }
  }, [
    connected,
    rooms,
    tasks,
    messages,
    language,
    sound,
    notices,
    agents,
    liveUsage,
    streams,
    deferred,
    now,
  ]);
  return null;
}

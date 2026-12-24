import { useEffect, useState } from 'react';
import type { ChatMessage, Room } from '../types';
import type { Task } from '../../../v2/hub-core/model.js';

export function publicUpdates(messages: ChatMessage[]) {
  const ids = new Map<string, string>();
  const tracked = new Set<string>();
  return messages.filter((message) => {
    if (message.whisperTo || (message.replyTo && ids.get(message.replyTo.id) !== message.roomId))
      return false;
    ids.set(message.id, message.roomId);
    // The originating message already carries its delivery status. Ignore a
    // duplicate failure notice even after that delivery has been retried.
    if (message.delivery) tracked.add(message.id);
    return (
      !message.restored &&
      !(message.wakeFailureAgentId && message.replyTo && tracked.has(message.replyTo.id))
    );
  });
}
export function taskKey(task: Task) {
  return [
    task.id,
    task.phase,
    task.run,
    task.offered,
    task.revision,
    task.failures,
    task.stop ? 'stop' : '',
  ].join('/');
}
export function deliveryKey(m: ChatMessage) {
  return (
    m.id +
    Object.values(m.delivery ?? {})
      .filter((d) => d.status === 'failed')
      .map((d) => d.failureId || d.name)
      .join()
  );
}
export function worktreeKey(r: Room, rooms: Room[]) {
  if (
    !r.thread ||
    r.landing ||
    !r.workspacePath ||
    r.workspacePath === rooms.find((p) => p.id === r.thread?.parentId)?.workspacePath
  )
    return;
  if (!r.acceptedRevision && !r.thread.finishedAt) return;
  return 'deliver/' + r.id + '/' + (r.acceptedRevision || r.thread.finishedAt);
}
const later = 'tynk:later';
function read(): Record<string, number> {
  try {
    const data = JSON.parse(localStorage.getItem(later) || '{}');
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}
export function useSnoozed() {
  const [deferred, delay] = useState(read);
  const [now, clock] = useState(Date.now);
  useEffect(() => {
    const sync = () => delay(read());
    const timer = setInterval(() => clock(Date.now()), 30000);
    window.addEventListener('storage', sync);
    window.addEventListener(later, sync);
    return () => {
      clearInterval(timer);
      window.removeEventListener('storage', sync);
      window.removeEventListener(later, sync);
    };
  }, []);
  function snooze(key: string) {
    const next = Object.fromEntries(Object.entries(deferred).filter(([, until]) => until > Date.now()));
    if (next[key]) delete next[key];
    else next[key] = Date.now() + 15 * 60000;
    delay(next);
    try {
      localStorage.setItem(later, JSON.stringify(next));
      window.dispatchEvent(new Event(later));
    } catch {}
  }
  return { deferred, now, snooze };
}

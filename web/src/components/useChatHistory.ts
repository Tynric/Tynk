import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage, MessageTag } from '../types';
import { useWorkspaceStore } from '../store';

const PAGE = 40;
type Bookmark = { firstId: string; lastSeenId: string; top: number };
// The window owns these positions. No message text or scroll data is written to disk.
const bookmarks = new Map<string, Bookmark>();

export function useChatHistory(
  key: string,
  roomId: string,
  visible: boolean,
  messages: ChatMessage[],
  filter: MessageTag | 'ALL',
  setFilter: (tag: MessageTag | 'ALL') => void,
) {
  const scroller = useRef<HTMLDivElement>(null);
  const saved = () => (filter === 'ALL' ? bookmarks.get(key) : undefined);
  const [position, setPosition] = useState<Bookmark | undefined>(saved);
  const target = useWorkspaceStore((s) => (s.chatTarget?.room === roomId ? s.chatTarget.id : undefined));
  const pending = useRef<'top' | 'bottom' | 'restore' | null>('restore');
  const lastStart = Math.max(0, messages.length - PAGE);
  const { first, newCount } = useMemo(() => {
    const anchor = position ? messages.findIndex((m) => m.id === position.firstId) : -1;
    const seen = position ? messages.findIndex((m) => m.id === position.lastSeenId) : -1;
    return {
      first: anchor < 0 ? lastStart : Math.min(lastStart, anchor),
      newCount: seen < 0 ? 0 : messages.length - 1 - seen,
    };
  }, [messages, position, lastStart]);
  const page = messages.slice(first, first + PAGE);
  const hasNext = first < lastStart;
  const follow = useRef(!position);

  const reset = useCallback(() => {
    bookmarks.delete(key);
    pending.current = null;
    follow.current = true;
    setPosition(undefined);
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [key]);
  const latest = useCallback(() => {
    reset();
    setFilter('ALL');
  }, [reset, setFilter]);

  function remember(index: number, top: number) {
    const firstId = messages[index]?.id;
    const lastSeenId = position?.lastSeenId ?? messages.at(-1)?.id;
    if (!firstId || !lastSeenId) return;
    follow.current = false;
    const point = { firstId, top, lastSeenId };
    if (filter === 'ALL') bookmarks.set(key, point);
    // Scrolling within a page only changes the saved offset, not the React tree.
    if (position?.firstId !== firstId) setPosition(point);
  }
  function onScroll() {
    const el = scroller.current;
    if (!el || pending.current || target) return;
    const near = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
    if (near && !hasNext) {
      follow.current = true;
      if (position) {
        setPosition(undefined);
        bookmarks.delete(key);
      }
    } else remember(first, el.scrollTop);
  }
  // An explicit expansion should keep the beginning of the reply in view
  // even when the timeline was following the newest message.
  const scrollHandler = useRef(onScroll);
  useLayoutEffect(() => { scrollHandler.current = onScroll; });
  const onMessageResize = useCallback(() => scrollHandler.current(), []);

  function movePage(offset: number) {
    const index = Math.max(0, Math.min(lastStart, first + offset));
    if (index === first) return;
    pending.current = offset < 0 ? 'bottom' : 'top';
    remember(index, 0);
  }
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!visible || !el) {
      pending.current = 'restore';
      return;
    }
    if (target) {
      if (filter !== 'ALL') {
        setFilter('ALL');
        return;
      }
      const index = messages.findIndex((m) => m.id === target);
      if (index >= 0 && (index < first || index >= first + PAGE)) {
        remember(Math.min(lastStart, Math.max(0, index - Math.floor(PAGE / 2))), 0);
        return;
      }
      useWorkspaceStore.setState({ chatTarget: undefined });
      const node = document.getElementById('tynk-msg-' + target);
      if (node) {
        pending.current = null;
        node.scrollIntoView({ block: 'center' });
        remember(first, el.scrollTop);
        const isDark = document.documentElement.dataset.theme === 'dark';
        node.animate(
          [
            { backgroundColor: isDark ? 'rgba(129, 140, 248, 0.24)' : 'rgba(79, 70, 229, 0.14)' },
            { backgroundColor: 'transparent' },
          ],
          {
            duration: 2400,
          },
        );
        return;
      }
    }
    if (position && !messages.some((m) => m.id === position.firstId)) {
      reset();
      return;
    }
    const action = pending.current;
    pending.current = null;
    if (follow.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    if (action) {
      el.scrollTop =
        action === 'restore'
          ? (saved()?.top ?? position?.top ?? 0)
          : action === 'bottom'
            ? el.scrollHeight
            : 0;
      remember(first, el.scrollTop);
    }
  }, [visible, first, position, messages, target, filter, lastStart, reset, setFilter]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!visible || !el) return;
    const observer = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [visible]);
  return {
    scroller,
    onScroll,
    onMessageResize,
    first,
    page,
    hasNext,
    remaining: lastStart - first,
    away: !!position,
    newCount,
    previous: () => movePage(-PAGE),
    next: () => movePage(PAGE),
    latest,
    reset,
  };
}

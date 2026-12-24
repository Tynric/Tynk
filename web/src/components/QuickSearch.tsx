import { useShallow } from 'zustand/react/shallow';
import { useEffect, useRef, useState, useMemo } from 'react';
import { Folder, Search, ArrowUpRight, MessageSquare, User, X, CheckSquare, FileText, PackageCheck, Scale } from 'lucide-react';
import { useWorkspaceStore, publicMessages, isLegacyArchive } from '../store';
import { goTo } from './TeamProgress';
import { useI18n } from '../i18n';

export function QuickSearch({ close }: { close: () => void }) {
  const { tr } = useI18n();
  const { rooms, agents, messages, tasks, mapNodes, resources, artifacts, activeRoomId, setActiveRoom, selectAgent, setCenterTab } =
    useWorkspaceStore(
      useShallow((s) => ({
        rooms: s.rooms,
        agents: s.agents,
        messages: s.messages,
        tasks: s.tasks,
        mapNodes: s.mapNodes,
        resources: s.resources,
        artifacts: s.artifacts,
        activeRoomId: s.activeRoomId,
        setActiveRoom: s.setActiveRoom,
        selectAgent: s.selectAgent,
        setCenterTab: s.setCenterTab,
      })),
    );
  const [query, setQuery] = useState('');
  const filters = {
    all: tr('All', '全部'),
    tasks: tr('Tasks', '任务'),
    decisions: tr('Decisions', '决策'),
    files: tr('Files', '资料'),
    results: tr('Results', '交付'),
  };
  const [scope, setScope] = useState<keyof typeof filters>('all');
  const history = useMemo(() => publicMessages(messages), [messages]);
  const [index, setIndex] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const match = (v: string) => v.toLowerCase().includes(q);
    const names = new Map(rooms.map((r) => [r.id, r.name]));
    const rows: { id: string; title: string; detail: string; icon: typeof Folder; run: () => void }[] =
      [];
    const show = (kind: keyof typeof filters) => scope === 'all' || scope === kind;
    const row = (room: string, id: string, title: string, label: string, icon: typeof Folder, run: () => void) => {
      if (!names.has(room)) return;
      rows.push({ id: room + '/' + id, title, detail: label + ' · ' + names.get(room), icon,
        run: () => { setActiveRoom(room); run(); } });
    };
    if (scope === 'all') {
      for (const room of rooms) {
        if (match(room.name)) rows.push({
          id: 'r' + room.id, title: room.name, detail: tr('Project', '项目'),
          icon: Folder, run: () => setActiveRoom(room.id),
        });
      }
      const tabs = {
        chat: tr('Chat', '对话'),
        overview: tr('Overview', '总控'),
        progress: tr('Progress', '详细进展'),
        map: tr('Map', '地图'),
        folder: tr('Files', '资料库'),
      };
      for (const tab of Object.keys(tabs) as (keyof typeof tabs)[]) {
        if (match(tabs[tab])) row(activeRoomId, tab, tabs[tab], tr('View', '视图'), ArrowUpRight, () => setCenterTab(tab));
      }
      if (!q) return rows;
      for (const a of agents)
        if (names.has(a.roomId) && match(a.name))
          rows.push({
            id: 'a' + a.id, title: a.name, detail: names.get(a.roomId)!,
            icon: User, run: () => selectAgent(a.roomId, a.id),
          });
    }
    const task = (room: string, id: string, title: string, result?: string, ...details: (string | undefined)[]) => {
      const hit = !!result && match(result);
      if (scope === 'results' ? !result || !(hit || match(title)) :
        !show('tasks') || !(hit || match(title) || details.some((x) => x && match(x)))) return;
      row(room, 'task-' + id, title, hit && scope !== 'tasks' ? filters.results : filters.tasks,
        CheckSquare, () => goTo('progress', id));
    };
    for (const r of rooms) {
      if (show('results') && r.thread?.summary && (match(r.name) || match(r.thread.summary))) {
        row(r.id, 'summary', r.thread.summary, filters.results, PackageCheck, () => setCenterTab('chat'));
      }
      for (const t of r.team?.tasks ?? []) {
        task(r.id, t.id, t.title, t.result, t.criteria, t.evidence, t.stop);
      }
    }
    for (const t of tasks) task(t.roomId, t.id, t.title, t.result, t.description, t.assignee, t.acceptanceCriteria);
    const openFile = (room: string, id: string, kind: 'resource' | 'artifact') => {
      useWorkspaceStore.setState({ centerTab: 'folder', libraryTarget: { room, id, kind } });
    };
    if (show('files')) {
      for (const r of resources) {
        if (isLegacyArchive(r) || !(match(r.name) || match(r.content))) continue;
        row(r.roomId, r.id, r.name, r.archiveCount ? tr('Archive', '归档') : filters.files,
          FileText, () => openFile(r.roomId, r.id, 'resource'));
      }
    }
    if (show('files') || show('results')) {
      for (const a of artifacts) {
        const version = a.versions.at(-1);
        if (match(a.title) || (version && match(version.content))) {
          row(a.roomId, a.id, a.title, tr('Document', '协作文档'), FileText,
            () => openFile(a.roomId, a.id, 'artifact'));
        }
      }
    }
    for (const n of mapNodes) {
      // Linked decisions/results are covered by their original public messages.
      if (n.messageSeq || !match(n.summary)) continue;
      if (n.type === 'decision' && show('decisions'))
        row(n.roomId, n.id, n.summary, filters.decisions, Scale, () => goTo('map', n.id));
      if (n.type === 'deliverable' && show('results'))
        row(n.roomId, n.id, n.summary, filters.results, PackageCheck, () => goTo('map', n.id));
    }
    if (show('results') || show('decisions')) {
      let count = 0;
      for (let i = history.length - 1; i >= 0 && count < 100; i--) {
        const m = history[i];
        const decision = m.tags?.includes('DECISION');
        const result = m.tags?.includes('RESULT');
        if (scope === 'decisions' && !decision || scope === 'results' && !result) continue;
        const at = m.content.toLowerCase().indexOf(q);
        if (at < 0 || !names.has(m.roomId)) continue;
        count++;
        const label = decision ? filters.decisions : result ? filters.results : m.senderName;
        row(m.roomId, 'm' + m.id, (at > 20 ? '…' : '') + m.content.slice(Math.max(at - 20, 0), at + 70),
          label, decision ? Scale : result ? PackageCheck : MessageSquare, () => goTo('chat', m.id));
      }
    }
    return rows;
  }, [query, scope, rooms, agents, history, tasks, mapNodes, resources, artifacts,
    activeRoomId, setActiveRoom, selectAgent, setCenterTab]);
  const active = Math.min(index, results.length - 1);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector('input')?.focus();
    return () => el.close();
  }, []);
  useEffect(() => {
    dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  function choose(i: number) {
    const row = results[i];
    if (row) {
      close();
      row.run();
    }
  }
  return (
    <dialog
      className="quick-search"
      ref={dialog}
      onCancel={close}
      aria-label="搜索工作台"
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || !results.length) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          setIndex((active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
        }
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          choose(active);
        }
      }}
    >
      <div>
        <label>
          <Search size={18} />
          <input
            aria-label={tr('Search projects, members, and messages', '搜索项目、成员和消息')}
            placeholder={tr('Find projects, tasks, files or public messages…', '搜索项目、成员、任务、资料和公开消息')}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
          />
          <button title={tr('Close', '关闭搜索')} onClick={close}>
            <X size={16} />
          </button>
        </label>
        <div className="flex flex-wrap items-center gap-1 px-3 pt-2">
          {(Object.keys(filters) as (keyof typeof filters)[]).map((key) => (
            <button type="button" key={key} aria-pressed={scope === key}
              className="rounded-md px-2 py-1 text-xs text-slate-600 hover:bg-slate-100 aria-pressed:bg-slate-900 aria-pressed:text-white"
              onClick={() => { setScope(key); setIndex(0); dialog.current?.querySelector('input')?.focus(); }}>
              {filters[key]}
            </button>
          ))}
          <small className="hidden sm:inline">{tr('Private chats excluded', '不含私聊')}</small>
        </div>
        <div role="listbox">
          {results.map(({ id, title, detail, icon: Icon }, i) => (
            <button key={id} role="option" aria-selected={active === i} onClick={() => choose(i)}>
              <Icon size={16} />
              <span className="truncate">{title}</span>
              <small className="truncate">{detail}</small>
            </button>
          ))}
          {!results.length && <p className="p-6 text-center text-sm text-neutral-500">{tr('No matching results', '没有匹配的结果')}</p>}
        </div>
        <div className="search-keys">{tr('↑ ↓ Navigate   ↵ Open   Esc Close', '↑ ↓ 选择　 ↵ 打开　 Esc 关闭')}</div>
      </div>
    </dialog>
  );
}

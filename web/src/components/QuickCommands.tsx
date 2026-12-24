import { useState, useEffect, useRef, useLayoutEffect, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  Paperclip,
  ListChecks,
  Gauge,
  MessageCirclePlus,
  GitFork,
  CircleDashed,
  Archive,
  MessagesSquare,
  Blocks,
  BookOpen,
  Check,
  X,
  Slash,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import { SKILL_SOURCE_META, useSkillsStore } from '../skillsStore';
import { t, useI18n } from '../i18n';
import type { DiscoveredSkill, Room } from '../types';
import { Council } from './Council';
import { ProjectMemory, WorkspaceAccess } from './ProjectTools';
import { Interview } from './Interview';
import { SkillLibrary } from './SkillLibrary';
import { QuickPanel } from './QuickPanels';
import { useQuick, saveQuick, visibleMessages, type Skill } from './quick';
import './commands.css';

type Action = {
  id: string;
  title: string;
  hint: string;
  Icon: typeof Slash;
  skill?: Skill;
  discovered?: DiscoveredSkill;
};

function buildActions(
  r: Room,
  privateView: boolean,
  customSkills: Skill[],
  discoveredSkills: DiscoveredSkill[],
): Action[] {
  const builtinMenu: Action[] = [
    { id: 'ask', title: t('Clarify first', '先问清楚'), hint: t('Clarify requirements step by step', '逐项澄清需求'), Icon: MessagesSquare },
    { id: 'council', title: t('Model council','多模型会审'), hint: t('/council · Independent answers and peer review','/council · 独立提案、互审与汇总'),Icon:MessagesSquare },
    { id: 'memory', title:t('Project memory','项目记忆'),hint:t('/memory · Decisions and handoff notes','/memory · 决策与交接记录'),Icon:BookOpen },
    { id: 'workspace', title:t('Workspace access','工作区授权'),hint:t('/workspace · Team file access','/workspace · 团队文件与写回权限'),Icon:Paperclip },
    { id: 'review', title: t('Code review', '代码审查'), hint: t('Review uncommitted changes', '审查未提交变更'), Icon: ListChecks },
    { id: 'side', title: t('Side chat', '侧边'), hint: t('Start a quick side conversation', '发起独立侧聊'), Icon: MessageCirclePlus },
    {
      id: 'branch',
      title: t('Fork branch', '创建聊天分支'),
      hint: t('Branch from public messages', '从公开消息分叉'),
      Icon: GitFork,
    },
    {
      id: 'compact',
      title: t('Compact', '压缩'),
      hint: r.compact ? t('Update or disable context summary', '更新或停用对话摘要') : t('Summarize chat context', '压缩当前聊天上下文'),
      Icon: CircleDashed,
    },
    { id: 'mcp', title: 'MCP', hint: t('Workspace connection & agent status', '工作台连接与成员状态'), Icon: Paperclip },
    { id: 'usage', title: t('Usage & quota', '用量与额度'), hint: t('Token usage and client quotas', '客户端用量和额度'), Icon: Gauge },
    { id: 'skills', title: t('Skills', '管理技能'), hint: t('Scan, import or create skills', '扫描、导入或新建技能'), Icon: Blocks },
    { id: 'archive', title: t('Archive', '归档'), hint: t('Hide this chat from sidebar', '从侧栏归档当前聊天'), Icon: Archive },
  ];

  const seen = new Set(builtinMenu.map((m) => m.id));
  const menu: Action[] = [...builtinMenu];

  for (const s of customSkills) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    menu.push({ id: s.id, title: s.title, hint: '/' + s.id, Icon: BookOpen, skill: s });
  }

  const mountedSet = new Set(r.enabledSkills ?? []);
  const sortedDiscovered = [...discoveredSkills].sort((a, b) => {
    const am = mountedSet.has(a.id) ? 1 : 0;
    const bm = mountedSet.has(b.id) ? 1 : 0;
    if (am !== bm) return bm - am;
    return a.id.localeCompare(b.id);
  });

  for (const ds of sortedDiscovered) {
    if (seen.has(ds.id)) continue;
    seen.add(ds.id);
    menu.push({
      id: ds.id,
      title: '/' + ds.id,
      hint: ds.description || ds.name,
      Icon: BookOpen,
      discovered: ds,
    });
  }

  return menu.filter((m) => !privateView || !['branch', 'compact', 'archive','memory','workspace','council'].includes(m.id));
}

export function Archived() {
  const archived = useQuick((s) => s.archived);
  const rooms = useWorkspaceStore((s) => s.rooms).filter((r) => archived.includes(r.id));
  if (!rooms.length) return null;
  return (
    <details className="archive-list">
      <summary>{t(`Archived · ${rooms.length}`, `已归档 · ${rooms.length}`)}</summary>
      {rooms.map((r) => (
        <button
          title={t(`Restore ${r.name}`, '恢复 ' + r.name)}
          key={r.id}
          onClick={() => {
            const all = useWorkspaceStore.getState();
            const ids = [r.id];
            let parent = r.thread?.parentId;
            while (parent && !ids.includes(parent)) {
              ids.push(parent);
              parent = all.rooms.find((x) => x.id === parent)?.thread?.parentId;
            }
            saveQuick({ archived: archived.filter((x) => !ids.includes(x)) });
            all.setActiveRoom(r.id);
          }}
        >
          <span>{r.name}</span>
          {t('Restore', '恢复')}
        </button>
      ))}
    </details>
  );
}

function ArchiveRoom({ room, close }: { room: Room; close: () => void }) {
  const { rooms, setActiveRoom } = useWorkspaceStore.getState();
  const archived = useQuick((s) => s.archived);
  const [error, fail] = useState('');
  const hidden = new Set([...archived, room.id]);
  const parent = room.thread?.parentId;
  const next =
    rooms.find((r) => r.id === parent && !hidden.has(r.id)) ??
    rooms.find((r) => !r.thread && !hidden.has(r.id));
  return (
    <>
      <p>
        {t(`Archive "${room.name}"? Restore anytime in Settings → Archive.`, `归档「${room.name}」？可随时在设置 → 存档管理恢复。`)}
      </p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button
          className="qp-primary"
          onClick={() => {
            try {
              saveQuick({ archived: [...hidden] });
              close();
              if (next) setActiveRoom(next.id);
            } catch (e) {
              fail((e as Error).message);
            }
          }}
        >
          {t('Archive', '确认归档')}
        </button>
      </footer>
    </>
  );
}

function DiscoveredSkillRunner({
  skill,
  room,
  initial,
  apply,
  close,
}: {
  skill: DiscoveredSkill;
  room: Room;
  initial: string;
  apply: (s: string) => void;
  close: () => void;
}) {
  const { tr, lang } = useI18n();
  const updateRoom = useWorkspaceStore((s) => s.updateRoom);
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const isMounted = (room.enabledSkills ?? []).includes(skill.id);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetch(`/api/skills/${encodeURIComponent(skill.id)}/content?roomId=${encodeURIComponent(room.id)}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error('Failed to load skill'))))
      .then((data: { content?: string }) => {
        if (active) setContent(data.content || '');
      })
      .catch((e: Error) => {
        if (active) setError(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [skill.id, room.id]);

  const toggleMount = async () => {
    const current = room.enabledSkills ?? [];
    const next = current.includes(skill.id)
      ? current.filter((id) => id !== skill.id)
      : [...current, skill.id];
    await updateRoom(room.id, { enabledSkills: next });
    close();
  };

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
        {skill.sources.map((src) => {
          const meta = SKILL_SOURCE_META[src];
          return (
            <span
              key={src}
              className="sl-source-badge"
              data-skill-source={src}
            >
              {lang === 'zh' ? meta.zh : meta.en}
            </span>
          );
        })}
        <span className="sl-editor-path">
          {skill.filePath}
        </span>
      </div>
      {error && <p role="alert">{error}</p>}
      <pre style={{ maxHeight: 280, overflow: 'auto' }}>
        {loading ? tr('Loading…', '加载中…') : content || skill.description}
      </pre>
      <footer>
        <button type="button" onClick={() => void toggleMount()}>
          {isMounted ? (
            <>
              <Check size={13} /> {tr('Mounted (Unmount)', '已挂载（点击移除）')}
            </>
          ) : (
            tr('Mount on chat', '挂载到本对话')
          )}
        </button>
        <button
          type="button"
          className="qp-primary"
          disabled={loading}
          onClick={() =>
            apply(
              [initial, `[Skill /${skill.id}]\n${content || skill.description}`]
                .filter(Boolean)
                .join('\n\n'),
            )
          }
        >
          {tr('Insert into draft', '填入草稿')}
        </button>
      </footer>
    </>
  );
}

function CommandDialog({
  action,
  room,
  sideScope,
  initial,
  close,
  apply,
}: {
  action: Action;
  room: Room;
  sideScope: string;
  initial: string;
  close: () => void;
  apply: (s: string) => void;
}) {
  const { tr } = useI18n();
  const d = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = d.current!;
    el.showModal();
    el.querySelector('textarea')?.focus();
    return () => el.close();
  }, []);
  const { id, Icon, title, skill, discovered } = action;
  return createPortal(
    <dialog
      ref={d}
      aria-label={title}
      className={'quick-dialog ' + (id === 'side' ? 'side-dialog' : '')}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div>
        <header>
          <Icon size={18} />
          <b>{title}</b>
          <button aria-label={tr('Close', '关闭')} onClick={close}>
            <X size={17} />
          </button>
        </header>
        {id === 'ask' || skill?.questions ? (
          <Interview room={room} initial={initial} skill={skill} apply={apply} />
        ) : id === 'council' ? (
          <Council room={room} initial={initial} apply={apply} close={close} />
        ) : id === 'memory' ? (
          <ProjectMemory room={room} initial={initial} apply={apply} close={close} />
        ) : id === 'workspace' ? (
          <WorkspaceAccess room={room} />
        ) : id === 'skills' ? (
          <SkillLibrary />
        ) : id === 'archive' ? (
          <ArchiveRoom room={room} close={close} />
        ) : discovered ? (
          <DiscoveredSkillRunner
            skill={discovered}
            room={room}
            initial={initial}
            apply={apply}
            close={close}
          />
        ) : skill ? (
          <>
            <pre>{skill.content}</pre>
            <footer>
              <button
                className="qp-primary"
                onClick={() => apply([initial, skill.content].filter(Boolean).join('\n\n'))}
              >
                {tr('Insert into draft', '填入草稿')}
              </button>
            </footer>
          </>
        ) : (
          <QuickPanel
            key={id === 'side' ? sideScope : id}
            room={room}
            sideScope={sideScope}
            op={id}
            apply={apply}
            initial={initial}
            close={close}
          />
        )}
      </div>
    </dialog>,
    document.body,
  );
}

export function useQuickCommands(
  room: Room,
  text: string,
  privateView: boolean,
  sideScope: string,
  input: RefObject<HTMLTextAreaElement | null>,
  write: (value: string) => void,
  disabled: boolean,
) {
  const { tr, lang } = useI18n();
  const customSkills = useQuick((s) => s.skills);
  const discoveredSkills = useSkillsStore((s) => s.skills);
  const loadedSkills = useSkillsStore((s) => s.loaded);
  const loadSkills = useSkillsStore((s) => s.loadSkills);

  const [open, setOpen] = useState(false);
  const [index, select] = useState(0);
  const [panel, display] = useState<{ action: Action; initial: string }>();
  const [query, search] = useState('');
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open && !loadedSkills) {
      void loadSkills(room.id, false);
    }
  }, [open, loadedSkills, loadSkills, room.id]);

  const parse = (value: string) => value.match(/^\/([^\s/]*)(?:\s+([\s\S]*))?$/u);
  const match = query || text === '/' ? parse(text) : null;
  const filter = query.toLowerCase();
  const allActions = buildActions(room, privateView, customSkills, discoveredSkills);

  const menu = open
    ? allActions
        .filter((m) => {
          if (!filter) return true;
          if ([m.id, m.title, m.hint].some((v) => v.toLowerCase().includes(filter))) return true;
          if (
            m.discovered?.sources.some(
              (src) =>
                SKILL_SOURCE_META[src].en.toLowerCase().includes(filter) ||
                SKILL_SOURCE_META[src].zh.toLowerCase().includes(filter),
            )
          ) {
            return true;
          }
          return false;
        })
        .sort((a, b) => Number(b.id === filter) - Number(a.id === filter))
        .slice(0, filter ? 30 : 22)
    : [];

  const visible = menu.length > 0 && !disabled;
  const active = Math.min(index, menu.length - 1);
  const stripped = match ? (match[2] ?? '') : text;

  function changed(next: string) {
    const command = parse(next);
    if (
      command &&
      command[2] !== undefined &&
      !allActions.some(
        (m) => m.id === command[1].toLowerCase() && (m.skill || m.discovered || ['ask', 'side','council','memory'].includes(m.id)),
      )
    ) {
      setOpen(false);
      return;
    }
    setOpen(!!command);
    search(command?.[1] ?? '');
    select(0);
  }

  useLayoutEffect(() => {
    if (visible) list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, visible, query]);

  function openAction(action: Action) {
    setOpen(false);
    if (match) write(stripped);
    if (action.id === 'branch') {
      const state = useWorkspaceStore.getState();
      const source = visibleMessages(state.messages, room.id).at(-1);
      state.setMobileSidebarOpen(false);
      useWorkspaceStore.setState({
        threadEditor: {
          op: 'create',
          parent: room.thread?.kind === 'thread' ? room.thread.parentId : room.id,
          source,
        },
      });
      return;
    }
    display({ action, initial: stripped });
  }

  function key(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (!visible) return false;
    if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      if (match) write(stripped);
      return true;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      select((active + (e.key === 'ArrowDown' ? 1 : -1) + menu.length) % menu.length);
      return true;
    }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
      e.preventDefault();
      openAction(menu[active]);
      return true;
    }
    return false;
  }

  function close() {
    display(undefined);
    requestAnimationFrame(() => input.current?.focus());
  }

  const mountedSet = new Set(room.enabledSkills ?? []);

  return {
    key,
    changed,
    visible,
    blur: () => setOpen(false),
    invoke: () => {
      if (visible) openAction(menu[active]);
    },
    openMenu: () => {
      input.current?.focus();
      search('');
      select(0);
      setOpen(true);
    },
    button: (
      <button
        type="button"
        className="icon-btn command-trigger"
        title={tr('Quick commands /', '快捷操作 /')}
        aria-label={tr('Quick commands', '快捷操作')}
        aria-expanded={visible}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          input.current?.focus();
          search('');
          select(0);
          setOpen((v) => !v);
        }}
      >
        <Slash size={15} />
      </button>
    ),
    content: (
      <>
        {visible && (
          <div
            className="command-list"
            ref={list}
            role="listbox"
            aria-label={tr('Quick commands', '快捷操作')}
            onMouseDown={(e) => e.preventDefault()}
          >
            {menu.map((m, i) => (
              <button
                type="button"
                role="option"
                aria-selected={i === active}
                key={m.id}
                title={'/' + m.id}
                onMouseMove={() => {
                  if (active !== i) select(i);
                }}
                onClick={() => openAction(m)}
              >
                <m.Icon size={17} strokeWidth={1.7} />
                <b>{m.title}</b>
                {m.discovered && (
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      flexShrink: 0,
                      marginLeft: 2,
                    }}
                  >
                    {m.discovered.sources.slice(0, 2).map((src) => {
                      const meta = SKILL_SOURCE_META[src];
                      return (
                        <span
                          key={src}
                          className="sl-source-badge sl-source-badge-sm"
                          data-skill-source={src}
                        >
                          {lang === 'zh' ? meta.zh : meta.en}
                        </span>
                      );
                    })}
                    {mountedSet.has(m.discovered.id) && (
                      <Check size={12} style={{ color: 'var(--sl-accent)' }} />
                    )}
                  </span>
                )}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {m.hint}
                </span>
              </button>
            ))}
          </div>
        )}
        {panel && (
          <CommandDialog
            room={room}
            sideScope={sideScope}
            action={panel.action}
            initial={panel.initial}
            close={close}
            apply={(s) => {
              write(s);
              close();
            }}
          />
        )}
      </>
    ),
  };
}

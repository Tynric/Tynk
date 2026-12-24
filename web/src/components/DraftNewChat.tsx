import { modCombo, modKey } from './desktopBridge';
import { teamAction } from './TeamProgress';
import { ComposerAdd, AddTray, prepareMessage,validateFiles,type Extras } from './ComposerAdd';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowUp,
  Blocks,
  Bug,
  ChevronDown,
  Compass,
  Folder,
  FolderPlus,
  GitBranch,
  Laptop,
  Layers,
  LoaderCircle,
  Menu,
  MessageSquare,
  PanelLeft,
  Sparkles,
} from 'lucide-react';
import { useWorkspaceStore, type DraftComposerState } from '../store';
import { useI18n } from '../i18n';
import { buildSortedEmployeeRoster } from '../defaultAgent';
import { DraftTeam, chosenTeam, draftLayout, initialTeam, useStructures, type Selection } from './DraftTeam';
import type { Room } from '../types';
import { restoreFirstMessage,startFirstMessage,sentFirstMessage } from './Composer';
import { AgentIcon } from './AgentBadge';
import { SkillsPopover } from './SkillsPopover';
import { handleWindowDragDoubleClick, handleWindowDragMouseDown } from '../windowDrag';

export function DraftNewChat({
  draft,
  collapsed,
  onExpand,
}: {
  draft: DraftComposerState;
  collapsed: boolean;
  onExpand: () => void;
}) {
  const { tr } = useI18n();
  const {
    rooms,
    agents,
    prefs,
    userName,
    setActiveRoom,
    cancelDraft,
    setMobileSidebarOpen,
    sendHumanMessage,
  } = useWorkspaceStore(
    useShallow((s) => ({
      rooms: s.rooms,
      agents: s.agents,
      prefs: s.prefs,
      userName: s.userName,
      setActiveRoom: s.setActiveRoom,
      cancelDraft: s.cancelDraft,
      setMobileSidebarOpen: s.setMobileSidebarOpen,
      sendHumanMessage: s.sendHumanMessage,
    })),
  );

  // Top-level projects available to attach a new sub-task to
  const topProjects = useMemo(
    () =>
      rooms.filter(
        (r) =>
          !r.thread &&
          (Boolean(r.workspacePath) ||
            Boolean(r.workspacePaths && r.workspacePaths.length > 0) ||
            rooms.some((child) => child.thread?.parentId === r.id)),
      ),
    [rooms],
  );

  const [targetParentId, setTargetParentId] = useState<string | null>(
    draft.kind === 'subtask' ? (draft.parentId ?? null) : null,
  );
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const [projectNameInput, setProjectNameInput] = useState('');
  const [workspaceMode, setWorkspaceMode] = useState<'current' | 'worktree'>('current');
  const [selection, setSelection] = useState<Selection | null>(null);
  const [teamFocus, setTeamFocus] = useState<'members' | 'structure'>('members');
  const structures = useStructures();
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const [skillsMenuOpen, setSkillsMenuOpen] = useState(false);
  const [swarmMode, setSwarmMode] = useState(false);
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [pickingFolder, setPickingFolder] = useState(false);
  const [extras,setExtras]=useState<Extras>({});
  const attach=(files:File[])=>{
    const all=[...extras.files??[],...files];
    const problem=validateFiles(all);
    setError(problem);
    if(!problem)setExtras({...extras,files:all});
  };
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(200, Math.max(58, el.scrollHeight)) + 'px';
  }, [text]);

  // Sync state whenever the user clicks a different entry point (New chat / + Project / + New sub-task)
  useEffect(() => {
    setExtras({});
    setTargetParentId(draft.kind === 'subtask' ? (draft.parentId ?? null) : null);
    setFolderPath(null);
    setProjectNameInput('');
    setWorkspaceMode('current');
    setSelection(null);
    setContextMenuOpen(false);
    setWorkspaceMenuOpen(false);
    setAgentMenuOpen(false);
    setSkillsMenuOpen(false);
    const parent =
      draft.kind === 'subtask' && draft.parentId ? rooms.find((r) => r.id === draft.parentId) : undefined;
    setSelectedSkills(parent?.enabledSkills ? [...parent.enabledSkills] : []);
    setError('');
    textareaRef.current?.focus();
  }, [draft.kind, draft.parentId]);

  const parentProject: Room | null = targetParentId
    ? (rooms.find((r) => r.id === targetParentId) ?? null)
    : null;

  const roster = useMemo(
    () =>
      buildSortedEmployeeRoster(
        parentProject ? agents.filter((a) => a.roomId === parentProject.id && !a.muted) : agents,
      ),
    [agents, parentProject],
  );
  const team = selection ?? initialTeam(roster, parentProject, prefs.defaultAgentKey);
  const members = chosenTeam(team, roster);
  const layout = draftLayout(team, members);
  const [ModeIcon, modeLabel] = structures[team.mode];
  const openTeam = (focus: 'members' | 'structure') => {
    setTeamFocus(focus);
    setAgentMenuOpen(true);
    setWorkspaceMenuOpen(false);
    setContextMenuOpen(false);
    setSkillsMenuOpen(false);
  };
  const unavailable =
    targetParentId && !parentProject
      ? tr('Project unavailable. Select another project.', '原项目不可用，请重新选择项目。')
      : members.length !== team.keys.length || members.length > 40
        ? tr('Check the selected members (up to 40).', '请重新确认成员，最多选择 40 位。')
        : '';

  const isCreatingNewProject = !parentProject && (draft.kind === 'project' || Boolean(folderPath));
  const folderName = folderPath ? folderPath.split('/').filter(Boolean).pop() || folderPath : '';

  const handlePickFolder = async () => {
    if (pickingFolder) return;
    setPickingFolder(true);
    setContextMenuOpen(false);
    try {
      const res = await fetch('/api/system/pick-folder', { method: 'POST' });
      const data = await res.json();
      if (data.ok && data.path) {
        setTargetParentId(null);
        setFolderPath(data.path);
        if (parentProject) {
          setSelection(null);
          setSelectedSkills([]);
        }
        const base = String(data.path).split('/').filter(Boolean).pop() || '';
        if (!projectNameInput.trim() && base) setProjectNameInput(base);
      }
    } finally {
      setPickingFolder(false);
    }
  };

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const content = text.trim();
    if ((!content && !extras.files?.length) || sending || unavailable) return;
    if(extras.mode==='goal'&&(!content||content.length>4000)){setError('请输入 1–4000 字的目标');return}
    setSending(true);
    setError('');

    const openAndSend = async (created: Room) => {
      useWorkspaceStore.setState((s) => ({
        rooms: s.rooms.some((r) => r.id === created.id)
          ? s.rooms.map((r) => (r.id === created.id ? { ...r, ...created } : r))
          : [...s.rooms, created],
      }));
      startFirstMessage(created.id,content,extras);
      setActiveRoom(created.id);
      try {
        if (swarmMode && content && !extras.files?.length) {
          await teamAction(created.id, { op: 'goal', text: content, swarm: true });
          return sentFirstMessage(created.id, content, extras);
        }
        const prepared=await prepareMessage(created.id,content,extras);
        if (await sendHumanMessage(created.id, prepared, undefined, undefined, undefined, extras.mode === 'goal' ? content : undefined)) return sentFirstMessage(created.id,content,extras);
        restoreFirstMessage(created.id, content, tr('Not sent. Draft kept.', '消息未发送，已保留草稿。'));
      } catch (err) {
        restoreFirstMessage(
          created.id,
          content,
          err instanceof Error ? err.message : tr('Not sent', '消息未发送'),
        );
      }
    };
    try {
      const snippetTitle = content.replace(/\s+/g, ' ').slice(0, 26).trim() || tr('New chat', '新对话');

      // Case 1: Sub-task inside an existing project
      if (parentProject) {
        const siblings = rooms.filter((r) => r.thread?.parentId === parentProject.id);
        let threadName = snippetTitle;
        let suffix = 2;
        while (siblings.some((s) => s.name === threadName)) {
          threadName = `${snippetTitle} (${suffix++})`;
        }
        const memberNames = selection ? members.map((m) => m.name) : undefined;

        const res = await fetch(`/api/rooms/${encodeURIComponent(parentProject.id)}/threads`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            op: 'create',
            name: threadName,
            kind: 'thread',
            members: memberNames,
            layout: selection ? layout : undefined,
            workspace: parentProject.workspacePath ? workspaceMode : 'empty',
            sourceRoomId: parentProject.id,
            requestId: crypto.randomUUID?.() ?? String(Date.now()),
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || tr('Failed to create sub-task', '创建分任务失败'));
        const created: Room = data.room;
        const parentSkills = parentProject.enabledSkills ?? [];
        const skillsChanged =
          selectedSkills.length !== parentSkills.length ||
          selectedSkills.some((id) => !parentSkills.includes(id));
        if (skillsChanged) {
          await fetch(`/api/rooms/${encodeURIComponent(created.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabledSkills: selectedSkills }),
          }).catch(() => {});
          created.enabledSkills = [...selectedSkills];
        }
        await openAndSend(created);
        return;
      }

      // Case 2 & 3: New Project (with folder or project mode) OR pure New Chat
      const roomName = isCreatingNewProject
        ? projectNameInput.trim() || folderName || snippetTitle
        : snippetTitle;

      const res = await fetch('/api/rooms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: roomName,
          leadName: layout?.leadName ?? 'Human',
          layout,
          workspacePath: folderPath || undefined,
          mode: team.mode,
          enabledSkills: selectedSkills.length > 0 ? selectedSkills : undefined,
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || tr('Failed to create', '创建失败'));
      }
      const created = (await res.json()) as Room;

      await openAndSend(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Failed to send', '发送失败'));
      setSending(false);
    }
  };

  const hint =
    prefs.sendKey === 'shift-enter' ? 'Shift+Enter' : prefs.sendKey === 'cmd-enter' ? `${modKey}+Enter` : 'Enter';

  const contextLabel = parentProject
    ? parentProject.name
    : folderPath
      ? folderName
      : draft.kind === 'project'
        ? tr('Choose folder', '选择文件夹')
        : tr('Chat only', '纯对话');

  const greetingName =
    userName && userName !== '我' && userName !== 'Me'
      ? tr(`, ${userName}`, `，${userName}`)
      : '';

  const starters = useMemo(
    () => [
      {
        id: 'review',
        icon: Sparkles,
        accent: 'text-indigo-600 bg-indigo-50',
        title: tr('Multi-Agent Design Review', '多 Agent 方案评审'),
        desc: tr('Get architectural critiques and edge cases from different models', '让不同模型交叉评审方案、挑出边界隐患与折中点'),
        prompt: tr(
          'Review this architecture and propose improvements, trade-offs, and key risks before we build:\n',
          '请从架构、边界风险和可维护性角度评审以下方案，并给出改进建议：\n',
        ),
      },
      {
        id: 'build',
        icon: Layers,
        accent: 'text-emerald-600 bg-emerald-50',
        title: tr('Parallel Feature Build', '并行拆解与开发'),
        desc: tr('Split a goal into clear steps with acceptance criteria', '把需求拆成可验证子任务，分工推进并互相验收'),
        prompt: tr(
          'Break this feature into concrete implementation steps with acceptance criteria and assign roles:\n',
          '请把以下需求拆解为清晰的开发步骤与验收标准，并安排角色分工：\n',
        ),
      },
      {
        id: 'research',
        icon: Compass,
        accent: 'text-sky-600 bg-sky-50',
        title: tr('Deep Research & Comparison', '深度调研与对比'),
        desc: tr('Compare libraries, approaches, and trade-offs side by side', '多视角横向对比技术选型，输出结论与决策矩阵'),
        prompt: tr(
          'Compare the best options for this problem in a concise table with pros, cons, and a recommendation:\n',
          '请调研并横向对比以下方向的优缺点、适用场景，并给出推荐结论：\n',
        ),
      },
      {
        id: 'debug',
        icon: Bug,
        accent: 'text-amber-600 bg-amber-50',
        title: tr('Bug Hunt & Refactor Audit', '排障审查与重构'),
        desc: tr('Trace root causes, patch regressions, and verify fixes', '定位根因、检查回归风险并设计最小修复方案'),
        prompt: tr(
          'Audit this codebase/module for subtle bugs, edge cases, and UX issues, then propose targeted fixes:\n',
          '请帮我排查当前模块里的潜在 Bug、边界问题与交互隐患，并给出修复清单：\n',
        ),
      },
    ],
    [tr],
  );

  const selectedKeySet = useMemo(() => new Set(team.keys), [team.keys]);

  const toggleQuickMember = (empKey: string) => {
    const exists = selectedKeySet.has(empKey);
    if (exists && team.keys.length <= 1) {
      openTeam('members');
      return;
    }
    const nextKeys = exists ? team.keys.filter((k) => k !== empKey) : [...team.keys, empKey];
    setSelection({ ...team, keys: nextKeys });
    setError('');
  };

  return (
    <main
      className={'tynk-main ' + (prefs.chatBg === 'gray' ? 'muted-canvas' : '')}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          if (contextMenuOpen || workspaceMenuOpen || agentMenuOpen || skillsMenuOpen) {
            setContextMenuOpen(false);
            setWorkspaceMenuOpen(false);
            setAgentMenuOpen(false);
            setSkillsMenuOpen(false);
          } else if (!text.trim()) {
            cancelDraft();
          }
        }
      }}
    >
      {/* Minimal seamless top chrome bar */}
      {agentMenuOpen && (
        <DraftTeam
          roster={roster}
          selection={team}
          focus={teamFocus}
          parent={!!parentProject}
          onClose={() => setAgentMenuOpen(false)}
          onApply={(next) => {
            setSelection(next);
            setAgentMenuOpen(false);
            setError('');
          }}
        />
      )}
      <header
        className="workspace-bar !border-b-0"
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
            <button
              className="icon-btn hidden md:flex"
              title={tr(`Expand sidebar  ${modCombo('B')}`, `展开侧栏  ${modCombo('B')}`)}
              onClick={onExpand}
            >
              <PanelLeft size={18} />
            </button>
          )}
        </div>
      </header>

      {/* Tynk Studio Creation Launchpad */}
      <div className="draft-launchpad flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-5 py-8">
        <div className="w-full max-w-[700px] space-y-6">
          {/* Brand Hero Greeting */}
          <div className="flex flex-col items-center text-center">
            <img
              src="/apple-touch-icon.png"
              alt="Tynk"
              draggable={false}
              className="mb-4 h-16 w-16 select-none rounded-[18px] object-cover shadow-[0_12px_30px_-6px_rgba(37,99,235,0.34)] ring-1 ring-black/5"
            />
            <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-indigo-200/70 bg-indigo-50/70 px-2.5 py-0.5 text-[11px] font-medium text-indigo-700">
              <span className="h-1.5 w-1.5 rounded-full bg-indigo-500" />
              {parentProject
                ? tr(`Branch inside ${parentProject.name}`, `在「${parentProject.name}」下开启新协作`)
                : tr('Multi-Agent Studio Workspace', '多 Agent 协同工作台')}
            </div>
            <h1 className="text-[26px] font-semibold tracking-tight text-slate-900">
              {parentProject
                ? tr(`${parentProject.name} · What's next?`, `${parentProject.name} · 接下来做什么？`)
                : tr(`Good to see you${greetingName}. What's next?`, `你好${greetingName}，接下来做什么？`)}
            </h1>
            <p className="mt-1.5 max-w-md text-[13px] text-slate-500">
              {tr(
                'Coordinate local CLIs and cloud AI teammates in one focused room.',
                '把不同 AI 成员拉进同一个房间，分工协作、交叉验收、沉淀成果。',
              )}
            </p>
          </div>

          {/* Unified Studio Floating Card */}
          <div className="draft-composer-card rounded-[24px] border border-slate-200/90 bg-white shadow-[0_12px_40px_-10px_rgba(15,23,42,0.09),0_2px_6px_rgba(15,23,42,0.04)] transition focus-within:border-indigo-400/70 focus-within:shadow-[0_16px_44px_-10px_rgba(79,70,229,0.16),0_0_0_3px_rgba(79,70,229,0.09)]">
            {/* Top Context Strip (Project / Folder / Checkout Mode) */}
            <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 px-4 py-2.5 text-xs text-slate-600">
              {/* Project / Folder Picker Pill */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => {
                    setContextMenuOpen((v) => !v);
                    setWorkspaceMenuOpen(false);
                    setAgentMenuOpen(false);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-slate-700 transition hover:bg-slate-100"
                >
                  {parentProject || folderPath || draft.kind === 'project' ? (
                    <Folder size={13} className="text-slate-500" />
                  ) : (
                    <MessageSquare size={13} className="text-slate-500" />
                  )}
                  <span className="max-w-[160px] truncate">{contextLabel}</span>
                  <ChevronDown size={12} className="text-slate-400" />
                </button>
                {contextMenuOpen && (
                  <>
                    <div className="fixed inset-0 z-20" onClick={() => setContextMenuOpen(false)} />
                    <div className="project-menu !left-0 !right-auto !top-full mt-1">
                      <button type="button" onClick={() => void handlePickFolder()}>
                        <FolderPlus size={14} />
                        <span>{tr('Choose local folder…', '选择本地文件夹…')}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTargetParentId(null);
                          setFolderPath(null);
                          setProjectNameInput('');
                          if (parentProject) {
                            setSelection(null);
                            setSelectedSkills([]);
                          }
                          setContextMenuOpen(false);
                        }}
                      >
                        <MessageSquare size={14} />
                        <span>{tr('Chat only', '纯对话')}</span>
                      </button>
                      {topProjects.length > 0 && (
                        <>
                          <div className="my-1 border-t border-slate-100" />
                          {topProjects.map((p) => (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() => {
                                setTargetParentId(p.id);
                                setFolderPath(null);
                                setSelection(null);
                                setSelectedSkills(p.enabledSkills ?? []);
                                setContextMenuOpen(false);
                              }}
                            >
                              <Folder size={14} />
                              <span className="truncate">{p.name}</span>
                            </button>
                          ))}
                        </>
                      )}
                    </div>
                  </>
                )}
              </div>

              {/* Optional inline project name input when creating a new project */}
              {isCreatingNewProject && (
                <input
                  value={projectNameInput}
                  onChange={(e) => setProjectNameInput(e.target.value)}
                  placeholder={tr('Project name (optional)', '项目名称（可选）')}
                  className="h-6 w-36 rounded-md bg-slate-100/80 px-2 text-xs text-slate-800 outline-none placeholder:text-slate-400 focus:bg-slate-100"
                />
              )}

              {/* Workspace isolation pill (Local vs Worktree) for project sub-tasks */}
              {parentProject && parentProject.workspacePath && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceMenuOpen((v) => !v);
                      setContextMenuOpen(false);
                      setAgentMenuOpen(false);
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs font-medium text-slate-600 transition hover:bg-slate-100"
                  >
                    <Laptop size={13} className="text-slate-400" />
                    <span>
                      {workspaceMode === 'worktree'
                        ? tr('Worktree', '独立工作树')
                        : tr('Local Checkout', '当前工作区')}
                    </span>
                    <ChevronDown size={12} className="text-slate-400" />
                  </button>
                  {workspaceMenuOpen && (
                    <>
                      <div className="fixed inset-0 z-20" onClick={() => setWorkspaceMenuOpen(false)} />
                      <div className="project-menu !left-0 !right-auto !top-full mt-1">
                        <button
                          type="button"
                          onClick={() => {
                            setWorkspaceMode('current');
                            setWorkspaceMenuOpen(false);
                          }}
                        >
                          <Laptop size={14} />
                          <span>{tr('Local Checkout', '当前工作区')}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setWorkspaceMode('worktree');
                            setWorkspaceMenuOpen(false);
                          }}
                        >
                          <GitBranch size={14} />
                          <span>{tr('Git Worktree', '独立工作树')}</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              <button
                type="button"
                disabled={sending}
                aria-label={tr('Structure', '管理架构')}
                onClick={() => openTeam('structure')}
                className="ml-auto inline-flex items-center gap-1.5 rounded-lg px-2 py-1 font-medium hover:bg-slate-100"
              >
                <ModeIcon size={14} />
                {modeLabel}
                <ChevronDown size={12} />
              </button>
            </div>

            {/* Composer Input */}
            <form onSubmit={(e) => void handleSend(e)} className="px-4 pt-3 pb-3">
              <AddTray value={extras} change={setExtras} disabled={sending}/>
              <textarea
                ref={textareaRef}
                readOnly={sending}
                rows={2}
                value={text}
                aria-label={tr('Message input', '消息输入框')}
                onPaste={e=>{if(!sending&&e.clipboardData.files.length){e.preventDefault();attach(Array.from(e.clipboardData.files))}}}
                onDragOver={e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault()}}
                onDrop={e=>{if(e.dataTransfer.files.length){e.preventDefault();if(!sending)attach(Array.from(e.dataTransfer.files))}}}
                placeholder={
                  extras.mode==='goal'?tr('Describe a persistent goal and success criteria','描述你的目标，并设定可衡量的预期成果'):extras.mode==='plan'?tr('What should we plan?','描述需要制定计划的任务'):parentProject
                    ? tr(`Ask anything in ${parentProject.name}…`, `在 ${parentProject.name} 中开始新任务…`)
                    : tr('Ask anything…', '输入你想做的事…')
                }
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (
                    e.key === 'Enter' &&
                    prefs.sendKey === 'enter' &&
                    e.ctrlKey &&
                    !e.metaKey &&
                    !e.altKey
                  ) {
                    e.preventDefault();
                    const el = e.currentTarget;
                    const start = el.selectionStart ?? text.length;
                    const end = el.selectionEnd ?? text.length;
                    const next = text.slice(0, start) + '\n' + text.slice(end);
                    setText(next);
                    requestAnimationFrame(() => {
                      el.setSelectionRange(start + 1, start + 1);
                    });
                    return;
                  }
                  if (
                    e.key === 'Enter' &&
                    (prefs.sendKey === 'shift-enter'
                      ? e.shiftKey
                      : prefs.sendKey === 'cmd-enter'
                        ? e.metaKey || e.ctrlKey
                        : !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
                  ) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                className="max-h-48 min-h-[56px] w-full resize-none bg-transparent text-[15px] leading-relaxed text-slate-900 outline-none placeholder:text-slate-400"
              />

              {/* Bottom Controls Bar inside the Card */}
              <div className="mt-2 flex items-center gap-2">
                <ComposerAdd value={extras} change={setExtras} disabled={sending||pickingFolder} room={parentProject??undefined} bindFolder={()=>void handlePickFolder()} focus={()=>textareaRef.current?.focus()}/>

                <button
                  type="button"
                  aria-label={tr('Choose members', '选择对话成员')}
                  disabled={sending}
                  title={members.map((m) => m.name).join('、')}
                  onClick={() => openTeam('members')}
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-full px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  <span className="flex -space-x-1">
                    {members.slice(0, 3).map((m) => (
                      <span key={m.key} className="rounded-full bg-white ring-1 ring-white">
                        <AgentIcon clientType={m.clientType} size="xs" />
                      </span>
                    ))}
                  </span>
                  <span className="max-w-[120px] truncate">
                    {members.length > 1
                      ? tr(members.length + ' members', members.length + ' 位成员')
                      : (members[0]?.name ?? tr('Members', '选择成员'))}
                  </span>
                  <ChevronDown size={12} />
                </button>

                {/* Skills Picker Pill */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      setSkillsMenuOpen((v) => !v);
                      setAgentMenuOpen(false);
                      setContextMenuOpen(false);
                      setWorkspaceMenuOpen(false);
                    }}
                    title={tr('Mount skills', '挂载技能')}
                    className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition ${
                      selectedSkills.length > 0
                        ? 'bg-blue-50 text-blue-700 hover:bg-blue-100'
                        : 'text-slate-600 hover:bg-slate-100'
                    }`}
                  >
                    <Blocks size={13} />
                    <span>
                      {selectedSkills.length > 0
                        ? tr(`Skills (${selectedSkills.length})`, `技能 (${selectedSkills.length})`)
                        : tr('Skills', '技能')}
                    </span>
                  </button>
                  {skillsMenuOpen && (
                    <SkillsPopover
                      roomId={parentProject?.id}
                      enabledIds={selectedSkills}
                      placement="top-left"
                      onToggle={(skillId) =>
                        setSelectedSkills((prev) =>
                          prev.includes(skillId) ? prev.filter((id) => id !== skillId) : [...prev, skillId],
                        )
                      }
                      onClear={() => setSelectedSkills([])}
                      onClose={() => setSkillsMenuOpen(false)}
                    />
                  )}
                </div>

                {/* Swarm Mode Toggle Pill */}
                <button
                  type="button"
                  aria-pressed={swarmMode}
                  disabled={sending}
                  onClick={() => setSwarmMode((v) => !v)}
                  title={tr(
                    'Swarm Mode: Lead agent clarifies with you or teammates, then decomposes and runs the full workflow',
                    'Swarm 模式：先澄清或向队友调研，信息齐备后自动拆解派单并走完全程',
                  )}
                  className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium transition ${
                    swarmMode
                      ? 'bg-indigo-600 text-white shadow-2xs hover:bg-indigo-500'
                      : 'text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <Sparkles size={13} />
                  <span>Swarm</span>
                </button>

                <div className="ml-auto flex items-center gap-2.5">
                  <span className="hidden text-[11px] text-slate-400 sm:inline">{hint}</span>
                  <button
                    type="submit"
                    title={tr('Send', '发送')}
                    disabled={(!text.trim() && (!extras.files?.length||extras.mode==='goal')) || sending || !!unavailable}
                    className="send !ml-0 !h-8 !w-8"
                  >
                    {sending ? (
                      <LoaderCircle className="animate-spin" size={15} />
                    ) : (
                      <ArrowUp size={16} strokeWidth={2.3} />
                    )}
                  </button>
                </div>
              </div>
            </form>
          </div>

          {(unavailable || error) && (
            <p role="alert" className="text-center text-xs text-rose-600">
              {unavailable || error}
            </p>
          )}

          {/* Ready Teammates Strip */}
          {roster.length > 0 && (
            <div className="flex flex-wrap items-center justify-center gap-1.5">
              <span className="mr-1 text-[11px] font-medium text-slate-400">
                {tr('Teammates:', '快速点将：')}
              </span>
              {roster.slice(0, 8).map((emp) => {
                const picked = selectedKeySet.has(emp.key);
                const isLive =
                  emp.sampleAgent.status === 'online' ||
                  emp.sampleAgent.status === 'working' ||
                  emp.sampleAgent.status === 'waiting';
                return (
                  <button
                    key={emp.key}
                    type="button"
                    disabled={sending}
                    data-selected={picked ? 'true' : undefined}
                    onClick={() => toggleQuickMember(emp.key)}
                    title={
                      picked
                        ? tr(`Selected: ${emp.name} (click to toggle)`, `已选：${emp.name}（点击切换）`)
                        : tr(`Add ${emp.name} to this conversation`, `将 ${emp.name} 加入本次对话`)
                    }
                    className={`draft-member-chip inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                      picked
                        ? 'border-indigo-300 bg-indigo-50/80 text-indigo-800 shadow-2xs'
                        : 'border-slate-200/80 bg-white/80 text-slate-600 hover:border-slate-300 hover:bg-white hover:text-slate-900'
                    }`}
                  >
                    <AgentIcon clientType={emp.clientType} size="xs" />
                    <span className="max-w-[96px] truncate">{emp.name}</span>
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        isLive ? 'bg-emerald-500' : 'bg-slate-300'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          )}

          {/* Quick-Start Multi-Agent Scenario Cards */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {starters.map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  disabled={sending}
                  onClick={() => {
                    setText(item.prompt);
                    requestAnimationFrame(() => {
                      const el = textareaRef.current;
                      if (el) {
                        el.focus();
                        el.setSelectionRange(item.prompt.length, item.prompt.length);
                      }
                    });
                  }}
                  className="draft-starter-card group flex items-start gap-3 rounded-2xl border border-slate-200/80 bg-white/85 p-3.5 text-left shadow-[0_1px_3px_rgba(15,23,42,0.03)] transition hover:-translate-y-0.5 hover:border-indigo-200/90 hover:bg-white hover:shadow-[0_8px_22px_-8px_rgba(79,70,229,0.14)]"
                >
                  <span
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${item.accent}`}
                  >
                    <Icon size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-semibold text-slate-800 group-hover:text-indigo-700">
                      {item.title}
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-relaxed text-slate-500">
                      {item.desc}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </main>
  );
}

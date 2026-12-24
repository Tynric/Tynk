import {useShallow} from 'zustand/react/shallow'
import { TeamProgress } from './TeamProgress';
import { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  CheckCircle2,
  Circle,
  Clock,
  Download,
  FileText,
  Folder,
  FolderOpen,
  History,
  Plus,
  Trash2,
  X,
} from 'lucide-react';
import { isLegacyArchive, useWorkspaceStore, type LibraryResource } from '../store';
import { useI18n } from '../i18n';
import { ProjectProgressSummary } from './ProjectProgressSummary';
import { TaskHandoffCard } from './TaskHandoffCard';
import { ProjectMapView } from './ProjectMapView';
import type { TaskStatus } from '../types';

const STATUS_CYCLE: Record<TaskStatus, TaskStatus> = {
  todo: 'in_progress',
  in_progress: 'review',
  review: 'done',
  done: 'todo',
};

const STATUS_BADGE: Record<TaskStatus, { label: string; cls: string }> = {
  todo: { label: '待开始', cls: 'bg-slate-100 text-slate-600' },
  in_progress: { label: '进行中', cls: 'bg-amber-50 text-amber-700 ring-1 ring-amber-200' },
  review: { label: '待交接', cls: 'bg-purple-50 text-purple-700 ring-1 ring-purple-200' },
  done: { label: '已完成', cls: 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200' },
};

function SharedFiles({ roomId }: { roomId: string }) {
  const { tr } = useI18n();
  const resources = useWorkspaceStore(useShallow((s) => s.resources.filter((r) => r.roomId === roomId)));
  const target = useWorkspaceStore((s) => s.libraryTarget);
  const [selected, select] = useState<string>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const preview = useRef<HTMLDivElement>(null);
  useEffect(() => {
    select(target?.room === roomId && target.kind === 'resource' ? target.id : undefined);
    setNotice('');
  }, [target, roomId]);
  const active = resources.find((r) => r.id === selected);
  useEffect(() => {
    if (active) preview.current?.scrollIntoView({ block: 'nearest' });
  }, [active?.id]);
  if (!resources.length) return null;
  async function restore(resource: LibraryResource) {
    if (pending || !window.confirm(tr(
      'Restore public history in this chat? Existing messages are kept. Agents will not be notified.',
      '还原此对话中的公开记录？保留现有消息，不重新通知成员。',
    ))) return;
    setPending(true);
    setNotice('');
    try {
      const response = await fetch(
        `/api/rooms/${encodeURIComponent(roomId)}/resources/${encodeURIComponent(resource.id)}/restore`,
        { method: 'POST' },
      );
      if (!response.ok) throw Error();
      const { restoredCount } = await response.json();
      setNotice(restoredCount
        ? tr(`Restored ${restoredCount} messages to chat.`, `已还原 ${restoredCount} 条公开消息到对话。`)
        : tr('Already restored.', '记录已在对话中。'));
    } catch {
      setNotice(tr('Could not confirm restore. Retry safely.', '还原结果未确认，可以安全重试。'));
    } finally {
      setPending(false);
    }
  }
  function download(resource: LibraryResource) {
    const url = URL.createObjectURL(new Blob([resource.content], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = resource.name.replace(/[\\/:*?"<>|]/g, '_');
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  return (
    <section className="space-y-2 border-t border-slate-200/70 pt-3 text-xs">
      <h3 className="text-[11px] font-medium text-slate-500">
        {tr(`Resources & archives (${resources.length})`, `资料与归档 (${resources.length})`)}
      </h3>
      <div className="max-h-32 overflow-auto">
        {resources.map((resource) => (
          <button
            type="button"
            key={resource.id}
            disabled={pending}
            aria-pressed={resource.id === selected}
            className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left hover:bg-slate-100 aria-pressed:bg-slate-200"
            onClick={() => { select(selected === resource.id ? undefined : resource.id); setNotice(''); }}
          >
            <FileText size={14} className="shrink-0" />
            <span className="flex-1 truncate" title={resource.name}>{resource.name}</span>
            <small className="shrink-0 text-slate-500">
              {isLegacyArchive(resource) ? tr('Legacy', '旧版归档')
                : resource.archiveCount ? tr(`${resource.archiveCount} messages`, `${resource.archiveCount} 条`)
                : resource.uploadedBy}
            </small>
          </button>
        ))}
      </div>
      {active && (
        <div ref={preview} className="rounded-lg border border-slate-200 bg-white p-3">
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <span className="mr-auto text-[11px] text-slate-500">{new Date(active.createdAt).toLocaleString()}</span>
            <button type="button" className="flex items-center gap-1" onClick={() => download(active)}>
              <Download size={13} />{tr('Download', '下载')}
            </button>
            {!!active.archiveCount && (
              <button type="button" disabled={pending} onClick={() => void restore(active)}
                className="rounded-md bg-slate-900 px-2 py-1 text-white disabled:opacity-50">
                {pending ? tr('Restoring…', '还原中…') : tr('Restore to chat', '还原到对话')}
              </button>
            )}
          </div>
          {notice && <p role="status" className="mb-2 text-slate-600">{notice}</p>}
          {isLegacyArchive(active) && <p className="mb-2 text-amber-800">
            {tr('Older archives may include private messages. Preview or download only.',
              '旧版归档可能包含私聊，仅支持查看和下载。')}
          </p>}
          <pre key={active.id} className="max-h-56 overflow-auto font-sans leading-5 whitespace-pre-wrap break-words">{active.content}</pre>
        </div>
      )}
    </section>
  );
}

export function RightPanel({ forceFolder = false }: { forceFolder?: boolean } = {}) {
  const { tr } = useI18n();
  const {
    activeRoomId,
    selectedAgentId,
    centerTab,
    rooms,
    agents,
    tasks,
    artifacts,
    selectAgent,
    updateRoom,
    createTask,
    updateTask,
    deleteTask,
  } = useWorkspaceStore(useShallow(s=>({activeRoomId:s.activeRoomId,selectedAgentId:s.selectedAgentId,centerTab:s.centerTab,rooms:s.rooms,agents:s.agents,tasks:s.tasks,artifacts:s.artifacts,selectAgent:s.selectAgent,updateRoom:s.updateRoom,createTask:s.createTask,updateTask:s.updateTask,deleteTask:s.deleteTask})));

  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskAssignee, setNewTaskAssignee] = useState('');
  const [newTaskReviewer, setNewTaskReviewer] = useState('');
  const [criteria, setCriteria] = useState('');
  const [taskError, setTaskError] = useState('');
  const [creatingTask, setCreatingTask] = useState(false);

  // Bound local workspace folders state (supports multiple folders per project!)
  const activeRoom = rooms.find((r) => r.id === activeRoomId);
  const boundFolders =
    activeRoom?.workspacePaths && activeRoom.workspacePaths.length > 0
      ? activeRoom.workspacePaths
      : activeRoom?.workspacePath
        ? [activeRoom.workspacePath]
        : [];
  const [pickingFinder, setPickingFinder] = useState(false);
  const [fsError, setFsError] = useState('');
  const [selectedArtId, setSelectedArtId] = useState<string | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const target = useWorkspaceStore((s) => s.libraryTarget);
  const docPreview = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setFsError('');
    setSelectedArtId(target?.room === activeRoomId && target.kind === 'artifact' ? target.id : null);
    setSelectedVersion(null);
  }, [activeRoomId, target]);
  useEffect(() => {
    if (selectedArtId) docPreview.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedArtId]);

  const effectiveTab = forceFolder ? 'folder' : centerTab;

  if (effectiveTab === 'chat') return null;

  const roomAgents = agents.filter((a) => a.roomId === activeRoomId);
  const focusedAgent = selectedAgentId ? roomAgents.find((a) => a.id === selectedAgentId) ?? null : null;

  const allRoomTasks = tasks.filter((t) => t.roomId === activeRoomId);
  const visibleTasks = focusedAgent
    ? allRoomTasks.filter((t) => t.assignee?.toLowerCase() === focusedAgent.name.toLowerCase())
    : allRoomTasks;

  const roomArtifacts = artifacts.filter((a) => a.roomId === activeRoomId);
  const activeArtifact = selectedArtId ? roomArtifacts.find((a) => a.id === selectedArtId) ?? null : null;

  const addFolderPath = async (folderPath: string) => {
    const clean = folderPath.trim().replace(/\/+$/, '');
    if (!clean) return;
    if (boundFolders.includes(clean)) return;
    if (!window.confirm(tr(
      `Link ${clean} to this project? Members with file access can use it.`,
      `将 ${clean} 绑定到当前项目？拥有文件权限的成员将可访问此目录。`,
    ))) return;
    await updateRoom(activeRoomId, { workspacePaths: [...boundFolders, clean] });
  };

  const removeFolderPath = async (folderPath: string) => {
    const next = boundFolders.filter((p) => p !== folderPath);
    await updateRoom(activeRoomId, { workspacePaths: next });
  };

  const handlePickFromFinder = async () => {
    setPickingFinder(true);
    setFsError('');
    try {
      const res = await fetch('/api/system/pick-folder', { method: 'POST' });
      const data = await res.json();
      if (data.ok && data.path) {
        await addFolderPath(data.path);
      } else if (!data.cancelled && data.error) {
        setFsError(data.error);
      }
    } catch (err) {
      setFsError(String(err));
    } finally {
      setPickingFinder(false);
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const assignee = focusedAgent?.name || newTaskAssignee;
    if (!newTaskTitle.trim() || !criteria.trim() || !assignee || creatingTask) return;
    setCreatingTask(true);
    setTaskError('');
    try {
      await createTask(activeRoomId, {
        title: newTaskTitle.trim(),
        acceptanceCriteria: criteria.trim(),
        assignee,
        reviewer: newTaskReviewer || undefined,
        priority: 'medium',
      });
      setNewTaskTitle('');
      setCriteria('');
      setNewTaskReviewer('');
    } catch (error) {
      setTaskError(error instanceof Error ? error.message : '任务创建失败。');
    } finally {
      setCreatingTask(false);
    }

  };

  if (effectiveTab === 'map') return <div className="min-h-0 min-w-0 flex-1"><ProjectMapView key={activeRoomId}/></div>
  return (
    <div className={`work-details flex-1 overflow-y-auto bg-[#fafaf9] ${forceFolder ? 'px-4 py-4' : 'px-3 py-5 sm:px-6 sm:py-7'}`}>
      <div className="mx-auto max-w-[840px]">
        {effectiveTab === 'progress' && (
          <div className="space-y-4">
            {activeRoom && <TeamProgress key={activeRoom.id} room={activeRoom} tasks={visibleTasks} legacy={(task)=>{
                  if (task.acceptanceCriteria) return <TaskHandoffCard key={task.id} task={task} agents={roomAgents} leadName={activeRoom?.leadName} />;
                  const st = STATUS_BADGE[task.status];
                  return (
                    <div
                      key={task.id}
                      className="group rounded-xl border border-slate-200/90 bg-white p-3 shadow-xs transition hover:border-slate-300"
                    >
                      <div className="flex items-start gap-2">
                        <button
                          onClick={() => updateTask(task.id, { status: STATUS_CYCLE[task.status] })}
                          title="点击切换状态"
                          className="mt-0.5 shrink-0"
                        >
                          {task.status === 'done' ? (
                            <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                          ) : task.status === 'in_progress' ? (
                            <Clock className="h-4 w-4 text-amber-500" />
                          ) : (
                            <Circle className="h-4 w-4 text-slate-400" />
                          )}
                        </button>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2">
                            <span className={`text-xs font-medium ${task.status === 'done' ? 'text-slate-400 line-through' : 'text-slate-800'}`}>
                              {task.title}
                            </span>
                            <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${st.cls}`}>{st.label}</span>
                          </div>
                          {task.assignee && (
                            <div className="mt-1 text-[10px] text-slate-500">负责：@{task.assignee}</div>
                          )}
                          {task.result && (
                            <div className="mt-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1 text-[11px] text-emerald-700">
                              ✓ {task.result}
                            </div>
                          )}
                        </div>
                        <button
                          onClick={() => deleteTask(task.id)}
                          className="rounded p-1 text-slate-400 opacity-0 hover:text-rose-600 group-hover:opacity-100"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
            }} />}
            {!focusedAgent && activeRoom && <ProjectProgressSummary key={activeRoom.id} room={activeRoom} />}
            <details className="rounded-xl border border-slate-200/90 bg-white p-3 text-xs">
              <summary className="cursor-pointer font-medium text-slate-700">新建接力任务</summary>
              {activeRoom?.paused && <p className="mt-2 text-slate-500">项目已暂停，派单会等恢复协作后送达。</p>}
            <form onSubmit={handleCreateTask} className="mt-3 space-y-2">
              <input
                required
                aria-label="任务目标"
                value={newTaskTitle}
                onChange={(e) => setNewTaskTitle(e.target.value)}
                placeholder={focusedAgent ? `给 ${focusedAgent.name} 布置一个新任务...` : '布置一个新任务...'}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-blue-500 focus:bg-white"
              />
              <textarea required aria-label="验收标准" placeholder="什么结果算完成？写明产物和验证方法。"
                value={criteria} onChange={(e) => setCriteria(e.target.value)} rows={2}
                className="w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs outline-none focus:border-blue-500" />
              <div className="flex gap-1.5">
                {!focusedAgent && (
                  <select
                    required aria-label="执行人"
                    value={newTaskAssignee}
                    onChange={(e) => setNewTaskAssignee(e.target.value)}
                    className="flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700 outline-none"
                  >
                    <option value="">选择执行人</option>
                    <option value="Human">我自己执行</option>
                    {roomAgents.map((a) => (
                      <option key={a.id} value={a.name}>
                        指派给 @{a.name}
                      </option>
                    ))}
                  </select>
                )}
                <select aria-label="验收人" value={newTaskReviewer} onChange={(e) => setNewTaskReviewer(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700">
                  <option value="">包工头安排验收</option>
                  <option value="Human">我自己验收</option>
                  {roomAgents.filter((agent) => agent.name !== (focusedAgent?.name || newTaskAssignee)).map((agent) => (
                    <option key={agent.id} value={agent.name}>{agent.name} 验收</option>
                  ))}
                </select>
                <button
                  type="submit"
                  disabled={creatingTask}
                  className="ml-auto flex items-center gap-1 rounded-lg bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-500"
                >
                  <Plus className="h-3.5 w-3.5" />
                  创建并派单
                </button>
              </div>
              {taskError && <p role="alert" className="text-rose-700">{taskError}</p>}
            </form>
            </details>

          </div>
        )}



        {effectiveTab === 'folder' && (
          <div className="space-y-3">
            {/* Compact Bound Folders */}
            <div className="space-y-2">
              {boundFolders.length === 0 ? (
                <p className="py-2 text-center text-xs text-slate-400">
                  {tr('No local folders bound yet. Add one so agents can access project files.', '暂未绑定本地文件夹，添加后 Agent 可直接访问项目目录。')}
                </p>
              ) : (
                <div className="space-y-1">
                  {boundFolders.map((folderPath) => {
                    const folderName = folderPath.split('/').filter(Boolean).pop() || folderPath;
                    return (
                      <div
                        key={folderPath}
                        title={folderPath}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/80 bg-white px-2.5 py-2 text-xs text-slate-700"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <Folder className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                          <span className="truncate font-medium">{folderName}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void removeFolderPath(folderPath)}
                          title={tr('Remove folder', '移除文件夹')}
                          className="shrink-0 rounded p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <button
                type="button"
                onClick={() => void handlePickFromFinder()}
                disabled={pickingFinder}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 transition hover:bg-slate-50 disabled:opacity-50"
              >
                <FolderOpen className="h-3.5 w-3.5 text-slate-500" />
                {pickingFinder ? tr('Choosing…', '选择中…') : tr('Link project folder', '绑定项目文件夹')}
              </button>
              {fsError && <p className="text-[11px] text-rose-600">{fsError}</p>}
            </div>

            <SharedFiles key={activeRoomId} roomId={activeRoomId} />
            {/* Agent Shared Artifacts (only shown if any exist) */}
            {roomArtifacts.length > 0 && (
              <div className="space-y-2 border-t border-slate-200/70 pt-3">
                <div className="px-0.5 text-[11px] font-medium text-slate-500">
                  {tr(`Shared Docs (${roomArtifacts.length})`, `协作文档 (${roomArtifacts.length})`)}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {roomArtifacts.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => {
                        setSelectedArtId(activeArtifact?.id === a.id ? null : a.id);
                        setSelectedVersion(null);
                      }}
                      className={`rounded-lg px-2.5 py-1 text-xs transition ${
                        activeArtifact?.id === a.id
                          ? 'bg-slate-800 text-white'
                          : 'border border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      {a.title} v{a.currentVersion}
                    </button>
                  ))}
                </div>

                {activeArtifact && (
                  <div ref={docPreview} className="overflow-hidden rounded-xl border border-slate-200/90 bg-white">
                    <div className="flex items-center justify-between border-b border-slate-200/80 px-3 py-2">
                      <span className="truncate text-xs font-semibold text-slate-900">{activeArtifact.title}</span>
                      <div className="flex items-center gap-1">
                        <History className="h-3 w-3 text-slate-400" />
                        <select
                          value={selectedVersion ?? activeArtifact.currentVersion}
                          onChange={(e) => setSelectedVersion(Number(e.target.value))}
                          className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[10px] text-slate-700"
                        >
                          {activeArtifact.versions.map((v) => (
                            <option key={v.version} value={v.version}>
                              v{v.version} ({v.author})
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="max-h-56 overflow-y-auto p-3 text-xs">
                      <div className="markdown-body">
                        <ReactMarkdown remarkPlugins={[remarkGfm]}>
                          {(
                            activeArtifact.versions.find((v) => v.version === selectedVersion) ??
                            activeArtifact.versions[activeArtifact.versions.length - 1]
                          ).content}
                        </ReactMarkdown>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

import { modCombo } from './desktopBridge';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  Plus,
  Paperclip,
  FolderOpen,
  FileText,
  Target,
  Lightbulb,
  CircleDot,
  Blocks,
  ChevronRight,
  X,
  Check,
  Mail,
  PenLine,
  File as FileIcon,
  ArrowLeft,
  Search,
  Slash,
  FolderPlus,
} from 'lucide-react';
import { publicMessages, useWorkspaceStore } from '../store';
import { useSkillsStore } from '../skillsStore';
import { useI18n } from '../i18n';
import type { Room } from '../types';

type Plugin = { id: string; name: string; description: string };
export type Extras = {
  recording?: string[];
  files?: File[];
  mode?: 'plan' | 'goal';
  plugins?: Plugin[];
  skills?: string[];
};
export function hasExtras(x: Extras) {
  return !!(x.files?.length || x.plugins?.length || x.mode || x.skills?.length);
}
export async function saveChatGoal(id: string, chatGoal: string) {
  const r = await fetch('/api/rooms/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatGoal }),
  });
  if (!r.ok) throw Error((await r.json()).error || '保存目标失败');
}
export async function prepareMessage(roomId: string, text: string, x: Extras) {
  const lines = [text.trim()];
  const base = '/api/rooms/' + encodeURIComponent(roomId);
  if (x.mode === 'goal' && (!text.trim() || text.trim().length > 4000)) throw Error('请输入 1–4000 字的目标');
  if (x.mode === 'plan')
    lines.push(
      '[$plan](plugin://plan) 请先制定计划，列出步骤、依赖、风险和验收标准。等待我确认后再执行，本轮不要修改文件或执行外部操作。',
    );
  for (const p of x.plugins ?? [])
    lines.push(
      '请使用插件 [$' +
        p.id +
        '](plugin://' +
        p.id +
        ')。若当前客户端未连接或未授权，请说明，不要声称已操作。',
    );
  for (const id of x.skills ?? []) lines.push('请使用技能 $' + id);
  for (const file of x.files ?? []) {
    const res = await fetch(base + '/attachments?name=' + encodeURIComponent(file.name), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    if (!res.ok) throw Error('上传失败 · ' + file.name);
    lines.push('[media: ' + (await res.json()).path + ']');
  }
  if (x.mode === 'goal') {
    lines[0] = '持续目标 · ' + text.trim();
  }
  return lines.filter(Boolean).join('\n');
}

function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        e.stopPropagation();
        close();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
      aria-label={title}
      className="m-auto w-[min(640px,94vw)] rounded-2xl bg-white text-sm text-slate-800 shadow-2xl backdrop:bg-slate-950/25"
    >
      <div className="flex max-h-[84dvh] flex-col">
        <div className="flex items-center justify-between gap-2 border-b border-slate-100 px-5 py-3">
          <b className="truncate">{title}</b>
          <button type="button" aria-label="关闭" className="icon-btn" onClick={close}>
            <X size={16} />
          </button>
        </div>
        <div className="space-y-3 overflow-auto p-4">{children}</div>
      </div>
    </dialog>,
    document.body,
  );
}
function useURL(file: File) {
  const [url, set] = useState('');
  useEffect(() => {
    const u = URL.createObjectURL(file);
    set(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return url;
}
function Thumbnail({ file }: { file: File }) {
  const url = useURL(file);
  return file.type.startsWith('image/') ? (
    <img src={url} className="h-10 w-10 rounded-lg object-cover" alt="" />
  ) : (
    <FileText size={18} className="shrink-0 text-slate-500" />
  );
}
export function FilePreview({ file, close }: { file: File; close: () => void }) {
  const url = useURL(file);
  const [content, set] = useState<string>();
  const { tr } = useI18n();
  useEffect(() => {
    let live = true;
    if (!/^(image|video|audio)\//.test(file.type) && !file.name.match(/\.pdf$/i)) {
      void file
        .slice(0, 256 * 1024)
        .text()
        .then((t) => {
          if (live && !t.includes('\0') && !t.includes('�')) set(t);
        })
        .catch(() => {});
    }
    return () => {
      live = false;
    };
  }, [file]);
  return (
    <Modal title={file.name} close={close}>
      {file.type.startsWith('image/') ? (
        <img src={url} alt={file.name} className="mx-auto max-h-[60vh] max-w-full" />
      ) : file.type.startsWith('video/') ? (
        <video controls src={url} className="w-full" />
      ) : file.type.startsWith('audio/') ? (
        <audio controls src={url} />
      ) : file.name.match(/\.pdf$/i) ? (
        <iframe title={file.name} className="h-[58vh] w-full" src={url} />
      ) : content !== undefined ? (
        <pre className="whitespace-pre-wrap break-all rounded-lg bg-slate-50 p-3 text-xs">
          {content}
          {file.size > 262144 ? '\n…' : ''}
        </pre>
      ) : (
        <p>{tr('Download to view this file', '下载后使用本机应用查看此文件')}</p>
      )}
      <a href={url} download={file.name} className="inline-block text-blue-600">
        {tr('Download', '下载')} · {Math.ceil(file.size / 1024)} KB
      </a>
    </Modal>
  );
}
type Base = { value: Extras; change: (x: Extras) => void; disabled: boolean };
export function AddTray({ value: x, change, disabled, room }: Base & { room?: Room }) {
  const { tr } = useI18n();
  const [preview, view] = useState<File>();
  const [err, setError] = useState('');
  const chip = (key: string, label: string, remove: () => void, file?: File) => (
    <div
      key={key}
      className="inline-flex max-w-full shrink-0 items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700"
    >
      {file ? (
        <button
          type="button"
          title={label}
          className="flex min-w-0 items-center gap-2"
          onClick={() => view(file)}
        >
          <Thumbnail file={file} />
          <span className="max-w-[128px] truncate">{label}</span>
        </button>
      ) : (
        <span className="max-w-[220px] truncate" title={label}>
          {label}
        </span>
      )}
      <button
        type="button"
        className="rounded-full p-1 hover:bg-slate-200"
        disabled={disabled}
        aria-label={tr('Remove ', '移除') + label}
        onClick={remove}
      >
        <X size={13} />
      </button>
    </div>
  );
  if (!hasExtras(x) && !room?.chatGoal && !err) return null;
  return (
    <div className="mb-2 flex max-h-32 flex-wrap items-center gap-1.5 overflow-auto">
      {x.mode
        ? chip('mode', x.mode === 'plan' ? tr('Plan', '计划') : tr('Goal', '目标'), () =>
            change({ ...x, mode: undefined }),
          )
        : room?.chatGoal &&
          chip('active', tr('Goal · ', '目标 · ') + room.chatGoal, () => {
            void saveChatGoal(room.id, '').catch((e) => setError(e.message));
          })}
      {x.files?.map((file, i) =>
        chip('file' + i, file.name, () => change({ ...x, files: x.files?.filter((f) => f !== file) }), file),
      )}
      {x.plugins?.map((p) =>
        chip('plugin' + p.id, p.name, () =>
          change({ ...x, plugins: x.plugins?.filter((a) => a.id !== p.id) }),
        ),
      )}
      {x.skills?.map((id) =>
        chip('skill' + id, '$' + id, () => change({ ...x, skills: x.skills?.filter((a) => a !== id) })),
      )}
      {preview && <FilePreview file={preview} close={() => view(undefined)} />}
      {err && <span role="alert">{err}</span>}
    </div>
  );
}

const field = 'w-full rounded-lg border border-slate-200 bg-transparent px-3 py-2 text-sm';
const confirm = 'rounded-lg bg-slate-900 px-4 py-2 text-sm text-white disabled:opacity-40';
function ContextPicker({
  roomId,
  add,
  close,
}: {
  roomId?: string;
  add: (f: File) => void;
  close: () => void;
}) {
  const { tr } = useI18n();
  const rooms = useWorkspaceStore((s) => s.rooms);
  const messages = useWorkspaceStore((s) => s.messages);
  const active = useWorkspaceStore((s) => s.activeRoomId);
  const [id, select] = useState(roomId || active || rooms[0]?.id);
  const [selected, mark] = useState<string[]>([]);
  const list = publicMessages(messages.filter((m) => m.roomId === id)).filter(
    (m) => m.senderType !== 'system',
  );
  return (
    <Modal title={tr('Attach Tynk', '附加 Tynk')} close={close}>
      <select
        className={field}
        value={id}
        onChange={(e) => {
          select(e.target.value);
          mark([]);
        }}
      >
        {rooms.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      <p className="text-xs text-slate-500">
        {tr(
          'Selected public messages will be copied into a text attachment.',
          '仅将勾选的公开消息生成文本附件，发送前可预览。',
        )}
      </p>
      <div className="max-h-[40vh] divide-y overflow-auto">
        {!list.length && tr('No public messages', '暂无公开消息')}
        {list
          .slice()
          .reverse()
          .map((m) => (
            <label key={m.id} className="flex cursor-pointer items-start gap-2 py-2">
              <input
                className="mt-1"
                type="checkbox"
                checked={selected.includes(m.id)}
                onChange={(e) =>
                  mark(e.target.checked ? [...selected, m.id] : selected.filter((i) => i !== m.id))
                }
              />
              <span className="min-w-0 whitespace-pre-wrap break-words">
                <b>{m.senderName}　</b>
                {m.content}
              </span>
            </label>
          ))}
      </div>
      <button
        type="button"
        className={confirm}
        disabled={!selected.length}
        onClick={() =>
          add(
            new File(
              [
                list
                  .filter((m) => selected.includes(m.id))
                  .map((m) => m.senderName + ' · ' + m.content)
                  .join('\n\n'),
              ],
              'Tynk-' + (rooms.find((r) => r.id === id)?.name || 'chat') + '.txt',
              { type: 'text/plain' },
            ),
          )
        }
      >
        {tr('Attach', '附加')} · {selected.length}
      </button>
    </Modal>
  );
}
function SkillRecorder({ value, change, close }: Base & { close: () => void }) {
  const { tr } = useI18n();
  const [name, setName] = useState('');
  const [steps, edit] = useState((value.recording ?? []).join('\n\n'));
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const save = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/skills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'recorded-' + crypto.randomUUID().slice(0, 12),
          name: name.trim(),
          description: tr('Recorded in Tynk', '在 Tynk 录制的操作步骤'),
          content: '## ' + name.trim() + '\n\n' + steps.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.skill) throw Error(data.error || '保存失败');
      change({ ...value, recording: undefined, skills: [...(value.skills ?? []), data.skill.id] });
      void useSkillsStore.getState().loadSkills(undefined, true);
      close();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={tr('Record skill', '录制技能')} close={close}>
      <p className="text-xs leading-5 text-slate-500">
        {tr(
          'Record your sent public instructions in this conversation. Review before saving locally. No screen or private chat capture.',
          '开始后只记录你在本对话发送的公开指令，不录屏、不收集私聊。结束后可编辑步骤，去除敏感内容再保存到本机技能库。',
        )}
      </p>
      {value.recording ? (
        <>
          <input
            className={field}
            placeholder={tr('Skill name', '技能名称')}
            maxLength={64}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <textarea
            className={field}
            rows={8}
            placeholder={tr('Steps', '操作步骤')}
            value={steps}
            onChange={(e) => edit(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className={confirm}
              disabled={busy || !steps.trim() || !name.trim()}
              onClick={() => void save()}
            >
              {tr('Save and attach', '保存并附加')}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                change({ ...value, recording: undefined });
                close();
              }}
            >
              {tr('Discard recording', '放弃录制')}
            </button>
          </div>
        </>
      ) : (
        <button
          type="button"
          className={confirm}
          onClick={() => {
            change({ ...value, recording: [] });
            close();
          }}
        >
          {tr('Start recording', '开始录制')}
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </Modal>
  );
}

export function ComposerAdd({
  value: x,
  change,
  disabled,
  room,
  openFiles,
  openCommands,
  bindFolder,
  allowGoal = true,
  allowRecording = true,
  focus,
}: Base & {
  room?: Room;
  openFiles?: () => void;
  openCommands?: () => void;
  bindFolder?: () => void;
  allowGoal?: boolean;
  allowRecording?: boolean;
  focus: () => void;
}) {
  const { tr } = useI18n();
  const anchor = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [page, show] = useState<'main' | 'files' | 'context' | 'record' | 'folder'>();
  const [pos, place] = useState({ left: 0, bottom: 0, width: 0, maxHeight: 0 });
  const [plugins, setPlugins] = useState<Plugin[]>([]);
  const [skills, setSkills] = useState<Plugin[]>([]);
  const [filter, search] = useState('');
  const [err, fail] = useState('');
  const [candidates, setCandidates] = useState<File[]>([]);
  const [picked, select] = useState<File[]>([]);
  const [preview, view] = useState<File>();
  const close = () => {
    show(undefined);
    fail('');
    search('');
    setCandidates([]);
    select([]);
    requestAnimationFrame(focus);
  };
  const pop = page === 'main' || page === 'files';
  useEffect(() => {
    if (page !== 'main') return;
    const ac = new AbortController();
    const get = (url: string, key: string, set: (values: Plugin[]) => void) =>
      void fetch(url, { signal: ac.signal })
        .then((r) => r.json())
        .then((d) => {
          if (!ac.signal.aborted) set(Array.isArray(d[key]) ? d[key] : []);
        })
        .catch(() => {});
    get('/api/composer/plugins', 'plugins', setPlugins);
    get('/api/skills' + (room ? '?roomId=' + encodeURIComponent(room.id) : ''), 'skills', setSkills);
    return () => ac.abort();
  }, [page, room?.id]);
  useEffect(() => {
    if (!pop) return;
    const align = () => {
      const el = anchor.current!;
      const r = el.getBoundingClientRect(),
        box = el.closest('form')!.getBoundingClientRect();
      const width = Math.min(innerWidth - 24, Math.max(310, Math.min(box.width, 720)));
      const top = box.top > 210 ? box.top : r.top;
      const bottom = innerHeight - top + 8;
      place({
        width,
        left: Math.max(12, Math.min(box.left, innerWidth - width - 12)),
        bottom,
        maxHeight: Math.min(364, Math.max(100, top - 22)),
      });
    };
    align();
    window.addEventListener('resize', align);
    const outside = (e: Event) => {
      if (!menu.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node))
        show(undefined);
    };
    document.addEventListener('pointerdown', outside);
    menu.current?.querySelector('button')?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener('resize', align);
      document.removeEventListener('pointerdown', outside);
    };
  }, [page]);
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (disabled || document.querySelector('dialog[open]')) return;
      if (e.key === 'Escape' && pop) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'u' && !e.altKey && !e.shiftKey) {
        if (
          e.target instanceof HTMLElement &&
          e.target.matches('textarea,input') &&
          !anchor.current?.closest('form')?.contains(e.target) &&
          !menu.current?.contains(e.target)
        )
          return;
        e.preventDefault();
        e.stopPropagation();
        picker.current?.click();
      }
    };
    document.addEventListener('keydown', keys, true);
    return () => document.removeEventListener('keydown', keys, true);
  });
  const add = (files: File[]) => {
    const error = validateFiles([...(x.files ?? []), ...files]);
    if (error) {
      fail(error);
      return;
    }
    change({ ...x, files: [...(x.files ?? []), ...files] });
    close();
  };
  const row = (icon: ReactNode, title: string, desc: string, act: () => void, end?: ReactNode) => (
    <button
      type="button"
      className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] text-neutral-800 hover:bg-neutral-100 focus:bg-neutral-100 focus:outline-none"
      onClick={act}
    >
      <span className="flex w-4 shrink-0 justify-center text-neutral-600">{icon}</span>
      <span className="max-w-[62%] shrink-0 truncate font-medium">{title}</span>
      <span className="min-w-0 flex-1 truncate text-neutral-400">{desc}</span>
      {end}
    </button>
  );
  const matches = (p: Plugin) =>
    (p.name + ' ' + p.id + ' ' + p.description).toLowerCase().includes(filter.toLowerCase());
  const activate = (mode: 'goal' | 'plan') => {
    change({ ...x, mode: x.mode === mode ? undefined : mode });
    close();
  };
  const ordered = ['write-like-me', 'gmail', 'documents', 'pdf'];
  const rank = (id: string) => (ordered.includes(id) ? ordered.indexOf(id) : 100);
  return (
    <>
      <input
        ref={picker}
        hidden
        multiple
        type="file"
        aria-label={tr('Select files', '选择附件文件')}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) add(files);
        }}
      />
      <input
        ref={folder}
        hidden
        multiple
        type="file"
        {...{ webkitdirectory: '' }}
        aria-label={tr('Browse folder', '浏览文件夹')}
        onChange={(e) => {
          const list = Array.from(e.target.files ?? []).filter(
            (f) => !f.webkitRelativePath.split('/').some((n) => n.startsWith('.') || n === 'node_modules'),
          );
          e.target.value = '';
          setCandidates(list);
          select([]);
          show('folder');
        }}
      />
      <button
        ref={anchor}
        type="button"
        title={tr('Add', '添加')}
        aria-label={tr('Add', '添加')}
        aria-expanded={pop}
        disabled={disabled}
        onClick={() => {
          if (pop) close();
          else show('main');
        }}
        className="icon-btn !h-8 !w-8 !shrink-0 !rounded-full bg-neutral-100"
      >
        <Plus size={18} />
      </button>
      {x.recording && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => show('record')}
          className="flex shrink-0 items-center gap-1 text-xs text-red-600"
        >
          <CircleDot size={14} />
          {tr('Recording', '录制中')} {x.recording.length}
        </button>
      )}
      {pop &&
        createPortal(
          <div
            ref={menu}
            style={pos}
            role="region"
            aria-label={tr('Add to message', '添加到消息')}
            className="fixed z-[100] overflow-y-auto rounded-2xl border border-neutral-200 bg-white p-1.5 shadow-[0_8px_32px_rgba(15,23,42,.10)]"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
                e.preventDefault();
                return;
              }
              if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
              e.preventDefault();
              const buttons = Array.from(menu.current!.querySelectorAll('button'));
              const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
              buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
            }}
          >
            {page === 'files' ? (
              <>
                {row(<ArrowLeft size={16} />, tr('Back', '返回'), '', () => {
                  show('main');
                  fail('');
                })}
                {openCommands &&
                  row(
                    <Slash size={16} />,
                    tr('Quick commands', '快捷操作'),
                    '',
                    () => {
                      close();
                      requestAnimationFrame(() => openCommands());
                    },
                    <kbd className="rounded-md bg-black/5 px-1.5 text-xs">/</kbd>,
                  )}
                {row(
                  <Paperclip size={16} />,
                  tr('Select files', '选择文件'),
                  tr('Preview before sending', '发送前可预览和移除'),
                  () => picker.current?.click(),
                  <kbd>{modCombo('U')}</kbd>,
                )}
                {row(
                  <FolderOpen size={16} />,
                  tr('Browse folder', '浏览文件夹'),
                  tr('Choose which files to attach', '浏览后勾选要附加的文件'),
                  () => folder.current?.click(),
                )}
                {bindFolder &&
                  row(<FolderPlus size={16} />, tr('Link project folder', '绑定项目文件夹'), '', () => {
                    close();
                    bindFolder();
                  })}
                {openFiles &&
                  row(
                    <FolderOpen size={16} />,
                    tr('Project files', '资料库与文件'),
                    tr('View and manage project files', '查看项目文件、管理绑定目录'),
                    () => {
                      close();
                      openFiles();
                    },
                  )}
                <p className="px-3 py-2 text-xs text-neutral-500">
                  {tr(
                    'Up to 4 files, 25 MB each. Attachments are sent with your message.',
                    '最多 4 个文件，每个 25 MB。附件随消息发给接收成员。',
                  )}
                </p>
              </>
            ) : (
              <>
                <div className="px-3 pb-1 pt-1.5 text-xs font-medium text-neutral-500">
                  {tr('Add', '添加')}
                </div>
                {openCommands &&
                  row(
                    <Slash size={16} />,
                    tr('Quick commands', '快捷操作'),
                    '',
                    () => {
                      close();
                      requestAnimationFrame(() => openCommands());
                    },
                    <kbd className="rounded-md bg-black/5 px-1.5 text-xs">/</kbd>,
                  )}
                {row(
                  <Paperclip size={16} />,
                  tr('Files and folders', '文件和文件夹'),
                  '',
                  () => show('files'),
                  <span className="flex items-center gap-2 text-xs">
                    <kbd className="rounded-md bg-black/5 px-1.5">{modCombo('U')}</kbd>
                    <ChevronRight size={14} />
                  </span>,
                )}
                {row(
                  <img src="/icons/tynk-mark-gray.png" alt="" className="h-4 w-4" />,
                  tr('Attach Tynk', '附加 Tynk'),
                  tr('Select public messages', '选择公开对话片段'),
                  () => show('context'),
                )}
                {allowGoal &&
                  row(
                    <Target size={16} />,
                    tr('Goal', '目标'),
                    tr('Set a persistent goal', '设置要持续追求的目标'),
                    () => activate('goal'),
                    x.mode === 'goal' && <Check size={15} />,
                  )}
                {row(
                  <Lightbulb size={16} />,
                  tr('Plan', '计划'),
                  tr('Plan first and wait for confirmation', '先制定计划，等你确认'),
                  () => activate('plan'),
                  x.mode === 'plan' && <Check size={15} />,
                )}
                {allowRecording &&
                  row(
                    <CircleDot size={16} />,
                    x.recording ? tr('Finish recording', '结束录制') : tr('Record skill', '录制技能'),
                    '',
                    () => show('record'),
                  )}
                <div className="flex items-center gap-2 px-3 pb-1 pt-2 text-xs font-medium text-neutral-500">
                  {tr('Plugins', '插件')}
                  <span className="truncate font-normal text-neutral-400">
                    {tr('Requires client support', '需客户端支持与授权')}
                  </span>
                  <Search className="ml-auto" size={13} />
                  <input
                    aria-label={tr('Find plugins and skills', '搜索插件和技能')}
                    placeholder={tr('Search', '搜索')}
                    value={filter}
                    onChange={(e) => search(e.target.value)}
                    className="w-24 bg-transparent font-normal outline-none"
                  />
                </div>
                {plugins
                  .filter(matches)
                  .sort((a, b) => rank(a.id) - rank(b.id))
                  .map((p) => {
                    const active = x.plugins?.some((v) => v.id === p.id);
                    return (
                      <div
                        key={p.id}
                        title={tr(
                          'Requests this plugin from the client. Requires a connected account.',
                          '向执行客户端请求此插件，需客户端支持和账号授权。',
                        )}
                      >
                        {row(
                          p.id === 'gmail' ? (
                            <Mail size={15} className="text-red-500" />
                          ) : p.id === 'write-like-me' ? (
                            <PenLine size={15} />
                          ) : (
                            <FileIcon size={15} className="text-blue-500" />
                          ),
                          p.name,
                          p.description,
                          () => {
                            change({
                              ...x,
                              plugins: active
                                ? x.plugins?.filter((v) => v.id !== p.id)
                                : [...(x.plugins ?? []), p],
                            });
                            close();
                          },
                          active && <Check size={14} />,
                        )}
                      </div>
                    );
                  })}
                <div className="px-3 py-2 text-xs text-neutral-500">{tr('Local skills', '本机技能')}</div>
                {skills.filter(matches).map((p) => (
                  <div key={p.id}>
                    {row(
                      <Blocks size={15} />,
                      p.name,
                      p.description,
                      () => {
                        change({
                          ...x,
                          skills: x.skills?.includes(p.id)
                            ? x.skills.filter((v) => v !== p.id)
                            : [...(x.skills ?? []), p.id],
                        });
                        close();
                      },
                      x.skills?.includes(p.id) && <Check size={14} />,
                    )}
                  </div>
                ))}
                {!skills.some(matches) && !plugins.some(matches) && (
                  <p className="px-3 py-2 text-xs text-neutral-500">
                    {tr('No matching plugins or skills', '暂无匹配的插件或技能')}
                  </p>
                )}
              </>
            )}
          </div>,
          document.body,
        )}
      {page === 'context' && <ContextPicker roomId={room?.id} add={(file) => add([file])} close={close} />}
      {page === 'record' && <SkillRecorder value={x} change={change} disabled={disabled} close={close} />}
      {page === 'folder' && (
        <Modal title={tr('Browse folder', '浏览文件夹')} close={close}>
          <p className="text-xs text-slate-500">
            {tr(
              'Select files to send. Hidden files and node_modules are skipped.',
              '只发送勾选的文件，自动跳过隐藏文件和 node_modules。',
            )}
          </p>
          {candidates.length === 0 && tr('No visible files', '没有可显示的文件')}
          <div className="max-h-[45vh] divide-y overflow-y-auto">
            {candidates.map((f) => (
              <div key={f.webkitRelativePath} className="flex items-center gap-2 py-2">
                <input
                  type="checkbox"
                  aria-label={f.webkitRelativePath}
                  checked={picked.includes(f)}
                  onChange={(e) => select(e.target.checked ? [...picked, f] : picked.filter((v) => v !== f))}
                />
                <button
                  type="button"
                  className="min-w-0 truncate text-left hover:underline"
                  onClick={() => view(f)}
                >
                  {f.webkitRelativePath}
                </button>
              </div>
            ))}
          </div>
          <button type="button" className={confirm} disabled={!picked.length} onClick={() => add(picked)}>
            {tr('Attach', '附加')} · {picked.length}
          </button>
          {preview && <FilePreview file={preview} close={() => view(undefined)} />}
        </Modal>
      )}
      {err && (
        <Modal title={tr('Could not add files', '无法添加文件')} close={() => fail('')}>
          <p role="alert">{err}</p>
        </Modal>
      )}
    </>
  );
}
export function validateFiles(files: File[]) {
  if (files.length > 4) return '每条消息最多附加 4 个文件';
  if (files.some((f) => f.size > 25 * 1024 * 1024)) return '单个文件不能超过 25 MB';
  if (files.some((f) => f.name.startsWith('.') || /\.(pem|key|p12|pfx)$/i.test(f.name)))
    return '请勿附加隐藏文件或密钥文件';
  return '';
}

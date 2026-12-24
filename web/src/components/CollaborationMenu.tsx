import { MuseApprovals } from './MuseApprovals';
import { useEffect, useRef, useState } from 'react';
import { Workflow } from 'lucide-react';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store';
import { PermissionRulesPanel } from './ApprovalDock';
import { CliPermissionControl } from './CliPermissionControl';
import type { Room } from '../types';

export function CollaborationMenu({ room,dock }: { room: Room;dock:HTMLElement|null }) {
  const { tr } = useI18n();
  const updateRoom = useWorkspaceStore((s) => s.updateRoom);
  const [pendingMuse, setPendingMuse] = useState(0);
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const enabled = !!room.teamLimit;
  const title = tr('Collaboration', '协作');
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  async function save(patch: Partial<Pick<Room, 'teamApi' | 'teamLimit' | 'cloudWork'>>) {
    setError('');
    setSaving(true);
    try {
      await updateRoom(room.id, patch);
    } catch {
      setError(tr('Could not save. Try again.', '保存失败，请重试。'));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div ref={root}>
      <button
        ref={trigger}
        type="button"
        className={'icon-btn whitespace-nowrap ' + (enabled || room.cloudWork ? '!text-blue-600' : '')}
        aria-expanded={open}
        aria-label={title}
        title={title}
        onClick={() => setOpen(!open)}
      >
        <Workflow size={16} />
        {title}
        {pendingMuse>0 && <span className="rounded-full bg-amber-500 px-1.5 text-white">{pendingMuse}</span>}
        {(enabled || room.cloudWork) && <span className="h-1.5 w-1.5 rounded-full bg-blue-600" />}
      </button>
      <section
          hidden={!open}
          style={open?undefined:{display:'none'}}
          aria-label={tr('Project collaboration', '项目协作')}
          className="project-menu !w-[min(336px,calc(100vw-32px))] !max-h-[min(72vh,520px)] !p-4"
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <div className="mb-3 truncate text-xs text-neutral-500">{room.name}</div>
          <MuseApprovals dock={dock} key={room.id} room={room.id} open={open} notify={setPendingMuse} />
          {open && <fieldset disabled={saving} className="min-w-0 space-y-3 accent-blue-600">
            <label className="flex items-center justify-between font-semibold" title={tr('Approve plans first, then auto-run & review.', '先审计划，自动分工并交你验收')}>
              {tr('Guided team execution', '团队自主协作')}
              <input
                type="checkbox"
                checked={enabled}
                onChange={(e) => void save({ teamLimit: e.target.checked ? 16 : 0 })}
              />
            </label>
            {enabled && (
              <>
                <label className="flex items-center justify-between">
                  {tr('Runs per goal', '每目标上限')}
                  <select
                    aria-label={tr('Runs per goal', '每个目标执行上限')}
                    className="rounded-md border border-neutral-200 bg-transparent px-2 py-1"
                    value={room.teamLimit}
                    onChange={(e) => void save({ teamLimit: Number(e.target.value) })}
                  >
                    {Array.from(new Set([8, 16, 32, 64, 100, room.teamLimit!]))
                      .sort((a, b) => a - b)
                      .map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                  </select>
                </label>
                <label className="flex items-center justify-between gap-3">
                  {tr('Allow API calls', '允许自动调用 API')}
                  <input
                    type="checkbox"
                    checked={!!room.teamApi}
                    onChange={(e) => void save({ teamApi: e.target.checked })}
                  />
                </label>
              </>
            )}
            <label
              className="flex items-center justify-between border-t border-neutral-200 pt-3 font-semibold"
              title={room.workspacePath || tr('Link a project folder first.', '请先绑定项目文件夹')}
            >
              {tr('Cloud project work', '云端 AI 项目协作')}
              <input
                type="checkbox"
                checked={!!room.cloudWork}
                disabled={!room.workspacePath && !room.cloudWork}
                onChange={(e) => void save({ cloudWork: e.target.checked })}
              />
            </label>
            <div className="border-t border-neutral-200 pt-3">
              <CliPermissionControl room={room} />
            </div>
            <PermissionRulesPanel roomId={room.id} />
          </fieldset>}
          {error && (
            <p role="alert" className="mt-2 text-xs text-red-600">
              {error}
            </p>
          )}
        </section>
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { Check, RefreshCw, Search, Settings2, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { SKILL_SOURCE_META, useSkillsStore } from '../skillsStore';
import { useWorkspaceStore } from '../store';

export function SkillsPopover({
  roomId,
  enabledIds,
  onToggle,
  onClear,
  onClose,
  placement = 'bottom-right',
}: {
  roomId?: string;
  enabledIds: string[];
  onToggle: (skillId: string) => void;
  onClear?: () => void;
  onClose: () => void;
  placement?: 'bottom-right' | 'top-left';
}) {
  const { tr, lang } = useI18n();
  const { skills, loading, loadSkills } = useSkillsStore();
  const setShowSettings = useWorkspaceStore((s) => s.setShowSettings);
  const [query, setQuery] = useState('');

  useEffect(() => {
    void loadSkills(roomId, false);
  }, [roomId, loadSkills]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing) {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const enabledSet = useMemo(() => new Set(enabledIds), [enabledIds]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = skills.filter((s) => {
      if (!q) return true;
      return (
        s.id.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.sources.some(
          (src) =>
            SKILL_SOURCE_META[src].en.toLowerCase().includes(q) ||
            SKILL_SOURCE_META[src].zh.toLowerCase().includes(q),
        )
      );
    });
    return [...list].sort((a, b) => {
      const am = enabledSet.has(a.id) ? 1 : 0;
      const bm = enabledSet.has(b.id) ? 1 : 0;
      if (am !== bm) return bm - am;
      return a.id.localeCompare(b.id);
    });
  }, [skills, query, enabledSet]);

  const posClass =
    placement === 'top-left'
      ? 'bottom-full left-0 mb-2'
      : 'top-full right-0 mt-1.5';

  return (
    <>
      <div className="fixed inset-0 z-20" onClick={onClose} />
      <div
        className={`absolute ${posClass} z-30 w-[340px] max-w-[calc(100vw-24px)] overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-[0_12px_36px_rgba(15,23,42,0.12)]`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-1.5 border-b border-slate-100 px-3 py-2">
          <Search size={13} className="shrink-0 text-slate-400" />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr(`Search ${skills.length} skills…`, `搜索 ${skills.length} 个技能…`)}
            className="min-w-0 flex-1 bg-transparent text-xs text-slate-800 outline-none placeholder:text-slate-400"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="rounded p-0.5 text-slate-400 hover:text-slate-600"
            >
              <X size={12} />
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadSkills(roomId, true)}
            title={tr('Rescan', '重新扫描')}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={() => {
              try {
                sessionStorage.setItem('tynk_settings_section', 'skills');
              } catch {
                // ignore
              }
              onClose();
              setShowSettings(true);
            }}
            title={tr('Manage skills', '管理技能')}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <Settings2 size={12} />
          </button>
        </div>

        <div className="max-h-[300px] overflow-y-auto py-1">
          {filtered.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-slate-400">
              {loading ? tr('Scanning…', '正在扫描…') : tr('No matching skills', '暂无匹配技能')}
            </div>
          ) : (
            filtered.slice(0, 80).map((skill) => {
              const active = enabledSet.has(skill.id);
              return (
                <button
                  key={skill.id}
                  type="button"
                  onClick={() => onToggle(skill.id)}
                  className={`flex w-full items-start gap-2 px-3 py-1.5 text-left transition hover:bg-slate-50 ${
                    active ? 'bg-blue-50/40' : ''
                  }`}
                >
                  <span
                    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                      active
                        ? 'border-blue-600 bg-blue-600 text-white'
                        : 'border-slate-300 bg-white text-transparent'
                    }`}
                  >
                    <Check size={11} strokeWidth={2.5} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="font-mono text-[12px] font-medium text-slate-900">
                        /{skill.id}
                      </span>
                      {skill.sources.map((src) => {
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
                    </div>
                    {skill.description && (
                      <div className="mt-0.5 truncate text-[11px] text-slate-500">
                        {skill.description}
                      </div>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50/60 px-3 py-1.5 text-[11px] text-slate-500">
          <span>
            {enabledIds.length > 0
              ? tr(`${enabledIds.length} active`, `已挂载 ${enabledIds.length} 个`)
              : tr('Select skills for this chat', '选择本对话要使用的技能')}
          </span>
          {enabledIds.length > 0 && (
            <button
              type="button"
              onClick={() => {
                if (onClear) onClear();
                else for (const id of enabledIds) onToggle(id);
              }}
              className="text-slate-500 hover:text-slate-800"
            >
              {tr('Clear', '清空')}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

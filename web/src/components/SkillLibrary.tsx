import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  FolderInput,
  FolderPlus,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { SKILL_SOURCE_META, useSkillsStore } from '../skillsStore';
import { useWorkspaceStore } from '../store';
import type { DiscoveredSkill, SkillSource } from '../types';

interface SkillEditorDraft {
  id: string;
  name: string;
  description: string;
  content: string;
  editable: boolean;
  sourceLabel?: string;
  filePath?: string;
  isNew?: boolean;
}

const SOURCE_ORDER: SkillSource[] = [
  'tynk',
  'project',
  'antigravity',
  'codex',
  'claude',
  'qwen',
  'kimi',
  'cursor',
  'agents',
  'custom',
];

export function SkillLibrary() {
  const { tr, lang } = useI18n();
  const activeRoomId = useWorkspaceStore((s) => s.activeRoomId);
  const rooms = useWorkspaceStore((s) => s.rooms);
  const updateRoom = useWorkspaceStore((s) => s.updateRoom);
  const activeRoom = useMemo(() => rooms.find((r) => r.id === activeRoomId), [rooms, activeRoomId]);
  const mountedIds = useMemo(() => new Set(activeRoom?.enabledSkills ?? []), [activeRoom?.enabledSkills]);

  const { skills, roots, extraRoots, tynkDir, loading, loadSkills } = useSkillsStore();

  const [query, setQuery] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'mounted' | SkillSource>('all');
  const [draft, setDraft] = useState<SkillEditorDraft | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showRoots, setShowRoots] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void loadSkills(activeRoomId || undefined, false);
  }, [activeRoomId, loadSkills]);

  const sourceCounts = useMemo(() => {
    const counts: Partial<Record<SkillSource, number>> = {};
    for (const s of skills) {
      for (const src of s.sources) {
        counts[src] = (counts[src] ?? 0) + 1;
      }
    }
    return counts;
  }, [skills]);

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills.filter((s) => {
      if (sourceFilter === 'mounted' && !mountedIds.has(s.id)) return false;
      if (sourceFilter !== 'all' && sourceFilter !== 'mounted' && !s.sources.includes(sourceFilter)) {
        return false;
      }
      if (!q) return true;
      return (
        s.id.toLowerCase().includes(q) ||
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.sources.some((src) => SKILL_SOURCE_META[src].en.toLowerCase().includes(q) || SKILL_SOURCE_META[src].zh.toLowerCase().includes(q))
      );
    });
  }, [skills, query, sourceFilter, mountedIds]);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((prev) => (prev === msg ? '' : prev)), 2500);
  };

  async function toggleMount(skillId: string) {
    if (!activeRoom) return;
    const current = activeRoom.enabledSkills ?? [];
    const next = current.includes(skillId)
      ? current.filter((id) => id !== skillId)
      : [...current, skillId];
    await updateRoom(activeRoom.id, { enabledSkills: next });
  }

  async function openSkill(skill: DiscoveredSkill) {
    setError('');
    setLoadingDetailId(skill.id);
    try {
      const qs = activeRoomId ? `?roomId=${encodeURIComponent(activeRoomId)}` : '';
      const res = await fetch(`/api/skills/${encodeURIComponent(skill.id)}/content${qs}`);
      if (!res.ok) throw new Error(tr('Failed to load skill', '读取技能失败'));
      const data = (await res.json()) as { skill: DiscoveredSkill; content: string; raw: string };
      setDraft({
        id: data.skill.id,
        name: data.skill.name,
        description: data.skill.description,
        content: data.content,
        editable: data.skill.editable,
        sourceLabel: data.skill.sources
          .map((src) => (lang === 'zh' ? SKILL_SOURCE_META[src].zh : SKILL_SOURCE_META[src].en))
          .join(' · '),
        filePath: data.skill.filePath,
        isNew: false,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingDetailId(null);
    }
  }

  async function handleImportMarkdown(file: File) {
    setError('');
    try {
      if (file.size > 256 * 1024) {
        throw new Error(tr('File too large (max 256 KB)', '文件过大（最大 256 KB）'));
      }
      const text = (await file.text()).replace(/\r\n/g, '\n').trim();
      const front = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
      const meta = (key: string) =>
        front?.[1]
          .match(new RegExp('^' + key + ':[ \\t]*(.+)$', 'm'))?.[1]
          .trim()
          .replace(/^['"]|['"]$/g, '');
      const name = meta('name') || file.name.replace(/\.md$/i, '');
      const desc = meta('description') || '';
      const body = text.slice(front?.[0].length ?? 0).trim();
      setDraft({
        id: name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-').replace(/^-+|-+$/g, ''),
        name,
        description: desc,
        content: body,
        editable: true,
        isNew: true,
      });
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function handleImportFolder() {
    setError('');
    try {
      const pickRes = await fetch('/api/system/pick-folder', { method: 'POST' });
      const pickData = (await pickRes.json()) as { ok?: boolean; path?: string; cancelled?: boolean; error?: string };
      if (pickData.cancelled) return;
      if (!pickData.ok || !pickData.path) {
        throw new Error(pickData.error || tr('Folder picker unavailable', '无法打开访达'));
      }
      const res = await fetch('/api/skills/import-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath: pickData.path }),
      });
      const data = (await res.json()) as { ok?: boolean; skill?: DiscoveredSkill; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || tr('Import failed', '导入失败'));
      }
      await loadSkills(activeRoomId || undefined, true);
      flashNotice(tr(`Imported /${data.skill?.id}`, `已导入 /${data.skill?.id}`));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function handleAddScanRoot() {
    setError('');
    try {
      const pickRes = await fetch('/api/system/pick-folder', { method: 'POST' });
      const pickData = (await pickRes.json()) as { ok?: boolean; path?: string; cancelled?: boolean; error?: string };
      if (pickData.cancelled) return;
      if (!pickData.ok || !pickData.path) {
        throw new Error(pickData.error || tr('Folder picker unavailable', '无法打开访达'));
      }
      const res = await fetch('/api/skills/roots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath: pickData.path }),
      });
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(d.error || tr('Failed to add folder', '添加目录失败'));
      }
      await loadSkills(activeRoomId || undefined, true);
      flashNotice(tr('Scan folder added', '已添加扫描目录'));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function handleRemoveScanRoot(folderPath: string) {
    setError('');
    try {
      const res = await fetch('/api/skills/roots', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderPath }),
      });
      if (res.ok) {
        await loadSkills(activeRoomId || undefined, true);
      }
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function saveDraft(asCopy = false) {
    if (!draft) return;
    setError('');
    setSaving(true);
    try {
      const res = await fetch('/api/skills', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: draft.id,
          name: draft.name,
          description: draft.description,
          content: draft.content,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; skill?: DiscoveredSkill; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || tr('Save failed', '保存失败'));
      }
      await loadSkills(activeRoomId || undefined, true);
      setDraft(null);
      flashNotice(
        asCopy
          ? tr(`Saved copy to ~/.tynk/skills/${data.skill?.id}`, `已复制到 ~/.tynk/skills/${data.skill?.id}`)
          : tr(`Saved /${data.skill?.id}`, `已保存 /${data.skill?.id}`),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteSkill(skill: DiscoveredSkill) {
    if (!window.confirm(tr(`Delete /${skill.id} from ~/.tynk/skills?`, `从 ~/.tynk/skills 删除 /${skill.id}？`))) {
      return;
    }
    setError('');
    try {
      const res = await fetch(`/api/skills/${encodeURIComponent(skill.id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const d = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(d.error || tr('Delete failed', '删除失败'));
      }
      await loadSkills(activeRoomId || undefined, true);
      flashNotice(tr(`Deleted /${skill.id}`, `已删除 /${skill.id}`));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (draft) {
    return (
      <div className="skill-library">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong className="sl-editor-title">
              {draft.isNew
                ? tr('New Skill', '新建技能')
                : `/${draft.id}`}
            </strong>
            {draft.sourceLabel && (
              <span className="sl-editor-chip">
                {draft.sourceLabel}
              </span>
            )}
          </div>
          <button
            type="button"
            className="sl-icon-btn"
            onClick={() => {
              setDraft(null);
              setError('');
            }}
          >
            <X size={15} />
          </button>
        </div>

        {draft.filePath && (
          <div className="sl-editor-path" title={draft.filePath}>
            {draft.filePath}
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          <div>
            <label>{tr('Command', '命令')}</label>
            <input
              value={draft.id}
              disabled={!draft.isNew && !draft.editable}
              placeholder="code-review"
              onChange={(e) => setDraft({ ...draft, id: e.target.value })}
            />
          </div>
          <div>
            <label>{tr('Name', '名称')}</label>
            <input
              value={draft.name}
              disabled={!draft.editable}
              placeholder={tr('Code Review', '代码评审')}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </div>
        </div>

        <div>
          <label>{tr('Description', '简介')}</label>
          <input
            value={draft.description}
            disabled={!draft.editable}
            placeholder={tr('One-line trigger summary', '一句话触发说明')}
            onChange={(e) => setDraft({ ...draft, description: e.target.value })}
          />
        </div>

        <div>
          <label>{tr('SKILL.md Instructions', 'SKILL.md 指令')}</label>
          <textarea
            rows={12}
            value={draft.content}
            readOnly={!draft.editable}
            placeholder={tr('Markdown instructions for the agent…', '给 Agent 的 Markdown 执行说明…')}
            onChange={(e) => setDraft({ ...draft, content: e.target.value })}
            style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
          />
        </div>

        <footer style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="button"
            className="sl-btn"
            onClick={() => {
              setDraft(null);
              setError('');
            }}
          >
            {tr('Back', '返回')}
          </button>
          {draft.editable ? (
            <button type="button" className="qp-primary sl-btn-primary" disabled={saving} onClick={() => void saveDraft(false)}>
              {saving ? tr('Saving…', '保存中…') : tr('Save to Tynk', '保存到 Tynk')}
            </button>
          ) : (
            <button type="button" className="qp-primary sl-btn-primary" disabled={saving} onClick={() => void saveDraft(true)}>
              <Copy size={13} />
              {saving ? tr('Copying…', '复制中…') : tr('Copy to Tynk', '复制到 Tynk 编辑')}
            </button>
          )}
        </footer>

        {error && <p role="alert">{error}</p>}
      </div>
    );
  }

  return (
    <div className="skill-library">
      {/* Action bar */}
      <div className="sl-toolbar">
        <div className="sl-search">
          <Search size={13} className="sl-search-icon" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tr(`Search ${skills.length} skills…`, `搜索 ${skills.length} 个技能…`)}
          />
          {query && (
            <button
              type="button"
              className="sl-clear-btn"
              onClick={() => setQuery('')}
            >
              <X size={12} />
            </button>
          )}
        </div>

        <button
          type="button"
          className="sl-btn"
          onClick={() => void loadSkills(activeRoomId || undefined, true)}
          disabled={loading}
          title={tr('Rescan local skills', '重新扫描本机技能')}
        >
          <RefreshCw size={13} className={loading ? 'spin' : ''} />
          {tr('Rescan', '扫描')}
        </button>

        <button
          type="button"
          className="sl-btn"
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload size={13} />
          {tr('Import .md', '导入 .md')}
        </button>

        <button
          type="button"
          className="sl-btn"
          onClick={() => void handleImportFolder()}
        >
          <FolderInput size={13} />
          {tr('Import Folder', '导入目录')}
        </button>

        <button
          type="button"
          className="qp-primary sl-btn-primary"
          onClick={() =>
            setDraft({ id: '', name: '', description: '', content: '', editable: true, isNew: true })
          }
        >
          <Plus size={14} />
          {tr('New', '新建')}
        </button>

        <input
          hidden
          type="file"
          ref={fileInputRef}
          accept=".md,.txt"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void handleImportMarkdown(file);
            e.target.value = '';
          }}
        />
      </div>

      {/* Agent source filter pills */}
      <div className="sl-filters">
        <button
          type="button"
          className="sl-filter-pill"
          data-active={sourceFilter === 'all' ? 'true' : undefined}
          onClick={() => setSourceFilter('all')}
        >
          {tr('All', '全部')} ({skills.length})
        </button>

        {activeRoom && mountedIds.size > 0 && (
          <button
            type="button"
            className="sl-filter-pill sl-filter-mounted"
            data-active={sourceFilter === 'mounted' ? 'true' : undefined}
            onClick={() => setSourceFilter('mounted')}
          >
            {tr('Active', '已挂载')} ({mountedIds.size})
          </button>
        )}

        {SOURCE_ORDER.filter((src) => (sourceCounts[src] ?? 0) > 0).map((src) => {
          const meta = SKILL_SOURCE_META[src];
          const active = sourceFilter === src;
          return (
            <button
              key={src}
              type="button"
              className="sl-filter-pill sl-source-pill"
              data-skill-source={src}
              data-active={active ? 'true' : undefined}
              onClick={() => setSourceFilter(src)}
            >
              {lang === 'zh' ? meta.zh : meta.en} ({sourceCounts[src]})
            </button>
          );
        })}
      </div>

      {/* Feedback */}
      {notice && (
        <div className="sl-notice">
          {notice}
        </div>
      )}
      {error && <p role="alert">{error}</p>}

      {/* Skill list */}
      <div className="sl-list">
        {filteredSkills.length === 0 ? (
          <div className="sl-empty">
            {loading ? tr('Scanning…', '正在扫描…') : tr('No matching skills', '暂无匹配的技能')}
          </div>
        ) : (
          filteredSkills.map((skill) => {
            const isMounted = mountedIds.has(skill.id);
            return (
              <div
                key={skill.id}
                className="sl-row"
                data-mounted={isMounted ? 'true' : undefined}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className="sl-skill-id">
                      /{skill.id}
                    </span>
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
                  </div>
                  {skill.description && (
                    <div className="sl-skill-desc" title={skill.description}>
                      {skill.description}
                    </div>
                  )}
                </div>

                {activeRoom && (
                  <button
                    type="button"
                    className="sl-use-btn"
                    data-mounted={isMounted ? 'true' : undefined}
                    onClick={() => void toggleMount(skill.id)}
                    title={
                      isMounted
                        ? tr(`Unmount from ${activeRoom.name}`, `从「${activeRoom.name}」移除`)
                        : tr(`Mount on ${activeRoom.name}`, `挂载到「${activeRoom.name}」`)
                    }
                  >
                    {isMounted && <Check size={11} />}
                    {isMounted ? tr('Mounted', '已挂载') : tr('Use', '启用')}
                  </button>
                )}

                <button
                  type="button"
                  className="sl-icon-btn"
                  disabled={loadingDetailId === skill.id}
                  onClick={() => void openSkill(skill)}
                  title={skill.editable ? tr('Edit', '编辑') : tr('Preview', '查看')}
                >
                  {skill.editable ? <Pencil size={13} /> : <Eye size={13} />}
                </button>

                {skill.editable && (
                  <button
                    type="button"
                    className="sl-icon-btn sl-icon-danger"
                    onClick={() => void handleDeleteSkill(skill)}
                    title={tr('Delete', '删除')}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Scan roots footer */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div className="sl-footer-bar">
          <button
            type="button"
            className="sl-footer-toggle"
            onClick={() => setShowRoots((v) => !v)}
          >
            {tr('Scan paths', '扫描目录')} ({roots.filter((r) => r.exists).length}) {showRoots ? '▾' : '▸'}
          </button>
          <button
            type="button"
            className="sl-footer-add"
            onClick={() => void handleAddScanRoot()}
          >
            <FolderPlus size={12} />
            {tr('Add folder', '添加目录')}
          </button>
        </div>

        {showRoots && (
          <div className="sl-roots-box">
            {tynkDir && (
              <div className="sl-root-tynk">
                <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>{tynkDir}</span>
                <span>Tynk</span>
              </div>
            )}
            {roots
              .filter((r) => r.exists && r.dir !== tynkDir)
              .map((r) => {
                const isExtra = extraRoots.includes(r.dir);
                const meta = SKILL_SOURCE_META[r.source];
                return (
                  <div key={`${r.source}-${r.dir}`} className="sl-root-row">
                    <span
                      style={{
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                      title={r.dir}
                    >
                      {r.dir}
                    </span>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      <span className="sl-source-text" data-skill-source={r.source}>
                        {lang === 'zh' ? meta.zh : meta.en} · {r.count}
                      </span>
                      {isExtra && (
                        <button
                          type="button"
                          className="sl-icon-btn"
                          style={{ width: 18, height: 18 }}
                          onClick={() => void handleRemoveScanRoot(r.dir)}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        )}
      </div>
    </div>
  );
}

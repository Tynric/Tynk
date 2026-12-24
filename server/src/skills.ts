import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDataPath } from './data-dir.js';

export type SkillSource =
  | 'tynk'
  | 'project'
  | 'agents'
  | 'antigravity'
  | 'codex'
  | 'claude'
  | 'qwen'
  | 'kimi'
  | 'cursor'
  | 'custom';

export interface DiscoveredSkill {
  id: string;
  name: string;
  description: string;
  source: SkillSource;
  sourceLabel: string;
  sources: SkillSource[];
  filePath: string;
  dirPath: string;
  editable: boolean;
}

export interface ScannedSkillRoot {
  source: SkillSource;
  label: string;
  dir: string;
  exists: boolean;
  count: number;
}

interface SkillsConfigFile {
  extraRoots: string[];
}

const CONFIG_FILE = resolveDataPath('skills-config.json');
export const TYNK_SKILLS_DIR = path.join(os.homedir(), '.tynk', 'skills');

const SOURCE_LABELS: Record<SkillSource, string> = {
  tynk: 'Tynk',
  project: 'Project',
  agents: 'Agents',
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude',
  qwen: 'Qwen',
  kimi: 'Kimi',
  cursor: 'Cursor',
  custom: 'Custom',
};

function loadConfig(): SkillsConfigFile {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8')) as Partial<SkillsConfigFile>;
      return {
        extraRoots: Array.isArray(raw.extraRoots)
          ? raw.extraRoots.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
          : [],
      };
    }
  } catch {
    // ignore corrupt file
  }
  return { extraRoots: [] };
}

function saveConfig(cfg: SkillsConfigFile) {
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
}

function getScanRoots(workspacePath?: string): { source: SkillSource; label: string; dir: string }[] {
  const home = os.homedir();
  const roots: { source: SkillSource; label: string; dir: string }[] = [
    { source: 'tynk', label: SOURCE_LABELS.tynk, dir: TYNK_SKILLS_DIR },
  ];

  if (workspacePath && workspacePath.trim()) {
    const ws = workspacePath.trim();
    for (const rel of ['.agents/skills', '.codex/skills', '.claude/skills', '.gemini/skills', '.tynk/skills']) {
      roots.push({ source: 'project', label: SOURCE_LABELS.project, dir: path.join(ws, rel) });
    }
  }

  roots.push(
    { source: 'agents', label: SOURCE_LABELS.agents, dir: path.join(home, '.agents', 'skills') },
    { source: 'antigravity', label: SOURCE_LABELS.antigravity, dir: path.join(home, '.gemini', 'config', 'skills') },
    { source: 'antigravity', label: SOURCE_LABELS.antigravity, dir: path.join(home, '.gemini', 'antigravity', 'skills') },
    { source: 'codex', label: SOURCE_LABELS.codex, dir: path.join(home, '.codex', 'skills') },
    { source: 'claude', label: SOURCE_LABELS.claude, dir: path.join(home, '.claude', 'skills') },
    { source: 'qwen', label: SOURCE_LABELS.qwen, dir: path.join(home, '.qwen', 'skills') },
    { source: 'kimi', label: SOURCE_LABELS.kimi, dir: path.join(home, '.kimi', 'skills') },
    { source: 'cursor', label: SOURCE_LABELS.cursor, dir: path.join(home, '.cursor', 'skills') },
  );

  const cfg = loadConfig();
  for (const extra of cfg.extraRoots) {
    roots.push({ source: 'custom', label: SOURCE_LABELS.custom, dir: extra });
  }

  return roots;
}

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^\//, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function parseSkillMarkdown(raw: string, fallbackName: string): {
  name: string;
  description: string;
  body: string;
} {
  const text = raw.replace(/\r\n/g, '\n').trim();
  const front = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  let fmName = '';
  let fmDesc = '';
  let body = text;

  if (front) {
    const header = front[1];
    body = text.slice(front[0].length).trim();
    const nameMatch = header.match(/^name:[ \t]*(.+)$/m);
    if (nameMatch) fmName = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');

    // Handle single-line or folded YAML description
    const descLine = header.match(/^description:[ \t]*(.+)$/m);
    if (descLine) {
      const val = descLine[1].trim();
      if (val === '>' || val === '|' || val === '>-' || val === '|-') {
        const afterIdx = header.indexOf(descLine[0]) + descLine[0].length;
        const restLines = header.slice(afterIdx).split('\n').slice(1);
        const collected: string[] = [];
        for (const l of restLines) {
          if (/^[ \t]+/.test(l)) collected.push(l.trim());
          else break;
        }
        fmDesc = collected.join(' ').trim();
      } else {
        fmDesc = val.replace(/^['"]|['"]$/g, '');
      }
    }
  }

  const firstParagraph = body
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#') && !l.startsWith('```') && !l.startsWith('---'));

  const name = fmName || fallbackName;
  const description = (fmDesc || firstParagraph || '').replace(/\s+/g, ' ').slice(0, 180);
  return { name, description, body };
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.system', 'dist', 'build', '__pycache__', '.venv']);

function findSkillFilesInRoot(rootDir: string, maxDepth = 3): string[] {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) return results;

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    // If this folder itself has SKILL.md, record it and stop recursing inside this skill's internal folders
    const hasSkillMd = entries.some(
      (e) => (e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase() === 'skill.md',
    );
    if (hasSkillMd && depth > 0) {
      const exact = entries.find((e) => e.name.toLowerCase() === 'skill.md')!;
      results.push(path.join(dir, exact.name));
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.agents') continue;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isSymbolicLink()) {
        try {
          const stat = fs.statSync(full);
          if (stat.isDirectory()) walk(full, depth + 1);
        } catch {
          // broken symlink
        }
      }
    }
  };

  walk(rootDir, 0);
  return results;
}

let cachedScan: { key: string; at: number; result: { skills: DiscoveredSkill[]; roots: ScannedSkillRoot[] } } | null = null;

export function scanLocalSkills(options?: { workspacePath?: string; fresh?: boolean }): {
  skills: DiscoveredSkill[];
  roots: ScannedSkillRoot[];
  extraRoots: string[];
  tynkDir: string;
} {
  const ws = options?.workspacePath?.trim() || '';
  const cacheKey = ws;
  const cfg = loadConfig();

  if (!options?.fresh && cachedScan && cachedScan.key === cacheKey && Date.now() - cachedScan.at < 10_000) {
    return {
      ...cachedScan.result,
      extraRoots: cfg.extraRoots,
      tynkDir: TYNK_SKILLS_DIR,
    };
  }

  const rootSpecs = getScanRoots(ws);
  const byId = new Map<string, DiscoveredSkill>();
  const rootsReport: ScannedSkillRoot[] = [];

  for (const spec of rootSpecs) {
    const exists = fs.existsSync(spec.dir);
    let count = 0;
    if (exists) {
      const files = findSkillFilesInRoot(spec.dir);
      count = files.length;
      for (const filePath of files) {
        try {
          const raw = fs.readFileSync(filePath, 'utf-8');
          const dirPath = path.dirname(filePath);
          const dirName = path.basename(dirPath);
          const parsed = parseSkillMarkdown(raw, dirName);
          const id = normalizeSlug(dirName) || normalizeSlug(parsed.name);
          if (!id) continue;

          const existing = byId.get(id);
          if (existing) {
            if (!existing.sources.includes(spec.source)) {
              existing.sources.push(spec.source);
            }
            continue;
          }

          byId.set(id, {
            id,
            name: parsed.name || id,
            description: parsed.description,
            source: spec.source,
            sourceLabel: spec.label,
            sources: [spec.source],
            filePath,
            dirPath,
            editable: spec.source === 'tynk',
          });
        } catch {
          // skip unreadable skill file
        }
      }
    }
    rootsReport.push({
      source: spec.source,
      label: spec.label,
      dir: spec.dir,
      exists,
      count,
    });
  }

  const skills = Array.from(byId.values()).sort((a, b) => {
    if (a.source === 'tynk' && b.source !== 'tynk') return -1;
    if (b.source === 'tynk' && a.source !== 'tynk') return 1;
    if (a.source === 'project' && b.source !== 'project') return -1;
    if (b.source === 'project' && a.source !== 'project') return 1;
    return a.id.localeCompare(b.id);
  });

  cachedScan = { key: cacheKey, at: Date.now(), result: { skills, roots: rootsReport } };
  return {
    skills,
    roots: rootsReport,
    extraRoots: cfg.extraRoots,
    tynkDir: TYNK_SKILLS_DIR,
  };
}

export function invalidateSkillsCache() {
  cachedScan = null;
}

export function readSkillDetail(skillId: string, workspacePath?: string): {
  skill: DiscoveredSkill;
  content: string;
  raw: string;
} | null {
  const { skills } = scanLocalSkills({ workspacePath });
  const target = skills.find((s) => s.id.toLowerCase() === skillId.trim().toLowerCase());
  if (!target) return null;
  try {
    const raw = fs.readFileSync(target.filePath, 'utf-8');
    const parsed = parseSkillMarkdown(raw, target.name);
    return { skill: target, content: parsed.body, raw };
  } catch {
    return null;
  }
}

export function saveTynkSkill(input: {
  id: string;
  name?: string;
  description?: string;
  content: string;
}): DiscoveredSkill {
  const slug = normalizeSlug(input.id || input.name || '');
  if (!slug) throw new Error('Invalid skill command ID');
  const cleanName = (input.name || slug).trim();
  const cleanDesc = (input.description || '').replace(/[\r\n]+/g, ' ').trim();
  const cleanBody = input.content.replace(/\r\n/g, '\n').trim();
  if (!cleanBody) throw new Error('Skill instructions cannot be empty');

  const dir = path.join(TYNK_SKILLS_DIR, slug);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'SKILL.md');

  const hasFrontmatter = /^---\n[\s\S]*?\n---/.test(cleanBody);
  const fullMarkdown = hasFrontmatter
    ? cleanBody + '\n'
    : [
        '---',
        `name: ${cleanName}`,
        cleanDesc ? `description: ${JSON.stringify(cleanDesc)}` : '',
        '---',
        '',
        cleanBody,
        '',
      ]
        .filter((l, idx, arr) => !(l === '' && idx > 0 && idx < 4 && arr[idx - 1] !== '---'))
        .join('\n');

  fs.writeFileSync(filePath, fullMarkdown, 'utf-8');
  invalidateSkillsCache();

  const { skills } = scanLocalSkills({ fresh: true });
  const saved = skills.find((s) => s.id === slug);
  if (!saved) {
    return {
      id: slug,
      name: cleanName,
      description: cleanDesc,
      source: 'tynk',
      sourceLabel: SOURCE_LABELS.tynk,
      sources: ['tynk'],
      filePath,
      dirPath: dir,
      editable: true,
    };
  }
  return saved;
}

export function deleteTynkSkill(skillId: string): boolean {
  const slug = normalizeSlug(skillId);
  if (!slug) return false;
  const dir = path.join(TYNK_SKILLS_DIR, slug);
  const resolved = path.resolve(dir);
  const resolvedRoot = path.resolve(TYNK_SKILLS_DIR);
  if (!resolved.startsWith(resolvedRoot + path.sep)) return false;
  if (!fs.existsSync(resolved)) return false;
  fs.rmSync(resolved, { recursive: true, force: true });
  invalidateSkillsCache();
  return true;
}

export function importSkillFolderToTynk(folderPath: string): DiscoveredSkill {
  const cleanFolder = path.resolve(folderPath.trim());
  if (!fs.existsSync(cleanFolder) || !fs.statSync(cleanFolder).isDirectory()) {
    throw new Error('Selected path is not a folder');
  }
  const entries = fs.readdirSync(cleanFolder);
  const skillFile = entries.find((f) => f.toLowerCase() === 'skill.md');
  if (!skillFile) {
    throw new Error('Selected folder does not contain a SKILL.md file');
  }
  const slug = normalizeSlug(path.basename(cleanFolder));
  if (!slug) throw new Error('Invalid folder name');

  const dest = path.join(TYNK_SKILLS_DIR, slug);
  fs.mkdirSync(TYNK_SKILLS_DIR, { recursive: true });
  if (path.resolve(dest) !== cleanFolder) {
    fs.cpSync(cleanFolder, dest, { recursive: true, force: true });
  }
  invalidateSkillsCache();
  const { skills } = scanLocalSkills({ fresh: true });
  const found = skills.find((s) => s.id === slug);
  if (!found) throw new Error('Failed to load imported skill');
  return found;
}

export function addExtraSkillRoot(folderPath: string): string[] {
  const clean = path.resolve(folderPath.trim());
  if (!fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) {
    throw new Error('Folder does not exist');
  }
  const cfg = loadConfig();
  if (!cfg.extraRoots.includes(clean)) {
    cfg.extraRoots.push(clean);
    saveConfig(cfg);
    invalidateSkillsCache();
  }
  return cfg.extraRoots;
}

export function removeExtraSkillRoot(folderPath: string): string[] {
  const cfg = loadConfig();
  cfg.extraRoots = cfg.extraRoots.filter((p) => p !== folderPath);
  saveConfig(cfg);
  invalidateSkillsCache();
  return cfg.extraRoots;
}

/**
 * Build a concise prompt block for skills mounted on a room.
 * - For API models (cannot access local filesystem), inlines trimmed instructions.
 * - For local CLIs, includes exact SKILL.md path + concise summary/excerpt.
 */
export function buildMountedSkillsPromptBlock(
  enabledSkillIds: string[] | undefined,
  workspacePath: string | undefined,
  isApiModel: boolean,
): string {
  if (!enabledSkillIds || enabledSkillIds.length === 0) return '';
  const { skills } = scanLocalSkills({ workspacePath });
  const matched = enabledSkillIds
    .map((id) => skills.find((s) => s.id.toLowerCase() === id.toLowerCase()))
    .filter((s): s is DiscoveredSkill => Boolean(s));

  if (matched.length === 0) return '';

  const maxPerSkill = isApiModel ? 2400 : 700;
  const maxTotal = isApiModel ? 6500 : 2800;
  let used = 0;
  const lines: string[] = ['【Active Skills Mounted on This Room / 本对话已挂载技能】'];

  for (const s of matched) {
    let excerpt = '';
    try {
      const raw = fs.readFileSync(s.filePath, 'utf-8');
      const parsed = parseSkillMarkdown(raw, s.name);
      const remaining = Math.max(0, maxTotal - used);
      if (remaining > 120) {
        const limit = Math.min(maxPerSkill, remaining);
        excerpt =
          parsed.body.length > limit
            ? parsed.body.slice(0, limit).trim() + '\n...(see full SKILL.md)'
            : parsed.body;
        used += excerpt.length;
      }
    } catch {
      // ignore read failure
    }

    lines.push(
      isApiModel
        ? `### Skill: ${s.name} (/${s.id})\n${excerpt || s.description}`
        : `### Skill: ${s.name} (/${s.id}) — ${s.filePath}\n${s.description ? `Summary: ${s.description}\n` : ''}${excerpt ? `${excerpt}` : ''}`,
    );
  }

  return lines.join('\n\n') + '\n';
}

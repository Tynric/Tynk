import { attachmentPath,isText } from './composer-files.js';
import { checkWrite } from './project-writes.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lookupBinary, needsWindowsShell } from './cli-binary.js';
import { resolveDataDir } from './data-dir.js';
import { fetchSafeExternalUrl } from './security.js';
import { workspaceStore } from './store.js';

const execFileAsync = promisify(execFile);

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
};

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/mp4',
};

const BINARY_MIME_BY_EXT: Record<string, string> = {
  ...IMAGE_MIME_BY_EXT,
  ...VIDEO_MIME_BY_EXT,
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
};

export function isImageFilePath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext in IMAGE_MIME_BY_EXT;
}

export function isVideoFilePath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext in VIDEO_MIME_BY_EXT;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.vite', '.DS_Store', '__pycache__']);

// The default project can point at the Hub's parent. Exclude the Hub's own
// private directory, including aliases and new files under a linked directory.
const hubData = resolveDataDir();
function canonicalTarget(target: string): string {
  let existing = target;
  while (!fs.lstatSync(existing, { throwIfNoEntry: false })) {
    const parent = path.dirname(existing);
    if (parent === existing) throw Error('Invalid project path');
    existing = parent;
  }
  return path.resolve(fs.realpathSync.native(existing), path.relative(existing, target));
}
function isHubData(target: string, realData = canonicalTarget(hubData)) {
  const inside = (file: string, root: string) => file === root || file.startsWith(root + path.sep);
  return inside(target, hubData) || inside(canonicalTarget(target), realData);
}
export function checkProjectPath(target: string) {
  if (isHubData(target)) throw Error('Private Hub data · 无法通过项目文件访问工作台私有数据');
}

export interface FileEntry {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  updatedAt: number;
  folderName?: string;
}

export interface BoundFolder {
  name: string;
  root: string;
}

export function resolveRoomWorkspaces(roomId: string): BoundFolder[] {
  const room = workspaceStore.getRoom(roomId);
  if (!room) throw new Error(`Room not found: ${roomId}`);

  const rawPaths =
    Array.isArray(room.workspacePaths) && room.workspacePaths.length > 0
      ? room.workspacePaths
      : room.workspacePath?.trim()
        ? [room.workspacePath.trim()]
        : [];

  if (rawPaths.length === 0) {
    throw new Error('当前项目尚未绑定本地文件夹，请点击输入框回形针或输入 // 添加文件夹。');
  }

  const folders: BoundFolder[] = [];
  const usedNames = new Map<string, number>();

  for (const raw of rawPaths) {
    const abs = path.resolve(raw.trim());
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      continue;
    }
    checkProjectPath(abs);
    const base = path.basename(abs) || 'root';
    const count = (usedNames.get(base) ?? 0) + 1;
    usedNames.set(base, count);
    const uniqueName = count === 1 ? base : `${base}#${count}`;
    folders.push({ name: uniqueName, root: abs });
  }

  if (folders.length === 0) {
    throw new Error(`绑定的本地路径均不存在或不是文件夹: ${rawPaths.join(', ')}`);
  }

  return folders;
}

function safeResolveInside(root: string, relPath: string): string {
  const cleaned = relPath.replace(/^\/+/, '');
  const target = path.resolve(root, cleaned);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`禁止访问项目目录之外的路径: ${relPath}`);
  }
  // Enforce canonical realpath containment so symlinks inside the project cannot escape root.
  const realRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : path.resolve(root);
  const realTarget = canonicalTarget(target);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new Error(`禁止通过符号链接访问项目目录之外的路径: ${relPath}`);
  }
  checkProjectPath(target);
  return target;
}

function resolveTargetFile(roomId: string, filePath: string): { root: string; full: string; normalizedPath: string } {
  const folders = resolveRoomWorkspaces(roomId);
  const cleaned = filePath.replace(/^\/+/, '');

  if (folders.length > 1) {
    const slashIdx = cleaned.indexOf('/');
    if (slashIdx > 0) {
      const prefix = cleaned.slice(0, slashIdx);
      const rest = cleaned.slice(slashIdx + 1);
      const matched = folders.find((f) => f.name === prefix);
      if (matched) {
        return {
          root: matched.root,
          full: safeResolveInside(matched.root, rest),
          normalizedPath: `${matched.name}/${rest}`,
        };
      }
    }
  }

  const primary = folders[0];
  return {
    root: primary.root,
    full: safeResolveInside(primary.root, cleaned),
    normalizedPath: folders.length > 1 ? `${primary.name}/${cleaned}` : cleaned,
  };
}

/**
 * Token-efficient directory listing across one or all bound folders of a project.
 */
export function listProjectFiles(
  roomId: string,
  subDir = '',
  maxDepth = 3,
  onlyFolderRoot?: string
): { root: string; roots: BoundFolder[]; files: FileEntry[] } {
  const allFolders = resolveRoomWorkspaces(roomId);
  const multi = allFolders.length > 1;
  const targetFolders = onlyFolderRoot
    ? allFolders.filter((f) => f.root === path.resolve(onlyFolderRoot))
    : allFolders;
  const foldersToWalk = targetFolders.length > 0 ? targetFolders : allFolders;

  const results: FileEntry[] = [];
  const limit = 240;
  const realData = canonicalTarget(hubData);

  for (const folder of foldersToWalk) {
    if (results.length >= limit) break;
    let startDir = folder.root;
    if (subDir) {
      const cleanedSub = subDir.replace(/^\/+/, '');
      if (multi && cleanedSub.startsWith(folder.name + '/')) {
        startDir = safeResolveInside(folder.root, cleanedSub.slice(folder.name.length + 1));
      } else if (multi && cleanedSub === folder.name) {
        startDir = folder.root;
      } else if (!multi) {
        startDir = safeResolveInside(folder.root, cleanedSub);
      } else {
        continue;
      }
    }

    function walk(dir: string, depth: number) {
      if (depth > maxDepth || results.length >= limit) return;
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

      for (const ent of entries) {
        if (IGNORED_DIRS.has(ent.name) || results.length >= limit) continue;
        const full = path.join(dir, ent.name);
        if ((ent.isSymbolicLink() && !fs.existsSync(full)) || isHubData(full, realData)) continue;
        const rel = path.relative(folder.root, full).split(path.sep).join('/');
        const stat = fs.statSync(full);
        results.push({
          path: multi ? `${folder.name}/${rel}` : rel,
          name: ent.name,
          isDir: ent.isDirectory(),
          size: stat.size,
          updatedAt: stat.mtimeMs,
          folderName: folder.name,
        });
        if (ent.isDirectory() && depth < maxDepth) {
          walk(full, depth + 1);
        }
      }
    }

    walk(startDir, 1);
  }

  return { root: allFolders[0].root, roots: allFolders, files: results };
}

export function readProjectFile(
  roomId: string,
  filePath: string,
  startLine = 1,
  endLine?: number
): { path: string; totalLines: number; startLine: number; endLine: number; content: string; truncated: boolean; version: string } {
  const { full, normalizedPath } = resolveTargetFile(roomId, filePath);
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    throw new Error(`文件不存在: ${filePath}`);
  }
  const raw = fs.readFileSync(full, 'utf-8');
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;
  const s = Math.max(1, startLine);
  const e = Math.min(totalLines, endLine ?? s + 159);
  const slice = lines.slice(s - 1, e).join('\n');
  return {
    path: normalizedPath,
    version: crypto.createHash('sha256').update(raw).digest('hex'),
    totalLines,
    startLine: s,
    endLine: e,
    content: slice,
    truncated: e < totalLines,
  };
}

export function writeProjectFile(
  roomId: string,
  filePath: string,
  content: string,
  expectedVersion?: string
): { ok: true; path: string; bytes: number; version:string } {
  const { root, full, normalizedPath } = resolveTargetFile(roomId, filePath);
  const relative = path.relative(root,full)
  checkWrite(root,[relative]);
  const actual = fs.realpathSync(root)
  let parent = path.dirname(full)
  while (!fs.existsSync(parent)) parent=path.dirname(parent)
  if (fs.realpathSync(parent)!==path.resolve(actual,path.relative(root,parent)) ||
      (fs.lstatSync(full,{throwIfNoEntry:false})?.isSymbolicLink())) throw Error('写入路径包含链接')
  if(expectedVersion !== undefined && (!fs.existsSync(full) ||
    crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')!==expectedVersion))
    throw Error('文件已变化，请重新读取并保留最新修改')
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
  return { ok: true, path: normalizedPath, bytes: Buffer.byteLength(content, 'utf-8'), version:crypto.createHash('sha256').update(content).digest('hex') };
}

export function resolveRoomMediaDir(roomId: string): { dir: string; relPrefix: string; isBoundWorkspace: boolean } {
  try {
    const folders = resolveRoomWorkspaces(roomId);
    if (folders.length > 0) {
      const dir = path.join(folders[0].root, 'tynk-files');
      fs.mkdirSync(dir, { recursive: true });
      return { dir, relPrefix: 'tynk-files', isBoundWorkspace: true };
    }
  } catch {
    // Room has no bound folder yet — fall back to per-room shared media directory.
  }
  const safeRoomId = roomId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'default';
  const dir = path.join(hubData, 'room-media', safeRoomId);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, relPrefix: '.tynk-media', isBoundWorkspace: false };
}

export function resolveProjectBinaryFile(
  roomId: string,
  filePath: string
): { full: string; normalizedPath: string; mimeType: string; size: number } {
  const cleaned = filePath.replace(/^\/+/, '');
  if (cleaned.startsWith('.tynk-attachments/')) {
    const full=attachmentPath(roomId,cleaned);
    const ext=path.extname(full).toLowerCase();
    const mimeType=isText(full)?'text/plain; charset=utf-8':ext!=='.svg'&&BINARY_MIME_BY_EXT[ext]||'application/octet-stream';
    return {full,normalizedPath:cleaned,mimeType,size:fs.statSync(full).size};
  }
  if (cleaned.startsWith('tynk-files/')) {
    const { dir, relPrefix } = resolveRoomMediaDir(roomId);
    if (relPrefix === 'tynk-files') {
      const sub = cleaned.slice('tynk-files/'.length);
      const full = path.resolve(dir, sub);
      if (full !== dir && full.startsWith(dir + path.sep) && fs.existsSync(full) && !fs.statSync(full).isDirectory()) {
        const realDir = fs.realpathSync.native(dir);
        const realFull = fs.realpathSync.native(full);
        if (realFull !== realDir && realFull.startsWith(realDir + path.sep)) {
          const stat = fs.statSync(realFull);
          const ext = path.extname(realFull).toLowerCase();
          const mimeType = BINARY_MIME_BY_EXT[ext] || (isText(realFull) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
          return { full: realFull, normalizedPath: cleaned, mimeType, size: stat.size };
        }
      }
    }
  }
  if (cleaned.startsWith('.tynk-media/')) {
    const sub = cleaned.slice('.tynk-media/'.length);
    const candidates: string[] = [];
    try {
      const folders = resolveRoomWorkspaces(roomId);
      if (folders.length > 0) candidates.push(path.join(folders[0].root, '.tynk-media'));
    } catch {
      // ignore unbound room
    }
    const safeRoomId = roomId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'default';
    candidates.push(path.join(hubData, 'room-media', safeRoomId));
    for (const dir of candidates) {
      const full = path.resolve(dir, sub);
      if (full !== dir && full.startsWith(dir + path.sep) && fs.existsSync(full) && !fs.statSync(full).isDirectory()) {
        const realDir = fs.realpathSync.native(dir);
        const realFull = fs.realpathSync.native(full);
        if (realFull !== realDir && realFull.startsWith(realDir + path.sep)) {
          const stat = fs.statSync(realFull);
          const ext = path.extname(realFull).toLowerCase();
          const mimeType = BINARY_MIME_BY_EXT[ext] || (isText(realFull) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
          return { full: realFull, normalizedPath: cleaned, mimeType, size: stat.size };
        }
      }
    }
  }
  const { full, normalizedPath } = resolveTargetFile(roomId, filePath);
  if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    throw new Error(`文件不存在: ${filePath}`);
  }
  const stat = fs.statSync(full);
  const ext = path.extname(full).toLowerCase();
  const mimeType = BINARY_MIME_BY_EXT[ext] || (isText(full) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
  return { full, normalizedPath, mimeType, size: stat.size };
}

/**
 * Strictly resolves a room file (relative path, tynk-files, .tynk-media, .tynk-attachments,
 * or an absolute/file:// path inside one of the room's bound folders) for local OS open/reveal.
 */
export function resolveRoomLocalOpenPath(
  roomId: string,
  rawPath: string,
): { full: string; normalizedPath: string } {
  let cleaned = rawPath.trim();
  if (!cleaned) throw new Error('文件路径为空');
  if (/^file:\/\//i.test(cleaned)) {
    try {
      cleaned = decodeURIComponent(new URL(cleaned).pathname);
    } catch {
      cleaned = cleaned.replace(/^file:\/\//i, '');
    }
  }
  // Strip #L10-L20 line anchors from markdown links
  cleaned = cleaned.split('#')[0].split('?')[0].trim();

  if (path.isAbsolute(cleaned)) {
    const abs = path.resolve(cleaned);
    if (!fs.existsSync(abs)) throw new Error(`本地文件不存在: ${abs}`);
    const real = fs.realpathSync.native(abs);
    const folders = (() => {
      try {
        return resolveRoomWorkspaces(roomId);
      } catch {
        return [];
      }
    })();
    for (const folder of folders) {
      const rootReal = fs.realpathSync.native(folder.root);
      if (real === rootReal || real.startsWith(rootReal + path.sep)) {
        checkProjectPath(real);
        const rel = path.relative(rootReal, real).split(path.sep).join('/');
        return { full: real, normalizedPath: rel || path.basename(real) };
      }
    }
    const { dir: mediaDir } = resolveRoomMediaDir(roomId);
    if (fs.existsSync(mediaDir)) {
      const mediaReal = fs.realpathSync.native(mediaDir);
      if (real === mediaReal || real.startsWith(mediaReal + path.sep)) {
        return { full: real, normalizedPath: path.basename(real) };
      }
    }
    throw new Error('仅允许打开当前项目已绑定文件夹内的本地文件');
  }

  const resolved = resolveProjectBinaryFile(roomId, cleaned);
  return { full: resolved.full, normalizedPath: resolved.normalizedPath };
}

export async function readProjectImageBase64(
  roomId: string,
  filePath: string,
  maxPx = 1280
): Promise<{ normalizedPath: string; mimeType: string; base64: string; originalSize: number }> {
  const { full, normalizedPath, mimeType, size } = resolveProjectBinaryFile(roomId, filePath);
  const ext = path.extname(full).toLowerCase();
  const webSafeDirect = (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp' || ext === '.gif') && size <= 350_000;

  if (webSafeDirect || process.platform !== 'darwin') {
    const buf = fs.readFileSync(full);
    return {
      normalizedPath,
      mimeType: mimeType === 'image/heic' || mimeType === 'image/heif' ? 'image/jpeg' : mimeType,
      base64: buf.toString('base64'),
      originalSize: size,
    };
  }

  // On macOS, compress/convert large or HEIC images via native sips so MCP payload stays fast & crisp
  const tmpOut = path.join(os.tmpdir(), `roundtable-mcp-img-${crypto.randomUUID()}.jpg`);
  try {
    await execFileAsync('sips', ['-Z', String(maxPx), '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', full, '--out', tmpOut]);
    const buf = fs.readFileSync(tmpOut);
    try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
    return {
      normalizedPath,
      mimeType: 'image/jpeg',
      base64: buf.toString('base64'),
      originalSize: size,
    };
  } catch {
    try { fs.unlinkSync(tmpOut); } catch { /* ignore */ }
    const buf = fs.readFileSync(full);
    return {
      normalizedPath,
      mimeType,
      base64: buf.toString('base64'),
      originalSize: size,
    };
  }
}

export async function saveMediaFromUrlToProject(
  roomId: string,
  url: string,
  filePath: string
): Promise<{ ok: true; path: string; bytes: number; mimeType: string }> {
  const { root, full, normalizedPath } = resolveTargetFile(roomId, filePath);
  // Reject symlinks on write path before downloading.
  const actualRoot = fs.realpathSync.native(root);
  let parent = path.dirname(full);
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  if (
    fs.realpathSync.native(parent) !== path.resolve(actualRoot, path.relative(root, parent)) ||
    fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    throw new Error('写入路径包含符号链接');
  }
  const resp = await fetchSafeExternalUrl(url, { signal: AbortSignal.timeout(60_000) });
  if (!resp.ok) {
    throw new Error(`下载失败: HTTP ${resp.status} ${resp.statusText}`);
  }
  const maxBytes = 250 * 1024 * 1024;
  const declaredLen = Number(resp.headers.get('content-length') || '0');
  if (declaredLen > maxBytes) {
    throw new Error('文件超过 250MB 上限');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  if (resp.body) {
    for await (const chunk of resp.body) {
      const b = Buffer.from(chunk);
      total += b.length;
      if (total > maxBytes) {
        throw new Error('文件超过 250MB 上限');
      }
      chunks.push(b);
    }
  }
  const buf = Buffer.concat(chunks, total);
  if (buf.length === 0) {
    throw new Error('下载到的文件为空');
  }
  checkProjectPath(full);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buf);
  const ext = path.extname(full).toLowerCase();
  const mimeType = BINARY_MIME_BY_EXT[ext] || resp.headers.get('content-type') || 'application/octet-stream';
  return { ok: true, path: normalizedPath, bytes: buf.length, mimeType };
}

function findMediaTool(name: 'ffmpeg' | 'ffprobe'): string {
  return lookupBinary(name) || name;
}

export async function inspectProjectVideo(
  roomId: string,
  filePath: string,
  options?: { startSec?: number; endSec?: number; frames?: number; timestamps?: number[] }
): Promise<{
  normalizedPath: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string;
  hasAudio: boolean;
  audioCodec?: string;
  frameTimestampsSec: number[];
  storyboardBase64?: string;
  storyboardMimeType?: string;
}> {
  const { full, normalizedPath, size } = resolveProjectBinaryFile(roomId, filePath);
  const ffprobeBin = findMediaTool('ffprobe');
  const ffmpegBin = findMediaTool('ffmpeg');

  const { stdout } = await execFileAsync(
    ffprobeBin,
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', full],
    { timeout: 15_000, shell: needsWindowsShell(ffprobeBin) }
  );
  const info = JSON.parse(stdout);
  const streams = Array.isArray(info?.streams) ? info.streams : [];
  const vStream = streams.find((s: any) => s.codec_type === 'video');
  const aStream = streams.find((s: any) => s.codec_type === 'audio');
  const durationSec = Number(info?.format?.duration || vStream?.duration || 0);
  const width = Number(vStream?.width || 0);
  const height = Number(vStream?.height || 0);
  let fps = 0;
  if (typeof vStream?.avg_frame_rate === 'string' && vStream.avg_frame_rate.includes('/')) {
    const [num, den] = vStream.avg_frame_rate.split('/').map(Number);
    if (den > 0) fps = Number((num / den).toFixed(2));
  }

  const customTimestamps =
    Array.isArray(options?.timestamps) && options.timestamps.length > 0
      ? options.timestamps
          .map((t) => Number(t))
          .filter((t) => Number.isFinite(t) && t >= 0)
          .slice(0, 16)
          .map((t) => Number(Math.min(Math.max(0, t), Math.max(0, durationSec - 0.02)).toFixed(2)))
      : null;

  let frameTimestampsSec: number[];
  const tmpGrid = path.join(os.tmpdir(), `roundtable-video-grid-${crypto.randomUUID()}.jpg`);
  let storyboardBase64: string | undefined;

  if (customTimestamps && customTimestamps.length > 0) {
    frameTimestampsSec = customTimestamps;
    const cols = customTimestamps.length <= 4 ? customTimestamps.length : 4;
    const rows = Math.ceil(customTimestamps.length / cols);
    const tmpFrames: string[] = [];
    try {
      for (let i = 0; i < customTimestamps.length; i++) {
        const fPath = path.join(os.tmpdir(), `roundtable-vframe-${crypto.randomUUID()}-${i}.jpg`);
        await execFileAsync(
          ffmpegBin,
          ['-y', '-ss', String(customTimestamps[i]), '-i', full, '-frames:v', '1', '-vf', 'scale=300:-1', '-q:v', '3', fPath],
          { timeout: 15_000 }
        );
        if (fs.existsSync(fPath)) tmpFrames.push(fPath);
      }
      if (tmpFrames.length === 1) {
        storyboardBase64 = fs.readFileSync(tmpFrames[0]).toString('base64');
      } else if (tmpFrames.length > 1) {
        const inputArgs: string[] = [];
        for (const fp of tmpFrames) inputArgs.push('-i', fp);
        const concatIn = tmpFrames.map((_, i) => `[${i}:v]`).join('');
        const filterComplex = `${concatIn}concat=n=${tmpFrames.length}:v=1:a=0,tile=${cols}x${rows}:padding=4:margin=4:color=white`;
        await execFileAsync(
          ffmpegBin,
          ['-y', ...inputArgs, '-filter_complex', filterComplex, '-frames:v', '1', '-q:v', '3', tmpGrid],
          { timeout: 25_000 }
        );
        if (fs.existsSync(tmpGrid)) {
          storyboardBase64 = fs.readFileSync(tmpGrid).toString('base64');
        }
      }
    } catch {
      // ignore
    } finally {
      for (const fp of tmpFrames) {
        try { fs.unlinkSync(fp); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(tmpGrid); } catch { /* ignore */ }
    }
  } else {
    const start = Math.max(0, options?.startSec ?? 0);
    const end = Math.min(durationSec || 10, options?.endSec ?? (durationSec || 10));
    const span = Math.max(0.2, end - start);
    const frameCount = Math.max(1, Math.min(16, options?.frames ?? 12));
    const cols = frameCount <= 4 ? frameCount : 4;
    const rows = Math.ceil(frameCount / cols);
    const interval = span / frameCount;
    frameTimestampsSec = Array.from({ length: frameCount }, (_, i) =>
      Number((start + i * interval).toFixed(2))
    );

    try {
      const rate = frameCount / span;
      const vf = `fps=${rate.toFixed(4)},scale=280:-1,tile=${cols}x${rows}:padding=4:margin=4:color=white`;
      await execFileAsync(
        ffmpegBin,
        ['-y', '-ss', String(start), '-t', String(span), '-i', full, '-frames:v', '1', '-vf', vf, '-q:v', '3', tmpGrid],
        { timeout: 25_000 }
      );
      if (fs.existsSync(tmpGrid)) {
        storyboardBase64 = fs.readFileSync(tmpGrid).toString('base64');
        try { fs.unlinkSync(tmpGrid); } catch { /* ignore */ }
      }
    } catch {
      try { fs.unlinkSync(tmpGrid); } catch { /* ignore */ }
    }
  }

  return {
    normalizedPath,
    sizeBytes: size,
    durationSec: Number(durationSec.toFixed(2)),
    width,
    height,
    fps,
    videoCodec: String(vStream?.codec_name || ''),
    hasAudio: Boolean(aStream),
    audioCodec: aStream?.codec_name ? String(aStream.codec_name) : undefined,
    frameTimestampsSec,
    storyboardBase64,
    storyboardMimeType: storyboardBase64 ? 'image/jpeg' : undefined,
  };
}

/**
 * Extracts audio track via ffmpeg to 8kHz mono PCM and detects energy onsets / drum beats.
 * Zero Python/librosa dependency; runs in < 0.5s on macOS.
 */
export async function analyzeProjectAudioBeats(
  roomId: string,
  filePath: string,
  options?: { minGapSec?: number; sensitivity?: number }
): Promise<{
  path: string;
  hasAudioStream: boolean;
  isSilent: boolean;
  durationSec: number;
  rmsDb: number;
  peakDb: number;
  estimatedBpm: number | null;
  beatTimestampsSec: number[];
  strongBeats: { timeSec: number; strength: number }[];
}> {
  const { full, normalizedPath } = resolveProjectBinaryFile(roomId, filePath);
  const ffprobeBin = findMediaTool('ffprobe');
  const ffmpegBin = findMediaTool('ffmpeg');

  const { stdout: probeOut } = await execFileAsync(
    ffprobeBin,
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', full],
    { timeout: 15_000 }
  );
  const info = JSON.parse(probeOut);
  const streams = Array.isArray(info?.streams) ? info.streams : [];
  const aStream = streams.find((s: any) => s.codec_type === 'audio');
  const durationSec = Number(info?.format?.duration || aStream?.duration || 0);

  if (!aStream) {
    return {
      path: normalizedPath,
      hasAudioStream: false,
      isSilent: true,
      durationSec: Number(durationSec.toFixed(2)),
      rmsDb: -Infinity,
      peakDb: -Infinity,
      estimatedBpm: null,
      beatTimestampsSec: [],
      strongBeats: [],
    };
  }

  const sampleRate = 8000;
  const tmpPcm = path.join(os.tmpdir(), `roundtable-pcm-${crypto.randomUUID()}.raw`);
  try {
    await execFileAsync(
      ffmpegBin,
      ['-y', '-i', full, '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', tmpPcm],
      { timeout: 25_000 }
    );
    const raw = fs.readFileSync(tmpPcm);
    try { fs.unlinkSync(tmpPcm); } catch { /* ignore */ }

    const totalSamples = Math.floor(raw.length / 2);
    if (totalSamples < 100) {
      return {
        path: normalizedPath,
        hasAudioStream: true,
        isSilent: true,
        durationSec: Number(durationSec.toFixed(2)),
        rmsDb: -99,
        peakDb: -99,
        estimatedBpm: null,
        beatTimestampsSec: [],
        strongBeats: [],
      };
    }

    let sumSq = 0;
    let peakAbs = 0;
    const hop = 200; // 25ms per frame at 8kHz
    const frameEnergies: number[] = [];

    for (let start = 0; start + hop <= totalSamples; start += hop) {
      let fSumSq = 0;
      for (let i = 0; i < hop; i++) {
        const s = raw.readInt16LE((start + i) * 2) / 32768;
        const abs = Math.abs(s);
        if (abs > peakAbs) peakAbs = abs;
        fSumSq += s * s;
      }
      sumSq += fSumSq;
      frameEnergies.push(Math.sqrt(fSumSq / hop));
    }

    const overallRms = Math.sqrt(sumSq / Math.max(1, totalSamples));
    const rmsDb = overallRms > 1e-6 ? Number((20 * Math.log10(overallRms)).toFixed(1)) : -99;
    const peakDb = peakAbs > 1e-6 ? Number((20 * Math.log10(peakAbs)).toFixed(1)) : -99;
    const isSilent = peakDb < -45 || rmsDb < -55;

    if (isSilent) {
      return {
        path: normalizedPath,
        hasAudioStream: true,
        isSilent: true,
        durationSec: Number(durationSec.toFixed(2)),
        rmsDb,
        peakDb,
        estimatedBpm: null,
        beatTimestampsSec: [],
        strongBeats: [],
      };
    }

    // Spectral-like positive energy flux (onset strength)
    const flux: number[] = [0];
    for (let i = 1; i < frameEnergies.length; i++) {
      flux.push(Math.max(0, frameEnergies[i] - frameEnergies[i - 1]));
    }

    const meanFlux = flux.reduce((a, b) => a + b, 0) / Math.max(1, flux.length);
    const sens = Math.max(0.8, Math.min(3.0, options?.sensitivity ?? 1.45));
    const minGapFrames = Math.max(4, Math.round(((options?.minGapSec ?? 0.28) * sampleRate) / hop));
    const threshold = meanFlux * sens;

    const peaks: { timeSec: number; strength: number; frame: number }[] = [];
    for (let i = 2; i < flux.length - 2; i++) {
      const val = flux[i];
      if (val < threshold) continue;
      if (val >= flux[i - 1] && val >= flux[i + 1] && val >= flux[i - 2] && val >= flux[i + 2]) {
        const last = peaks[peaks.length - 1];
        if (!last || i - last.frame >= minGapFrames) {
          peaks.push({
            frame: i,
            timeSec: Number(((i * hop) / sampleRate).toFixed(2)),
            strength: Number((val / Math.max(1e-6, meanFlux)).toFixed(2)),
          });
        } else if (val / Math.max(1e-6, meanFlux) > last.strength) {
          peaks[peaks.length - 1] = {
            frame: i,
            timeSec: Number(((i * hop) / sampleRate).toFixed(2)),
            strength: Number((val / Math.max(1e-6, meanFlux)).toFixed(2)),
          };
        }
      }
    }

    // Estimate BPM from median inter-onset interval
    let estimatedBpm: number | null = null;
    if (peaks.length >= 3) {
      const diffs: number[] = [];
      for (let i = 1; i < peaks.length; i++) {
        const d = peaks[i].timeSec - peaks[i - 1].timeSec;
        if (d >= 0.25 && d <= 1.5) diffs.push(d);
      }
      if (diffs.length > 0) {
        diffs.sort((a, b) => a - b);
        const median = diffs[Math.floor(diffs.length / 2)];
        estimatedBpm = Math.round(60 / median);
      }
    }

    return {
      path: normalizedPath,
      hasAudioStream: true,
      isSilent: false,
      durationSec: Number(durationSec.toFixed(2)),
      rmsDb,
      peakDb,
      estimatedBpm,
      beatTimestampsSec: peaks.map((p) => p.timeSec),
      strongBeats: peaks.slice(0, 40).map(({ timeSec, strength }) => ({ timeSec, strength })),
    };
  } finally {
    try { fs.unlinkSync(tmpPcm); } catch { /* ignore */ }
  }
}

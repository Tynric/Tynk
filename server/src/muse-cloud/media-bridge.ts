import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { workspaceStore } from '../store.js';
import { resolveProjectBinaryFile, resolveRoomMediaDir } from '../workspace-fs.js';
import { bootstrapMuseSession, MuseNoiseConnection } from './client.js';
import {
  getMuseCloudAccountById,
  listEnabledMuseCloudAccounts,
  type StoredMuseCloudAccount,
} from './store.js';

const SANDBOX_MEDIA_EXT =
  '(?:mp4|mov|webm|mkv|m4v|png|jpe?g|webp|gif|svg|bmp|heic|mp3|wav|m4a|ogg|aac|flac|pdf|zip|tar|gz|md|txt|json|csv|html?|css|jsx?|tsx?|py|sh|ya?ml|xml|srt|vtt|docx?|xlsx?|pptx?)';

const SANDBOX_MD_RE = new RegExp(
  `!?\\[([^\\]]*)\\]\\((?:sandbox:\\/\\/)?(\\/?workspace\\/[A-Za-z0-9._\\/%-]+\\.${SANDBOX_MEDIA_EXT})\\)`,
  'gi',
);
const SANDBOX_BARE_RE = new RegExp(
  `sandbox:\\/\\/(\\/?workspace\\/[A-Za-z0-9._\\/%-]+\\.${SANDBOX_MEDIA_EXT})`,
  'gi',
);

const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.m4v': 'video/mp4',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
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
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.tsx': 'text/typescript; charset=utf-8',
  '.jsx': 'text/javascript; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function normalizeSandboxVmPath(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^sandbox:\/\//i, '')
    .replace(/^file:\/\//i, '')
    .split('?')[0]
    .replace(/^\/+/, '');
  if (!cleaned.startsWith('workspace/')) return null;
  if (cleaned.startsWith('workspace/.hatch-browser/')) return null;
  const parts = cleaned.split('/');
  if (parts.length < 2 || parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\'))) {
    return null;
  }
  return cleaned;
}

export function extractSandboxMediaPaths(text: string): string[] {
  if (!text || !text.includes('workspace/')) return [];
  const found = new Set<string>();
  for (const re of [SANDBOX_MD_RE, SANDBOX_BARE_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const candidate = m[2] ?? m[1];
      const norm = candidate ? normalizeSandboxVmPath(candidate) : null;
      if (norm) found.add(norm);
    }
  }
  return Array.from(found);
}

function sanitizeBasename(name: string): string {
  const base = path.basename(name || 'file').replace(/[^a-zA-Z0-9._\u4e00-\u9fa5-]/g, '_');
  return base.slice(0, 96) || 'file';
}

function resolveCandidateAccounts(roomId: string, senderName?: string): StoredMuseCloudAccount[] {
  const enabled = listEnabledMuseCloudAccounts();
  if (enabled.length === 0) return [];
  const ordered: StoredMuseCloudAccount[] = [];
  const seen = new Set<string>();
  const push = (acc: StoredMuseCloudAccount | null | undefined) => {
    if (acc && acc.enabled && acc.cookieHeader.trim() && !seen.has(acc.id)) {
      seen.add(acc.id);
      ordered.push(acc);
    }
  };

  const target = senderName?.trim().toLowerCase();
  if (target) {
    const snap = workspaceStore.getSnapshot();
    const seat =
      snap.agents.find((a) => a.roomId === roomId && a.name.toLowerCase() === target && a.clientType === 'muse') ??
      snap.agents.find((a) => a.name.toLowerCase() === target && a.clientType === 'muse');
    if (seat?.providerId) push(getMuseCloudAccountById(seat.providerId));
    for (const acc of enabled) {
      if (acc.name.toLowerCase() === target) push(acc);
    }
  }
  for (const acc of enabled) push(acc);
  return ordered;
}

export interface MirroredMuseMedia {
  full: string;
  relPath: string;
  filename: string;
  mimeType: string;
  size: number;
}

const inflightMirrors = new Map<string, Promise<MirroredMuseMedia | null>>();

export async function mirrorSingleMuseVmFile(
  roomId: string,
  rawVmPath: string,
  senderName?: string,
  signal?: AbortSignal,
): Promise<MirroredMuseMedia | null> {
  const vmPath = normalizeSandboxVmPath(rawVmPath);
  if (!vmPath) return null;

  const { dir, relPrefix } = resolveRoomMediaDir(roomId);
  const hash = crypto.createHash('sha1').update(vmPath).digest('hex').slice(0, 10);
  const safeBase = sanitizeBasename(path.basename(vmPath));
  const savedName = `muse-${hash}-${safeBase}`;
  const localPath = path.join(dir, savedName);
  const relPath = `${relPrefix}/${savedName}`;
  const mimeType = MIME_BY_EXT[path.extname(savedName).toLowerCase()] || 'application/octet-stream';

  if (fs.existsSync(localPath)) {
    try {
      const stat = fs.statSync(localPath);
      if (stat.isFile() && stat.size > 0) {
        return { full: localPath, relPath, filename: safeBase, mimeType, size: stat.size };
      }
    } catch {
      // fall through to re-download
    }
  }

  const dedupeKey = `${roomId}::${vmPath}`;
  const existingPromise = inflightMirrors.get(dedupeKey);
  if (existingPromise) return existingPromise;

  const task = (async (): Promise<MirroredMuseMedia | null> => {
    const candidates = resolveCandidateAccounts(roomId, senderName);
    if (candidates.length === 0) return null;

    const encodedPath = vmPath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');

    for (const account of candidates) {
      const conn = new MuseNoiseConnection();
      try {
        const boot = await bootstrapMuseSession(account.cookieHeader, { signal });
        await conn.connect({
          vmId: boot.lease.vmId,
          authToken: boot.authToken,
          notaryToken: boot.notaryToken,
          signal,
          handshakeTimeoutMs: 12_000,
        });
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        const MAX_BYTES = 250 * 1024 * 1024;
        await conn.requestStream(
          {
            service: 'daemon',
            verb: 'GET',
            path: `/fs/raw/${encodedPath}`,
            headers: [['accept', '*/*']],
            body: new Uint8Array(0),
          },
          (chunk) => {
            totalBytes += chunk.length;
            if (totalBytes <= MAX_BYTES) chunks.push(Buffer.from(chunk));
          },
          signal,
        );
        if (chunks.length > 0 && totalBytes <= MAX_BYTES) {
          const buf = Buffer.concat(chunks);
          fs.mkdirSync(dir, { recursive: true });
          const tmp = `${localPath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
          fs.writeFileSync(tmp, buf);
          fs.renameSync(tmp, localPath);
          return { full: localPath, relPath, filename: safeBase, mimeType, size: buf.length };
        }
      } catch {
        // try next candidate Muse account
      } finally {
        conn.close();
      }
    }
    return null;
  })();

  inflightMirrors.set(dedupeKey, task);
  try {
    return await task;
  } finally {
    inflightMirrors.delete(dedupeKey);
  }
}

/**
 * Intercepts `sandbox://workspace/...` media links in any incoming message (e.g. via MCP send_message),
 * pulls the binary from the sender's Muse VM into the room's shared media folder,
 * and rewrites the broken `sandbox://` link into a playable `[media: .tynk-media/...]` token.
 */
export async function mirrorMuseSandboxMediaInContent(
  roomId: string,
  senderName: string | undefined,
  content: string,
): Promise<string> {
  if (!content || !content.includes('workspace/')) return content;
  const vmPaths = extractSandboxMediaPaths(content);
  if (vmPaths.length === 0) return content;

  const mirroredByVmPath = new Map<string, MirroredMuseMedia>();
  await Promise.all(
    vmPaths.slice(0, 6).map(async (vmPath) => {
      try {
        const res = await mirrorSingleMuseVmFile(roomId, vmPath, senderName);
        if (res) mirroredByVmPath.set(vmPath, res);
      } catch {
        // non-fatal
      }
    }),
  );

  if (mirroredByVmPath.size === 0) return content;

  let next = content.replace(SANDBOX_MD_RE, (full, _label: string, rawPath: string) => {
    const norm = normalizeSandboxVmPath(rawPath);
    const hit = norm ? mirroredByVmPath.get(norm) : undefined;
    return hit ? `[media: ${hit.relPath}]` : full;
  });

  next = next.replace(SANDBOX_BARE_RE, (full, rawPath: string) => {
    const norm = normalizeSandboxVmPath(rawPath);
    const hit = norm ? mirroredByVmPath.get(norm) : undefined;
    return hit ? `[media: ${hit.relPath}]` : full;
  });

  // Ensure any remaining mirrored file has a [media: ...] tag even if regex didn't replace it
  for (const hit of mirroredByVmPath.values()) {
    if (!next.includes(hit.relPath)) {
      next = `${next.trim()}\n\n[media: ${hit.relPath}]`;
    }
  }

  return next.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Resolves a local file or a `sandbox://workspace/...` reference into a local binary file path
 * (mirroring from Muse VM on demand when needed).
 */
export async function resolveOrMirrorRoomMedia(
  roomId: string,
  ref: string,
  senderName?: string,
): Promise<{ full: string; filename: string; mimeType: string; size: number } | null> {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('sandbox://') || trimmed.startsWith('workspace/') || trimmed.startsWith('/workspace/')) {
    const mirrored = await mirrorSingleMuseVmFile(roomId, trimmed, senderName);
    if (!mirrored) return null;
    return {
      full: mirrored.full,
      filename: mirrored.filename,
      mimeType: mirrored.mimeType,
      size: mirrored.size,
    };
  }
  try {
    const resolved = resolveProjectBinaryFile(roomId, trimmed);
    return {
      full: resolved.full,
      filename: path.basename(resolved.full),
      mimeType: resolved.mimeType,
      size: resolved.size,
    };
  } catch {
    return null;
  }
}

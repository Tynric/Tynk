import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from './data-dir.js';
import type { ChatMessage, Room } from './types.js';

const retention = 7 * 24 * 60 * 60 * 1000;
export const trashFile = resolveDataPath('message-trash.json');

function resolveTrashFile(dataDir?: string) {
  return dataDir
    ? path.join(dataDir, 'message-trash.json')
    : resolveDataPath('message-trash.json');
}

type Batch = {
  id: string;
  roomId: string;
  roomCreatedAt: number;
  movedAt: number;
  messages: ChatMessage[];
};

const cleanups = new Map<string, NodeJS.Timeout>();
function scheduleCleanup(file: string, batches: Batch[], dataDir?: string) {
  clearTimeout(cleanups.get(file));
  if (!batches.length) {
    cleanups.delete(file);
    return;
  }
  const next = batches.reduce((t, b) => Math.min(t, b.movedAt + retention), Infinity);
  const timer = setTimeout(
    () => sweepMessageTrash(dataDir),
    Math.max(1, Math.min(retention, next - Date.now())),
  ).unref();
  cleanups.set(file, timer);
}

// Keep this file separate from workspace snapshots, exports and shared files.
// A failed write must never remove the only copy of a conversation.
function write(batches: Batch[], dataDir?: string) {
  const file = resolveTrashFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(batches), { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
    scheduleCleanup(file, batches, dataDir);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function read(dataDir?: string): Batch[] {
  const file = resolveTrashFile(dataDir);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!stat.isFile()) throw Error('Invalid message trash file');
  if (stat.mode & 0o077) fs.chmodSync(file, 0o600);
  const batches: Batch[] = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(batches) || batches.some((b) =>
    typeof b?.id !== 'string' || typeof b.roomId !== 'string' ||
    !Number.isSafeInteger(b.roomCreatedAt) || !Number.isSafeInteger(b.movedAt) || !Array.isArray(b.messages) ||
    b.messages.some((m) => !m || m.roomId !== b.roomId || m.whisperTo || typeof m.content !== 'string' ||
      typeof m.id !== 'string' || !Number.isSafeInteger(m.seq) || !Number.isSafeInteger(m.createdAt))
  )) throw Error('Invalid message trash data');
  const now = Date.now();
  const valid = batches.filter((b) => b.movedAt + retention > now);
  if (valid.length !== batches.length) write(valid, dataDir);
  else scheduleCleanup(file, valid, dataDir);
  return valid;
}

export function sweepMessageTrash(dataDir?: string) {
  const file = resolveTrashFile(dataDir);
  try {
    read(dataDir);
  } catch {
    // A damaged trash file must not prevent opening other projects.
    console.error('[trash] Could not clean up expired messages');
    clearTimeout(cleanups.get(file));
    cleanups.set(file, setTimeout(() => sweepMessageTrash(dataDir), 60_000).unref());
  }
}

export function trashSummaries(rooms: ReadonlyMap<string, Room>, dataDir?: string) {
  return read(dataDir).filter((b) => rooms.get(b.roomId)?.createdAt === b.roomCreatedAt)
    .map(({ id, roomId, movedAt, messages }) => ({
      id, roomId, movedAt, expiresAt: movedAt + retention, count: messages.length,
    }));
}

export function moveToTrash(room: Room, messages: ChatMessage[], dataDir?: string) {
  const batch = { id: randomUUID(), roomId: room.id, roomCreatedAt: room.createdAt, movedAt: Date.now(), messages };
  write([batch, ...read(dataDir)], dataDir);
  return batch.id;
}

export function removeRoomTrash(roomId: string, dataDir?: string) {
  const batches = read(dataDir);
  const keep = batches.filter((b) => b.roomId !== roomId);
  if (keep.length !== batches.length) write(keep, dataDir);
}

export function removeTrashBatch(id: string, restore?: (batch: Batch) => number, dataDir?: string) {
  const batches = read(dataDir);
  const found = batches.find((b) => b.id === id);
  if (!found) return undefined;
  const restoredCount = restore?.(found);
  write(batches.filter((b) => b.id !== id), dataDir);
  return { restoredCount };
}

import type { Hono } from 'hono';
import { z } from 'zod';
import { desktopOnly } from './commands.js';
import { closeCodexRoomSessions } from './codex-session.js';
import { removeTrashBatch } from './message-trash.js';
import { HistoryChangedError, workspaceStore, type WorkspaceStore } from './store.js';

const action = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }).strict(),
  z.object({
    op: z.literal('move'),
    roomId: z.string().min(1),
    expectedSeq: z.number().int().nonnegative(),
    expectedCount: z.number().int().positive(),
  }).strict(),
  z.object({ op: z.literal('restore'), id: z.string().uuid() }).strict(),
  z.object({ op: z.literal('delete'), id: z.string().uuid() }).strict(),
]);

export function registerMessageTrash(app: Hono, store: WorkspaceStore = workspaceStore) {
  app.post('/api/message-trash', async (c) => {
    if (!desktopOnly(c)) return c.json({ error: 'Desktop only' }, 403);
    if (c.req.header('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
      return c.json({ error: 'JSON required' }, 415);
    const parsed = action.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: 'Invalid trash action' }, 400);
    const data = parsed.data;
    try {
      if (data.op === 'list') return c.json({ items: store.listMessageTrash() });
      if (data.op === 'move') {
        if (!store.getRoom(data.roomId)) return c.json({ error: 'Project unavailable' }, 404);
        const result = store.clearRoomMessages(data.roomId, 'trash', data.expectedSeq, data.expectedCount);
        if (result.clearedCount) closeCodexRoomSessions(data.roomId);
        return c.json(result);
      }
      const result = data.op === 'restore' ? store.restoreMessageTrash(data.id) : removeTrashBatch(data.id);
      if (!result) return c.json({ error: 'Trash item unavailable' }, 404);
      return c.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof HistoryChangedError) return c.json({ error: 'Chat changed' }, 409);
      return c.json({ error: 'Could not update message trash' }, 500);
    }
  });
}

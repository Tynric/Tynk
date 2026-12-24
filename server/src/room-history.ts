import { incompleteCommand } from './cloud-command.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { workspaceStore } from './store.js';
import type { AgentSeat, ChatMessage, Room } from './types.js';

export const historyActionSchema = z
  .object({
    action: z.literal('history'),
    seq: z.number().int().positive().optional(),
    beforeSeq: z.number().int().positive().optional(),
    sinceSeq: z.number().int().nonnegative().optional(),
    query: z.string().trim().min(1).max(120).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict();

export type HistoryQueryParams = Omit<z.infer<typeof historyActionSchema>, 'action'>;

export interface RoomHistoryResult {
  roomId: string;
  totalVisibleMessages: number;
  returned: number;
  hasEarlier: boolean;
  earliestReturnedSeq?: number;
  latestReturnedSeq?: number;
  messages: Array<{
    seq: number;
    senderName: string;
    senderType: ChatMessage['senderType'];
    whisperTo?: string;
    createdAt: number;
    content: string;
    truncated?: boolean;
  }>;
}

/**
 * Privacy-scoped full-history lookup for a single room.
 * Strictly returns only public messages plus private whispers visible to `viewerName`
 * (and if scoped to a specific whisper peer, excludes whispers with unrelated third parties).
 */
export function queryRoomHistory(
  roomId: string,
  viewerName: string,
  params: HistoryQueryParams = {},
  opts?: { whisperPeer?: string },
): RoomHistoryResult {
  const me = viewerName.trim().toLowerCase();
  const peer = opts?.whisperPeer?.trim().toLowerCase();
  const allVisible = workspaceStore
    .listRoomMessages(roomId, { viewerName })
    .filter((m) => {
      if (m.automation) return false;
      if (!m.whisperTo) return true;
      const from = m.senderName.toLowerCase();
      const to = m.whisperTo.toLowerCase();
      const involvesMe = from === me || to === me;
      if (!involvesMe) return false;
      if (peer) {
        return (from === peer && to === me) || (from === me && to === peer);
      }
      return true;
    });

  const totalVisibleMessages = allVisible.length;

  // 1. Exact #seq full-text lookup (never truncated!)
  if (typeof params.seq === 'number') {
    const exact = allVisible.find((m) => m.seq === params.seq);
    if (!exact) {
      return {
        roomId,
        totalVisibleMessages,
        returned: 0,
        hasEarlier: false,
        messages: [],
      };
    }
    return {
      roomId,
      totalVisibleMessages,
      returned: 1,
      hasEarlier: allVisible.some((m) => m.seq < exact.seq),
      earliestReturnedSeq: exact.seq,
      latestReturnedSeq: exact.seq,
      messages: [
        {
          seq: exact.seq,
          senderName: exact.senderName,
          senderType: exact.senderType,
          whisperTo: exact.whisperTo,
          createdAt: exact.createdAt,
          content: exact.content,
        },
      ],
    };
  }

  let filtered = allVisible;
  if (typeof params.beforeSeq === 'number') {
    filtered = filtered.filter((m) => m.seq < params.beforeSeq!);
  }
  if (typeof params.sinceSeq === 'number') {
    filtered = filtered.filter((m) => m.seq > params.sinceSeq!);
  }
  if (params.query) {
    const q = params.query.toLowerCase();
    filtered = filtered.filter(
      (m) => m.content.toLowerCase().includes(q) || m.senderName.toLowerCase().includes(q),
    );
  }

  const limit = Math.min(50, Math.max(1, params.limit ?? (params.query ? 20 : 25)));
  const sliced = filtered.slice(-limit);
  const earliest = sliced[0]?.seq;
  const latest = sliced[sliced.length - 1]?.seq;
  const hasEarlier = earliest !== undefined && filtered.some((m) => m.seq < earliest);

  // Keep total payload compact when listing many messages, while letting exact `seq` return 100% full text.
  const perMsgCap = sliced.length <= 5 ? 12000 : 1800;
  return {
    roomId,
    totalVisibleMessages,
    returned: sliced.length,
    hasEarlier,
    earliestReturnedSeq: earliest,
    latestReturnedSeq: latest,
    messages: sliced.map((m) => {
      const truncated = m.content.length > perMsgCap;
      return {
        seq: m.seq,
        senderName: m.senderName,
        senderType: m.senderType,
        whisperTo: m.whisperTo,
        createdAt: m.createdAt,
        content: truncated ? `${m.content.slice(0, perMsgCap)}…（共 ${m.content.length} 字，可用 seq:${m.seq} 取全文）` : m.content,
        ...(truncated ? { truncated: true } : {}),
      };
    }),
  };
}

/**
 * Lightweight read-only room history lookup loop for cloud agents (Muse / API models)
 * when `room.cloudWork` is OFF, so they can still proactively inspect earlier messages,
 * search keywords, or fetch full untruncated messages on demand without local disk access.
 */
export async function runReadOnlyHistoryLoop(ctx: {
  room: Room;
  agent: AgentSeat;
  trigger: ChatMessage;
  prompt: string;
  ask: (input: string, turn: number, working: boolean) => Promise<string>;
  progress: (statusText: string) => void;
}): Promise<string> {
  const nonce = randomUUID().slice(0, 8);
  const prefix = `TYNK-HIST-${nonce} `;
  const hint = [
    `[按需查完整群聊] 普通回复直接输出。如果你需要查看更早的群聊记录、搜索关键词或读取某条完整全文，请单独回复一行（无代码围栏）：`,
    `${prefix}{"action":"history","beforeSeq":70,"limit":25}（向前翻页，支持 sinceSeq / query:"关键词" / seq:消息编号查全文）`,
  ].join('\n');

  const start = `${ctx.prompt}\n${hint}`;
  let history = '';
  const whisperPeer = ctx.trigger.whisperTo ? ctx.trigger.senderName : undefined;

  for (let turn = 0; turn < 4; turn++) {
    const reply = (await ctx.ask(start + history, turn, true)).trim();
    if (incompleteCommand(reply)) throw Error("群聊历史指令不完整，未执行");
    if (!reply.startsWith(prefix)) {
      return reply;
    }
    let output: unknown;
    try {
      const raw = JSON.parse(reply.slice(prefix.length));
      const parsed = historyActionSchema.safeParse(raw);
      if (!parsed.success) {
        output = { error: 'history 参数无效，支持 seq / beforeSeq / sinceSeq / query / limit' };
      } else {
        const { action: _action, ...params } = parsed.data;
        ctx.progress(
          params.query
            ? `正在检索群聊历史「${params.query}」…`
            : params.seq
              ? `正在读取消息 #${params.seq} 全文…`
              : '正在翻阅更早的群聊记录…',
        );
        output = queryRoomHistory(ctx.room.id, ctx.agent.name, params, { whisperPeer });
      }
    } catch {
      output = { error: 'history JSON 解析失败' };
    }
    history = `${history}\n历史查询结果：${JSON.stringify(output).slice(0, 20000)}`.slice(-32000);
  }

  return (await ctx.ask(`${start}${history}\n已达本次历史查询上限，请直接给出最终回复。`, 4, false)).trim();
}

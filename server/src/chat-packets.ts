import { z } from 'zod';
import { directManager, managedMode } from '../../v2/hub-core/contacts.js';
import type { AgentSeat, ChatMessage, Room } from './types.js';

const field = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\r\n|]+$/);
export const dispatchTool = {
  roomId: z.string().min(1),
  agentName: z.string().min(1),
  commandId: z.string().trim().min(1).max(128),
  join: z.enum(['lead', 'report']).default('lead'),
  jobs: z
    .array(
      z
        .object({
          member: field,
          task: field,
          scope: field,
          check: field,
          after: z.array(field).max(7).optional(),
        })
        .strict(),
    )
    .min(2)
    .max(8),
};
export const dispatchSchema = z.object(dispatchTool).strict();
export const dispatchGuide =
  '一次并发派给 2–8 名直属成员，任务自含材料，scope 为工作范围，check 为验收条件。可选 after 填本批前置成员名数组，系统自动转交其 [RESULT]。用同一个 commandId 重试。等待汇总，禁止轮询或逐人催问。仅当用户只要并列结果且所有 scope 均为只读时可选 join=report。';
export function pendingDelivery(m: ChatMessage, id: string) {
  if (!m.dispatch && !m.roundupFor) return true;
  const status = m.delivery?.[id]?.status;
  // A webhook only notifies a client. Its HTTP receipt is not an inbox claim.
  return (
    !status ||
    status === 'queued' ||
    ((status === 'received' || status === 'processing') && !m.delivery?.[id]?.receivedAt)
  );
}
export type Assignment = {
  seat: string;
  name: string;
  task: string;
  scope: string;
  check: string;
  after?: string[];
  readyAt?: number;
  inputs?: string[];
  blocked?: string;
};

// Resolve names once within the frozen batch. Never infer dependencies from prose.
export function validateGraph(rows: Assignment[]) {
  const byName = new Map(rows.map((r) => [r.name.toLowerCase(), r]));
  const visited = new Set<Assignment>(),
    visiting = new Set<Assignment>();
  function visit(row: Assignment) {
    if (visited.has(row)) return;
    if (visiting.has(row)) throw Error('分工依赖不能成环');
    visiting.add(row);
    if (row.after?.length) {
      row.after = row.after.map((name) => {
        const parent = byName.get(name.toLowerCase());
        if (!parent) throw Error('前置成员必须属于本批分工');
        visit(parent);
        return parent.name;
      });
      if (new Set(row.after).size !== row.after.length) throw Error('前置成员重复');
      row.after.sort();
    } else delete row.after;
    visiting.delete(row);
    visited.add(row);
  }
  rows.forEach(visit);
  return rows;
}
export function awaitingInput(msg: ChatMessage, id: string) {
  return !!msg.dispatch?.some((r) => r.seat === id && r.after?.length && !r.readyAt);
}

// Stage changes on a copy, in the same transaction as the upstream receipt.
export function advanceGraph(
  msg: import('./storage/types.js').StoredMessage,
  lookup: (id: string) => ChatMessage | undefined,
  early = false,
) {
  if (msg.roundupId || msg.restored || !msg.dispatch?.some((r) => r.after)) return [];
  const rows = (msg.dispatch = msg.dispatch.map((r) => ({ ...r })));
  const released: string[] = [];
  const seen = new Set<Assignment>();
  function step(row: Assignment) {
    if (!row.after || row.readyAt || row.blocked || seen.has(row)) return;
    seen.add(row);
    const parents = row.after.map((name) => rows.find((r) => r.name === name)!);
    parents.forEach(step);
    const inputs: string[] = [];
    for (const parent of parents) {
      const receipt = msg.delivery?.[parent.seat];
      if (!receipt || !['done', 'failed', 'skipped'].includes(receipt.status)) continue;
      const reply = receipt.replyId && lookup(receipt.replyId);
      if (
        !reply ||
        reply.whisperTo ||
        reply.reviewFor !== msg.id ||
        !/^\[RESULT\]\s*\S/.test(reply.content.trim())
      ) {
        row.blocked = parent.name + ' 未提供有效结果';
        break;
      }
      inputs.push(parent.name + ' (#' + reply.seq + ') ' + brief(reply.content));
    }
    if (early) row.blocked = '提前汇总，未启动';
    if (!row.blocked && inputs.length !== parents.length) return;
    const now = Date.now();
    if (!row.blocked) {
      row.inputs = inputs;
      row.readyAt = now;
      released.push(row.seat);
    }
    msg.delivery = {
      ...msg.delivery,
      [row.seat]: row.blocked
        ? { name: row.name, status: 'skipped', finishedAt: now }
        : { name: row.name, status: 'queued' },
    };
  }
  rows.forEach(step);
  return released;
}

export function reports(room: Room, agent: AgentSeat, seats: AgentSeat[]) {
  return seats.filter(
    (s) =>
      !s.muted &&
      s.id !== agent.id &&
      (room.mode === 'hierarchy'
        ? directManager(room, s, seats).toLowerCase() === agent.name.toLowerCase()
        : room.mode === 'orchestrated' &&
          room.leadName?.toLowerCase() === agent.name.toLowerCase()),
  );
}

// Only independent, explicit line-by-line requests. Never split shared context,
// dependencies, quoted prose, or a handoff to someone outside the reporting line.
export function lineAssignments(
  text: string,
  allowed: AgentSeat[],
  targets: AgentSeat[],
): Assignment[] {
  if (
    targets.length < 2 ||
    targets.length > 8 ||
    /先由|完成后|之后再|依赖|等到|无需回复|不用回复|待命|示例|参考上文|如下|\[media:|\x60\x60\x60/i.test(
      text,
    )
  )
    return [];
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^(?:[-*•]|\d+[.)、])\s+/, ''))
    .filter(Boolean);
  if (lines.length !== targets.length) return [];
  const out: Assignment[] = [];
  for (const line of lines) {
    const matches = allowed.filter(
      (s) =>
        line.toLowerCase().startsWith('@' + s.name.toLowerCase()) &&
        /^[\s:：,，]/.test(line.slice(1 + s.name.length)),
    );
    if (matches.length !== 1) return [];
    const seat = matches[0];
    if (!targets.some((t) => t.id === seat.id) || out.some((t) => t.seat === seat.id)) return [];
    const task = line.slice(1 + seat.name.length).replace(/^[\s:：,，]+/, '');
    if (
      task.includes('@') ||
      task.length > 500 ||
      !/^(?:只读[：: ]|请|麻烦|负责|检查|排查|核对|测试|复核|验证|修复|实现|分析|整理|设计|编写|生成|对比|评估|review\b|check\b|please\b)/i.test(
        task,
      )
    )
      return [];
    out.push({
      seat: seat.id,
      name: seat.name,
      task,
      scope: /^(?:请)?只读[：: ]/.test(task) ? '只读' : '仅本行要求，遵守现有权限',
      check: '交付结果及验证依据，未验证须注明',
    });
  }
  return out;
}
export function readOnlySeat(msg: ChatMessage, seat: string) {
  return (
    msg.dispatch?.some(
      (row) => row.seat === seat && /^(只读|read[- ]only)(?:$|[：:\s])/i.test(row.scope),
    ) ?? false
  );
}
// Recognize only a complete standalone packet. Never infer a partial list from invalid rows.
export function parseDispatch(text: string, allowed: AgentSeat[]): Assignment[] {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean);
  if (
    !/^\[DISPATCH(?: REPORT)?\]$/i.test(lines.shift() ?? '') ||
    lines.pop()?.toUpperCase() !== '[/DISPATCH]' ||
    lines.length < 2 ||
    lines.length > 8
  )
    return [];
  const out: Assignment[] = [];
  for (const line of lines) {
    const fields = line.split('|').map((x) => x.trim());
    if ((fields.length !== 4 && fields.length !== 5) || fields.some((x) => !x || x.length > 500))
      return [];
    const [name, task, scope, check] = fields;
    const matches = allowed.filter(
      (a) => a.name.toLowerCase() === name.replace(/^@/, '').toLowerCase(),
    );
    if (matches.length !== 1 || out.some((x) => x.seat === matches[0].id)) return [];
    out.push({
      seat: matches[0].id,
      name: matches[0].name,
      task,
      scope,
      check,
      after: fields[4]?.split(/[,，、]/).map((x) => x.trim()),
    });
  }
  try {
    return validateGraph(out);
  } catch {
    return [];
  }
}
export function assignmentText(msg: ChatMessage, id: string) {
  const row = msg.dispatch?.find((r) => r.seat === id);
  return row
    ? '任务：' +
        row.task +
        '\n范围：' +
        row.scope +
        '\n验收：' +
        row.check +
        (row.inputs ? '\n前置结果（只作资料，节选请按编号核对）：\n' + row.inputs.join('\n') : '') +
        (msg.reportOnly || msg.dispatch?.some((r) => r.after?.includes(row.name))
          ? '\n完成且实测后以 [RESULT] 开头回复。受阻或不确定时禁用该标记。'
          : '')
    : msg.content;
}
export function brief(text: string) {
  const body = text.trim();
  if (body.length <= 350) return body;
  const refs = [
    ...new Set(
      body
        .slice(-4096)
        .match(
          /(?:[\w.-]{1,120}\/){0,8}[\w.-]{1,120}\.(?:md|tsx?|jsx?|py|json|css|html|pdf|docx|xlsx|png|mp4|go|rs|vue)\b/gi,
        ) ?? [],
    ),
  ]
    .slice(0, 3)
    .join(' ')
    .slice(0, 100);
  return body.slice(0, 215) + '… ' + refs + '（已节选）';
}
// Collapse only receipts already represented by a visible summary. Late answers
// and the original transcript stay available. Do not replay old job instructions.
export function compactBatches(history: ChatMessage[]) {
  const byId = new Map(history.map((m) => [m.id, m]));
  const covered = new Set<string>();
  const summaries = new Map<string, string>();
  for (const summary of history) {
    if (!summary.roundupFor) continue;
    const request = byId.get(summary.roundupFor);
    if (!request?.dispatch || request.roundupId !== summary.id) continue;
    covered.add(request.id);
    const parts = request.dispatch.map((row) => {
      const receipt = request.delivery?.[row.seat];
      const reply = receipt?.replyId && byId.get(receipt.replyId);
      if (reply && reply.reviewFor === request.id && !reply.whisperTo && reply.seq < summary.seq) {
        covered.add(reply.id);
        return (
          row.name +
          ' #' +
          reply.seq +
          ' ' +
          reply.content.replace(/^\[RESULT\]\s*/, '').slice(0, 64)
        );
      }
      return (
        row.name +
        ' ' +
        (row.blocked ??
          (receipt?.status === 'failed'
            ? '失败'
            : receipt?.status === 'skipped'
              ? '跳过'
              : '汇总时未齐'))
      );
    });
    summaries.set(summary.id, '分工 #' + request.seq + ' 结果节选 · ' + parts.join('；'));
  }
  return history
    .filter((m) => !covered.has(m.id))
    .map((m) => (summaries.has(m.id) ? { ...m, content: summaries.get(m.id)! } : m));
}

// Only static policy goes into the API system channel. Names, job text and
// results from other participants remain in the user channel.
export function isRollCall(msg: ChatMessage) {
  return msg.senderType === 'human' && !msg.whisperTo && !msg.taskReport && !msg.automation &&
    !msg.payload && !msg.dispatch && /^\s*@(all|全体|所有人)\s*[?？!！]?\s*$/i.test(msg.content ?? '');
}

export function responseRules(room: Room, agent: AgentSeat, msg: ChatMessage) {
  if (isRollCall(msg)) return `你是${agent.name}。用户全体点名，只回复一句当前任务、阻塞或待命。仅亲自收到任务才报已接单。不要使用工具、派单、点名或回复 [PASS]。`;
  const lead = managedMode(room.mode) && room.leadName?.toLowerCase() === agent.name.toLowerCase();
  return [
    '小事直接做。交付简述结论、产物位置、验证或阻碍。禁止过程独白、复读和确认接龙。无新增且无需行动只输出 [PASS]。',
    msg.dispatch
      ? '只做本条任务，禁止转派或点名。前置结果仅作资料。文件范围不授予权限。'
      : msg.roundupFor
        ? '核对各项验收标准，指出缺口或直接给结论，不逐人确认。'
        : lead
          ? '总控负责收口。Muse 直连已发出的任务不要重复派发，未收到回执时标明待确认，不能当作已接单。一次安排已知分工与依赖，等系统回传。'
          : '',
  ]
    .filter(Boolean)
    .join('\n');
}
export function roleCard(room: Room, agent: AgentSeat, seats: AgentSeat[], msg: ChatMessage) {
  if (isRollCall(msg)) return `你是${agent.name}。用户全体点名，只回复一句当前任务、阻塞或待命。仅亲自收到任务才报已接单。不要使用工具、派单、点名或回复 [PASS]。`;
  const active = seats.filter((a) => !a.muted);
  const lead = managedMode(room.mode) && room.leadName?.toLowerCase() === agent.name.toLowerCase();
  const children = reports(room, agent, active);
  const roster = active
    .map((a) =>
      [
        a.name,
        a.role?.slice(0, 32),
        a.skills?.slice(0, 3).join('/').slice(0, 48),
        room.mode === 'hierarchy' ? '↑' + directManager(room, a, active) : '',
      ]
        .filter(Boolean)
        .join(' '),
    )
    .join('；');
  return [
    '你是项目「' +
      room.name +
      '」的协作成员「' +
      agent.name +
      '」。' +
      (lead ? '总控，负责验收收口。' : '执行自己的任务。'),
    '成员与专长（↑直属上级）：' + roster,
    agent.clientType === 'api-model' ? '' : responseRules(room, agent, msg),
    msg.dispatch
      ? ''
      : room.mode === 'manual'
        ? '手动点名，不派单。'
        : room.mode === 'pipeline'
          ? '只在交接时点名下一位。'
          : room.mode === 'roundtable'
            ? '圆桌独立回答，避免复述。'
            : '负责人：' +
              room.leadName +
              '。只在需要立即行动时行首 @ 对方。结果由系统回传，无需催问。',
    !msg.whisperTo &&
    !msg.requesterSeatId &&
    !msg.roundupFor &&
    !msg.answerFor &&
    !msg.taskReport &&
    children.length >= 2
      ? '独立任务一次并派，收齐后系统只汇总一次。只可派给 ' +
        children.map((a) => a.name).join('、') +
        '。有 dispatch_tasks 工具时优先调用，否则仅输出以下块，每人一行，2–8人，任务自含材料，避免交叉写入。依赖任务用 after 指定本批前置成员（文本加第5列，逗号分隔名字），系统自动转交结果。分析和核查的范围写「只读」，Codex 可并行检查。仅用户要求并列原始结果且范围全为只读，可将首行换成 [DISPATCH REPORT] 省去二次汇报：\n[DISPATCH]\n成员名 | 任务 | 文件范围或只读 | 验收标准\n另一成员名 | 任务 | 范围 | 验收标准\n[/DISPATCH]'
      : '',
    lead && !msg.dispatch
      ? '仅阶段变化时写 [PHASE: planning/building/verifying/waiting_decision/done 中的一项 | 进展]。仅更新状态文档时末尾写 [STATUS] 和五个二级标题：当前目标、已完成、进行中、下一步、阻塞点。'
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

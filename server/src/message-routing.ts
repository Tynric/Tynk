import { isRollCall, awaitingInput, lineAssignments, parseDispatch, reports } from './chat-packets.js';
import { defaultContacts, directManager, managedMode } from '../../v2/hub-core/contacts.js';
import type { AgentSeat, ChatMessage, Room } from './types.js';

/**
 * Detects an explicit silent-skip token from an agent (`[PASS]`, `PASS`, `[SILENT]`, etc.).
 * When returned by an agent with no deliverables, the runner swallows it without posting noise.
 */
export function isSilentPassReply(raw: string): boolean {
  const cleaned = raw
    .trim()
    .replace(/^`+|`+$/g, '')
    .replace(/^[\s\-—–·*]+|[\s.。!！,，;；\-—–·*]+$/g, '')
    .trim();
  if (!cleaned) return false;
  return /^(?:\[?(?:PASS|SILENT|NOOP|SKIP|NO_REPLY)\]?|无需回复|暂不回复|静默跳过)$/i.test(cleaned);
}

const IMPERATIVE_ACTION_RE =
  /[?？]|请[^。！？\n]{0,14}(?:检查|验收|执行|修改|修复|排查|核对|接手|开始|处理|生成|编写|查看|测试|发送|转发|发我|发给|确认|补发|实测)|麻烦|派给|指派|现在执行|开始干|帮我(?:复核|验收|检查|看|处理|查|做)|接手|已完成|已修复|已写入|已提交|自测通过|复测通过|发现.{0,12}(?:问题|bug|错误|失败|异常)/i;

const DIRECT_COMMAND_LINE_RE =
  /(?:请|麻烦|帮我|现在|开始|接手|检查|验收|复核|发我|发给|转发|执行|修改|修复|处理|生成|实测|查一下|看看|测一下|补发|写一下|\?$|？$)/i;

const PASSIVE_MENTION_PREFIX_RE =
  /(?:由|等|给|和|跟|与|让|把[^，。！？\n]{0,10}给|汇总给|交由|交给|之前|刚才|同|如|按|靠|找|像|从|向)\s*$/;

const PASSIVE_MENTION_SUFFIX_RE =
  /^\s*(?:那边|这边|本地|手里|工作区|说的一致|说的|刚发|发过|已生成|生成完|在生成|生成中|待命|负责|做第|不做|不接|的额度|的链接|的公开通道|的通道|那条|那版|看脸|验收后|也看不到|看不到|收不到)/;

function isWaitingOnHumanMessage(rawWithoutTags: string, seats: AgentSeat[]): boolean {
  const seatNames = new Set(seats.map((s) => s.name.toLowerCase()));
  const hasHumanWaitSignal =
    /(?:等(?:待)?\s*(?:@[^\s，。！？、:：]+|老板|用户|你)\s*(?:选|点|发|拍板|确认|回复|修好|喊一声|决定|授权|三选一|二选一)|三选一|二选一|点(?:一下)?授权卡|选\s*A\s*[/／或]\s*B|你选一个就行|等你(?:修好|喊一声|拍板|决定|确认)|先停(?:在这里|一下|下待命)|停下待命|我们先停|按.{0,12}说的停一下|\[\[hatch_widget:)/i.test(
      rawWithoutTags,
    );
  if (!hasHumanWaitSignal) return false;

  // If the agent ALSO wrote a direct imperative line addressed to a teammate (e.g. "@康康 把下载链接发我"),
  // let that explicit teammate dispatch through rather than suppressing the whole message.
  const lines = rawWithoutTags
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const m = /^@([\w\u4e00-\u9fa5.-]+)/.exec(line);
    if (!m) continue;
    const mentionName = m[1].toLowerCase();
    if (!seatNames.has(mentionName)) continue;
    const rest = line.slice(m[0].length).trim();
    if (
      DIRECT_COMMAND_LINE_RE.test(rest) &&
      !/^(?:你先停|先按|别重复|不重复|不用补发|不需要补发|继续待命)/.test(rest)
    ) {
      return false;
    }
  }
  return true;
}

function isPureAckAgentMessage(msg: ChatMessage, seats: AgentSeat[]): boolean {
  if (msg.senderType !== 'agent') return false;
  if (msg.payload) return false;
  if (isSilentPassReply(msg.content)) return true;

  const rawWithoutTags = msg.content.replace(/\[(DECISION|STATUS|RESULT|TODO|PHASE:[^\]]+)\]/gi, '').trim();

  // Explicit human-wait / pause-standby messages must NOT keep pinging teammates in a loop.
  if (isWaitingOnHumanMessage(rawWithoutTags, seats)) {
    return true;
  }

  // Standby / status-alignment recap that opens with confirmation and has no direct teammate dispatch.
  const opensWithStandby =
    /^(?:收到|好的|好|明白|确认|对齐确认|状态确认|状态对齐)[，,。：:\s]*(?:我这边|我先|就按|状态不变|继续待命|先停|停在这里|停下待命|不重复|状态都存好了|状态和你记的一致)/.test(
      rawWithoutTags,
    );
  if (opensWithStandby) {
    const seatNames = new Set(seats.map((s) => s.name.toLowerCase()));
    const hasDirectTeammateOrder = rawWithoutTags
      .split(/\n+/)
      .map((l) => l.trim())
      .some((line) => {
        const m = /^@([\w\u4e00-\u9fa5.-]+)/.exec(line);
        if (!m || !seatNames.has(m[1].toLowerCase())) return false;
        const rest = line.slice(m[0].length).trim();
        return (
          DIRECT_COMMAND_LINE_RE.test(rest) &&
          !/^(?:你先停|先按|别重复|不重复|不用补发|继续待命|你这边|刚发|第二条.*生成完了|生成中)/.test(rest)
        );
      });
    if (!hasDirectTeammateOrder && !/\[media:/i.test(rawWithoutTags)) {
      return true;
    }
  }

  if (/https?:\/\//i.test(msg.content) || /`[^`]+\.[a-z0-9]{1,5}`/i.test(msg.content)) return false;

  let content = rawWithoutTags.toLowerCase();
  for (const seat of [...seats].sort((a, b) => b.name.length - a.name.length)) {
    content = content.replaceAll('@' + seat.name.toLowerCase(), '');
  }
  const stripped = content.replace(/[\s，。！？、,.!?:：；;（）()「」【】\-—~…·#]/g, '').trim();
  if (!stripped) return true;

  // Explicit active handoff, question, or deliverable reports must still wake targets.
  if (IMPERATIVE_ACTION_RE.test(rawWithoutTags)) return false;

  // Closing / standby / "no reply needed" messages must never ping-pong wake another agent.
  const isStandbyOrNoReply =
    /(?:无需再回|不用再回|不需要再回|不再回确认|避免重复确认|有新派活再|有新任务再|本轮不派单|本轮不再重发|继续待命|省电待命|你这单已收口|状态不变.{0,24}(?:不派单|等老板|等用户|等待老板)|维持现状.{0,24}(?:不动|不部署|等老板)|停下待命|状态都存好了)/.test(
      rawWithoutTags,
    );
  if (isStandbyOrNoReply && rawWithoutTags.length <= 360) {
    return true;
  }

  if (msg.tags?.some((t) => t === 'DECISION' || t === 'TODO')) return false;
  if (stripped.length > 48) return false;
  return /^(?:收到|明白|好的|好|了解|同意|确认|记下了|知悉|待命|暂停|静默|不动代码|等待通知|等待恢复|ok|ack|roger|gotit)+$/i.test(
    stripped,
  );
}

// Only the author's own prose can address teammates. Preserve the displayed text.
export function routingText(text: string) {
  return text
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*\r?$|(?![\s\S]))/gm, '')
    .replace(/^\s*>.*$/gm, '')
    .replace(/`[^`\n]*`/g, '')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '');
}

function routingCopy(msg: ChatMessage) {
  const content = routingText(msg.content);
  if (content === msg.content) return msg;
  const names = (s: string) =>
    new Set(Array.from(s.matchAll(/@([\w\u4e00-\u9fa5.-]+)/g), (m) => m[1].toLowerCase()));
  const all = names(msg.content),
    live = names(content);
  return {
    ...msg,
    content,
    mentions: msg.mentions.filter((n) => !all.has(n.toLowerCase()) || live.has(n.toLowerCase())),
  };
}

function namedRequests(msg: ChatMessage, candidates: AgentSeat[]) {
  const lines = msg.content.split('\n').map((line) =>
    line
      .trim()
      .replace(/^[-*>\d.)、\s]+/, '')
      .replace(/^(?:收到|好的|明白)[，,、\s]+/, '')
      .replace(/^\*{1,2}/, '')
      .toLowerCase(),
  );
  return candidates.filter((seat) =>
    lines.some((line) => {
      const name = seat.name.toLowerCase();
      if (!line.startsWith(name)) return false;
      const tail = line.slice(name.length).replace(/^\*{1,2}/, '');
      return /^[\s，,：:、]/.test(tail) && /请|麻烦|^\W*(?:接手|负责|复核|验收)一下|\bplease\b/.test(tail);
    }),
  );
}

// An explicitly addressed question creates a return address, never a standing subscription.
export function linkAgentExchange(
  room: Room,
  msg: ChatMessage,
  author: AgentSeat | undefined,
  original: ChatMessage | undefined,
  seats: AgentSeat[],
  targets: AgentSeat[],
) {
  if (original && isRollCall(original)) return [];
  if (
    !author ||
    msg.senderType !== 'agent' ||
    msg.whisperTo ||
    msg.workflowReceipt ||
    room.mode === 'manual' ||
    room.mode === 'pipeline'
  )
    return targets;
  if (original?.dispatch && original.routedSeatIds?.includes(author.id)) {
    if (awaitingInput(original,author.id)) throw Error("前置任务未完成或已跳过");
    if (!original.delivery?.[author.id]?.replyId && !isPureAckAgentMessage(routingCopy(msg),seats))
      msg.reviewFor = original.id;
    return [];
  }
  if (managedMode(room.mode) && (msg.dispatch || /^\s*\[DISPATCH(?: REPORT)?\]/i.test(msg.content))) {
    const rows = msg.dispatch ?? parseDispatch(msg.content,reports(room,author,seats));
    msg.mentions = [];
    if (!rows.length) {
      msg.content = '未派发 · 请检查直属成员、重复行、四列格式、可选第五列前置成员和结束标记。\n'+msg.content;
      return [];
    }
    if (/^\s*\[DISPATCH REPORT\]/i.test(msg.content) && rows.every(r=>r.scope==='只读')) msg.reportOnly=true;
    msg.dispatch = rows;
    msg.requesterSeatId = author.id;
    msg.content = (msg.reportOnly?'并行分工 · 直接汇总 · ':'并行分工 · ')+rows.length+' 人\n'+rows.map(r=>r.name+(r.after?' ← '+r.after.join('、'):'')+' · '+r.task+'（'+r.scope+'）｜验收：'+r.check).join('\n');
    return rows.map(r=>seats.find(a=>a.id===r.seat)!);
  }
  if(managedMode(room.mode) && targets.length>1 && !msg.payload && !original?.requesterSeatId){
    const jobs=lineAssignments(msg.content,reports(room,author,seats),targets)
    if(jobs.length){
      msg.dispatch=jobs
      msg.requesterSeatId=author.id
      return targets
    }
  }
  const prose = routingCopy(msg);
  if (!prose.content.trim() || isPureAckAgentMessage(prose, seats)) return targets;
  const addressed = prose.mentions.length > 0;
  // An explicit handoff in a quoted reply takes priority over the return address.
  if (!addressed && original && namedRequests(prose, targets).length) return targets;
  const noReply = /无需回复|不用回复|不必回复|无需再回|不用再回|继续待命/.test(prose.content);
  if (original?.requesterSeatId && !original.whisperTo && original.routedSeatIds?.includes(author.id)) {
    if (noReply) return [];
    const asker = seats.find((a) => a.id === original.requesterSeatId && !a.muted && a.id !== author.id);
    const returned = original.delivery?.[author.id]?.replyId;
    // Collect independent answers before waking the requester. A direct handoff
    // to another seat still follows the normal routing rules.
    if (original.routedSeatIds.length > 1 && (!addressed ||
        (targets.length === 1 && targets[0].id === original.requesterSeatId))) {
      if (!returned) {
        msg.reviewFor = original.id;
        return [];
      }
      return [];
    }
    if (!addressed) {
      if (!asker || returned) return [];
      msg.answerFor = original.id;
      return [asker];
    }
    if (asker && targets.some((target) => target.id === asker.id)) {
      if (!returned) msg.answerFor = original.id;
      return targets;
    }
  }
  if ((original?.answerFor || original?.roundupFor) && !addressed) return [];
  if (
    targets.length > 0 &&
    addressed &&
    !prose.mentions.some((n) => /^(all|全体|所有人)$/i.test(n)) &&
    /[?？]|请|麻烦|帮我|接手|复核|验收一下|查一下|看看|帮忙|\b(?:please|review|check|can you)\b/i.test(
      prose.content,
    ) &&
    !noReply
  ) {
    msg.requesterSeatId = author.id;
  }
  return targets;
}

function matchMentionedAgents(msg: ChatMessage, roomAgents: AgentSeat[]): AgentSeat[] {
  const contentLower = msg.content.toLowerCase();
  const mentionsLower = msg.mentions.map((m) => m.toLowerCase());

  if (mentionsLower.includes('all') || mentionsLower.includes('所有人') || mentionsLower.includes('全体')) {
    return roomAgents.filter((a) => a.name.toLowerCase() !== msg.senderName.toLowerCase());
  }

  // Consume each @ span once. The stored mentions array can also contain
  // auto-extracted first words (e.g. "Grok" in "@Grok Bot").
  const sorted = [...roomAgents].sort((a, b) => b.name.length - a.name.length);
  const names = new Set(mentionsLower);
  const explicit = new Set<string>();
  const passiveOnly = new Set<string>();
  const isAgentMsg = msg.senderType === 'agent';

  for (const match of contentLower.matchAll(/@([\w\u4e00-\u9fa5.-]+)/g)) {
    const startIdx = match.index ?? 0;
    const text = contentLower.slice(startIdx + 1);
    names.delete(match[1]);
    const found = sorted.find(
      (a) => text.startsWith(a.name.toLowerCase()) && !/[\w-]/.test(text[a.name.length] ?? ''),
    );
    if (!found) continue;
    const foundLower = found.name.toLowerCase();

    if (isAgentMsg) {
      const beforeChunk = msg.content.slice(Math.max(0, startIdx - 24), startIdx);
      const afterChunk = msg.content.slice(
        startIdx + 1 + found.name.length,
        startIdx + 1 + found.name.length + 32,
      );
      const atLineStart = /(?:^|\n)\s*(?:[-*•\d.)、\s]*)?$/.test(beforeChunk);
      const pairedAtStart = /(?:^|\n)\s*@[\w\u4e00-\u9fa5.\- ]+\s*(?:和|与|及|、|,|，)\s*$/.test(beforeChunk);
      const isPassive =
        !atLineStart &&
        !pairedAtStart &&
        (PASSIVE_MENTION_PREFIX_RE.test(beforeChunk) || PASSIVE_MENTION_SUFFIX_RE.test(afterChunk));
      if (isPassive) {
        passiveOnly.add(foundLower);
        continue;
      }
    }
    explicit.add(foundLower);
  }

  return roomAgents.filter((a) => {
    const lower = a.name.toLowerCase();
    if (explicit.has(lower)) return true;
    if (passiveOnly.has(lower)) return false;
    return names.has(lower);
  });
}

export const resolveDirectManager = directManager;

export function resolveMessageTargets(room: Room, msg: ChatMessage, seats: AgentSeat[]): AgentSeat[] {
  if (msg.automation && !msg.automation.execute) return [];
  if (msg.routedSeatIds) {
    const ids = new Set(msg.routedSeatIds);
    return seats.filter((s) => !s.muted && ids.has(s.id) && !awaitingInput(msg,s.id));
  }
  if (msg.senderType === 'system') {
    if (msg.automation) {
      const target = msg.automation.target?.toLowerCase();
      const available = seats.filter((s) => !s.muted);
      return target
        ? available.filter((s) => s.name.toLowerCase() === target)
        : room.mode === 'manual'
          ? []
          : defaultContacts(room, available);
    }
    const report = msg.taskReport;
    if (!report || (!report.target && !managedMode(room.mode))) return [];
    const actor = seats.find((s) => s.name.toLowerCase() === report.actorName.toLowerCase());
    const recipient = (
      report.target ??
      (room.mode === 'hierarchy' && actor ? directManager(room, actor, seats) : room.leadName)
    )?.toLowerCase();
    if (!recipient || recipient === 'human' || recipient === report.actorName.toLowerCase()) return [];
    return seats.filter((seat) => !seat.muted && seat.name.toLowerCase() === recipient);
  }
  if (msg.workflowReceipt) return [];
  msg = routingCopy(msg);
  if (msg.senderType === 'agent' && !msg.content.trim() && !msg.payload) return [];
  const acknowledgement = isPureAckAgentMessage(msg, seats);

  const sender = msg.senderName.toLowerCase();
  const candidates = seats.filter((seat) => !seat.muted && seat.name.toLowerCase() !== sender);
  if (msg.whisperTo) {
    return acknowledgement
      ? []
      : candidates.filter((seat) => seat.name.toLowerCase() === msg.whisperTo?.toLowerCase());
  }

  if (isRollCall(msg)) return candidates;
  const explicit = matchMentionedAgents(msg, seats).filter(
    (a) => !a.muted && a.name.toLowerCase() !== sender,
  );
  if (explicit.length > 0 || msg.mentions.length > 0) return acknowledgement ? [] : explicit;
  if (msg.senderType === 'human' && msg.replyTo?.senderType === 'agent')
    return candidates.filter((a) => a.name.toLowerCase() === msg.replyTo!.senderName.toLowerCase());
  if (room.mode === 'manual') return [];

  // A name at the start of a line plus a request is a deliberate handoff.
  const named = namedRequests(msg, candidates);
  if (named.length > 0) return acknowledgement ? [] : named;
  if (acknowledgement) return [];

  if (msg.senderType === 'human') return defaultContacts(room, candidates);
  if (!managedMode(room.mode) || msg.replyTo?.senderType === 'human') return [];
  const author = seats.find((s) => s.name.toLowerCase() === sender);
  const recipient = room.mode === 'hierarchy' && author ? directManager(room, author, seats) : room.leadName;
  if (!recipient || recipient.toLowerCase() === 'human') return [];
  return candidates.filter((a) => a.name.toLowerCase() === recipient.toLowerCase());
}

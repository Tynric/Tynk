import type { Artifact, ChatMessage, ProjectPhase, Room, SharedResource } from '../types';

export type StepOutcome = 'advance' | 'decision' | 'output' | 'blocked' | 'question';

export interface PhaseInteraction {
  id: string;
  seq: number;
  from: string;
  to: string;
  summary: string;
  outcome: StepOutcome;
  createdAt: number;
}

export interface PhaseStage {
  id: string;
  index: number;
  phase: ProjectPhase;
  rework: boolean;
  startSeq: number;
  endSeq: number;
  startAt: number;
  endAt: number;
  headline: string;
  participants: string[];
  interactions: PhaseInteraction[];
  counts: {
    output: number;
    decision: number;
    blocked: number;
    question: number;
  };
}

export type OutputCategory = 'code' | 'media' | 'doc';

export interface ProjectOutput {
  id: string;
  category: OutputCategory;
  title: string;
  subtitle?: string;
  badge: string;
  author: string;
  createdAt: number;
  messageId?: string;
  messageSeq?: number;
  filePath?: string;
  artifactId?: string;
  resourceId?: string;
  branchRoomId?: string;
}

const PHASE_TAG_RE =
  /\[PHASE:\s*(planning|building|verifying|waiting_decision|done)(?:\s*[|｜:-]\s*([^\]]+))?\]/i;

const PHASE_ORDER: Record<ProjectPhase, number> = {
  planning: 0,
  building: 1,
  verifying: 2,
  waiting_decision: 3,
  done: 4,
};

function cleanLine(raw: string): string {
  const stripped = raw
    .replace(PHASE_TAG_RE, '')
    .replace(/\[(DECISION|STATUS|RESULT|TODO)\]/gi, '')
    .replace(/```[\s\S]*?```/g, ' [代码片段] ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1');

  const lines = stripped
    .split('\n')
    .map((l) => l.replace(/^[-*•>\s]+/, '').trim())
    .filter((l) => l.length > 0 && !/^\[?PASS\]?$/i.test(l));

  const first = (lines[0] || '').replace(/^@[^\s，。：:,]+[\s，。：:,]*/, '').trim();
  const text = first || lines.join(' ').trim();
  return text.length > 96 ? text.slice(0, 95) + '…' : text;
}

function detectExplicitPhase(content: string): { phase: ProjectPhase; summary?: string } | null {
  const m = content.match(PHASE_TAG_RE);
  if (!m) return null;
  return {
    phase: m[1].toLowerCase() as ProjectPhase,
    summary: m[2]?.trim() || undefined,
  };
}

function inferPhaseSignal(msg: ChatMessage): ProjectPhase | null {
  const explicit = detectExplicitPhase(msg.content);
  if (explicit) return explicit.phase;

  if (msg.interactiveWidgets?.length) return 'waiting_decision';
  if (msg.payload?.kind === 'review') return 'verifying';
  if (msg.payload?.kind === 'handoff' || msg.cloudDelivery) return 'building';

  const txt = msg.content;
  if (/(?:已全部完成|全部收口|已结项|整体验收通过|最终交付已完成)/.test(txt)) return 'done';
  if (/(?:等你拍板|请老板拍板|待拍板|请确认选择|请选择方案|需要你决定)/.test(txt)) {
    return 'waiting_decision';
  }
  if (/(?:验收|复测|测试通过|测试失败|验证播放|代码审查|回归测试|review|verify)/i.test(txt)) {
    return 'verifying';
  }
  if (
    /(?:已写入|已实现|已修复|已修改|已构建|搭建完成|打包完成|已生成|已产出|commit\s+[0-9a-f]{7}|npm run build|vite build)/i.test(
      txt,
    )
  ) {
    return 'building';
  }
  if (/(?:^|\n)#{0,3}\s*(?:当前目标|方案|规划|拆解|计划|架构设计)|先讨论|需求确认|定一下方案/.test(txt)) {
    return 'planning';
  }
  return null;
}

function inferOutcome(msg: ChatMessage): StepOutcome {
  if (
    msg.wakeFailureAgentId ||
    msg.payload?.kind === 'deadend' ||
    (msg.payload?.kind === 'review' && msg.payload.verdict === 'rejected') ||
    /(?:未处理这条消息|连接失败|阻塞|失败|报错|没收到|打不开|无法|退回|返工|不通过)/.test(msg.content)
  ) {
    return 'blocked';
  }
  if (msg.tags?.includes('DECISION')) return 'decision';
  if (
    msg.tags?.includes('RESULT') ||
    msg.cloudDelivery ||
    /\.(?:mp4|mov|webm|png|jpg|jpeg|webp|gif|pdf|zip|exe|dmg)\b/i.test(msg.content)
  ) {
    return 'output';
  }
  if (
    msg.interactiveWidgets?.length ||
    /[？?]\s*$/.test(cleanLine(msg.content)) ||
    /(?:可以吗|行不行|要不要|怎么选|帮我看看|你试试|请确认)/.test(msg.content)
  ) {
    return 'question';
  }
  return 'advance';
}

function resolveTarget(msg: ChatMessage): string {
  if (msg.replyTo?.senderName && msg.replyTo.senderName !== msg.senderName) {
    return msg.replyTo.senderName;
  }
  if (msg.mentions?.length) {
    const first = msg.mentions.find((m) => m.toLowerCase() !== msg.senderName.toLowerCase());
    if (first) return first === 'all' ? '全员' : first;
  }
  return msg.senderType === 'human' ? '团队' : '群内';
}

/**
 * Pure client-side chronological phase timeline derived directly from room messages.
 * Zero extra LLM calls. Supports rework/new-round stages when a project loops back.
 */
export function buildPhaseTimeline(messages: ChatMessage[], roomId: string): PhaseStage[] {
  const ordered = messages
    .filter(
      (m) =>
        m.roomId === roomId &&
        !m.whisperTo &&
        !m.workflowReceipt &&
        (m.senderType !== 'system' || Boolean(m.wakeFailureAgentId)) &&
        !/^\s*\[?PASS\]?\s*$/i.test(m.content),
    )
    .sort((a, b) => a.seq - b.seq);

  if (ordered.length === 0) return [];

  const stages: PhaseStage[] = [];
  let maxOrderSeen = -1;

  for (const msg of ordered) {
    const explicit = detectExplicitPhase(msg.content);
    const signal = inferPhaseSignal(msg);
    const current = stages[stages.length - 1];

    let targetPhase: ProjectPhase;
    if (!current) {
      targetPhase = signal ?? 'planning';
    } else if (signal && signal !== current.phase) {
      targetPhase = signal;
    } else {
      targetPhase = current.phase;
    }

    const summary = explicit?.summary || cleanLine(msg.content);
    if (!summary) continue;

    const interaction: PhaseInteraction = {
      id: msg.id,
      seq: msg.seq,
      from: msg.senderName,
      to: resolveTarget(msg),
      summary,
      outcome: inferOutcome(msg),
      createdAt: msg.createdAt,
    };

    const startNewStage = !current || targetPhase !== current.phase;
    if (startNewStage) {
      const nextOrder = PHASE_ORDER[targetPhase];
      // If we already reached verifying/done and loop back to planning/building, flag as rework/new round
      const rework = stages.length > 0 && maxOrderSeen >= PHASE_ORDER.verifying && nextOrder < maxOrderSeen;
      if (nextOrder > maxOrderSeen) maxOrderSeen = nextOrder;

      stages.push({
        id: `stage-${stages.length + 1}-${msg.seq}`,
        index: stages.length + 1,
        phase: targetPhase,
        rework,
        startSeq: msg.seq,
        endSeq: msg.seq,
        startAt: msg.createdAt,
        endAt: msg.createdAt,
        headline: explicit?.summary || summary,
        participants: [msg.senderName],
        interactions: [interaction],
        counts: {
          output: interaction.outcome === 'output' ? 1 : 0,
          decision: interaction.outcome === 'decision' ? 1 : 0,
          blocked: interaction.outcome === 'blocked' ? 1 : 0,
          question: interaction.outcome === 'question' ? 1 : 0,
        },
      });
    } else {
      current.endSeq = msg.seq;
      current.endAt = msg.createdAt;
      if (!current.participants.includes(msg.senderName)) {
        current.participants.push(msg.senderName);
      }
      current.interactions.push(interaction);
      if (explicit?.summary) current.headline = explicit.summary;
      if (interaction.outcome === 'output') current.counts.output++;
      else if (interaction.outcome === 'decision') current.counts.decision++;
      else if (interaction.outcome === 'blocked') current.counts.blocked++;
      else if (interaction.outcome === 'question') current.counts.question++;
    }
  }

  return stages;
}

const MEDIA_EXT_RE = /\.(mp4|mov|webm|m4v|gif|png|jpg|jpeg|webp|mp3|wav|m4a)$/i;
const FILE_PATH_RE =
  /(?:`([^`\n]+\.(?:mp4|mov|webm|m4v|gif|png|jpg|jpeg|webp|mp3|wav|m4a|pdf|zip|dmg|exe|html))`|((?:\/[\w.\u4e00-\u9fff-]+)+\.(?:mp4|mov|webm|m4v|gif|png|jpg|jpeg|webp|mp3|wav|m4a|pdf|zip|dmg|exe|html))|\b([\w.\u4e00-\u9fff-]+\.(?:mp4|mov|webm|m4v|gif|png|jpg|jpeg|webp|mp3|wav|m4a|zip|dmg|exe))\b)/gi;
const GIT_COMMIT_RE = /\b(?:commit\s+([0-9a-f]{7,40})|([0-9a-f]{7,10})\s+(?:feat|fix|chore|refactor|docs|perf|style|test)[:(])/gi;

/**
 * Pure client-side output aggregator: extracts Git versions/code deliveries,
 * media (videos/images/audio), and doc/file artifacts directly from chat + workspace.
 */
export function extractProjectOutputs({
  room,
  messages,
  artifacts,
  resources,
  branches,
  recentCommits = [],
}: {
  room: Room;
  messages: ChatMessage[];
  artifacts: Artifact[];
  resources: SharedResource[];
  branches: Room[];
  recentCommits?: Array<{ hash: string; subject: string; date?: string; author?: string }>;
}): ProjectOutput[] {
  const out: ProjectOutput[] = [];
  const seen = new Set<string>();
  const add = (key: string, item: ProjectOutput) => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push(item);
  };

  // 1. Live Git commits from bound repo (when available)
  for (const c of recentCommits) {
    const short = c.hash.slice(0, 7);
    add('git:' + short, {
      id: 'git-' + short,
      category: 'code',
      title: c.subject || `Commit ${short}`,
      subtitle: short,
      badge: `Git ${short}`,
      author: c.author || 'Git',
      createdAt: c.date ? Date.parse(c.date) || Date.now() : Date.now(),
    });
  }

  // 2. Team task worktree / change deliverables
  for (const t of room.team?.tasks ?? []) {
    if (t.phase === 'done' && (t.change || t.result)) {
      if (t.change) {
        add('change:' + t.change, {
          id: 'task-' + t.id,
          category: 'code',
          title: t.title,
          subtitle: t.result?.slice(0, 80),
          badge: `版本 ${t.change.slice(0, 8)}`,
          author: room.team?.agents.find((a) => a.id === t.worker)?.name || 'Team',
          createdAt: t.completed || t.created,
        });
      }
    }
  }

  // 3. Messages: cloudDelivery, media files, git commits mentioned in chat
  const roomMsgs = messages
    .filter((m) => m.roomId === room.id && !m.whisperTo && m.senderType !== 'system')
    .sort((a, b) => b.seq - a.seq);

  for (const m of roomMsgs) {
    if (m.cloudDelivery) {
      add('delivery:' + m.cloudDelivery.id, {
        id: 'delivery-' + m.cloudDelivery.id,
        category: 'code',
        title: m.cloudDelivery.files.map((f) => f.path.split('/').pop()).slice(0, 3).join('、') || '代码交付',
        subtitle: `${m.cloudDelivery.files.length} 个文件${m.cloudDelivery.tested ? ' · 已验证' : ''}`,
        badge: m.cloudDelivery.tested ? '代码交付 ✓' : '代码交付',
        author: m.senderName,
        createdAt: m.createdAt,
        messageId: m.id,
        messageSeq: m.seq,
      });
    }

    // Extract media & build files referenced in chat
    FILE_PATH_RE.lastIndex = 0;
    let fm: RegExpExecArray | null;
    while ((fm = FILE_PATH_RE.exec(m.content)) !== null) {
      const rawPath = (fm[1] || fm[2] || fm[3] || '').trim();
      if (!rawPath || rawPath.startsWith('http://') || rawPath.startsWith('https://')) continue;
      const base = rawPath.split('/').pop() || rawPath;
      const isMedia = MEDIA_EXT_RE.test(base);
      const ext = (base.split('.').pop() || '').toUpperCase();
      add('file:' + base.toLowerCase(), {
        id: `file-${m.seq}-${base}`,
        category: isMedia ? 'media' : 'doc',
        title: base,
        subtitle: rawPath !== base ? rawPath : cleanLine(m.content),
        badge: isMedia ? (/\.(mp4|mov|webm|m4v)$/i.test(base) ? `视频 ${ext}` : `媒体 ${ext}`) : ext,
        author: m.senderName,
        createdAt: m.createdAt,
        messageId: m.id,
        messageSeq: m.seq,
        filePath: rawPath.includes('/') ? rawPath : undefined,
      });
    }

    // Extract git commit hashes explicitly reported in chat
    GIT_COMMIT_RE.lastIndex = 0;
    let gm: RegExpExecArray | null;
    while ((gm = GIT_COMMIT_RE.exec(m.content)) !== null) {
      const hash = (gm[1] || gm[2] || '').slice(0, 7);
      if (!hash) continue;
      add('git:' + hash, {
        id: `msg-git-${m.seq}-${hash}`,
        category: 'code',
        title: cleanLine(m.content),
        subtitle: `commit ${hash}`,
        badge: `Git ${hash}`,
        author: m.senderName,
        createdAt: m.createdAt,
        messageId: m.id,
        messageSeq: m.seq,
      });
    }
  }

  // 4. Collaborative Artifacts (versioned docs/code)
  for (const a of artifacts) {
    if (a.roomId !== room.id || a.title === '项目状态.md') continue;
    const latest = a.versions[a.versions.length - 1];
    add('artifact:' + a.id, {
      id: 'artifact-' + a.id,
      category: a.type === 'code' ? 'code' : 'doc',
      title: a.title,
      subtitle: latest?.summary || undefined,
      badge: `v${a.currentVersion}`,
      author: latest?.author || 'AI',
      createdAt: a.updatedAt,
      artifactId: a.id,
    });
  }

  // 5. Shared Resources (skip auto-archive transcripts)
  for (const r of resources) {
    if (r.roomId !== room.id || r.name.includes('历史归档') || r.name.includes('archive')) continue;
    const isMedia = MEDIA_EXT_RE.test(r.name) || r.mimeType.startsWith('image/') || r.mimeType.startsWith('video/');
    add('resource:' + r.id, {
      id: 'res-' + r.id,
      category: isMedia ? 'media' : 'doc',
      title: r.name,
      badge: isMedia ? '媒体' : '文档',
      author: r.uploadedBy,
      createdAt: r.createdAt,
      resourceId: r.id,
    });
  }

  // 6. Completed Swarm sub-branches
  for (const b of branches) {
    if (!b.thread?.finishedAt) continue;
    add('branch:' + b.id, {
      id: 'branch-' + b.id,
      category: 'doc',
      title: b.name,
      subtitle: b.thread.summary || undefined,
      badge: '分支交付',
      author: 'Swarm',
      createdAt: b.thread.finishedAt,
      branchRoomId: b.id,
    });
  }

  return out.sort((a, b) => b.createdAt - a.createdAt);
}

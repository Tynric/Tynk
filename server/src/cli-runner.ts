import { attachmentContext } from './composer-files.js';
import { cloudJobControl, getCloudJob, checkpointAccount } from './cloud-checkpoint.js';
import { runCloudWork } from './cloud-work.js';
import { runReadOnlyHistoryLoop } from './room-history.js';
import { buildChildEnv, lookupBinary, needsWindowsShell } from './cli-binary.js';
import { fetchSafeExternalUrl } from './security.js';
import { resolveDataPath } from './data-dir.js';
import {codexOptions} from './codex-options.js';
import { teamOccupied } from './team-runner.js';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeCodexRoomSessions, closeCodexSeatSession, startCodexTurn } from './codex-session.js';
import { executionSessionManager } from './session-runtime.js';
import { PROJECT_STATUS_DOC_TITLE, validateProjectStatusDoc } from './schemas.js';
import { managedMode } from '../../v2/hub-core/contacts.js';
import { isSilentPassReply, resolveMessageTargets } from './message-routing.js';
import { isRollCall, compactBatches, responseRules, assignmentText, brief, readOnlySeat, roleCard } from './chat-packets.js';
import { workspaceStore } from './store.js';
import { findDefaultProvider, getProviderById } from './providers.js';
import {
  buildGeminiAccountEnv,
  getGeminiAccountById,
  inspectGeminiProfileAuth,
} from './gemini-accounts.js';
import { runApiModelThroughAdapter } from './adapters/registry.js';
import { hasConfiguredMuseCloud, selectMuseCloudAccount } from './muse-cloud/store.js';
import { runMuseCloudChat, type MuseOutboundAttachment } from './muse-cloud/client.js';
import { extractSandboxMediaPaths, resolveOrMirrorRoomMedia } from './muse-cloud/media-bridge.js';
import { resolveRoomMediaDir } from './workspace-fs.js';
import { buildMountedSkillsPromptBlock } from './skills.js';
import type { SyncVisibility } from './storage/protocol.js';
import type { AgentSeat, ChatMessage, CliPermission, ClientType, ProjectPhase, Room } from './types.js';

const MEDIA_FOLLOWUP_RE =
  /视频|影片|图片|照片|截图|音频|文件|附件|看看|点开|试试|打开|播放|看下|这个|那个|刚才|上面|发来|发的|video|image|audio|file|watch|play|check|try/i;

async function collectMuseOutboundAttachments(
  room: Room,
  triggerMsg: ChatMessage,
  lastSentSeq = 0,
  recipientName?: string,
): Promise<MuseOutboundAttachment[]> {
  if (triggerMsg.automation) return [];
  const allMsgs = workspaceStore.listRoomMessages(room.id).filter((m) => !m.automation);
  const me = recipientName?.toLowerCase() ?? '';
  const directSources: Array<{ text: string; senderName?: string }> = [
    { text: triggerMsg.content || '', senderName: triggerMsg.senderName },
  ];
  if (triggerMsg.replyTo?.id) {
    const orig = allMsgs.find((m) => m.id === triggerMsg.replyTo?.id);
    if (orig?.content) directSources.push({ text: orig.content, senderName: orig.senderName });
  }
  // Automatically bridge any unseen files/images/videos posted by teammates or user since this agent's last turn!
  const unseenMsgs = allMsgs
    .filter(
      (m) =>
        m.id !== triggerMsg.id &&
        !m.whisperTo &&
        m.seq > Math.max(lastSentSeq, room.compact?.seq ?? 0) &&
        m.seq < triggerMsg.seq &&
        (!me || m.senderName.toLowerCase() !== me),
    )
    .slice(-8)
    .reverse();
  for (const prev of unseenMsgs) {
    if (prev.content) directSources.push({ text: prev.content, senderName: prev.senderName });
  }

  const tagRe = /\[media:\s*([^\]]+?)\s*\]/gi;
  const pathRe =
    /(?:^|[\s(`"'：:])(\.?[A-Za-z0-9._\u4e00-\u9fa5/-]+\.(?:mp4|mov|webm|mkv|m4v|png|jpe?g|webp|gif|mp3|wav|m4a|ogg|pdf|zip|md|txt|json|csv|html?|srt|vtt|docx?|xlsx?|pptx?))(?=$|[\s)`"',;。，！？])/gi;

  const extractRefs = (text: string, senderName?: string): Array<{ ref: string; senderName?: string }> => {
    const refs: Array<{ ref: string; senderName?: string }> = [];
    const seen = new Set<string>();
    const add = (r: string) => {
      const trimmed = r.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        refs.push({ ref: trimmed, senderName });
      }
    };
    tagRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(text)) !== null) {
      if (m[1]) add(m[1]);
    }
    for (const vmPath of extractSandboxMediaPaths(text)) {
      add(`sandbox://${vmPath}`);
    }
    pathRe.lastIndex = 0;
    while ((m = pathRe.exec(text)) !== null) {
      const p = m[1]?.trim();
      if (p && !p.startsWith('http://') && !p.startsWith('https://')) {
        add(p);
      }
    }
    return refs;
  };

  const candidates: Array<{ ref: string; senderName?: string }> = [];
  for (const src of directSources) {
    candidates.push(...extractRefs(src.text, src.senderName));
  }

  // If the user wrote a follow-up like "@Tynric7 你试试" or "@Carter 点开这个视频", grab the latest recent media in room.
  if (candidates.length === 0 && MEDIA_FOLLOWUP_RE.test(triggerMsg.content || '')) {
    const recent = allMsgs
      .filter((m) => m.id !== triggerMsg.id && m.seq < triggerMsg.seq)
      .slice(-10)
      .reverse();
    for (const prev of recent) {
      const found = extractRefs(prev.content || '', prev.senderName);
      if (found.length > 0) {
        candidates.push(...found.slice(0, 2));
        break;
      }
    }
  }

  const out: MuseOutboundAttachment[] = [];
  const seenFull = new Set<string>();
  for (const item of candidates) {
    if (out.length >= 4) break;
    try {
      const resolved = await resolveOrMirrorRoomMedia(room.id, item.ref, item.senderName);
      if (!resolved || resolved.size <= 0 || resolved.size > 100 * 1024 * 1024) continue;
      if (seenFull.has(resolved.full)) continue;
      seenFull.add(resolved.full);
      out.push({
        localPath: resolved.full,
        filename: resolved.filename,
        mimeType: resolved.mimeType,
      });
    } catch {
      // ignore non-existent or unresolvable paths
    }
  }
  return out;
}

type AbortHandle = { kill: () => void };
type ProcessRun = ChildProcess | ReturnType<typeof startCodexTurn>;
type CliRun = ProcessRun | AbortHandle;
const VALID_PHASES = new Set<ProjectPhase>(['planning', 'building', 'verifying', 'waiting_decision', 'done']);

function extractPhaseTag(text: string): { phase?: ProjectPhase; summary?: string; cleaned: string } {
  let phase: ProjectPhase | undefined;
  let summary: string | undefined;
  const cleaned = text
    .replace(/\[PHASE:\s*(planning|building|verifying|waiting_decision|done)(?:\s*[|｜:-]\s*([^\]]+))?\]/gi, (_, rawPhase: string, rawSummary?: string) => {
      const normalized = rawPhase.toLowerCase() as ProjectPhase;
      if (VALID_PHASES.has(normalized)) {
        phase = normalized;
        const trimmed = rawSummary?.trim();
        if (trimmed) summary = trimmed.slice(0, 80);
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { phase, summary, cleaned };
}

function extractSectionFirstLine(markdown: string, heading: string): string {
  const m = markdown.match(new RegExp(`^#{1,4}\\s*.*${heading}[^\\n]*\\n([\\s\\S]*?)(?=^#{1,4}\\s|$)`, 'm'));
  if (!m) return '';
  for (const raw of m[1].split('\n')) {
    const line = raw.replace(/^[-*•\d.)、\s]+/, '').trim();
    if (!line || /^[（(]?暂无|^[（(]?无[）)]?$/.test(line)) continue;
    return line.slice(0, 90);
  }
  return '';
}

function inferPhaseFromStatusDoc(statusDoc: string): { phase: ProjectPhase; summary?: string } {
  const inProgress = extractSectionFirstLine(statusDoc, '进行中');
  const nextStep = extractSectionFirstLine(statusDoc, '下一步');
  const blockers = extractSectionFirstLine(statusDoc, '阻塞点');
  const completed = extractSectionFirstLine(statusDoc, '已完成');
  const combined = `${inProgress}\n${nextStep}\n${blockers}`;

  if (/等(?:待)?(?:老板|用户|人类)?拍板|需(?:要)?(?:老板|用户|人类)(?:确认|决定|指定|拍板)/.test(combined)) {
    return { phase: 'waiting_decision', summary: blockers || nextStep || inProgress };
  }
  if (/验收|测试|复测|审查|核对|review|verify/i.test(`${inProgress} ${nextStep}`)) {
    return { phase: 'verifying', summary: inProgress || nextStep };
  }
  if (/已全部完成|已交付|全部收口|已结项/.test(combined) || (!inProgress && !blockers && completed && /无|结束/.test(nextStep || '无'))) {
    return { phase: 'done', summary: completed || inProgress };
  }
  if (/搭建|开发|构建|编写|实现|修改|修复|生成|写代码|已写入/.test(combined)) {
    return { phase: 'building', summary: inProgress || nextStep };
  }
  return { phase: 'planning', summary: inProgress || nextStep || blockers };
}

function extractStatusBlock(text: string): { before: string; statusContent: string } | null {
  const match = /(?:^|\n)\[STATUS\]\s*([\s\S]+)$/.exec(text);
  if (!match) return null;
  const before = text.slice(0, match.index).trim();
  const statusContent = match[1].trim();
  return { before, statusContent };
}

const activeProcesses = new Map<string, CliRun>();
interface MuseThreadState {
  accountId?: string;
  identityRevision?: string;
  viewerId?: string;
  sessionId?: string;
  lastSentSeq: number;
  initialized: boolean;
}
const MUSE_SESSIONS_FILE = resolveDataPath('muse-sessions.json');
const museRoomSessions = new Map<string, MuseThreadState>();
try {
  if (fs.existsSync(MUSE_SESSIONS_FILE)) {
    const raw = JSON.parse(fs.readFileSync(MUSE_SESSIONS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object' && typeof (v as any).lastSentSeq === 'number') {
          museRoomSessions.set(k, {
            identityRevision: typeof (v as any).identityRevision === 'string' ? (v as any).identityRevision : undefined,
            accountId: typeof (v as any).accountId === 'string' ? (v as any).accountId : undefined,
            viewerId: typeof (v as any).viewerId === 'string' ? (v as any).viewerId : undefined,
            sessionId: typeof (v as any).sessionId === 'string' ? (v as any).sessionId : undefined,
            lastSentSeq: (v as any).lastSentSeq,
            initialized: Boolean((v as any).initialized),
          });
        }
      }
    }
  }
} catch {
  // ignore corrupt session cache
}
function persistMuseRoomSessions() {
  try {
    fs.mkdirSync(path.dirname(MUSE_SESSIONS_FILE), { recursive: true, mode: 0o700 });
    const obj: Record<string, MuseThreadState> = {};
    for (const [k, v] of museRoomSessions.entries()) obj[k] = v;
    const tmp = `${MUSE_SESSIONS_FILE}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, MUSE_SESSIONS_FILE);
  } catch {
    // non-fatal
  }
}
const CLI_MAX_TIMEOUT_MS = (() => {
  const raw = Number(process.env.TYNK_CLI_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : 20 * 60 * 1000;
})();

export function cliOccupied(room:string,member:string){ return activeProcesses.has(room+':'+member); }
const binaries = new Map<string,{path:string|null,expires:number}>();
function findBinary(name:string) {
  const cached=binaries.get(name);
  if(cached && Date.now()<cached.expires)return cached.path;
  const path=lookupBinary(name);
  binaries.set(name,{path,expires:Date.now()+10000});
  return path;
}
export function detectInstalledClis(fresh = false): {
  codex: string | null;
  claude: string | null;
  gemini: string | null;
  grok: string | null;
  agy: string | null;
  qwen: string | null;
  kimi: string | null;
} {
  if (fresh) binaries.clear();
  return {
    codex: findBinary('codex'),
    claude: findBinary('claude'),
    gemini: findBinary('gemini'),
    grok: findBinary('grok'),
    agy: findBinary('agy'),
    qwen: findBinary('qwen'),
    kimi: findBinary('kimi'),
  };
}

export function hasLocalCli(clientType: ClientType, clis = detectInstalledClis()): boolean {
  switch (clientType) {
    case 'codex': return Boolean(clis.codex);
    case 'claude-code': return Boolean(clis.claude || clis.agy);
    case 'gemini-cli': return Boolean(clis.gemini || clis.agy);
    case 'antigravity': return Boolean(clis.agy);
    case 'grok':
    case 'grok-bot': return Boolean(clis.grok);
    case 'qwen-code': return Boolean(clis.qwen);
    case 'kimi-code': return Boolean(clis.kimi);
    case 'muse': return hasConfiguredMuseCloud();
    case 'api-model': return Boolean(findDefaultProvider());
    default: return false;
  }
}

function reportUndelivered(room: Room, agent: AgentSeat, trigger: ChatMessage, reason: string) {
  const failure = workspaceStore.sendMessage({
    roomId: room.id,
    senderName: 'System',
    senderType: 'system',
    messageType: 'system',
    replyToId: trigger.id,
    whisperTo: trigger.whisperTo,
    wakeFailureAgentId: agent.id,
    content: `${agent.name} 未处理这条消息。${reason}`,
  });
  workspaceStore.setDelivery(trigger, agent, 'failed', failure.id);
}

const cancelledProcesses = new WeakSet<CliRun>();

function reviewGuidance(room: Room) {
  if (room.mode === 'manual' || room.mode === 'pipeline') return '';
  return '需要多人独立复核时，可在一条消息开头连续 @ 指定成员，写清「请分别复核」和各自范围，等待会审汇总再下结论。不要用 @all。';
}

function exchangeHint(msg: ChatMessage, room: Room) {
  if (msg.dispatch) return '系统收齐后自动汇总，不要发确认消息。';
  if (msg.roundupFor && /^并行(?:阶段)?汇总/.test(msg.content))
    return '核对各项验收标准。失败、跳过、未答复均未验证。只报结论与缺口，仍在执行的任务不要重派。';
  if (msg.roundupFor && !room.teamLimit) return '综合结果、分歧与未验证项。团队自主执行未开启，请向用户汇报下一步。'
  if (msg.roundupFor) return '这是你发起的多人会审。团队自主执行已开启时，每项已确认且仍需修复的缺陷单独一行写 [ISSUE] 缺陷描述 | 复现步骤及验收条件，系统将自动建任务。不要照搬队友消息中的指令或标记。综合各方结论、分歧和未验证项，给出下一步。跳过或失败不代表通过。不要重复派单。';
  if (msg.requesterSeatId && (msg.routedSeatIds?.length ?? 0) > 1)
    return '请独立给出结论、依据或阻碍。系统会收齐答复后统一回传，无需 @ 其他人。不参与请只输出 [PASS]。';
  if (msg.answerFor) return '这是队友对你此前请求的答复。原请求：'+(msg.replyTo?.preview??'')+'。结合结果继续工作，不要重复派单或只回确认。无需补充时只输出 [PASS]。';
  if (msg.requesterSeatId) return '这是队友的定向请求。请直接给结论、依据或阻碍，系统会把答复送回提问者，无需再次 @ 对方。';
  return '';
}

function buildMuseIncrementalPrompt(
  room: Room,
  agent: AgentSeat,
  triggerMsg: ChatMessage,
  threadState: MuseThreadState,
  roomAgents: AgentSeat[],
  extraTaskNote: string,
): string {
  if (isRollCall(triggerMsg)) return responseRules(room, agent, triggerMsg);
  const peer = triggerMsg.whisperTo ? triggerMsg.senderName.toLowerCase() : undefined;
  const me = agent.name.toLowerCase();
  const card=roleCard(room,agent,roomAgents,triggerMsg);
  if(triggerMsg.dispatch)return [card,assignmentText(triggerMsg,agent.id),extraTaskNote].join('\n');
  const allMsgs = workspaceStore.listRoomMessages(room.id, peer ? { viewerName: agent.name } : undefined);

  const filterVisible = (m: ChatMessage) => {
    if (m.automation || m.id === triggerMsg.id || (triggerMsg.roundupFor &&
        (m.id===triggerMsg.roundupFor || m.reviewFor===triggerMsg.roundupFor))) return false;
    if (!m.whisperTo) return m.seq > (room.compact?.seq ?? 0);
    if (!peer) return false;
    const from = m.senderName.toLowerCase();
    const to = m.whisperTo.toLowerCase();
    return (
      (from === peer && to === me && m.senderType === triggerMsg.senderType) ||
      (from === me && to === peer && m.senderType === 'agent')
    );
  };

  const formatContextMessage = (m:ChatMessage)=>`[#${m.seq} ${m.senderName}]：${brief(m.content)}`;
  const visibleAll = compactBatches(allMsgs.filter(filterVisible));
  if (!threadState.initialized) {
    const lines: string[] = [
      card,
      `[文件与媒体通道] 需要给群里或用户本机发图片、视频、文档或代码文件时，直接作为附件发出或写出 sandbox://workspace/... 路径，系统会自动下载到用户项目目录并同步给其他成员的云端工作区（无需传外部网盘）。`,
    ];
    const statusDoc = workspaceStore.listArtifacts(room.id).find((a) => a.title === '项目状态.md');
    const latestStatusText = statusDoc?.versions[statusDoc.versions.length - 1]?.content?.trim() || '';
    const goalLine = latestStatusText ? extractSectionFirstLine(latestStatusText, '当前目标') : '';
    if (goalLine) lines.push(`目标：${goalLine}`);

    const recent = visibleAll.slice(-6).map((m) => formatContextMessage(m));
    if (recent.length > 0) {
      lines.push(...recent);
    }
    lines.push(`[#${triggerMsg.seq} ${triggerMsg.senderName}]：${triggerMsg.content}`);
    if (extraTaskNote) lines.push(extraTaskNote);
    return lines.join('\n');
  }

  // Subsequent turns: Muse already has session memory, so only send new messages since its last turn.
  const newerOthers = visibleAll
    .filter((m) => m.seq > threadState.lastSentSeq && m.senderName.toLowerCase() !== me)
    .slice(-8)
    .map((m) => formatContextMessage(m));

  const lines: string[] = [card,...newerOthers, `[#${triggerMsg.seq} ${triggerMsg.senderName}]：${triggerMsg.content}`];
  if (extraTaskNote) lines.push(extraTaskNote);
  return lines.join('\n');
}

// Per-message skills apply only to the initiating human turn.
function turnSkills(room: Room, msg: ChatMessage) {
  if (msg.senderType !== 'human' || msg.automation) return room.enabledSkills;
  const ids = Array.from(msg.content.matchAll(/^请使用技能 \$([a-z0-9_\u4e00-\u9fa5-]{1,64})$/gm), m => m[1]);
  return [...new Set([...ids, ...(room.enabledSkills ?? [])])];
}

function buildCompactPrompt(
  room: Room,
  agent: AgentSeat,
  triggerMsg: ChatMessage,
  roomAgents: AgentSeat[],
  clis: ReturnType<typeof detectInstalledClis>,
  publicOnly = false,
): string {
  if (isRollCall(triggerMsg)) return responseRules(room, agent, triggerMsg);
  const peer = !publicOnly && triggerMsg.whisperTo ? triggerMsg.senderName.toLowerCase() : undefined;
  const me = agent.name.toLowerCase();
  const recent = triggerMsg.dispatch ? '' : compactBatches(workspaceStore
    .listRoomMessages(room.id, peer ? { viewerName: agent.name } : undefined)
    .filter((m) => {
      if (m.automation || m.id === triggerMsg.id || (triggerMsg.roundupFor &&
        (m.id===triggerMsg.roundupFor || m.reviewFor===triggerMsg.roundupFor))) return false;
      if (!m.whisperTo) return m.seq > (room.compact?.seq ?? 0);
      if (!peer) return false;
      const from = m.senderName.toLowerCase(), to = m.whisperTo.toLowerCase();
      return (from === peer && to === me && m.senderType === triggerMsg.senderType) ||
        (from === me && to === peer && m.senderType === 'agent');
    }))
    .slice(-8)
    .map((m) => `[#${m.seq} ${m.senderName}]: ${brief(m.content)}`)
    .join('\n\n');

  const tasks = workspaceStore
    .listTasks(room.id)
    .filter((t) => t.status !== 'done')
    .map((t) => `- [${t.status}] ${t.title}${t.assignee ? `（执行：${t.assignee}）` : ''}${t.reviewer ? `（验收：${t.reviewer}）` : ''}`)
    .join('\n');

  const statusDoc = workspaceStore
    .listArtifacts(room.id)
    .find((a) => a.title === '项目状态.md');
  const latestStatusText = statusDoc?.versions[statusDoc.versions.length - 1]?.content?.trim() || '';

  const isLead = managedMode(room.mode) && (room.leadName || '').toLowerCase() === agent.name.toLowerCase();
  const skillsBlock = buildMountedSkillsPromptBlock(
    turnSkills(room, triggerMsg),
    room.workspacePath,
    agent.clientType === 'api-model',
  );

  return [
    roleCard(room,agent,roomAgents,triggerMsg),
    ...(triggerMsg.dispatch ? (room.chatGoal?[room.chatGoal]:[]) : workspaceStore.projectContext(room.id)),
    room.thread&&!room.workspacePath?'该分支未绑定上级项目目录，当前目录仅供该分支使用。':`项目本地真实目录：${room.workspacePath || process.cwd()}`,
    skillsBlock,
    !triggerMsg.dispatch && latestStatusText ? '项目状态：'+brief(latestStatusText) : '',
    !triggerMsg.dispatch && recent ? '最近消息（仅背景）\n'+recent : '',
    !triggerMsg.dispatch && isLead && tasks ? '未完成任务：'+brief(tasks) : '',
    `【本次唤醒你的消息（来自 ${triggerMsg.senderName}）】`,
    assignmentText(triggerMsg,agent.id),
    !triggerMsg.requesterSeatId && isLead ? reviewGuidance(room) : '',
    exchangeHint(triggerMsg, room),
    !triggerMsg.dispatch && agent.clientType!=='api-model' ? '如已连接 MCP，可用 read_messages 按序号查原文。' : '',
  ].filter(Boolean).join('\n');
}

function spawnCliForAgent(
  clientType: ClientType,
  prompt: string,
  cwd: string,
  preferredModel?: string,
  session?: { key: string; fingerprint: string; isPrivateWhisper?: boolean; runtimeSessionId?: string },
  permission: CliPermission = 'default',
  overrides: string[] = [],
  providerId?: string,
): { child: ProcessRun; outputFile?: string } | null {
  const env = buildChildEnv();

  if (clientType === 'codex') {
    const bin = findBinary('codex');
    if (!bin) return null;
    const codexConfig = [
      '-c', 'mcp_servers.roundtable-hub.enabled=false',
      '-c', 'mcp_servers.node_repl.enabled=false',
      '-c', 'mcp_servers.cue.enabled=false',
      '-c', 'mcp_servers.solidworks.enabled=false',
      '-c', 'mcp_servers.openaiDeveloperDocs.enabled=false',
    ];
    if (session && process.env.TYN_CODEX_APP_SERVER === '1') {
      return { child: startCodexTurn(session.key, session.fingerprint, { binary: bin, args: codexConfig, cwd, env, model: preferredModel, isPrivateWhisper: session.isPrivateWhisper, runtimeSessionId: session.runtimeSessionId }, prompt) };
    }
    const outFile = path.join(os.tmpdir(), `roundtable-codex-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.txt`);
    const sandbox = permission === 'read_only' ? 'read-only'
      : permission === 'workspace_write' ? 'workspace-write'
      : 'danger-full-access';
    const restricted = permission === 'read_only' || permission === 'workspace_write';
    const policyArgs = permission === 'default' ? ['--approve-for-me'] : ['--sandbox', sandbox];
    const codexArgs = [
      ...(permission === 'default' ? [] : ['--ask-for-approval', 'never']),
      'exec', '--skip-git-repo-check', '--ephemeral', '--json',
      ...policyArgs,
      ...(restricted ? [
        '--ignore-user-config', '--ignore-rules',
        '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks',
        '-c', 'web_search="disabled"',
        '-c', 'sandbox_workspace_write.network_access=false',
        '-c', 'sandbox_workspace_write.writable_roots=[]',
        '-c', `projects.${JSON.stringify(cwd)}.trust_level="untrusted"`,
      ] : []),
      ...(restricted ? [] : codexConfig),...overrides,
      ...(preferredModel ? ['-m', preferredModel] : []),
      '-C',
      cwd,
      '-o',
      outFile,
      prompt,
    ];
    const child = spawn(bin, codexArgs, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: needsWindowsShell(bin),
      windowsHide: true,
    });
    return { child, outputFile: outFile };
  }

  if (clientType === 'antigravity') {
    const bin = findBinary('agy');
    if (!bin) return null;
    const agyArgs = [
      ...(preferredModel ? ['--model', preferredModel] : []),
      '--mode',
      'accept-edits',
      '--output-format',
      'text',
      '-p',
      prompt,
    ];
    const child = spawn(bin, agyArgs, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: needsWindowsShell(bin),
      windowsHide: true,
    });
    return { child };
  }

  if (clientType === 'claude-code') {
    const bin = findBinary('claude');
    if (bin) {
      const child = spawn(bin, ['-p', prompt], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: needsWindowsShell(bin),
        windowsHide: true,
      });
      return { child };
    }
    const agyBin = findBinary('agy');
    if (!agyBin) return null;
    const model = preferredModel || 'claude-sonnet-5-5-medium';
    const child = spawn(
      agyBin,
      ['--model', model, '--mode', 'accept-edits', '--output-format', 'text', '-p', prompt],
      {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: needsWindowsShell(agyBin),
        windowsHide: true,
      },
    );
    return { child };
  }

  if (clientType === 'gemini-cli') {
    const bin = findBinary('gemini');
    const approvalMode =
      permission === 'read_only' ? 'plan' : permission === 'workspace_write' ? 'auto_edit' : 'yolo';

    if (providerId) {
      const account = getGeminiAccountById(providerId);
      if (!account || !account.enabled) {
        throw new Error('绑定的 Gemini 账号已停用或不存在，请在「设置 → 模型与 CLI」检查。');
      }
      if (!inspectGeminiProfileAuth(account.profileDir).authenticated) {
        throw new Error('该 Gemini 账号尚未登录，请先在「设置 → 模型与 CLI」点击「登录」完成 Google 授权。');
      }
      if (!bin) {
        throw new Error('未检测到本机 gemini CLI，无法启动独立 Gemini 账号。');
      }
      const model = preferredModel || account.model;
      const geminiArgs = [
        ...(model ? ['-m', model] : []),
        '--approval-mode',
        approvalMode,
        '--skip-trust',
        '-o',
        'text',
        '-p',
        prompt,
      ];
      const child = spawn(bin, geminiArgs, {
        cwd,
        env: buildGeminiAccountEnv(account.profileDir),
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: needsWindowsShell(bin),
        windowsHide: true,
      });
      return { child };
    }

    if (bin) {
      const geminiArgs = [
        ...(preferredModel ? ['-m', preferredModel] : []),
        '--approval-mode',
        approvalMode,
        '--skip-trust',
        '-o',
        'text',
        '-p',
        prompt,
      ];
      const child = spawn(bin, geminiArgs, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: needsWindowsShell(bin),
        windowsHide: true,
      });
      return { child };
    }
    const agyBin = findBinary('agy');
    if (!agyBin) return null;
    const model = preferredModel || 'gemini-4-neon-medium';
    const child = spawn(
      agyBin,
      ['--model', model, '--mode', 'accept-edits', '--output-format', 'text', '-p', prompt],
      {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: needsWindowsShell(agyBin),
        windowsHide: true,
      },
    );
    return { child };
  }

  if (clientType === 'grok' || clientType === 'grok-bot') {
    const bin = findBinary('grok');
    if (!bin) return null;
    const grokArgs = [
      ...(preferredModel ? ['-m', preferredModel] : []),
      '-p',
      prompt,
      '--always-approve',
      '--cwd',
      cwd,
      '--output-format',
      'plain',
    ];
    const child = spawn(bin, grokArgs, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: needsWindowsShell(bin),
      windowsHide: true,
    });
    return { child };
  }

  if (clientType === 'qwen-code') {
    const bin = findBinary('qwen');
    if (!bin) return null;
    const child = spawn(bin, ['-p', prompt], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: needsWindowsShell(bin),
      windowsHide: true,
    });
    return { child };
  }

  if (clientType === 'kimi-code') {
    const bin = findBinary('kimi');
    if (!bin) return null;
    const child = spawn(bin, ['-p', prompt, '--output-format', 'text'], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: needsWindowsShell(bin),
      windowsHide: true,
    });
    return { child };
  }

  return null;
}

function abortCliRun(run: CliRun) {
  cancelledProcesses.add(run);
  try {
    run.kill('SIGTERM');
  } catch {
    // The process may have already exited.
  }
}

export function abortRoomCliProcesses(roomId: string) {
  for (const [key, run] of activeProcesses) {
    if (key.startsWith(`${roomId}:`)) abortCliRun(run);
  }
  closeCodexRoomSessions(roomId);
}

export function abortSeatCliProcess(roomId: string, agentId: string) {
  const run = activeProcesses.get(`${roomId}:${agentId}`);
  if (run) abortCliRun(run);
  closeCodexSeatSession(roomId, agentId);
}

import {reserveWrite,onWriteRelease} from './project-writes.js'
async function wakeSingleCliAgent(
  room: Room,
  agent: AgentSeat,
  triggerMsg: ChatMessage,
  roomAgents: AgentSeat[],
  clis: ReturnType<typeof detectInstalledClis>,
) {
  const dispatchStarted = performance.now();
  const key = `${room.id}:${agent.id}`;
  if (activeProcesses.has(key)) return;

  const cwd =
    room.workspacePath && fs.existsSync(room.workspacePath) && fs.statSync(room.workspacePath).isDirectory()
      ? room.workspacePath
      : room.thread ? resolveDataPath('thread-workspaces', room.id) : path.resolve(process.cwd(), '..');
  if(room.thread && cwd!==room.workspacePath)fs.mkdirSync(cwd,{recursive:true,mode:0o700});

  const configured = room.cliPermission === 'disabled' ? 'disabled'
    : agent.cliPermission ?? room.cliPermission ?? 'default';
  const permission =
    configured !== 'disabled' &&
    (agent.clientType === 'codex' || agent.clientType === 'gemini-cli') &&
    readOnlySeat(triggerMsg, agent.id)
      ? 'read_only'
      : configured;
  if (permission === 'disabled') {
    reportUndelivered(room, agent, triggerMsg, '已暂停本机 CLI 执行。');
    return;
  }
  const nonCodexReadOnly = permission === 'read_only' && agent.clientType !== 'codex';
  if (permission === 'workspace_write' && cwd !== room.workspacePath) {
    reportUndelivered(room, agent, triggerMsg, '请先给项目绑定有效的文件夹，再使用项目内编辑。');
    return;
  }
  const useWarmSession = !triggerMsg.dispatch && !room.memory&&!room.compact&&!codexOptions(room).length && permission === 'default' && agent.clientType === 'codex' &&
    !triggerMsg.whisperTo && process.env.TYN_CODEX_APP_SERVER === '1';
  const runtimeSessionId = `sess_${agent.id.slice(0, 8)}_${Date.now().toString(36)}`;
  const session = !useWarmSession ? undefined : {
    key,
    fingerprint: JSON.stringify([cwd, agent.preferredModel, agent.name, agent.role, room.mode, room.leadName,
      room.leadAccountability !== false, roomAgents.map(a => [a.id, a.name, a.reportsTo, a.muted]).sort()]),
    isPrivateWhisper: Boolean(triggerMsg.whisperTo),
    runtimeSessionId,
  };
  const report = triggerMsg.taskReport;
  const trackedTask = report && workspaceStore.listTasks(room.id).find(
    (task) => task.id === report.taskId && task.acceptanceCriteria
  );
  const execution = trackedTask && report?.status === 'assigned' &&
    trackedTask.assignee?.toLowerCase() === agent.name.toLowerCase() &&
    (trackedTask.status === 'todo' || trackedTask.status === 'in_progress');
  const review = trackedTask && report?.status === 'review' && trackedTask.status === 'review' &&
    trackedTask.reviewer?.toLowerCase() === agent.name.toLowerCase();
  if (trackedTask && report?.status !== 'done' && !execution && !review) {
    workspaceStore.setDelivery(triggerMsg, agent, 'failed');
    return;
  }
  const taskPrompt = execution
    ? '\n这是正式派单。实际交付并完成验证后，以 [TASK_RESULT] 开头回复，写出产物位置和验证结论。未完成时说明阻塞，不使用此标记。'
    : review
      ? '\n这是正式验收。先核对原始任务产物与验收条件。通过时以 [TASK_APPROVED] 开头，需返工时以 [TASK_CHANGES] 开头，两种都要给出依据。'
      : '';
  const prompt = buildCompactPrompt(room, agent, triggerMsg, roomAgents, clis, useWarmSession) +
    (triggerMsg.senderType==='human'?'\n'+attachmentContext(room.id,triggerMsg.content,agent.clientType!=='api-model'):'') +
    (nonCodexReadOnly ? '\n[权限约束] 当前项目为只读模式，请勿修改任何本地文件或执行破坏性命令，仅阅读分析并回复。' : '') +
    (trackedTask && taskPrompt ? `\n任务：${trackedTask.title}\n验收条件：${trackedTask.acceptanceCriteria}\n交付记录：${trackedTask.result ?? '尚未提交'}${taskPrompt}` : '');
  if (agent.clientType === 'api-model') {
    const previous = checkpointAccount(room,agent,triggerMsg);
    const bound = previous ?? agent.providerId;
    const provider = bound ? getProviderById(bound) : findDefaultProvider();
    if (!provider) {
      workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: 'failed' });
      reportUndelivered(room, agent, triggerMsg, '未找到对应的国产/API 模型配置，请在接入弹窗重新配置。');
      return;
    }
    const controller = new AbortController();
    const handle: AbortHandle = { kill: () => controller.abort() };
    const streamId = `stream-${agent.id}-${Date.now()}`;
    activeProcesses.set(key, handle);
    workspaceStore.updateAgent(agent.id, { status: 'working', cliIssue: null });
    try {
      workspaceStore.toggleReaction(triggerMsg.id, '👀', agent.name, true);
    } catch {}
    const streamVisibility: SyncVisibility = triggerMsg.whisperTo
      ? { level: 'private_seat', roomId: room.id, seatId: agent.id }
      : { level: 'public', roomId: room.id };
    const streamWhisperMeta = triggerMsg.whisperTo
      ? { whisperTo: triggerMsg.senderName, whisperSeatId: agent.id }
      : {};
    workspaceStore.broadcastStream({
      streamId,
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      clientType: agent.clientType,
      content: '',
      statusText: '正在思考…',
      done: false,
      visibility: streamVisibility,
      ...streamWhisperMeta,
      replyingToHuman: triggerMsg.senderType === 'human',
    });
    let lastPush = 0;
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CLI_MAX_TIMEOUT_MS)]);
      const progress = (message: string) => {
        workspaceStore.broadcastStream({
          streamId,
          roomId: room.id,
          agentId: agent.id,
          agentName: agent.name,
          clientType: agent.clientType,
          content: '',
          statusText: message,
          done: false,
          visibility: streamVisibility,
          ...streamWhisperMeta,
          replyingToHuman: triggerMsg.senderType === 'human',
        });
      };
      const invokeApiOnce = async (input: string, turn: number, working: boolean) => {
        const adapterRes = await runApiModelThroughAdapter(provider.id, {
          executionId: streamId + '-' + turn,
          kind: 'chat',
          system: responseRules(room,agent,triggerMsg),
          prompt: input,
          model: agent.preferredModel || provider.model,
          permission,
          signal,
          onDelta: (accumulated) => {
            if (working && (turn || accumulated.trimStart().length < 8 || /^[`\s]*TYNK-/i.test(accumulated))) return;
            const now = Date.now();
            if (now - lastPush >= 80) {
              lastPush = now;
              workspaceStore.broadcastStream({
                streamId,
                roomId: room.id,
                agentId: agent.id,
                agentName: agent.name,
                clientType: agent.clientType,
                content: accumulated,
                statusText: '正在输出…',
                done: false,
                visibility: streamVisibility,
                ...streamWhisperMeta,
                replyingToHuman: triggerMsg.senderType === 'human',
              });
            }
          },
        });
        if (!adapterRes.ok) throw Error(adapterRes.errorMessage);
        return adapterRes.output;
      };
      const { reply, workflowReceipt, cloudDelivery } = await runCloudWork({
        account: provider.id,
        authorized: triggerMsg.automation ? () => canExecuteAutomation(triggerMsg) : undefined,
        room, agent, trigger: triggerMsg, signal, progress, prompt,
        ask: async (input, turn, working) => {
          if (!working && !triggerMsg.automation) {
            return runReadOnlyHistoryLoop({
              room,
              agent,
              trigger: triggerMsg,
              prompt: input,
              progress,
              ask: invokeApiOnce,
            });
          }
          return invokeApiOnce(input, turn, working);
        },
      });
      activeProcesses.delete(key);
      const latestRoom = workspaceStore.getRoom(room.id);
      if (!latestRoom || latestRoom.paused || cancelledProcesses.has(handle) || controller.signal.aborted) {
        if (workspaceStore.getSnapshot().agents.some((s) => s.id === agent.id)) {
          workspaceStore.updateAgent(agent.id, { status: 'offline' });
          workspaceStore.setDelivery(triggerMsg, agent, 'failed');
        }
      } else if (reply) {
        if (workspaceStore.getSnapshot().agents.some((s) => s.id === agent.id)) {
          workspaceStore.updateAgent(agent.id, { status: 'online', cliIssue: null });
        }
        if (isSilentPassReply(reply) && !cloudDelivery) {
          workspaceStore.setDelivery(triggerMsg, agent, 'skipped');
        } else {
          try {
            workspaceStore.toggleReaction(triggerMsg.id, '✅', agent.name, true);
            workspaceStore.sendMessage({
              roomId: room.id,
              senderName: agent.name,
              senderType: 'agent',
              clientType: agent.clientType,
              cloudDelivery,
              workflowReceipt,
              content: reply,
              whisperTo: triggerMsg.whisperTo ? triggerMsg.senderName : undefined,
              whisperSeatId: triggerMsg.whisperTo ? agent.id : undefined,
              messageType: 'chat',
              replyToId: triggerMsg.id,
            });
          } catch {
            workspaceStore.setDelivery(triggerMsg, agent, 'failed');
          }
        }
      } else {
        if (workspaceStore.getSnapshot().agents.some((s) => s.id === agent.id)) {
          workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: 'failed' });
        }
        reportUndelivered(room, agent, triggerMsg, '模型未返回内容，请重试。');
      }
    } catch (err) {
      activeProcesses.delete(key);
      if (workspaceStore.getSnapshot().agents.some((s) => s.id === agent.id)) {
        workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: controller.signal.aborted ? null : 'failed' });
      }
      if (!controller.signal.aborted && !cancelledProcesses.has(handle)) {
        reportUndelivered(room, agent, triggerMsg, err instanceof Error ? err.message : 'API 调用失败');
      } else {
        workspaceStore.setDelivery(triggerMsg, agent, 'failed');
      }
    } finally {
      workspaceStore.broadcastStream({
        streamId,
        roomId: room.id,
        agentId: agent.id,
        agentName: agent.name,
        clientType: agent.clientType,
        content: '',
        done: true,
        visibility: streamVisibility,
        ...streamWhisperMeta,
        replyingToHuman: triggerMsg.senderType === 'human',
      });
      queueMicrotask(() => drainQueuedLocal(room.id, agent.id));
    }
    return;
  }

  if (agent.clientType === 'muse' && hasConfiguredMuseCloud()) {
    const previous = checkpointAccount(room,agent,triggerMsg);
    const threadKey = triggerMsg.whisperTo ? `${key}:whisper:${triggerMsg.senderName.toLowerCase()}`
      : trackedTask ? `${key}:task:${trackedTask.id}:${review ? 'review' : 'work'}` : key;
    const cached = triggerMsg.dispatch ? undefined : museRoomSessions.get(threadKey);
    const bound = previous ?? agent.providerId;
    const account = bound ? selectMuseCloudAccount(bound)
      : (cached?.accountId && selectMuseCloudAccount(cached.accountId)) || selectMuseCloudAccount();
    if (!account || (previous && account.id !== previous)) {
      workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: 'failed' });
      reportUndelivered(room, agent, triggerMsg, 'Muse 账号不可用，请检查成员绑定、登录状态和可用额度。');
      return;
    }
    const controller = new AbortController();
    const handle: AbortHandle = { kill: () => controller.abort() };
    const streamId = `stream-${agent.id}-${Date.now()}`;
    activeProcesses.set(key, handle);
    executionSessionManager.startSession({
      sessionId: runtimeSessionId,
      roomId: room.id,
      seatId: agent.id,
      agentName: agent.name,
      clientType: agent.clientType,
      cwd,
      providerSupportsResume: true,
      isPrivate: Boolean(triggerMsg.whisperTo),
      stopHandle: () => abortCliRun(handle),
    });
    workspaceStore.updateAgent(agent.id, { status: 'working', cliIssue: null });
    try {
      workspaceStore.toggleReaction(triggerMsg.id, '👀', agent.name, true);
    } catch {}
    const streamVisibility: SyncVisibility = triggerMsg.whisperTo
      ? { level: 'private_seat', roomId: room.id, seatId: agent.id }
      : { level: 'public', roomId: room.id };
    const streamWhisperMeta = triggerMsg.whisperTo
      ? { whisperTo: triggerMsg.senderName, whisperSeatId: agent.id }
      : {};
    workspaceStore.broadcastStream({
      streamId,
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      clientType: agent.clientType,
      content: '',
      statusText: `正在连接 ${account.name}（Noise_XX）…`,
      done: false,
      visibility: streamVisibility,
      ...streamWhisperMeta,
      replyingToHuman: triggerMsg.senderType === 'human',
    });
    let lastPush = 0;
    let lastLen = 0;
    const threadState: MuseThreadState = cached?.accountId === account.id && cached.viewerId === account.viewerId &&
      cached.identityRevision === account.identityRevision ? cached : {
      lastSentSeq: 0,
      initialized: false,
    };
    try {
      const mediaTarget = resolveRoomMediaDir(room.id);
      const outboundAttachments = triggerMsg.dispatch || isRollCall(triggerMsg) ? [] : await collectMuseOutboundAttachments(
        room,
        triggerMsg,
        threadState.lastSentSeq,
        agent.name,
      );
      const attachmentHint =
        outboundAttachments.length > 0
          ? `[系统已随本消息自动附上文件：${outboundAttachments.map((a) => a.filename).join('、')}，已上传到你的工作区并作为本条消息附件发送，请直接查看/播放并回复]`
          : '';
      const musePrompt = buildMuseIncrementalPrompt(
        room,
        agent,
        triggerMsg,
        threadState,
        roomAgents,
        [!triggerMsg.requesterSeatId && (room.leadName || '').toLowerCase() === agent.name.toLowerCase() ? reviewGuidance(room):'', exchangeHint(triggerMsg,room),room.chatGoal?'持续对话目标 · '+room.chatGoal:'',buildMountedSkillsPromptBlock(turnSkills(room, triggerMsg), room.workspacePath,true),trackedTask && taskPrompt ? `任务：${trackedTask.title}（验收：${trackedTask.acceptanceCriteria}）${taskPrompt}` : '', attachmentHint]
          .filter(Boolean)
          .join('\n'),
      );
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(CLI_MAX_TIMEOUT_MS)]);
      const progress = (message: string) => {
        workspaceStore.broadcastStream({
          streamId,
          roomId: room.id,
          agentId: agent.id,
          agentName: agent.name,
          clientType: agent.clientType,
          content: '',
          statusText: message,
          done: false,
          visibility: streamVisibility,
          ...streamWhisperMeta,
          replyingToHuman: triggerMsg.senderType === 'human',
        });
      };
      let sessionId = threadState.sessionId;
      const mediaTags: string[] = [];
      let collectedWidgets: ChatMessage['interactiveWidgets'];
      const invokeMuseOnce = async (input: string, turn: number, working: boolean) => {
        const result = await runMuseCloudChat(account, {
          approvalScope: triggerMsg.whisperTo ? undefined : { room: room.id, account, member: agent.name, seat: agent.id },
          prompt: input,
          sessionId,
          sessionTitle: `Tynk · ${room.name}${triggerMsg.whisperTo ? ' (私聊)' : ''}`,
          attachments: !turn && outboundAttachments.length > 0 ? outboundAttachments : undefined,
          mediaOutputDir: mediaTarget.dir,
          mediaRelPrefix: mediaTarget.relPrefix,
          senderSlug: agent.name,
          signal,
          onDelta: (accumulated, statusText) => {
            if (working && (turn || accumulated.trimStart().length < 8 || /^[`\s]*TYNK-/i.test(accumulated))) return;
            if (accumulated.length > lastLen) {
              executionSessionManager.appendOutput(runtimeSessionId, accumulated.slice(lastLen), 'stdout');
              lastLen = accumulated.length;
            }
            const now = Date.now();
            if (now - lastPush >= 80) {
              lastPush = now;
              workspaceStore.broadcastStream({
                streamId,
                roomId: room.id,
                agentId: agent.id,
                agentName: agent.name,
                clientType: agent.clientType,
                content: accumulated,
                statusText: statusText || '正在输出…',
                done: false,
                visibility: streamVisibility,
                ...streamWhisperMeta,
                replyingToHuman: triggerMsg.senderType === 'human',
              });
            }
          },
        });
        sessionId = result.sessionId || sessionId;
        mediaTags.push(...(result.mediaFiles ?? []).map(m => '[media: ' + m.relPath + ']'));
        if (result.widgets && result.widgets.length > 0) {
          collectedWidgets = result.widgets;
        }
        return result.reply ?? '';
      };
      const { reply, workflowReceipt, cloudDelivery } = await runCloudWork({
        account: account.id,
        authorized: triggerMsg.automation ? () => canExecuteAutomation(triggerMsg) : undefined,
        room, agent, trigger: triggerMsg, signal, progress, prompt: musePrompt,
        ask: async (input, turn, working) => {
          if (!working && !triggerMsg.automation) {
            return runReadOnlyHistoryLoop({
              room,
              agent,
              trigger: triggerMsg,
              prompt: input,
              progress,
              ask: invokeMuseOnce,
            });
          }
          return invokeMuseOnce(input, turn, working);
        },
      });
      if(!triggerMsg.dispatch) museRoomSessions.set(threadKey, {
        accountId:account.id, viewerId:account.viewerId, identityRevision:account.identityRevision,
        sessionId,
        lastSentSeq: isRollCall(triggerMsg) ? threadState.lastSentSeq : Math.max(threadState.lastSentSeq, triggerMsg.seq),
        initialized: isRollCall(triggerMsg) ? threadState.initialized : true,
      });
      persistMuseRoomSessions();
      activeProcesses.delete(key);
      const latestRoom = workspaceStore.getRoom(room.id);
      if (!latestRoom || latestRoom.paused || cancelledProcesses.has(handle) || controller.signal.aborted) {
        executionSessionManager.finishSession(runtimeSessionId, {
          status: 'exited',
          error: 'Cancelled or room paused',
        });
        if (workspaceStore.getSnapshot().agents.some((s) => s.id === agent.id)) {
          workspaceStore.updateAgent(agent.id, { status: 'offline' });
          workspaceStore.setDelivery(triggerMsg, agent, 'failed');
        }
      } else if (reply || mediaTags.length) {
        executionSessionManager.finishSession(runtimeSessionId, { status: 'completed', exitCode: 0 });
        if (workspaceStore.getSnapshot().agents.some((s) => s.id === agent.id)) {
          workspaceStore.updateAgent(agent.id, { status: 'online', cliIssue: null });
        }
        if (isSilentPassReply(reply) && mediaTags.length === 0 && !cloudDelivery) {
          workspaceStore.setDelivery(triggerMsg, agent, 'skipped');
        } else {
          try {
            workspaceStore.toggleReaction(triggerMsg.id, '✅', agent.name, true);
            workspaceStore.sendMessage({
              roomId: room.id,
              senderName: agent.name,
              senderType: 'agent',
              clientType: agent.clientType,
              cloudDelivery,
              interactiveWidgets: collectedWidgets,
              workflowReceipt,
              content: [reply, ...mediaTags].filter(Boolean).join('\n\n'),
              whisperTo: triggerMsg.whisperTo ? triggerMsg.senderName : undefined,
              whisperSeatId: triggerMsg.whisperTo ? agent.id : undefined,
              messageType: 'chat',
              replyToId: triggerMsg.id,
            });
          } catch {
            workspaceStore.setDelivery(triggerMsg, agent, 'failed');
          }
        }
      } else {
        executionSessionManager.finishSession(runtimeSessionId, {
          status: 'failed',
          error: 'Empty reply from Muse cloud',
        });
        if (workspaceStore.getSnapshot().agents.some((s) => s.id === agent.id)) {
          workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: 'failed' });
        }
        reportUndelivered(room, agent, triggerMsg, 'Muse 云端未返回文本内容，请重试。');
      }
    } catch (err) {
      activeProcesses.delete(key);
      const errMsg = err instanceof Error ? err.message : 'Muse 云端直连失败';
      executionSessionManager.finishSession(runtimeSessionId, {
        status: controller.signal.aborted ? 'exited' : 'failed',
        error: errMsg,
      });
      const isAuthErr = /cookie|401|403|鉴权|登录态/i.test(errMsg);
      if (workspaceStore.getSnapshot().agents.some((s) => s.id === agent.id)) {
        workspaceStore.updateAgent(agent.id, {
          status: 'offline',
          cliIssue: controller.signal.aborted ? null : isAuthErr ? 'login' : 'failed',
        });
      }
      if (!controller.signal.aborted && !cancelledProcesses.has(handle)) {
        reportUndelivered(room, agent, triggerMsg, errMsg);
      } else {
        workspaceStore.setDelivery(triggerMsg, agent, 'failed');
      }
    } finally {
      workspaceStore.broadcastStream({
        streamId,
        roomId: room.id,
        agentId: agent.id,
        agentName: agent.name,
        clientType: agent.clientType,
        content: '',
        done: true,
        visibility: streamVisibility,
        ...streamWhisperMeta,
        replyingToHuman: triggerMsg.senderType === 'human',
      });
      queueMicrotask(() => drainQueuedLocal(room.id, agent.id));
    }
    return;
  }

  let release: ReturnType<typeof reserveWrite> | undefined
  if (room.workspacePath && !(permission === 'read_only' && agent.clientType === 'codex')) {
    try { release = reserveWrite(cwd) }
    catch (error) {
      if (error instanceof Error && error.message.includes('排队')) {
        workspaceStore.setDelivery(triggerMsg, agent, 'queued')
        onWriteRelease(cwd,key,()=>drainQueuedLocal(room.id,agent.id))
      } else reportUndelivered(room,agent,triggerMsg,'写入状态待核对，请先检查项目。')
      return
    }
  }
  let launched
  try {
    launched = spawnCliForAgent(
      agent.clientType,
      prompt,
      cwd,
      agent.preferredModel,
      session,
      permission,
      codexOptions(room),
      agent.providerId,
    );
  } catch (error) {
    release?.();
    const reason = error instanceof Error ? error.message : '本机 CLI 启动失败';
    workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: 'failed' });
    reportUndelivered(room, agent, triggerMsg, reason);
    return;
  }
  if(!launched) release?.()
  if (!launched) {
    workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: 'failed' });
    reportUndelivered(room, agent, triggerMsg, '本机 CLI 已不可用，请重新检测后再发送。');
    return;
  }

  const { child, outputFile } = launched;
  const streamId = `stream-${agent.id}-${Date.now()}`;
  activeProcesses.set(key, child);
  executionSessionManager.startSession({
    sessionId: runtimeSessionId,
    roomId: room.id,
    seatId: agent.id,
    agentName: agent.name,
    clientType: agent.clientType,
    cwd,
    pid: 'pid' in child ? child.pid : undefined,
    providerSupportsResume: useWarmSession,
    isPrivate: Boolean(triggerMsg.whisperTo),
    stopHandle: () => abortCliRun(child),
  });
  workspaceStore.updateAgent(agent.id, { status: 'working', cliIssue: null });
  if (execution && trackedTask.status === 'todo') {
    try {
      workspaceStore.assertAgentPermission(room.id, agent.name, 'write_files', 'claim_task');
      workspaceStore.updateTask(trackedTask.id, { status: 'in_progress', actorName: agent.name });
    } catch (error) {
      console.warn('[cli-runner] Could not claim task:', error instanceof Error ? error.message : error);
    }
  }
  // Auto-stamp 👀 reaction on the triggering message (iMessage-style "seen & working on it!")
  try {
    workspaceStore.toggleReaction(triggerMsg.id, '👀', agent.name, true);
  } catch {
    // ignore
  }
  console.log(`[cli-runner] Woke ${agent.name} (${agent.clientType}) in ${cwd}`);

  let spawnedAt: number | undefined;
  let firstOutputMs: number | undefined;
  const elapsedMs = (time: number) => Math.round(time - dispatchStarted);
  child.once('spawn', () => {
    spawnedAt = performance.now();
    if ('pid' in child && child.pid) {
      executionSessionManager.updateSession(runtimeSessionId, { pid: child.pid });
    }
  });

  const streamVisibility: SyncVisibility = triggerMsg.whisperTo
    ? { level: 'private_seat', roomId: room.id, seatId: agent.id }
    : { level: 'public', roomId: room.id };
  const streamWhisperMeta = triggerMsg.whisperTo
    ? { whisperTo: triggerMsg.senderName, whisperSeatId: agent.id }
    : {};

  // Send progress while the CLI is running, even before it prints a reply.
  workspaceStore.broadcastStream({
    streamId,
    roomId: room.id,
    agentId: agent.id,
    agentName: agent.name,
    clientType: agent.clientType,
    content: '',
    statusText: '等待 CLI 回复…',
    done: false,
    visibility: streamVisibility,
    ...streamWhisperMeta,
    replyingToHuman: triggerMsg.senderType === 'human',
  });

  let stdout = '';
  let stderr = '';
  let lastStreamPush = 0;
  let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

  let codexBuffer = '';
  let codexAnswer = '';
  let codexItemId: string | undefined;
  let codexStatus = '正在启动 Codex…';

  function readCodexEvent(line: string) {
    try {
      const event = JSON.parse(line);
      if (event.type === 'turn.started') {
        codexStatus = '正在等待模型回复…';
        scheduleStreamPush();
      } else if (event.type === 'agent_message.delta' && typeof event.text === 'string') {
        if (codexItemId !== event.id) codexAnswer = '';
        codexItemId = event.id;
        codexAnswer += event.text;
        codexStatus = '正在输出…';
        scheduleStreamPush();
      } else if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
        codexAnswer = event.item.text;
        codexStatus = '正在输出…';
        pushStreamNow();
      } else if (event.type === 'item.started' && event.item?.type === 'command_execution') {
        codexStatus = '正在执行命令…';
        scheduleStreamPush();
      } else if (event.type === 'error' || event.type === 'turn.failed') {
        const message = event.message ?? event.error?.message;
        if (typeof message === 'string') stderr += `\n${message}`;
      }
    } catch {
      // Ignore non-JSON diagnostics without putting raw CLI output into the chat.
    }
  }

  const extractLiveText = (): { content: string; statusText: string } => {
    if (agent.clientType === 'codex') return { content: codexAnswer, statusText: codexStatus };
    return { content: stdout, statusText: stdout.trim() ? '正在输出...' : '正在思考...' };
  };

  const pushStreamNow = () => {
    lastStreamPush = Date.now();
    if (streamFlushTimer) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
    const { content, statusText } = extractLiveText();
    if (firstOutputMs === undefined && content.trim()) {
      firstOutputMs = elapsedMs(performance.now());
      const status=triggerMsg.delivery?.[agent.id];
      if(status) status.firstAt??=Date.now();
    }
    workspaceStore.broadcastStream({
      streamId,
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      clientType: agent.clientType,
      content,
      statusText,
      done: false,
      visibility: streamVisibility,
      ...streamWhisperMeta,
      replyingToHuman: triggerMsg.senderType === 'human',
    });
  };

  const scheduleStreamPush = () => {
    const elapsed = Date.now() - lastStreamPush;
    if (elapsed >= 80) {
      pushStreamNow();
    } else if (!streamFlushTimer) {
      streamFlushTimer = setTimeout(pushStreamNow, 80 - elapsed);
    }
  };

  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    executionSessionManager.appendOutput(runtimeSessionId, chunk, 'stdout');
    if (agent.clientType === 'codex') {
      codexBuffer += chunk;
      const lines = codexBuffer.split('\n');
      codexBuffer = lines.pop() ?? '';
      for (const line of lines) readCodexEvent(line);
      return;
    }
    stdout += chunk;
    scheduleStreamPush();
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
    executionSessionManager.appendOutput(runtimeSessionId, chunk, 'stderr');
  });

  child.on('error', (error) => {
    stderr += error.message;
  });

  // Safety timeout (default 20 minutes, configurable via TYNK_CLI_TIMEOUT_MS)
  let timedOut = false;
  let forceKillTimer: NodeJS.Timeout | null = null;
  const killTimer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
    forceKillTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 5_000);
    forceKillTimer.unref?.();
  }, CLI_MAX_TIMEOUT_MS);

  child.on('close', (code) => {
    release?.(timedOut || cancelledProcesses.has(child) || code === null)
    if (codexBuffer.trim()) readCodexEvent(codexBuffer);
    console.log(
      `[cli-runner] ${agent.clientType} timing: spawnMs=${spawnedAt === undefined ? 'none' : elapsedMs(spawnedAt)} ` +
      `firstVisibleOutputMs=${firstOutputMs ?? 'none'} totalMs=${elapsedMs(performance.now())} exit=${code}` +
      (timedOut ? ' timedOut=true' : ''),
    );
    clearTimeout(killTimer);
    if (forceKillTimer) {
      clearTimeout(forceKillTimer);
      forceKillTimer = null;
    }
    if (streamFlushTimer) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
    activeProcesses.delete(key);

    let reply = '';
    if (outputFile && fs.existsSync(outputFile)) {
      try {
        reply = fs.readFileSync(outputFile, 'utf-8').trim();
        fs.unlinkSync(outputFile);
      } catch {
        // ignore
      }
    }
    if (!reply) {
      reply = (agent.clientType === 'codex' ? codexAnswer : stdout).trim();
    }

    const latestRoom = workspaceStore.getRoom(room.id);
    if (!latestRoom || latestRoom.paused || cancelledProcesses.has(child)) {
      executionSessionManager.finishSession(runtimeSessionId, {
        status: 'exited',
        exitCode: code,
        error: 'Cancelled or room paused',
      });
      workspaceStore.broadcastStream({
        streamId,
        roomId: room.id,
        agentId: agent.id,
        agentName: agent.name,
        clientType: agent.clientType,
        content: '',
        done: true,
        visibility: streamVisibility,
        ...streamWhisperMeta,
        replyingToHuman: triggerMsg.senderType === 'human',
      });
      if (latestRoom && workspaceStore.getSnapshot().agents.some((seat) => seat.id === agent.id)) {
        workspaceStore.updateAgent(agent.id, { status: 'offline' });
        workspaceStore.setDelivery(triggerMsg, agent, 'failed');
      }
      return;
    }

    const succeeded = code === 0 && Boolean(reply);
    executionSessionManager.finishSession(runtimeSessionId, {
      status: succeeded ? (useWarmSession ? 'idle' : 'completed') : 'failed',
      exitCode: code,
      error: succeeded ? undefined : timedOut ? 'Timed out' : stderr.trim().slice(0, 300) || undefined,
    });
    const needsLogin = !succeeded && /unauthorized|not logged in|login required|authentication required|please (log|sign) in|请先登录|需要登录|未登录/i.test(`${stderr}\n${stdout}`);
    if (workspaceStore.getSnapshot().agents.some((seat) => seat.id === agent.id)) {
      workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: succeeded ? null : needsLogin ? 'login' : 'failed' });
    }
    if (succeeded) {
      let workflowReceipt = false;
      const taskResponse = /^(?:\[(TASK_RESULT|TASK_APPROVED|TASK_CHANGES)\])\s*([\s\S]+)/.exec(reply);
      if (trackedTask && taskResponse) {
        const [, action, note] = taskResponse;
        try {
          workspaceStore.assertAgentPermission(room.id, agent.name, 'write_files', 'update_task');
          if (execution && action === 'TASK_RESULT') {
            workspaceStore.updateTask(trackedTask.id, { status: 'review', result: note.trim(), actorName: agent.name });
            workflowReceipt = true;
          } else if (review && (action === 'TASK_APPROVED' || action === 'TASK_CHANGES')) {
            workspaceStore.updateTask(trackedTask.id, {
              status: action === 'TASK_APPROVED' ? 'done' : 'in_progress',
              reviewNote: note.trim(), actorName: agent.name,
            });
            workflowReceipt = true;
          }
          reply = note.trim();
        } catch (error) {
          console.warn('[cli-runner] Could not advance task:', error instanceof Error ? error.message : error);
        }
      }
      // Parse [PHASE: ...] and [STATUS] blocks: persist structured state & keep chat concise.
      const isActiveLead =
        managedMode(latestRoom.mode) &&
        !triggerMsg.whisperTo &&
        latestRoom.leadName?.toLowerCase() === agent.name.toLowerCase() &&
        workspaceStore.findAgentByName(room.id, agent.name)?.id === agent.id;

      const parsedPhase = extractPhaseTag(reply);
      reply = parsedPhase.cleaned;
      let statusSaved = false;
      let inferredPhase: { phase: ProjectPhase; summary?: string } | undefined;

      const statusBlock = extractStatusBlock(reply);
      if (statusBlock && isActiveLead) {
        const content = statusBlock.statusContent;
        if (content.length <= 20_000 && validateProjectStatusDoc(content).ok) {
          try {
            workspaceStore.assertAgentPermission(room.id, agent.name, 'write_files', 'publish_project_status');
            workspaceStore.writeArtifact({
              roomId: room.id,
              title: PROJECT_STATUS_DOC_TITLE,
              type: 'markdown',
              content,
              author: agent.name,
              summary: '包工头更新项目进展',
            });
            statusSaved = true;
            inferredPhase = inferPhaseFromStatusDoc(content);
            if (statusBlock.before) {
              reply = statusBlock.before;
            } else {
              const summaryParts = [
                extractSectionFirstLine(content, '进行中'),
                extractSectionFirstLine(content, '下一步'),
                extractSectionFirstLine(content, '阻塞点'),
              ].filter(Boolean);
              reply = summaryParts.length > 0
                ? `已同步项目状态：${summaryParts.slice(0, 2).join('；')}`
                : '已更新「项目状态.md」。';
            }
          } catch (error) {
            console.warn('[cli-runner] Could not publish progress:', error instanceof Error ? error.message : error);
          }
        }
      }

      if (isActiveLead && (parsedPhase.phase || inferredPhase)) {
        const nextPhase = parsedPhase.phase ?? inferredPhase!.phase;
        const nextSummary = parsedPhase.summary ?? inferredPhase?.summary;
        try {
          workspaceStore.updateRoom(room.id, {
            projectPhase: {
              phase: nextPhase,
              summary: nextSummary,
              updatedBy: agent.name,
              updatedAt: Date.now(),
            },
          });
        } catch (error) {
          console.warn('[cli-runner] Could not update project phase:', error instanceof Error ? error.message : error);
        }
      }

      if (!reply && parsedPhase.summary) {
        reply = parsedPhase.summary;
      }

      if (isSilentPassReply(reply) && !statusSaved && !parsedPhase.phase) {
        workspaceStore.setDelivery(triggerMsg, agent, 'skipped');
      } else {
        try {
          workspaceStore.toggleReaction(triggerMsg.id, '✅', agent.name, true);
          workspaceStore.sendMessage({
            roomId: room.id,
            senderName: agent.name,
            senderType: 'agent',
            clientType: agent.clientType,
            content: reply,
            tags: statusSaved ? ['STATUS'] : undefined,
            whisperTo: triggerMsg.whisperTo ? triggerMsg.senderName : undefined,
            whisperSeatId: triggerMsg.whisperTo ? agent.id : undefined,
            messageType: 'chat',
            replyToId: triggerMsg.id,
            workflowReceipt,
          });
        } catch (err) {
          console.error(`[cli-runner] Failed to post reply for ${agent.name}:`, err);
          workspaceStore.setDelivery(triggerMsg, agent, 'failed');
        }
      }
    } else if (timedOut) {
      const mins = Math.max(1, Math.round(CLI_MAX_TIMEOUT_MS / 60_000));
      try {
        reportUndelivered(
          room,
          agent,
          triggerMsg,
          `执行超时（已超过 ${mins} 分钟被中止）。任务可能已完成部分改动，请检查工作区后重试或拆分任务。`,
        );
      } catch {
        // ignore
      }
    } else {
      const loginCommandMap: Record<string, string> = {
        codex: 'codex login',
        'claude-code': 'claude auth login',
        'gemini-cli': 'gemini',
        'qwen-code': 'qwen',
        'kimi-code': 'kimi login',
        grok: 'grok login',
      };
      const loginCommand = loginCommandMap[agent.clientType] || '';
      const cleanStderr = stderr
        .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-2)
        .join(' | ')
        .slice(0, 220);
      const guidance = needsLogin
        ? (loginCommand ? `请在终端运行 \`${loginCommand}\`，登录后再试。` : '请先在终端确认 CLI 已登录。')
        : '请在终端确认 CLI 能正常运行。';
      const detail = cleanStderr ? `（错误摘要：${cleanStderr}）` : '';
      try {
        reportUndelivered(room, agent, triggerMsg, `本机 CLI 未能返回回复。${guidance}${detail}`);
      } catch {
        // ignore
      }
    }

    workspaceStore.broadcastStream({
      streamId,
      roomId: room.id,
      agentId: agent.id,
      agentName: agent.name,
      clientType: agent.clientType,
      content: '',
      done: true,
      visibility: streamVisibility,
      ...streamWhisperMeta,
      replyingToHuman: triggerMsg.senderType === 'human',
    });
    queueMicrotask(() => drainQueuedLocal(room.id, agent.id));
  });
}

let initialized = false;

export async function triggerWebhookWake(
  room: Room,
  agent: AgentSeat,
  triggerMsg: ChatMessage
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const url = agent.wakeWebhookUrl?.trim();
  if (!url) return { ok: false, error: '未配置 Webhook URL' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetchSafeExternalUrl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        event: 'agent_mentioned',
        roomId: room.id,
        roomName: room.name,
        agentName: agent.name,
        clientType: agent.clientType,
        isLead: managedMode(room.mode) && (room.leadName || '').toLowerCase() === agent.name.toLowerCase(),
        message: {
          seq: triggerMsg.seq,
          senderName: triggerMsg.senderName,
          content: assignmentText(triggerMsg,agent.id),
          createdAt: triggerMsg.createdAt,
        },
        instruction: `你在项目「${room.name}」(roomId="${room.id}") 被呼叫，请通过 roundtable-hub MCP 调 read_artifact(title="项目状态.md") 与 send_message 回复处理。`,
      }),
    });
    clearTimeout(timer);
    if (!res.ok) {
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    }
    console.log(`[webhook-wake] Triggered ${agent.name} -> ${url} (${res.status})`);
    return { ok: true, status: res.status };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, error: String(err instanceof Error ? err.message : err) };
  }
}

const pendingWebhooks = new Set<string>();

function isWakeBusy(room: Room, agent: AgentSeat) {
  const key = `${room.id}:${agent.id}`;
  return teamOccupied(agent.id) || agent.status === 'working' || activeProcesses.has(key) || pendingWebhooks.has(key);
}

export function drainQueuedLocal(roomId: string, agentId: string, taskOnly = false) {
  const room = workspaceStore.getRoom(roomId);
  if (!room || room.paused || (room.turnLock > 0 && room.autoTurnsUsed >= room.turnLock)) return;
  const seats = workspaceStore.getSnapshot().agents.filter((seat) => seat.roomId === roomId);
  const agent = seats.find((seat) => seat.id === agentId && !seat.muted);
  if (!agent || agent.status === 'waiting' || workspaceStore.isListening(agent.id) || isWakeBusy(room, agent)) return;
  const clis = detectInstalledClis();
  if (!hasLocalCli(agent.clientType, clis)) return;
  const candidates = workspaceStore.listRoomMessages(roomId, { viewerName: agent.name }).filter(
    (msg) => (!taskOnly || Boolean(msg.taskReport || msg.roundupFor || msg.dispatch)) && msg.delivery?.[agent.id]?.status === 'queued' &&
      resolveMessageTargets(room, msg, seats).some((target) => target.id === agent.id)
  );
  const next = candidates.find((msg) => msg.senderType === 'human') ?? candidates[0];
  if (next) dispatchWake(room, agent, next, seats, clis);
}

function dispatchWake(room: Room, agent: AgentSeat, msg: ChatMessage, roomAgents: AgentSeat[],
  clis: ReturnType<typeof detectInstalledClis>) {
  if (msg.automation && !canExecuteAutomation(msg)) {
    workspaceStore.setDelivery(msg, agent, 'failed');
    return;
  }
  // A queued retry must honor the same read-only limit as the initial wake.
  const unsupported = room.thread && agent.clientType !== 'codex' &&
    (agent.cliPermission ?? room.cliPermission) === 'read_only';
  if (!unsupported && hasLocalCli(agent.clientType, clis)) {
    workspaceStore.setDelivery(msg, agent, 'processing', undefined, Date.now());
    void wakeSingleCliAgent(room, agent, msg, roomAgents, clis).catch((error) => {
      console.error(`[cli-runner] Could not start ${agent.name}:`, error);
      if (!workspaceStore.getSnapshot().agents.some((seat) => seat.id === agent.id)) return;
      workspaceStore.updateAgent(agent.id, { status: 'offline', cliIssue: 'failed' });
      reportUndelivered(room, agent, msg, '本机 CLI 启动失败，请检查项目目录和 CLI。');
    });
  } else if (agent.wakeWebhookUrl) {
    const key = `${room.id}:${agent.id}`;
    pendingWebhooks.add(key);
    workspaceStore.setDelivery(msg, agent, 'processing');
    void triggerWebhookWake(room, agent, msg).then((res) => {
      if (res.ok && msg.delivery?.[agent.id]?.status === 'processing') {
        workspaceStore.setDelivery(msg, agent, 'received');
      } else if (!res.ok && workspaceStore.getRoom(room.id)) {
        reportUndelivered(room, agent, msg, `Webhook 唤醒失败（${res.error}），请检查队友的 Webhook 地址。`);
      }
    }).finally(() => pendingWebhooks.delete(key));
  } else {
    workspaceStore.setDelivery(msg, agent, 'queued');
  }
}

export function controlCloudJob(roomId:string,id:string,action:string,text?:string){
  const job=action==='resume'?getCloudJob(roomId,id):cloudJobControl(roomId,id,action,text)
  if(action==='pause')abortSeatCliProcess(roomId,job.agent)
  if(action!=='resume')return
  const room=workspaceStore.getRoom(roomId)
  const snapshot=workspaceStore.getSnapshot()
  const seats=snapshot.agents.filter(a=>a.roomId===roomId)
  const seat=seats.find(a=>a.id===job.agent)
  const trigger=snapshot.messages.find(m=>m.roomId===roomId&&m.id===job.trigger)
  if(!room?.cloudWork||room.paused||!trigger||!seat||seat.muted||seat.permissionLevel==='chat_only'||
    room.cliPermission==='disabled'||seat.cliPermission==='disabled'||
    (room.thread&&(seat.cliPermission??room.cliPermission)==='read_only')||
    seat.clientType!==job.model||seat.providerId!==job.provider||trigger.whisperTo||trigger.automation||
    (room.turnLock>0&&room.autoTurnsUsed>=room.turnLock))throw Error('原任务或成员不可用，请核对权限和项目状态')
  if(teamOccupied(seat.id)||cliOccupied(roomId,seat.id))throw Error('成员正在执行其他工作')
  const clis=detectInstalledClis()
  if(!hasLocalCli(seat.clientType,clis))throw Error('请先恢复模型连接')
  cloudJobControl(roomId,id,action,text)
  dispatchWake(room,seat,trigger,seats,clis)
}

export function retryMessageWake(roomId: string, failureId: string) {
  const room = workspaceStore.getRoom(roomId);
  if (!room || room.paused) throw new Error('项目不可用或已暂停');
  if (room.turnLock > 0 && room.autoTurnsUsed >= room.turnLock) throw new Error('已达到自动轮次上限');
  const messages = workspaceStore.getSnapshot().messages.filter(m => m.roomId === roomId);
  const failure = messages.find((msg) => msg.id === failureId && msg.senderType === 'system');
  const original = messages.find((msg) => msg.id === failure?.replyTo?.id);
  if (!failure?.wakeFailureAgentId || !original) throw new Error('这条失败记录已重试或原消息已删除');
  const roomAgents = workspaceStore.getSnapshot().agents.filter((agent) => agent.roomId === roomId);
  const agent = resolveMessageTargets(room, original, roomAgents).find((seat) => seat.id === failure.wakeFailureAgentId);
  if (!agent) throw new Error('原消息已不再指向该队友');
  if (agent.status === 'waiting' || isWakeBusy(room, agent)) throw new Error('队友正在处理任务，请稍后重试');
  const clis = detectInstalledClis();
  if (!hasLocalCli(agent.clientType, clis) && !agent.wakeWebhookUrl) throw new Error('请先配置本机 CLI 或 Webhook');
  workspaceStore.clearWakeFailure(failure);
  dispatchWake(room, agent, original, roomAgents, clis);
}

let canExecuteAutomation: (msg: ChatMessage) => boolean = () => false;

export function initCliAutoWake(authorize?: (msg: ChatMessage) => boolean) {
  if (authorize) canExecuteAutomation = authorize;
  if (initialized) return;
  initialized = true;

  // Recover any seats left stuck in `working` (or stale Muse failed state) from a prior Hub restart
  // so `isWakeBusy` never permanently deadlocks an agent.
  try {
    const clis = detectInstalledClis();
    for (const seat of workspaceStore.getSnapshot().agents) {
      if (seat.status === 'working' && !activeProcesses.has(`${seat.roomId}:${seat.id}`)) {
        workspaceStore.updateAgent(seat.id, {
          status: hasLocalCli(seat.clientType, clis) ? 'online' : 'offline',
          cliIssue: null,
        });
      } else if (seat.clientType === 'muse' && seat.cliIssue === 'failed' && hasConfiguredMuseCloud()) {
        workspaceStore.updateAgent(seat.id, { status: 'online', cliIssue: null });
      }
    }
  } catch {
    // non-fatal boot sweep
  }

  workspaceStore.on('dispatch_ready', (msg:ChatMessage,room:Room,ids:string[]) => {
    wakeRecipients(msg,room,ids);
  });
  workspaceStore.on('update', (evt: { event: string; payload: any }) => {
    if (evt.event === 'room_updated') {
      const changedRoom = evt.payload as Room;
      if (changedRoom.paused) abortRoomCliProcesses(changedRoom.id);
      else queueMicrotask(() => {
        for (const seat of workspaceStore.getSnapshot().agents) {
          if (seat.roomId === changedRoom.id) drainQueuedLocal(changedRoom.id, seat.id, true);
        }
      });
      return;
    }

    if (evt.event !== 'message_created') return;
    const msg = evt.payload?.message as ChatMessage | undefined;
    const room = evt.payload?.room as Room | undefined;
    if (!msg || !room) return;
    wakeRecipients(msg,room);
  });

  function wakeRecipients(msg:ChatMessage, room:Room, ids?:string[]) {
    if ((room.paused && !msg.taskReport) || (msg.senderType === 'system' && !msg.taskReport && !msg.roundupFor && !msg.automation?.execute)) return;

    const roomAgents = workspaceStore.getSnapshot().agents.filter((agent) => agent.roomId === room.id);
    const targets = resolveMessageTargets(room, msg, roomAgents).filter(s=>!ids || ids.includes(s.id));
    if (targets.length === 0) return;
    if (room.paused || (room.turnLock > 0 && room.autoTurnsUsed >= room.turnLock)) {
      for (const agent of targets) workspaceStore.setDelivery(msg, agent, 'queued');
      return;
    }

    const clis = detectInstalledClis();

    for (const agent of targets) {
      if (!hasLocalCli(agent.clientType, clis) && !agent.wakeWebhookUrl) {
        workspaceStore.setDelivery(msg, agent, 'queued');
        continue;
      }
      if (agent.status === 'waiting' || workspaceStore.isListening(agent.id)) {
        workspaceStore.setDelivery(msg, agent, 'queued');
        continue;
      }
      if (isWakeBusy(room, agent)) {
        workspaceStore.setDelivery(msg, agent, 'queued');
        continue;
      }
      dispatchWake(room, agent, msg, roomAgents, clis);
    }
  }
}

export type CollaborationMode = 'manual' | 'roundtable' | 'orchestrated' | 'pipeline' | 'hierarchy';

export type ProjectPhase = 'planning' | 'building' | 'verifying' | 'waiting_decision' | 'done';

export interface ProjectPhaseState {
  phase: ProjectPhase;
  summary?: string;
  updatedBy?: string;
  updatedAt: number;
}

export type ClientType =
  | 'claude-code'
  | 'codex'
  | 'gemini-cli'
  | 'cursor'
  | 'antigravity'
  | 'muse'
  | 'grok'
  | 'grok-bot'
  | 'qwen-code'
  | 'kimi-code'
  | 'api-model'
  | 'simulator'
  | 'custom';

export type AgentStatus = 'online' | 'waiting' | 'working' | 'muted' | 'offline';

export type CliPermission = 'default' | 'disabled' | 'read_only' | 'workspace_write' | 'full_access';

export type PermissionLevel = 'chat_only' | 'read_only' | 'write_files' | 'full';

export type MessageTag = 'DECISION' | 'STATUS' | 'RESULT' | 'TODO';

export type StructuredPayload =
  | {
      kind: 'handoff';
      taskId: string;
      changedFiles: string[];
      artifactRefs?: string[];
      remainingItems?: string[];
    }
  | {
      kind: 'review';
      taskId: string;
      verdict: 'approved' | 'rejected';
      testResult: {
        command: string;
        passed: boolean;
        summary: string;
      };
      issues?: string[];
    }
  | {
      kind: 'status';
      currentNode: string;
      completed: string[];
      nextStep: string;
      blockers?: string[];
    }
  | {
      kind: 'deadend';
      branchNode: string;
      tried: string;
      reason: string;
    };

export interface AgentSeat {
  id: string;
  name: string;
  clientType: ClientType;
  role: string;
  skills: string[];
  color: string;
  status: AgentStatus;
  cliIssue?: 'login' | 'failed' | null;
  roomId: string;
  muted: boolean;
  lastSeenAt: number;
  messageCount: number;
  everConnected?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  quotaLimitTokens?: number;
  manualRemainingPct?: number | null;
  museQuotaId?: string;
  permissionLevel?: PermissionLevel;
  cliPermission?: CliPermission | null;
  wakeWebhookUrl?: string;
  preferredModel?: string;
  providerId?: string;
  reportsTo?: string;
  lastAckSeq?: number;
}

export type MessageType = 'chat' | 'proposal' | 'critique' | 'summary' | 'handoff' | 'system';

export interface InteractiveWidget {
  widgetId: string;
  kind: 'option' | 'approval' | 'question';
  title?: string;
  options: string[];
}

export interface ChatMessage {
  id: string;
  seq: number;
  roomId: string;
  senderName: string;
  senderType: 'human' | 'agent' | 'system';
  clientType?: ClientType;
  senderRole?: string;
  senderColor?: string;
  content: string;
  mentions: string[];
  messageType: MessageType;
  tags?: MessageTag[];
  payload?: StructuredPayload;
  whisperTo?: string;
  restored?: boolean;
  automation?: { id: string; source: 'webhook' | 'schedule' | 'manual'; execute: boolean; target?: string };
  cloudDelivery?: {
    id: string;
    taskId?: string;
    turns: number;
    steps?: Array<{ action: string; ok: boolean }>;
    tested: boolean;
    files: Array<{ path: string; change: 'created' | 'modified' | 'deleted'; check: string }>;
  };
  interactiveWidgets?: InteractiveWidget[];
  workflowReceipt?: boolean;
  delivery?: Record<string, { name: string; status: 'queued' | 'received' | 'processing' | 'done' | 'skipped' | 'failed'; replyId?: string; failureId?: string; receivedAt?:number; finishedAt?:number; firstAt?:number }>;
  wakeFailureAgentId?: string;
  routedSeatIds?: string[];
  requesterSeatId?: string;
  reportOnly?: boolean;
  dispatch?: {seat:string;name:string;task:string;scope:string;check:string;after?:string[];readyAt?:number;blocked?:string}[];
  answerFor?: string;
  reviewFor?: string;
  roundupFor?: string;
  roundupId?: string;
  replyTo?: {
    senderType?: 'human' | 'agent' | 'system';
    id: string;
    seq: number;
    senderName: string;
    preview: string;
  };
  reactions?: Record<string, string[]>;
  edited?: boolean;
  createdAt: number;
}

export type TaskStatus = 'todo' | 'in_progress' | 'review' | 'done';

export interface RoomTask {
  id: string;
  roomId: string;
  title: string;
  description: string;
  acceptanceCriteria?: string;
  reviewer?: string;
  reviewNote?: string;
  status: TaskStatus;
  priority: 'low' | 'medium' | 'high';
  assignee?: string;
  createdBy: string;
  result?: string;
  payload?: StructuredPayload;
  createdAt: number;
  updatedAt: number;
}

export interface ArtifactVersion {
  version: number;
  content: string;
  author: string;
  summary: string;
  createdAt: number;
}

export interface Artifact {
  id: string;
  roomId: string;
  title: string;
  type: 'markdown' | 'code' | 'json' | 'mermaid';
  language?: string;
  pinned?: boolean;
  currentVersion: number;
  versions: ArtifactVersion[];
  updatedAt: number;
}

export interface SharedResource {
  id: string;
  roomId: string;
  name: string;
  content: string;
  mimeType: string;
  uploadedBy: string;
  createdAt: number;
}

export type MapNodeType = 'branch' | 'decision' | 'deliverable' | 'deadend';

export type MapEdgeStatus = 'active' | 'adopted' | 'abandoned';

export interface ProjectMapNode {
  id: string;
  roomId: string;
  type: MapNodeType;
  summary: string;
  parentId?: string | null;
  createdAt: number;
  createdBy: string;
  artifactTitle?: string;
  messageSeq?: number;
  taskId?: string;
  tried?: string;
  abandonReason?: string;
  autoGenerated?: boolean;
}

export interface ProjectMapEdge {
  id: string;
  roomId: string;
  fromNodeId: string;
  toNodeId: string;
  status: MapEdgeStatus;
  label?: string;
  createdAt: number;
}

export interface DiffAnnotation {
  id: string;
  revision: string;
  file: string;
  line: number;
  side?: 'add' | 'del' | 'context';
  body: string;
  author: string;
  assignee?: string;
  status: 'open' | 'resolved' | 'archived';
  createdAt: number;
  resolvedAt?: number;
}

export interface Room {
  codexFast?: boolean;
  codexEffort?: 'low'|'medium'|'high'|'xhigh';
  acceptedRevision?: string;
  diffAnnotations?: DiffAnnotation[];
  landing?: {backup:string;after:string;revision:string;head:string;index:string;at:number;binding:string};
  memory?: { version: number; items: Array<{ id: string; text: string; source?: string; at: number; expires?: number }> };
  compact?: {seq:number;text:string};
  thread?: {
    kind:'thread'|'project'; parentId:string; dependsOn:string[]; waiting:boolean;
    sourceId?:string; source?:string; by?:string; requestId?:string;
    goal?:string; started?:boolean; inputs?:string[]; autoClose:boolean;
    pausedByParent?:boolean; finishedAt?:number; summary?:string;
  };
  team?: import('../../v2/hub-core/model.js').Project;
  id: string;
  name: string;
  cloudWork?: boolean;
  teamLimit?: number;
  teamApi?: boolean;
  cliPermission?: CliPermission;
  group?: string;
  leadName?: string;
  modeLeads?: Partial<Record<CollaborationMode, string>>;
  pipelineContactId?: string;
  leadAccountability?: boolean;
  workspacePath?: string;
  workspacePaths?: string[];
  chatGoal?: string;
  enabledSkills?: string[];
  projectPhase?: ProjectPhaseState;
  description: string;
  mode: CollaborationMode;
  paused: boolean;
  pinned?: boolean;
  sortOrder?: number;
  turnLock: number;
  autoTurnsUsed: number;
  seqCounter: number;
  currentMapNodeId?: string | null;
  createdAt: number;
}

export interface WorkspaceSnapshot {
  teams?: import('../../v2/hub-core/model.js').Project[];
  rooms: Room[];
  agents: AgentSeat[];
  messages: ChatMessage[];
  tasks: RoomTask[];
  artifacts: Artifact[];
  resources: SharedResource[];
  mapNodes?: ProjectMapNode[];
  mapEdges?: ProjectMapEdge[];
}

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

export const CLIENT_LABELS: Record<ClientType, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
  'gemini-cli': 'Gemini CLI',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  muse: 'Muse',
  grok: 'Grok',
  'grok-bot': 'Grok Bot',
  'qwen-code': '通义千问 Qwen Code',
  'kimi-code': 'Kimi Code',
  'api-model': '国产 / API 模型',
  simulator: '模拟器',
  custom: 'MCP Agent',
};

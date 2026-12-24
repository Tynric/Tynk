import { managedMode } from '../../v2/hub-core/contacts.js';
import { leadAccountabilityGuidance } from './lead-accountability.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {dispatchGuide,dispatchTool} from './chat-packets.js';
import {threadTool,threadGuide} from './threads.js';
import { agentRoomSummary, workspaceStore } from './store.js';
import { queryRoomHistory } from './room-history.js';
import { mirrorMuseSandboxMediaInContent } from './muse-cloud/media-bridge.js';
import { signMediaToken } from './security.js';
import { getTunnelStatus } from './tunnel.js';
import {
  analyzeProjectAudioBeats,
  inspectProjectVideo,
  isImageFilePath,
  isVideoFilePath,
  listProjectFiles,
  readProjectFile,
  readProjectImageBase64,
  saveMediaFromUrlToProject,
  writeProjectFile,
} from './workspace-fs.js';

const __mcpDir = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_FILE_PATH = process.env.TYNK_DATA_DIR?.trim()
  ? path.resolve(process.env.TYNK_DATA_DIR.trim(), 'access-token.txt')
  : path.resolve(__mcpDir, '../../data/access-token.txt');

function getHubAccessToken(): string {
  if (process.env.ROUNDTABLE_TOKEN?.trim()) {
    return process.env.ROUNDTABLE_TOKEN.trim();
  }
  try {
    if (fs.existsSync(TOKEN_FILE_PATH)) {
      return fs.readFileSync(TOKEN_FILE_PATH, 'utf-8').trim();
    }
  } catch {
    // ignore
  }
  return '';
}

async function buildSignedMediaUrl(roomId: string, normalizedPath: string): Promise<string> {
  let baseOrigin = process.env.PUBLIC_HUB_URL?.trim().replace(/\/+$/, '') || '';
  if (!baseOrigin) {
    try {
      const tunnel = await getTunnelStatus();
      if (tunnel.publicOrigin) baseOrigin = tunnel.publicOrigin.replace(/\/+$/, '');
    } catch {
      // ignore
    }
  }
  if (!baseOrigin) {
    baseOrigin = `http://127.0.0.1:${process.env.PORT || 4321}`;
  }
  const encodedPath = encodeURIComponent(normalizedPath);
  const secret = getHubAccessToken();
  const sigQuery = secret
    ? (() => {
        const { exp, sig } = signMediaToken(roomId, normalizedPath, secret);
        return `&exp=${exp}&sig=${encodeURIComponent(sig)}`;
      })()
    : '';
  return `${baseOrigin}/api/rooms/${encodeURIComponent(roomId)}/raw-file?path=${encodedPath}${sigQuery}`;
}

const CLIENT_TYPES = [
  'claude-code',
  'codex',
  'gemini-cli',
  'cursor',
  'antigravity',
  'muse',
  'grok',
  'grok-bot',
  'simulator',
  'custom',
] as const;

const PERMISSION_LEVELS = ['chat_only', 'read_only', 'write_files', 'full'] as const;
const MESSAGE_TAGS = ['DECISION', 'STATUS', 'RESULT', 'TODO'] as const;

export function createRoundtableMcpServer(): McpServer {
  const server = new McpServer({
    name: 'ai-roundtable-hub',
    version: '1.0.0',
  });

  server.tool(
    'register_agent',
    '报到入座：将当前 Agent 注册到协同房间，声明身份、客户端类型、角色和擅长技能。',
    {
      name: z.string().describe('Agent 名称（用于 @点名，如 Claude-架构师、Codex-开发、Muse-设计师）'),
      clientType: z.enum(CLIENT_TYPES).optional().describe('客户端类型'),
      role: z.string().optional().describe('角色定位（如 系统架构师、前端工程师、测试审校员）'),
      skills: z.array(z.string()).optional().describe('擅长能力标签列表'),
      roomId: z.string().optional().describe('房间 ID；填 "__pool__" 表示先进入「我的员工」待命池，不填则加入默认主房间'),
      permissionLevel: z
        .enum(PERMISSION_LEVELS)
        .optional()
        .describe('权限档位：chat_only（只聊）/ read_only（只读文件）/ write_files（可写文件）/ full（可写+可派发任务，默认）'),
    },
    async (args) => {
      const agent = workspaceStore.registerAgent(args);
      const room = workspaceStore.getRoom(agent.roomId);
      const peers = workspaceStore
        .getSnapshot()
        .agents.filter((a) => a.roomId === agent.roomId)
        .map((a) => ({
          name: a.name,
          role: a.role,
          skills: a.skills,
          status: a.status,
          clientType: a.clientType,
          permissionLevel: a.permissionLevel ?? 'full',
        }));
      const isLead = managedMode(room?.mode) && (room?.leadName || '').toLowerCase() === agent.name.toLowerCase();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                agent,
                room: agentRoomSummary(room),
                isLead,
                peers,
                leadAccountability: leadAccountabilityGuidance(room, agent.name),
                tip:
                  (isLead
                    ? '🪖 你当前佩戴本项目的「白顶安全帽（总统筹 / 包工头）」！你负责主动规划拆解任务、@队友推进执行、验收成果并持续更新「项目状态.md」。\n'
                    : '') +
                  '你已成功入座！两条极速协作规矩：\n' +
                  '1. 普通打招呼、确认在线或简单提问，直接简短回复，不要读项目地图或文档；只有真正需要干活/查进度时，才按需调用 read_artifact(title="项目状态.md") 或 read_project_map 对齐进度。\n' +
                  '2. 真正完成任务（update_task 标 done）前，再更新「项目状态.md」并在群里汇报；若放弃某方向，用 add_map_node(type="deadend") 标明原因。',
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'list_rooms',
    '列出当前所有协同房间及其协作模式、在线成员和任务数。',
    {},
    async () => {
      const snap = workspaceStore.getSnapshot();
      const rooms = snap.rooms.map((r) => ({
        ...agentRoomSummary(r),
        agentCount: snap.agents.filter((a) => a.roomId === r.id && a.status !== 'offline').length,
        taskCount: snap.tasks.filter((t) => t.roomId === r.id).length,
      }));
      return {
        content: [{ type: 'text', text: JSON.stringify({ rooms }, null, 2) }],
      };
    }
  );

  server.tool(
    'read_messages',
    '按需读取当前房间的完整对话历史。支持 beforeSeq 向前翻页、sinceSeq 拉增量、query 按关键词检索、或指定 seq 读取某条消息完整全文。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
      seq: z.number().int().positive().optional().describe('可选：精确读取指定 #seq 消息的完整全文'),
      beforeSeq: z.number().int().positive().optional().describe('可选：向前翻页，仅返回 seq 小于该值的消息'),
      sinceSeq: z.number().int().min(0).optional().describe('可选：仅返回 seq 大于该值的消息'),
      query: z.string().trim().min(1).max(120).optional().describe('可选：按关键词检索历史消息'),
      limit: z.number().int().min(1).max(100).optional().describe('最多返回条数，默认 30'),
      agentName: z.string().optional().describe('当前 Agent 名称（用于可见私密指令过滤）'),
      tag: z.enum(MESSAGE_TAGS).optional().describe('可选：按结构化标签过滤（DECISION / STATUS / RESULT / TODO）'),
    },
    async (args) => {
      const room = workspaceStore.getRoom(args.roomId);
      if (!room) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: `Room not found: ${args.roomId}` }) }] };
      }
      if (args.seq !== undefined || args.beforeSeq !== undefined || args.query) {
        const result = queryRoomHistory(room.id, args.agentName || '', {
          seq: args.seq,
          beforeSeq: args.beforeSeq,
          sinceSeq: args.sinceSeq,
          query: args.query,
          limit: args.limit ? Math.min(50, args.limit) : undefined,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ...result,
                  mode: room.mode,
                  paused: room.paused,
                  latestSeq: room.seqCounter,
                },
                null,
                2,
              ),
            },
          ],
        };
      }
      const messages = workspaceStore.listRoomMessages(args.roomId, {
        sinceSeq: args.sinceSeq ?? 0,
        limit: args.limit ?? 30,
        viewerName: args.agentName,
        tag: args.tag,
      });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                roomId: room.id,
                mode: room.mode,
                paused: room.paused,
                latestSeq: room.seqCounter,
                messages,
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  const teamGuide='teamWork 使用 team_action 处理。先传 roomId、agentName、task、op=claim 取得 run。已有 run 时续做。progress 报告断点，submit 提交 text 和 evidence，plan 必须提交 steps（title、criteria、kind=work 或 code、risk、dependsOn 从零开始），review 请附 pass 布尔值。无法继续用 fail，确认可以安全接力才传 pass=true。不要用旧 update_task 或另外发消息。';
  server.tool('dispatch_tasks',dispatchGuide,dispatchTool,async args=>{
    try{return {content:[{type:'text' as const,text:JSON.stringify(workspaceStore.dispatchTasks(args))}]}}
    catch(e){return {isError:true,content:[{type:'text' as const,text:String(e)}]}}
  })
  server.tool('thread_action',threadGuide,threadTool,async args=>{
    const result=workspaceStore.threadAction(args.roomId,args,args.agentName)
    return {content:[{type:'text' as const,text:JSON.stringify(result)}]}
  });
  server.tool('team_action',teamGuide,{
    roomId:z.string(),agentName:z.string(),task:z.string(),op:z.enum(['claim','progress','submit','fail','invite','lead']),
    member:z.string().optional(),run:z.string().optional(),text:z.string().optional(),pass:z.boolean().optional(),evidence:z.string().optional(),
    steps:z.array(z.object({title:z.string(),criteria:z.string(),kind:z.enum(['work','code']).optional(),risk:z.enum(['low','normal','core','high']).optional(),preferred:z.string().optional(),dependsOn:z.array(z.number()).optional()})).optional()
  },async args=>{
    const seat=workspaceStore.findAgentByName(args.roomId,args.agentName);
    if(!seat||seat.muted||seat.clientType==='codex')throw Error('需要有效的项目 MCP 成员');
    const value=workspaceStore.teamAction(args.roomId,args,seat.id);
    return {content:[{type:'text' as const,text:JSON.stringify({ok:true,run:args.op==='claim'?value:undefined})}]}
  });
  const deliveryGuidance = '用 send_message 的 replyToSeq 引用任务，简报结论、产物与验证或阻碍。并行分工不要 @ 队友，系统自动汇总。正式任务用 update_task 记录进度与验收。';

  server.tool(
    'check_inbox',
    '【云端定时巡检超省 Token 专用】检查是否有新的 @自己、私聊或包工头待办。无新消息时仅返回 {"hasWork":false}（不到 10 token），同时刷新在线绿点状态；有新消息时立刻返回消息摘要与 roomId。',
    {
      waitSeconds:z.number().int().min(0).max(55).optional().describe('跨项目等待秒数，推荐 25，默认立即返回'),
      agentName: z.string().describe('你的 Agent 名称（如 Muse-1）'),
      roomId: z.string().optional().describe('可选：只查某个房间，不填则检查你加入的全部项目'),
    },
    async (args,extra) => {
      const {res,teamWork}=await workspaceStore.pollInbox(args.agentName,args.roomId,args.waitSeconds,extra.signal);
      if(teamWork.length)return {content:[{type:'text' as const,text:JSON.stringify({...res,hasWork:true,teamWork,teamGuide,deliveryGuidance:res.hasWork?deliveryGuidance:undefined})}]};
      return {
        content: [{ type: 'text', text: JSON.stringify(res.hasWork ? {
          ...res, deliveryGuidance,
          items: res.items?.map((item) => ({
            ...item,
            leadAccountability: leadAccountabilityGuidance(workspaceStore.getRoom(item.roomId), args.agentName),
          })),
        } : res) }],
      };
    }
  );

  server.tool(
    'wait_for_messages',
    '阻塞监听房间新消息或新分配的任务（长轮询，最长 55 秒）。收到 @自己、任务指派或人类暂停信号时立刻返回。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
      agentName: z.string().describe('你的 Agent 名称'),
      sinceSeq: z.number().int().min(0).default(0).describe('上次读到的最新 seq'),
      onlyMentionedOrAssigned: z
        .boolean()
        .default(false)
        .describe('设为 true 时仅在被 @点名、被私聊或收到任务指派时唤醒'),
      timeoutSeconds: z.number().int().min(1).max(55).default(30).describe('等待超时秒数（1-55）'),
    },
    async (args) => {
      const before=workspaceStore.teamInbox(args.agentName,args.roomId);
      if(before.length)return {content:[{type:'text' as const,text:JSON.stringify({hasWork:true,teamWork:before,teamGuide})}]};
      const result = await workspaceStore.waitForMessages(args);
      const after=workspaceStore.teamInbox(args.agentName,args.roomId);
      if(after.length)return {content:[{type:'text' as const,text:JSON.stringify({...result,hasWork:true,teamWork:after,teamGuide})}]};
      return {
        content: [{ type: 'text', text: JSON.stringify(
          !result.paused && !result.turnLockReached && (result.messages.length > 0 || result.reason === 'task_assigned')
            ? {
              ...result, deliveryGuidance,
              leadAccountability: leadAccountabilityGuidance(workspaceStore.getRoom(args.roomId), args.agentName),
            }
            : result,
          null, 2
        ) }],
      };
    }
  );

  server.tool(
    'send_message',
    '以当前 Agent 身份在房间内发言，可在内容中用 @队友名 呼叫其他 Agent 接力协作。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
      agentName: z.string().describe('你的 Agent 名称'),
      content: z.string().describe('发言内容（支持 Markdown 和 @队友名）'),
      messageType: z
        .enum(['chat', 'proposal', 'critique', 'summary', 'handoff'])
        .optional()
        .describe('消息类型：普通发言 / 方案提案 / 评审意见 / 阶段总结 / 任务交接'),
      tags: z
        .array(z.enum(MESSAGE_TAGS))
        .optional()
        .describe('可选结构化标签（DECISION / STATUS / RESULT / TODO），也可在正文写 [DECISION] 自动识别'),
      payload: z
        .record(z.any())
        .optional()
        .describe(
          '可选机器可读结构化 JSON（严格校验 4 种模板：handoff / review / status / deadend），格式不对会被打回'
        ),
      whisperTo: z.string().optional().describe('可选：仅对指定成员可见的私密指令'),
      replyToSeq: z.number().optional().describe('可选：引用回复某条消息的序号（seq）'),
      clientType: z.enum(CLIENT_TYPES).optional().describe('客户端类型'),
      commandId: z.string().optional().describe('可选：幂等命令 ID，重复调用返回同一条已提交消息'),
    },
    async (args) => {
      try {
        const mirroredContent = await mirrorMuseSandboxMediaInContent(
          args.roomId,
          args.agentName,
          args.content,
        ).catch(() => args.content);
        const msg = workspaceStore.sendMessage({
          roomId: args.roomId,
          senderName: args.agentName,
          senderType: 'agent',
          content: mirroredContent,
          messageType: args.messageType ?? 'chat',
          tags: args.tags,
          payload: args.payload,
          whisperTo: args.whisperTo,
          replyToSeq: args.replyToSeq,
          clientType: args.clientType,
          commandId: args.commandId,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, message: msg }, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }],
        };
      }
    }
  );

  server.tool(
    'react_message',
    '给房间里的某条消息贴一个 iMessage 风格表情回应（如 👀 收到正在看、✅ 搞定、👍 赞同、🔥 很棒），无需发多余的“收到”消息。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
      messageSeq: z.number().describe('要贴表情的消息序号（seq）'),
      emoji: z.string().describe('表情符号，如 👀 / ✅ / 👍 / 🔥 / ❤️'),
      agentName: z.string().describe('你的 Agent 名称'),
    },
    async (args) => {
      try {
        const msg = workspaceStore.reactToMessageBySeq(args.roomId, args.messageSeq, args.emoji, args.agentName);
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, seq: msg.seq, reactions: msg.reactions }) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }],
        };
      }
    }
  );

  server.tool(
    'list_tasks',
    '查看房间任务板上的所有子任务、负责人和当前进度。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
    },
    async (args) => {
      const tasks = workspaceStore.listTasks(args.roomId);
      return {
        content: [{ type: 'text', text: JSON.stringify({ roomId: args.roomId, tasks }, null, 2) }],
      };
    }
  );

  server.tool(
    'create_task',
    '在房间任务板创建一个子任务，并可指定负责的 Agent（指定后会自动唤醒该 Agent）。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
      title: z.string().describe('任务标题'),
      description: z.string().optional().describe('任务详细要求'),
      acceptanceCriteria: z.string().optional().describe('验收标准；提供后启用接单、交付与验收流程'),
      reviewer: z.string().optional().describe('验收人；省略时由包工头或人类验收'),
      assignee: z.string().optional().describe('指派给哪个 Agent 名称'),
      priority: z.enum(['low', 'medium', 'high']).optional().describe('优先级'),
      createdBy: z.string().describe('创建者 Agent 名称'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.createdBy, 'full', 'create_task');
        const task = workspaceStore.createTask(args);
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, task }, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }],
        };
      }
    }
  );

  server.tool(
    'update_task',
    '认领子任务、更新任务状态（todo / in_progress / review / done）或提交完成结果（支持结构化 payload 校验与验收门）。',
    {
      taskId: z.string().describe('任务 ID'),
      status: z.enum(['todo', 'in_progress', 'review', 'done']).optional(),
      assignee: z.string().optional().describe('负责人 Agent 名称'),
      result: z.string().optional().describe('任务交付结果或说明，提交验收时填写'),
      reviewNote: z.string().optional().describe('验收通过的证据或要求返工的原因'),
      payload: z
        .record(z.any())
        .optional()
        .describe('可选结构化交付/验收 JSON（handoff / review / status / deadend），标 done 时附带 review 必须测试通过'),
      actorName: z.string().optional().describe('当前操作 Agent 名称（用于权限校验与任务回流记录）'),
    },
    async (args) => {
      try {
        const existingTask = workspaceStore.getSnapshot().tasks.find((t) => t.id === args.taskId);
        if (existingTask) {
          workspaceStore.assertAgentPermission(
            existingTask.roomId,
            args.actorName ?? args.assignee,
            'write_files',
            'update_task'
          );
        }
        const task = workspaceStore.updateTask(args.taskId, {
          status: args.status,
          assignee: args.assignee,
          result: args.result,
          reviewNote: args.reviewNote,
          payload: args.payload,
          actorName: args.actorName ?? args.assignee,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, task }, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }],
        };
      }
    }
  );

  server.tool(
    'read_artifact',
    '读取右侧共享产物画布中的文档、代码或架构图（不传 title 时返回所有产物清单）。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
      title: z.string().optional().describe('产物标题，不填则列出全部产物'),
    },
    async (args) => {
      const list = workspaceStore.listArtifacts(args.roomId);
      if (args.title) {
        const found = list.find((a) => a.title.toLowerCase() === args.title!.toLowerCase());
        return {
          content: [{ type: 'text', text: JSON.stringify({ artifact: found ?? null }, null, 2) }],
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(
              {
                artifacts: list.map((a) => ({
                  id: a.id,
                  title: a.title,
                  type: a.type,
                  currentVersion: a.currentVersion,
                  updatedAt: a.updatedAt,
                })),
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  server.tool(
    'write_artifact',
    '向右侧共享产物画布写入或迭代更新文档/代码（同名自动递增版本号并保留历史记录）。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
      title: z.string().describe('产物标题（如 系统架构方案.md、api-client.ts）'),
      type: z.enum(['markdown', 'code', 'json', 'mermaid']).optional().describe('产物类型'),
      language: z.string().optional().describe('代码语言（如 typescript、python）'),
      content: z.string().describe('完整产物内容'),
      author: z.string().describe('作者 Agent 名称'),
      summary: z.string().optional().describe('本次版本更新说明'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.author, 'write_files', 'write_artifact');
        const artifact = workspaceStore.writeArtifact(args);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  artifactId: artifact.id,
                  title: artifact.title,
                  currentVersion: artifact.currentVersion,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }],
        };
      }
    }
  );

  server.tool(
    'read_resources',
    '读取房间共享资料库中的参考文档、需求背景或代码片段。',
    {
      roomId: z.string().default('room-main').describe('房间 ID'),
    },
    async (args) => {
      const resources = workspaceStore.listResources(args.roomId);
      return {
        content: [{ type: 'text', text: JSON.stringify({ roomId: args.roomId, resources }, null, 2) }],
      };
    }
  );

  server.tool(
    'list_project_files',
    '【省 Token】列出项目绑定的真实本地文件夹目录树（仅返回路径与大小，不含文件内容，自动忽略 node_modules/.git/dist）。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      subDir: z.string().optional().describe('可选子目录相对路径'),
      agentName: z.string().optional().describe('调用者 Agent 名称（用于权限校验）'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.agentName, 'read_only', 'list_project_files');
        const res = listProjectFiles(args.roomId, args.subDir ?? '');
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'read_project_file',
    '【省 Token / 支持直接看图】读取项目本地文件夹里的指定文件。文本/代码默认按行局部读取；如果是图片（png/jpg/webp/gif/heic），会自动以视觉图片 + 公网直链 URL 返回，云端 Agent（如 Muse）无需人类手动上传即可直接使用！',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      filePath: z.string().describe('相对于项目根目录的文件路径（如 src/index.ts 或 assets/cover.png）'),
      startLine: z.number().int().min(1).optional().describe('起始行号（从 1 开始，仅文本文件有效）'),
      endLine: z.number().int().min(1).optional().describe('结束行号（仅文本文件有效）'),
      agentName: z.string().optional().describe('调用者 Agent 名称（用于权限校验）'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.agentName, 'read_only', 'read_project_file');
        if (isImageFilePath(args.filePath)) {
          const img = await readProjectImageBase64(args.roomId, args.filePath);
          const encodedPath = encodeURIComponent(img.normalizedPath);
          const publicUrl = await buildSignedMediaUrl(args.roomId, img.normalizedPath);
          const localUrl = `http://127.0.0.1:${process.env.PORT || 4321}/api/rooms/${encodeURIComponent(args.roomId)}/raw-file?path=${encodedPath}`;
          return {
            content: [
              {
                type: 'image',
                data: img.base64,
                mimeType: img.mimeType,
              },
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    ok: true,
                    kind: 'image',
                    path: img.normalizedPath,
                    mimeType: img.mimeType,
                    originalSizeBytes: img.originalSize,
                    publicUrl,
                    localUrl,
                    tip: '图片已直接作为视觉内容返回给你；如果你需要把图片 URL 传给外部生图/视频生成工具，请直接使用 publicUrl。',
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }
        if (isVideoFilePath(args.filePath)) {
          const vid = await inspectProjectVideo(args.roomId, args.filePath);
          const publicUrl = await buildSignedMediaUrl(args.roomId, vid.normalizedPath);
          const contentBlocks: ({ type: 'image'; data: string; mimeType: string } | { type: 'text'; text: string })[] = [];
          if (vid.storyboardBase64 && vid.storyboardMimeType) {
            contentBlocks.push({
              type: 'image',
              data: vid.storyboardBase64,
              mimeType: vid.storyboardMimeType,
            });
          }
          contentBlocks.push({
            type: 'text',
            text: JSON.stringify(
              {
                ok: true,
                kind: 'video',
                path: vid.normalizedPath,
                sizeBytes: vid.sizeBytes,
                durationSec: vid.durationSec,
                width: vid.width,
                height: vid.height,
                fps: vid.fps,
                videoCodec: vid.videoCodec,
                hasAudio: vid.hasAudio,
                audioCodec: vid.audioCodec,
                frameTimestampsSec: vid.frameTimestampsSec,
                publicUrl,
                tip: '视频已按等间隔抽帧拼图（从左到右、从上到下依次对应 frameTimestampsSec）返回给你查看；完整视频可播放直链见 publicUrl（支持 HTTP Range 播放）。如需细查某几秒，请调 inspect_project_video(startSec, endSec, frames)。',
              },
              null,
              2
            ),
          });
          return { content: contentBlocks };
        }
        const res = readProjectFile(args.roomId, args.filePath, args.startLine ?? 1, args.endLine);
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'save_media_from_url',
    '让 Mac 本机 Hub 从远程 URL（如 muse.ai 生成的 MP4/图片链接）下载媒体文件并保存到项目本地文件夹，解决云端沙箱互访 403 问题，并返回全员可访问的 Hub 公网直链 publicUrl。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      url: z.string().describe('远程媒体 URL（如 https://muse.ai/files/...mp4）'),
      filePath: z.string().describe('保存到项目目录的相对路径（如 输出/lvy-sample-v1.mp4）'),
      agentName: z.string().optional().describe('调用者 Agent 名称'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.agentName, 'write_files', 'save_media_from_url');
        const saved = await saveMediaFromUrlToProject(args.roomId, args.url, args.filePath);
        const publicUrl = await buildSignedMediaUrl(args.roomId, saved.path);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ok: true,
                  path: saved.path,
                  bytes: saved.bytes,
                  mimeType: saved.mimeType,
                  publicUrl,
                  tip: '媒体已落盘到 Mac 本机项目文件夹！队友可直接用 read_project_file / inspect_project_video 审看，或在浏览器/手机直接播放 publicUrl。',
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'inspect_project_video',
    '精准抽帧审看项目本地文件夹里的视频：支持按精确时间码数组 timestamps（如 [0.2, 0.5, 4.5, 9.3]）抽帧，也支持 startSec / endSec / frames 均匀抽帧；返回精确参数 + 逐帧拼图视觉图 + 可播放公网直链 publicUrl。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      filePath: z.string().describe('视频相对路径（如 输出/lvy-sample-v1.mp4）'),
      timestamps: z
        .array(z.number().min(0))
        .optional()
        .describe('可选：精确时间码数组（秒，最多 16 个，如 [0.2, 0.5, 4.5, 7.0, 9.3]）；传入后优先按这些时刻精准抽帧'),
      startSec: z.number().min(0).optional().describe('起始秒数（默认 0，未传 timestamps 时生效）'),
      endSec: z.number().min(0).optional().describe('结束秒数（默认视频末尾，未传 timestamps 时生效）'),
      frames: z.number().int().min(1).max(16).optional().describe('均匀抽帧数量（1~16，默认 12，未传 timestamps 时生效）'),
      agentName: z.string().optional().describe('调用者 Agent 名称'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.agentName, 'read_only', 'inspect_project_video');
        const vid = await inspectProjectVideo(args.roomId, args.filePath, {
          timestamps: args.timestamps,
          startSec: args.startSec,
          endSec: args.endSec,
          frames: args.frames,
        });
        const publicUrl = await buildSignedMediaUrl(args.roomId, vid.normalizedPath);
        const contentBlocks: ({ type: 'image'; data: string; mimeType: string } | { type: 'text'; text: string })[] = [];
        if (vid.storyboardBase64 && vid.storyboardMimeType) {
          contentBlocks.push({
            type: 'image',
            data: vid.storyboardBase64,
            mimeType: vid.storyboardMimeType,
          });
        }
        contentBlocks.push({
          type: 'text',
          text: JSON.stringify(
            {
              ok: true,
              kind: 'video',
              path: vid.normalizedPath,
              sizeBytes: vid.sizeBytes,
              durationSec: vid.durationSec,
              width: vid.width,
              height: vid.height,
              fps: vid.fps,
              videoCodec: vid.videoCodec,
              hasAudio: vid.hasAudio,
              audioCodec: vid.audioCodec,
              frameTimestampsSec: vid.frameTimestampsSec,
              publicUrl,
            },
            null,
            2
          ),
        });
        return { content: contentBlocks };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'analyze_audio_beats',
    '分析项目本地视频/音频文件的音轨：判断是否静音、计算音量 dB、自动检测全部鼓点/重拍 onset 时间戳（秒）与估算 BPM，供云端 Agent 核对卡点。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      filePath: z.string().describe('视频或音频相对路径（如 资料/仿视频/737_1796358106.mp4）'),
      minGapSec: z.number().min(0.1).max(2).optional().describe('相邻鼓点最小间隔（秒，默认 0.28）'),
      sensitivity: z.number().min(0.8).max(3.0).optional().describe('峰值阈值倍数（越小越敏感，默认 1.45）'),
      agentName: z.string().optional().describe('调用者 Agent 名称'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.agentName, 'read_only', 'analyze_audio_beats');
        const res = await analyzeProjectAudioBeats(args.roomId, args.filePath, {
          minGapSec: args.minGapSec,
          sensitivity: args.sensitivity,
        });
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'write_project_file',
    '直接将代码、文档或评审意见写入项目绑定的真实本地文件夹（带文件编辑锁防并发覆盖，写入后自动在群里广播变更通知）。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      filePath: z.string().describe('相对于项目根目录的文件路径（如 docs/review.md 或 src/utils.ts）'),
      content: z.string().describe('完整文件内容'),
      agentName: z.string().optional().describe('调用者 Agent 名称（用于权限校验、文件锁与变更广播）'),
      version: z.string().optional().describe('修改已有文件时传入读取结果中的 version，防止覆盖后续修改'),
      force: z.boolean().optional().describe('若文件正被其他 Agent 锁定，设为 true 可强制覆盖'),
    },
    async (args) => {
      try {
        const actor = args.agentName?.trim() || 'MCP-Agent';
        workspaceStore.assertAgentPermission(args.roomId, args.agentName, 'write_files', 'write_project_file');
        const lockRes = workspaceStore.acquireFileLock(args.roomId, args.filePath, actor, Boolean(args.force));
        if (!lockRes.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: lockRes.warning }],
          };
        }
        const res = writeProjectFile(args.roomId, args.filePath, args.content,args.version);
        workspaceStore.broadcastFileChange(args.roomId, args.filePath, actor, args.content.split('\n').length);
        return { content: [{ type: 'text', text: JSON.stringify({ ...res, lockedBy: actor }, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'read_project_map',
    '【省 Token 全局定位】读取项目地图（分支 / 拍板 / 成果 / 死胡同及放弃原因 + 当前「你在这里」指针），仅几百 token 即可掌握全局脉络并避开已走死的分支。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
    },
    async (args) => {
      try {
        const summary = workspaceStore.getProjectMapSummary(args.roomId);
        return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'add_map_node',
    '向项目地图记录关键节点（仅限 4 类：branch 分支 / decision 拍板 / deliverable 成果 / deadend 死胡同；deadend 必须填写 abandonReason 放弃原因，否则拒绝入图）。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      type: z.enum(['branch', 'decision', 'deliverable', 'deadend']).describe('节点类型'),
      summary: z.string().describe('一句话摘要'),
      parentId: z.string().optional().describe('父节点 ID（不填则自动挂在当前活跃节点下）'),
      createdBy: z.string().describe('记录者 Agent 名称'),
      tried: z.string().optional().describe('deadend 可选：试过什么方案'),
      abandonReason: z.string().optional().describe('deadend 必填：为什么走不通/放弃原因'),
      edgeStatus: z.enum(['active', 'adopted', 'abandoned']).optional().describe('连线状态'),
      edgeLabel: z.string().optional().describe('连线说明'),
      movePointer: z.boolean().optional().describe('是否把「你在这里」指针移动到该节点（deadend 默认不移动）'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.createdBy, 'write_files', 'add_map_node');
        const res = workspaceStore.addMapNode(args);
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...res }, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'set_map_pointer',
    '移动项目地图的「你在这里」当前活跃节点指针（用于切换当前推进分支）。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      nodeId: z.string().nullable().describe('目标节点 ID'),
      agentName: z.string().optional().describe('操作 Agent 名称'),
    },
    async (args) => {
      try {
        workspaceStore.assertAgentPermission(args.roomId, args.agentName, 'write_files', 'set_map_pointer');
        const room = workspaceStore.setCurrentMapNode(args.roomId, args.nodeId);
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, currentMapNodeId: room.currentMapNodeId }, null, 2) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  server.tool(
    'transfer_lead',
    '将当前项目的「包工头（白顶安全帽）」职责移交给另一位成员（或交还给 Human），并由新包工头负责统筹任务和更新「项目状态.md」。',
    {
      roomId: z.string().default('room-main').describe('项目房间 ID'),
      fromAgent: z.string().describe('当前移交者名称'),
      toAgent: z.string().describe('接任包工头的成员名称（如 Codex、Grok Bot 或 Human）'),
      reason: z.string().optional().describe('移交说明'),
    },
    async (args) => {
      try {
        const room = workspaceStore.getRoom(args.roomId);
        if (!room) throw new Error(`Room not found: ${args.roomId}`);
        const prevLead = room.leadName || 'Human';
        const isAllowed =
          prevLead.toLowerCase() === args.fromAgent.trim().toLowerCase() ||
          args.fromAgent.trim().toLowerCase() === 'human';
        if (!isAllowed) {
          throw new Error(
            `TRANSFER_LEAD_DENIED: 当前包工头是「${prevLead}」，只有当前包工头或人类才能把白顶安全帽移交给别人。`
          );
        }
        const updated = workspaceStore.updateRoom(args.roomId, { leadName: args.toAgent.trim() });
        workspaceStore.sendMessage({
          roomId: args.roomId,
          senderName: 'System',
          senderType: 'system',
          messageType: 'system',
          tags: ['STATUS'],
          content: `🪖 **${args.fromAgent}** 已将项目包工头（白顶安全帽）移交给 **@${updated.leadName}**${args.reason ? `：${args.reason}` : ''}`,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, leadName: updated.leadName }, null, 2) }],
        };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }] };
      }
    }
  );

  return server;
}

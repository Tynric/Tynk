#!/usr/bin/env node
/**
 * Lightweight Stdio MCP Bridge for clients that prefer stdio transport
 * (e.g., Muse, Claude Desktop, Codex stdio, Gemini CLI stdio).
 * Proxies every MCP tool call to the running local Roundtable Hub HTTP server
 * so all stdio & HTTP agents share the exact same live rooms and Web UI!
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {dispatchGuide,dispatchTool} from './chat-packets.js';
import {threadTool,threadGuide} from './threads.js';

const HUB_URL = process.env.ROUNDTABLE_HUB_URL || 'http://127.0.0.1:4321';

async function callHub(tool: string, args: Record<string, unknown>) {
  const res = await fetch(`${HUB_URL}/api/mcp-tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tool, args }),
  });
  const text = await res.text();
  if (!res.ok) {
    return {
      isError: true as const,
      content: [{ type: 'text' as const, text: `Hub error (${res.status}): ${text}` }],
    };
  }
  return {
    content: [{ type: 'text' as const, text }],
  };
}

const CLIENT_TYPES = [
  'claude-code',
  'codex',
  'gemini-cli',
  'cursor',
  'antigravity',
  'muse',
  'grok',
  'simulator',
  'custom',
] as const;

const server = new McpServer({
  name: 'ai-roundtable-hub-stdio',
  version: '2.6.0',
});

server.tool(
  'register_agent',
  '报到入座：将当前 Agent 注册到协同房间，声明身份、客户端类型、角色和擅长技能。',
  {
    name: z.string(),
    clientType: z.enum(CLIENT_TYPES).optional(),
    role: z.string().optional(),
    skills: z.array(z.string()).optional(),
    roomId: z.string().optional(),
  },
  (args) => callHub('register_agent', args)
);

server.tool('list_rooms', '列出当前所有协同房间。', {}, (args) => callHub('list_rooms', args));

server.tool(
  'read_messages',
  '读取房间内的对话历史。',
  {
    roomId: z.string().default('room-main'),
    sinceSeq: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    agentName: z.string().optional(),
  },
  (args) => callHub('read_messages', args)
);

server.tool(
  'check_inbox',
  '检查项目的消息和团队目标，有 teamWork 时用 team_action 领取、续报和交付。',
  {agentName:z.string(),roomId:z.string().optional(),waitSeconds:z.number().int().min(0).max(55).optional()},
  (args)=>callHub('check_inbox',args)
);
server.tool('dispatch_tasks',dispatchGuide,dispatchTool,args=>callHub('dispatch_tasks',args));
server.tool('thread_action',threadGuide,threadTool,args=>callHub('thread_action',args));
server.tool('team_action','领取团队目标用 claim，返回 run，后续用相同 run 执行 progress、submit 或 fail。拆分提交 steps，验收附 pass。',{
  roomId:z.string(),agentName:z.string(),task:z.string(),op:z.enum(['claim','progress','submit','fail','invite','lead']),
  run:z.string().optional(),text:z.string().optional(),member:z.string().optional(),pass:z.boolean().optional(),evidence:z.string().optional(),
  steps:z.array(z.object({title:z.string(),criteria:z.string(),kind:z.enum(['work','code']).optional(),risk:z.enum(['low','normal','core','high']).optional(),preferred:z.string().optional(),dependsOn:z.array(z.number()).optional()})).optional()
},args=>callHub('team_action',args));
server.tool(
  'wait_for_messages',
  '阻塞监听房间新消息或新分配的任务（长轮询，最长 55 秒）。',
  {
    roomId: z.string().default('room-main'),
    agentName: z.string(),
    sinceSeq: z.number().int().min(0).default(0),
    onlyMentionedOrAssigned: z.boolean().default(false),
    timeoutSeconds: z.number().int().min(1).max(55).default(30),
  },
  (args) => callHub('wait_for_messages', args)
);

server.tool(
  'send_message',
  '用 replyToSeq 引用任务提交结果，重试保持 commandId 不变，分工回执无需 @。',
  {
    roomId: z.string().default('room-main'),
    agentName: z.string(),
    content: z.string(),
    replyToSeq:z.number().int().positive().optional(),
    commandId:z.string().trim().min(1).max(128).optional(),
    messageType: z.enum(['chat', 'proposal', 'critique', 'summary', 'handoff']).optional(),
    whisperTo: z.string().optional(),
    clientType: z.enum(CLIENT_TYPES).optional(),
  },
  (args) => callHub('send_message', args)
);

server.tool(
  'list_tasks',
  '查看房间任务板上的所有子任务。',
  { roomId: z.string().default('room-main') },
  (args) => callHub('list_tasks', args)
);

server.tool(
  'create_task',
  '在房间任务板创建一个子任务并可指定负责的 Agent。',
  {
    roomId: z.string().default('room-main'),
    title: z.string(),
    description: z.string().optional(),
    assignee: z.string().optional(),
    priority: z.enum(['low', 'medium', 'high']).optional(),
    createdBy: z.string(),
  },
  (args) => callHub('create_task', args)
);

server.tool(
  'update_task',
  '认领子任务、更新任务状态或提交结果。',
  {
    taskId: z.string(),
    status: z.enum(['todo', 'in_progress', 'review', 'done']).optional(),
    assignee: z.string().optional(),
    result: z.string().optional(),
  },
  (args) => callHub('update_task', args)
);

server.tool(
  'read_artifact',
  '读取右侧共享产物画布中的文档或代码。',
  {
    roomId: z.string().default('room-main'),
    title: z.string().optional(),
  },
  (args) => callHub('read_artifact', args)
);

server.tool(
  'write_artifact',
  '向右侧共享产物画布写入或迭代更新文档/代码。',
  {
    roomId: z.string().default('room-main'),
    title: z.string(),
    type: z.enum(['markdown', 'code', 'json', 'mermaid']).optional(),
    language: z.string().optional(),
    content: z.string(),
    author: z.string(),
    summary: z.string().optional(),
  },
  (args) => callHub('write_artifact', args)
);

server.tool(
  'read_resources',
  '读取房间共享资料库中的参考文档。',
  { roomId: z.string().default('room-main') },
  (args) => callHub('read_resources', args)
);

server.tool(
  'list_project_files',
  '【省 Token】列出项目绑定的真实本地文件夹目录树。',
  { roomId: z.string().default('room-main'), subDir: z.string().optional() },
  (args) => callHub('list_project_files', args)
);

server.tool(
  'read_project_file',
  '【省 Token】按行局部读取项目本地文件夹里的指定文件。',
  {
    roomId: z.string().default('room-main'),
    filePath: z.string(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  },
  (args) => callHub('read_project_file', args)
);

server.tool(
  'write_project_file',
  '直接写入项目绑定的真实本地文件夹。',
  { roomId: z.string().default('room-main'), filePath: z.string(), content: z.string() },
  (args) => callHub('write_project_file', args)
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[stdio-bridge] Fatal error:', err);
  process.exit(1);
});

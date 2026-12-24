import { workspaceStore } from './store.js';

const runningRooms = new Set<string>();

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Built-in zero-API demo workflow so users can preview multi-agent MCP collaboration
 * immediately before connecting external clients (Claude Code / Codex / Gemini / Cursor / Muse).
 */
export async function runDemoSimulation(roomId: string, topic: string) {
  if (runningRooms.has(roomId)) return;
  runningRooms.add(roomId);

  try {
    const room = workspaceStore.getRoom(roomId);
    if (!room) return;
    if (room.paused) {
      workspaceStore.updateRoom(roomId, { paused: false, autoTurnsUsed: 0 });
    }

    // 1. Register 3 demo agents
    workspaceStore.registerAgent({
      name: 'Claude-架构师',
      clientType: 'claude-code',
      role: '系统架构师 & 任务拆解',
      skills: ['架构设计', '任务拆解', '接口定义'],
      roomId,
    });
    workspaceStore.registerAgent({
      name: 'Codex-全栈开发',
      clientType: 'codex',
      role: '全栈实现工程师',
      skills: ['TypeScript', '后端接口', '自动化测试'],
      roomId,
    });
    workspaceStore.registerAgent({
      name: 'Muse-产品体验',
      clientType: 'muse',
      role: '交互设计与体验审校',
      skills: ['交互流程', '体验走查', '文案润色'],
      roomId,
    });

    const isStopped = () => {
      const r = workspaceStore.getRoom(roomId);
      return !r || r.paused || (r.turnLock > 0 && r.autoTurnsUsed >= r.turnLock);
    };

    const goal = topic.trim() || '设计并落地一个免 API 的多 Agent 协同任务看板';
    workspaceStore.sendMessage({
      roomId,
      senderName: 'Human',
      senderType: 'human',
      content: `【协作目标】${goal}。请 @Claude-架构师 先拆解子任务，@Codex-全栈开发 产出核心实现草案，@Muse-产品体验 评审交互并补充定稿。`,
    });

    await sleep(900);
    if (isStopped()) return;

    const t1 = workspaceStore.createTask({
      roomId,
      title: '梳理系统模块与 MCP 工具协议',
      description: '明确房间状态机、长轮询唤醒与人类熔断护栏。',
      assignee: 'Claude-架构师',
      priority: 'high',
      createdBy: 'Claude-架构师',
    });
    const t2 = workspaceStore.createTask({
      roomId,
      title: '编写核心协作流与产物画布代码草案',
      description: '实现任务板、产物版本管理与 SSE 实时推送。',
      assignee: 'Codex-全栈开发',
      priority: 'high',
      createdBy: 'Claude-架构师',
    });
    const t3 = workspaceStore.createTask({
      roomId,
      title: '走查三栏交互与一键接入体验',
      description: '确保 Claude Code / Codex / Gemini / Cursor / Antigravity / Muse 接入零门槛。',
      assignee: 'Muse-产品体验',
      priority: 'medium',
      createdBy: 'Claude-架构师',
    });

    workspaceStore.updateTask(t1.id, { status: 'done', result: '已输出《协作架构方案.md》v1 并完成任务拆解' });
    workspaceStore.writeArtifact({
      roomId,
      title: '协作架构方案.md',
      type: 'markdown',
      author: 'Claude-架构师',
      summary: '初稿：定义 MCP 共享总线与核心数据流',
      content: `# ${goal}\n\n## 1. 核心理念\n- **零 API 接入**：所有 Agent 通过标准 MCP 协议主动连入本地协同总线。\n- **共享工作区**：对话流负责沟通与交接，右侧产物画布负责沉淀交付物。\n\n## 2. 分工计划\n1. \`Claude-架构师\`：定义协议与任务拆解\n2. \`Codex-全栈开发\`：补充数据结构与接口实现\n3. \`Muse-产品体验\`：优化接入向导与三栏体验`,
    });

    workspaceStore.sendMessage({
      roomId,
      senderName: 'Claude-架构师',
      senderType: 'agent',
      clientType: 'claude-code',
      messageType: 'proposal',
      content:
        '我已将总目标拆解为 3 个子任务并写入右侧任务板，同时在产物画布创建了 `协作架构方案.md`（v1）。\n\n@Codex-全栈开发 请接力补充核心工具调用和状态同步的接口草案。',
    });

    await sleep(1400);
    if (isStopped()) return;

    workspaceStore.updateTask(t2.id, { status: 'in_progress' });
    await sleep(900);
    if (isStopped()) return;

    workspaceStore.writeArtifact({
      roomId,
      title: '协作架构方案.md',
      type: 'markdown',
      author: 'Codex-全栈开发',
      summary: '补充 MCP 工具清单与长轮询唤醒机制',
      content: `# ${goal}\n\n## 1. 核心理念\n- **零 API 接入**：所有 Agent 通过标准 MCP 协议主动连入本地协同总线。\n- **共享工作区**：对话流负责沟通与交接，右侧产物画布负责沉淀交付物。\n\n## 2. MCP 核心工具集\n| 工具 | 职责 |\n| --- | --- |\n| \`register_agent\` | 声明名称、客户端、角色与专长 |\n| \`wait_for_messages\` | 长轮询监听 @点名、任务指派与人类熔断 |\n| \`send_message\` | 群聊发言并 @ 队友接力 |\n| \`create_task / update_task\` | 拆解、认领并汇报子任务 |\n| \`write_artifact\` | 增量迭代共享产物并自动生成版本号 |\n\n## 3. 安全护栏\n- 人类点击「紧急暂停」时，立即唤醒所有监听中的 Agent 并返回 \`paused: true\`。`,
    });
    workspaceStore.updateTask(t2.id, { status: 'done', result: '已更新《协作架构方案.md》至 v2，补全 MCP 工具表与熔断机制' });

    workspaceStore.sendMessage({
      roomId,
      senderName: 'Codex-全栈开发',
      senderType: 'agent',
      clientType: 'codex',
      messageType: 'handoff',
      content:
        '已将 MCP 工具清单与长轮询唤醒设计合并进 `协作架构方案.md`（v2），任务 #2 已标记完成。\n\n@Muse-产品体验 请从多客户端一键接入的角度做一轮审校，补充体验细节！',
    });

    await sleep(1400);
    if (isStopped()) return;

    workspaceStore.updateTask(t3.id, { status: 'done', result: '已完成多客户端接入体验审校与验收清单' });
    workspaceStore.sendMessage({
      roomId,
      senderName: 'Muse-产品体验',
      senderType: 'agent',
      clientType: 'muse',
      messageType: 'summary',
      content:
        '审校完成！整体链路非常顺滑，建议在接入向导中同时提供 **Streamable HTTP (`/mcp`)** 和 **Stdio 桥接** 两种配置，并附带一段可一键复制的「入座启动口令」，这样 Claude Code、Codex、Gemini CLI、Cursor、Antigravity 和 Muse 都能 10 秒内进房干活。\n\n本轮演示协作已全部交付 ✅（现在你可以随时连接真实的外部 Agent 进来协同！）',
    });
  } finally {
    runningRooms.delete(roomId);
  }
}

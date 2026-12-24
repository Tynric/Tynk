import crypto from 'node:crypto';
import type { WorkspaceStore } from './store.js';
import type { ClientType, PermissionLevel } from './types.js';

export interface HandoverRequest {
  roomId: string;
  fromSeatId: string;
  toSeatId?: string;
  newMember?: {
    name: string;
    clientType?: ClientType;
    role?: string;
    skills?: string[];
    permissionLevel?: PermissionLevel;
  };
  reason?: string;
  taskIds?: string[];
}

export interface HandoverResult {
  ok: true;
  roomId: string;
  fromSeatId: string;
  toSeatId: string;
  toSeatName: string;
  reassignedTeamTaskIds: string[];
  reassignedRoomTaskIds: string[];
  preservedMaxRuns?: number;
  preservedDependencies: Record<string, string[]>;
  handoverBrief: string;
}

export function performMemberHandover(store: WorkspaceStore, req: HandoverRequest): HandoverResult {
  const room = store.getRoom(req.roomId);
  if (!room) throw new Error(`Room not found: ${req.roomId}`);

  const snap = store.getSnapshot();
  const fromSeat = snap.agents.find((a) => a.id === req.fromSeatId && a.roomId === req.roomId);
  if (!fromSeat) throw new Error(`Source member not found in room: ${req.fromSeatId}`);

  let toSeat = req.toSeatId
    ? snap.agents.find((a) => a.id === req.toSeatId && a.roomId === req.roomId)
    : undefined;

  if (!toSeat && req.newMember) {
    toSeat = store.registerAgent({
      roomId: req.roomId,
      name: req.newMember.name,
      clientType: req.newMember.clientType ?? fromSeat.clientType,
      role: req.newMember.role ?? fromSeat.role,
      skills: req.newMember.skills ?? [...fromSeat.skills],
      permissionLevel: req.newMember.permissionLevel ?? fromSeat.permissionLevel,
      initialStatus: 'offline',
    });
  }

  if (!toSeat) throw new Error('请选择接替成员或提供新增成员配置 · Replacement member required');
  if (toSeat.id === fromSeat.id) throw new Error('接替成员不能与原成员相同 · Replacement must be a different member');
  if (toSeat.muted) throw new Error('接替成员已被静音 · Replacement member is muted');

  const taskFilter = req.taskIds?.length ? new Set(req.taskIds) : null;

  // Validate independent review separation BEFORE mutating anything!
  const team = store.getTeam(req.roomId);
  if (team?.swarm) {
    if (team.swarm.executor === fromSeat.id && team.swarm.reviewer === toSeat.id) {
      throw new Error('独立复核限制：接替执行人不能与当前独立复核人为同一成员 · Executor cannot be the same as independent reviewer');
    }
    if (team.swarm.reviewer === fromSeat.id && team.swarm.executor === toSeat.id) {
      throw new Error('独立复核限制：接替复核人不能与当前执行人为同一成员 · Reviewer cannot be the same as executor');
    }
  }

  const roomTasks = store.listTasks(req.roomId).filter(
    (t) =>
      t.status !== 'done' &&
      t.assignee?.toLowerCase() === fromSeat.name.toLowerCase() &&
      (!taskFilter || taskFilter.has(t.id)),
  );
  for (const rt of roomTasks) {
    if (rt.reviewer && rt.reviewer.toLowerCase() === toSeat.name.toLowerCase()) {
      throw new Error(
        `独立复核限制：任务「${rt.title}」的验收人已是 ${toSeat.name}，不能由同一成员执行 · Replacement conflicts with task reviewer`,
      );
    }
  }

  // Build STRICTLY PUBLIC handover brief (zero private whispers or whisper descendants!).
  const publicMessages = store.listRoomMessages(req.roomId, { limit: 15 }); // no viewerName => publicHistory only
  const publicDecisions = publicMessages
    .filter((m) => m.tags?.includes('DECISION'))
    .slice(-5)
    .map((m) => `- [#${m.seq}] ${m.senderName}: ${m.content.slice(0, 240)}`);
  const publicRecent = publicMessages
    .filter((m) => !m.whisperTo)
    .slice(-5)
    .map((m) => `- [#${m.seq}] ${m.senderName}: ${m.content.slice(0, 200)}`);
  const activeMemory = store.memoryNotes(req.roomId).map((n) => `- ${n.text.slice(0, 200)}`);

  const reassignedTeamTaskIds: string[] = [];
  const preservedDependencies: Record<string, string[]> = {};
  let preservedMaxRuns: number | undefined;

  if (team) {
    // Validate ALL team tasks BEFORE mutating anything (zero partial mutation on conflict!).
    for (const task of team.tasks) {
      if (taskFilter && !taskFilter.has(task.id)) continue;
      if (task.teamBudgetId && store.listTaskAttempts({ taskId: task.id, activeOnly: true }).some(a => a.seatId === fromSeat.id))
        throw new Error('请先等待限额任务结束或核对中断执行 · Resolve the active budgeted attempt before handover');
      if (task.phase === 'done' || task.phase === 'cancelled') continue;
      if ((task.preferred === fromSeat.id || task.worker === fromSeat.id) && task.preferredReviewer === toSeat.id) {
        throw new Error(`任务「${task.title}」保留独立复核，不能交给其复核人执行`);
      }
      if (task.preferredReviewer === fromSeat.id && (task.preferred === toSeat.id || task.worker === toSeat.id)) {
        throw new Error(`任务「${task.title}」保留独立复核，复核人不能与执行人相同`);
      }
    }

    const nextTeam = structuredClone(team);
    preservedMaxRuns = nextTeam.swarm?.maxRuns;
    for (const task of nextTeam.tasks) {
      if (task.phase === 'done' || task.phase === 'cancelled') continue;
      if (taskFilter && !taskFilter.has(task.id)) continue;

      let touched = false;
      if (task.preferred === fromSeat.id) {
        task.preferred = toSeat.id;
        touched = true;
      }
      if (task.preferredReviewer === fromSeat.id) {
        task.preferredReviewer = toSeat.id;
        touched = true;
      }
      if (task.offered === fromSeat.id) {
        task.offered = toSeat.id;
        touched = true;
      }
      if (touched) {
        reassignedTeamTaskIds.push(task.id);
        preservedDependencies[task.id] = [...task.requires];
        // Cancel any lingering attempt owned by the replaced seat so replacement can claim cleanly.
        for (const att of store.listTaskAttempts({ taskId: task.id, activeOnly: true })) {
          if (att.seatId === fromSeat.id) {
            try {
              store.finishTaskAttempt(att.attemptId, 'cancelled', {
                errorReason: `Handed over from ${fromSeat.name} to ${toSeat.name}`,
              });
            } catch {
              // ignore
            }
          }
        }
      }
    }

    if (nextTeam.swarm) {
      if (nextTeam.swarm.executor === fromSeat.id) nextTeam.swarm.executor = toSeat.id;
      if (nextTeam.swarm.reviewer === fromSeat.id) nextTeam.swarm.reviewer = toSeat.id;
      if (nextTeam.swarm.alternate === fromSeat.id) nextTeam.swarm.alternate = toSeat.id;
      // maxRuns strictly preserved!
    }

    const handoverSummaryLines = [
      `交接：${fromSeat.name} → ${toSeat.name}${req.reason ? `（原因：${req.reason}）` : ''}`,
      preservedMaxRuns !== undefined ? `保留执行次数上限：${preservedMaxRuns}` : null,
      reassignedTeamTaskIds.length ? `接手团队任务：${reassignedTeamTaskIds.join(', ')}` : null,
      activeMemory.length ? `公开项目记忆：\n${activeMemory.join('\n')}` : null,
      publicDecisions.length ? `公开决策：\n${publicDecisions.join('\n')}` : null,
    ].filter(Boolean);

    nextTeam.notes.push({
      id: crypto.randomUUID(),
      by: 'Tynk',
      at: Date.now(),
      type: 'status',
      text: handoverSummaryLines.join('\n').slice(0, 2000),
    });
    // Persist updated team atomically to SQLite and broadcast team.updated!
    store.saveTeam(req.roomId, nextTeam);
  }

  const reassignedRoomTaskIds: string[] = [];
  for (const rt of roomTasks) {
    store.updateTask(rt.id, {
      assignee: toSeat.name,
      actorName: 'Human',
    });
    reassignedRoomTaskIds.push(rt.id);
  }

  const handoverBrief = [
    `# Member Handover / 成员交接`,
    `- From / 原成员: ${fromSeat.name} (${fromSeat.id})`,
    `- To / 接替成员: ${toSeat.name} (${toSeat.id})`,
    req.reason ? `- Reason / 原因: ${req.reason}` : null,
    preservedMaxRuns !== undefined ? `- Preserved Max Runs / 保留执行次数上限: ${preservedMaxRuns}` : null,
    reassignedTeamTaskIds.length ? `- Team Tasks / 团队任务: ${reassignedTeamTaskIds.join(', ')}` : null,
    reassignedRoomTaskIds.length ? `- Room Tasks / 房间任务: ${reassignedRoomTaskIds.join(', ')}` : null,
    `- Private Chats Included / 含私聊内容: No (strictly public context only)`,
    publicDecisions.length ? `\n## Public Decisions / 公开决策\n${publicDecisions.join('\n')}` : null,
    activeMemory.length ? `\n## Active Project Memory / 有效记忆\n${activeMemory.join('\n')}` : null,
    publicRecent.length ? `\n## Recent Public Updates / 近期公开动态\n${publicRecent.join('\n')}` : null,
  ]
    .filter(Boolean)
    .join('\n');

  store.sendMessage({
    roomId: req.roomId,
    senderName: 'Tynk',
    senderType: 'system',
    messageType: 'handoff',
    workflowReceipt: true,
    tags: ['STATUS'],
    content: handoverBrief.slice(0, 4000),
  });

  return {
    ok: true,
    roomId: req.roomId,
    fromSeatId: fromSeat.id,
    toSeatId: toSeat.id,
    toSeatName: toSeat.name,
    reassignedTeamTaskIds,
    reassignedRoomTaskIds,
    preservedMaxRuns,
    preservedDependencies,
    handoverBrief,
  };
}

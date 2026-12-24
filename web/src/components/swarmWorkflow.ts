import type { AgentSeat, Room, RoomTask } from '../types';
import type { ActiveStream } from '../store';
import type { Task } from '../../../v2/hub-core/model.js';
import type { SwarmPlanTask } from './quick';

type Tr = (en: string, zh: string) => string;
export type Assignment = SwarmPlanTask & { reviewer?: string; alternate?: string };
export type EditableTask = Assignment & { id: string; createdId?: string };
export type Template = { name: string; tasks: Assignment[] };
export const templateKey = 'tynk:workflows:v1';
export const makeId = () => crypto.randomUUID?.() ?? Math.random().toString(36).slice(2, 10);

export function progress(rooms: Room[], tasks: RoomTask[]) {
  const ids = new Set(rooms.map((room) => room.id));
  const manual = tasks.filter((task) => ids.has(task.roomId));
  const team = rooms
    .flatMap((r) => r.team?.tasks ?? [])
    .filter((task) => task.kind !== 'plan' && task.phase !== 'cancelled');
  return {
    total: team.length + manual.length,
    done:
      team.filter((task) => task.phase === 'done').length +
      manual.filter((task) => task.status === 'done').length,
  };
}

export function workingSeats(rooms: Room[], streams: ActiveStream[]) {
  const running = new Set(
    rooms.flatMap((room) => room.team?.runs.filter((r) => !r.ended).map((r) => r.member) ?? []),
  );
  for (const stream of streams) running.add(stream.agentId);
  return running;
}

type Installed = { codex: string | null };
export function unavailable(a: AgentSeat, room: Room, installed: Installed | undefined, tr: Tr) {
  if (a.muted || a.clientType === 'simulator') return tr('Unavailable', '不可用');
  if (a.permissionLevel === 'chat_only' || (a.clientType === 'api-model' && !(room.teamLimit && room.teamApi)))
    return tr('Chat only', '仅对话');
  if (
    ![
      'codex',
      'claude-code',
      'gemini-cli',
      'qwen-code',
      'kimi-code',
      'antigravity',
      'grok',
      'grok-bot',
    ].includes(a.clientType)
  )
    return '';
  if (a.cliPermission === 'disabled' || room.cliPermission === 'disabled')
    return tr('CLI disabled', 'CLI 已停用');
  // Non-Codex clients may also pick up work through MCP.
  if (a.clientType === 'codex' && installed && !installed.codex) return tr('CLI missing', '缺少 CLI');
  if (a.cliIssue === 'login' && a.status !== 'waiting') return tr('Sign in', '需登录');
  return '';
}

export function canInvite(team: Room['team'], task: Task, id: string, lead = false) {
  const seat = team?.agents.find((s) => s.id === id);
  if (!team || !seat || seat.disabled || seat.unavailable || (seat.channel === 'api' && !seat.hosted)) return false;
  const has = (right: Task['rights'][number]) =>
    seat.rights.includes(right) && task.rights.includes(right) && team.rights.includes(right);
  if (lead) return has('plan');
  if (task.phase === 'review')
    return (
      has('review') &&
      task.worker !== id &&
      !task.reviews.some((r) => r.by === id && r.version === task.revision)
    );
  if (task.phase === 'integrate') return false;
  if (task.kind === 'code') return has('code') && (!!seat.hosted || ['codex', 'cli'].includes(seat.channel));
  return has(task.kind === 'plan' ? 'plan' : 'discuss');
}

type RankedSeat = AgentSeat & { preference?: number };
function choose(members: RankedSeat[], role: string, previous: string[]) {
  const score = (a: RankedSeat) => {
    const profile = [a.role, ...(a.skills ?? [])].join(' ').toLowerCase();
    const words = role.toLowerCase().match(/[a-z]+|[一-鿿]{2}/g) ?? [];
    return (
      (a.preference ?? 0) +
      words.filter((w) => profile.includes(w)).length * 3 +
      (a.status === 'waiting' || a.status === 'online' ? 2 : a.status === 'working' ? -1 : -2) -
      previous.filter((n) => n === a.name).length * 4
    );
  };
  return [...members].sort((a, b) => score(b) - score(a))[0]?.name ?? '';
}

export function allocate(
  tasks: Assignment[],
  members: AgentSeat[],
  hasWorkspace: boolean,
): EditableTask[] {
  const picked: string[] = [];
  return tasks.map((task) => {
    const member =
      members.find((a) => a.name === task.member)?.name || choose(members, task.role, picked);
    picked.push(member);
    const others = members.filter((a) => a.name !== member);
    const reviewer =
      others.find((a) => a.name === task.reviewer)?.name ||
      choose(others, 'review test 验收测试审查', []);
    const spare = others.filter((a) => a.name !== reviewer);
    const alternate =
      task.alternate === ''
        ? ''
        : spare.find((a) => a.name === task.alternate)?.name || choose(spare, task.role, picked);
    return {
      ...task,
      id: makeId(),
      member,
      reviewer,
      alternate,
      workspace: hasWorkspace ? task.workspace : 'empty',
    };
  });
}

export function presets(tr: Tr): Template[] {
  const step = (
    name: string,
    role: string,
    brief: string,
    doneWhen: string,
    dependsOn: number[] = [],
    workspace: Assignment['workspace'] = 'empty',
  ): Assignment => ({ name, role, brief, doneWhen, dependsOn, workspace });
  return [
    {
      name: tr('Build a feature', '功能开发'),
      tasks: [
        step(
          tr('Design', '调研与方案设计'),
          tr('Architecture', '架构调研'),
          tr(
            'Identify constraints and propose an implementation.',
            '梳理现状、关键约束和改动范围，给出技术方案。',
          ),
          tr('List affected files, interfaces and risks.', '明确文件清单、接口及风险。'),
          [],
          'current',
        ),
        step(
          tr('Implement', '核心功能实现'),
          tr('Development', '功能开发'),
          tr('Implement the agreed design with a focused change.', '按前置方案实现核心功能。'),
          tr('List changes and build or type check results.', '说明改动文件及构建或类型检查结果。'),
          [0],
          'worktree',
        ),
        step(
          tr('Verify', '审查与验收验证'),
          tr('Testing', '测试验收'),
          tr(
            'Check requirements, edge cases and regressions against the supplied evidence.',
            '按交付证据核对需求、边界和回归。',
          ),
          tr(
            'Identify missing evidence and list pass or rework items.',
            '标明证据缺口，列出通过或返工项。',
          ),
          [1],
          'current',
        ),
      ],
    },
    {
      name: tr('Compare options', '多方案评估'),
      tasks: [
        step(
          tr('User impact', '用户价值'),
          tr('Product', '产品分析'),
          tr(
            'Compare benefits and limitations from a user perspective.',
            '从用户场景比较各方案的收益和限制。',
          ),
          tr('List key use cases and evidence.', '列出主要场景和依据。'),
        ),
        step(
          tr('Feasibility', '可行性'),
          tr('Engineering', '技术评估'),
          tr('Assess dependencies, effort and risks independently.', '独立评估依赖、投入和风险。'),
          tr('Document assumptions and unknowns.', '列出假设和不确定项。'),
        ),
        step(
          tr('Recommendation', '综合建议'),
          tr('Analysis', '综合分析'),
          tr('Reconcile the two assessments.', '对照两份评估，整理分歧。'),
          tr('Recommend a path and the next experiment.', '给出推荐方案和验证步骤。'),
          [0, 1],
        ),
      ],
    },
    {
      name: tr('Write a report', '研究报告'),
      tasks: [
        step(
          tr('Gather evidence', '整理材料'),
          tr('Research', '资料调研'),
          tr('Extract facts from the material provided.', '从已提供资料提取事实。'),
          tr('Cite sources and flag gaps.', '标注来源和待核实项。'),
        ),
        step(
          tr('Draft report', '报告初稿'),
          tr('Writing', '报告写作'),
          tr('Organize findings for the intended audience.', '按目标读者组织内容。'),
          tr('Deliver a draft with sourced conclusions.', '交付带依据的结论与正文。'),
          [0],
        ),
        step(
          tr('Fact check', '交叉核验'),
          tr('Editorial review', '编辑核验'),
          tr('Check each conclusion against the original evidence.', '逐条比对事实材料与初稿。'),
          tr(
            'Deliver a corrected version with unresolved claims marked.',
            '修订初稿，标注仍未核实的说法。',
          ),
          [0, 1],
        ),
      ],
    },
    {
      name: tr('Product design', '产品设计'),
      tasks: [
        step(
          tr('User journey', '用户路径'),
          tr('Research', '用户研究'),
          tr('Map user needs, actions and obstacles.', '整理使用场景、关键操作和障碍。'),
          tr('Distinguish reported issues from assumptions.', '区分实际反馈和假设。'),
        ),
        step(
          tr('Prototype', '交互原型'),
          tr('Interaction design', '交互设计'),
          tr(
            'Specify the main path and empty, error and offline states.',
            '设计主流程、空状态、错误和离线处理。',
          ),
          tr('Include mobile and desktop states.', '覆盖移动端和桌面端。'),
          [0],
        ),
        step(
          tr('Usability review', '可用性验证'),
          tr('Accessibility', '无障碍评审'),
          tr('Evaluate the prototype against the user journey.', '按用户路径复核原型。'),
          tr('List blockers and a test plan.', '给出阻塞项和验证计划。'),
          [0, 1],
        ),
      ],
    },
    {
      name: tr('Research paper', '论文写作'),
      tasks: [
        step(
          tr('Source review', '文献整理'),
          tr('Research', '文献分析'),
          tr(
            'Map supplied papers to claims. Do not invent citations.',
            '从已提供论文中核对论点，不编造引用。',
          ),
          tr('Cite pages and flag gaps.', '列出页码与证据缺口。'),
        ),
        step(
          tr('Methods audit', '方法复核'),
          tr('Analysis', '方法分析'),
          tr('Check methods, reported results and limitations.', '核对方法、已报告结果和局限性。'),
          tr('Identify missing experiments.', '标注缺失的实验与数据。'),
        ),
        step(
          tr('Manuscript', '撰写论文'),
          tr('Writing', '论文写作'),
          tr('Draft using only the verified material.', '仅依据核验过的材料撰写。'),
          tr('Include sources, assumptions and limitations.', '给出来源、假设与局限性。'),
          [0, 1],
        ),
        step(
          tr('Peer review', '同行审稿'),
          tr('Review', '审稿'),
          tr('Compare the manuscript with source evidence.', '交叉核对原文与稿件。'),
          tr('Report citation and reasoning issues.', '列出引用和论证问题。'),
          [0, 1, 2],
        ),
      ],
    },
    {
      name: tr('Debug and verify', '问题诊断'),
      tasks: [
        step(
          tr('Reproduce', '复现'),
          tr('QA', '测试'),
          tr('Isolate the failure.', '定位失败场景。'),
          tr('Provide reliable reproduction steps.', '提供可重复验证的步骤。'),
          [],
          'current',
        ),
        step(
          tr('Repair', '修复'),
          tr('Development', '开发'),
          tr('Find the cause and prepare a targeted fix.', '核对根因并准备最小修复。'),
          tr('State the cause and list changes.', '说明原因与改动。'),
          [0],
          'worktree',
        ),
        step(
          tr('Regression', '回归验证'),
          tr('Testing', '回归测试'),
          tr(
            'Verify the supplied test evidence against the original issue.',
            '对照原问题复核测试证据。',
          ),
          tr('Report passed and unverified cases.', '列出通过和未验证场景。'),
          [0, 1],
        ),
      ],
    },
  ];
}

export function templateFrom(name: string, tasks: EditableTask[], goal: string): Template {
  // Never persist a room, branch or request ID as part of a reusable workflow.
  const clean = (s: string) => (goal.trim() ? s.replaceAll(goal.trim(), '{{goal}}') : s);
  return {
    name,
    tasks: tasks.map((t) => ({
      name: clean(t.name),
      role: clean(t.role),
      brief: clean(t.brief),
      doneWhen: clean(t.doneWhen),
      workspace: t.workspace,
      dependsOn: t.dependsOn,
      member: t.member,
      reviewer: t.reviewer,
      alternate: t.alternate,
    })),
  };
}

export function readTemplates(): Template[] {
  try {
    const list = JSON.parse(localStorage.getItem(templateKey) || '[]');
    if (Array.isArray(list))
      return list.filter(
        (v) =>
          typeof v?.name === 'string' &&
          Array.isArray(v.tasks) &&
          v.tasks.length &&
          v.tasks.every(
            (task: Assignment) =>
              task &&
              ['current', 'empty', 'worktree'].includes(task.workspace) &&
              [task.name, task.brief, task.role, task.doneWhen].every((s) => typeof s === 'string') &&
              (!task.dependsOn || Array.isArray(task.dependsOn)),
          ),
      );
  } catch {}
  return [];
}

export function formatGoal(t: Assignment, goal: string, tr: Tr) {
  return [
    tr('Overall goal', '【Swarm 总目标】') + ' ' + goal.trim(),
    t.role.trim() && tr('Role', '【负责角色】') + ' ' + t.role.trim(),
    tr('Brief', '【任务简报】') + ' ' + t.brief.trim(),
    t.doneWhen.trim() && tr('Acceptance criteria', '【完成标准】') + ' ' + t.doneWhen.trim(),
  ]
    .filter(Boolean)
    .join('\n');
}

export function checkPlan(
  tasks: EditableTask[],
  goal: string,
  members: AgentSeat[],
  room: Room,
  tr: Tr,
) {
  if (room.paused) return tr('Resume the project first.', '请先恢复项目。');
  if (!goal.trim()) return tr('Enter a goal.', '请填写总目标。');
  if (members.length < 2)
    return tr(
      'Add two eligible members for independent review.',
      '需要至少两名可参与协作的成员，才能独立验收。',
    );
  if (new Set(tasks.map((task) => task.name.trim())).size !== tasks.length)
    return tr('Use unique task names.', '分任务名称不能重复。');
  for (const [i, task] of tasks.entries()) {
    if (task.createdId) continue;
    const prefix = '#' + (i + 1) + ' · ';
    if (!task.name.trim() || !task.brief.trim())
      return prefix + tr('Enter a name and brief.', '请填写名称和简报。');
    if (task.name.trim().length > 80 || formatGoal(task, goal, tr).length > 4000)
      return (
        prefix +
        tr(
          'Use ≤80 characters for names and ≤4000 for the full brief.',
          '名称最多 80 字，总目标与简报合计最多 4000 字。',
        )
      );
    if (task.workspace === 'worktree' && (!room.workspacePath || room.cliPermission === 'disabled'))
      return (
        prefix + tr('Bind a project and enable CLI for a worktree.', '使用工作树需绑定项目并启用 CLI。')
      );
    const assigned = [task.member, task.reviewer, ...(task.alternate ? [task.alternate] : [])];
    if (
      new Set(assigned).size !== assigned.length ||
      assigned.some((name) => !members.some((a) => a.name === name))
    )
      return (
        prefix + tr('Select separate eligible people for each role.', '请为各角色选择不同的可用成员。')
      );
    if (
      (task.dependsOn?.length ?? 0) > 12 ||
      task.dependsOn?.some((d) => !Number.isInteger(d) || d < 0 || d >= i)
    )
      return prefix + tr('Select up to 12 earlier tasks.', '请选择最多 12 个前置任务。');
  }
  return '';
}

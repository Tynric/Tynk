import { useMemo } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { useI18n } from '../i18n';
import type { AgentSeat, ArtifactVersion, ProjectPhase, Room, RoomTask } from '../types';

const PHASES: { id: ProjectPhase; en: string; zh: string }[] = [
  { id: 'planning', en: 'Planning', zh: '规划讨论' },
  { id: 'building', en: 'Building', zh: '搭建开发' },
  { id: 'verifying', en: 'Verifying', zh: '验收测试' },
  { id: 'waiting_decision', en: 'Needs Decision', zh: '待你拍板' },
  { id: 'done', en: 'Done', zh: '已完成' },
];

const ACTIVE_PILL_CLS: Record<ProjectPhase, string> = {
  planning: 'bg-blue-50 text-blue-700 ring-1 ring-blue-200',
  building: 'bg-blue-50 text-blue-700 ring-1 ring-blue-200',
  verifying: 'bg-purple-50 text-purple-700 ring-1 ring-purple-200',
  waiting_decision: 'bg-amber-100 text-amber-800 ring-1 ring-amber-200',
  done: 'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-200',
};

function firstBullet(markdown: string, heading: string): string {
  const m = markdown.match(new RegExp(`^#{1,4}\\s*.*${heading}[^\\n]*\\n([\\s\\S]*?)(?=^#{1,4}\\s|$)`, 'm'));
  if (!m) return '';
  for (const raw of m[1].split('\n')) {
    const line = raw.replace(/^[-*•\d.)、\s]+/, '').trim();
    if (!line || /^[（(]?暂无|^[（(]?无[）)]?$/.test(line)) continue;
    return line;
  }
  return '';
}

function resolvePhase(
  room: Room,
  tasks: RoomTask[],
  workingAgents: AgentSeat[],
  statusContent: string,
): { phase: ProjectPhase; summary: string } | null {
  if (room.projectPhase?.phase) {
    return {
      phase: room.projectPhase.phase,
      summary: room.projectPhase.summary?.trim() || '',
    };
  }

  // Fallback 1: infer from structured tasks
  if (tasks.length > 0) {
    const reviewTask = tasks.find((t) => t.status === 'review');
    if (reviewTask) return { phase: 'verifying', summary: reviewTask.title };
    const activeTask = tasks.find((t) => t.status === 'in_progress');
    if (activeTask) return { phase: 'building', summary: activeTask.title };
    if (tasks.every((t) => t.status === 'done')) {
      return { phase: 'done', summary: tasks[tasks.length - 1]?.title || '' };
    }
    const todoTask = tasks.find((t) => t.status === 'todo');
    if (todoTask) return { phase: 'planning', summary: todoTask.title };
  }

  // Fallback 2: infer from latest 项目状态.md
  if (statusContent) {
    const inProgress = firstBullet(statusContent, '进行中');
    const nextStep = firstBullet(statusContent, '下一步');
    const blockers = firstBullet(statusContent, '阻塞点');
    const completed = firstBullet(statusContent, '已完成');
    const combined = `${inProgress}\n${nextStep}\n${blockers}`;

    if (/等(?:待)?(?:老板|用户|人类)?拍板|需(?:要)?(?:老板|用户|人类)(?:确认|决定|指定|拍板)/.test(combined)) {
      return { phase: 'waiting_decision', summary: blockers || nextStep || inProgress };
    }
    if (/验收|测试|复测|审查|核对|review|verify/i.test(`${inProgress} ${nextStep}`)) {
      return { phase: 'verifying', summary: inProgress || nextStep };
    }
    if (/已全部完成|已交付|全部收口|已结项/.test(combined)) {
      return { phase: 'done', summary: completed || inProgress };
    }
    if (/搭建|开发|构建|编写|实现|修改|修复|生成|写代码|已写入|已结束/.test(combined)) {
      return { phase: 'building', summary: inProgress || nextStep || completed };
    }
    if (inProgress || nextStep || blockers) {
      return { phase: 'planning', summary: inProgress || nextStep || blockers };
    }
  }

  if (workingAgents.length > 0) {
    return { phase: 'building', summary: '' };
  }
  return null;
}

export function ProjectPhaseBar({
  room,
  agents,
  tasks,
  latestStatus,
  onOpenStatus,
}: {
  room: Room;
  agents: AgentSeat[];
  tasks: RoomTask[];
  latestStatus?: ArtifactVersion | null;
  onOpenStatus: () => void;
}) {
  const { tr } = useI18n();
  const workingAgents = useMemo(
    () => agents.filter((a) => !a.muted && a.status === 'working'),
    [agents],
  );
  const statusContent = latestStatus?.author !== 'System' ? (latestStatus?.content?.trim() || '') : '';
  const resolved = useMemo(
    () => resolvePhase(room, tasks, workingAgents, statusContent),
    [room, tasks, workingAgents, statusContent],
  );

  if (!resolved) return null;

  const activeIdx = PHASES.findIndex((p) => p.id === resolved.phase);

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-slate-200/70 bg-slate-50/45 px-5 py-1.5 text-[11px]">
      <div className="flex flex-wrap items-center gap-1">
        {PHASES.map((step, idx) => {
          const isCurrent = step.id === resolved.phase;
          const isPast = idx < activeIdx && resolved.phase !== 'waiting_decision';
          return (
            <span key={step.id} className="inline-flex items-center gap-1">
              {idx > 0 && <ChevronRight className="h-3 w-3 text-slate-300" aria-hidden />}
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium transition ${
                  isCurrent
                    ? ACTIVE_PILL_CLS[step.id]
                    : isPast
                      ? 'text-slate-500'
                      : 'text-slate-400'
                }`}
              >
                {isPast && <Check className="h-2.5 w-2.5 text-emerald-500" aria-hidden />}
                {tr(step.en, step.zh)}
              </span>
            </span>
          );
        })}
      </div>

      <button
        type="button"
        onClick={onOpenStatus}
        title={resolved.summary || tr('Open project status', '查看项目状态')}
        className="flex min-w-0 max-w-full items-center gap-1.5 text-left text-[11px] text-slate-600 transition hover:text-slate-900"
      >
        {workingAgents.length > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
            {tr('Working', '执行中')}: {workingAgents.map((a) => a.name).join('、')}
          </span>
        )}
        {resolved.summary && (
          <span className="max-w-[340px] truncate text-slate-500">{resolved.summary}</span>
        )}
      </button>
    </div>
  );
}

/**
 * Compact single-pill phase indicator designed to sit inline inside ContactBar,
 * clicking opens the expandable status & filter drawer with the full 5-stage stepper.
 */
export function ProjectPhasePill({
  room,
  agents,
  tasks,
  latestStatus,
  onOpenStatus,
}: {
  room: Room;
  agents: AgentSeat[];
  tasks: RoomTask[];
  latestStatus?: ArtifactVersion | null;
  onOpenStatus: () => void;
}) {
  const { tr } = useI18n();
  const workingAgents = useMemo(
    () => agents.filter((a) => !a.muted && a.status === 'working'),
    [agents],
  );
  const statusContent = latestStatus?.author !== 'System' ? (latestStatus?.content?.trim() || '') : '';
  const resolved = useMemo(
    () => resolvePhase(room, tasks, workingAgents, statusContent),
    [room, tasks, workingAgents, statusContent],
  );

  if (!resolved) return null;
  const current = PHASES.find((p) => p.id === resolved.phase);
  if (!current) return null;

  return (
    <button
      type="button"
      onClick={onOpenStatus}
      title={resolved.summary ? `${tr(current.en, current.zh)} · ${resolved.summary}` : tr('View project phase & status', '查看项目阶段与状态')}
      className="contact-phase-pill inline-flex min-w-0 items-center gap-1 !rounded-full !px-1.5 !py-0.5 text-[11px]"
    >
      <span
        className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${ACTIVE_PILL_CLS[resolved.phase]}`}
      >
        {workingAgents.length > 0 && (
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
        )}
        {tr(current.en, current.zh)}
      </span>
    </button>
  );
}

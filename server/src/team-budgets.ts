import { hold } from '../../v2/hub-core/schedule.js';
import type { LongTaskAndExperienceStore, LongTaskRun } from './long-tasks.js';
import type { WorkspaceStore } from './store.js';

export class TeamBudgets {
  constructor(
    private workspace: WorkspaceStore,
    private budgets: LongTaskAndExperienceStore,
  ) {}

  install() {
    const store = this.workspace;
    store.teamBudgetGate = (project, task, now) => {
      if (!task.teamBudgetId) return;
      if (!store.getStorage()) return '限额任务需要 SQLite 工作区';
      if (
        store
          .listTaskAttempts({ taskId: task.id, activeOnly: true })
          .some((a) => a.status === 'needs_verification')
      )
        return '执行中断，请先核对结果';
      return this.budgets.teamBlockReason(task.teamBudgetId, project.id, task.id, task.goal, now);
    };
    // The workspace has already reconciled attempts. No previous runner is owned by this Hub.
    for (const room of store.listRooms()) {
      const team = store.getTeam(room.id);
      if (!team) continue;
      const runs = this.budgets
        .listLongTasks(room.id)
        .filter((b) => b.teamScope && !['completed', 'cancelled'].includes(b.status));
      if (!runs.length && !team.tasks.some((t) => t.teamBudgetId)) continue;
      const next = structuredClone(team);
      let changed = false;
      for (const budget of runs) {
        if (budget.reservedSteps?.length) {
          this.budgets.takeoverLongTask(budget.id, { by: 'Hub', note: 'Interrupted team reservation' });
        }
        // A crash can split the initial binding across the two databases. Never
        // run affected work unguarded after recovering an older workspace.
        const detached = next.tasks.filter(
          (t) => (budget.teamScope === 'goal' ? t.goal : t.id) === budget.taskId && !t.teamBudgetId,
        );
        if (detached.length) {
          this.budgets.takeoverLongTask(budget.id, { by: 'Hub', note: 'Check restored binding' });
          for (const t of detached) t.teamBudgetId = budget.id;
          changed = true;
        }
      }
      for (const t of next.tasks) {
        if (!t.teamBudgetId || !t.run) continue;
        const run = next.runs.find((r) => r.id === t.run && !r.ended);
        if (!run) continue;
        hold(next, t, run, '执行已中断，请先核对限额和执行记录', Date.now());
        changed = true;
      }
      if (changed) store.saveTeam(room.id, next);
    }
  }

  create(input: Parameters<LongTaskAndExperienceStore['createLongTask']>[0], goalText?: string) {
    const { roomId, teamScope, taskId } = input;
    if (!teamScope) return this.budgets.createLongTask(input);
    if (!this.workspace.getStorage()) throw new Error('Team budgets require SQLite · 限额任务需要 SQLite');
    if (goalText !== undefined) {
      if (teamScope !== 'goal' || taskId || !goalText.trim()) throw new Error('Expected a new team goal');
      let budget: LongTaskRun | undefined;
      this.workspace.teamAction(roomId, { op: 'goal', text: goalText }, undefined, {
        bindGoal: (id) => {
          budget = this.budgets.createLongTask({ ...input, taskId: id });
          return budget.id;
        },
      });
      if (!budget) throw new Error('Goal was not created');
      return budget;
    }
    const team = structuredClone(this.workspace.getTeam(roomId));
    const target = team?.tasks.find((t) => t.id === taskId);
    if (!team || team.archived || !target || (target.kind === 'plan') !== (teamScope === 'goal'))
      throw new Error('Choose an available task in this project · 请重新选择本项目的任务');
    const selected = team.tasks.filter((t) => (teamScope === 'goal' ? t.goal : t.id) === taskId);
    if (
      !selected.some((t) => !['done', 'cancelled'].includes(t.phase)) ||
      selected.some(
        (t) =>
          t.teamBudgetId ||
          t.run ||
          this.workspace.listTaskAttempts({ roomId, taskId: t.id, activeOnly: true }).length,
      )
    )
      throw new Error('Task already bound, finished or in use · 任务已绑定、已结束或正在执行，请刷新后选择');
    const budget = this.budgets.createLongTask(input);
    for (const t of selected) {
      t.teamBudgetId = budget.id;
      t.offered = undefined;
    }
    this.workspace.saveTeam(roomId, team);
    return budget;
  }

  assertCanComplete(id: string) {
    const budget = this.budgets.getLongTask(id);
    if (!budget?.teamScope) return;
    if (
      this.workspace
        .getTeam(budget.roomId)
        ?.tasks.some((t) => t.teamBudgetId === id && !['done', 'cancelled'].includes(t.phase))
    )
      throw new Error('Finish or cancel the bound tasks first · 请先结束或取消关联任务');
  }

  assertCanResolveStep(id: string, token: string, decision: 'unused' | 'called') {
    const step = this.budgets.getLongTask(id)?.teamSteps?.[token];
    if (!step) return;
    const attempt = this.workspace.getTaskAttempt(step.attemptId);
    if (attempt && ['claimed', 'running'].includes(attempt.status))
      throw new Error('Wait for the active runner · 本机仍在执行，暂不可核销');
    if (attempt?.externalCallDispatched === false && decision === 'called')
      throw new Error('Dispatch was not reached · 此次在派单前中断，请释放预占');
  }

  pendingForAttempt(attempt: { roomId: string; taskId: string; attemptId: string; step: string }) {
    if (attempt.step === 'integrate') return false;
    const task = this.workspace.getTeam(attempt.roomId)?.tasks.find((t) => t.id === attempt.taskId);
    if (!task?.teamBudgetId) return false;
    const budget = this.budgets.getLongTask(task.teamBudgetId);
    return !budget?.checkpoints.some((cp) => cp.teamStep?.attemptId === attempt.attemptId);
  }

  assertCanResolveAttempt(id: string) {
    const attempt = this.workspace.getTaskAttempt(id);
    if (!attempt || attempt.status !== 'needs_verification')
      throw new Error('Only interrupted attempts may be resolved · 仅可核对已中断的执行');
    if (this.pendingForAttempt(attempt))
      throw new Error('Verify the reserved call in Long Tasks first · 请先在长任务限额中核对本次预占');
  }
}

import { useMemo, useState } from 'react';
import { ArrowUpRight, GitBranch, ZoomIn, ZoomOut } from 'lucide-react';
import type { Room } from '../types';
import { goTo, taskDisplay } from './TeamProgress';

// Each column can start only after its predecessors. Dashed links show the planning step.
export function TaskNetwork({ team, close }: { team: Room['team']; close: () => void }) {
  const [zoom, setZoom] = useState(1);
  const [selected, select] = useState('');
  const [goal, filter] = useState('');
  const [query, search] = useState('');
  const { nodes, edges, width, height } = useMemo(() => {
    const tasks = (team?.tasks ?? []).filter((t) => !goal || t.goal === goal);
    const ids = new Set(tasks.map((t) => t.id));
    const depths = new Map<string, number>();
    const lanes = new Map<number, number>();
    const nodes = tasks.map((task) => {
      const deps = task.requires.filter((k) => ids.has(k));
      const parents = deps.length
        ? deps
        : task.goal !== task.id && ids.has(task.goal)
          ? [task.goal]
          : [];
      const col = parents.reduce((acc, k) => Math.max(acc, (depths.get(k) ?? 0) + 1), 0);
      depths.set(task.id, col);
      const lane = lanes.get(col) ?? 0;
      lanes.set(col, lane + 1);
      return {
        task,
        parents,
        planned: !deps.length,
        x: 24 + col * 278,
        y: 30 + lane * 126,
        ...taskDisplay(team, task),
      };
    });
    const byId = new Map(nodes.map((n) => [n.task.id, n]));
    const edges = nodes.flatMap((n) => n.parents.map((id) => ({ from: byId.get(id)!, to: n })));
    return {
      nodes,
      edges,
      width: Math.max(320, ...nodes.map((n) => n.x + 254)),
      height: Math.max(156, ...nodes.map((n) => n.y + 122)),
    };
  }, [team, goal]);
  const match = nodes.filter((n) =>
    (n.task.title + ' ' + (n.owner ?? '')).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const active = nodes.find((n) => n.task.id === selected);
  const related = new Set([
    selected,
    ...edges.flatMap((e) =>
      e.from.task.id === selected || e.to.task.id === selected ? [e.from.task.id, e.to.task.id] : [],
    ),
  ]);
  function focus(id: string) {
    select(id);
    document.getElementById('dep-' + id)?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }
  return (
    <div className="task-graph flex h-full min-h-0 flex-col">
      <div className="graph-tools">
        <button onClick={close}>← 项目地图</button>
        <b>任务依赖</b>
        <select
          aria-label="按目标筛选"
          value={goal}
          onChange={(e) => {
            filter(e.target.value);
            select('');
          }}
        >
          <option value="">全部目标</option>
          {team?.tasks
            .filter((t) => t.id === t.goal)
            .map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
        </select>
        <input
          aria-label="搜索依赖"
          placeholder="搜索任务或负责人"
          value={query}
          onChange={(e) => {
            search(e.target.value);
            select('');
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && match.length)
              focus(match[(match.findIndex((n) => n.task.id === selected) + 1) % match.length].task.id);
          }}
        />
        <button title="缩小依赖图" onClick={() => setZoom((z) => Math.max(0.4, z - 0.1))}>
          <ZoomOut size={15} />
        </button>
        <button title="还原比例" onClick={() => setZoom(1)}>
          {Math.round(zoom * 100)}%
        </button>
        <button title="放大依赖图" onClick={() => setZoom((z) => Math.min(2, z + 0.1))}>
          <ZoomIn size={15} />
        </button>
      </div>
      <div className="graph-canvas" onClick={() => select('')}>
        {nodes.length ? (
          <div style={{ width: width * zoom, height: height * zoom, overflow: 'hidden' }}>
            <div
              style={{
                width,
                height,
                position: 'relative',
                transform: 'scale(' + zoom + ')',
                transformOrigin: 'top left',
              }}
            >
              <svg width={width} height={height} aria-hidden="true">
                <defs>
                  <marker id="task-tip" markerWidth="7" markerHeight="7" refX="6" refY="3" orient="auto">
                    <path d="M0 0 L6 3 L0 6Z" fill="#858d95" />
                  </marker>
                </defs>
                {edges.map(({ from, to }) => {
                  const x = from.x + 216,
                    y = from.y + 46,
                    X = to.x - 3,
                    Y = to.y + 46;
                  const highlighted = selected && (from.task.id === selected || to.task.id === selected);
                  return (
                    <path
                      key={from.task.id + to.task.id}
                      d={`M${x} ${y} C${x + 36} ${y} ${X - 36} ${Y} ${X} ${Y}`}
                      fill="none"
                      markerEnd="url(#task-tip)"
                      stroke={highlighted ? '#2763d9' : '#a9b0b8'}
                      strokeWidth={highlighted ? 2 : 1.5}
                      strokeDasharray={to.planned ? '4 4' : undefined}
                    />
                  );
                })}
              </svg>
              {nodes.map((n) => (
                <button
                  key={n.task.id}
                  id={'dep-' + n.task.id}
                  className="graph-task"
                  style={{
                    left: n.x,
                    top: n.y,
                    opacity: (selected ? !related.has(n.task.id) : query && !match.includes(n))
                      ? 0.42
                      : 1,
                  }}
                  aria-pressed={n.task.id === selected}
                  onClick={(e) => {
                    e.stopPropagation();
                    select(n.task.id);
                  }}
                  onDoubleClick={() => goTo('progress', n.task.id)}
                >
                  <span className="flex gap-2 text-xs">
                    <span data-phase={n.task.phase}>{n.label}</span>
                    <span className="truncate text-neutral-500">
                      {n.owner || (n.task.kind === 'plan' ? '目标拆分' : '')}
                    </span>
                  </span>
                  <span className="mt-2 line-clamp-2">{n.task.title}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="grid h-full place-content-center justify-items-center gap-3 text-sm text-neutral-500">
            <GitBranch />
            发送团队目标后可在这里查看分工和依赖。
          </div>
        )}
      </div>
      <div className="graph-tools">
        {active ? (
          <>
            <b className="max-w-[42%] truncate">{active.task.title}</b>
            <span>
              前置 {active.task.requires.length} · 后续 {edges.filter((e) => e.from === active).length}
            </span>
            <button
              className="ml-auto flex items-center gap-1"
              onClick={() => goTo('progress', active.task.id)}
            >
              查看任务
              <ArrowUpRight size={14} />
            </button>
          </>
        ) : (
          <span>虚线表示目标拆分，实线指向依赖前一步的任务。点击节点查看关联。</span>
        )}
      </div>
    </div>
  );
}

import {TaskNetwork} from './TaskNetwork'
import {useShallow} from 'zustand/react/shallow'
import { goTo } from './TeamProgress';
import { useMemo, useState, useEffect, useRef } from 'react';
import {
  Search, ZoomIn, ZoomOut, LocateFixed, Maximize2,
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  Check,
  Copy,
  GitBranch,
  MapPin,
  PackageCheck,
  Plus,
  RotateCcw,
  Scale,
  X,
} from 'lucide-react';
import { useWorkspaceStore } from '../store';
import type { MapEdgeStatus, MapNodeType, ProjectMapEdge, ProjectMapNode } from '../types';

const NODE_META: Record<
  MapNodeType,
  {
    label: string;
    icon: typeof GitBranch;
    fill: string;
    ring: string;
    badgeCls: string;
  }
> = {
  branch: {
    label: '方向 / 测试',
    icon: GitBranch,
    fill: '#3b82f6',
    ring: 'rgba(59,130,246,0.22)',
    badgeCls: 'bg-blue-50 text-blue-700',
  },
  decision: {
    label: '关键拍板',
    icon: Scale,
    fill: '#9333ea',
    ring: 'rgba(147,51,234,0.22)',
    badgeCls: 'bg-purple-50 text-purple-700',
  },
  deliverable: {
    label: '阶段成果',
    icon: PackageCheck,
    fill: '#10b981',
    ring: 'rgba(16,185,129,0.22)',
    badgeCls: 'bg-emerald-50 text-emerald-700',
  },
  deadend: {
    label: '回退 / 死胡同',
    icon: AlertTriangle,
    fill: '#f43f5e',
    ring: 'rgba(244,63,94,0.22)',
    badgeCls: 'bg-rose-50 text-rose-700',
  },
};

const EDGE_STATUS_META: Record<
  MapEdgeStatus,
  { label: string; stroke: string; dashed: boolean; pillCls: string; next: MapEdgeStatus }
> = {
  active: {
    label: '探索中',
    stroke: '#3b82f6',
    dashed: false,
    pillCls: 'border-blue-200 bg-blue-50 text-blue-700',
    next: 'adopted',
  },
  adopted: {
    label: '已采纳',
    stroke: '#10b981',
    dashed: false,
    pillCls: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    next: 'abandoned',
  },
  abandoned: {
    label: '已回退',
    stroke: '#f43f5e',
    dashed: true,
    pillCls: 'border-rose-200 bg-rose-50 text-rose-700',
    next: 'active',
  },
};

interface PositionedDot {
  node: ProjectMapNode;
  cx: number;
  cy: number;
}

function computeDotTreeLayout(
  nodes: ProjectMapNode[],
  direction: 'LR' | 'TD'
): { positioned: PositionedDot[]; width: number; height: number } {
  const STEP_MAIN = direction === 'LR' ? 128 : 68;
  const STEP_CROSS = direction === 'LR' ? 86 : 330;
  const PAD_X = direction === 'LR' ? 76 : 64;
  const PAD_Y = 48;

  const nodeIds = new Set(nodes.map((n) => n.id));
  const childrenMap = new Map<string, ProjectMapNode[]>();
  const roots: ProjectMapNode[] = [];

  for (const n of nodes) {
    if (n.parentId && nodeIds.has(n.parentId) && n.parentId !== n.id) {
      const arr = childrenMap.get(n.parentId) ?? [];
      arr.push(n);
      childrenMap.set(n.parentId, arr);
    } else {
      roots.push(n);
    }
  }

  const leafSpan = new Map<string, number>();
  const visitedSpan = new Set<string>();
  const calcSpan = (id: string): number => {
    if (visitedSpan.has(id)) return 1;
    visitedSpan.add(id);
    const kids = childrenMap.get(id) ?? [];
    if (kids.length === 0) {
      leafSpan.set(id, 1);
      return 1;
    }
    const sum = kids.reduce((acc, k) => acc + calcSpan(k.id), 0);
    leafSpan.set(id, Math.max(1, sum));
    return Math.max(1, sum);
  };
  for (const r of roots) calcSpan(r.id);

  const positioned: PositionedDot[] = [];
  const placed = new Set<string>();
  let maxX = 0;
  let maxY = 0;

  const place = (node: ProjectMapNode, depth: number, crossStart: number) => {
    if (placed.has(node.id)) return;
    placed.add(node.id);
    const span = leafSpan.get(node.id) ?? 1;
    const crossCenter = crossStart + (span - 1) / 2;

    const cx =
      direction === 'LR'
        ? PAD_X + depth * STEP_MAIN
        : PAD_X + crossCenter * STEP_CROSS;
    const cy =
      direction === 'LR'
        ? PAD_Y + crossCenter * STEP_CROSS
        : PAD_Y + depth * STEP_MAIN;

    positioned.push({ node, cx, cy });
    maxX = Math.max(maxX, cx + (direction === 'TD' ? 320 : PAD_X));
    maxY = Math.max(maxY, cy + PAD_Y + 16);

    let cursor = crossStart;
    for (const child of childrenMap.get(node.id) ?? []) {
      const childSpan = leafSpan.get(child.id) ?? 1;
      place(child, depth + 1, cursor);
      cursor += childSpan;
    }
  };

  let rootCursor = 0;
  for (const r of roots) {
    const rSpan = leafSpan.get(r.id) ?? 1;
    place(r, 0, rootCursor);
    rootCursor += rSpan;
  }

  for (const n of nodes) if(!placed.has(n.id)){place(n,0,rootCursor);rootCursor+=leafSpan.get(n.id)??1}
  return {
    positioned,
    width: Math.max(420, maxX),
    height: Math.max(260, maxY),
  };
}

function shortNodeCaption(summary: string, maxLen = 10): string {
  const clean = summary
    .replace(/^(完成任务[:：]\s*|产出[:：]\s*|产物更新[:：]\s*)/, '')
    .replace(/^#+\s*/, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

export function ProjectMapView() {
  const {
    activeRoomId,
    rooms,
    mapNodes,
    mapEdges,
    addMapNode,
    setMapPointer,
    updateMapEdge,
  } = useWorkspaceStore(useShallow(s=>({activeRoomId:s.activeRoomId,rooms:s.rooms,mapNodes:s.mapNodes,mapEdges:s.mapEdges,addMapNode:s.addMapNode,setMapPointer:s.setMapPointer,updateMapEdge:s.updateMapEdge})));

  const canvas=useRef<HTMLDivElement>(null);
  const [query,setQuery]=useState('');
  const [category,setCategory]=useState<MapNodeType|'all'>('all');
  const [zoom,setZoom]=useState(1);
  const [direction, setDirection] = useState<'LR' | 'TD'>('TD');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const [pinnedNodeId, setPinnedNodeId] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [nodeType, setNodeType] = useState<MapNodeType>('branch');
  const [summary, setSummary] = useState('');
  const [parentId, setParentId] = useState<string>('');
  const [tried, setTried] = useState('');
  const [abandonReason, setAbandonReason] = useState('');
  const [formError, setFormError] = useState('');
  const [copiedMermaid, setCopiedMermaid] = useState(false);
  const [trailExpanded, setTrailExpanded] = useState(false);

  const room = rooms.find((r) => r.id === activeRoomId);
  const currentId = room?.currentMapNodeId ?? null;

  const roomNodes = useMemo(
    () => mapNodes.filter((n) => n.roomId === activeRoomId).sort((a, b) => a.createdAt - b.createdAt),
    [mapNodes, activeRoomId]
  );
  const roomEdges = useMemo(
    () => mapEdges.filter((e) => e.roomId === activeRoomId),
    [mapEdges, activeRoomId]
  );

  const edgeByPair = useMemo(() => {
    const m = new Map<string, ProjectMapEdge>();
    for (const e of roomEdges) {
      m.set(`${e.fromNodeId}->${e.toNodeId}`, e);
    }
    return m;
  }, [roomEdges]);

  const counts = useMemo(
    () => ({
      branch: roomNodes.filter((n) => n.type === 'branch').length,
      decision: roomNodes.filter((n) => n.type === 'decision').length,
      deliverable: roomNodes.filter((n) => n.type === 'deliverable').length,
      deadend: roomNodes.filter((n) => n.type === 'deadend').length,
    }),
    [roomNodes]
  );

  const layout = useMemo(() => computeDotTreeLayout(roomNodes, direction), [roomNodes, direction]);
  const posById = useMemo(() => {
    const m = new Map<string, PositionedDot>();
    for (const p of layout.positioned) m.set(p.node.id, p);
    return m;
  }, [layout.positioned]);

  const matches=roomNodes.filter(n=>(category==='all'||n.type===category)&&
    [n.summary,n.createdBy,n.tried,n.abandonReason,n.artifactTitle].join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  const hitIds=new Set(matches.map(n=>n.id));
  const highlight=category!=='all'||Boolean(query.trim());
  const trail:ProjectMapNode[]=[];
  let ancestor=posById.get(pinnedNodeId??currentId??'')?.node;
  while(ancestor&&!trail.includes(ancestor)){
    trail.unshift(ancestor);
    ancestor=posById.get(ancestor.parentId??'')?.node;
  }
  const center=(id:string,scale=zoom)=>{
    const el=canvas.current, node=posById.get(id);
    if(!el||!node)return;
    el.scrollTo({left:node.cx*scale+16-el.clientWidth/2,top:node.cy*scale+16-el.clientHeight/2,behavior:'auto'})
  }
  const focus=(id:string)=>{
    setHoveredNodeId(null);setPinnedNodeId(id);center(id)
  }
  const fit=()=>{
    const el=canvas.current;if(!el)return
    setZoom(Math.max(.05,Math.min(1,(el.clientWidth-36)/layout.width,(el.clientHeight-36)/layout.height)))
    el.scrollTo(0,0)
  }
  useEffect(()=>{
    setTrailExpanded(false);
    const key='tynk:map:'+activeRoomId;
    const target=sessionStorage.getItem(key);
    const clear=window.setTimeout(()=>sessionStorage.removeItem(key),0);
    if(target&&posById.has(target))focus(target);
    else if(currentId)center(currentId);
    return ()=>clearTimeout(clear);
  },[activeRoomId])
  useEffect(()=>{
   if(zoom*layout.width<=(canvas.current?.clientWidth??0)&&zoom*layout.height<=(canvas.current?.clientHeight??0))return
   const id=pinnedNodeId??currentId;if(id)center(id)
  },[direction,zoom])
  const activeNodeId = pinnedNodeId ?? hoveredNodeId;
  const activeNode = activeNodeId ? roomNodes.find((n) => n.id === activeNodeId) ?? null : null;

  const openAddFrom = (fromId?: string, presetType: MapNodeType = 'branch') => {
    setParentId(fromId ?? currentId ?? '');
    setNodeType(presetType);
    setFormError('');
    setShowAdd(true);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError('');
    const err = await addMapNode(activeRoomId, {
      type: nodeType,
      summary: summary.trim(),
      parentId: parentId || undefined,
      tried: nodeType === 'deadend' ? tried.trim() : undefined,
      abandonReason: nodeType === 'deadend' ? abandonReason.trim() : undefined,
    });
    if (err) {
      setFormError(err);
      return;
    }
    setSummary('');
    setTried('');
    setAbandonReason('');
    setParentId('');
    setShowAdd(false);
  };

  const handleCopyMermaid = async () => {
    const res = await fetch(`/api/rooms/${activeRoomId}/map`);
    if (!res.ok) return;
    const data = await res.json();
    await navigator.clipboard.writeText(data.mermaid || '');
    setCopiedMermaid(true);
    setTimeout(() => setCopiedMermaid(false), 1800);
  };

  const visualEdges = useMemo(() => {
    const list: {
      key: string;
      from: PositionedDot;
      to: PositionedDot;
      edge?: ProjectMapEdge;
      status: MapEdgeStatus;
    }[] = [];
    const seen = new Set<string>();

    for (const e of roomEdges) {
      const from = posById.get(e.fromNodeId);
      const to = posById.get(e.toNodeId);
      if (!from || !to) continue;
      const key = `${e.fromNodeId}->${e.toNodeId}`;
      seen.add(key);
      list.push({
        key,
        from,
        to,
        edge: e,
        status: to.node.type === 'deadend' ? 'abandoned' : e.status,
      });
    }

    for (const p of layout.positioned) {
      if (!p.node.parentId) continue;
      const key = `${p.node.parentId}->${p.node.id}`;
      if (seen.has(key)) continue;
      const from = posById.get(p.node.parentId);
      if (!from) continue;
      const explicit = edgeByPair.get(key);
      list.push({
        key,
        from,
        to: p,
        edge: explicit,
        status: p.node.type === 'deadend' ? 'abandoned' : explicit?.status ?? 'active',
      });
    }

    return list;
  }, [roomEdges, layout.positioned, posById, edgeByPair]);

  const [network,toggleNetwork]=useState(false)
  if(network)return <TaskNetwork team={room?.team} close={()=>toggleNetwork(false)}/>
  const NODE_R = 11;

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden bg-[#f8fafc]" onKeyDown={e=>{if(e.key==='Escape'){setPinnedNodeId(null);setHoveredNodeId(null)}}}>
      {/* Slim Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 bg-white px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2 py-0.5 font-medium text-blue-700">
            <span className="h-2 w-2 rounded-full bg-blue-500" />
            方向 {counts.branch}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-purple-50 px-2 py-0.5 font-medium text-purple-700">
            <span className="h-2 w-2 rounded-full bg-purple-500" />
            拍板 {counts.decision}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2 py-0.5 font-medium text-emerald-700">
            <span className="h-2 w-2 rounded-full bg-emerald-500" />
            成果 {counts.deliverable}
          </span>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-50 px-2 py-0.5 font-medium text-rose-700">
            <span className="h-2 w-2 rounded-full bg-rose-500" />
            回退 {counts.deadend}
          </span>
          <button className="flex items-center gap-1 rounded-lg bg-neutral-100 px-3 py-1.5 text-xs text-neutral-800 hover:bg-neutral-200" onClick={()=>toggleNetwork(true)}><GitBranch size={14}/>任务依赖</button>
          <span className="hidden text-[10px] text-slate-400 xl:inline">
            · 悬停节点看详情，点击节点可操作，点击连线可切换状态
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center rounded-lg border border-slate-200 bg-slate-50 p-0.5">
            <button
              type="button"
              onClick={() => setDirection('LR')}
              title="横向展开（从左到右）"
              className={`rounded-md p-1 transition ${
                direction === 'LR' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-400 hover:text-slate-700'
              }`}
            >
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setDirection('TD')}
              title="纵向展开（从上到下）"
              className={`rounded-md p-1 transition ${
                direction === 'TD' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-400 hover:text-slate-700'
              }`}
            >
              <ArrowDown className="h-3.5 w-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleCopyMermaid()}
            title="复制 Mermaid 流程图代码"
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50"
          >
            {copiedMermaid ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
            {copiedMermaid ? '已复制' : 'Mermaid'}
          </button>

          <button
            type="button"
            onClick={() => openAddFrom(currentId ?? undefined, 'branch')}
            className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white shadow-xs hover:bg-blue-500"
          >
            <Plus className="h-3.5 w-3.5" />
            记节点
          </button>
        </div>
      </div>

      {roomNodes.length>0&&<div className="space-y-2 border-b border-slate-200 bg-white px-4 py-2 text-xs text-slate-600">
        <div className="flex flex-wrap items-center gap-2">
          <form className="flex min-w-40 flex-1 items-center gap-2 rounded-lg border border-slate-200 px-2.5 py-1.5" onSubmit={e=>{e.preventDefault();const next=matches[(matches.findIndex(n=>n.id===pinnedNodeId)+1)%matches.length];if(next)focus(next.id)}}>
            <Search size={14}/><input aria-label="搜索地图" className="min-w-0 flex-1 outline-none" placeholder="搜索节点、成员、回退原因" value={query} onChange={e=>setQuery(e.target.value)}/>
            {highlight&&<button disabled={!matches.length} type="submit" className="text-blue-600 disabled:text-slate-400">{matches.length?matches.length+' 项 · 下一个':'无匹配'}</button>}
          </form>
          <select aria-label="节点类型" value={category} onChange={e=>setCategory(e.target.value as MapNodeType|'all')} className="rounded-md border border-slate-200 px-1 py-1.5"><option value="all">所有类型</option>{Object.entries(NODE_META).map(([k,v])=><option key={k} value={k}>{v.label}</option>)}</select>
          <button title="缩小" onClick={()=>setZoom(Math.max(.05,zoom/1.25))}><ZoomOut size={15}/></button>
          <button title="还原比例" className="w-9 tabular-nums" onClick={()=>setZoom(1)}>{Math.round(zoom*100)}%</button>
          <button title="放大" onClick={()=>setZoom(Math.min(2,zoom*1.25))}><ZoomIn size={15}/></button>
          <button title="适应画布" onClick={fit}><Maximize2 size={15}/></button>
          <button className="flex items-center gap-1 text-blue-600 disabled:text-slate-400" disabled={!currentId} onClick={()=>{if(currentId){setZoom(1);focus(currentId)}}}><LocateFixed size={14}/>定位当前</button>
        </div>
        {trail.length > 0 && (
          <div
            className={`flex min-w-0 items-center gap-1 text-[11px] ${
              trailExpanded ? 'flex-wrap gap-y-1' : 'overflow-hidden whitespace-nowrap'
            }`}
          >
            <span className="shrink-0 text-slate-400">{pinnedNodeId ? '选中路径' : '当前路径'}</span>
            {!trailExpanded && trail.length > 3 ? (
              <>
                <button
                  type="button"
                  title={trail[0].summary}
                  onClick={() => focus(trail[0].id)}
                  className="flex shrink-0 items-center gap-1 hover:text-blue-600"
                >
                  <ArrowRight size={11} className="shrink-0 text-slate-400" />
                  <span>{shortNodeCaption(trail[0].summary, 8)}</span>
                </button>
                <button
                  type="button"
                  title={`展开中间隐藏的 ${trail.length - 3} 个节点`}
                  onClick={() => setTrailExpanded(true)}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 hover:bg-slate-200 hover:text-slate-700"
                >
                  <ArrowRight size={10} className="text-slate-400" />
                  <span>… +{trail.length - 3}</span>
                </button>
                <button
                  type="button"
                  title={trail[trail.length - 2].summary}
                  onClick={() => focus(trail[trail.length - 2].id)}
                  className="flex shrink-0 items-center gap-1 hover:text-blue-600"
                >
                  <ArrowRight size={11} className="shrink-0 text-slate-400" />
                  <span>{shortNodeCaption(trail[trail.length - 2].summary, 9)}</span>
                </button>
                <button
                  type="button"
                  title={trail[trail.length - 1].summary}
                  onClick={() => focus(trail[trail.length - 1].id)}
                  className="flex min-w-0 items-center gap-1 font-medium text-slate-800 hover:text-blue-600"
                >
                  <ArrowRight size={11} className="shrink-0 text-slate-400" />
                  <span className="truncate">{shortNodeCaption(trail[trail.length - 1].summary, 14)}</span>
                </button>
              </>
            ) : (
              <>
                {trail.map((n, idx) => {
                  const isLast = idx === trail.length - 1;
                  return (
                    <button
                      key={n.id}
                      type="button"
                      title={n.summary}
                      onClick={() => focus(n.id)}
                      className={`flex items-center gap-1 hover:text-blue-600 ${
                        isLast ? 'min-w-0 font-medium text-slate-800' : 'shrink-0'
                      }`}
                    >
                      <ArrowRight size={11} className="shrink-0 text-slate-400" />
                      <span className={isLast ? 'truncate' : undefined}>
                        {shortNodeCaption(n.summary, isLast ? 14 : 9)}
                      </span>
                    </button>
                  );
                })}
                {trailExpanded && trail.length > 3 && (
                  <button
                    type="button"
                    onClick={() => setTrailExpanded(false)}
                    className="ml-1 shrink-0 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500 hover:bg-slate-200 hover:text-slate-700"
                  >
                    收起
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>}
      <div
        ref={canvas}
        className="project-map-canvas relative min-h-0 flex-1 overflow-auto p-4"
        onClick={() => setPinnedNodeId(null)}
      >
        {roomNodes.length === 0 ? (
          <div className="max-w-sm rounded-2xl border border-dashed border-slate-300 bg-white/90 p-7 text-center shadow-xs backdrop-blur-xs">
            <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-blue-50 text-blue-600">
              <GitBranch className="h-5 w-5" />
            </div>
            <p className="text-sm font-semibold text-slate-800">还没有项目走向节点</p>
            <p className="mt-1.5 text-xs leading-relaxed text-slate-500">
              用节点记录每个方向、测试结果、拍板与回退原因，一屏俯瞰全局，悬停节点即可查看详情。
            </p>
            <button
              type="button"
              onClick={() => openAddFrom(undefined, 'branch')}
              className="mt-4 inline-flex items-center gap-1 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
            >
              <Plus className="h-3.5 w-3.5" />
              记录第一个节点
            </button>
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            preserveAspectRatio="xMidYMid meet"
            width={layout.width*zoom} height={layout.height*zoom}
            className="mx-auto block max-w-none select-none"
          >
            <defs>
              <marker id="dot-arrow-active" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#3b82f6" />
              </marker>
              <marker id="dot-arrow-adopted" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#10b981" />
              </marker>
              <marker id="dot-arrow-abandoned" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#f43f5e" />
              </marker>
            </defs>

            {/* Curved Bezier Edges */}
            {visualEdges.map(({ key, from, to, edge, status }) => {
              const meta = EDGE_STATUS_META[status];
              const x1 = direction === 'LR' ? from.cx + NODE_R + 2 : from.cx;
              const y1 = direction === 'LR' ? from.cy : from.cy + NODE_R + 2;
              const x2 = direction === 'LR' ? to.cx - NODE_R - 4 : to.cx;
              const y2 = direction === 'LR' ? to.cy : to.cy - NODE_R - 4;

              const d =
                direction === 'LR'
                  ? `M ${x1} ${y1} C ${x1 + (x2 - x1) * 0.5} ${y1}, ${x1 + (x2 - x1) * 0.5} ${y2}, ${x2} ${y2}`
                  : `M ${x1} ${y1} C ${x1} ${y1 + (y2 - y1) * 0.5}, ${x2} ${y1 + (y2 - y1) * 0.5}, ${x2} ${y2}`;

              return (
                <g
                  key={key}
                  opacity={pinnedNodeId&&!trail.some(n=>n.id===to.node.id)?0.28:1}
                  className={edge ? 'cursor-pointer' : undefined}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (edge) void updateMapEdge(edge.id, meta.next);
                  }}
                >
                  {/* Invisible thick hit target for easy clicking */}
                  <path d={d} fill="none" stroke="transparent" strokeWidth={14} />
                  <path
                    d={d}
                    fill="none"
                    stroke={meta.stroke}
                    strokeWidth={status === 'adopted' ? 2.6 : 2}
                    strokeDasharray={meta.dashed ? '5 4' : undefined}
                    markerEnd={`url(#dot-arrow-${status})`}
                    opacity={status === 'abandoned' ? 0.65 : 0.85}
                  />
                </g>
              );
            })}

            {/* Node Dots + Crisp Short Captions */}
            {layout.positioned.map(({ node, cx, cy }) => {
              const meta = NODE_META[node.type];
              const isHere = node.id === currentId;
              const isHovered = node.id === hoveredNodeId;
              const isPinned = node.id === pinnedNodeId;
              const isDeadend = node.type === 'deadend';

              return (
                <g
                  key={node.id}
                  tabIndex={0} role="button" aria-label={node.summary}
                  onKeyDown={e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();focus(node.id)}}}
                  opacity={highlight&&!hitIds.has(node.id)&&!isPinned?0.22:1}
                  transform={`translate(${cx}, ${cy})`}
                  className="cursor-pointer"
                  onMouseEnter={(e) => {
                    setHoveredNodeId(node.id);
                    setHoverPos({ x: e.clientX, y: e.clientY });
                  }}
                  onMouseLeave={() => {
                    setHoveredNodeId((prev) => (prev === node.id ? null : prev));
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    setPinnedNodeId((prev) => (prev === node.id ? null : node.id));
                    setHoverPos({ x: e.clientX, y: e.clientY });
                  }}
                >
                  {/* Outer halo ring (current / hovered / pinned) */}
                  {(isHere || isHovered || isPinned) && (
                    <circle
                      r={isHere ? NODE_R + 7 : NODE_R + 5}
                      fill={isHere ? 'rgba(37,99,235,0.16)' : meta.ring}
                    />
                  )}

                  {/* Main colored circle */}
                  <circle
                    r={isHovered || isPinned ? NODE_R + 2 : NODE_R}
                    fill={meta.fill}
                    className="pm-node-dot"
                    data-here={isHere ? 'true' : undefined}
                    strokeWidth={isHere ? 3 : 2.5}
                    opacity={isDeadend && !isHovered && !isPinned ? 0.8 : 1}
                  />

                  {/* Inner indicator dot or X for deadend */}
                  {isDeadend ? (
                    <path
                      d="M -3.5 -3.5 L 3.5 3.5 M 3.5 -3.5 L -3.5 3.5"
                      stroke="#ffffff"
                      strokeWidth={2}
                      strokeLinecap="round"
                    />
                  ) : isHere ? (
                    <circle r={3.5} fill="#ffffff" />
                  ) : null}

                  {/* "当前" tiny badge */}
                  {isHere && (
                    <g transform={direction === 'TD' ? 'translate(-34, 0)' : 'translate(0, -24)'}>
                      <rect x={-16} y={-8} width={32} height={16} rx={8} fill="#2563eb" />
                      <text
                        textAnchor="middle"
                        y={3.2}
                        fill="#ffffff"
                        fontSize={9}
                        fontWeight={600}
                      >
                        当前
                      </text>
                    </g>
                  )}

                  {/* Crisp readable label: right beside dot in vertical mode, below dot in horizontal mode */}
                  <text
                    x={direction === 'TD' ? NODE_R + 10 : 0}
                    y={direction === 'TD' ? 4 : NODE_R + 16}
                    textAnchor={direction === 'TD' ? 'start' : 'middle'}
                    className="pm-node-label"
                    data-deadend={isDeadend ? 'true' : undefined}
                    fontSize={direction === 'TD' ? 13 : 11.5}
                    fontWeight={isHere || isHovered || isPinned ? 600 : 500}
                  >
                    {shortNodeCaption(node.summary, direction === 'TD' ? 18 : 10)}
                  </text>
                </g>
              );
            })}
          </svg>
        )}

        {/* Hover / Pinned Detail Card */}
        {activeNode && (
          <div
            onClick={(e) => e.stopPropagation()}
            style={
              pinnedNodeId
                ? { right: 20, bottom: 20 }
                : hoverPos
                  ? {
                      left: Math.max(16, Math.min(hoverPos.x + 16, window.innerWidth - 320)),
                      top: Math.max(16, Math.min(hoverPos.y - 16, window.innerHeight - 240)),
                    }
                  : { right: 20, bottom: 20 }
            }
            className={`fixed z-30 max-h-[60vh] w-76 max-w-[88vw] overflow-y-auto rounded-2xl border border-slate-200 bg-white/96 p-3.5 shadow-2xl backdrop-blur-md transition-opacity ${
              pinnedNodeId ? 'pointer-events-auto' : 'pointer-events-none'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-semibold ${NODE_META[activeNode.type].badgeCls}`}
                >
                  {NODE_META[activeNode.type].label}
                </span>
                {activeNode.id === currentId && (
                  <span className="inline-flex items-center gap-0.5 rounded-full bg-blue-600 px-1.5 py-0.5 text-[9px] font-semibold text-white">
                    <MapPin className="h-2.5 w-2.5" />
                    当前位置
                  </span>
                )}
              </div>
              {pinnedNodeId ? (
                <button
                  type="button"
                  onClick={() => setPinnedNodeId(null)}
                  className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              ) : (
                <span className="text-[9px] text-slate-400">点击节点固定操作</span>
              )}
            </div>

            <div className="mt-2 text-xs font-semibold leading-relaxed text-slate-900">
              {activeNode.summary}
            </div>

            {activeNode.type === 'deadend' && (
              <div className="mt-2 space-y-1 rounded-xl border border-rose-200/80 bg-rose-50/50 p-2.5 text-[11px] text-rose-900">
                {activeNode.tried && (
                  <div>
                    <span className="font-semibold">测试过什么：</span>
                    {activeNode.tried}
                  </div>
                )}
                <div>
                  <span className="font-semibold">为什么回退：</span>
                  {activeNode.abandonReason}
                </div>
              </div>
            )}

            <div className="mt-2 text-[10px] text-slate-400">
              {activeNode.createdBy} ·{' '}
              {new Date(activeNode.createdAt).toLocaleString([], {
                month: 'numeric',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
              })}
            </div>

            {pinnedNodeId && (
              <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-slate-100 pt-2.5">
                {activeNode.messageSeq&&<button type="button" onClick={()=>{
                  const msg=useWorkspaceStore.getState().messages.find(m=>m.roomId===activeRoomId&&m.seq===activeNode.messageSeq&&!m.whisperTo);
                  if(msg)goTo('chat',msg.id);else window.alert('原消息已归档或不可见。')
                }} className="rounded-md bg-blue-50 px-2 py-1 text-blue-700">回到群聊 #{activeNode.messageSeq}</button>}
                {activeNode.taskId&&<button type="button" onClick={()=>goTo('progress',activeNode.taskId!)} className="rounded-md bg-blue-50 px-2 py-1 text-blue-700">查看任务</button>}
                {activeNode.id !== currentId && activeNode.type !== 'deadend' && (
                  <button
                    type="button"
                    onClick={() => void setMapPointer(activeRoomId, activeNode.id)}
                    className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-500"
                  >
                    <MapPin className="h-3 w-3" />
                    设为当前
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => openAddFrom(activeNode.id, 'branch')}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Plus className="h-3 w-3 text-blue-600" />
                  开分支
                </button>
                <button
                  type="button"
                  onClick={() => openAddFrom(activeNode.id, 'deadend')}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-100"
                >
                  <RotateCcw className="h-3 w-3" />
                  记回退
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Add Node Modal */}
      {showAdd && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-[1px]"
          onClick={() => setShowAdd(false)}
        >
          <form
            onSubmit={handleSubmit}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md space-y-3 rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold text-slate-900">记录项目走向节点</div>
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-4 gap-1.5">
              {(['branch', 'decision', 'deliverable', 'deadend'] as MapNodeType[]).map((t) => {
                const m = NODE_META[t];
                const active = nodeType === t;
                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setNodeType(t)}
                    className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition ${
                      active
                        ? 'border-blue-500 bg-blue-50 text-blue-700'
                        : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>

            <input
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              placeholder={
                nodeType === 'deadend'
                  ? '放弃/回退了哪个方向？（如：尝试 SSE 长轮询方案）'
                  : nodeType === 'deliverable'
                    ? '产出了什么结果？（如：完成登录与额度同步）'
                    : nodeType === 'decision'
                      ? '拍板了什么决定？（如：采用本地 CLI 自动唤醒）'
                      : '新方向或测试内容（如：测试流式输出性能）'
              }
              required
              autoFocus
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-blue-500"
            />

            {roomNodes.length > 0 && (
              <select
                value={parentId}
                onChange={(e) => setParentId(e.target.value)}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-700 outline-none focus:border-blue-500"
              >
                <option value="">自动接在当前位置之后</option>
                {roomNodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    接在：{NODE_META[n.type].label} · {n.summary.slice(0, 32)}
                  </option>
                ))}
              </select>
            )}

            {nodeType === 'deadend' && (
              <div className="space-y-2 rounded-xl border border-rose-200 bg-rose-50/50 p-3">
                <input
                  value={tried}
                  onChange={(e) => setTried(e.target.value)}
                  placeholder="测试/尝试了什么？（选填）"
                  className="w-full rounded-lg border border-rose-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-rose-400"
                />
                <input
                  value={abandonReason}
                  onChange={(e) => setAbandonReason(e.target.value)}
                  placeholder="为什么回退/放弃？（必填，避免团队重踩坑）"
                  required
                  className="w-full rounded-lg border border-rose-300 bg-white px-2.5 py-1.5 text-xs text-slate-900 outline-none focus:border-rose-500"
                />
              </div>
            )}

            {formError && <div className="text-[11px] text-rose-600">{formError}</div>}

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowAdd(false)}
                className="rounded-lg px-3 py-1.5 text-xs text-slate-500 hover:bg-slate-100"
              >
                取消
              </button>
              <button
                type="submit"
                className="rounded-lg bg-blue-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
              >
                写入地图
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

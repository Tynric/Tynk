import { directManager as resolveManagerName, defaultContacts } from '../../../v2/hub-core/contacts.js';
import { useState } from 'react';
import { Crown, GripVertical, Sparkles, X } from 'lucide-react';
import type { AgentSeat, CollaborationMode, Room } from '../types';
import { useI18n } from '../i18n';
import { AgentIcon } from './AgentBadge';

interface OrgChartPanelProps {
  room: Room;
  members: AgentSeat[];
  onUpdateRoom: (
    roomId: string,
    patch: Partial<Pick<Room, 'mode' | 'leadName'>>,
  ) => Promise<void>;
  onUpdateAgent: (
    agentId: string,
    patch: Partial<Pick<AgentSeat, 'role' | 'reportsTo'>>,
  ) => Promise<void>;
}

function ModeMiniDiagram({ mode, active }: { mode: CollaborationMode; active: boolean }) {
  const stroke = active ? 'currentColor' : '#94a3b8';
  const fillTop = active ? 'currentColor' : '#64748b';
  const fillMid = active ? '#4f46e5' : '#94a3b8';
  const fillLeaf = active ? '#64748b' : '#cbd5e1';

  if (mode === 'hierarchy') {
    return (
      <svg viewBox="0 0 64 38" className="h-9 w-16 shrink-0" aria-hidden="true">
        <path
          d="M32 9 V14 M32 14 H18 V18 M32 14 H46 V18 M18 24 V28 M18 28 H10 V31 M18 28 H26 V31 M46 24 V28 M46 28 H38 V31 M46 28 H54 V31"
          fill="none"
          stroke={stroke}
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <rect x="26" y="3" width="12" height="6" rx="2.5" fill={fillTop} />
        <rect x="12" y="18" width="12" height="6" rx="2.5" fill={fillMid} />
        <rect x="40" y="18" width="12" height="6" rx="2.5" fill={fillMid} />
        <circle cx="10" cy="33" r="2.6" fill={fillLeaf} />
        <circle cx="26" cy="33" r="2.6" fill={fillLeaf} />
        <circle cx="38" cy="33" r="2.6" fill={fillLeaf} />
        <circle cx="54" cy="33" r="2.6" fill={fillLeaf} />
      </svg>
    );
  }

  if (mode === 'orchestrated') {
    return (
      <svg viewBox="0 0 64 38" className="h-9 w-16 shrink-0" aria-hidden="true">
        <path
          d="M32 11 V19 M12 19 H52 M12 19 V28 M25.3 19 V28 M38.7 19 V28 M52 19 V28"
          fill="none"
          stroke={stroke}
          strokeWidth="1.4"
          strokeLinecap="round"
        />
        <rect x="24" y="4" width="16" height="7" rx="3" fill={fillTop} />
        <circle cx="12" cy="31" r="3.2" fill={fillMid} />
        <circle cx="25.3" cy="31" r="3.2" fill={fillMid} />
        <circle cx="38.7" cy="31" r="3.2" fill={fillMid} />
        <circle cx="52" cy="31" r="3.2" fill={fillMid} />
      </svg>
    );
  }

  if (mode === 'roundtable') {
    return (
      <svg viewBox="0 0 64 38" className="h-9 w-16 shrink-0" aria-hidden="true">
        <circle
          cx="32"
          cy="19"
          r="11.5"
          fill="none"
          stroke={stroke}
          strokeWidth="1.3"
          strokeDasharray="2.5 2.5"
        />
        <circle cx="32" cy="7.5" r="3.2" fill={fillTop} />
        <circle cx="43.5" cy="19" r="3.2" fill={fillMid} />
        <circle cx="32" cy="30.5" r="3.2" fill={fillMid} />
        <circle cx="20.5" cy="19" r="3.2" fill={fillMid} />
      </svg>
    );
  }

  if (mode === 'pipeline') return (
    <svg viewBox="0 0 64 38" className="h-9 w-16 shrink-0" aria-hidden="true">
      <path d="M12 19 H27 M21 14 L27 19 L21 24 M37 19 H52 M46 14 L52 19 L46 24" fill="none" stroke={stroke} strokeWidth="1.5" />
      <circle cx="8" cy="19" r="4" fill={fillTop} /><circle cx="32" cy="19" r="4" fill={fillMid} /><circle cx="57" cy="19" r="4" fill={fillLeaf} />
    </svg>
  );

  // manual
  return (
    <svg viewBox="0 0 64 38" className="h-9 w-16 shrink-0" aria-hidden="true">
      <path
        d="M32 11 L14 27 M32 11 L32 27 M32 11 L50 27"
        fill="none"
        stroke={stroke}
        strokeWidth="1.3"
        strokeDasharray="2.5 2.2"
        strokeLinecap="round"
      />
      <rect x="25" y="4" width="14" height="7" rx="3" fill={fillTop} />
      <circle cx="14" cy="30" r="3.2" fill={fillLeaf} />
      <circle cx="32" cy="30" r="3.2" fill={fillMid} />
      <circle cx="50" cy="30" r="3.2" fill={fillLeaf} />
    </svg>
  );
}

function getDescendantNames(rootName: string, room: Room, seats: AgentSeat[]): Set<string> {
  const result = new Set<string>();
  const queue = [rootName.toLowerCase()];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const s of seats) {
      const sLower = s.name.toLowerCase();
      if (result.has(sLower)) continue;
      if (resolveManagerName(room, s, seats).toLowerCase() === cur) {
        result.add(sLower);
        queue.push(sLower);
      }
    }
  }
  return result;
}

export function OrgChartPanel({
  room,
  members,
  onUpdateRoom,
  onUpdateAgent,
}: OrgChartPanelProps) {
  const { tr } = useI18n();
  const modeCards: { id: CollaborationMode; label: string; tag: string }[] = [
    { id: 'hierarchy', label: tr('Hierarchy', '分层公司'), tag: tr('Multi-tier org', '多层汇报树') },
    { id: 'orchestrated', label: tr('Foreman', '一对多包工头'), tag: tr('1 lead + team', '1人顶层统筹') },
    { id: 'roundtable', label: tr('Roundtable', '扁平圆桌'), tag: tr('Flat peers', '围桌平等协作') },
    { id: 'pipeline', label: tr('Pipeline', '流水线交接'), tag: tr('Current owner', '跟随接手人') },
    { id: 'manual', label: tr('Direct @', '一对多直连'), tag: tr('Ping by @', '按 @ 点将') },
  ];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [roleDraft, setRoleDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const flash = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(''), 2200);
  };

  const selectedSeat = members.find((m) => m.id === selectedId) ?? null;
  const draggedSeat = members.find((m) => m.id === draggedId) ?? null;

  const canDropOnto = (targetName: string): boolean => {
    if (!draggedSeat) return false;
    if (targetName.toLowerCase() === draggedSeat.name.toLowerCase()) return false;
    if (targetName !== 'Human') {
      const descendants = getDescendantNames(draggedSeat.name, room, members);
      if (descendants.has(targetName.toLowerCase())) return false;
    }
    return true;
  };

  const handleDropOnTarget = async (targetName: string) => {
    if (!draggedSeat || !canDropOnto(targetName)) {
      setDraggedId(null);
      setDropTarget(null);
      return;
    }
    const moving = draggedSeat;
    setDraggedId(null);
    setDropTarget(null);
    setError('');
    try {
      const currentLead =
        members.find((m) => m.name.toLowerCase() === (room.leadName || '').toLowerCase()) ??
        members[0];

      // In 1-to-many foreman mode: dropping onto Human or current foreman swaps moving to the top!
      if (
        room.mode === 'orchestrated' &&
        (targetName === 'Human' ||
          (currentLead && targetName.toLowerCase() === currentLead.name.toLowerCase()))
      ) {
        await onUpdateRoom(room.id, { mode: 'orchestrated', leadName: moving.name });
        flash(tr(`${moving.name} set as Lead`, `已将 ${moving.name} 设为总包工头`));
        return;
      }

      if (targetName === 'Human') {
        if (room.mode !== 'hierarchy') {
          await onUpdateRoom(room.id, { mode: 'hierarchy', leadName: moving.name });
        } else {
          await onUpdateRoom(room.id, { leadName: moving.name });
        }
        await onUpdateAgent(moving.id, { reportsTo: 'Human' });
        flash(tr(`${moving.name} moved to top`, `已将 ${moving.name} 放到最顶层`));
        return;
      }

      if (room.mode !== 'hierarchy') {
        await onUpdateRoom(room.id, { mode: 'hierarchy' });
      }
      await onUpdateAgent(moving.id, { reportsTo: targetName });
      flash(tr(`${moving.name} → ${targetName}`, `${moving.name} 已归属 ${targetName}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Update failed', '调整失败'));
    }
  };

  const handleSelectMode = async (mode: CollaborationMode) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onUpdateRoom(room.id, { mode });
      flash(tr(`Switched to ${modeCards.find((c) => c.id === mode)?.label ?? mode}`, `已切换为「${modeCards.find((c) => c.id === mode)?.label ?? mode}」`));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Switch failed', '切换模式失败'));
    } finally {
      setBusy(false);
    }
  };

  const handleAutoThreeTier = async () => {
    if (busy || members.length === 0) return;
    setBusy(true);
    setError('');
    try {
      const ceo =
        members.find((m) => m.name.toLowerCase() === (room.leadName || '').toLowerCase()) ??
        members[0];
      const others = members.filter((m) => m.id !== ceo.id);
      await onUpdateRoom(room.id, { mode: 'hierarchy', leadName: ceo.name });
      await onUpdateAgent(ceo.id, { reportsTo: 'Human', role: ceo.role || '总控 / CEO' });
      if (others.length <= 2) {
        await Promise.all(
          others.map((m) =>
            onUpdateAgent(m.id, { reportsTo: ceo.name, role: m.role || '执行成员' }),
          ),
        );
      } else {
        const leadCount = others.length >= 4 ? 2 : 1;
        const midLeads = others.slice(0, leadCount);
        const workers = others.slice(leadCount);
        await Promise.all([
          ...midLeads.map((m, idx) =>
            onUpdateAgent(m.id, {
              reportsTo: ceo.name,
              role:
                m.role ||
                (leadCount === 2 ? (idx === 0 ? '研发组长' : '评审/运营组长') : '执行组长'),
            }),
          ),
          ...workers.map((m, idx) =>
            onUpdateAgent(m.id, {
              reportsTo: midLeads[idx % midLeads.length].name,
              role: m.role || '执行成员',
            }),
          ),
        ]);
      }
      flash(tr('Applied 3-tier hierarchy', '已自动排布为三层架构'));
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('Layout failed', '排布失败'));
    } finally {
      setBusy(false);
    }
  };

  const openInspector = (seat: AgentSeat) => {
    if (selectedId === seat.id) {
      setSelectedId(null);
      return;
    }
    setSelectedId(seat.id);
    setRoleDraft(seat.role || '');
  };

  const renderMemberCard = (seat: AgentSeat, tier: 'ceo' | 'lead' | 'worker' | 'peer') => {
    const isSelected = selectedId === seat.id;
    const isDragging = draggedId === seat.id;
    const isDropOver = dropTarget === seat.name && canDropOnto(seat.name);
    const draggable = true;
    const online = ['online', 'working', 'waiting'].includes(seat.status);
    const badge =
      tier === 'ceo'
        ? { text: tr('Lead', '总控'), cls: 'bg-slate-900 text-white' }
        : tier === 'lead'
          ? { text: tr('Manager', '组长'), cls: 'bg-blue-50 text-blue-700' }
          : null;

    return (
      <div
        draggable={draggable}
        onDragStart={(e) => {
          setDraggedId(seat.id);
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', seat.id);
        }}
        onDragEnd={() => {
          setDraggedId(null);
          setDropTarget(null);
        }}
        onDragOver={(e) => {
          if (!canDropOnto(seat.name)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (dropTarget !== seat.name) setDropTarget(seat.name);
        }}
        onDragLeave={() => {
          if (dropTarget === seat.name) setDropTarget(null);
        }}
        onDrop={(e) => {
          e.preventDefault();
          void handleDropOnTarget(seat.name);
        }}
        onClick={() => openInspector(seat)}
        className={`group/node relative flex w-[134px] select-none flex-col items-center rounded-xl border bg-white px-2.5 py-2 text-center transition ${
          draggable ? 'cursor-grab active:cursor-grabbing' : 'cursor-pointer'
        } ${
          isDropOver
            ? 'scale-[1.03] border-blue-500 bg-blue-50/70 shadow-md ring-2 ring-blue-200'
            : isSelected
              ? 'border-slate-900 shadow-sm ring-2 ring-slate-900/10'
              : 'border-slate-200/90 shadow-2xs hover:border-slate-300 hover:shadow-xs'
        } ${isDragging ? 'opacity-45' : ''}`}
      >
        {draggable && (
          <GripVertical
            size={11}
            className="absolute top-1.5 right-1.5 text-slate-300 opacity-0 transition group-hover/node:opacity-100"
          />
        )}
        <div className="relative mb-1 flex items-center justify-center">
          <AgentIcon clientType={seat.clientType} size="sm" />
          <span
            className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full ring-2 ring-white ${
              online ? 'bg-emerald-500' : 'bg-slate-300'
            }`}
          />
        </div>
        <div className="flex max-w-full items-center gap-1">
          <span className="truncate text-[12px] font-semibold text-slate-800">{seat.name}</span>
          {badge && (
            <span className={`shrink-0 rounded px-1 py-px text-[9px] font-medium ${badge.cls}`}>
              {badge.text}
            </span>
          )}
        </div>
        <span className="mt-0.5 max-w-full truncate text-[10px] text-slate-400">
          {seat.role || (tier === 'ceo' ? tr('Lead / CEO', 'CEO / 包工头') : tier === 'lead' ? tr('Team Lead', '分组组长') : tr('Member', '执行成员'))}
        </span>
        {isDropOver && (
          <span className="mt-1 rounded-full bg-blue-600 px-1.5 py-px text-[9px] font-medium text-white">
            {room.mode === 'orchestrated' && tier === 'ceo' ? tr('Drop to make Lead', '松开换 TA 坐最上面') : tr('Drop as report', '松开设为下属')}
          </span>
        )}
      </div>
    );
  };

  // Recursive visual org-chart branch with crisp orthogonal connectors
  const renderTreeSubtree = (
    seat: AgentSeat,
    getChildren: (parentName: string) => AgentSeat[],
    visited: Set<string>,
  ) => {
    const nextVisited = new Set(visited);
    nextVisited.add(seat.id);
    const kids = getChildren(seat.name).filter((k) => !nextVisited.has(k.id));
    const isCeo = (room.leadName || '').toLowerCase() === seat.name.toLowerCase();
    const tier: 'ceo' | 'lead' | 'worker' = isCeo ? 'ceo' : kids.length > 0 ? 'lead' : 'worker';

    return (
      <div className="flex flex-col items-center">
        {renderMemberCard(seat, tier)}
        {kids.length > 0 && (
          <>
            <div className="h-5 w-px bg-slate-300" />
            <div className="flex items-start justify-center">
              {kids.map((child, idx) => (
                <div key={child.id} className="relative flex flex-col items-center px-2 pt-5">
                  <span className="absolute top-0 left-1/2 h-5 w-px -translate-x-1/2 bg-slate-300" />
                  {kids.length > 1 && (
                    <span
                      className={`absolute top-0 h-px bg-slate-300 ${
                        idx === 0
                          ? 'left-1/2 right-0'
                          : idx === kids.length - 1
                            ? 'left-0 right-1/2'
                            : 'left-0 right-0'
                      }`}
                    />
                  )}
                  {renderTreeSubtree(child, getChildren, nextVisited)}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    );
  };

  const renderHumanNode = (droppable: boolean) => {
    const isDropOver = droppable && dropTarget === 'Human' && canDropOnto('Human');
    return (
      <div
        onDragOver={(e) => {
          if (!droppable || !canDropOnto('Human')) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (dropTarget !== 'Human') setDropTarget('Human');
        }}
        onDragLeave={() => {
          if (dropTarget === 'Human') setDropTarget(null);
        }}
        onDrop={(e) => {
          if (!droppable) return;
          e.preventDefault();
          void handleDropOnTarget('Human');
        }}
        className={`flex items-center gap-2 rounded-xl border px-3.5 py-2 shadow-2xs transition ${
          isDropOver
            ? 'scale-[1.04] border-blue-500 bg-blue-50 ring-2 ring-blue-200'
            : 'border-slate-900 bg-slate-900 text-white'
        }`}
      >
        <Crown size={14} className={isDropOver ? 'text-blue-600' : 'text-amber-300'} />
        <div className="text-left">
          <div className={`text-[12px] font-semibold leading-tight ${isDropOver ? 'text-blue-900' : 'text-white'}`}>
            {tr('You (Boss)', '老板（你）')}
          </div>
          <div className={`text-[10px] leading-tight ${isDropOver ? 'text-blue-600' : 'text-slate-300'}`}>
            {isDropOver
              ? tr('Drop to set as Top Lead', '松开放到最顶层（总控）')
              : draggedSeat && droppable
                ? tr('Drop here for Top Lead', '拖到这里设为最顶层')
                : tr('Owner', '最高决策')}
          </div>
        </div>
      </div>
    );
  };

  const renderCanvasBody = () => {
    if (members.length === 0) {
      return (
        <div className="flex flex-col items-center justify-center py-10 text-center">
          {renderHumanNode(false)}
          <p className="mt-4 text-xs text-slate-400">
            项目里还没有成员，从左下角「员工」拖入或添加成员后，这里会自动生成可视化架构图。
          </p>
        </div>
      );
    }

    if (room.mode === 'pipeline') {
      const [current] = defaultContacts(room, members);
      return (
        <div className="flex flex-col items-center gap-3 py-4 text-xs text-slate-600">
          {current && renderMemberCard(current, 'peer')}
          <p>{tr('The current owner hands off by mentioning one next member.', '当前接手人公开 @ 一位成员交接后，你将直接对接下一位。')}</p>
          <div className="flex flex-wrap justify-center gap-2">
            {members.filter(m => m.id !== current?.id).map(m => (
              <button key={m.id} className="co-chip-btn" disabled={m.muted}
                onClick={() => void onUpdateRoom(room.id, { leadName: m.name })}>
                {tr('Assign to ', '交给 ')}{m.name}
              </button>
            ))}
          </div>
        </div>
      );
    }
    // 1. Flat Roundtable Visual Ring
    if (room.mode === 'roundtable') {
      const total = members.length + 1;
      const radiusX = Math.min(185, 115 + members.length * 12);
      const radiusY = Math.min(125, 86 + members.length * 8);
      const cx = radiusX + 82;
      const cy = radiusY + 52;
      const width = cx * 2;
      const height = cy * 2;

      return (
        <div className="relative mx-auto" style={{ width, height }}>
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="pointer-events-none absolute inset-0 h-full w-full"
            aria-hidden="true"
          >
            <ellipse
              cx={cx}
              cy={cy}
              rx={radiusX}
              ry={radiusY}
              fill="none"
              stroke="#cbd5e1"
              strokeWidth="1.5"
              strokeDasharray="5 5"
            />
            {members.map((m, i) => {
              const angle = ((i + 1) / total) * Math.PI * 2 - Math.PI / 2;
              const x = cx + Math.cos(angle) * radiusX;
              const y = cy + Math.sin(angle) * radiusY;
              return (
                <line
                  key={m.id}
                  x1={cx}
                  y1={cy}
                  x2={x}
                  y2={y}
                  stroke="#e2e8f0"
                  strokeWidth="1.2"
                />
              );
            })}
            <line x1={cx} y1={cy} x2={cx} y2={cy - radiusY} stroke="#e2e8f0" strokeWidth="1.2" />
          </svg>

          {/* Center table pill */}
          <div
            className="absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center rounded-full border border-slate-200 bg-white/95 px-4 py-2 text-center shadow-2xs"
            style={{ left: cx, top: cy }}
          >
            <span className="text-[11px] font-semibold text-slate-700">{tr('Roundtable', '圆桌讨论')}</span>
            <span className="text-[10px] text-slate-400">{tr('Open relay', '平等接力')}</span>
          </div>

          {/* Human at 12 o'clock */}
          <div
            className="absolute -translate-x-1/2 -translate-y-1/2"
            style={{ left: cx, top: cy - radiusY }}
          >
            {renderHumanNode(true)}
          </div>

          {/* Members around ring */}
          {members.map((m, i) => {
            const angle = ((i + 1) / total) * Math.PI * 2 - Math.PI / 2;
            const x = cx + Math.cos(angle) * radiusX;
            const y = cy + Math.sin(angle) * radiusY;
            return (
              <div
                key={m.id}
                className="absolute -translate-x-1/2 -translate-y-1/2"
                style={{ left: x, top: y }}
              >
                {renderMemberCard(m, 'peer')}
              </div>
            );
          })}
        </div>
      );
    }

    // 2. Manual Direct-Ping Visual Diagram
    if (room.mode === 'manual') {
      return (
        <div className="flex flex-col items-center py-2">
          {renderHumanNode(true)}
          <div className="h-5 border-l border-dashed border-slate-300" />
          <div className="flex items-start justify-center">
            {members.map((m, idx) => (
              <div key={m.id} className="relative flex flex-col items-center px-2 pt-5">
                <span className="absolute top-0 left-1/2 h-5 -translate-x-1/2 border-l border-dashed border-slate-300" />
                {members.length > 1 && (
                  <span
                    className={`absolute top-0 border-t border-dashed border-slate-300 ${
                      idx === 0
                        ? 'left-1/2 right-0'
                        : idx === members.length - 1
                          ? 'left-0 right-1/2'
                          : 'left-0 right-0'
                    }`}
                  />
                )}
                <span className="mb-1 rounded-full bg-slate-100 px-1.5 py-px text-[9px] text-slate-500">
                  @{m.name}
                </span>
                {renderMemberCard(m, 'peer')}
              </div>
            ))}
          </div>
        </div>
      );
    }

    // 3. Single-Layer Foreman (orchestrated) Visual Hub-and-Spoke Tree
    if (room.mode === 'orchestrated') {
      const [lead] = defaultContacts(room, members);
      if (!lead) return (
        <div className="flex flex-wrap justify-center gap-2 p-3">
          {members.map(m => <button key={m.id} className="co-chip-btn" disabled={m.muted}
            onClick={() => void onUpdateRoom(room.id, { leadName: m.name })}>
            {tr('Choose lead · ', '设为负责人 · ')}{m.name}
          </button>)}
        </div>
      );
      const others = members.filter((m) => m.id !== lead.id);
      const getKids = (parentName: string) =>
        parentName === 'Human'
          ? [lead]
          : parentName.toLowerCase() === lead.name.toLowerCase()
            ? others
            : [];

      return (
        <div className="flex flex-col items-center py-2">
          {renderHumanNode(true)}
          <div className="h-5 w-px bg-slate-300" />
          {renderTreeSubtree(lead, getKids, new Set())}
        </div>
      );
    }

    // 4. Multi-Tier Company Hierarchy Visual Org Chart (draggable!)
    const getHierarchyChildren = (parentName: string) =>
      members.filter(
        (m) => resolveManagerName(room, m, members).toLowerCase() === parentName.toLowerCase(),
      );
    const topNodes = getHierarchyChildren('Human');
    const roots = topNodes.length > 0 ? topNodes : [members[0]];

    return (
      <div className="flex flex-col items-center py-2">
        {renderHumanNode(true)}
        <div className="h-5 w-px bg-slate-300" />
        <div className="flex items-start justify-center">
          {roots.map((root, idx) => (
            <div key={root.id} className="relative flex flex-col items-center px-2 pt-5">
              <span className="absolute top-0 left-1/2 h-5 w-px -translate-x-1/2 bg-slate-300" />
              {roots.length > 1 && (
                <span
                  className={`absolute top-0 h-px bg-slate-300 ${
                    idx === 0
                      ? 'left-1/2 right-0'
                      : idx === roots.length - 1
                        ? 'left-0 right-1/2'
                        : 'left-0 right-0'
                  }`}
                />
              )}
              {renderTreeSubtree(root, getHierarchyChildren, new Set())}
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {/* Management modes */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {modeCards.map((card) => {
          const active = room.mode === card.id;
          return (
            <button
              key={card.id}
              type="button"
              disabled={busy}
              onClick={() => void handleSelectMode(card.id)}
              className={`flex flex-col items-center gap-1.5 rounded-xl border px-2.5 py-2.5 text-center transition ${
                active
                  ? 'border-slate-900 bg-slate-900/[0.03] shadow-2xs ring-1 ring-slate-900/15'
                  : 'border-slate-200/80 bg-white hover:border-slate-300'
              }`}
            >
              <ModeMiniDiagram mode={card.id} active={active} />
              <div className="flex items-center gap-1">
                <span className={`text-[12px] font-semibold ${active ? 'text-slate-900' : 'text-slate-700'}`}>
                  {card.label}
                </span>
              </div>
              <span className="text-[10px] text-slate-400">{card.tag}</span>
            </button>
          );
        })}
      </div>

      {/* Visual Org Chart Canvas */}
      <section className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2">
          <span className="text-xs font-medium text-slate-700">{tr('Org Chart', '组织架构')}</span>
          {members.length >= 2 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleAutoThreeTier()}
              className="co-chip-btn primary"
            >
              <Sparkles size={11} />
              {tr('Auto 3-Tier', '一键三层排布')}
            </button>
          )}
        </div>

        {draggedSeat && (
          <div className="border-b border-blue-100 bg-blue-50/90 px-3.5 py-1.5 text-[11px] font-medium text-blue-700">
            {room.mode === 'orchestrated'
              ? `正在拖动「${draggedSeat.name}」：拖到「老板」或当前包工头上可换人坐最上面；拖到其他成员上自动转为多层下属`
              : `正在拖动「${draggedSeat.name}」：拖到「老板」上放到最顶层（总控）；拖到任意成员卡片上成为 TA 的直属下级`}
          </div>
        )}
        {notice && !draggedSeat && (
          <div className="border-b border-emerald-100 bg-emerald-50/90 px-3.5 py-1.5 text-[11px] text-emerald-700">
            {notice}
          </div>
        )}
        {error && (
          <div role="alert" className="border-b border-rose-100 bg-rose-50 px-3.5 py-1.5 text-[11px] text-rose-700">
            {error}
          </div>
        )}

        <div className="org-chart-canvas overflow-x-auto px-4 py-5">
          <div className="mx-auto flex w-fit min-w-full justify-center">{renderCanvasBody()}</div>
        </div>

        {/* Selected Node Compact Inspector Bar */}
        {selectedSeat && (() => {
          const descendants = getDescendantNames(selectedSeat.name, room, members);
          const currentManager = resolveManagerName(room, selectedSeat, members);
          const isCeo = (room.leadName || '').toLowerCase() === selectedSeat.name.toLowerCase();
          return (
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 bg-white px-3.5 py-2.5 text-xs">
              <AgentIcon clientType={selectedSeat.clientType} size="xs" />
              <span className="font-semibold text-slate-800">{selectedSeat.name}</span>

              <label className="flex items-center gap-1 text-[11px] text-slate-500">
                {tr('Role', '岗位')}
                <input
                  value={roleDraft}
                  onChange={(e) => setRoleDraft(e.target.value)}
                  onBlur={() => {
                    if (roleDraft.trim() !== (selectedSeat.role || '')) {
                      void onUpdateAgent(selectedSeat.id, { role: roleDraft.trim() });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                  }}
                  placeholder={tr('e.g. Frontend Lead', '如 前端组长')}
                  className="w-28 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-800 outline-none focus:border-blue-400 focus:bg-white"
                />
              </label>

              {room.mode === 'hierarchy' && !isCeo && <label className="flex items-center gap-1 text-[11px] text-slate-500">
                {tr('Reports to', '上级')}
                <select
                  value={currentManager}
                  onChange={async (e) => {
                    const target = e.target.value;
                    setError('');
                    try {
                      await onUpdateAgent(selectedSeat.id, { reportsTo: target });
                      flash(
                        tr(
                          `Updated ${selectedSeat.name} to report to ${target === 'Human' ? 'You' : target}`,
                          `已将 ${selectedSeat.name} 的上级设为 ${target === 'Human' ? '老板（你）' : target}`,
                        ),
                      );
                    } catch (err) {
                      setError(err instanceof Error ? err.message : tr('Failed to update', '修改上级失败'));
                    }
                  }}
                  className="co-mini-select"
                >
                  <option value="Human">{tr('You (Boss)', '老板（你）')}</option>
                  {members
                    .filter(
                      (m) => m.id !== selectedSeat.id && !descendants.has(m.name.toLowerCase()),
                    )
                    .map((m) => (
                      <option key={m.id} value={m.name}>
                        @{m.name}
                      </option>
                    ))}
                </select>
              </label>}

              {!isCeo && (room.mode === 'orchestrated' || room.mode === 'hierarchy') && (
                <button
                  type="button"
                  onClick={async () => {
                    await onUpdateRoom(room.id, { leadName: selectedSeat.name });
                    if (room.mode === 'hierarchy') await onUpdateAgent(selectedSeat.id, { reportsTo: 'Human' });
                    flash(tr(`Set ${selectedSeat.name} as Top Lead`, `已将 ${selectedSeat.name} 设为顶层总控`));
                  }}
                  className="co-chip-btn"
                >
                  {tr('Set as Lead', '设为总控')}
                </button>
              )}

              <button
                type="button"
                aria-label="关闭编辑栏"
                onClick={() => setSelectedId(null)}
                className="ml-auto rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
              >
                <X size={13} />
              </button>
            </div>
          );
        })()}
      </section>
    </div>
  );
}

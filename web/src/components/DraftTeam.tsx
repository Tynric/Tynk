import { useEffect, useRef, useState } from 'react';
import { AtSign, CircleDot, Network, Star, Workflow, X, Users, ArrowRightLeft } from 'lucide-react';
import type { RosterEmployee as Member } from '../defaultAgent';
import type { CollaborationMode, Room } from '../types';
import { useI18n } from '../i18n';
import { useWorkspaceStore } from '../store';
import { AgentIcon } from './AgentBadge';

export type Selection = {
  keys: string[];
  mode: CollaborationMode;
  lead: string;
  parents: Record<string, string>;
};
const human = 'Human';
export function initialTeam(roster: Member[], parent: Room | null, defaultKey?: string): Selection {
  const lead = roster.find((m) => (parent ? m.name === parent.leadName : m.key === defaultKey)) ?? roster[0];
  const keys = parent ? roster.map((m) => m.key) : lead ? [lead.key] : [];
  const parents: Record<string, string> = {};
  if (parent?.mode === 'hierarchy')
    for (const m of roster) {
      const boss = m.sampleAgent.reportsTo;
      if (boss === human) parents[m.key] = human;
      else if (boss) parents[m.key] = roster.find((r) => r.name === boss)?.key ?? '';
    }
  return normalize({ keys, mode: parent?.mode ?? 'orchestrated', lead: lead?.key ?? '', parents });
}
function normalize(s: Selection): Selection {
  const lead = s.keys.includes(s.lead) ? s.lead : (s.keys[0] ?? '');
  const parents: Record<string, string> = {};
  for (const k of s.keys) {
    const boss = s.parents[k];
    parents[k] = k === lead ? human : boss === human || s.keys.includes(boss) ? boss : lead;
  }
  for (const k of s.keys) {
    if (descends(parents[k], k, parents)) parents[k] = k === lead ? human : lead;
  }
  return { ...s, lead, parents };
}
function descends(key: string, ancestor: string, parents: Record<string, string>) {
  const seen = new Set<string>();
  while (key && key !== human) {
    if (key === ancestor || seen.has(key)) return true;
    seen.add(key);
    key = parents[key];
  }
  return false;
}
export function chosenTeam(s: Selection, roster: Member[]) {
  return s.keys.flatMap((k) => roster.find((m) => m.key === k) ?? []);
}
export function draftLayout(s: Selection, members: Member[]) {
  const name = (key: string) => members.find((m) => m.key === key)?.name;
  return members.length
    ? {
        mode: s.mode,
        leadName: name(s.lead),
        members: members.map((m) => ({
          id: m.sampleAgent.id,
          name: m.name,
          reportsTo: s.mode === 'hierarchy' ? (name(s.parents[m.key]) ?? human) : undefined,
        })),
      }
    : undefined;
}
export function useStructures() {
  const { tr } = useI18n();
  return {
    orchestrated: [
      Network,
      tr('Lead', '负责人统筹'),
      tr(
        'The lead receives new messages and coordinates the others.',
        '负责人接收群消息，按需 @ 其他成员分工。',
      ),
    ],
    hierarchy: [
      Workflow,
      tr('Hierarchy', '分层管理'),
      tr(
        'Choose a manager on each row. Your direct reports receive group messages.',
        '在成员右侧指定上级。直接向你汇报的成员会收到群消息。',
      ),
    ],
    roundtable: [
      CircleDot,
      tr('Roundtable', '圆桌讨论'),
      tr(
        'All selected members receive open questions and may respond.',
        '未点名时，所有成员都会收到问题，可能同时调用多个模型。',
      ),
    ],
    pipeline: [
      ArrowRightLeft,
      tr('Handoff', '流水线交接'),
      tr(
        'Select the first contact. They can hand off by mentioning another member.',
        '指定首位接手人，当前接手人可通过 @ 下一位成员交接。',
      ),
    ],
    manual: [
      AtSign,
      tr('Manual', '手动点名'),
      tr(
        'Mention a member to wake them. Otherwise messages stay in the chat.',
        '用 @ 点名唤醒成员。未点名时只记录消息。',
      ),
    ],
  } as const;
}
export function DraftTeam({
  roster,
  selection,
  parent,
  focus,
  onClose,
  onApply,
}: {
  roster: Member[];
  selection: Selection;
  parent: boolean;
  focus: 'members' | 'structure';
  onClose: () => void;
  onApply: (s: Selection) => void;
}) {
  const { tr } = useI18n();
  const modes = useStructures();
  const [s, set] = useState(selection);
  const dlg = useRef<HTMLDialogElement>(null);
  const [query, search] = useState('');
  const preferred = useWorkspaceStore((x) => x.prefs.defaultAgentKey);
  const updatePrefs = useWorkspaceStore((x) => x.updatePrefs);
  useEffect(() => {
    const d = dlg.current!;
    d.showModal();
    d.querySelector<HTMLElement>('[data-focus="' + focus + '"]')?.focus();
    return () => d.close();
  }, [focus]);
  const members = chosenTeam(s, roster);
  const lead = members.find((m) => m.key === s.lead);
  const names = new Set(members.map((m) => m.name.toLowerCase()));
  const invalid = names.size !== members.length || names.has('human') || names.has('system');
  const toggle = (key: string) =>
    set(normalize({ ...s, keys: s.keys.includes(key) ? s.keys.filter((k) => k !== key) : [...s.keys, key] }));
  const badge = (m: Member) => (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={m.name}>
      <AgentIcon clientType={m.clientType} size="xs" />
      <span className="truncate">{m.name}</span>
    </span>
  );
  const hierarchy = (boss: string, level = 0): React.ReactNode =>
    members
      .filter((m) => s.parents[m.key] === boss)
      .map((m) => (
        <div key={m.key} className={level < 5 ? 'ml-2 border-l border-slate-300 pl-3' : 'pl-1'}>
          <div className="relative mb-1.5 flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-2.5 py-2 before:absolute before:-left-3 before:w-3 before:border-t before:border-slate-300">
            {badge(m)}
            {m.key === s.lead ? (
              <span className="shrink-0 text-[11px] text-blue-600">{tr('Lead', '负责人')}</span>
            ) : (
              <select
                className="max-w-[52%] truncate rounded border border-slate-200 bg-transparent p-1 text-xs"
                aria-label={tr(m.name + ' reports to', m.name + ' 的上级')}
                value={s.parents[m.key]}
                onChange={(e) => set({ ...s, parents: { ...s.parents, [m.key]: e.target.value } })}
              >
                <option value={human}>{tr('Me', '我')}</option>
                {members
                  .filter((a) => !descends(a.key, m.key, s.parents))
                  .map((a) => (
                    <option key={a.key} value={a.key}>
                      {a.name}
                    </option>
                  ))}
              </select>
            )}
          </div>
          {hierarchy(m.key, level + 1)}
        </div>
      ));
  const chip = (m: Member) => (
    <div
      key={m.key}
      className="flex max-w-full items-center rounded-lg border border-slate-200 bg-white px-2 py-1.5 shadow-sm"
    >
      {badge(m)}
    </div>
  );
  const others = members.filter((a) => a !== lead);
  return (
    <dialog
      ref={dlg}
      aria-label={tr('Build your team', '组建团队')}
      onCancel={onClose}
      onClick={(e) => {
        if (e.target === dlg.current) onClose();
      }}
      className="m-auto w-[min(780px,94vw)] rounded-2xl bg-white text-[13px] text-slate-800 shadow-xl backdrop:bg-slate-950/25"
    >
      <div className="flex max-h-[86dvh] flex-col">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <h2 className="text-base font-semibold">{tr('Build your team', '组建团队')}</h2>
          <button type="button" className="icon-btn" aria-label={tr('Close', '关闭')} onClick={onClose}>
            <X size={17} />
          </button>
        </div>
        <div className="grid min-h-0 overflow-y-auto sm:grid-cols-[225px_minmax(0,1fr)]">
          <div className="min-w-0 border-r border-slate-100 p-4">
            <div className="mb-3 flex justify-between font-medium">
              <span>
                {tr('Members', '对话成员')} · {members.length}
              </span>
              <button
                type="button"
                className="text-xs text-blue-600"
                onClick={() =>
                  set(
                    normalize({
                      ...s,
                      keys: members.length === roster.length ? [] : roster.slice(0, 40).map((m) => m.key),
                    }),
                  )
                }
              >
                {members.length === roster.length ? tr('Clear', '清空') : tr('Select all', '全选')}
              </button>
            </div>
            <input
              data-focus="members"
              value={query}
              onChange={(e) => search(e.target.value)}
              placeholder={tr('Search members', '搜索成员')}
              className="mb-2 w-full rounded-lg border border-slate-200 bg-transparent px-2.5 py-2 text-xs"
            />
            <div className="max-h-40 overflow-y-auto sm:max-h-[320px]">
              {roster
                .filter((m) => m.name.toLowerCase().includes(query.toLowerCase()))
                .map((m) => (
                  <div key={m.key} className="flex items-center gap-1 rounded-md px-1.5 hover:bg-slate-50">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2.5">
                      <input
                        type="checkbox"
                        aria-label={m.name}
                        checked={s.keys.includes(m.key)}
                        disabled={members.length >= 40 && !s.keys.includes(m.key)}
                        onChange={() => toggle(m.key)}
                        className="accent-blue-600"
                      />
                      {badge(m)}
                    </label>
                    {!parent && (
                      <button
                        type="button"
                        aria-pressed={m.key === preferred}
                        title={tr('Default for new chats', '新对话默认成员')}
                        onClick={() =>
                          updatePrefs({ defaultAgentKey: m.key === preferred ? undefined : m.key })
                        }
                      >
                        <Star
                          size={13}
                          className={
                            m.key === preferred
                              ? 'fill-amber-400 text-amber-500'
                              : 'text-slate-300 hover:text-amber-500'
                          }
                        />
                      </button>
                    )}
                  </div>
                ))}
            </div>
          </div>
          <div className="min-w-0 p-4">
            <div className="grid grid-cols-3 gap-1 sm:grid-cols-5">
              {(Object.keys(modes) as CollaborationMode[]).map((mode) => {
                const [Icon, label] = modes[mode];
                return (
                  <button
                    type="button"
                    key={mode}
                    data-focus={mode === s.mode ? 'structure' : undefined}
                    aria-pressed={mode === s.mode}
                    onClick={() => set({ ...s, mode })}
                    className={
                      'flex flex-col items-center gap-2 rounded-xl border px-1 py-3 text-xs ' +
                      (mode === s.mode
                        ? 'border-blue-400 bg-blue-50 text-blue-700'
                        : 'border-transparent text-slate-600 hover:bg-slate-50')
                    }
                  >
                    <Icon size={20} />
                    {label}
                  </button>
                );
              })}
            </div>
            <p className="my-3 text-xs leading-5 text-slate-500">{modes[s.mode][2]}</p>
            <div className="min-h-[246px] rounded-xl bg-slate-50 p-3">
              {!lead ? (
                <p className="py-16 text-center text-slate-500">
                  {tr('Choose members to start', '请先勾选对话成员')}
                </p>
              ) : (
                <>
                  {['hierarchy', 'orchestrated', 'pipeline'].includes(s.mode) && (
                    <label className="mb-4 flex items-center justify-between gap-3">
                      {s.mode === 'pipeline' ? tr('First contact', '首位接手人') : tr('Lead', '负责人')}
                      <select
                        aria-label={
                          s.mode === 'pipeline' ? tr('First contact', '首位接手人') : tr('Lead', '负责人')
                        }
                        className="max-w-[65%] rounded-md border border-slate-200 bg-white p-1.5"
                        value={s.lead}
                        onChange={(e) =>
                          set(
                            normalize({
                              ...s,
                              lead: e.target.value,
                              parents: { ...s.parents, [s.lead]: e.target.value },
                            }),
                          )
                        }
                      >
                        {members.map((m) => (
                          <option key={m.key} value={m.key}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {s.mode === 'hierarchy' ? (
                    <div>
                      <div className="mb-1 font-medium">{tr('Me', '我')}</div>
                      {hierarchy(human)}
                    </div>
                  ) : s.mode === 'roundtable' && members.length <= 8 ? (
                    <div className="relative mx-auto h-[226px] max-w-[386px]">
                      <div className="absolute inset-x-[17%] inset-y-[18%] grid place-items-center rounded-[50%] border border-blue-200 bg-blue-50 text-blue-700">
                        <Users size={24} />
                      </div>
                      {members.map((m, i) => {
                        const theta = (i * Math.PI * 2) / members.length;
                        return (
                          <div
                            key={m.key}
                            className="absolute w-max max-w-[30%] -translate-x-1/2 -translate-y-1/2"
                            style={{
                              left: 50 + 34 * Math.sin(theta) + '%',
                              top: 50 - 39 * Math.cos(theta) + '%',
                            }}
                          >
                            {chip(m)}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex flex-col items-center py-4">
                      {s.mode === 'orchestrated' || s.mode === 'pipeline' ? (
                        <>
                          {chip(lead)}
                          {!!others.length && <div className="h-7 w-px bg-slate-300" />}
                          <div className="flex max-w-full flex-wrap justify-center gap-2 border-t border-slate-300 pt-3">
                            {others.map(chip)}
                          </div>
                        </>
                      ) : (
                        <div className="flex max-w-full flex-wrap justify-center gap-2">
                          {members.map(chip)}
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center justify-end gap-3 border-t border-slate-100 px-5 py-3">
          {invalid && (
            <span role="alert" className="mr-auto text-xs text-rose-600">
              {tr('Choose unique member names', '请选用不同的成员名，避开 Human 和 System')}
            </span>
          )}
          <button type="button" onClick={onClose}>
            {tr('Cancel', '取消')}
          </button>
          <button
            type="button"
            disabled={!lead || invalid || members.length > 40}
            onClick={() => onApply(s)}
            className="rounded-lg bg-slate-900 px-4 py-2 text-white disabled:opacity-40"
          >
            {tr('Done', '完成')}
          </button>
        </div>
      </div>
    </dialog>
  );
}

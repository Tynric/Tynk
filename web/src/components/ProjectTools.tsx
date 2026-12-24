import { useEffect, useState } from 'react';
import { Pencil, Trash2, Plus, ArrowUpRight, ShieldCheck } from 'lucide-react';
import type { Room } from '../types';
import { useWorkspaceStore } from '../store';
import { useI18n } from '../i18n';
import { runQuick, visibleMessages } from './quick';
import { goTo } from './TeamProgress';

type Props = { room: Room; initial: string; apply: (s: string) => void; close: () => void };
export function ProjectMemory({ room, initial, apply, close }: Props) {
  const { tr } = useI18n();
  const items = room.memory?.items ?? [];
  const messages = useWorkspaceStore((s) => s.messages);
  const visible = visibleMessages(messages, room.id);
  const options = visible
    .filter(
      (m) =>
        m.tags?.some((t) => ['DECISION', 'STATUS', 'RESULT', 'TODO'].includes(t)) &&
        !items.some((x) => x.source === m.id),
    )
    .slice(-12)
    .reverse();
  const [draft, set] = useState<{
    text: string;
    id?: string;
    source?: string;
    days?: number;
    version: number;
  }>({ text: initial, version: room.memory?.version ?? 0 });
  const [error, fail] = useState('');
  const [busy, lock] = useState(false);
  function fresh(text = '', source?: string) {
    set({ text, source, version: room.memory?.version ?? 0 });
    fail('');
  }
  async function save(removeId?: string) {
    if (busy) return;
    if (
      removeId &&
      !confirm(tr('Delete this note from future prompts?', '从后续请求中删除这条记忆？'))
    )
      return;
    lock(true);
    fail('');
    const version = room.memory?.version ?? 0;
    try {
      await runQuick(room, {
        op: 'memory',
        ...(removeId
          ? { id: removeId, version, text: '' }
          : { ...draft, version: draft.id ? draft.version : version }),
      });
      if (!removeId || removeId === draft.id) fresh();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  const active = items.filter((d) => !d.expires || d.expires > Date.now());
  return (
    <>
      <p>
        {tr(
          'Shared with this project’s members on each new request. Only save public context.',
          '新请求会携带本项目记忆。仅保存可供项目成员查看的信息。',
        )}
      </p>
      <textarea
        aria-label={tr('Project note', '项目笔记')}
        rows={3}
        maxLength={600}
        placeholder={tr('Constraints, decisions, failed approaches…', '项目约束、决策或失败经验…')}
        value={draft.text}
        disabled={busy}
        onChange={(e) => set({ ...draft, text: e.target.value })}
      />
      <div className="qp-line">
        <select
          aria-label={tr('Expiration', '有效期')}
          disabled={busy}
          value={draft.days ?? ''}
          onChange={(e) =>
            set({ ...draft, days: e.target.value === '' ? undefined : +e.target.value })
          }
        >
          {draft.id && <option value="">{tr('Keep expiration', '保留有效期')}</option>}
          <option value="0">{tr('No expiry', '长期')}</option>
          <option value="7">{tr('7 days', '7 天')}</option>
          <option value="30">{tr('30 days', '30 天')}</option>
        </select>
        <span>{draft.text.length}/600</span>
        {(draft.id || draft.source) && (
          <button onClick={() => fresh()} disabled={busy}>
            {tr('Cancel', '取消')}
          </button>
        )}
        <button
          className="qp-primary"
          disabled={busy || !draft.text.trim() || draft.text.length > 600}
          onClick={() => save()}
        >
          {draft.id ? tr('Update', '更新') : tr('Save note', '保存记忆')}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {items.map((item) => {
        const src = visible.find((m) => m.id === item.source);
        return (
          <div className="qp-line" key={item.id}>
            <div className="min-w-0 flex-1">
              <div className="whitespace-pre-wrap">{item.text}</div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {src ? (
                  <button
                    onClick={() => {
                      close();
                      goTo('chat', src.id);
                    }}
                  >
                    #{src.seq} · {src.senderName}
                    <ArrowUpRight size={12} />
                  </button>
                ) : item.source ? (
                  tr('Source unavailable', '来源已归档或删除')
                ) : (
                  tr('Manual', '手动记录')
                )}
                {item.expires
                  ? item.expires < Date.now()
                    ? tr('Expired', '已过期')
                    : tr('Until ', '有效至 ') + new Date(item.expires).toLocaleDateString()
                  : null}
              </div>
            </div>
            <button
              disabled={busy}
              aria-label={tr('Edit note', '编辑记忆')}
              onClick={() => set({ text: item.text, id: item.id, version: room.memory!.version })}
            >
              <Pencil size={14} />
            </button>
            <button
              disabled={busy}
              aria-label={tr('Delete note', '删除记忆')}
              onClick={() => save(item.id)}
            >
              <Trash2 size={14} />
            </button>
          </div>
        );
      })}
      <details className="mt-3" open={!items.length}>
        <summary>
          {tr('From public decisions and updates', '来自公开决策与进展')} · {options.length}
        </summary>
        {options.map((m) => (
          <div className="qp-line" key={m.id}>
            <span>
              #{m.seq} {m.content.slice(0, 90)}
            </span>
            <button
              disabled={busy}
              aria-label={tr('Use message', '使用消息') + ' ' + m.seq}
              onClick={() => fresh(m.content.slice(0, 600), m.id)}
            >
              <Plus size={15} />
            </button>
          </div>
        ))}
      </details>
      {active.length > 0 && (
        <footer>
          <button
            onClick={() =>
              apply([initial, ...active.map((i) => '- ' + i.text)].filter(Boolean).join('\n'))
            }
          >
            {tr('Insert handoff in draft', '生成交接草稿')}
          </button>
        </footer>
      )}
    </>
  );
}

type Device = {
  root?: string;
  files: string[];
  version: string;
  check: string;
  validator?: string;
  writeback: boolean;
};
export function WorkspaceAccess({ room }: { room: Room }) {
  const { tr } = useI18n();
  const [config, load] = useState<Device>();
  const [files, choose] = useState('');
  const [check, select] = useState('diff');
  const [writeback, allow] = useState(false);
  const [error, fail] = useState('');
  const [pending, lock] = useState(false);
  const [saved, notice] = useState(false);
  function populate(d: Device) {
    load(d);
    choose(d.files.join('\n'));
    select(d.check);
    allow(d.writeback);
  }
  useEffect(() => {
    const ctrl = new AbortController();
    load(undefined);
    notice(false);
    fail('');
    runQuick(room, { op: 'workspace' }, ctrl.signal)
      .then((d) => {
        if (!ctrl.signal.aborted) populate(d as unknown as Device);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) fail(e.message);
      });
    return () => ctrl.abort();
  }, [room.id, room.workspacePath]);
  async function save(change: 'save' | 'revoke') {
    if (!config || pending) return;
    if (
      change === 'save' &&
      !confirm(
        tr(
          'Replace this project’s file permissions and check? Selected files may be sent to the model.',
          '替换此项目的设备授权与检查规则？所选文件可能发送给模型。',
        ) +
          (check === 'node-test'
            ? tr(
                ' This runs project and AI-edited code locally without a sandbox. Only allow trusted projects.',
                ' 将在本机执行项目和 AI 修改的代码，没有沙箱隔离。仅对可信项目启用。',
              )
            : '') +
          (writeback
            ? tr(' Reviewed changes can be written to disk.', ' 验收后允许写回磁盘。')
            : ''),
      )
    )
      return;
    lock(true);
    fail('');
    notice(false);
    try {
      const d = await runQuick(room, {
        op: 'workspace',
        change,
        root: room.workspacePath || '',
        version: config.version,
        ...(change === 'save'
          ? {
              files: files
                .split(/\r?\n/)
                .map((x) => x.trim())
                .filter(Boolean),
              writeback,
              check,
            }
          : {}),
      });
      populate(d as unknown as Device);
      notice(true);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <>
      <div className="qp-line">
        <ShieldCheck size={15} />
        <span>{room.workspacePath || tr('Bind a Git folder first', '请先绑定 Git 仓库')}</span>
      </div>
      <p>
        {tr(
          'Only tracked text files, one relative path per line. Member and project permissions still apply.',
          '仅支持 Git 已跟踪文本文件，每行一个相对路径。仍受项目及成员权限限制。',
        )}
      </p>
      {config?.validator && (
        <p>
          {tr('Current check', '当前检查')} · {config.validator} · {config.root}
        </p>
      )}
      <textarea
        rows={4}
        placeholder="src/main.js"
        disabled={pending || !config}
        value={files}
        aria-label={tr('Allowed files', '授权文件')}
        onChange={(e) => {
          choose(e.target.value);
          notice(false);
        }}
      />
      <label className="qp-line">
        <span>{tr('Validation', '验证方式')}</span>
        <select
          disabled={pending}
          value={check}
          onChange={(e) => {
            select(e.target.value);
            notice(false);
          }}
        >
          <option value="diff">Git · diff --check</option>
          <option value="node-test">Node · --test</option>
          <option value="syntax">Node · --check</option>
        </select>
      </label>
      <p>
        {check === 'diff'
          ? tr(
              'Checks whitespace only. Keep custom checks in team-workspaces.json.',
              '仅检查空白错误，自定义测试请在 team-workspaces.json 配置。',
            )
          : check === 'node-test'
            ? tr(
                'Runs Node tests in a separate Git worktree without installing dependencies. At least one test must pass.',
                '在独立 Git 工作树运行 Node 测试，不安装依赖。至少一项测试须通过。',
              )
            : tr('Checks the syntax of a single JS file.', '仅检查单个 JS 文件的语法。')}
      </p>
      <label className="qp-line">
        <input
          type="checkbox"
          style={{ width: 'auto' }}
          checked={writeback}
          disabled={pending}
          onChange={(e) => {
            allow(e.target.checked);
            notice(false);
          }}
        />
        {tr('Allow writeback after review', '验收通过后允许写回')}
      </label>
      {error && <p role="alert">{error}</p>}
      {saved && <p role="status">{tr('Device permissions updated', '设备授权已更新')}</p>}
      <footer>
        {config?.files.length ? (
          <button disabled={pending} onClick={() => save('revoke')}>
            {tr('Revoke', '撤销授权')}
          </button>
        ) : null}
        <button
          className="qp-primary"
          disabled={!config || pending || !files.trim() || !room.workspacePath}
          onClick={() => save('save')}
        >
          {tr('Save permissions', '保存授权')}
        </button>
      </footer>
    </>
  );
}

import { useState } from 'react';
import { Shield } from 'lucide-react';
import type { AgentSeat, CliPermission, Room } from '../types';
import { useI18n } from '../i18n';

export function CliPermissionControl({ room, agent }: { room: Room; agent?: AgentSeat }) {
  const { tr } = useI18n();
  const permissionLabels: Record<CliPermission, string> = {
    default: tr('CLI Default', 'CLI 默认'),
    disabled: tr('Paused', '暂停本机执行'),
    read_only: tr('Read-only Sandbox', '只读沙箱'),
    workspace_write: tr('Workspace Write', '项目内编辑'),
    full_access: tr('Full Access', '完全访问'),
  };
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const roomPermission = room.cliPermission ?? 'default';
  const effective = roomPermission === 'disabled' ? 'disabled' : agent?.cliPermission ?? roomPermission;
  const unsupported = agent && agent.clientType !== 'codex' &&
    effective !== 'default' && effective !== 'disabled';

  async function select(value: string) {
    const grantsFullAccess = value === 'full_access' || (value === 'inherit' && roomPermission === 'full_access');
    if (grantsFullAccess && !window.confirm(
      agent
        ? tr(
            `Allow ${agent.name} to run local commands without sandboxing in this project?`,
            `允许 ${agent.name} 在此项目中无沙箱执行本机命令，且无需逐项确认？`,
          )
        : tr(
            'Allow local CLIs in this project to run commands without sandboxing?',
            '允许此项目中本机 CLI 无沙箱执行命令，且无需逐项确认？',
          )
    )) return;
    setSaving(true);
    setError('');
    try {
      const endpoint = agent ? `agents/${agent.id}` : `rooms/${room.id}`;
      const response = await fetch(`/api/${endpoint}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cliPermission: value === 'inherit' ? null : value }),
      });
      if (!response.ok) throw new Error('Save failed');
    } catch {
      setError(tr('Failed to save permission.', '权限保存失败，请重试。'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="min-w-0">
      <label className="inline-flex max-w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100">
        <Shield aria-hidden className="h-3.5 w-3.5 shrink-0" />
        {agent ? tr('CLI Permission', '本机执行权限') : tr('Permissions', '项目权限')}
        <select
          value={agent ? agent.cliPermission ?? 'inherit' : roomPermission}
          disabled={saving}
          onChange={(event) => void select(event.target.value)}
          aria-label={agent ? tr(`${agent.name} CLI permission`, `${agent.name} 的本机执行权限`) : tr('Project CLI permissions', '此项目全体 CLI 默认权限')}
          className={`max-w-40 rounded bg-transparent text-[11px] outline-offset-2 ${effective === 'full_access' ? 'text-orange-800' : 'text-slate-900'}`}
        >
          {agent && <option value="inherit">{tr('Inherit', '继承全体')} · {permissionLabels[roomPermission]}</option>}
          {Object.entries(permissionLabels).map(([value, label]) => (
            <option
              key={value}
              value={value}
              disabled={Boolean(agent && agent.clientType !== 'codex' && !['default', 'disabled'].includes(value))}
            >
              {label}
            </option>
          ))}
        </select>
      </label>
      {agent && (
        <p className="px-1.5 text-[10px] text-slate-500">
          {unsupported ? tr('Unsupported by this CLI.', '此 CLI 不支持此模式，将禁止启动。') : `${tr('Active', '生效')}：${permissionLabels[effective]}`}
        </p>
      )}
      {error && <p role="alert" className="px-1.5 text-xs text-rose-700">{error}</p>}
    </div>
  );
}

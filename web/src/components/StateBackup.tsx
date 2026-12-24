import { useState } from 'react';
import { HardDriveDownload } from 'lucide-react';
import { useI18n } from '../i18n';

export function StateBackup() {
  const { tr } = useI18n();
  const [busy, lock] = useState(false);
  const [result, set] = useState<{ file: string; name: string; format?: 'sqlite' | 'json'; bytes?: number }>();
  const [error, fail] = useState('');
  async function create() {
    if (
      busy ||
      !confirm(
        tr(
          'Save all projects, including private chats and member settings, to an unencrypted file in data/backups on this Mac?',
          '将所有项目（含私聊和成员配置）以未加密文件保存到本机 data/backups？',
        ),
      )
    )
      return;
    lock(true);
    fail('');
    set(undefined);
    try {
      const res = await fetch('/api/backup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      if (!res.ok) {
        fail(
          res.status === 403
            ? tr('Open Tynk locally to make a backup.', '请在本机打开工作台并备份。')
            : tr(
                'Backup failed. Check storage and permissions.',
                '备份失败，请检查可用空间和写入权限。',
              ),
        );
        return;
      }
      set(await res.json());
    } catch {
      fail(tr('Connection failed. Check the Hub.', '连接失败，请检查本机服务。'));
    } finally {
      lock(false);
    }
  }
  return (
    <section className="space-y-2 rounded-xl border border-slate-200 p-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <b>{tr('Local project backup', '本机项目备份')}</b>
        <button
          type="button"
          className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 hover:bg-slate-50"
          disabled={busy}
          onClick={create}
        >
          <HardDriveDownload size={14} />
          {tr('Back up now', '立即备份')}
        </button>
      </div>
      <p className="leading-relaxed text-slate-500">
        {tr(
          'Includes chats, tasks, members, memory, map and shared materials. Linked folders, device permissions, API keys and the trash are stored separately.',
          '包含聊天、任务、成员、记忆、地图与共享资料。外部文件夹、设备权限、模型密钥与回收站单独保存。',
        )}
      </p>
      {error && <p role="alert">{error}</p>}
      {result && (
        <div role="status" className="select-text break-all leading-relaxed">
          {tr('Saved locally. Keep this file private.', '已在本机保存。请妥善保管此文件。')}
          {result.format && (
            <span className="ml-1.5 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] uppercase text-slate-600">
              {result.format === 'sqlite' ? tr('SQLite consistent backup', 'SQLite 一致性备份') : 'JSON'}
            </span>
          )}
          <p>{result.file}</p>
          <details className="mt-2">
            <summary>{tr('Restore in the Mac distribution', 'Mac 发行版恢复方法')}</summary>
            <p>
              {tr(
                'Quit the Hub first. From the Tynk folder run this command to replace all projects. Current state is backed up first, restored projects start paused, and old sync cursors/active runs are invalidated.',
                '退出服务后，在 Tynk 目录运行以下命令替换所有项目。恢复前会自动备份当前状态，恢复后项目默认暂停，且旧同步游标与活跃执行凭据会失效。',
              )}
            </p>
            <code>node tynk-launch.mjs --restore {result.name}</code>
          </details>
        </div>
      )}
    </section>
  );
}

import { useEffect, useState } from 'react';
import type { ArtifactVersion } from '../types';

function getEntries(content: string) {
  let section = '';
  return content.split('\n').flatMap((line) => {
    const heading = /^#{1,4}\s*(.*)$/.exec(line.trim());
    if (heading) {
      section = heading[1].replace(/[*：:]/g, '').trim();
      return [];
    }
    if (section !== '进行中' && section !== '阻塞点') return [];
    const entry = line.trim().replace(/^(?:[-*+]\s+|\d+[.)、]\s*)/, '');
    if (!entry || /^(@|无[。.]?$|暂无|（暂无)/.test(entry)) return [];
    const [title, ...metadata] = entry.split(/[｜|]/).map((part) => part.trim());
    const fields = new Map(metadata.flatMap((part) => {
      const field = /^(负责人|更新|等谁|截止)\s*[：:]\s*(.+)$/.exec(part);
      return field ? [[field[1], field[2]] as const] : [];
    }));
    return [{ section, title, fields }];
  });
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

function parseTime(value?: string) {
  if (!value || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

export function ProgressFollowUps({ latest, versions }: { latest: ArtifactVersion; versions: ArtifactVersion[] }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const history = versions.filter((version) => version.version <= latest.version).slice().reverse();
  const entries = getEntries(latest.content);
  if (entries.length === 0) return null;

  return (
    <div className="mt-3 space-y-2 border-t border-slate-100 pt-3">
      {entries.map(({ section, title, fields }, index) => {
        let lastChange = latest.createdAt;
        for (const version of history) {
          if (!getEntries(version.content).some((line) => line.section === section && line.title === title)) break;
          lastChange = version.createdAt;
        }
        const explicitUpdate = parseTime(fields.get('更新'));
        const updatedAt = explicitUpdate ?? lastChange;
        const deadline = parseTime(fields.get('截止'));
        const stale = now - updatedAt >= 30 * 60_000;
        return (
          <div key={`${section}:${title}:${index}`} className="rounded-lg border border-slate-200 px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-slate-500">{section}</span>
              <span className="font-medium text-slate-900">{title}</span>
              {(deadline !== undefined && deadline <= now || stale) && (
                <span className="font-medium text-amber-700">{deadline !== undefined && deadline <= now ? '已过截止时间' : '疑似卡住'}</span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-600">
              <span>负责人：{fields.get('负责人') ?? '未填写'}</span>
              <span>等待：{fields.get('等谁') ?? '未填写'}</span>
              <span>{explicitUpdate === undefined ? '首次出现于当前连续版本' : '最后更新'}：{timeFormat.format(updatedAt)}</span>
              <span>截止：{deadline === undefined ? fields.get('截止') ?? '未填写' : timeFormat.format(deadline)}</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

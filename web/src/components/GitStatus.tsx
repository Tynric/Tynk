import { useEffect, useState } from 'react';
import type { Room } from '../types';
import { runQuick } from './quick';

export function GitStatus({ room }: { room: Room }) {
  const [status, setStatus] = useState('');
  useEffect(() => {
    const ctrl = new AbortController();
    setStatus('');
    runQuick(room, { op: 'git_status' }, ctrl.signal)
      .then((data) => setStatus(data.status || ''))
      .catch((error) => {
        if (!ctrl.signal.aborted) setStatus(error.message);
      });
    return () => ctrl.abort();
  }, [room.id, room.workspacePath]);
  return (
    <span role="status" className="block text-xs leading-5 text-slate-600">
      {status || '正在检查 Git…'}
    </span>
  );
}

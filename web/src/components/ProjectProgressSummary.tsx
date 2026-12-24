import {useShallow} from 'zustand/react/shallow'
import { useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useWorkspaceStore } from '../store';
import { ProgressFollowUps } from './ProgressFollowUps';
import { projectStatusRequest } from '../project-status';
import type { Room } from '../types';

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

export function ProjectProgressSummary({ room }: { room: Room }) {
  const { agents, artifacts, messages, sendHumanMessage } = useWorkspaceStore(useShallow(s=>({agents:s.agents,artifacts:s.artifacts,messages:s.messages,sendHumanMessage:s.sendHumanMessage})));
  const [feedback, setFeedback] = useState('');
  const [requesting, setRequesting] = useState(false);
  const lead = room.leadName && room.leadName !== 'Human' ? room.leadName : '';
  const active = agents.filter((agent) => agent.roomId === room.id && !agent.muted && agent.status === 'working');
  const doc = artifacts.find((artifact) => artifact.roomId === room.id && artifact.title === '项目状态.md');
  const latest = doc?.versions.find((version) => version.version === doc.currentVersion);
  const status = latest?.author !== 'System' && latest?.content.trim() ? latest : undefined;
  const roomMessages = messages.filter((message) => message.roomId === room.id);
  const privateIds = new Set(roomMessages.filter((message) => message.whisperTo).map((message) => message.id));
  const reports = roomMessages.filter((message) =>
    (!message.replyTo || !privateIds.has(message.replyTo.id)) && message.senderType === 'agent' && !message.whisperTo &&
    message.tags?.some((tag) => tag === 'STATUS' || tag === 'RESULT' || tag === 'DECISION')
  ).sort((a, b) => b.seq - a.seq).slice(0, 3);

  async function askLead() {
    if (!lead || room.paused || requesting) return;
    setRequesting(true);
    setFeedback('');
    try {
      if (!await sendHumanMessage(room.id, projectStatusRequest(lead))) {
        setFeedback('已取消，请求未发送。');
        return;
      }
      setFeedback(`已请 @${lead} 更新。`);
    } catch {
      setFeedback('请求未发出，请重试。');
    } finally {
      setRequesting(false);
    }
  }

  return (
    <div className="space-y-3">
      <section className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Activity className="h-4 w-4 shrink-0 text-slate-500" aria-hidden />
            <h2 className="text-sm font-semibold text-slate-900">项目概况</h2>
            <span className="text-xs text-slate-500">{lead ? `包工头 · ${lead}` : '由你统筹'}</span>
          </div>
          {lead && (
            <button
              type="button"
              disabled={room.paused || requesting}
              title={room.paused ? '恢复协作后可以请包工头更新' : undefined}
              onClick={() => void askLead()}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 px-2.5 py-1 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-45"
            >
              <RefreshCw className={`h-3 w-3 ${requesting ? 'animate-spin' : ''}`} aria-hidden />
              请包工头更新
            </button>
          )}
        </div>
        {feedback && <p role="status" className="mt-2 text-xs text-slate-600">{feedback}</p>}
        {active.length > 0 && (
          <p className="mt-3 text-xs text-slate-700">正在处理 · {active.map((agent) => agent.name).join('、')}</p>
        )}
        {status && doc ? (
          <>
            <ProgressFollowUps latest={status} versions={doc.versions} />
            <details className="mt-3 border-t border-slate-100 pt-3">
              <summary className="cursor-pointer text-xs font-medium text-slate-700">完整项目状态</summary>
              <div className="markdown-body mt-2">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{status.content}</ReactMarkdown>
              </div>
            </details>
            <p className="mt-3 text-[11px] text-slate-500">
              {status.author} 更新 · {dateTime.format(status.createdAt)} · 项目状态.md
            </p>
          </>
        ) : (
          <p className="mt-3 text-xs leading-relaxed text-slate-500">
            {reports.length > 0 ? '项目状态还没整理，先看群聊里的最近更新。' : '状态汇报、成果和决策会在这里自动出现。'}
          </p>
        )}
      </section>
      {reports.length > 0 && (
        <section className="rounded-xl border border-slate-200 bg-white px-4 py-3.5">
          <h2 className="text-xs font-semibold text-slate-800">最近汇报</h2>
          <div className="mt-2 divide-y divide-slate-100">
            {reports.map((report) => {
              const excerpt = report.content.replace(/\[(STATUS|RESULT|DECISION|TODO)\]\s*/g, '').trim();
              return (
                <details key={report.id} className="py-2.5">
                  <summary className="cursor-pointer text-xs text-slate-700">
                    <span className="font-medium">{report.senderName}</span>
                    <span className="ml-2 text-slate-500">#{report.seq} · {dateTime.format(report.createdAt)}</span>
                    <span className="mt-1 ml-3.5 line-clamp-2 text-xs leading-relaxed">{excerpt}</span>
                  </summary>
                  <div className="markdown-body mt-2 pl-3.5">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{excerpt}</ReactMarkdown>
                  </div>
                </details>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

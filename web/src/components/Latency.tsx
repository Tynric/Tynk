import { useMemo } from 'react';
import { useWorkspaceStore } from '../store';
import { CLIENT_META } from './AgentBadge';
import type { ChatMessage, ClientType } from '../types';
import { elapsed } from './TeamProgress';

type Timing = { reply: number[]; received: number[]; first: number[] };
function summary(messages: ChatMessage[]) {
  const groups = new Map<ClientType, Timing>();
  const requests = new Map(messages.filter((m) => m.senderType === 'human').map((m) => [m.id, m]));
  const seen = new Set<string>();
  for (const m of messages) {
    if (!m.replyTo || m.senderType !== 'agent' || !m.clientType) continue;
    const original = requests.get(m.replyTo.id);
    if (!original || original.roomId !== m.roomId || original.createdAt > m.createdAt) continue;
    const key = JSON.stringify([original.id, m.senderName.toLowerCase()]);
    if (seen.has(key)) continue;
    seen.add(key);
    const group = groups.get(m.clientType) ?? { reply: [], received: [], first: [] };
    const delivery = Object.values(original.delivery ?? {}).find(
      (d) => d.name.toLowerCase() === m.senderName.toLowerCase(),
    );
    group.reply.push(m.createdAt - original.createdAt);
    if (delivery?.receivedAt) group.received.push(delivery.receivedAt - original.createdAt);
    if (delivery?.firstAt) group.first.push(delivery.firstAt - original.createdAt);
    groups.set(m.clientType, group);
  }
  return Array.from(groups.entries()).sort((a, b) => b[1].reply.length - a[1].reply.length);
}
function quantile(samples: number[], q = 0.5) {
  if (!samples.length) return '—';
  const ms = [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * q) - 1];
  return elapsed(0, ms);
}
export function Latency() {
  const messages = useWorkspaceStore((s) => s.messages);
  const groups = useMemo(() => summary(messages), [messages]);
  return (
    <div className="latency">
      <strong>各项目历史响应时间</strong>
      <p>从人类发出消息起算，每位成员仅取对该消息的第一条引用回复。含排队、唤醒和生成时间。</p>
      {groups.length ? (
        <div className="overflow-auto">
          <table>
            <thead>
              <tr>
                <th>客户端</th>
                <th>样本</th>
                <th>接收 P50</th>
                <th>首屏输出 P50</th>
                <th>回复 P50</th>
                <th>回复 P95</th>
              </tr>
            </thead>
            <tbody>
              {groups.map(([kind, g]) => (
                <tr key={kind}>
                  <th>{CLIENT_META[kind]?.label ?? kind}</th>
                  <td>{g.reply.length}</td>
                  <td title={g.received.length + ' 条'}>{quantile(g.received)}</td>
                  <td title={g.first.length + ' 条'}>{quantile(g.first)}</td>
                  <td>{quantile(g.reply)}</td>
                  <td>{quantile(g.reply, 0.95)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>有引用回复后将显示统计。</p>
      )}
      <p>
        P50 为中位数，P95 表示约 95% 的样本在该时间内回复。接收指 MCP
        取件或本机开始调度，首屏输出仅统计有记录的本机文本。缺少时间戳时显示 —。未回复的消息不计入统计。
      </p>
    </div>
  );
}

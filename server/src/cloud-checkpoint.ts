import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from './data-dir.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Room, ChatMessage, AgentSeat } from './types.js';

type Snapshot = {
  history: string;
  turn: number;
  assigned: number;
  log: string[];
  failures: number;
  steps: { action: string; ok: boolean }[];
  originals: [string, string | null][];
  pending: [string, string | null][];
  opened: string[];
  inspected: string[];
};
type Job = {
  id: string;
  room: string;
  agent: string;
  trigger: string;
  provider?: string;
  account?: string;
  model: string;
  root: string;
  content: string;
  at: number;
  state: Snapshot;
  instructions: string[];
  question?: string;
};
const active = new Map<string, Job>();
const base = () => resolveDataPath('cloud-checkpoints');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function filename(id: string) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('断点无效');
  return path.join(base(), id + '.json');
}
function save(job: Job) {
  const target = filename(job.id);
  fs.mkdirSync(base(), { recursive: true, mode: 0o700 });
  const temp = target + '.' + randomUUID();
  job.at = Date.now();
  fs.writeFileSync(temp, JSON.stringify(job), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, target);
}
function load(id: string): Job | undefined {
  if (active.has(id)) return active.get(id);
  const target = filename(id);
  if (!fs.existsSync(target)) return;
  const data = JSON.parse(fs.readFileSync(target, 'utf8')) as Job;
  if (data.id !== id) throw Error('断点已变化');
  return data;
}
export function listCloudJobs(room: string) {
  if (!fs.existsSync(base())) return [];
  return fs.readdirSync(base()).flatMap((file) => {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) return [];
    try {
      const job = load(file.slice(0, -5));
      if (!job || job.room !== room) return [];
      return [
        {
          id: job.id,
          agent: job.agent,
          running: active.has(job.id),
          at: job.at,
          turn: job.state.turn,
          files: job.state.pending.length,
          question: job.question,
          queued: job.instructions.length,
        },
      ];
    } catch {
      return [];
    }
  });
}
export function getCloudJob(room: string, id: string) {
  const job = load(id);
  if (!job || job.room !== room) throw Error('任务已结束或已移除');
  return job;
}
export function cloudJobControl(room: string, id: string, action: string, text?: string) {
  const job = getCloudJob(room, id);
  const running = active.has(id);
  if (action === 'discard' && !running) {
    fs.unlinkSync(filename(id));
    return job;
  }
  if (action === 'pause' && running) return job;
  if ((action === 'resume' && !running) || (running && ['steer', 'queue'].includes(action))) {
    if (action !== 'resume' || job.question || text) {
      if (!text?.trim() || text.length > 2000 || job.instructions.length >= 5)
        throw Error('请填写 1–2000 字的要求，最多排队五条');
      job.instructions.push((action === 'steer' ? '立即调整：' : '补充要求：') + text.trim());
      job.question = undefined;
      save(job);
    }
    return job;
  }
  throw Error('断点状态已变化，请刷新');
}
function jobId(room: Room, agent: AgentSeat, trigger: ChatMessage) {
  return hash(JSON.stringify([room.id, agent.id, trigger.id]));
}
export function checkpointAccount(room: Room, agent: AgentSeat, trigger: ChatMessage) {
  if (!room.cloudWork || !trigger.id || trigger.automation || trigger.whisperTo) return;
  return load(jobId(room, agent, trigger))?.account;
}
export function checkpoint(
  room: Room,
  agent: AgentSeat,
  trigger: ChatMessage,
  root: string,
  account?: string,
) {
  if (!trigger.id || trigger.automation || trigger.whisperTo) return;
  const id = jobId(room, agent, trigger);
  if (active.has(id)) throw Error('该任务正在执行');
  const previous = load(id);
  const content = hash(trigger.content);
  if (
    previous &&
    (previous.root !== root ||
      previous.content !== content ||
      previous.account !== account ||
      previous.provider !== agent.providerId ||
      previous.model !== agent.clientType ||
      previous.question)
  )
    throw Error('请先核对项目、成员或待决问题后再恢复');
  const job: Job = previous ?? {
    id,
    room: room.id,
    trigger: trigger.id,
    agent: agent.id,
    provider: agent.providerId,
    account,
    model: agent.clientType,
    root,
    content,
    at: Date.now(),
    instructions: [],
    state: {
      history: '',
      turn: 0,
      assigned: 0,
      log: [],
      failures: 0,
      steps: [],
      originals: [],
      pending: [],
      opened: [],
      inspected: [],
    },
  };
  return {
    previous: previous?.state,
    begin() {
      active.set(id, job);
    },
    save(state: Snapshot) {
      job.state = state;
      save(job);
    },
    wait(question: string) {
      job.question = question;
      save(job);
    },
    requested() {
      return job.instructions.length > 0;
    },
    interrupt() {
      return job.instructions.some((s) => s.startsWith('立即调整：'));
    },
    consume() {
      return job.instructions.splice(0).join('\n');
    },
    finish() {
      fs.rmSync(filename(id), { force: true });
    },
    close() {
      active.delete(id);
    },
  };
}

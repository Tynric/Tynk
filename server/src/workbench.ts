import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { buildChildEnv } from './cli-binary.js';
import { resolveDataDir } from './data-dir.js';
import type { WorkspaceStore } from './store.js';
import { preview as previewWorktree } from './worktrees.js';

const execFileAsync = promisify(execFile);

export interface WorkbenchLogEntry {
  id: string;
  at: number;
  source: 'attempt' | 'team_run' | 'task_notice';
  taskId?: string;
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface WorkbenchTestResult {
  id: string;
  taskId: string;
  taskTitle: string;
  command?: string;
  passed: boolean;
  summary: string;
  reviewer?: string;
  at: number;
}

export interface WorkbenchSnapshot {
  roomId: string;
  taskId?: string;
  boundWorktreePath: string;
  isIsolatedWorktree: boolean;
  parentWorkspacePath?: string;
  readOnly: true;
  logs: {
    boundWorktreePath: string;
    entries: WorkbenchLogEntry[];
  };
  fileDiff: {
    boundWorktreePath: string;
    isGitRepo: boolean;
    revision?: string;
    headCommit?: string;
    recentCommits?: Array<{ hash: string; subject: string; date: string; author: string }>;
    empty: boolean;
    files: string[];
    stat: string;
    status: string;
    diff: string;
    error?: string;
  };
  testResults: {
    boundWorktreePath: string;
    results: WorkbenchTestResult[];
  };
}

function resolveReal(p: string): string {
  if (!p) return '';
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isTynkIsolatedWorktree(resolvedPath: string): boolean {
  if (!resolvedPath) return false;
  const worktreesRoot = resolveReal(path.join(homedir(), '.tynk', 'worktrees'));
  return resolvedPath.startsWith(worktreesRoot + path.sep);
}

async function gitReadOnly(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.quotePath=false',
      ...args,
    ],
    {
      cwd,
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_DIR: undefined, GIT_WORK_TREE: undefined },
    },
  );
  return stdout;
}

export async function getEngineeringWorkbench(
  store: WorkspaceStore,
  roomId: string,
  taskId?: string,
): Promise<WorkbenchSnapshot> {
  const room = store.getRoom(roomId);
  if (!room) throw new Error(`Room not found: ${roomId}`);

  const boundWorktreePath = room.workspacePath ? resolveReal(room.workspacePath) : '';
  const parentRoom = room.thread?.parentId ? store.getRoom(room.thread.parentId) : undefined;
  const parentWorkspacePath = parentRoom?.workspacePath ? resolveReal(parentRoom.workspacePath) : undefined;
  const isIsolatedWorktree = Boolean(
    boundWorktreePath &&
      (isTynkIsolatedWorktree(boundWorktreePath) ||
        (parentWorkspacePath && boundWorktreePath !== parentWorkspacePath)),
  );

  // 1. Read-only task-associated logs (strictly excluding private whispers!)
  const entries: WorkbenchLogEntry[] = [];
  const attempts = store.listTaskAttempts({ roomId, taskId });
  for (const att of attempts) {
    entries.push({
      id: `att-${att.attemptId}`,
      at: att.updatedAt,
      source: 'attempt',
      taskId: att.taskId,
      level: att.status === 'failed' || att.status === 'needs_verification' ? 'error' : 'info',
      text: `[attempt:${att.attemptId.slice(0, 8)}] step=${att.step} status=${att.status}${att.outcomeSummary ? ` · ${att.outcomeSummary}` : ''}${att.errorReason ? ` · ${att.errorReason}` : ''}`,
    });
  }

  const team = store.getTeam(roomId);
  if (team) {
    for (const run of team.runs) {
      if (taskId && run.task !== taskId) continue;
      entries.push({
        id: `run-${run.id}`,
        at: run.last || run.started,
        source: 'team_run',
        taskId: run.task,
        level: run.reason ? 'warn' : 'info',
        text: `[run:${run.id.slice(0, 8)}] step=${run.step} member=${run.member}${run.checkpoint ? ` · checkpoint: ${run.checkpoint}` : ''}${run.reason ? ` · ${run.reason}` : ''}`,
      });
      for (const u of run.updates ?? []) {
        entries.push({
          id: `run-upd-${run.id}-${u.at}`,
          at: u.at,
          source: 'team_run',
          taskId: run.task,
          level: 'info',
          text: u.text,
        });
      }
    }
  }

  // Strictly public room messages only (no viewerName => excludes all whispers and whisper reply chains)
  const publicMsgs = store.listRoomMessages(roomId, { limit: 60 });
  for (const m of publicMsgs) {
    if (m.whisperTo) continue;
    if (taskId && m.taskReport?.taskId !== taskId && m.payload?.kind !== 'review' && m.payload?.kind !== 'handoff') {
      continue;
    }
    if (m.taskReport || m.tags?.includes('STATUS') || m.tags?.includes('RESULT')) {
      entries.push({
        id: `msg-${m.id}`,
        at: m.createdAt,
        source: 'task_notice',
        taskId: m.taskReport?.taskId,
        level: 'info',
        text: `[#${m.seq}] ${m.senderName}: ${m.content.slice(0, 300)}`,
      });
    }
  }
  entries.sort((a, b) => a.at - b.at);

  // 2. Worktree-bound read-only file diff
  let fileDiff: WorkbenchSnapshot['fileDiff'] = {
    boundWorktreePath,
    isGitRepo: false,
    empty: true,
    files: [],
    stat: '',
    status: '',
    diff: '',
  };

  if (boundWorktreePath && fs.existsSync(boundWorktreePath)) {
    if (isTynkIsolatedWorktree(boundWorktreePath)) {
      try {
        const pv = await previewWorktree(boundWorktreePath);
        const headCommit = (await gitReadOnly(boundWorktreePath, ['rev-parse', 'HEAD'])).trim();
        const logRaw = await gitReadOnly(boundWorktreePath, ['log', '-n', '8', '--pretty=format:%H%x1f%s%x1f%aI%x1f%an']).catch(() => '');
        const recentCommits = logRaw
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            const [hash = '', subject = '', date = '', author = ''] = line.split('\x1f');
            return { hash, subject, date, author };
          })
          .filter((c) => c.hash);
        fileDiff = {
          boundWorktreePath,
          isGitRepo: true,
          revision: pv.revision,
          headCommit,
          recentCommits,
          empty: pv.empty,
          files: pv.files,
          stat: pv.stat,
          status: pv.status,
          diff: pv.diff,
        };
      } catch (err) {
        fileDiff.error = err instanceof Error ? err.message : String(err);
      }
    } else {
      try {
        const top = resolveReal((await gitReadOnly(boundWorktreePath, ['rev-parse', '--show-toplevel'])).trim());
        if (top === boundWorktreePath) {
          const headCommit = (await gitReadOnly(boundWorktreePath, ['rev-parse', 'HEAD'])).trim();
          const logRaw = await gitReadOnly(boundWorktreePath, ['log', '-n', '8', '--pretty=format:%H%x1f%s%x1f%aI%x1f%an']).catch(() => '');
          const recentCommits = logRaw
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [hash = '', subject = '', date = '', author = ''] = line.split('\x1f');
              return { hash, subject, date, author };
            })
            .filter((c) => c.hash);
          const stat = (await gitReadOnly(boundWorktreePath, ['diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD'])).trim();
          const status = (await gitReadOnly(boundWorktreePath, ['status', '--short'])).trim();
          const trackedFiles = (await gitReadOnly(boundWorktreePath, ['diff', '--no-ext-diff', '--name-only', '-z', 'HEAD']))
            .split('\0')
            .filter(Boolean);
          const untrackedFiles = (await gitReadOnly(boundWorktreePath, ['ls-files', '--others', '--exclude-standard', '-z']))
            .split('\0')
            .filter(Boolean);
          const files = Array.from(new Set([...trackedFiles, ...untrackedFiles]));
          const rawDiff = await gitReadOnly(boundWorktreePath, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD']);
          fileDiff = {
            boundWorktreePath,
            isGitRepo: true,
            headCommit,
            recentCommits,
            revision: headCommit,
            empty: files.length === 0 && !status,
            files,
            stat,
            status,
            diff: rawDiff.slice(0, 18_000) + (rawDiff.length > 18_000 ? '\n…diff truncated' : ''),
          };
        }
      } catch (err) {
        fileDiff.error = err instanceof Error ? err.message : String(err);
      }
    }
  }

  // 3. Task-associated test & verification results
  const results: WorkbenchTestResult[] = [];
  for (const rt of store.listTasks(roomId)) {
    if (taskId && rt.id !== taskId) continue;
    if (rt.payload?.kind === 'review') {
      results.push({
        id: `room-task-${rt.id}`,
        taskId: rt.id,
        taskTitle: rt.title,
        command: rt.payload.testResult.command,
        passed: rt.payload.testResult.passed,
        summary: rt.payload.testResult.summary,
        reviewer: rt.reviewer,
        at: rt.updatedAt,
      });
    } else if (rt.reviewNote) {
      results.push({
        id: `room-task-note-${rt.id}`,
        taskId: rt.id,
        taskTitle: rt.title,
        passed: rt.status === 'done',
        summary: rt.reviewNote,
        reviewer: rt.reviewer,
        at: rt.updatedAt,
      });
    }
  }
  if (team) {
    for (const tt of team.tasks) {
      if (taskId && tt.id !== taskId) continue;
      for (const rev of tt.reviews) {
        results.push({
          id: `team-rev-${tt.id}-v${rev.version}`,
          taskId: tt.id,
          taskTitle: tt.title,
          passed: rev.pass,
          summary: rev.note,
          reviewer: rev.by,
          at: tt.completed ?? tt.created,
        });
      }
    }
  }

  return {
    roomId,
    taskId,
    boundWorktreePath,
    isIsolatedWorktree,
    parentWorkspacePath,
    readOnly: true,
    logs: { boundWorktreePath, entries },
    fileDiff,
    testResults: { boundWorktreePath, results },
  };
}

export function readWorkbenchFilePreview(
  store: WorkspaceStore,
  roomId: string,
  relPath: string,
): { boundWorktreePath: string; filePath: string; content: string; truncated: boolean } {
  const room = store.getRoom(roomId);
  if (!room?.workspacePath) throw new Error('Room has no bound workspace or worktree');
  const rootPath = resolveReal(room.workspacePath);
  const cleanRel = relPath.trim();
  if (!cleanRel || cleanRel.startsWith('/') || cleanRel.includes('..') || cleanRel.includes('\0')) {
    throw new Error('Invalid relative file path');
  }
  const target = resolveReal(path.join(rootPath, cleanRel));
  if (!target.startsWith(rootPath + path.sep)) {
    throw new Error('Path escapes bound worktree boundary');
  }
  // Never allow previewing private Hub data directory even when a room binds the repo root.
  const hubDataDir = resolveReal(store.getStorage()?.dataDir ?? resolveDataDir());
  if (hubDataDir && (target === hubDataDir || target.startsWith(hubDataDir + path.sep))) {
    throw new Error('Private Hub data cannot be accessed from the engineering workbench');
  }
  const stat = fs.lstatSync(target);
  if (!stat.isFile()) throw new Error('Target is not a regular file');
  const MAX_BYTES = 64 * 1024;
  const buf = fs.readFileSync(target);
  const truncated = buf.byteLength > MAX_BYTES;
  return {
    boundWorktreePath: rootPath,
    filePath: cleanRel,
    content: buf.subarray(0, MAX_BYTES).toString('utf8'),
    truncated,
  };
}

export interface WorkbenchCommandRecord {
  id: string;
  roomId: string;
  boundWorktreePath: string;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
  startedAt: number;
  durationMs: number;
}

const commandHistory = new Map<string, WorkbenchCommandRecord[]>();
const MAX_COMMAND_HISTORY = 30;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;

export function listWorkbenchCommandHistory(roomId: string): WorkbenchCommandRecord[] {
  return (commandHistory.get(roomId) ?? []).map((r) => ({ ...r }));
}

export async function execWorkbenchCommand(
  store: WorkspaceStore,
  roomId: string,
  input: { command: string; timeoutMs?: number },
): Promise<WorkbenchCommandRecord> {
  const room = store.getRoom(roomId);
  if (!room) throw new Error(`Room not found: ${roomId}`);
  if (!room.workspacePath || !fs.existsSync(room.workspacePath)) {
    throw new Error('Room has no bound workspace or worktree');
  }
  if (room.paused) throw new Error('Room is paused; resume before running commands');
  if (room.cliPermission === 'disabled' || room.cliPermission === 'read_only') {
    throw new Error('Command execution is disabled in read-only or disabled mode');
  }
  const cmd = input.command.trim();
  if (!cmd || cmd.length > 2000) {
    throw new Error('Command must be 1–2000 characters');
  }

  const rootPath = resolveReal(room.workspacePath);
  const timeoutMs = Math.max(1_000, Math.min(60_000, input.timeoutMs ?? 30_000));
  const startedAt = Date.now();
  const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const args = process.platform === 'win32' ? ['/c', cmd] : ['-lc', cmd];

  return new Promise((resolve, reject) => {
    const child = spawn(shell, args, {
      cwd: rootPath,
      env: buildChildEnv({ GIT_TERMINAL_PROMPT: '0' }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let truncated = false;
    let timedOut = false;

    const append = (chunk: Buffer, target: 'stdout' | 'stderr') => {
      if (totalBytes >= MAX_COMMAND_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const remaining = MAX_COMMAND_OUTPUT_BYTES - totalBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      if (chunk.byteLength > remaining) truncated = true;
      totalBytes += slice.byteLength;
      const text = slice.toString('utf8');
      if (target === 'stdout') stdout += text;
      else stderr += text;
    };

    child.stdout?.on('data', (chunk: Buffer) => append(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => append(chunk, 'stderr'));

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 3000).unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const record: WorkbenchCommandRecord = {
        id: `cmd_${randomUUID().slice(0, 10)}`,
        roomId,
        boundWorktreePath: rootPath,
        command: cmd,
        exitCode: code,
        timedOut,
        stdout,
        stderr,
        truncated,
        startedAt,
        durationMs: Date.now() - startedAt,
      };
      const list = commandHistory.get(roomId) ?? [];
      list.unshift(record);
      if (list.length > MAX_COMMAND_HISTORY) list.length = MAX_COMMAND_HISTORY;
      commandHistory.set(roomId, list);
      resolve(record);
    });
  });
}

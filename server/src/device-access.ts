import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  realpathSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { resolveDataPath } from './data-dir.js';
import { z } from 'zod';
import { workspace } from '../../v2/hub-core/workspace.js';
import type { Room } from './types.js';

const dbPath = resolveDataPath('team-workspaces.json');
const entry = z.object({
  root: z.string(),
  files: z.array(z.string()),
  test: z.array(z.string()),
  writeback: z.boolean().default(false),
});
export const deviceAction = z.object({
  op: z.literal('workspace'),
  change: z.enum(['save', 'revoke']).optional(),
  root: z.string().max(4096).optional(),
  files: z.array(z.string().trim().min(1).max(400)).min(1).max(32).optional(),
  writeback: z.boolean().default(false),
  check: z.enum(['diff', 'syntax', 'node-test']).default('diff'),
  version: z.string().optional(),
});
const digest = (v: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(v ?? null))
    .digest('hex');

// Local clients may select files and a fixed check. Never accept executable text from a request.
export function deviceAccess(room: Room, input: z.infer<typeof deviceAction>) {
  const db = existsSync(dbPath)
    ? z.record(z.unknown()).parse(JSON.parse(readFileSync(dbPath, 'utf8')))
    : {};
  const prior = db[room.id];
  const current = prior && entry.parse(prior);
  if (input.change) {
    if (input.version !== digest(prior) || input.root !== (room.workspacePath || ''))
      throw Error('Settings changed. Reopen /workspace. · 配置已变更，请重新打开。');
    if (input.change === 'revoke') delete db[room.id];
    else {
      if (!room.workspacePath || !input.files)
        throw Error('Choose tracked files first · 请选择已跟踪文件');
      const root = realpathSync(room.workspacePath);
      const files = [...new Set(input.files)];
      if (
        files.some(
          (path) =>
            path.startsWith('-') ||
            path.startsWith('/') ||
            path.includes('..') ||
            /[\r\n\0]/.test(path),
        )
      )
        throw Error('Invalid file name · 文件名无效');
      if (input.check === 'syntax' && (files.length !== 1 || !/\.[cm]?js$/i.test(files[0])))
        throw Error('Select one JavaScript file · 语法检查仅支持一个 JS 文件');
      const test =
        input.check === 'node-test'
          ? [process.execPath, '--test', '--test-reporter=tap']
          : input.check === 'syntax'
            ? [process.execPath, '--check', './' + files[0]]
            : [
                'git',
                '-c',
                'core.fsmonitor=false',
                'diff',
                '--no-ext-diff',
                '--no-textconv',
                '--check',
                'HEAD',
              ];
      try {
        workspace({
          TYNK_ROOT: root,
          TYNK_FILES: JSON.stringify(files),
          TYNK_TEST: JSON.stringify(test),
        });
      } catch {
        throw Error(
          'Select small, non-sensitive tracked text files under the Git root. · 请在 Git 根目录下选择已跟踪、无敏感内容的小型文本文件。',
        );
      }
      db[room.id] = { root, files, test, writeback: input.writeback };
    }
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    const tmp = dbPath + '.' + randomUUID();
    writeFileSync(tmp, JSON.stringify(db, null, 2), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, dbPath);
  }
  const record = input.change ? db[room.id] : current;
  const data = record ? entry.parse(record) : undefined;
  return {
    version: digest(record),
    files: data?.files ?? [],
    writeback: !!data?.writeback,
    root: data?.root,
    check:
      data?.test[1] === '--test' ? 'node-test' : data?.test[1] === '--check' ? 'syntax' : 'diff',
    validator: data?.test[0]?.split('/').at(-1),
  };
}

import { execFile } from 'node:child_process';
import type { Room } from './types.js';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = () => join(homedir(), '.tynk', 'worktrees');
const busy = new Set<string>();

async function gitBytes(cwd: string, args: string[], index?: string) {
  const { stdout } = await run(
    'git',
    [
      '--no-optional-locks',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.quotePath=false',
      '-c',
      'user.name=Tynk',
      '-c',
      'user.email=local@tynk.invalid',
      ...args,
    ],
    {
      cwd,
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
      timeout: 60000,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_INDEX_FILE: index,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
      },
    },
  );
  // Never re-encode a non-UTF-8 text patch through a JS string.
  return stdout;
}
async function git(cwd: string, args: string[], index?: string) {
  return (await gitBytes(cwd, args, index)).toString('utf8');
}

async function repo(path: string) {
  const top = await git(path, ['rev-parse', '--show-toplevel']).catch(() => {
    throw Error('请先安装 Git 并绑定仓库根目录，或改用当前目录。');
  });
  if ((await realpath(path)) !== (await realpath(top.trim()))) throw Error('请绑定 Git 仓库根目录。');
  return realpath((await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
}

async function locked<T>(path: string, fn: (common: string) => Promise<T>) {
  const common = await repo(path);
  if (busy.has(common)) throw Error('项目正在创建或合入工作树，请稍后重试。');
  busy.add(common);
  try {
    return await fn(common);
  } finally {
    busy.delete(common);
  }
}

// Capture the files on disk, including staged additions and untracked source, without
// staging anything in the user's index. Refuse ambiguous or sensitive new files.
async function snapshot(cwd: string) {
  const tmp = await mkdtemp(join(tmpdir(), 'tynk-index-'));
  const index = join(tmp, 'index');
  try {
    if (await git(cwd, ['ls-files', '-u'])) throw Error('项目有未解决的冲突，请处理后重试。');
    const extra = await git(cwd, ['ls-files', '-oz', '--exclude-standard']);
    if (
      extra
        .split('\0')
        .some((p) =>
          /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials\.json|.*\.(pem|key|p12|pfx))$/i.test(
            p,
          ),
        )
    )
      throw Error('存在未忽略的凭据或密钥文件，请先加入 .gitignore 或移出仓库。');
    const orig = (await git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim();
    await copyFile(orig, index).catch(async (e) => {
      if (e.code !== 'ENOENT') throw e;
      await git(cwd, ['read-tree', 'HEAD'], index);
    });
    // A copy gets a new timestamp, so a same-length edit made during checkout can
    // look clean to Git. Rebuild the private index without the cached stat data.
    const staged = (await git(cwd, ['write-tree'], index)).trim();
    const clean = join(tmp, 'no-stat-cache');
    await git(cwd, ['read-tree', staged], clean);
    await git(cwd, ['add', '-A', '--', '.'], clean);
    if ((await git(cwd, ['ls-files', '--stage'], clean)).match(/^160000 /m))
      throw Error('暂不支持含嵌套仓库或子模块的自动快照，请手动处理。');
    return (await git(cwd, ['write-tree'], clean)).trim();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

function refFor(path: string) {
  const key = basename(dirname(path));
  if (!/^tynk-[a-f0-9-]{12}$/.test(key)) throw Error('仅支持工作台创建的工作树。');
  return 'refs/tynk/worktrees/' + key;
}

async function applyWorktreeInclude(sourceRepo: string, targetWorktree: string): Promise<string[]> {
  const includeFile = join(sourceRepo, '.worktreeinclude');
  let raw: string;
  try {
    raw = await readFile(includeFile, 'utf8');
  } catch {
    return [];
  }
  const sourceReal = await realpath(sourceRepo);
  const targetReal = await realpath(targetWorktree);
  const copied: string[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (isAbsolute(line) || line.includes('..') || line === '.git' || line.startsWith('.git/')) {
      continue;
    }
    const srcPath = resolve(sourceReal, line);
    const rel = relative(sourceReal, srcPath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    let srcReal: string;
    try {
      const st = await lstat(srcPath);
      if (st.isSymbolicLink()) {
        srcReal = await realpath(srcPath);
        const linkRel = relative(sourceReal, srcReal);
        if (linkRel.startsWith('..') || isAbsolute(linkRel)) continue;
      } else {
        srcReal = srcPath;
      }
    } catch {
      continue;
    }
    const dstPath = resolve(targetReal, rel);
    const dstRel = relative(targetReal, dstPath);
    if (!dstRel || dstRel.startsWith('..') || isAbsolute(dstRel)) continue;
    await mkdir(dirname(dstPath), { recursive: true });
    await cp(srcReal, dstPath, { recursive: true, force: true });
    copied.push(rel);
  }
  return copied;
}

export async function checkout<T>(cwd: string, create: (target: string) => T | undefined) {
  return locked(cwd, async () => {
    const head = (
      await git(cwd, ['rev-parse', '--verify', 'HEAD']).catch(() => {
        throw Error('仓库还没有首次提交，请先保存一个 Git 版本，或使用当前目录。');
      })
    ).trim();
    const tree = await snapshot(cwd);
    const base =
      tree === (await git(cwd, ['rev-parse', head + '^{tree}'])).trim()
        ? head
        : (
            await git(cwd, ['commit-tree', tree, '-p', head, '-m', 'Tynk local workspace baseline'])
          ).trim();
    const target = join(root(), 'tynk-' + randomUUID().slice(0, 12), basename(cwd));
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await git(cwd, ['worktree', 'add', '--detach', target, base]);
    let assigned = false;
    try {
      await applyWorktreeInclude(cwd, target).catch(() => {});
      await git(cwd, ['update-ref', refFor(target), base, '']);
      const result = create(target);
      assigned = result !== undefined;
      return result;
    } finally {
      if (!assigned) {
        await git(cwd, ['worktree', 'remove', '--force', target])
          .then(() => git(cwd, ['update-ref', '-d', refFor(target), base]))
          .catch(() => {});
      }
    }
  });
}

async function changes(path: string) {
  await repo(path);
  const real = await realpath(path);
  if (dirname(dirname(real)) !== (await realpath(root()))) throw Error('仅支持工作台创建的独立工作树。');
  const ref = refFor(real);
  const base = (
    await git(real, ['rev-parse', '--verify', ref]).catch(() => {
      throw Error('旧工作树缺少创建基线，已保留全部文件，请手动核对合入。');
    })
  ).trim();
  const tree = await snapshot(real);
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', base, tree];
  return { base, tree, ref, diff, revision: base + ':' + tree };
}

export async function preview(path: string) {
  const { diff, revision } = await changes(path);
  const stat = (await git(path, [...diff, '--stat'])).trim();
  const status = (await git(path, [...diff, '--name-status'])).trim();
  const files = (await git(path, [...diff, '--name-only', '-z'])).split('\0').filter(Boolean);
  const raw = await git(path, diff);
  return {
    files,
    empty: !status,
    stat,
    status,
    revision,
    diff: raw.slice(0, 18000) + (raw.length > 18000 ? '\n…预览已截断' : ''),
  };
}

export async function land(main: string, path: string, revision: string, valid: () => boolean) {
  return locked(main, async (common) => {
    if ((await repo(path)) !== common || (await realpath(path)) === (await realpath(main)))
      throw Error('工作树和主项目不匹配。');
    const { base, tree, ref, diff, revision: current } = await changes(path);
    if (revision !== current) throw Error('工作树有新改动，请重新查看后再合入。');
    const patch = await gitBytes(path, [...diff, '--binary', '--full-index']);
    if (!patch.length) throw Error('没有可合入的变更。');
    const tmp = await mkdtemp(join(tmpdir(), 'tynk-apply-'));
    try {
      const head = await git(main, ['rev-parse', 'HEAD']);
      const index = await indexId(main);
      const binding = await bindingId(main, path);
      const before = await snapshot(main);
      const touched = new Set(
        (await git(path, [...diff, '--name-only', '-z'])).split('\0').filter(Boolean),
      );
      const modified = (
        await git(main, ['diff', '--no-renames', '--name-only', '-z', base, before])
      ).split('\0');
      if (modified.some((p) => touched.has(p)))
        throw Error('同一文件在主项目中也有改动，已停止合入，请先核对冲突。');
      const file = join(tmp, 'changes.patch');
      await writeFile(file, patch);
      // No --3way: Git must never leave conflict markers or modify the real index.
      await git(main, ['apply', '--check', file]);
      if (
        (await snapshot(main)) !== before ||
        (await snapshot(path)) !== tree ||
        (await indexId(main)) !== index ||
        !valid()
      )
        throw Error('工作区已发生变化，请刷新后再试。');
      const backup = 'refs/tynk/backups/' + randomUUID();
      await git(main, ['update-ref', backup, before, '']);
      await git(main, ['apply', '--whitespace=nowarn', file]);
      const after = await snapshot(main);
      const remaining = (
        await git(main, ['diff', '--name-only', '--no-renames', '-z', tree, after])
      ).split('\0');
      if (remaining.some((p) => touched.has(p)))
        throw Error('写回后校验不一致，请核对主目录。备份 ' + backup);
      await git(main, ['update-ref', ref, tree, base]);
      return {
        ok: true,
        receipt: { backup, after, revision, head, index, binding, at: Date.now() },
        cleaned: false,
        backup,
        message: '已合入并校验 ' + touched.size + ' 个文件。保留工作树，可继续开发。',
      };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

export async function gitStatus(cwd: string) {
  await repo(cwd);
  const head = await git(cwd, ['rev-parse', '--short', '--verify', 'HEAD']).catch(() => '');
  if (!head) throw Error('还没有首次提交，请先保存 Git 版本，或选当前工作区。');
  if (await git(cwd, ['ls-files', '-u'])) throw Error('请先处理 Git 冲突。');
  const branch = (await git(cwd, ['branch', '--show-current'])).trim();
  const changes = await git(cwd, ['status', '--porcelain=v1', '--no-renames', '-z', '-uall']);
  return {
    status:
      'Git · ' +
      (branch || '独立检出') +
      ' · ' +
      head.trim() +
      ' · ' +
      (changes ? changes.split('\0').length - 1 + ' 个本地变更' : '工作区干净'),
  };
}

export async function fileDiff(path: string, revision: string, file: string) {
  const state = await changes(path);
  if (state.revision !== revision)
    throw Error('Worktree changed. Refresh the preview. · 请刷新后重新审查');
  const files = (await git(path, [...state.diff, '--name-only', '-z'])).split('\0');
  if (!files.includes(file)) throw Error('File is not part of this revision · 当前版本无该文件');
  return { diff: await git(path, ['--literal-pathspecs', ...state.diff, '--', file]) };
}

async function bindingId(main: string, path: string) {
  return createHash('sha256')
    .update(JSON.stringify([await realpath(main), await realpath(path)]))
    .digest('hex');
}
async function indexId(main: string) {
  return createHash('sha256')
    .update(await gitBytes(main, ['ls-files', '--stage', '-z']))
    .digest('hex');
}

// Only reverse the last successful patch, with both trees, HEAD and the index unchanged.
export async function undoLanding(
  main: string,
  path: string,
  receipt: NonNullable<Room['landing']>,
  valid: () => boolean,
) {
  return locked(main, async (common) => {
    const { backup, revision, after } = receipt;
    const [base, tree] = revision.split(':');
    const state = await changes(path);
    const unchanged = async () =>
      (await bindingId(main, path)) === receipt.binding &&
      (await repo(path)) === common &&
      (await git(main, ['rev-parse', 'HEAD'])) === receipt.head &&
      (await indexId(main)) === receipt.index &&
      (await snapshot(main)) === after &&
      (await changes(path)).revision === tree + ':' + tree &&
      valid();
    if (!/^refs\/tynk\/backups\/[\da-f-]{36}$/.test(backup) || !(await unchanged()))
      throw Error('Workspace changed. Automatic restore stopped. · 工作区已有变化，停止自动恢复。');
    const original = (await git(main, ['rev-parse', '--verify', backup])).trim();
    const tmp = await mkdtemp(join(tmpdir(), 'tynk-undo-'));
    try {
      const patch = await gitBytes(main, [
        'diff',
        '--binary',
        '--full-index',
        '--no-renames',
        '--no-textconv',
        '--no-ext-diff',
        after,
        original,
      ]);
      const file = join(tmp, 'restore.patch');
      await writeFile(file, patch);
      await git(main, ['apply', '--check', file]);
      if (!(await unchanged())) throw Error('Workspace changed · 工作区已更改');
      await git(main, ['update-ref', 'refs/tynk/backups/' + randomUUID(), after, '']);
      await git(main, ['apply', '--whitespace=nowarn', file]);
      if ((await snapshot(main)) !== original)
        throw Error('Verify restore manually · 请手动核对恢复结果');
      await git(main, ['update-ref', state.ref, base, tree]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
}

export async function exportBranch(
  main: string,
  path: string,
  revision: string,
  branchName: string,
  commitMessage: string,
  valid: () => boolean,
) {
  const cleanBranch = branchName.trim();
  if (!cleanBranch || cleanBranch.startsWith('-') || cleanBranch.includes('..')) {
    throw Error('Invalid branch name · 分支名称不合法');
  }
  const cleanMsg = commitMessage.trim() || `Tynk worktree export (${cleanBranch})`;
  return locked(main, async (common) => {
    if ((await repo(path)) !== common || (await realpath(path)) === (await realpath(main))) {
      throw Error('工作树和主项目不匹配。');
    }
    await git(main, ['check-ref-format', '--branch', cleanBranch]).catch(() => {
      throw Error('Invalid branch name · 分支名称不符合 Git 规范');
    });
    const refName = `refs/heads/${cleanBranch}`;
    const exists = await git(main, ['show-ref', '--verify', '--quiet', refName])
      .then(() => true)
      .catch(() => false);
    if (exists) {
      throw Error(`Branch already exists: ${cleanBranch} · 分支 ${cleanBranch} 已存在，请换一个名称`);
    }
    const { base, tree, diff, revision: current } = await changes(path);
    if (revision !== current) {
      throw Error('工作树有新改动，请重新查看后再导出分支。');
    }
    const files = (await git(path, [...diff, '--name-only', '-z'])).split('\0').filter(Boolean);
    if (!files.length) {
      throw Error('没有可提交到分支的变更。');
    }
    if (!valid()) {
      throw Error('工作区已发生变化，请刷新后再试。');
    }
    const commit = (await git(main, ['commit-tree', tree, '-p', base, '-m', cleanMsg])).trim();
    await git(main, ['update-ref', refName, commit, '']);
    return {
      ok: true,
      branch: cleanBranch,
      commit,
      filesCount: files.length,
      message: `已将 ${files.length} 个文件的改动提交到分支 ${cleanBranch}（${commit.slice(0, 7)}），未修改主工作区。`,
    };
  });
}

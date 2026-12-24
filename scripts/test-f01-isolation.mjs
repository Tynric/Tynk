// F01 Sentinel Isolation Test:
// Creates a temp sandbox with sibling project/ and data/ (sentinel 2.5 state.json + expired message-trash.json).
// Launches a child node process from project/ importing server/src/store.ts and instantiating WorkspaceStore
// against a separate testData/ directory. Asserts sentinel data/ is 100% untouched (exact file list + SHA-256).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const fixtureState = readFileSync(join(__dirname, 'fixtures', 'tynk-25', 'state.json'), 'utf8');

function snapshotDir(dir) {
  const entries = readdirSync(dir).sort();
  const map = {};
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const buf = readFileSync(full);
      map[name] = crypto.createHash('sha256').update(buf).digest('hex');
    } catch {
      map[name] = '<dir>';
    }
  }
  return map;
}

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'tynk-f01-sentinel-')));
const projectDir = join(sandbox, 'project');
const sentinelDataDir = join(sandbox, 'data');
const isolatedTestDataDir = join(sandbox, 'isolated-test-data');
mkdirSync(projectDir, { recursive: true });
symlinkSync(join(repoRoot, 'node_modules'), join(projectDir, 'node_modules'), 'dir');
mkdirSync(sentinelDataDir, { recursive: true, mode: 0o700 });

try {
  // Seed sentinel 2.5 state.json AND an expired message-trash.json in sibling ../data
  writeFileSync(join(sentinelDataDir, 'state.json'), fixtureState, { mode: 0o600 });
  const expiredTrash = [
    {
      id: 'sentinel-expired-batch',
      roomId: 'room-main',
      roomCreatedAt: 1765000000000,
      movedAt: Date.now() - 10 * 24 * 60 * 60 * 1000,
      messages: [
        {
          id: 'sentinel-msg-1',
          seq: 1,
          roomId: 'room-main',
          senderName: 'Human',
          senderType: 'human',
          content: 'sentinel trash',
          mentions: [],
          messageType: 'chat',
          createdAt: 1765000000000,
        },
      ],
    },
  ];
  writeFileSync(join(sentinelDataDir, 'message-trash.json'), JSON.stringify(expiredTrash), { mode: 0o600 });

  const before = snapshotDir(sentinelDataDir);

  const childScript = `
    import { register } from 'tsx/esm/api';
    const unreg = register();
    try {
      const { WorkspaceStore } = await import(${JSON.stringify(join(repoRoot, 'server/src/store.ts'))});
      const store = new WorkspaceStore({ dataDir: ${JSON.stringify(isolatedTestDataDir)}, storageEngine: 'sqlite' });
      store.sendMessage({ roomId: 'room-main', senderName: 'Human', senderType: 'human', content: 'isolated only' });
      store.close();
    } finally {
      unreg();
    }
  `;

  execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
    cwd: projectDir,
    env: {
      ...process.env,
      NODE_PATH: join(repoRoot, 'node_modules'),
    },
    stdio: 'pipe',
  });

  const after = snapshotDir(sentinelDataDir);
  assert.deepEqual(
    after,
    before,
    `Sentinel ../data was mutated!\nBefore: ${JSON.stringify(before, null, 2)}\nAfter: ${JSON.stringify(after, null, 2)}`,
  );
  console.log('PASS  F01 sentinel ../data untouched (exact files and SHA-256 preserved)');
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

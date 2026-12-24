import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempHome = mkdtempSync(join(tmpdir(), 'tynk-cli-import-test-'));
const origHome = process.env.HOME;
const origPath = process.env.PATH;
const origPort = process.env.PORT;
const origDataDir = process.env.TYNK_DATA_DIR;

try {
  // Simulate a clean user home with an nvm-installed fake CLI and a mismatched MCP config port.
  const nvmBin = join(tempHome, '.nvm', 'versions', 'node', 'v24.16.0', 'bin');
  mkdirSync(nvmBin, { recursive: true });
  const fakeGemini = join(nvmBin, 'gemini');
  writeFileSync(fakeGemini, '#!/bin/sh\necho ok\n', { mode: 0o755 });
  chmodSync(fakeGemini, 0o755);

  const geminiDir = join(tempHome, '.gemini');
  mkdirSync(geminiDir, { recursive: true });
  writeFileSync(
    join(geminiDir, 'settings.json'),
    JSON.stringify({ mcpServers: { 'roundtable-hub': { httpUrl: 'http://127.0.0.1:9999/mcp' } } }),
    'utf8',
  );

  process.env.HOME = tempHome;
  process.env.PATH = '/usr/bin:/bin';
  process.env.PORT = '4321';
  process.env.TYNK_DATA_DIR = join(tempHome, 'tynk-data');

  const { lookupBinary, buildChildEnv } = await import('../server/dist/cli-binary.js');
  const found = lookupBinary('gemini');
  assert.equal(found, fakeGemini, 'lookupBinary must discover CLI installed under ~/.nvm/versions/node/*/bin');

  const childEnv = buildChildEnv({}, fakeGemini);
  assert.ok(
    (childEnv.PATH || '').includes(nvmBin),
    'buildChildEnv must include nvm bin directory so node shebang CLIs can spawn',
  );

  const { inspectSetupEnvironment, configureClientMcp } = await import('../server/dist/setup-wizard.js');
  const before = inspectSetupEnvironment();
  const gemBefore = before.clients.find((c) => c.id === 'gemini-cli');
  assert.ok(gemBefore, 'gemini-cli must appear in setup status');
  assert.equal(gemBefore.cliInstalled, true);
  assert.equal(gemBefore.mcpConfigured, false, 'Mismatched MCP port must NOT report mcpConfigured=true');
  assert.equal(gemBefore.mcpMismatch, true, 'Mismatched MCP port must report mcpMismatch=true');
  assert.equal(gemBefore.configuredUrl, 'http://127.0.0.1:9999/mcp');

  configureClientMcp('gemini-cli', 'install');
  const after = inspectSetupEnvironment();
  const gemAfter = after.clients.find((c) => c.id === 'gemini-cli');
  assert.equal(gemAfter.mcpConfigured, true, 'configureClientMcp must update URL to active port');
  assert.equal(gemAfter.mcpMismatch, undefined);

  // Verify default seeded room does not bind Hub's own directory
  const { workspaceStore } = await import('../server/dist/store.js');
  const mainRoom = workspaceStore.getRoom('room-main');
  assert.ok(mainRoom);
  assert.equal(mainRoom.workspacePath, '', 'Default seeded room must not expose Hub internal directory');

  console.log('✅ PASS  CLI PATH discovery, MCP port mismatch detection & repair, and clean default workspace verified');
} finally {
  process.env.HOME = origHome;
  process.env.PATH = origPath;
  if (origPort === undefined) delete process.env.PORT;
  else process.env.PORT = origPort;
  if (origDataDir === undefined) delete process.env.TYNK_DATA_DIR;
  else process.env.TYNK_DATA_DIR = origDataDir;
  rmSync(tempHome, { recursive: true, force: true });
}

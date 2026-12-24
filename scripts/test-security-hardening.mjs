import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'tynk-sec-test-'));
const dataDir = join(tempRoot, 'data');
const projDir = join(tempRoot, 'project');
const secretOutside = join(tempRoot, 'secret-outside.txt');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
mkdirSync(projDir, { recursive: true });
writeFileSync(secretOutside, 'TOP_SECRET_VALUE_999', 'utf8');
writeFileSync(join(projDir, 'evil.html'), '<html><script>alert(1)</script></html>', 'utf8');
writeFileSync(join(projDir, 'evil.svg'), '<svg onload="alert(1)"></svg>', 'utf8');
writeFileSync(join(projDir, 'notes.txt'), 'hello world', 'utf8');
symlinkSync(secretOutside, join(projDir, 'leak-link.txt'));

const port = 14397;
const baseUrl = `http://127.0.0.1:${port}`;
let stderr = '';
const child = spawn(process.execPath, [join(ROOT, 'server/dist/index.js')], {
  cwd: join(ROOT, 'server'),
  env: {
    ...process.env,
    PORT: String(port),
    TYNK_LISTEN: '127.0.0.1',
    TYNK_DATA_DIR: dataDir,
    TYNK_DESKTOP_BRIDGE_TOKEN: 'secret-bridge-token-123',
    ROUNDTABLE_TOKEN: 'rt_test_master_token_abcdef',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stderr.on('data', (d) => {
  stderr += d.toString();
});

async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    if (child.exitCode !== null) throw new Error(`Server exited early:\n${stderr}`);
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Hub:\n${stderr}`);
}

try {
  const health = await waitForHealth();
  assert.equal(health.ok, true);
  assert.equal(health.accessToken, 'rt_test_master_token_abcdef', 'desktopOnly loopback health returns token');

  // 1. Cross-site / untrusted Origin requests must be rejected (401) and receive no wildcard CORS
  const crossSite = await fetch(`${baseUrl}/api/health`, {
    headers: { Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 401, 'Cross-site request must not bypass local auth');
  assert.notEqual(crossSite.headers.get('access-control-allow-origin'), '*', 'Wildcard CORS must be removed');

  // 2. Spoofed proxy headers must require authentication and NOT leak accessToken
  const forwarded = await fetch(`${baseUrl}/api/health`, {
    headers: { 'X-Forwarded-For': '203.0.113.5' },
  });
  assert.equal(forwarded.status, 401, 'Forwarded request without token must return 401');

  const forwardedAuthed = await fetch(`${baseUrl}/api/health`, {
    headers: {
      'X-Forwarded-For': '203.0.113.5',
      Authorization: 'Bearer rt_test_master_token_abcdef',
    },
  });
  assert.equal(forwardedAuthed.status, 200);
  const forwardedJson = await forwardedAuthed.json();
  assert.equal(forwardedJson.accessToken, undefined, 'Non-desktop health must never return accessToken');

  // 3. Malformed percent-encoded URL must return 400 and NOT crash server
  const badUri = await fetch(`${baseUrl}/%E0%A4%A`);
  assert.equal(badUri.status, 400);
  const stillAlive = await fetch(`${baseUrl}/api/health`);
  assert.equal(stillAlive.status, 200, 'Hub must stay alive after malformed URI');

  // 4. Bind project dir & verify XSS sandbox headers on /raw-file (.html / .svg)
  const patchRoom = await fetch(`${baseUrl}/api/rooms/room-main`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspacePath: projDir }),
  });
  assert.equal(patchRoom.status, 200);

  for (const name of ['evil.html', 'evil.svg']) {
    const r = await fetch(`${baseUrl}/api/rooms/room-main/raw-file?path=${encodeURIComponent(name)}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/octet-stream', `${name} must not serve active MIME`);
    assert.match(r.headers.get('content-disposition') || '', /attachment/i, `${name} must force attachment`);
    assert.match(r.headers.get('content-security-policy') || '', /sandbox/i, `${name} must set sandbox CSP`);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  }

  // 5. Symlink escape must be blocked on both /file and /raw-file
  const leakText = await fetch(`${baseUrl}/api/rooms/room-main/file?path=leak-link.txt`);
  assert.equal(leakText.status, 400, 'Symlink outside project must be blocked on /file');
  const leakRaw = await fetch(`${baseUrl}/api/rooms/room-main/raw-file?path=leak-link.txt`);
  assert.equal(leakRaw.status, 404, 'Symlink outside project must be blocked on /raw-file');

  // 6. SSH option & shell injection rejected in /api/muse-cloud/remote-sync
  const sshOptInj = await fetch(`${baseUrl}/api/muse-cloud/remote-sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: '-oProxyCommand=id', remoteDir: '~/ok' }),
  });
  assert.equal(sshOptInj.status, 400, 'SSH option injection in target must be rejected');

  const remoteDirInj = await fetch(`${baseUrl}/api/muse-cloud/remote-sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: 'user@example.com', remoteDir: "/tmp/a';id;#" }),
  });
  assert.equal(remoteDirInj.status, 400, 'Shell metacharacters in remoteDir must be rejected');

  // 7. SSRF guard blocks loopback URLs on /save-media
  const ssrfRes = await fetch(`${baseUrl}/api/rooms/room-main/save-media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: `http://127.0.0.1:${port}/api/health`, filePath: 'out.json' }),
  });
  assert.equal(ssrfRes.status, 400, 'SSRF to loopback must be blocked');

  // 8. Child env stripping verification (module-level unit check)
  const { buildChildEnv } = await import('../server/dist/cli-binary.js');
  process.env.TYNK_DESKTOP_BRIDGE_TOKEN = 'leak-me';
  process.env.ROUNDTABLE_TOKEN = 'leak-me-2';
  const childEnv = buildChildEnv();
  assert.equal(childEnv.TYNK_DESKTOP_BRIDGE_TOKEN, undefined, 'Bridge token must be stripped from child env');
  assert.equal(childEnv.ROUNDTABLE_TOKEN, undefined, 'Master token must be stripped from child env');

  // 9. Signed per-file media URL works without exposing master token
  const { signMediaToken } = await import('../server/dist/security.js');
  const { exp, sig } = signMediaToken('room-main', 'notes.txt', 'rt_test_master_token_abcdef', 60);
  const signedMedia = await fetch(
    `${baseUrl}/api/rooms/room-main/raw-file?path=notes.txt&exp=${exp}&sig=${encodeURIComponent(sig)}`,
    { headers: { 'X-Forwarded-For': '203.0.113.9' } },
  );
  assert.equal(signedMedia.status, 200, 'Valid per-file HMAC signed media URL must succeed');
  assert.equal(await signedMedia.text(), 'hello world');

  // Signed URL for notes.txt must NOT authorize reading another file
  const wrongFile = await fetch(
    `${baseUrl}/api/rooms/room-main/raw-file?path=evil.html&exp=${exp}&sig=${encodeURIComponent(sig)}`,
    { headers: { 'X-Forwarded-For': '203.0.113.9' } },
  );
  assert.equal(wrongFile.status, 401, 'Per-file signature must not authorize other files');

  console.log('✅ PASS  All security hardening assertions succeeded');
} finally {
  if (child.exitCode === null) child.kill('SIGTERM');
  rmSync(tempRoot, { recursive: true, force: true });
}

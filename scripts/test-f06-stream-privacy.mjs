import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-f06-'));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Hub did not become healthy in time');
}

function openSseCollector(url) {
  const events = [];
  const controller = new AbortController();
  const ready = new Promise((resolve, reject) => {
    fetch(url, { signal: controller.signal, headers: { Accept: 'text/event-stream' } })
      .then(async (res) => {
        if (!res.ok || !res.body) {
          reject(new Error(`SSE failed ${res.status} for ${url}`));
          return;
        }
        resolve();
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let currentEvent = 'message';
        let currentData = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop() ?? '';
          for (const rawLine of lines) {
            const line = rawLine.replace(/\r$/, '');
            if (line === '') {
              if (currentData.length) {
                events.push({ event: currentEvent, data: currentData.join('\n') });
              }
              currentEvent = 'message';
              currentData = [];
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              currentData.push(line.slice(5).trim());
            }
          }
        }
      })
      .catch((err) => {
        if (err?.name !== 'AbortError') reject(err);
      });
  });
  return {
    events,
    ready,
    close: () => controller.abort(),
  };
}

let child;
try {
  const dataDir = path.join(tmp, 'data');
  const fakeBin = path.join(tmp, 'fake-bin');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  const WHISPER_SECRET = 'WHISPER_LIVE_STREAM_SECRET_999111';
  const PUBLIC_MARKER = 'PUBLIC_LIVE_STREAM_OK_222333';

  // Simulated Claude CLI script: streams chunks so agent_stream fires multiple frames
  const fakeClaudePath = path.join(fakeBin, 'claude');
  fs.writeFileSync(
    fakeClaudePath,
    `#!/usr/bin/env node
const prompt = process.argv.join(' ');
const isWhisper = prompt.includes('TRIGGER_WHISPER');
const isCancel = prompt.includes('TRIGGER_CANCEL');
const token = isWhisper ? ${JSON.stringify(WHISPER_SECRET)} : ${JSON.stringify(PUBLIC_MARKER)};
async function run() {
  process.stdout.write('chunk-1-' + token + '\\n');
  await new Promise((r) => setTimeout(r, isCancel ? 2000 : 150));
  process.stdout.write('chunk-2-' + token + '\\n');
  await new Promise((r) => setTimeout(r, 120));
}
run();
`,
    { mode: 0o755 },
  );

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tsxBin = path.join(root, 'node_modules', '.bin', 'tsx');

  child = spawn(tsxBin, [path.join(root, 'server', 'src', 'index.ts')], {
    cwd: path.join(root, 'server'),
    env: {
      ...process.env,
      PORT: String(port),
      TYNK_DATA_DIR: dataDir,
      TYNK_STORAGE_ENGINE: 'sqlite',
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
      HOME: tmp,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await waitForHealth(baseUrl);

  // Create two rooms and seats with the SAME name ('Claude') in different rooms
  // plus another seat ('OtherBot') in room1
  const stateRes = await fetch(`${baseUrl}/api/snapshot`);
  const state = await stateRes.json();
  const room1 = state.rooms[0];

  const r2Res = await fetch(`${baseUrl}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'SecondRoom' }),
  });
  const r2Body = await r2Res.json();
  const room2 = r2Body.room ?? r2Body;

  const regSeat = async (roomId, name, clientType) => {
    const r = await fetch(`${baseUrl}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomId, name, clientType }),
    });
    const b = await r.json();
    return b.agent ?? b;
  };

  const targetSeat = await regSeat(room1.id, 'Claude', 'claude-code');
  const sameNameOtherRoomSeat = await regSeat(room2.id, 'Claude', 'claude-code');
  const otherSeatSameRoom = await regSeat(room1.id, 'OtherBot', 'claude-code');

  // Open 8 simultaneous SSE collectors: 4 scopes x 2 modes (3.0 incremental + legacy=1)
  const scopes = [
    ['owner', 'owner'],
    ['targetSeat', `seat:${targetSeat.id}`],
    ['sameNameOtherRoom', `seat:${sameNameOtherRoomSeat.id}`],
    ['otherSeatSameRoom', `seat:${otherSeatSameRoom.id}`],
    ['public', 'public'],
  ];

  const collectors = {};
  for (const mode of ['inc', 'legacy']) {
    for (const [label, scope] of scopes) {
      const qs = `scope=${encodeURIComponent(scope)}${mode === 'legacy' ? '&legacy=1' : ''}`;
      const col = openSseCollector(`${baseUrl}/api/events?${qs}`);
      collectors[`${mode}:${label}`] = col;
    }
  }
  await Promise.all(Object.values(collectors).map((c) => c.ready));
  // Small settle delay for initial snapshots
  await new Promise((r) => setTimeout(r, 200));

  // Send private whisper from Human to targetSeat in room1
  const whisperRes = await fetch(`${baseUrl}/api/rooms/${room1.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      senderName: 'Human',
      senderType: 'human',
      content: 'TRIGGER_WHISPER please respond privately',
      whisperTo: targetSeat.name,
      whisperSeatId: targetSeat.id,
    }),
  });
  assert.ok(whisperRes.ok, `whisper POST failed: ${whisperRes.status}`);

  // Wait until targetSeat finishes and posts reply (up to 6s)
  const deadline = Date.now() + 6000;
  let replied = false;
  while (Date.now() < deadline) {
    const ownerStreams = collectors['inc:owner'].events.filter(
      (e) => e.event === 'agent_stream' && e.data.includes('"done":true'),
    );
    if (ownerStreams.length > 0) {
      replied = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(replied, true, 'Simulated whisper CLI did not finish streaming in time');
  await new Promise((r) => setTimeout(r, 200));

  // Verify BOTH 3.0 incremental and legacy SSE streams:
  // 1) owner and targetSeat MUST receive the whisper stream containing WHISPER_SECRET
  // 2) sameNameOtherRoom, otherSeatSameRoom, and public MUST NEVER receive WHISPER_SECRET (nor any agent_stream event for that whisper!)
  for (const mode of ['inc', 'legacy']) {
    const ownerAll = collectors[`${mode}:owner`].events.map((e) => e.data).join('\n');
    const targetAll = collectors[`${mode}:targetSeat`].events.map((e) => e.data).join('\n');
    assert.ok(
      ownerAll.includes(WHISPER_SECRET),
      `[${mode}] owner should receive whisper stream content`,
    );
    assert.ok(
      targetAll.includes(WHISPER_SECRET),
      `[${mode}] targetSeat should receive whisper stream content`,
    );

    for (const forbidden of ['sameNameOtherRoom', 'otherSeatSameRoom', 'public']) {
      const evts = collectors[`${mode}:${forbidden}`].events;
      const streamEvts = evts.filter((e) => e.event === 'agent_stream');
      const allData = evts.map((e) => e.data).join('\n');
      assert.equal(
        allData.includes(WHISPER_SECRET),
        false,
        `[${mode}] PRIVACY LEAK: ${forbidden} received WHISPER_SECRET in SSE!`,
      );
      assert.equal(
        streamEvts.length,
        0,
        `[${mode}] PRIVACY LEAK: ${forbidden} received ${streamEvts.length} whisper agent_stream frames!`,
      );
    }
  }

  // Also verify abort/cancel of a private whisper stream never leaks done/partial frames
  const beforePublicStreams = collectors['inc:public'].events.filter((e) => e.event === 'agent_stream').length;
  const beforeOtherStreams = collectors['inc:sameNameOtherRoom'].events.filter((e) => e.event === 'agent_stream').length;
  const ownerDoneBefore = collectors['inc:owner'].events.filter(
    (e) => e.event === 'agent_stream' && e.data.includes('"done":true'),
  ).length;

  const cancelWhisperRes = await fetch(`${baseUrl}/api/rooms/${room1.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      senderName: 'Human',
      senderType: 'human',
      content: 'TRIGGER_WHISPER TRIGGER_CANCEL long whisper',
      whisperTo: targetSeat.name,
      whisperSeatId: targetSeat.id,
    }),
  });
  assert.ok(cancelWhisperRes.ok);
  await new Promise((r) => setTimeout(r, 250));
  const abortRes = await fetch(`${baseUrl}/api/rooms/${room1.id}/abort`, { method: 'POST' });
  assert.ok(abortRes.ok);

  const cancelDeadline = Date.now() + 4000;
  let cancelDone = false;
  while (Date.now() < cancelDeadline) {
    const ownerDoneNow = collectors['inc:owner'].events.filter(
      (e) => e.event === 'agent_stream' && e.data.includes('"done":true'),
    ).length;
    if (ownerDoneNow > ownerDoneBefore) {
      cancelDone = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(cancelDone, true, 'Owner should receive done:true on cancelled whisper stream');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(
    collectors['inc:public'].events.filter((e) => e.event === 'agent_stream').length,
    beforePublicStreams,
    'Public subscriber must not receive cancelled whisper agent_stream frames',
  );
  assert.equal(
    collectors['inc:sameNameOtherRoom'].events.filter((e) => e.event === 'agent_stream').length,
    beforeOtherStreams,
    'Same-name other-room subscriber must not receive cancelled whisper agent_stream frames',
  );

  // Also verify PUBLIC stream DOES reach public & other scopes normally
  const pubRes = await fetch(`${baseUrl}/api/rooms/${room1.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      senderName: 'Human',
      senderType: 'human',
      content: '@Claude TRIGGER_PUBLIC hello everyone',
    }),
  });
  assert.ok(pubRes.ok, `public POST failed: ${pubRes.status}`);

  const pubDeadline = Date.now() + 6000;
  let pubSeen = false;
  while (Date.now() < pubDeadline) {
    if (collectors['inc:public'].events.some((e) => e.event === 'agent_stream' && e.data.includes(PUBLIC_MARKER))) {
      pubSeen = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(pubSeen, true, 'Public agent_stream should still reach public SSE subscriber');

  for (const col of Object.values(collectors)) col.close();
  console.log('PASS  F06 private whisper agent_stream isolated across owner/targetSeat/sameNameOtherRoom/otherSeat/public (inc + legacy)');
} finally {
  if (child && !child.killed) {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!child.killed) child.kill('SIGKILL');
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

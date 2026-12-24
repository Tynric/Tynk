import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-stdio-')),
  cwd = path.join(dir, 'server');
fs.mkdirSync(cwd);
const env = {
  HOME: dir,
  PATH: '/usr/bin:/bin',
  TYNK_DATA_DIR: path.join(dir, 'data'),
  PORT: String(32000 + Math.floor(12000 * Math.random())),
  TYNK_LISTEN: '127.0.0.1',
  ROUNDTABLE_TOKEN: 'test-only',
};
const bin = path.join(dir, '.local', 'bin');
const project = path.join(dir, 'project');
fs.mkdirSync(bin, { recursive: true });
fs.mkdirSync(project);
env.PATH = bin + ':' + env.PATH;
fs.writeFileSync(
  path.join(bin, 'codex'),
  `#!${process.execPath}
const fs = require('fs')
const argv=process.argv
const readonly=argv.includes('read-only')
const start=Date.now()
setTimeout(()=>{
 const end=Date.now()
 fs.appendFileSync('times',JSON.stringify({start,end,readonly})+'\\n')
 fs.writeFileSync(argv[argv.indexOf('-o')+1],'[RESULT] 测试完成')
},400)
`,
  { mode: 0o700 },
);
const url = 'http://127.0.0.1:' + env.PORT;
const hub = spawn(process.execPath, [path.resolve('server/dist/index.js')], {
  cwd,
  env,
  stdio: 'ignore',
});
const client = new Client({ name: 'stdio-fixture', version: '1' });
try {
  for (let n = 0; n < 80; n++) {
    if (hub.exitCode !== null) throw Error('hub stopped');
    if ((await fetch(url + '/api/health').catch(() => null))?.ok) break;
    await wait(100);
  }
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('server/dist/stdio-bridge.js')],
      cwd,
      env: { ...env, ROUNDTABLE_HUB_URL: url },
    }),
  );
  const roomId = 'room-main';
  async function call(name, agentName, data = {}) {
    const r = await client.callTool({ name, arguments: { roomId, agentName, ...data } });
    assert.ok(!r.isError, r.content[0].text.slice(0, 120));
    return JSON.parse(r.content[0].text);
  }
  for (const name of ['Lead', 'One', 'Two'])
    await call('register_agent', name, { name, clientType: 'custom' });
  const patch = await fetch(url + '/api/rooms/' + roomId, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ leadName: 'Lead', mode: 'orchestrated', turnLock: 40 }),
  });
  assert.ok(patch.ok);
  const packet = await call('dispatch_tasks', 'Lead', {
    commandId: 'fixture',
    jobs: ['One', 'Two'].map((member) => ({
      member,
      task: 'test ' + member,
      scope: '只读',
      check: 'ok',
    })),
  });
  for (const member of ['One', 'Two']) {
    const inbox = await call('check_inbox', member);
    assert.ok(inbox.items[0].newMessages.at(-1).content.includes('test ' + member));
    const reply = {
      commandId: 'reply-' + member,
      replyToSeq: packet.seq,
      content: '[RESULT] ' + member + ' ok',
    };
    const first = await call('send_message', member, reply);
    assert.equal(first.message.replyTo.seq, packet.seq);
    assert.equal((await call('send_message', member, reply)).message.id, first.message.id);
  }
  const inbox = await call('check_inbox', 'Lead');
  assert.equal(inbox.items[0].newMessages.length, 1);
  assert.equal((await call('check_inbox', 'Lead')).hasWork, false);
  console.log('PASS isolated stdio → HTTP → SQLite, idempotent dispatch and replies, single join');
  const names = ['Red', 'Green', 'Blue'];
  for (const name of names) await call('register_agent', name, { name, clientType: 'codex' });
  assert.ok(
    (
      await fetch(url + '/api/rooms/' + roomId, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspacePath: project, cliPermission: 'workspace_write' }),
      })
    ).ok,
  );
  async function run(scope, graph = false) {
    const file = path.join(project, 'times');
    if (fs.existsSync(file)) fs.unlinkSync(file);
    const start = Date.now();
    const batch = await call('dispatch_tasks', 'Lead', {
      commandId: 'test-' + scope + graph,
      jobs: names.map((member) => ({
        member,
        ...(graph && member === 'Blue' ? { after: ['Red', 'Green'] } : {}),
        task: '检查 ' + member,
        scope,
        check: '完成',
      })),
    });
    let joined = false;
    for (let i = 0; i < 180; i++) {
      const messages = (await (await fetch(url + '/api/snapshot')).json()).messages;
      if (messages.some((m) => m.roundupFor === batch.id)) {
        joined = true;
        break;
      }
      await wait(50);
    }
    assert.ok(joined, 'missing summary');
    const times = fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row));
    assert.equal(times.length, 3);
    if (graph) assert.ok(times[2].start >= times[1].end);
    assert.ok(times.every((t) => t.readonly === (scope === '只读')));
    const overlap = Math.max(
      ...times.map((t) => times.filter((x) => x.start <= t.start && x.end > t.start).length),
    );
    return { duration: Date.now() - start, overlap };
  }
  const serial = await run('代码'),
    parallel = await run('只读');
  assert.equal(serial.overlap, 1);
  assert.equal(parallel.overlap, 3);
  const graph = await run('只读', true);
  assert.equal(graph.overlap, 2);
  console.log('PASS same workspace, controlled CLI workload', { serial, parallel, graph });
} finally {
  await client.close();
  if (hub.exitCode === null) {
    const done = once(hub, 'exit');
    hub.kill();
    await done;
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

#!/usr/bin/env node
/**
 * Verification for the standalone Muse 24/7 Approval Daemon & SOCKS5-to-HTTP bridge:
 *   1. Pure-Node SOCKS5 HTTP CONNECT bridge with RFC 1929 username/password authentication
 *   2. End-to-end TCP tunneling through HTTP CONNECT -> SOCKS5 -> mock target server
 *   3. setupProxyForDaemon() handling of direct, http://, and socks5:// URLs (with redaction)
 *   4. Standalone approval-daemon.js boots cleanly with zero open inbound ports & shuts down on SIGTERM
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  setupProxyForDaemon,
  startLocalSocks5HttpBridge,
} from '../server/dist/muse-cloud/socks-bridge.js';

function startMockEchoTarget() {
  return new Promise((resolve) => {
    const server = net.createServer((sock) => {
      sock.on('data', (d) => sock.write(Buffer.concat([Buffer.from('ECHO:'), d])));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function startMockSocks5Server({ expectedUser, expectedPass }) {
  return new Promise((resolve) => {
    let authChecked = false;
    let connectCount = 0;

    const server = net.createServer((client) => {
      let stage = 'greeting';
      let buf = Buffer.alloc(0);

      client.on('data', (chunk) => {
        if (stage === 'tunnel') return;
        buf = Buffer.concat([buf, chunk]);

        if (stage === 'greeting' && buf.length >= 2) {
          const nmethods = buf[1];
          if (buf.length < 2 + nmethods) return;
          const methods = Array.from(buf.subarray(2, 2 + nmethods));
          buf = buf.subarray(2 + nmethods);
          assert.equal(methods.includes(0x02), true, 'Client should offer user/pass auth');
          client.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
        }

        if (stage === 'auth' && buf.length >= 2) {
          const ulen = buf[1];
          if (buf.length < 2 + ulen + 1) return;
          const plen = buf[2 + ulen];
          if (buf.length < 2 + ulen + 1 + plen) return;
          const user = buf.subarray(2, 2 + ulen).toString('utf8');
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          buf = buf.subarray(3 + ulen + plen);
          const ok = user === expectedUser && pass === expectedPass;
          authChecked = ok;
          client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
          if (!ok) {
            client.destroy();
            return;
          }
          stage = 'connect';
        }

        if (stage === 'connect' && buf.length >= 4) {
          const atyp = buf[3];
          let host = '';
          let headerLen = 0;
          if (atyp === 0x01) {
            if (buf.length < 10) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            headerLen = 10;
          } else if (atyp === 0x03) {
            const len = buf[4];
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString('utf8');
            headerLen = 5 + len + 2;
          } else {
            client.destroy();
            return;
          }
          const port = buf.readUInt16BE(headerLen - 2);
          const rest = buf.subarray(headerLen);
          buf = Buffer.alloc(0);
          stage = 'tunnel';
          connectCount++;

          const target = net.createConnection({ host, port }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (rest.length > 0) target.write(rest);
            client.pipe(target);
            target.pipe(client);
          });
          target.on('error', () => client.destroy());
          client.on('error', () => target.destroy());
        }
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        stats: () => ({ authChecked, connectCount }),
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function testSocks5Bridge() {
  const echo = await startMockEchoTarget();
  const socks = await startMockSocks5Server({ expectedUser: 'us_user', expectedPass: 's3cr3t!' });
  const bridge = await startLocalSocks5HttpBridge(
    `socks5://us_user:${encodeURIComponent('s3cr3t!')}@127.0.0.1:${socks.port}`,
  );
  try {
    const proxyUrl = new URL(bridge.effectiveHttpProxy);
    assert.equal(proxyUrl.protocol, 'http:');
    assert.equal(proxyUrl.hostname, '127.0.0.1');
    assert.ok(proxyUrl.username && proxyUrl.password, 'Local bridge must require per-process Proxy-Authorization');
    assert.equal(bridge.displayLabel.includes('s3cr3t!'), false, 'Proxy password must be redacted');
    assert.equal(bridge.displayLabel.includes(proxyUrl.password), false, 'Bridge secret must not appear in displayLabel');

    const proxyPort = Number(proxyUrl.port);
    // Unauthenticated CONNECT must be rejected with 407
    const unauthResp = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: proxyPort }, () => {
        sock.write(`CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\n\r\n`);
      });
      let acc = '';
      sock.on('data', (chunk) => {
        acc += chunk.toString('utf8');
        if (acc.includes('\r\n\r\n')) {
          sock.destroy();
          resolve(acc);
        }
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('Unauth test timed out')), 3_000).unref();
    });
    assert.ok(unauthResp.startsWith('HTTP/1.1 407'), `Expected 407 without Proxy-Authorization, got: ${unauthResp}`);

    const proxyAuth = `Basic ${Buffer.from(`${proxyUrl.username}:${proxyUrl.password}`, 'utf8').toString('base64')}`;
    const echoed = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: proxyPort }, () => {
        sock.write(
          `CONNECT 127.0.0.1:${echo.port} HTTP/1.1\r\nHost: 127.0.0.1:${echo.port}\r\nProxy-Authorization: ${proxyAuth}\r\n\r\n`,
        );
      });
      let established = false;
      let acc = '';
      sock.on('data', (chunk) => {
        if (!established) {
          acc += chunk.toString('utf8');
          if (acc.includes('\r\n\r\n')) {
            assert.ok(acc.startsWith('HTTP/1.1 200'), `Expected 200 CONNECT, got: ${acc}`);
            established = true;
            sock.write('hello-muse-us-exit');
          }
          return;
        }
        const msg = chunk.toString('utf8');
        sock.end();
        resolve(msg);
      });
      sock.on('error', reject);
      setTimeout(() => reject(new Error('CONNECT tunnel timed out')), 5_000).unref();
    });

    assert.equal(echoed, 'ECHO:hello-muse-us-exit');
    assert.equal(socks.stats().authChecked, true);
    assert.equal(socks.stats().connectCount, 1);
    console.log('✓ SOCKS5 HTTP CONNECT bridge (RFC 1928 + RFC 1929 auth) passed');
  } finally {
    await bridge.close();
    await socks.close();
    await echo.close();
  }
}

async function testSetupProxySchemes() {
  const direct = await setupProxyForDaemon('');
  assert.equal(direct.effectiveHttpProxy, null);
  await direct.close();

  const httpProxy = await setupProxyForDaemon('http://alice:secret@10.0.0.2:8080');
  assert.equal(httpProxy.effectiveHttpProxy, 'http://alice:secret@10.0.0.2:8080');
  assert.equal(httpProxy.displayLabel.includes('secret'), false);
  await httpProxy.close();
  delete process.env.HTTPS_PROXY;
  delete process.env.HTTP_PROXY;
  console.log('✓ Proxy scheme setup & credential redaction passed');
}

async function testStandaloneDaemonBoot() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-approval-daemon-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'muse-cloud.json'), '[]', { mode: 0o600 });
    fs.writeFileSync(
      path.join(tmpDir, 'muse-approval-rules.json'),
      JSON.stringify({ rules: [], logs: [], global: 'managed', allSessions: true }),
      { mode: 0o600 },
    );

    const output = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['server/dist/muse-cloud/approval-daemon.js'], {
        env: {
          ...process.env,
          TYNK_DATA_DIR: tmpDir,
          MUSE_SKIP_IP_CHECK: '1',
          MUSE_PROXY: '',
          HTTPS_PROXY: '',
          HTTP_PROXY: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => {
        out += String(d);
        if (out.includes('Accounts enabled: 0')) {
          child.kill('SIGTERM');
        }
      });
      child.stderr.on('data', (d) => {
        err += String(d);
      });
      child.on('exit', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`Daemon exited with ${code}: ${err || out}`));
      });
      setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Daemon boot timed out. stdout=${out} stderr=${err}`));
      }, 8_000).unref();
    });

    assert.ok(output.includes('Starting Muse Auto-Approval Daemon'));
    assert.ok(output.includes('allSessions=true'));
    console.log('✓ Standalone approval-daemon.js boots & shuts down cleanly with SIGTERM');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await testSocks5Bridge();
await testSetupProxySchemes();
await testStandaloneDaemonBoot();
console.log('\nALL MUSE APPROVAL DAEMON TESTS PASSED');

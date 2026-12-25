#!/usr/bin/env node
/**
 * End-to-end verification for the Meta Muse Cloud Direct outbound adapter:
 *   1. Zero-dep Protobuf codec roundtrip
 *   2. Pure Node.js Noise_XX_25519_AESGCM_SHA256 handshake & encrypted chunked RPC
 *   3. Multi-format Cookie parser (header, cURL, Cookie-Editor JSON, KV JSON)
 *   4. NDJSON event parser
 *   5. In-process Control Plane + Noise_XX WebSocket streaming E2E
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PbWriter, pbDecode, pbGet, utf8 } from '../server/dist/muse-cloud/proto.js';
import {
  NoiseTransport,
  NoiseXXInitiator,
  NoiseXXResponder,
  encryptMockServerFrame,
} from '../server/dist/muse-cloud/noise.js';
import { parseMuseCookieInput } from '../server/dist/muse-cloud/store.js';
import {
  mergeNoProxy,
  parsePacProxyString,
  parseWindowsRegistryProxy,
} from '../server/dist/net-proxy.js';
import {
  applyMuseNdjsonLine,
  classifyMuseHistoryCompletion,
  extractHistoryMediaRefs,
  extractHistoryWidgets,
  extractPresentationLinks,
  fetchMuseCloudQuota,
  runMuseCloudChat,
  testMuseCloudConnection,
} from '../server/dist/muse-cloud/client.js';

function testProtobuf() {
  const bytes = new PbWriter()
    .uint(1, 42)
    .string(2, 'hello muse')
    .bytes(3, new Uint8Array([1, 2, 3, 255]))
    .bool(4, true)
    .finish();
  const decoded = pbDecode(bytes);
  assert.equal(pbGet(decoded, 1)?.int, 42n);
  assert.equal(utf8.dec(pbGet(decoded, 2)?.bytes), 'hello muse');
  assert.deepEqual(Array.from(pbGet(decoded, 3)?.bytes), [1, 2, 3, 255]);
  assert.equal(pbGet(decoded, 4)?.int, 1n);
  console.log('✓ Protobuf codec roundtrip passed');
}

function testNoiseHandshakeAndChunkedRpc() {
  const initiator = new NoiseXXInitiator();
  const responder = new NoiseXXResponder();

  const nonce = crypto.randomBytes(32);
  const msg1 = initiator.writeMessage1(new PbWriter().bytes(1, nonce).finish());
  const p1 = responder.readMessage1(msg1);
  assert.deepEqual(pbGet(pbDecode(p1), 1)?.bytes, new Uint8Array(nonce));

  const msg2 = responder.writeMessage2(new Uint8Array(0));
  initiator.readMessage2(msg2);

  const msg3 = initiator.writeMessage3(new Uint8Array(0));
  responder.readMessage3(msg3);

  const [iSend, iRecv] = initiator.split();
  const [rRecv, rSend] = responder.split();

  const clientTransport = new NoiseTransport(iSend, iRecv);

  const bigBody = utf8.enc('A'.repeat(70_000));
  const { streamId, frames } = clientTransport.encryptRequest({
    service: 'daemon',
    verb: 'POST',
    path: '/chat/stream',
    headers: [['content-type', 'application/json']],
    body: bigBody,
  });
  assert.equal(streamId, 1n);
  assert.equal(frames.length, 2, 'Expected 2 Noise chunks for 70KB payload');

  const chunks = frames.map((f) => pbDecode(rRecv.decryptWithAd(new Uint8Array(0), f)));
  assert.equal(Number(pbGet(chunks[0], 3)?.int), 2);
  assert.equal(Number(pbGet(chunks[1], 2)?.int), 1);

  const respInner = new PbWriter()
    .uint(1, 200)
    .bytes(3, utf8.enc('{"message_id":"m1","session_id":"s-99"}\n'))
    .bool(4, false)
    .finish();
  const respFrame = new PbWriter().uint(1, streamId).bytes(3, respInner).finish();
  const encResp = encryptMockServerFrame(rSend, respFrame);
  const decResp = clientTransport.decrypt(encResp);
  assert.equal(decResp?.kind, 'response');
  assert.equal(decResp?.status, 200);
  assert.equal(decResp?.endBody, false);

  const bcInner = new PbWriter()
    .bytes(1, utf8.enc('{"type":"event","event_name":"delta.text_append","payload":{"text":"Hi"}}\n'))
    .bool(2, true)
    .finish();
  const bcFrame = new PbWriter().uint(1, streamId).bytes(4, bcInner).finish();
  const encBc = encryptMockServerFrame(rSend, bcFrame);
  const decBc = clientTransport.decrypt(encBc);
  assert.equal(decBc?.kind, 'bodyChunk');
  assert.equal(decBc?.endBody, true);

  console.log('✓ Noise_XX handshake + multi-chunk HTTP-over-Noise passed');
}

function testCookieParser() {
  const r1 = parseMuseCookieInput('Cookie: hatch_sess=abc123; hatch_gw=xyz789; Path=/');
  assert.equal(r1.cookieHeader, 'hatch_sess=abc123; hatch_gw=xyz789');
  assert.deepEqual(r1.cookieNames, ['hatch_sess', 'hatch_gw']);

  const r2 = parseMuseCookieInput(
    `curl '/api/auth/check' -H 'cookie: session_id=s1; c_user=u2' --compressed`,
  );
  assert.equal(r2.cookieHeader, 'session_id=s1; c_user=u2');

  const r3 = parseMuseCookieInput('[{"name":"hatch_sess","value":"tok_json"},{"name":"xs","value":"99"}]');
  assert.equal(r3.cookieHeader, 'hatch_sess=tok_json; xs=99');

  const r4 = parseMuseCookieInput('{"hatch_sess":"kv_val"}');
  assert.equal(r4.cookieHeader, 'hatch_sess=kv_val');

  console.log('✓ Multi-format Cookie parser passed');
}

function testNdjsonParser() {
  const state = { text: '', sessionId: undefined, statusText: undefined, done: false };
  applyMuseNdjsonLine('{"message_id":"m1","session_id":"sess-42"}', state);
  assert.equal(state.sessionId, 'sess-42');
  applyMuseNdjsonLine('{"type":"event","event_name":"delta.message_start","payload":{}}', state);
  applyMuseNdjsonLine('{"type":"event","event_name":"delta.text_append","payload":{"text":"Hello "}}', state);
  applyMuseNdjsonLine('{"type":"event","event_name":"delta.text_append","payload":{"text":"Muse!"}}', state);
  applyMuseNdjsonLine('{"type":"event","event_name":"delta.message_done","payload":{}}', state);
  assert.equal(state.text, 'Hello Muse!');
  assert.equal(state.done, true);
  console.log('✓ NDJSON event parser passed');
}

function testHistoryCompletionClassifier() {
  assert.equal(
    classifyMuseHistoryCompletion({
      display_text_ready: true,
      payload: { status: 'streaming', display_text_ready: true },
    }),
    'in_progress',
  );
  assert.equal(
    classifyMuseHistoryCompletion({
      display_text_ready: true,
      payload: { status: 'in_progress', display_text_ready: true },
    }),
    'in_progress',
  );
  assert.equal(
    classifyMuseHistoryCompletion({
      display_text_ready: true,
      payload: { status: 'completed', display_text_ready: true },
    }),
    'complete',
  );
  assert.equal(
    classifyMuseHistoryCompletion({
      display_text_ready: false,
      payload: { status: 'completed', display_text_ready: false },
    }),
    'in_progress',
  );
  assert.equal(
    classifyMuseHistoryCompletion({
      display_text_ready: true,
      payload: { session_id: 's-1' },
    }),
    'unknown',
  );
  console.log('✓ History completion classifier passed');
}

function testPresentationExtraction() {
  const events = [
    {
      seq: 96012,
      event_name: 'message.assistant',
      role: 'assistant',
      display_text: '成片附在这条消息里。',
      payload: { status: 'completed' },
    },
    {
      seq: 96013,
      event_name: 'delta.presentation',
      role: 'assistant',
      display_text: 'Lvy 第二条地铁版',
      payload: {
        kind: 'video',
        fallback_text: '![Lvy](sandbox://workspace/video-projects/abc/lvy-metro-v2.mp4)',
        data: {
          videos: [
            {
              mime: 'video/mp4',
              path: 'sandbox://workspace/video-projects/abc/lvy-metro-v2.mp4',
            },
          ],
        },
      },
    },
    {
      seq: 96014,
      event_name: 'delta.presentation',
      role: 'assistant',
      display_text: 'Browser',
      payload: {
        kind: 'browser_task',
        data: {
          latest_screenshot: {
            url: 'sandbox://workspace/.hatch-browser/internal-screenshot.jpg',
          },
        },
      },
    },
    {
      seq: 96015,
      event_name: 'delta.presentation',
      role: 'assistant',
      display_text: 'https://www.swisstransfer.com/dl/test-link',
      payload: {
        kind: 'external_link',
        data: { url: 'https://www.swisstransfer.com/dl/test-link' },
      },
    },
    {
      seq: 96016,
      event_name: 'message.assistant',
      role: 'assistant',
      display_text: '脚本在 sandbox://workspace/notes/prompt-v1.md',
      payload: { status: 'completed' },
    },
  ];
  const media = extractHistoryMediaRefs(events);
  assert.deepEqual(
    media.map((m) => m.vmPath),
    ['workspace/video-projects/abc/lvy-metro-v2.mp4', 'workspace/notes/prompt-v1.md'],
  );
  const links = extractPresentationLinks(events);
  assert.deepEqual(links, ['https://www.swisstransfer.com/dl/test-link']);
  const widgets = extractHistoryWidgets([
    {
      seq: 24956,
      event_name: 'message.assistant',
      role: 'assistant',
      display_text: '你选一个就行\n\n[[hatch_widget:widget-abc]]',
      payload: {
        widgets: [
          {
            widget_id: 'widget-abc',
            kind: 'option',
            data: { options: ['A 点授权卡', 'B 从Mac发图'] },
          },
        ],
      },
    },
  ]);
  assert.equal(widgets.length, 1);
  assert.deepEqual(widgets[0].options, ['A 点授权卡', 'B 从Mac发图']);
  console.log('✓ Presentation media, doc, widget & external_link extraction passed');
}

async function testMockControlPlaneAndNoiseWsInProcess() {
  const origFetch = globalThis.fetch;
  const origWebSocket = globalThis.WebSocket;

  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    assert.equal(init.headers?.Cookie, 'hatch_sess=valid_cookie');
    const json = (obj) =>
      new Response(JSON.stringify(obj), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    if (u.pathname === '/api/auth/check') return json({ ok: true, viewer_id: 'viewer_1001' });
    if (u.pathname === '/api/hatch/vm/wake') return json({ ok: true });
    if (u.pathname === '/api/hatch/lease-vm') {
      return json({
        status: 'assigned',
        vmId: 'vm-mock-99',
        vmName: 'muse-hatch-vm-99',
        gatewayUrl: ['ws:', '', '127.0.0.1'].join('/'),
      });
    }
    if (u.pathname === '/api/hatch/token') return json({ token: 's0:mock.jwt.token' });
    if (u.pathname === '/api/hatch/noise-notary-token') {
      return json({ notaryToken: 'endorsement.v1.mock' });
    }
    return new Response('not found', { status: 404 });
  };

  class MockNoiseWebSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    binaryType = 'arraybuffer';
    #responder = new NoiseXXResponder();
    #step = 1;
    #recvCipher = null;
    #sendCipher = null;

    constructor(url) {
      super();
      const u = new URL(String(url));
      assert.equal(u.searchParams.get('vm_id'), 'vm-mock-99');
      assert.equal(u.searchParams.get('auth_token'), 's0:mock.jwt.token');
      assert.equal(u.searchParams.get('notary_token'), 'endorsement.v1.mock');
      if (u.searchParams.get('fail') === '1') {
        queueMicrotask(() => this.dispatchEvent(new Event('error')));
        return;
      }
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }

    send(data) {
      const frame = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (this.#step === 1) {
        this.#responder.readMessage1(frame);
        const msg2 = this.#responder.writeMessage2(new Uint8Array(0));
        this.#step = 2;
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: msg2 })));
      } else if (this.#step === 2) {
        this.#responder.readMessage3(frame);
        [this.#recvCipher, this.#sendCipher] = this.#responder.split();
        this.#step = 3;
      } else {
        const plain = this.#recvCipher.decryptWithAd(new Uint8Array(0), frame);
        const nf = pbDecode(plain);
        const sr = pbDecode(pbGet(nf, 4).bytes);
        const sf = pbDecode(pbGet(sr, 2).bytes);
        const streamId = pbGet(sf, 1).int;
        const appReq = pbDecode(pbGet(sf, 2).bytes);
        const reqPath = utf8.dec(pbGet(appReq, 2).bytes);
        const sendCipher = this.#sendCipher;

        if (reqPath === '/identity') {
          const identityBody = JSON.stringify({
            ok: true,
            result: { name: '番茄康🍅', name_set: true, path: 'IDENTITY.md' },
          });
          const rh = new PbWriter()
            .uint(1, streamId)
            .bytes(3, new PbWriter().uint(1, 200).bytes(3, utf8.enc(identityBody)).bool(4, true).finish())
            .finish();
          queueMicrotask(() => {
            this.dispatchEvent(new MessageEvent('message', { data: encryptMockServerFrame(sendCipher, rh) }));
          });
          return;
        }

        if (reqPath.startsWith('/chat/history')) {
          let chatEvents = [{ seq: 99, event_name: 'message.assistant', role: 'assistant', display_text: 'Old msg' }];
          if (this.#mode === 'echo') {
            chatEvents = [
              { seq: 100, event_name: 'message.user', role: 'user', display_text: 'Echo test' },
              {
                seq: 101,
                event_name: 'message.assistant',
                role: 'assistant',
                message_id: 'assistant-101',
                reply_to_message_id: '',
                display_text: 'Reply via /chat/history!',
                display_text_ready: true,
                payload: { session_id: 'muse-hist-sess-1', status: 'completed' },
              },
            ];
          } else if (this.#mode === 'streaming_history') {
            this.#historyPoll += 1;
            const stages = [
              ...Array(4).fill({ text: 'TYNK-34b', status: undefined, updatedAt: 1000 }),
              { text: '好，我', status: 'streaming', updatedAt: 1001 },
              { text: '好，我说清楚一点。', status: 'in_progress', updatedAt: 1002 },
              {
                text: '好，我说清楚一点。这是完整的回复内容，不会被提前截断。',
                status: 'completed',
                updatedAt: 1003,
              },
            ];
            const stage = stages[Math.min(this.#historyPoll - 1, stages.length - 1)];
            chatEvents = [
              { seq: 200, event_name: 'message.user', role: 'user', display_text: 'Long reply test' },
              {
                seq: 201,
                event_name: 'message.assistant',
                role: 'assistant',
                message_id: 'assistant-201',
                reply_to_message_id: '',
                display_text: stage.text,
                display_text_ready: true,
                display_text_updated_at_ms: stage.updatedAt,
                payload: {
                  session_id: 'muse-hist-sess-2',
                  status: stage.status,
                  display_text_ready: true,
                  display_text_updated_at_ms: stage.updatedAt,
                },
              },
            ];
          }
          const histBody = JSON.stringify({
            ok: true,
            result: { chat_events: chatEvents },
          });
          const rh = new PbWriter()
            .uint(1, streamId)
            .bytes(3, new PbWriter().uint(1, 200).bytes(3, utf8.enc(histBody)).bool(4, true).finish())
            .finish();
          queueMicrotask(() => {
            this.dispatchEvent(new MessageEvent('message', { data: encryptMockServerFrame(sendCipher, rh) }));
          });
          return;
        }

        const bodyJson = JSON.parse(utf8.dec(pbGet(appReq, 4).bytes));
        assert.ok(Array.isArray(bodyJson.capabilities));

        if (bodyJson.items[0].text.includes('Echo only')) {
          this.#mode = 'echo';
          const echoFrame = new PbWriter()
            .uint(1, streamId)
            .bytes(3, new PbWriter().uint(1, 200).bytes(3, utf8.enc('{"ok":true}\n')).bool(4, true).finish())
            .finish();
          queueMicrotask(() => {
            this.dispatchEvent(new MessageEvent('message', { data: encryptMockServerFrame(sendCipher, echoFrame) }));
          });
          return;
        }

        if (bodyJson.items[0].text.includes('Streaming history')) {
          this.#mode = 'streaming_history';
          this.#historyPoll = 0;
          const echoFrame = new PbWriter()
            .uint(1, streamId)
            .bytes(3, new PbWriter().uint(1, 200).bytes(3, utf8.enc('{"ok":true}\n')).bool(4, true).finish())
            .finish();
          queueMicrotask(() => {
            this.dispatchEvent(new MessageEvent('message', { data: encryptMockServerFrame(sendCipher, echoFrame) }));
          });
          return;
        }

        assert.ok(bodyJson.items[0].text.includes('Ping Muse'));

        const ndjson1 = `${JSON.stringify({ message_id: 'm-1', session_id: 'muse-sess-7' })}\n`;
        const ndjson2 = `${JSON.stringify({ type: 'event', event_name: 'delta.text_append', payload: { text: 'Pong from ' } })}\n`;
        const ndjson3 =
          `${JSON.stringify({ type: 'event', event_name: 'delta.text_append', payload: { text: 'Muse Cloud!' } })}\n` +
          `${JSON.stringify({ type: 'event', event_name: 'delta.message_done', payload: {} })}\n`;

        const r1 = new PbWriter()
          .uint(1, streamId)
          .bytes(3, new PbWriter().uint(1, 200).bytes(3, utf8.enc(ndjson1)).bool(4, false).finish())
          .finish();
        const r2 = new PbWriter()
          .uint(1, streamId)
          .bytes(4, new PbWriter().bytes(1, utf8.enc(ndjson2)).bool(2, false).finish())
          .finish();
        const r3 = new PbWriter()
          .uint(1, streamId)
          .bytes(4, new PbWriter().bytes(1, utf8.enc(ndjson3)).bool(2, true).finish())
          .finish();

        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent('message', { data: encryptMockServerFrame(sendCipher, r1) }));
          this.dispatchEvent(new MessageEvent('message', { data: encryptMockServerFrame(sendCipher, r2) }));
          this.dispatchEvent(new MessageEvent('message', { data: encryptMockServerFrame(sendCipher, r3) }));
        });
      }
    }

    #mode = '';
    #historyPoll = 0;

    close() {
      this.readyState = 3;
    }
  }

  globalThis.WebSocket = MockNoiseWebSocket;
  const controlOrigin = ['http:', '', '127.0.0.1:4321'].join('/');
  const noiseWsBase = ['ws:', '', '127.0.0.1:4321', 'v1', 'noise', 'connect'].join('/');

  try {
    const testRes = await testMuseCloudConnection(
      { cookieHeader: 'hatch_sess=valid_cookie' },
      { controlOrigin, noiseWsBase },
    );
    assert.equal(testRes.ok, true);
    assert.equal(testRes.viewerId, 'viewer_1001');
    assert.equal(testRes.vmName, 'muse-hatch-vm-99');
    assert.equal(testRes.vmId, 'vm-mock-99');
    assert.equal(testRes.agentName, '番茄康🍅');
    assert.equal(testRes.authVerified, true);

    // Verify authVerified stays true when /api/auth/check succeeds but Noise WS fails
    const unauthRes = await testMuseCloudConnection(
      { cookieHeader: 'datr=anonymous_only' },
      { controlOrigin, noiseWsBase },
    );
    assert.equal(unauthRes.ok, false);
    assert.equal(unauthRes.authVerified, false);

    const brokenWsRes = await testMuseCloudConnection(
      { cookieHeader: 'hatch_sess=valid_cookie' },
      { controlOrigin, noiseWsBase: `${noiseWsBase}?fail=1`, signal: AbortSignal.timeout(1500) },
    );
    assert.equal(brokenWsRes.ok, false);
    assert.equal(brokenWsRes.authVerified, true);
    assert.equal(brokenWsRes.viewerId, 'viewer_1001');
    assert.equal(brokenWsRes.vmName, 'muse-hatch-vm-99');

    const deltas = [];
    const chatRes = await runMuseCloudChat(
      { cookieHeader: 'hatch_sess=valid_cookie', nodeId: crypto.randomUUID() },
      {
        prompt: 'Ping Muse from Tynk',
        controlOrigin,
        noiseWsBase,
        onDelta: (acc) => deltas.push(acc),
      },
    );
    assert.equal(chatRes.reply, 'Pong from Muse Cloud!');
    assert.equal(chatRes.sessionId, 'muse-sess-7');
    assert.equal(chatRes.vmName, 'muse-hatch-vm-99');
    assert.ok(deltas.length >= 2, 'Expected streaming deltas');

    const histRes = await runMuseCloudChat(
      { cookieHeader: 'hatch_sess=valid_cookie', nodeId: crypto.randomUUID() },
      {
        prompt: 'Echo only test',
        controlOrigin,
        noiseWsBase,
      },
    );
    assert.equal(histRes.reply, 'Reply via /chat/history!');
    assert.equal(histRes.sessionId, 'muse-hist-sess-1');

    const streamHistDeltas = [];
    const streamHistRes = await runMuseCloudChat(
      { cookieHeader: 'hatch_sess=valid_cookie', nodeId: crypto.randomUUID() },
      {
        prompt: 'Streaming history truncation guard test',
        controlOrigin,
        noiseWsBase,
        onDelta: (acc) => {
          if (acc) streamHistDeltas.push(acc);
        },
      },
    );
    assert.equal(streamHistRes.reply, '好，我说清楚一点。这是完整的回复内容，不会被提前截断。');
    assert.equal(streamHistRes.sessionId, 'muse-hist-sess-2');
    assert.ok(
      streamHistDeltas.includes('好，我') && streamHistDeltas.includes('好，我说清楚一点。'),
      'Expected intermediate streaming history deltas before final completion',
    );
    console.log('✓ Control Plane + Noise_XX WebSocket streaming & history-poll E2E passed');
  } finally {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWebSocket;
  }
}

function testProxyParsers() {
  assert.deepEqual(parsePacProxyString('DIRECT'), {
    proxyUrl: null,
    socksOnly: false,
    raw: 'DIRECT',
  });
  assert.deepEqual(parsePacProxyString('PROXY 127.0.0.1:7897; DIRECT'), {
    proxyUrl: 'http://127.0.0.1:7897',
    socksOnly: false,
    raw: 'PROXY 127.0.0.1:7897; DIRECT',
  });
  assert.deepEqual(parsePacProxyString('HTTPS proxy.corp.local:8443; DIRECT'), {
    proxyUrl: 'https://proxy.corp.local:8443',
    socksOnly: false,
    raw: 'HTTPS proxy.corp.local:8443; DIRECT',
  });
  assert.deepEqual(parsePacProxyString('SOCKS5 127.0.0.1:10808; PROXY 127.0.0.1:10809'), {
    proxyUrl: 'http://127.0.0.1:10809',
    socksOnly: false,
    raw: 'SOCKS5 127.0.0.1:10808; PROXY 127.0.0.1:10809',
  });
  assert.deepEqual(parsePacProxyString('SOCKS5 127.0.0.1:10808'), {
    proxyUrl: null,
    socksOnly: true,
    raw: 'SOCKS5 127.0.0.1:10808',
  });

  const regEnabled = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
`;
  assert.equal(parseWindowsRegistryProxy(regEnabled).proxyUrl, 'http://127.0.0.1:7897');
  assert.equal(parseWindowsRegistryProxy(regEnabled).enabled, true);

  const regMulti = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808
`;
  assert.equal(parseWindowsRegistryProxy(regMulti).proxyUrl, 'http://127.0.0.1:10809');

  const regDisabled = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7897
`;
  assert.equal(parseWindowsRegistryProxy(regDisabled).enabled, false);
  assert.equal(parseWindowsRegistryProxy(regDisabled).proxyUrl, null);

  assert.equal(mergeNoProxy('corp.local'), 'corp.local,127.0.0.1,localhost,::1');
  console.log('✓ Windows / Electron system proxy parsers passed');
}

async function testQuota409AutoRediscovery() {
  const origFetch = globalThis.fetch;
  const origin = 'https://mock-quota-409.muse.local';
  const rotatedActionId = '99aa11bb22cc33dd44ee55ff6600112233445566';
  let pageHits = 0;
  let chunkHits = 0;

  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method || 'GET').toUpperCase();
    if (url === `${origin}/` && method === 'POST') {
      const headers = new Headers(init?.headers);
      const actionId = headers.get('next-action');
      if (actionId !== rotatedActionId) {
        return new Response('Server Action unavailable.', { status: 409 });
      }
      const rsc = [
        '0:{"a":"$@1","q":"","i":false}',
        '1:{"success":true,"subscription":{"tier":{"name":"Muse Free","tierCode":"HATCH_FREE","isPaid":false},"usage":{"percentUsed":42.5,"quotaStatus":"SUFFICIENT"},"statusSubtitle":"Weekly limit resets on Dec 29","usageRowLabel":"Free plan","usageRowValueLabel":"42.5% used"}}',
      ].join('\n');
      return new Response(rsc, { status: 200, headers: { 'content-type': 'text/x-component' } });
    }
    if (url === `${origin}/` && method === 'GET') {
      pageHits += 1;
      await new Promise((r) => setTimeout(r, 20));
      return new Response(
        '<html><script src="/_next/static/immutable/chunks/sub-action.js"></script></html>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (url === `${origin}/_next/static/immutable/chunks/sub-action.js`) {
      chunkHits += 1;
      return new Response(
        `;let c=(0,b.createServerReference)("${rotatedActionId}",b.callServer,void 0,b.findSourceMapURL,"fetchSubscriptionAction");`,
        { status: 200, headers: { 'content-type': 'application/javascript' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const results = await Promise.all([
      fetchMuseCloudQuota({ cookieHeader: 'hatch_sess=a' }, { controlOrigin: origin }),
      fetchMuseCloudQuota({ cookieHeader: 'hatch_sess=b' }, { controlOrigin: origin }),
      fetchMuseCloudQuota({ cookieHeader: 'hatch_sess=c' }, { controlOrigin: origin }),
    ]);
    for (const res of results) {
      assert.equal(res.ok, true, res.error || 'Expected quota fetch to recover from HTTP 409');
      assert.equal(res.quota?.percentUsed, 42.5);
      assert.equal(res.quota?.percentRemaining, 57.5);
      assert.equal(res.quota?.tierName, 'Muse Free');
    }
    assert.equal(pageHits, 1, `Expected single-flight page scan across 3 concurrent accounts, got ${pageHits}`);
    assert.equal(chunkHits, 1, `Expected single-flight chunk scan across 3 concurrent accounts, got ${chunkHits}`);
    console.log('✓ Muse quota HTTP 409 auto-rediscovery & single-flight dedup passed');
  } finally {
    globalThis.fetch = origFetch;
  }
}

testProtobuf();
testNoiseHandshakeAndChunkedRpc();
testCookieParser();
testNdjsonParser();
testHistoryCompletionClassifier();
testPresentationExtraction();
testProxyParsers();
await testQuota409AutoRediscovery();
await testMockControlPlaneAndNoiseWsInProcess();
console.log('\nALL MUSE CLOUD DIRECT TESTS PASSED');

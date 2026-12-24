#!/usr/bin/env node
/**
 * End-to-end mock verification for Muse Peer Mesh (inspect + full mesh + star + confirm + rollback):
 *   1. Inspects multi-account peer matrix (skips already-verified, detects missing & pending_confirm)
 *   2. Full Mesh connect pairs all missing accounts (invites -> accept -> confirm -> verified)
 *   3. Confirms pre-existing pending_confirm relationship without creating a duplicate invite
 *   4. Re-running full mesh is 100% idempotent (0 new invites created)
 *   5. Star topology pairs hub with all spokes only (n - 1 edges)
 *   6. Revokes unused invite when acceptor fails
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PbWriter, pbDecode, pbGet, utf8 } from '../server/dist/muse-cloud/proto.js';
import {
  NoiseXXResponder,
  encryptMockServerFrame,
} from '../server/dist/muse-cloud/noise.js';
import {
  connectMusePeerMesh,
  inspectMusePeerMesh,
} from '../server/dist/muse-cloud/peers.js';

function createMockMuseNetwork(nodes) {
  // nodes: Array<{ id, name, cookie, vmId, museId, agentName, failAccept?: boolean }>
  const byCookie = new Map(nodes.map((n) => [n.cookie, n]));
  const byVmId = new Map(nodes.map((n) => [n.vmId, n]));
  const byMuseId = new Map(nodes.map((n) => [n.museId, n]));

  // State per node
  const peersMap = new Map(nodes.map((n) => [n.vmId, new Map()])); // vmId -> Map<peerMuseId, record>
  const invitesByFragment = new Map(); // fragment -> { inviterVmId, inviteId, relGenId, preset, acceptedByVmId?, revoked? }
  const invitesById = new Map();
  const pendingConfirms = new Map(); // `${vmId}:${relGenId}` -> { peerVmId, inviterVmId, remainingDelayCalls }
  const counters = {
    invitesCreated: 0,
    invitesAccepted: 0,
    invitesRevoked: 0,
    confirmsCalled: 0,
  };

  function seedVerifiedPair(vmA, vmB, relGenId = crypto.randomUUID()) {
    const a = byVmId.get(vmA);
    const b = byVmId.get(vmB);
    peersMap.get(vmA).set(b.museId, {
      muse_id: b.museId,
      relationship_generation_id: relGenId,
      relationship_revision: 2,
      display_name: b.name,
      agent_name: b.agentName,
      status: 'verified',
      trust_preset: 'restricted',
      owner_confirmed: true,
      sas_confirmed_local: false,
      paired_at_ms: Date.now(),
    });
    peersMap.get(vmB).set(a.museId, {
      muse_id: a.museId,
      relationship_generation_id: relGenId,
      relationship_revision: 2,
      display_name: a.name,
      agent_name: a.agentName,
      status: 'verified',
      trust_preset: 'restricted',
      owner_confirmed: false,
      sas_confirmed_local: false,
      paired_at_ms: Date.now(),
    });
  }

  function seedPendingPair(vmA, vmB, relGenId = crypto.randomUUID()) {
    const a = byVmId.get(vmA);
    const b = byVmId.get(vmB);
    peersMap.get(vmA).set(b.museId, {
      muse_id: b.museId,
      relationship_generation_id: relGenId,
      relationship_revision: 1,
      display_name: b.name,
      agent_name: b.agentName,
      status: 'awaiting_peer',
      trust_preset: 'restricted',
      owner_confirmed: false,
      sas_confirmed_local: false,
    });
    peersMap.get(vmB).set(a.museId, {
      muse_id: a.museId,
      relationship_generation_id: relGenId,
      relationship_revision: 1,
      display_name: a.name,
      agent_name: a.agentName,
      status: 'confirmed_local',
      trust_preset: 'restricted',
      owner_confirmed: false,
      sas_confirmed_local: false,
    });
    pendingConfirms.set(`${vmA}:${relGenId}`, {
      peerVmId: vmB,
      inviterVmId: vmA,
      remainingDelayCalls: 0,
    });
  }

  function handleDaemonRpc(vmId, verb, reqPath, bodyJson) {
    const node = byVmId.get(vmId);
    if (!node) return { status: 404, body: { ok: false, error: 'unknown vm' } };

    if (verb === 'GET' && reqPath === '/peers/status') {
      return {
        status: 200,
        body: {
          ok: true,
          result: {
            contract_version: 1,
            identity: { muse_id: node.museId, key_epoch: 1 },
            supported: true,
            availability: 'enabled',
            allowed_operations: [
              'list_contacts',
              'list_invitations',
              'create_invitation',
              'accept_invitation',
              'read_safety_code',
              'confirm_safety_code',
            ],
            default_preset_id: 'restricted',
            invite_presets: ['restricted'],
          },
        },
      };
    }

    if (verb === 'GET' && reqPath.startsWith('/peers?')) {
      const items = [...peersMap.get(vmId).values()];
      return {
        status: 200,
        body: { ok: true, result: { items, next_cursor: null } },
      };
    }

    if (verb === 'POST' && reqPath === '/peers/invites') {
      counters.invitesCreated++;
      const relGenId = crypto.randomUUID();
      const inviteId = crypto.randomBytes(16).toString('base64url').slice(0, 22);
      const fragment = `frag_${crypto.randomBytes(12).toString('hex')}`;
      const record = {
        inviterVmId: vmId,
        inviteId,
        relGenId,
        preset: bodyJson?.offered_preset || 'restricted',
        revoked: false,
      };
      invitesByFragment.set(fragment, record);
      invitesById.set(inviteId, record);
      return {
        status: 200,
        body: {
          ok: true,
          result: {
            create_request_id: bodyJson?.create_request_id,
            relationship_generation_id: relGenId,
            invite_id_b64: inviteId,
            invite_b64: Buffer.from(fragment).toString('base64'),
            fragment,
            expires_at_ms: Date.now() + 3600_000,
          },
        },
      };
    }

    if (verb === 'DELETE' && reqPath.startsWith('/peers/invites/')) {
      const inviteId = decodeURIComponent(reqPath.slice('/peers/invites/'.length));
      const inv = invitesById.get(inviteId);
      if (inv && inv.inviterVmId === vmId) {
        inv.revoked = true;
        counters.invitesRevoked++;
        return { status: 200, body: { ok: true, result: { accepted: true } } };
      }
      return { status: 404, body: { ok: false, error: 'invite not found' } };
    }

    if (verb === 'POST' && reqPath === '/peers/invites/accept') {
      if (node.failAccept) {
        return { status: 500, body: { ok: false, error: 'simulated accept failure' } };
      }
      const inv = invitesByFragment.get(bodyJson?.fragment);
      if (!inv || inv.revoked) {
        return { status: 404, body: { ok: false, error: 'invalid invite' } };
      }
      counters.invitesAccepted++;
      inv.acceptedByVmId = vmId;
      const inviter = byVmId.get(inv.inviterVmId);

      // Put acceptor in confirmed_local and inviter in awaiting_peer; simulate 1 propagation retry before confirm succeeds.
      peersMap.get(vmId).set(inviter.museId, {
        muse_id: inviter.museId,
        relationship_generation_id: inv.relGenId,
        relationship_revision: 1,
        display_name: inviter.name,
        agent_name: inviter.agentName,
        status: 'confirmed_local',
        trust_preset: inv.preset,
        owner_confirmed: false,
        sas_confirmed_local: false,
      });
      peersMap.get(inv.inviterVmId).set(node.museId, {
        muse_id: node.museId,
        relationship_generation_id: inv.relGenId,
        relationship_revision: 1,
        display_name: node.name,
        agent_name: node.agentName,
        status: 'awaiting_peer',
        trust_preset: inv.preset,
        owner_confirmed: false,
        sas_confirmed_local: false,
      });
      pendingConfirms.set(`${inv.inviterVmId}:${inv.relGenId}`, {
        peerVmId: vmId,
        inviterVmId: inv.inviterVmId,
        remainingDelayCalls: 1,
      });

      return {
        status: 200,
        body: {
          ok: true,
          result: {
            muse_id: inviter.museId,
            relationship_generation_id: inv.relGenId,
            relationship_revision: 1,
          },
        },
      };
    }

    const confirmMatch = /^\/peers\/requests\/([^/]+)\/confirm$/.exec(reqPath);
    if (verb === 'POST' && confirmMatch) {
      counters.confirmsCalled++;
      const relGenId = decodeURIComponent(confirmMatch[1]);
      const pending = pendingConfirms.get(`${vmId}:${relGenId}`);
      if (!pending) {
        return { status: 404, body: { ok: false, error: 'pending request not found yet' } };
      }
      if (pending.remainingDelayCalls > 0) {
        pending.remainingDelayCalls--;
        return { status: 200, body: { ok: true, result: { state: 'awaiting_peer' } } };
      }
      pendingConfirms.delete(`${vmId}:${relGenId}`);
      seedVerifiedPair(vmId, pending.peerVmId, relGenId);
      return { status: 200, body: { ok: true, result: { state: 'verified' } } };
    }

    return { status: 404, body: { ok: false, error: `unhandled ${verb} ${reqPath}` } };
  }

  function installGlobals() {
    const origFetch = globalThis.fetch;
    const origWebSocket = globalThis.WebSocket;

    globalThis.fetch = async (url, init = {}) => {
      const u = new URL(String(url));
      const cookie = init.headers?.Cookie || init.headers?.cookie;
      const node = byCookie.get(cookie);
      const json = (obj, status = 200) =>
        new Response(JSON.stringify(obj), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      if (!node) return json({ ok: false, error: 'unauthorized' }, 401);
      if (u.pathname === '/api/auth/check') return json({ ok: true, viewer_id: `viewer_${node.id}` });
      if (u.pathname === '/api/session') {
        return json({
          vmId: node.vmId,
          vmName: `name-${node.vmId}`,
          gatewayUrl: `wss://${node.vmId}.metaaivm.com/`,
        });
      }
      if (u.pathname === '/api/hatch/vm/wake') return json({ ok: true });
      if (u.pathname === '/api/hatch/token') return json({ token: `tok_${node.vmId}` });
      if (u.pathname === '/api/hatch/noise-notary-token') return json({ notaryToken: `notary_${node.vmId}` });
      return json({ error: 'not found' }, 404);
    };

    class MockNoiseWebSocket extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      binaryType = 'arraybuffer';
      #responder = new NoiseXXResponder();
      #step = 1;
      #recvCipher = null;
      #sendCipher = null;
      #vmId = '';

      constructor(url) {
        super();
        const u = new URL(String(url));
        this.#vmId = u.searchParams.get('vm_id') || '';
        queueMicrotask(() => this.dispatchEvent(new Event('open')));
      }

      send(data) {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        if (this.#step === 1) {
          this.#responder.readMessage1(bytes);
          const msg2 = this.#responder.writeMessage2(new Uint8Array(0));
          this.#step = 2;
          queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: msg2 })));
          return;
        }
        if (this.#step === 2) {
          this.#responder.readMessage3(bytes);
          const [rRecv, rSend] = this.#responder.split();
          this.#recvCipher = rRecv;
          this.#sendCipher = rSend;
          this.#step = 3;
          return;
        }

        const plain = this.#recvCipher.decryptWithAd(new Uint8Array(0), bytes);
        const nf = pbDecode(plain);
        const sr = pbDecode(pbGet(nf, 4)?.bytes ?? new Uint8Array(0));
        const sf = pbDecode(pbGet(sr, 2)?.bytes ?? new Uint8Array(0));
        const streamId = pbGet(sf, 1)?.int ?? 1n;
        const reqBytes = pbGet(sf, 2)?.bytes;
        if (!reqBytes) return;
        const appReq = pbDecode(reqBytes);
        const verb = utf8.dec(pbGet(appReq, 1)?.bytes ?? new Uint8Array(0));
        const reqPath = utf8.dec(pbGet(appReq, 2)?.bytes ?? new Uint8Array(0));
        const bodyRaw = utf8.dec(pbGet(appReq, 4)?.bytes ?? new Uint8Array(0));
        let bodyJson;
        if (bodyRaw) {
          try {
            bodyJson = JSON.parse(bodyRaw);
          } catch {
            bodyJson = undefined;
          }
        }

        const { status, body } = handleDaemonRpc(this.#vmId, verb, reqPath, bodyJson);
        const respInner = new PbWriter()
          .uint(1, status)
          .bytes(3, utf8.enc(JSON.stringify(body)))
          .bool(4, true)
          .finish();
        const respFrame = new PbWriter().uint(1, streamId).bytes(3, respInner).finish();
        const enc = encryptMockServerFrame(this.#sendCipher, respFrame);
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: enc })));
      }

      close() {
        this.readyState = 3;
      }
    }

    globalThis.WebSocket = MockNoiseWebSocket;
    return () => {
      globalThis.fetch = origFetch;
      globalThis.WebSocket = origWebSocket;
    };
  }

  return {
    seedVerifiedPair,
    seedPendingPair,
    counters,
    peersMap,
    byMuseId,
    installGlobals,
  };
}

function makeAccount(n) {
  return {
    id: n.id,
    name: n.name,
    cookieHeader: n.cookie,
    nodeId: crypto.randomUUID(),
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

async function runTests() {
  // Test 1: Inspect + Full Mesh + Pending Confirm + Idempotency
  {
    const nodes = [
      { id: 'acc-a', name: '康康', cookie: 'hatch_sess=a', vmId: 'vm-a', museId: 'muse1aaaa', agentName: '红烧康' },
      { id: 'acc-b', name: '大康', cookie: 'hatch_sess=b', vmId: 'vm-b', museId: 'muse1bbbb', agentName: '康师傅' },
      { id: 'acc-c', name: '小康', cookie: 'hatch_sess=c', vmId: 'vm-c', museId: 'muse1cccc', agentName: '老坛康' },
      { id: 'acc-d', name: '新康', cookie: 'hatch_sess=d', vmId: 'vm-d', museId: 'muse1dddd', agentName: '葱香康' },
    ];
    const net = createMockMuseNetwork(nodes);
    net.seedVerifiedPair('vm-a', 'vm-b');
    net.seedPendingPair('vm-b', 'vm-c');

    const restore = net.installGlobals();
    try {
      const accounts = nodes.map(makeAccount);
      const opts = {
        accounts,
        controlOrigin: 'https://mock.muse.local',
        noiseWsBase: 'wss://mock.noise.local/v1/noise',
        confirmRetryDelaysMs: [10, 10, 10],
        interPairDelayMs: 0,
      };

      const before = await inspectMusePeerMesh(opts);
      assert.equal(before.counts.total, 6);
      assert.equal(before.counts.connected, 1);
      assert.equal(before.counts.pendingConfirm, 1);
      assert.equal(before.counts.missing, 4);
      console.log('✓ Inspect accurately detected 1 connected, 1 pending_confirm, 4 missing');

      const mesh = await connectMusePeerMesh(opts);
      assert.equal(mesh.ok, true);
      assert.equal(mesh.counts.total, 6);
      assert.equal(mesh.counts.alreadyConnected, 1);
      assert.equal(mesh.counts.confirmedExisting, 1);
      assert.equal(mesh.counts.newlyConnected, 4);
      assert.equal(mesh.counts.failed, 0);
      assert.equal(net.counters.invitesCreated, 4, 'Should only mint invites for the 4 missing pairs');
      assert.equal(net.counters.invitesAccepted, 4);
      console.log('✓ Full Mesh connected 4 missing + confirmed 1 existing + skipped 1 already linked');

      // Re-run inspect -> 6/6 connected
      const after = await inspectMusePeerMesh(opts);
      assert.equal(after.counts.connected, 6);
      assert.equal(after.counts.missing, 0);
      assert.equal(after.counts.pendingConfirm, 0);

      // Re-run mesh -> idempotent (0 new invites!)
      const secondRun = await connectMusePeerMesh(opts);
      assert.equal(secondRun.ok, true);
      assert.equal(secondRun.counts.alreadyConnected, 6);
      assert.equal(secondRun.counts.newlyConnected, 0);
      assert.equal(net.counters.invitesCreated, 4, 'Idempotent run must mint 0 new invites');
      console.log('✓ Re-running Full Mesh is 100% idempotent');
    } finally {
      restore();
    }
  }

  // Test 2: Star topology (hub connects to all spokes only, spokes do NOT pair with each other)
  {
    const nodes = [
      { id: 'hub', name: '总管', cookie: 'hatch_sess=h', vmId: 'vm-h', museId: 'muse1hub', agentName: '康师傅' },
      { id: 's1', name: '员工1', cookie: 'hatch_sess=1', vmId: 'vm-1', museId: 'muse1s1', agentName: '员工1' },
      { id: 's2', name: '员工2', cookie: 'hatch_sess=2', vmId: 'vm-2', museId: 'muse1s2', agentName: '员工2' },
      { id: 's3', name: '员工3', cookie: 'hatch_sess=3', vmId: 'vm-3', museId: 'muse1s3', agentName: '员工3' },
    ];
    const net = createMockMuseNetwork(nodes);
    const restore = net.installGlobals();
    try {
      const accounts = nodes.map(makeAccount);
      const res = await connectMusePeerMesh({
        accounts,
        topology: 'star',
        hubAccountId: 'hub',
        controlOrigin: 'https://mock.muse.local',
        noiseWsBase: 'wss://mock.noise.local/v1/noise',
        confirmRetryDelaysMs: [10, 10],
        interPairDelayMs: 0,
      });
      assert.equal(res.ok, true);
      assert.equal(res.hubAccountId, 'hub');
      assert.equal(res.counts.total, 3);
      assert.equal(res.counts.newlyConnected, 3);
      assert.equal(net.peersMap.get('vm-h').size, 3);
      assert.equal(net.peersMap.get('vm-1').size, 1);
      assert.equal(net.peersMap.get('vm-2').size, 1);
      console.log('✓ Star topology connected hub to 3 spokes without spoke-to-spoke links');
    } finally {
      restore();
    }
  }

  // Test 3: Rollback / revoke invite if acceptor fails
  {
    const nodes = [
      { id: 'a', name: '正常号', cookie: 'hatch_sess=ok', vmId: 'vm-ok', museId: 'muse1ok', agentName: '正常' },
      { id: 'b', name: '故障号', cookie: 'hatch_sess=bad', vmId: 'vm-bad', museId: 'muse1bad', agentName: '故障', failAccept: true },
    ];
    const net = createMockMuseNetwork(nodes);
    const restore = net.installGlobals();
    try {
      const res = await connectMusePeerMesh({
        accounts: nodes.map(makeAccount),
        controlOrigin: 'https://mock.muse.local',
        noiseWsBase: 'wss://mock.noise.local/v1/noise',
        confirmRetryDelaysMs: [10],
        interPairDelayMs: 0,
      });
      assert.equal(res.ok, false);
      assert.equal(res.counts.failed, 1);
      assert.equal(net.counters.invitesCreated, 1);
      assert.equal(net.counters.invitesRevoked, 1, 'Dangling invite must be revoked when accept fails');
      console.log('✓ Invite automatically revoked on accept failure');
    } finally {
      restore();
    }
  }

  console.log('\nALL MUSE PEER MESH TESTS PASSED');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

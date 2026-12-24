import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const cwd = process.cwd(),
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tynk-approval-'));
const stop = [];
try {
  fs.mkdirSync(path.join(dir, 'server'));
  process.chdir(path.join(dir, 'server'));
  process.env.TYNK_DATA_DIR = path.join(dir, 'data');
  const { upsertMuseCloudAccount, updateMuseCloudAccountStatus, listEnabledMuseCloudAccounts } =
    await import('../server/dist/muse-cloud/store.js');
  const { approvalView, approvalAction, watchApprovals } =
    await import('../server/dist/muse-cloud/approvals.js');
  upsertMuseCloudAccount({ name: 'test', cookieInput: 'session=test1' });
  const [account] = listEnabledMuseCloudAccounts();
  const key = approvalView('a').accounts[0].key;
  const host = 'docs.example.org';
  const trust = { op: 'trust', account: key, host };
  await assert.rejects(approvalAction('a', { ...trust, host: '*.example.org' }));
  await approvalAction('a', trust);
  const posts = [];
  const pending = [];
  const conn = {
    async requestStream(req, onChunk) {
      assert.equal(req.service, 'sentinel');
      let result = { pending_approvals: pending };
      if (req.verb === 'POST') {
        const id = req.path.split('/')[2];
        assert.equal(req.path, '/approvals/' + id + '/decide');
        assert.deepEqual(JSON.parse(new TextDecoder().decode(req.body)), {
          decision: id.startsWith('reject') ? 'deny' : 'allow_once',
        });
        posts.push(id);
        if (id === 'lost') throw Error('offline');
        result = {
          approval: {
            approval_id: id,
            status: id.startsWith('reject') ? 'denied' : 'approved',
            decision: id.startsWith('reject') ? 'deny' : 'allow_once',
          },
        };
        pending.splice(
          pending.findIndex((i) => i.approval_id === id),
          1,
        );
      }
      onChunk(Buffer.from(JSON.stringify({ ok: true, result })));
      return { status: 200 };
    },
  };
  for (const room of ['a', 'b'])
    stop.push(watchApprovals(conn, { room, member: 'Alice', seat: 'alice', account }, room));
  const item = (id, network = {}, room = 'a') => ({
    approval_id: id,
    requested_at_ms: Date.now(),
    scope: { session_scope_id: room },
    status: 'pending',
    decision_options: [{ kind: 'allow_once' }, { kind: 'deny' }],
    payload: {
      type: 'network',
      network_payload: {
        host,
        method: 'GET',
        scheme: 'https',
        path: '/read',
        port: 443,
        ...network,
      },
    },
  });
  pending.push(
    item('good'),
    item('other', {}, 'b'),
    item('unrelated', {}, 'c'),
    item('post', { method: 'POST' }),
    item('sub', { host: 'other.' + host }),
    item('upload', { path: '/upload' }),
    item('checkout', { path: '/checkout' }),
    item('secret', { payload_preview: 'secret' }),
    { ...item('old'), requested_at_ms: 1 },
    { ...item('bad'), decision_options: ['deny'] },
    item('manual', { host: 'other.example.org' }),
    item('lost'),
  );
  await delay(1900);
  assert.deepEqual(posts, ['good', 'lost']);
  assert.equal(approvalView('a').logs[0].status, 'unknown');
  assert.equal(approvalView('b').pending.length, 1);
  const id = approvalView('b').pending[0].id;
  await assert.rejects(approvalAction('a', { op: 'once', id }));
  pending.find((i) => i.approval_id === 'other').payload.network_payload.path = '/changed';
  await assert.rejects(approvalAction('b', { op: 'once', id }));
  await delay(10200);
  assert.deepEqual(posts, ['good', 'lost']);
  const v = approvalView('a');
  assert.equal(v.pending.filter((x) => x.eligible).length, 2);
  assert.ok(!JSON.stringify(v).includes('secret'));
  await approvalAction('a', {
    op: 'once',
    id: v.pending.find((i) => i.host === 'other.example.org').id,
  });
  assert.deepEqual(posts, ['good', 'lost', 'manual']);
  await approvalAction('a', { op: 'global', mode: 'manual' });
  assert.equal(approvalView('b').global, 'manual');
  await approvalAction('a', { op: 'member', seat: 'alice', mode: 'managed' });
  assert.equal(approvalView('b').overrides.length, 0);
  const remember = v.pending.find((i) => i.host === 'other.' + host);
  await approvalAction('a', { op: 'remember', id: remember.id });
  assert.equal(approvalView('a').personal[0].seat, 'alice');
  stop.push(watchApprovals(conn, { room: 'a', member: 'Bob', seat: 'bob', account }, 'bob'));
  const sameHost = { host: 'other.' + host };
  pending.push(
    item('repeat', sameHost),
    item('second', sameHost, 'bob'),
    item('reject', {}, 'bob'),
  );
  await delay(3900);
  assert.equal(posts.at(-1), 'repeat');
  const bob = approvalView('a').pending.filter((i) => i.seat === 'bob');
  assert.equal(bob.length, 2);
  assert.equal(bob[0].mode, 'manual');
  await assert.rejects(approvalAction('a', { op: 'remember', id: bob[0].id }));
  await approvalAction('a', { op: 'deny', id: bob.find((i) => i.host === host).id });
  assert.equal(approvalView('a').logs[0].status, 'deny');
  await approvalAction('a', { op: 'forget', host: sameHost.host, account: key, seat: 'alice' });
  assert.equal(approvalView('a').personal.length, 0);
  await approvalAction('a', { op: 'member', seat: 'alice', mode: 'inherit' });
  assert.equal(approvalView('a').overrides.length, 0);
  console.log(
    'PASS global manual, managed override, deny, per-seat trust, revocation and inheritance',
  );
  await approvalAction('a', { ...trust, op: 'remove' });
  assert.equal(approvalView('a').rules.length, 0);
  console.log(
    'PASS Muse Sentinel account, session, exact site, risky requests, manual approval, changed request, lost response and revocation',
  );

  // Verify cross-session (Muse mobile / web / all chats) sync & zero-click safe reads
  await approvalAction('a', { op: 'global', mode: 'managed' });
  await approvalAction('a', { op: 'all_sessions', enabled: true });
  assert.equal(approvalView('a').allSessions, true);
  await approvalAction('a', { op: 'trust', account: key, host: 'mobile.example.org' });
  stop.push(
    watchApprovals(
      conn,
      { room: '*', member: 'test', seat: 'global', account },
      '*',
      undefined,
      { allSessions: true, lookbackMs: 60_000 },
    ),
  );
  const beforeMobile = posts.length;
  pending.push(
    {
      ...item('mobile-trusted', { host: 'mobile.example.org' }, 'muse-ios-main-chat'),
      requested_at_ms: Date.now() - 8000,
    },
    item('global-site', { host: 'trust.example.org' }, 'muse-ios-main-chat'),
    item('mobile-untrusted', { host: 'fresh-site.example.org' }, 'muse-ios-main-chat'),
  );
  await delay(2100);
  assert.deepEqual(posts.slice(beforeMobile), ['mobile-trusted']);
  const mobilePending = approvalView('a').pending.find((i) => i.host === 'fresh-site.example.org');
  assert.ok(mobilePending && mobilePending.room === '*');

  const site=approvalView('a').pending.find(i=>i.host==='trust.example.org');
  assert.equal(site.canRemember,true);
  await approvalAction('a',{op:'remember',id:site.id});
  assert.ok(approvalView('b').rules.some(r=>r.host===site.host && r.room==='*'));
  assert.equal(posts.filter(id=>id==='global-site').length,1);

  // Enable zero-click auto safe reads across all conversations; risky requests must stay blocked
  await approvalAction('a', { op: 'auto_safe_reads', enabled: true });
  assert.equal(approvalView('a').autoSafeReads, true);
  const beforeZeroClick = posts.length;
  pending.push(
    item('mobile-any-safe', { host: 'brand-new.example.org' }, 'muse-ios-chat-2'),
    item('mobile-unsafe-post', { host: 'brand-new.example.org', method: 'POST' }, 'muse-ios-chat-2'),
    item('mobile-unsafe-pay', { host: 'brand-new.example.org', path: '/checkout' }, 'muse-ios-chat-2'),
  );
  await delay(4000);
  const decided = posts.slice(beforeZeroClick).sort();
  assert.ok(decided.includes('mobile-any-safe'));
  assert.ok(decided.includes('mobile-untrusted'));
  assert.ok(decided.includes('unrelated'));
  assert.equal(new Set(posts).size, posts.length, 'must never double-approve any request');
  assert.ok(!posts.includes('mobile-unsafe-post'));
  assert.ok(!posts.includes('mobile-unsafe-pay'));
  assert.ok(!posts.includes('post'));
  assert.ok(!posts.includes('upload'));
  assert.ok(!posts.includes('checkout'));
  assert.ok(!posts.includes('secret'));

  const upload = id => ({
    ...item(id, {}, 'mobile-upload'),
    is_exclusive:true,
    payload:{type:'connector',connector_payload:{
      method:'files.upload',host:'remote_storage',scheme:'connector',port:0,
      payload_preview:'1: report.pdf (128 B)'}},
  });
  const changed=upload('changed-files');
  pending.push({...upload('files'),requested_at_ms:Date.now()-600_000},upload('reject-files'),changed,
    {...upload('too-old'),requested_at_ms:Date.now()-3600_000},
    {...item('past-read',{},'mobile-upload'),requested_at_ms:Date.now()-600_000},
    {...upload('external'),decision_options:[{kind:'allow_once',opens_url:true}]});
  await delay(3900);
  const files=approvalView('a').pending.filter(i=>i.uploadPreview);
  assert.equal(files.length,3);
  assert.ok(!posts.includes('past-read'));
  assert.ok(files.every(i=>i.eligible && i.canDeny && i.uploadPreview.includes('report.pdf')));
  assert.ok(!posts.includes('files'));
  await assert.rejects(approvalAction('a',{op:'remember',id:files[0].id}));
  changed.payload.connector_payload.payload_preview='2: other.pdf';
  await assert.rejects(approvalAction('a',{op:'once',id:files[2].id}));
  await approvalAction('a',{op:'once',id:files[0].id});
  await approvalAction('a',{op:'deny',id:files[1].id});
  await assert.rejects(approvalAction('a',{op:'once',id:files[0].id}));
  assert.deepEqual(posts.slice(-2),['files','reject-files']);
  assert.ok(!JSON.stringify(approvalView('a').logs).includes('report.pdf'));
  console.log('PASS manual-only file upload, reject, stale file list, no trust or auto approval');

  const peer = (id,extra={})=>{
    const request=upload(id);
    Object.assign(request.payload.connector_payload,{
      host:'peer_file_receipt',method:'peer.receive_files',
      payload_preview:'来自: Alice\n\u2068report.pdf\u2069 · \u2068\u206812\u2069 KB\u2069',...extra
    });
    return {...request,requested_at_ms:Date.now()-600_000};
  };
  const changedPeer=peer('changed-peer');
  pending.push(peer('peer'),peer('reject-peer'),changedPeer,
    peer('wrong-host',{host:'remote_storage'}),peer('send',{method:'peer.send_files'}),
    peer('unsafe',{payload_preview:'test\u202eexe.pdf'}));
  await delay(3900);
  const receipts=approvalView('a').pending.filter(i=>i.receivePreview);
  assert.equal(receipts.length,3);
  assert.ok(receipts.every(i=>i.canDeny && i.eligible && i.receivePreview==='来自: Alice\nreport.pdf · 12 KB'));
  assert.ok(!posts.includes('peer'));
  assert.ok(receipts.every(i=>!i.canRemember));
  await assert.rejects(approvalAction('a',{op:'remember',id:receipts[0].id}),/manual_only/);
  changedPeer.payload.connector_payload.payload_preview='another file';
  await assert.rejects(approvalAction('a',{op:'once',id:receipts[2].id}));
  await approvalAction('a',{op:'once',id:receipts[0].id});
  await approvalAction('a',{op:'deny',id:receipts[1].id});
  assert.deepEqual(posts.slice(-2),['peer','reject-peer']);
  console.log('PASS peer file receipt, manual only, formatted preview, changed request, accept and deny');

  const intake=(id,from='Alice')=>({...peer(id,{
    path:'/peer.receive_files?target=00000000-0000-0000-0000-000000000001',
    policy_subject:'connector.peer_file_receipt.peer.receive_files',
    payload_preview:'发件人: '+from+'\n\nexample.pdf',
  }),requested_at_ms:Date.now()});
  pending.push(intake('first-peer'),{...item('exclusive',{},'mobile-read'),is_exclusive:true});
  await delay(4000);
  assert.ok(posts.includes('exclusive'));
  const ask=approvalView('a').pending.find(i=>i.canTrustPeer);
  assert.ok(ask && !posts.includes('first-peer'));
  await approvalAction('a',{op:'trust_peer',id:ask.id});
  pending.push(intake('known-peer'),intake('unknown-peer','Bob'));
  await delay(4000);
  assert.ok(posts.includes('known-peer')&&!posts.includes('unknown-peer'));
  await approvalAction('a',{op:'forget_peers',account:key});
  pending.push(intake('after-revoke'));
  await delay(4000);
  assert.ok(!posts.includes('after-revoke'));
  console.log('PASS exclusive read, peer auto-receive, unknown sender and revocation');

  await assert.rejects(approvalAction('a',{op:'auto_receive',accounts:['unknown']}));
  await approvalAction('a',{op:'auto_receive',accounts:[key]});
  assert.deepEqual(approvalView('a').autoReceiveAccounts,[key]);
  pending.push(intake('new-source','New sender'),upload('stay-manual'));
  await delay(4000);
  assert.ok(posts.includes('new-source') && !posts.includes('stay-manual'));
  assert.ok(!posts.includes('after-revoke') && !posts.includes('unknown-peer'));
  await approvalAction('a',{op:'auto_receive',accounts:[]});
  pending.push(intake('disabled-receive','New sender'));
  await delay(4000);
  assert.ok(!posts.includes('disabled-receive'));
  console.log('PASS all senders, account scope, no retroactive approvals, uploads manual and disable');

  await assert.rejects(approvalAction('a',{op:'auto_all',accounts:['unknown']}));
  await delay(10);
  await approvalAction('a',{op:'auto_all',accounts:[key]});
  assert.deepEqual(approvalView('a').autoAllAccounts,[key]);
  pending.push(upload('auto-upload'),intake('auto-peer','New sender'),item('auto-write',{method:'POST'}),
    {...item('jump'),decision_options:[{kind:'allow_once',opens_url:true}]},
    {...item('expired'),request_expires_at_ms:Date.now()-1},
    {...item('no-once'),decision_options:['deny']});
  await delay(4200);
  for (const id of ['auto-upload','auto-peer','auto-write'])
    assert.equal(posts.filter(x=>x===id).length,1,id);
  for (const id of ['jump','expired','no-once','stay-manual']) assert.ok(!posts.includes(id),id);
  await approvalAction('a',{op:'auto_all',accounts:[]});
  pending.push(upload('revoked-all'));
  await delay(4000);
  assert.ok(!posts.includes('revoked-all'));
  await approvalAction('a',{op:'auto_all',accounts:[key]});
  console.log('PASS all one-time approvals, upload, POST, receipt, redirect, expiry, revocation');

  // Newly added Muse accounts should automatically inherit auto_all & auto_receive, and reflect renames
  await approvalAction('a',{op:'auto_receive',accounts:[key]});
  const added = upsertMuseCloudAccount({ name: 'Muse 1', cookieInput: 'session=test2' });
  const addedStored = listEnabledMuseCloudAccounts().find((a) => a.id === added.id);
  assert.ok(addedStored);
  const addedKey = approvalView('a').accounts.find((a) => a.name === 'Muse 1')?.key;
  assert.ok(addedKey && addedKey !== key);
  assert.ok(approvalView('a').autoAllAccounts.includes(addedKey), 'new account auto-included in autoAll');
  assert.ok(approvalView('a').autoReceiveAccounts.includes(addedKey), 'new account auto-included in autoReceive');
  const pending2 = [];
  const posts2 = [];
  const conn2 = {
    async requestStream(req, onChunk) {
      let result = { pending_approvals: pending2 };
      if (req.verb === 'POST') {
        const id = req.path.split('/')[2];
        posts2.push(id);
        result = {
          approval: { approval_id: id, status: 'approved', decision: 'allow_once' },
        };
        pending2.splice(pending2.findIndex((i) => i.approval_id === id), 1);
      }
      onChunk(Buffer.from(JSON.stringify({ ok: true, result })));
      return { status: 200 };
    },
  };
  stop.push(
    watchApprovals(
      conn2,
      { room: '*', member: 'Muse 1', seat: 'global', account: addedStored },
      '*',
      undefined,
      { allSessions: true, lookbackMs: 60_000 },
    ),
  );
  updateMuseCloudAccountStatus(added.id, { name: '康3' });
  pending2.push({
    approval_id: 'new-acc-browser',
    requested_at_ms: Date.now(),
    scope: { session_scope_id: 'muse-ios-new' },
    status: 'pending',
    decision_options: [{ kind: 'allow_once' }, { kind: 'deny' }],
    payload: {
      type: 'connector',
      connector_payload: {
        host: 'signed_in_browser',
        method: 'browser.start_signed_in_task',
        scheme: 'connector',
        port: 0,
      },
    },
  });
  await delay(2200);
  assert.deepEqual(posts2, ['new-acc-browser']);
  assert.equal(approvalView('a').logs[0].member, '康3');
  console.log('PASS newly added account auto-joins autoAll/autoReceive and reflects renamed member name');

  // Disabling all_sessions automatically disables autoSafeReads too
  await approvalAction('a', { op: 'all_sessions', enabled: false });
  assert.equal(approvalView('a').allSessions, false);
  assert.deepEqual(approvalView('a').autoAllAccounts,[]);
  assert.equal(approvalView('a').autoSafeReads, false);
  console.log(
    'PASS Muse all-sessions mobile sync, dedup, zero-click safe reads and risky request guard',
  );
} finally {
  stop.forEach((f) => f());
  process.chdir(cwd);
  fs.rmSync(dir, { recursive: true, force: true });
}

// F04 Regression & Verification Suite:
// Injects ENOSPC via storage.beforeCommitHook across all write entrypoints:
// updateRoom (incl. child acceptedRevision), createRoom, reorderRooms, registerAgent, updateAgent,
// removeAgent, createTask, updateTask, writeArtifact, addResource, addMapNode, setCurrentMapNode,
// updateMapEdge, teamAction.
// Verifies memory snapshot, SQLite DB, commitSeq, and event count are 100% unchanged after failure,
// and that a subsequent unrelated successful write + restart NEVER surfaces any failed phantom change!
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { register } from 'tsx/esm/api';

const unregister = register();
const dir = mkdtempSync(join(tmpdir(), 'tynk-f04-atomic-'));
const dataDir = join(dir, 'data');

try {
  const { WorkspaceStore } = await import('../server/src/store.ts');
  const store = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });

  try {
    // Seed baseline entities to test updates & multi-object operations
    const seat = store.registerAgent({ roomId: 'room-main', name: 'Codex', clientType: 'codex', role: 'OrigRole' });
    const room2 = store.createRoom({ name: 'SecondRoom' });
    const child = store.threadAction('room-main', { op: 'create', name: 'ChildRoom', kind: 'thread', members: ['Codex'] });
    store.updateRoom(child.roomId, { acceptedRevision: 'rev-keep-1' });
    const task = store.createTask({ roomId: 'room-main', title: 'OrigTask', createdBy: 'Human' });
    const art = store.writeArtifact({ roomId: 'room-main', title: 'Spec.md', content: 'v1', author: 'Human' });
    const res = store.addResource({ roomId: 'room-main', name: 'r1.md', content: 'body1' });
    const n1 = store.addMapNode({ roomId: 'room-main', type: 'branch', summary: 'RootNode', createdBy: 'Human' });
    const n2 = store.addMapNode({ roomId: 'room-main', type: 'branch', summary: 'LeafNode', parentId: n1.node.id, createdBy: 'Human' });
    store.teamAction('room-main', { op: 'goal', text: 'Original goal' });

    const snapBefore = JSON.stringify(store.getSnapshot());
    const metaBefore = store.getSyncMeta('owner');
    const eventsBefore = store.listSyncEventsAfter('owner', 0, 5000).events.length;

    const failWrite = (label, fn) => {
      store.getStorage().beforeCommitHook = () => {
        throw new Error('ENOSPC: simulated disk full');
      };
      try {
        assert.throws(fn, /ENOSPC/, `${label} must throw ENOSPC`);
      } finally {
        store.getStorage().beforeCommitHook = undefined;
      }
      assert.equal(JSON.stringify(store.getSnapshot()), snapBefore, `${label}: memory snapshot mutated on failed commit!`);
      assert.equal(store.getSyncMeta('owner').commitSeq, metaBefore.commitSeq, `${label}: commitSeq changed on failed commit!`);
      assert.equal(
        store.listSyncEventsAfter('owner', 0, 5000).events.length,
        eventsBefore,
        `${label}: sync_events count changed on failed commit!`,
      );
    };

    failWrite('updateRoom(name + workspacePath clearing child acceptedRevision)', () =>
      store.updateRoom('room-main', { name: 'PHANTOM', workspacePath: '/phantom/root' }),
    );
    failWrite('createRoom', () => store.createRoom({ name: 'PhantomRoom' }));
    failWrite('reorderRooms', () => store.reorderRooms([room2.id, 'room-main']));
    failWrite('registerAgent(new)', () => store.registerAgent({ roomId: 'room-main', name: 'PhantomAgent' }));
    failWrite('registerAgent(existing)', () =>
      store.registerAgent({ roomId: 'room-main', name: 'Codex', role: 'PhantomRole' }),
    );
    failWrite('updateAgent', () => store.updateAgent(seat.id, { role: 'PhantomRole', muted: true }));
    failWrite('removeAgent', () => store.removeAgent(seat.id, true));
    failWrite('createTask', () => store.createTask({ roomId: 'room-main', title: 'PhantomTask', createdBy: 'Human' }));
    failWrite('updateTask', () => store.updateTask(task.id, { title: 'PhantomTaskTitle', status: 'in_progress' }));
    failWrite('writeArtifact(update)', () =>
      store.writeArtifact({ roomId: 'room-main', title: 'Spec.md', content: 'phantom-v2', author: 'Human' }),
    );
    failWrite('writeArtifact(new)', () =>
      store.writeArtifact({ roomId: 'room-main', title: 'PhantomArt.md', content: 'x', author: 'Human' }),
    );
    failWrite('addResource', () => store.addResource({ roomId: 'room-main', name: 'phantom.md', content: 'x' }));
    failWrite('addMapNode', () =>
      store.addMapNode({ roomId: 'room-main', type: 'branch', summary: 'PhantomNode', createdBy: 'Human' }),
    );
    failWrite('setCurrentMapNode', () => store.setCurrentMapNode('room-main', n1.node.id));
    failWrite('updateMapEdge', () => store.updateMapEdge(n2.edge.id, 'abandoned'));
    failWrite('teamAction', () => store.teamAction('room-main', { op: 'goal', text: 'Phantom team goal' }));

    // Verify child acceptedRevision is still intact!
    assert.equal(store.getRoom(child.roomId).acceptedRevision, 'rev-keep-1');

    // Now perform an UNRELATED successful write and restart -> none of the failed PHANTOM changes may appear!
    store.sendMessage({ roomId: 'room-main', senderName: 'Human', senderType: 'human', content: 'unrelated-ok' });
    store.close();
  } finally {
    store.getStorage().beforeCommitHook = undefined;
  }

  const reopened = new WorkspaceStore({ dataDir, storageEngine: 'sqlite' });
  try {
    const dump = JSON.stringify(reopened.getSnapshot());
    assert.doesNotMatch(dump, /PHANTOM|PhantomRoom|PhantomAgent|PhantomRole|PhantomTask|PhantomArt|PhantomNode|Phantom team goal|phantom-v2/);
    assert.match(dump, /unrelated-ok/);
    console.log('PASS  F04 zero phantom memory/DB state across all 16 write paths on ENOSPC + clean restart');
  } finally {
    reopened.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
  unregister();
}

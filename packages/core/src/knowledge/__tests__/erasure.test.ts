import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { KnowledgeUnsupportedCapabilityError } from '../../storage/domains/knowledge/base';
import {
  KnowledgeWithdrawalLedger,
  tenantRows,
  withdrawalResolver,
} from '../../storage/domains/knowledge/withdrawal-ledger';
import { InMemoryStore } from '../../storage/mock';
import type { PurgeEvent, PurgeHost } from '@mastra/core/knowledge';

const provenance = { author: 'host' };
describe('closed erasure gates', () => {
  it('exposes the erasure coordinator on the Knowledge entry point', async () => {
    expect((await import('@mastra/core/knowledge')).Erasure).toBeTypeOf('function');
  });
  let store: KnowledgeStorage;
  beforeEach(async () => {
    const raw = (await new InMemoryStore().getStore('knowledge'))!;
    await raw.init();
    await raw.withdrawals!.init();
    await raw.importers!.init();
    store = raw;
  });
  async function seed(resolve?: PurgeHost['resolve'], beforeDelete?: () => Promise<void>) {
    await store.transaction(tx => tx.withdrawals!.inTransaction(tx, resolve).provision('tenant'));
    const { scope } = await store.materializeScope({
      address: 'org:demo',
      declaration: 'org:$id',
      name: 'demo',
      provenance,
    });
    const keep = await store.createPage({ parentId: scope.id, name: 'keep', provenance });
    const page = await store.createPage({ parentId: scope.id, name: 'forget', body: 'secret body', provenance });
    await beforeDelete?.();
    const note = await store.addNote({
      pageId: page.id,
      text: 'secret note',
      mentions: [keep.id],
      stampScopeIds: [scope.id],
      provenance,
    });
    await store.replacePageBodyLinks({ pageId: keep.id, links: [{ ref: 'forget', toPageId: page.id, count: 1 }] });
    await store.sequences!.markSequence({ pageId: page.id, orderBy: 'position' });
    await store.sequences!.upsertItem({
      sequenceId: page.id,
      externalId: 'private-key',
      body: 'secret item',
      writtenBy: 'host',
      resolvedSchema: null,
    });
    const deleted = await store.deletePage({ id: page.id, expectedVersion: page.version, deletedBy: 'host' });
    const history: PurgeEvent[] = [];
    const parts = new Set(['part']);
    const keys = generateKeyPairSync('ed25519');
    const group = {
      id: 'group',
      root: page.id,
      complete: true,
      pages: [{ id: page.id, version: deleted.version }],
      aliases: [{ kind: 'page' as const, id: 'former' }],
      revision: '1',
    };
    const host: PurgeHost = {
      store,
      resolve,
      namespaceId: 'tenant',
      instance: 'instance',
      org: 'org',
      keyId: 'one',
      ...keys,
      identityKey: randomBytes(32),
      history: async () => structuredClone(history),
      append: async (previous, event) => {
        if ((history.at(-1)?.signature ?? '') !== previous) throw Error('conflict');
        history.push(structuredClone(event));
      },
      authorize: async actor => actor === 'admin',
      held: async () => false,
      capture: async () => group,
      invalidate: async tx => {
        if (
          !(await tx.commitIndexRecords({
            namespace: 'restore',
            changes: [
              {
                key: 'group',
                expected: (await tx.readIndexRecords({ namespace: 'restore', keys: ['group'] }))[0]!.version,
                value: null,
              },
            ],
          }))
        )
          throw Error('missing group');
      },
      parts: async () => [...parts],
      erasePart: async id => {
        parts.delete(id);
      },
      manifests: [],
    };
    await store.commitIndexRecords({
      namespace: 'restore',
      changes: [{ key: 'group', expected: null, value: 'secret restore' }],
    });
    const { Erasure } = await import('@mastra/core/knowledge');
    const open = () => new Erasure(host);
    const refs = [
      { kind: 'page' as const, id: page.id },
      { kind: 'note' as const, id: note.id },
      { kind: 'item' as const, id: page.id, externalId: 'private-key' },
      { kind: 'page' as const, id: 'former' },
    ];
    return { open, host, group, page, keep, note, parts, history, refs };
  }
  const withdraw = (id: string) =>
    store.transaction(tx => tx.withdrawals!.mark({ groupId: id, entities: [{ kind: 'page', id }], sources: [] }));
  it('accepts a fresh preview after completed withdrawals but not the stale approval', async () => {
    const { open, group, keep } = await seed();
    const stale = await open().preview('admin', group.id);
    await withdraw(keep.id);
    await withdraw('another');
    await expect(open().accept('admin', stale)).rejects.toThrow();
    const job = await open().accept('admin', await open().preview('admin', group.id));
    expect((await open().resume(job)).stamp).toEqual({
      namespaceId: 'tenant',
      generation: '3',
      withdrawalWatermark: '2',
    });
  });
  it('keeps completed erasure evidence valid across withdrawals but refuses an unexplained generation gap', async () => {
    const { open, group, refs, keep } = await seed();
    const job = await open().accept('admin', await open().preview('admin', group.id));
    const receipt = await open().resume(job);
    await withdraw(keep.id);
    await open().verifyReceipt(receipt);
    expect(await open().readEvidence(refs)).toEqual(refs.map(() => 'purged'));
    await store.transaction(tx => tenantRows.get(tx.withdrawals!)!.append('generation', 'log', '3'));
    await withdraw('another');
    await expect(open().verifyReceipt(receipt)).rejects.toThrow();
  });
  it('verifies an earlier receipt through pinned resolver rotations and withdrawals', async () => {
    const resolver = async (keyVersion: string) =>
      withdrawalResolver(await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), {
        tenant: 'tenant',
        provider: 'notes',
        namespace: 'demo',
        keyVersion,
      });
    const first = await resolver('1');
    const second = await resolver('2');
    const third = await resolver('3');
    const { open, group, host, keep } = await seed(first);
    const job = await open().accept('admin', await open().preview('admin', group.id));
    const receipt = await open().resume(job);
    const rotate = async (next: typeof first) =>
      store.transaction(async tx => {
        const ledger = tx.withdrawals!.inTransaction(tx, host.resolve);
        await ledger.rotateResolver(await ledger.readStamp(), next, []);
      });
    await rotate(second);
    await expect(open().verifyReceipt(receipt)).rejects.toThrow();
    host.resolve = second;
    await open().verifyReceipt(receipt);
    await store.transaction(tx =>
      tx
        .withdrawals!.inTransaction(tx, second)
        .mark({ groupId: 'other', entities: [{ kind: 'page', id: keep.id }], sources: [] }),
    );
    await rotate(third);
    host.resolve = third;
    await open().verifyReceipt(receipt);
  });
  it('refuses a withdrawal-only ledger before accepting an erasure decision', async () => {
    const { open, host, group, history, parts } = await seed();
    const transaction = store.transaction.bind(store);
    host.store = new Proxy(store, {
      get(target, key) {
        if (key !== 'transaction') return Reflect.get(target, key, target);
        return (run: (tx: KnowledgeStorage) => Promise<unknown>) =>
          transaction(async tx => {
            const rows = tenantRows.get(tx.withdrawals!)!;
            const legacy = new KnowledgeWithdrawalLedger({ ...rows, erasure: undefined });
            return run(
              new Proxy(tx, {
                get(current, property) {
                  if (property === 'withdrawals') return legacy;
                  const value = Reflect.get(current, property, current);
                  return typeof value === 'function' ? value.bind(current) : value;
                },
              }),
            );
          });
      },
    });
    await expect(open().preview('admin', group.id)).rejects.toThrow(KnowledgeUnsupportedCapabilityError);
    expect(history).toEqual([]);
    expect(parts.size).toBe(1);
  });
  it.each(['accepted', 'applied'] as const)(
    'resumes once after a crash at %s without opening restore or release',
    async boundary => {
      const { open, group, history, parts, page, note, keep, refs } = await seed();
      const preview = await open().preview('admin', group.id);
      const job = await open().accept('admin', preview);
      if (boundary === 'applied') await open().apply(job);
      await expect(open().accept('admin', preview)).rejects.toThrow();
      await expect(open().assertRestorable(refs)).rejects.toThrow();
      await expect(open().archiveEvidence(refs)).resolves.toEqual(refs.map(() => 'unknown'));
      await open().apply(job);
      await open().apply(job);
      expect(await store.readIndexRecords({ namespace: 'restore', keys: ['group'] })).toHaveLength(0);
      await expect(open().assertRestorable([{ kind: 'page', id: keep.id }])).rejects.toThrow();
      const receipt = await open().resume(job);
      expect(await open().resume(job)).toEqual(receipt);
      await open().verifyReceipt(receipt);
      expect(JSON.stringify(receipt)).not.toContain(page.id);
      await expect(open().verifyReceipt({ ...receipt, sequence: 55 })).rejects.toThrow();
      await store.transaction(async tx => {
        expect(await open().archiveGate(tx, receipt.stamp, refs)).toEqual(refs.map(() => 'unknown'));
        await expect(open().checkIncoming(tx, receipt.stamp, refs)).rejects.toThrow();
        await expect(tx.withdrawals!.check(refs)).rejects.toThrow();
      });
      expect(history.map(e => e.state)).toEqual(['accepted', 'acknowledged', 'active_erased']);
      expect(receipt.stamp).toEqual({ namespaceId: 'tenant', generation: '1', withdrawalWatermark: '0' });
      expect(JSON.stringify(history)).not.toMatch(/secret|private-key|admin/);
      expect(parts.size).toBe(0);
      expect(await store.getPage({ id: page.id, read: 'all' })).toBeNull();
      expect(await store.getNote({ id: note.id, read: 'all', includeDeleted: true })).toBeNull();
      expect(await store.listPageBodyLinkSources({ toPageIds: [page.id] })).toEqual([]);
      expect((await store.listPageActivity({ read: 'all' })).events.some(e => e.pageId === page.id)).toBe(false);
      expect(await store.getPage({ id: keep.id, read: 'all' })).not.toBeNull();
      await expect(open().assertRestorable([refs[3]!])).rejects.toThrow();
      expect(await open().readEvidence([...refs, refs[0]!, { kind: 'page', id: keep.id }])).toEqual([
        'purged',
        'purged',
        'purged',
        'purged',
        'purged',
        'clear',
      ]);
      history[0]!.signature = 'bad';
      await expect(open().readEvidence(refs)).rejects.toThrow();
    },
  );
  it('refuses unapproved, stale or held groups before erasing anything', async () => {
    const { open, host, group, history } = await seed();
    await expect(open().preview('agent', group.id)).rejects.toThrow();
    const preview = await open().preview('admin', group.id);
    await expect(open().accept('other', preview)).rejects.toThrow();
    group.revision = '2';
    await expect(open().accept('admin', preview)).rejects.toThrow();
    group.revision = '1';
    host.held = async () => true;
    await expect(open().accept('admin', preview)).rejects.toThrow();
    expect(history).toEqual([]);
  });
  it('retains vector cleanup debt after false acknowledgement and verifies absence on restart', async () => {
    const { MemoryVector, conceptEmbedder } = await import('./semantic-fixtures');
    const { Knowledge, createPurgeManifest } = await import('@mastra/core/knowledge');
    const { MastraCompositeStore } = await import('@mastra/core/storage');
    const vector = new MemoryVector();
    const { host, open, refs, keep, page } = await seed(undefined, async () => {
      const storage = new MastraCompositeStore({ id: 'tenant', domains: { knowledge: store } });
      const knowledge = new Knowledge({
        scopes: {},
        storage,
        vector,
        embedder: conceptEmbedder({ calls: 0, fail: false }),
      });
      await knowledge.reembed();
    });
    expect(vector.sources()).toEqual([`page:${keep.id}`, `page:${page.id}`].sort());
    const manifest = createPurgeManifest(store, vector);
    expect(Object.keys(manifest).sort()).toEqual(['namespace', 'queueErasure', 'store', 'verifyErasure']);
    host.manifests.push(manifest);
    const remove = vector.deleteVectors.bind(vector);
    vector.deleteVectors = async () => {};
    const job = await open().accept('admin', await open().preview('admin', 'group'));
    await expect(open().resume(job)).rejects.toThrow();
    expect(vector.sources()).toEqual([`page:${keep.id}`, `page:${page.id}`].sort());
    await expect(open().assertRestorable(refs)).rejects.toThrow();
    vector.deleteVectors = remove;
    expect((await open().resume(job)).state).toBe('active_erased');
    expect(vector.sources()).toEqual([`page:${keep.id}`]);
  });
  it('keeps the gate closed until late staged parts disappear', async () => {
    const { open, host, parts, refs } = await seed();
    const job = await open().accept('admin', await open().preview('admin', 'group'));
    host.erasePart = async () => {};
    await expect(open().resume(job)).rejects.toThrow();
    await expect(open().assertRestorable(refs)).rejects.toThrow();
    parts.clear();
    expect((await open().resume(job)).state).toBe('active_erased');
  });
});

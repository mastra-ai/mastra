import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { MastraCompositeStore } from '../../storage';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { withWithdrawalChecks, withdrawalResolver } from '../../storage/domains/knowledge/withdrawal';
import { Knowledge, verifyKnowledgeArchive } from '../index';
import type { KnowledgeArchiveOptions, KnowledgeArchiveIdentity } from '../index';

const provenance = { author: 'host' };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
function openKnowledge(storage: MastraCompositeStore) {
  return new Knowledge({
    storage,
    scopes: { 'org:$id': { access: [{ principal: 'self', role: 'owner' }], exclusive: true } },
  });
}

export function checkedKnowledge(storage: MastraCompositeStore, domain: KnowledgeStorage) {
  return openKnowledge(
    new Proxy(storage, {
      get(target, key) {
        if (key === 'getStore')
          return async (name: string) => {
            expect(name).toBe('knowledge');
            return domain;
          };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
  );
}

export async function archiveFixture(storage: MastraCompositeStore) {
  const ordinary = openKnowledge(storage);
  const raw = await ordinary.getStorage();
  const namespaceId = randomUUID();
  await raw.withdrawals!.init();
  const resolve = withdrawalResolver(
    await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    { tenant: namespaceId, provider: 'notes', namespace: 'fixture', keyVersion: '1' },
  );
  const store = await withWithdrawalChecks(raw, resolve);
  await store.transaction(tx => tx.withdrawals!.provision(namespaceId));
  const { scope } = await store.materializeScope({
    address: 'org:one',
    declaration: 'org:$id',
    name: 'One',
    provenance,
  });
  const page = await store.createPage({ parentId: scope.id, name: 'Data', key: 'data', body: 'Evidence', provenance });
  const note = await store.addNote({
    pageId: page.id,
    text: 'Note',
    mentions: [],
    stampScopeIds: [scope.id],
    provenance,
  });
  await raw.addPinAudience({ pageId: page.id, audience: ['org:one'], createdBy: 'host' });
  await store.sequences!.markSequence({ pageId: page.id });
  for (const externalId of ['live', 'withdrawn'])
    await store.sequences!.upsertItem({
      sequenceId: page.id,
      externalId,
      occurredAt: new Date(0),
      writtenBy: 'host',
      body: externalId,
      links: [{ url: 'https://example.org' }],
      properties: { edition: 'One', digest: 'abc' },
      resolvedSchema: null,
    });
  await store.transaction(async tx =>
    tx.withdrawals!.mark({
      groupId: 'removed',
      entities: [{ kind: 'item', id: page.id, externalId: 'withdrawn' }],
      sources: [],
    }),
  );
  const stamp = await store.transaction(tx => tx.withdrawals!.readStamp());
  const identity: KnowledgeArchiveIdentity = {
    sourceNamespace: namespaceId,
    generation: stamp.generation,
    withdrawalWatermark: stamp.withdrawalWatermark,
    configRevision: '1',
    policyRevision: '2',
  };
  const parts = new Map<number, Buffer>();
  const writes: number[] = [];
  let published = false;
  // Synthetic exclusive host: no other writers, every origin is known to this fixture.
  const options: KnowledgeArchiveOptions = {
    keyId: 'test-v1',
    privateKey,
    authority: {
      async acquire() {
        return { identity: { ...identity }, async assertHeld() {}, async release() {} };
      },
      async authorize() {
        return true;
      },
      async current() {
        return { ...identity };
      },
      async lineage(entities) {
        return entities.map(({ version, ...entity }) => ({
          entity,
          version,
          namespaceId: stamp.namespaceId,
          complete: true,
          keyCoverage: true,
          dependenciesComplete: true,
          purge: 'clear' as const,
        }));
      },
      async inspect() {
        return 'clear';
      },
    },
    sink: {
      async put(_id, ordinal, bytes) {
        writes.push(ordinal);
        const prior = parts.get(ordinal);
        if (prior && !prior.equals(bytes)) throw Error('collision');
        parts.set(ordinal, Buffer.from(bytes));
      },
      async checkpoint() {},
      async invalidate() {
        parts.clear();
      },
      async publish(expected) {
        if (expected.generation !== identity.generation) throw Error('stale');
        published = true;
      },
    },
  };
  const trust = {
    keyId: 'test-v1',
    publicKey,
    identity: { ...identity },
    read: async (ordinal: number) => parts.get(ordinal)!,
  };
  return {
    raw,
    ordinary,
    resolve,
    knowledge: checkedKnowledge(storage, store),
    store,
    options,
    identity,
    trust,
    parts,
    writes,
    published: () => published,
    scope,
    page,
    note,
  };
}

export async function verifyPersistedCapture(
  storage: MastraCompositeStore,
  reopen: () => Promise<MastraCompositeStore>,
) {
  const f = await archiveFixture(storage);
  const seq = f.raw.sequences!;
  const { items } = await seq.listItems({ sequenceId: f.page.id, read: 'all', limit: 10 });
  const item = items.find(i => i.externalId === 'live')!;
  const other = await f.store.createPage({ parentId: f.scope.id, name: 'Other', key: 'other', provenance });
  const forward = { ref: `org:one#data@${item.id}`, toPageId: f.page.id, toItemId: item.id, count: 2 };
  const back = { ref: 'org:one#other', toPageId: other.id, count: 1 };
  await f.raw.replacePageBodyLinks({ pageId: other.id, links: [forward] });
  await seq.replaceItemLinks({ sequenceId: f.page.id, itemId: item.id, bodyLinks: [back] });

  const retired = await f.store.createPage({ parentId: f.scope.id, name: 'Retired', provenance });
  await f.store.deletePage({ id: retired.id, expectedVersion: retired.version, deletedBy: 'host' });
  await expect(
    f.store.transaction(async tx => {
      await tx.withdrawals!.mark({ groupId: 'rollback', entities: [{ kind: 'page', id: other.id }], sources: [] });
      throw Error('rollback marker');
    }),
  ).rejects.toThrow('rollback marker');

  let invoked = false;
  await expect(
    f.store.archiveSnapshot(
      async () => {
        invoked = true;
      },
      { deadlineAt: Date.now() + 10000 },
    ),
  ).rejects.toThrow();
  expect(invoked).toBe(false);
  await f.store.transaction(async tx => {
    await expect(checkedKnowledge(storage, tx).captureArchive(f.options)).rejects.toThrow();
  });
  const initial = await f.knowledge.captureArchive(f.options);
  await initial.abort();
  const reopened = await reopen();
  const raw = await openKnowledge(reopened).getStorage();
  const checked = await withWithdrawalChecks(raw, f.resolve);
  f.options.requireChecked = true;
  const knowledge = checkedKnowledge(reopened, checked);
  await expect(openKnowledge(reopened).captureArchive(f.options)).rejects.toThrow();
  for (const callbacks of [f.options.authority, f.options.sink]) {
    for (const [key, callback] of Object.entries(callbacks)) {
      Object.defineProperty(callbacks, key, {
        value: (...args: unknown[]) => {
          for (const arg of args) if (arg && typeof arg === 'object') expect(arg).not.toHaveProperty('transaction');
          return Reflect.apply(callback, callbacks, args);
        },
      });
    }
  }
  const put = f.options.sink.put;
  f.options.sink.put = async (...args) => {
    await put(...args);
    if (f.writes.length === 1) throw Error('lost acknowledgement');
  };
  const snapshot = await knowledge.captureArchive(f.options);
  await expect(snapshot.resume()).rejects.toThrow('lost acknowledgement');
  expect(f.published()).toBe(false);
  // A later live edit must not change bytes retried from this capture.
  const later = await raw.createPage({ parentId: f.scope.id, name: 'After capture', provenance });
  const receipt = await snapshot.resume();
  expect(f.writes).toEqual([0, 0]);
  expect(f.published()).toBe(true);
  const manifest = await verifyKnowledgeArchive(receipt, f.trust);
  expect(manifest.omissions).toEqual({ deleted: 1, withdrawn: 1, dependent: 0 });
  expect(manifest.counts).toMatchObject({ page: 2, item: 1, edge: 2 });
  const text = Buffer.concat([...f.parts.values()]).toString();
  expect(text).not.toContain(later.id);
  expect(text).not.toContain('withdrawn');
  expect(await raw.getPage({ id: later.id, read: 'all' })).toMatchObject({ id: later.id });
  const edges = text
    .trimEnd()
    .split('\n')
    .map(line => JSON.parse(line))
    .filter(row => row.kind === 'edge');

  expect(edges).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        key: ['page', other.id, 'body', 'item', f.page.id, item.id, '0'],
        data: expect.objectContaining(forward),
      }),
      expect.objectContaining({
        key: ['item', f.page.id, item.id, 'body', 'page', other.id, '0'],
        data: expect.objectContaining(back),
      }),
    ]),
  );

  await raw.dangerouslyReset();
  expect(await raw.getPage({ id: f.page.id, read: 'all' })).toBeNull();
  expect(await checked.transaction(tx => tx.withdrawals!.readStamp())).toMatchObject({
    namespaceId: f.identity.sourceNamespace,
    withdrawalWatermark: f.identity.withdrawalWatermark,
  });
  await expect(verifyKnowledgeArchive(receipt, f.trust)).resolves.toEqual(manifest);
}

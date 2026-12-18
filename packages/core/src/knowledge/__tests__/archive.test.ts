import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it, onTestFinished } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import type { Ref } from '../archive/evidence';
import { Knowledge, verifyKnowledgeArchive } from '../index';
import type { KnowledgeArchiveOptions, KnowledgeArchiveIdentity } from '../index';

const provenance = { author: 'host' };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
async function fixture() {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    storage,
    scopes: { 'org:$id': { access: [{ principal: 'self', role: 'owner' }], exclusive: true } },
  });
  const store = await knowledge.getStorage();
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
  await store.addPinAudience({ pageId: page.id, audience: ['org:one'], createdBy: 'host' });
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
  const identity: KnowledgeArchiveIdentity = {
    sourceNamespace: randomUUID(),
    generation: '9',
    withdrawalWatermark: '8',
    configRevision: '1',
    policyRevision: '2',
  };
  await store.withdrawals!.init();
  await store.transaction(async tx =>
    tx.withdrawals!.mark({
      groupId: 'removed',
      entities: [{ kind: 'item', id: page.id, externalId: 'withdrawn' }],
      sources: [],
    }),
  );
  // Only the stage-two reads are synthetic. Stage-one markers come from the actual adapter.
  const proto = Object.getPrototypeOf(store.withdrawals!);
  const stamp = {
    namespaceId: identity.sourceNamespace,
    generation: identity.generation,
    withdrawalWatermark: identity.withdrawalWatermark,
  };
  const reader = {
    async readStamp() {
      return stamp;
    },
    async assertCurrent(value: typeof stamp) {
      expect(value).toEqual(stamp);
    },
    async readReceipts({ refs }: { refs: Ref[] }) {
      return refs.map(ref => ({ state: 'live', receipt: { ...ref, origin: 'native', sources: [], derivedFrom: [] } }));
    },
  };
  const previous = Object.getOwnPropertyDescriptors(proto);
  Object.assign(proto, reader);
  onTestFinished(() => {
    for (const name of Object.keys(reader)) {
      if (previous[name]) Object.defineProperty(proto, name, previous[name]!);
      else Reflect.deleteProperty(proto, name);
    }
  });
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
      async lineage(_tx, entities) {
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
    proto,
    knowledge,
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

describe('portable Knowledge snapshot', () => {
  it('exports the eligible graph and authenticates exact bytes independently', async () => {
    const f = await fixture();
    const receipt = await f.knowledge.exportArchive(f.options);
    const manifest = await verifyKnowledgeArchive(receipt, f.trust);
    expect(manifest.counts).toMatchObject({ declaration: 1, scope: 1, page: 1, note: 1, pin: 1, sequence: 1, item: 1 });
    const text = Buffer.concat([...f.parts.values()]).toString();
    expect(text).toContain('"digest":"abc"');
    expect(text).toContain('https://example.org');
    expect(text).toContain(f.note.id);
    expect(text).not.toContain('withdrawn');
    expect(f.published()).toBe(true);
    await expect(
      verifyKnowledgeArchive({ ...receipt, manifest: Buffer.concat([receipt.manifest, Buffer.from(' ')]) }, f.trust),
    ).rejects.toThrow();
    await expect(
      verifyKnowledgeArchive(receipt, { ...f.trust, publicKey: generateKeyPairSync('ed25519').publicKey }),
    ).rejects.toThrow();
    await expect(
      verifyKnowledgeArchive(receipt, { ...f.trust, identity: { ...f.identity, generation: '10' } }),
    ).rejects.toThrow();
    f.parts.set(0, Buffer.from('modified'));
    await expect(verifyKnowledgeArchive(receipt, f.trust)).rejects.toThrow();
  });
  it.each(['absent', 'unknown', 'legacy', 'suspect', 'secret'] as const)(
    'blocks %s evidence before staging',
    async reason => {
      const f = await fixture();
      const a = f.options.authority;
      if (reason === 'absent') Reflect.deleteProperty(f.proto, 'readStamp');
      if (reason === 'unknown') f.proto.readReceipts = async () => [];
      if (reason === 'legacy') a.lineage = async () => [];
      if (reason === 'suspect') a.inspect = async () => 'suspect';
      if (reason === 'secret')
        await f.store.createPage({
          parentId: f.scope.id,
          name: 'Unsafe',
          body: 'Authorization: Bearer synthetic-secret',
          provenance,
        });
      await expect(f.knowledge.exportArchive(f.options)).rejects.toThrow(/archive/i);
      expect(f.parts.size).toBe(0);
      expect(f.published()).toBe(false);
    },
  );
  it('retries a lost chunk acknowledgement against the same immutable capture', async () => {
    const f = await fixture();
    await f.store.createPage({ parentId: f.scope.id, name: 'Large', body: 'é'.repeat(2200000), provenance });
    const put = f.options.sink.put;
    let lost = true;
    f.options.sink.put = async (...args) => {
      await put(...args);
      if (lost && args[1] === 2) {
        lost = false;
        throw Error('offline');
      }
    };
    const snapshot = await f.knowledge.captureArchive(f.options);
    await expect(snapshot.resume()).rejects.toThrow('offline');
    expect(f.published()).toBe(false);
    await f.store.createPage({ parentId: f.scope.id, name: 'Later', provenance });
    const receipt = await snapshot.resume();
    const m = await verifyKnowledgeArchive(receipt, f.trust);
    expect(m.counts.page).toBe(2);
    expect(m.parts.filter(p => p.encoding === 'bin')).toHaveLength(2);
    expect(f.writes.filter(i => i === 2)).toHaveLength(2);
  });
  it('binds durable checkpoints to the source, policy, snapshot and complete record', async () => {
    const f = await fixture();
    const checkpoints: unknown[] = [];
    f.options.sink.checkpoint = async cp => {
      checkpoints.push(cp);
    };
    const receipt = await f.knowledge.exportArchive(f.options);
    const manifest = await verifyKnowledgeArchive(receipt, f.trust);
    expect(checkpoints.at(-1)).toMatchObject({
      identity: f.identity,
      archiveId: manifest.archiveId,
      snapshotId: manifest.snapshotId,
      format: 'mastra.knowledge',
      major: 1,
      minor: 0,
      last: { kind: 'pin', key: [expect.any(String)] },
      ordinal: 0,
      sha256: manifest.parts[0]!.sha256,
      manifestDigest: expect.any(String),
    });
  });
  it.each(['deleted', 'withdrawn'])('counts notes and items hidden by a %s parent once', async reason => {
    const f = await fixture();
    const p = await f.store.createPage({ parentId: f.scope.id, name: 'Excluded', provenance });
    await f.store.addNote({ pageId: p.id, text: 'Hidden note', mentions: [], stampScopeIds: [f.scope.id], provenance });
    await f.store.sequences!.markSequence({ pageId: p.id });
    await f.store.sequences!.upsertItem({
      sequenceId: p.id,
      externalId: 'hidden',
      occurredAt: new Date(0),
      writtenBy: 'host',
      body: 'Hidden item',
      resolvedSchema: null,
    });
    if (reason === 'deleted') await f.store.deletePage({ id: p.id, expectedVersion: p.version, deletedBy: 'host' });
    else
      await f.store.transaction(tx =>
        tx.withdrawals!.mark({ groupId: 'hidden', entities: [{ kind: 'page', id: p.id }], sources: [] }),
      );
    const m = await verifyKnowledgeArchive(await f.knowledge.exportArchive(f.options), f.trust);
    expect(m.omissions).toMatchObject({
      deleted: reason === 'deleted' ? 1 : 0,
      withdrawn: reason === 'withdrawn' ? 2 : 1,
      dependent: 2,
    });
    expect(m.counts).toMatchObject({ note: 1, item: 1 });
    expect(Buffer.concat([...f.parts.values()]).toString()).not.toContain('Hidden');
  });
  it('counts deleted records that ordinary page lists omit', async () => {
    const f = await fixture();
    const p = await f.store.createPage({ parentId: f.scope.id, name: 'Retired', body: 'Excluded text', provenance });
    await f.store.deletePage({ id: p.id, expectedVersion: p.version, deletedBy: 'host' });
    const m = await verifyKnowledgeArchive(await f.knowledge.exportArchive(f.options), f.trust);
    expect(m.omissions).toMatchObject({ deleted: 1, withdrawn: 1 });
    expect(Buffer.concat([...f.parts.values()]).toString()).not.toContain('Excluded text');
  });
  it('checks authorization before reads and refuses a lost publication fence', async () => {
    const f = await fixture();
    let permitted = false;
    f.options.authority.authorize = async () => permitted;
    await expect(f.knowledge.captureArchive(f.options)).rejects.toThrow();
    expect(f.parts.size).toBe(0);
    permitted = true;
    const capture = await f.knowledge.captureArchive(f.options);
    f.options.sink.checkpoint = async () => {
      permitted = false;
    };
    await expect(capture.resume()).rejects.toThrow();
    expect(f.parts.size).toBe(0);
    expect(f.published()).toBe(false);
  });
  it.each(['missing-version', 'retired-key', 'unknown-purge', 'withdrawn-dependency'])(
    'refuses incomplete %s evidence',
    async reason => {
      const f = await fixture();
      const lineage = f.options.authority.lineage;
      f.options.authority.lineage = async (tx, entities, stamp) =>
        (await lineage(tx, entities, stamp)).map(receipt => ({
          ...receipt,
          ...(reason === 'missing-version'
            ? { version: Number.NaN }
            : reason === 'retired-key'
              ? { keyCoverage: false }
              : reason === 'unknown-purge'
                ? { purge: 'unknown' as const }
                : { dependenciesComplete: false }),
        }));
      await expect(f.knowledge.exportArchive(f.options)).rejects.toThrow();
      expect(f.parts.size).toBe(0);
    },
  );
  it('preserves both raw page and item references without adding aggregate edges', async () => {
    const f = await fixture();
    const seq = f.store.sequences!;
    const { items } = await seq.listItems({ sequenceId: f.page.id, read: 'all', limit: 10 });
    const item = items.find(i => i.externalId === 'live')!;
    const other = await f.store.createPage({ parentId: f.scope.id, name: 'Other', key: 'other', provenance });
    const forward = { ref: `org:one#data@${item.id}`, toPageId: f.page.id, toItemId: item.id, count: 2 };
    const back = { ref: 'org:one#other', toPageId: other.id, count: 1 };
    await f.store.replacePageBodyLinks({ pageId: other.id, links: [forward] });
    await seq.replaceItemLinks({ sequenceId: f.page.id, itemId: item.id, bodyLinks: [back] });
    const receipt = await f.knowledge.exportArchive(f.options);
    const manifest = await verifyKnowledgeArchive(receipt, f.trust);
    const edges = Buffer.concat([...f.parts.values()])
      .toString()
      .trimEnd()
      .split('\n')
      .map(line => JSON.parse(line))
      .filter(row => row.kind === 'edge');
    expect(manifest.counts.edge).toBe(2);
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
  });
  it('invalidates unpublished parts on a subsequent withdrawal', async () => {
    const f = await fixture();
    f.options.sink.checkpoint = async () => {
      f.identity.generation = '10';
    };
    await expect(f.knowledge.exportArchive(f.options)).rejects.toThrow();
    expect(f.writes.length).toBeGreaterThan(0);
    expect(f.parts.size).toBe(0);
    expect(f.published()).toBe(false);
  });
});

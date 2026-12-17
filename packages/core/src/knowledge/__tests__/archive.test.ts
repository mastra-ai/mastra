import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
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
  const parts = new Map<number, Buffer>();
  const writes: number[] = [];
  let published = false;
  // Synthetic exclusive host: no other writers, every origin is known to this fixture.
  const options: KnowledgeArchiveOptions = {
    keyId: 'test-v1',
    privateKey,
    authority: {
      async withFence(_store, read) {
        return read({ ...identity });
      },
      async current() {
        return { ...identity };
      },
      async ledger(_tx, entities) {
        return entities.map(entity =>
          entity.kind === 'item' && entity.externalId === 'withdrawn' ? 'withdrawn' : 'live',
        );
      },
      async lineage(_tx, entities) {
        return entities.map(() => ({ origin: 'local', complete: true, state: 'live' }));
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
  return { knowledge, store, options, identity, trust, parts, writes, published: () => published, scope, page, note };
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
      if (reason === 'absent') delete a.ledger;
      if (reason === 'unknown') a.ledger = async () => [];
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
  it('invalidates unpublished parts on a subsequent withdrawal', async () => {
    const f = await fixture();
    f.options.sink.checkpoint = async () => {
      f.identity.generation = '10';
    };
    await expect(f.knowledge.exportArchive(f.options)).rejects.toThrow();
    expect(f.published()).toBe(false);
  });
});

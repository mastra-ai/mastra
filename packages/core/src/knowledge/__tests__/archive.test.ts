import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage/mock';
import { Knowledge, verifyKnowledgeArchive } from '../index';
import { archiveFixture, verifyPersistedCapture } from './archive-fixtures';

const provenance = { author: 'host' };
const fixture = () => archiveFixture(new InMemoryStore());

describe('portable Knowledge snapshot', () => {
  it('refuses unregistered access to a guarded store even when its raw snapshot is available', async () => {
    const f = await fixture();
    await expect(f.ordinary.captureArchive(f.options)).rejects.toThrow();
    expect(f.parts.size).toBe(0);
  });
  it('keeps ordinary unguarded capture separate from required checked capture', async () => {
    const f = await fixture();
    const ordinary = new Knowledge({ storage: new InMemoryStore(), scopes: {} });
    const raw = await ordinary.getStorage();
    await raw.withdrawals!.init();
    await raw.transaction(tx => tx.withdrawals!.provision(f.identity.sourceNamespace));
    const stamp = await raw.transaction(tx => tx.withdrawals!.readStamp());
    f.identity.generation = stamp.generation;
    f.identity.withdrawalWatermark = stamp.withdrawalWatermark;
    const checkedOnly = { ...f.options, requireChecked: true };
    await expect(ordinary.captureArchive(checkedOnly)).rejects.toThrow();
    const snapshot = await ordinary.captureArchive(f.options);
    await snapshot.abort();
  });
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
      if (reason === 'absent') f.identity.sourceNamespace = randomUUID();
      if (reason === 'unknown') await f.raw.createPage({ parentId: f.scope.id, name: 'Untracked', provenance });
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
    const stamp = await f.store.transaction(tx => tx.withdrawals!.readStamp());
    for (const identity of [f.identity, f.trust.identity]) {
      identity.generation = stamp.generation;
      identity.withdrawalWatermark = stamp.withdrawalWatermark;
    }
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
      f.options.authority.lineage = async (entities, stamp) =>
        (await lineage(entities, stamp)).map(receipt => ({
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
  it('preserves signed references and exclusions across retry and reset', async () => {
    const storage = new InMemoryStore();
    await verifyPersistedCapture(storage, async () => storage);
  });
  it('invalidates unpublished parts on a subsequent withdrawal', async () => {
    const f = await fixture();
    f.options.sink.checkpoint = async () => {
      await f.store.transaction(tx =>
        tx.withdrawals!.mark({ groupId: 'later', entities: [{ kind: 'page', id: f.page.id }], sources: [] }),
      );
    };
    await expect(f.knowledge.exportArchive(f.options)).rejects.toThrow();
    expect(f.writes.length).toBeGreaterThan(0);
    expect(f.parts.size).toBe(0);
    expect(f.published()).toBe(false);
  });
});

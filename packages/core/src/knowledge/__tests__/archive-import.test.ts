import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { withWithdrawalChecks } from '../../storage/domains/knowledge/withdrawal';
import { InMemoryStore } from '../../storage/mock';
import { Knowledge, importKnowledgeArchive } from '../index';
import type {
  KnowledgeArchiveOptions,
  KnowledgeArchiveIdentity,
  KnowledgeImportOptions,
  KnowledgeArchiveSidecar,
} from '../index';
import { checkedKnowledge } from './archive-fixtures';

const provenance = { author: 'host' };
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
function backend() {
  const storage = new InMemoryStore();
  return storage;
}
async function fixture({ depth = 0, ref = 'one' } = {}) {
  const storage = backend();
  const knowledge = new Knowledge({
    storage,
    scopes: { 'org:$id': { access: [{ principal: 'self', role: 'owner' }], exclusive: true } },
  });
  const raw = await knowledge.getStorage();
  const namespaceId = randomUUID();
  await raw.withdrawals!.init();
  await raw.transaction(tx => tx.withdrawals!.provision(namespaceId));
  const store = await withWithdrawalChecks(raw, () => {
    throw Error('No imported sources in this fixture');
  });
  const { scope } = await store.materializeScope({
    address: 'org:one',
    declaration: 'org:$id',
    name: 'One',
    provenance,
  });
  let parentId = scope.id;
  for (let i = 0; i < depth; i++) {
    parentId = (await store.createPage({ parentId, name: `Level ${i}`, key: `level-${i}`, provenance })).id;
  }
  const page = await store.createPage({ parentId: scope.id, name: 'Data', key: 'data', body: 'Evidence', provenance });
  await store.addNote({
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
      bodyLinks: [{ ref, toPageId: scope.id, count: 2 }],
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
  const child = await store.createPage({ parentId: page.id, name: 'Child', key: 'child', provenance });
  const projection = (await raw.sequences!.listItems({ sequenceId: page.id, limit: 10, read: 'all' })).items.find(
    i => i.pageId === child.id,
  )!;
  await raw.transaction(async tx =>
    tx.withdrawals!.inTransaction(tx).record(
      {
        namespaceId,
        entity: { kind: 'item', id: page.id, externalId: projection.externalId },
        version: projection.version,
      },
      [page, child].map(p => ({ namespaceId, entity: { kind: 'page', id: p.id }, version: p.version })),
    ),
  );
  let sidecar: KnowledgeArchiveSidecar | undefined;
  const stamp = await raw.transaction(tx => tx.withdrawals!.readStamp());
  const identity: KnowledgeArchiveIdentity = {
    sourceNamespace: namespaceId,
    generation: stamp.generation,
    withdrawalWatermark: stamp.withdrawalWatermark,
    configRevision: '1',
    policyRevision: '2',
  };
  const parts = new Map<number, Buffer>();
  const writes: number[] = [];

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
      async publish(expected, _receipt, evidence) {
        if (expected.generation !== identity.generation) throw Error('stale');
        sidecar = evidence;
      },
    },
  };
  const trust = {
    keyId: 'test-v1',
    publicKey,
    identity: { ...identity },
    read: async (ordinal: number) => parts.get(ordinal)!,
  };
  const receipt = await checkedKnowledge(storage, store).exportArchive({ ...options, requireChecked: true });
  const target = await new Knowledge({ storage: backend(), scopes: {} }).getStorage();
  const targetId = randomUUID();
  await target.withdrawals!.init();
  await target.transaction(tx => tx.withdrawals!.provision(targetId));
  await target.archiveStage!.init();
  const witness = { incarnation: randomUUID(), revision: '0', history: 'genesis' };
  const input: KnowledgeImportOptions = {
    receipt,
    trust,
    source: raw,
    target,
    targetId,
    partCount: parts.size,
    authority: options.authority,
    config: { scopes: { 'org:$id': { access: [{ principal: 'self', role: 'owner' }], exclusive: true } }, schemas: {} },
    limits: { depth: 10, refs: 1000, refLength: 512, rows: 5000, bytes: 1000000, propertyBytes: 16000, pinDepth: 3 },
    coordinator: {
      async withFence(run) {
        return run({ async assertHeld() {}, epoch: '1' });
      },
      async lookup() {
        return sidecar;
      },
      async current() {
        return 'clear';
      },
      async checkIncoming({ binding, refs }) {
        return {
          state: 'never_present',
          binding,
          ...witness,
          mapping: '1',
          associations: refs.map((_, i) => ['synthetic-' + i]),
        };
      },
    },
  };
  const read = () => target.transaction(tx => tx.archiveStage!.read(targetId));
  return { input, read, projection, page, scope, parts, witness, sidecar };
}

describe('private archive import', () => {
  it('previews extended archives only when both destination and caller support them', async () => {
    const { input, read } = await fixture({ depth: 11, ref: 'x'.repeat(513) });
    input.limits.depth = 100;
    input.limits.refLength = 8192;
    expect(input.target.knowledgeLimits).toEqual({ pageDepth: 100, linkRefLength: 8192 });
    expect(await importKnowledgeArchive(input)).toMatchObject({ status: 'preview' });
    const mismatches = expect.arrayContaining([
      expect.objectContaining({ code: 'depth', required: 11, allowed: 10 }),
      expect.objectContaining({ code: 'refLength', required: 513, allowed: 512 }),
    ]);
    const narrow = { ...input.limits, depth: 10, refLength: 512 };
    expect(await importKnowledgeArchive({ ...input, limits: narrow })).toMatchObject({
      code: 'limits_mismatch',
      mismatches,
    });
    // Older destinations do not advertise extended limits.
    Object.defineProperty(input.target, 'knowledgeLimits', { value: undefined });
    expect(await importKnowledgeArchive(input)).toMatchObject({ code: 'limits_mismatch', mismatches });
    expect(await read()).toEqual([]);
  });

  it('resumes exact rows, properties, link counts and independent child IDs without activating', async () => {
    const { input, read, projection } = await fixture();
    const preview = await importKnowledgeArchive(input);
    expect(preview.status).toBe('preview');
    expect(await read()).toEqual([]);
    const approved = { ...input, approval: preview.digest, batchSize: 2 };
    const first = await importKnowledgeArchive(approved);
    expect(first).toMatchObject({ status: 'pending', staged: 2, imported: 0 });
    const done = await importKnowledgeArchive({ ...approved, batchSize: 100 });
    expect(done).toMatchObject({
      status: 'staged',
      reusedStage: 2,
      projections: 1,
      imported: 0,
      pending: 0,
      skipped: 1,
    });
    const records = await read();
    const text = records.join('');
    expect(text).toContain(projection.id);
    expect(text).toContain('"digest":"abc"');
    expect(text).toContain('"count":2');
    expect(text).not.toContain('"body":"withdrawn"');
    expect(await importKnowledgeArchive(approved)).toMatchObject({ status: 'staged', staged: 0 });
    expect(await read()).toEqual(records);
    expect((await input.target.listPages({ read: 'all' })).pages).toHaveLength(0);
  });
  it('resumes a checkpoint after fence rotation only with fresh approval', async () => {
    const { input, read } = await fixture();
    const first = await importKnowledgeArchive(input);
    const batch = await importKnowledgeArchive({ ...input, approval: first.digest, batchSize: 2 });
    expect(batch).toMatchObject({ status: 'pending', staged: 2 });
    const checkpoint = await read();
    input.coordinator.withFence = async run => run({ async assertHeld() {}, epoch: '2' });
    const next = await importKnowledgeArchive(input);
    expect(next).toMatchObject({ status: 'preview', reusedStage: 2 });
    expect(next.digest).not.toBe(first.digest);
    expect(await importKnowledgeArchive({ ...input, approval: first.digest })).toMatchObject({
      status: 'refused',
      code: 'stale_preview',
      imported: 0,
    });
    expect(await read()).toEqual(checkpoint);
    expect(await importKnowledgeArchive({ ...input, approval: next.digest })).toMatchObject({
      status: 'staged',
      reusedStage: 2,
      staged: batch.pending,
      imported: 0,
      pending: 0,
    });
    expect((await read()).slice(0, 2)).toEqual(checkpoint);
  });
  it('keeps stage, journal and independent witness through clears and schema reset', async () => {
    const { input, read, witness } = await fixture();
    const { digest } = await importKnowledgeArchive(input);
    await importKnowledgeArchive({ ...input, approval: digest });
    const before = await read();
    expect(before.length).toBeGreaterThan(1);
    const prior = structuredClone(witness);
    await input.target.dangerouslyClearAll();
    expect(await read()).toEqual(before);
    await input.target.dangerouslyReset();
    expect(await read()).toEqual(before);
    expect(witness).toEqual(prior);
  });
  it.each([
    'signature',
    'checksum',
    'catalog',
    'projection',
    'history',
    'limits',
    'schema',
    'target',
    'source',
  ] as const)('refuses %s before journal writes', async reason => {
    const { input, read, parts, page, sidecar } = await fixture();
    const { digest } = await importKnowledgeArchive(input);
    expect(digest).toBeTruthy();
    switch (reason) {
      case 'signature':
        input.receipt.signature.signature = 'a'.repeat(86);
        break;
      case 'checksum':
        parts.get(parts.size - 1)!.fill(0, 0, 1);
        break;
      case 'projection':
        sidecar!.projections[0]!.id = randomUUID();
        break;
      case 'catalog':
        input.coordinator.lookup = async () => undefined;
        break;
      case 'history':
        input.coordinator.checkIncoming = async () => undefined;
        break;
      case 'limits':
        input.limits.depth = 1;
        break;
      case 'schema':
        input.config.scopes = {};
        break;
      default:
        await input[reason].transaction(tx =>
          tx.withdrawals!.mark({ groupId: 'late', entities: [{ kind: 'page', id: page.id }], sources: [] }),
        );
    }
    const result = await importKnowledgeArchive({ ...input, approval: digest });
    expect(result).toMatchObject({ status: 'refused', imported: 0 });
    expect(result.code).toBeTruthy();
    if (reason === 'limits')
      expect(result.mismatches).toContainEqual(expect.objectContaining({ code: 'depth', required: 2, allowed: 1 }));
    if (reason === 'schema') expect(result.code).toBe('schema_mismatch');
    if (reason === 'target') expect(result.code).toBe('withdrawn');
    expect(await read()).toEqual([]);
  });
});

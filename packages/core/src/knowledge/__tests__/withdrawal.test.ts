import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { knowledgeImporterFlushDigest } from '../importers/host';
import { createLocalKnowledgeImporterHost } from '../importers/local-host';
import { applyKnowledgeImportFlush } from '../importers/sink';
import type { KnowledgeImporterOp } from '../importers/types';
import { KnowledgeScopeRuntime } from '../scope-runtime';

const provenance = { author: 'agent:test' };
const denied = { name: 'KnowledgeWithdrawnError' };
const source = (id: string, item?: string) => JSON.stringify(['synthetic', id, item]);

// Run this contract with a fresh store. Provisioning is deliberately separate from page init.
describe('withdrawal transactions', () => {
  let store: KnowledgeStorage;
  let sibling: KnowledgeStorage;
  let pageId: string;
  let scopeId: string;
  beforeEach(async () => {
    const raw = (await new InMemoryStore().getStore('knowledge'))!;
    sibling = raw;
    await raw.init();
    expect(raw.withdrawals).toBeDefined();
    const { withWithdrawalChecks } = await import('../../storage/domains/knowledge/withdrawal');
    await expect(withWithdrawalChecks(raw, source)).rejects.toMatchObject({
      name: 'KnowledgeUnsupportedCapabilityError',
    });
    await raw.withdrawals!.init();
    await raw.withdrawals!.init();
    store = await withWithdrawalChecks(raw, source);
    await store.importers!.init();
    const { scope } = await store.materializeScope({
      address: 'org:acme',
      declaration: 'org:$orgId',
      name: 'Acme',
      provenance,
    });
    scopeId = scope.id;
    pageId = (await store.createPage({ parentId: scopeId, key: 'docs', name: 'Docs', provenance })).id;
  });
  it.each(['declaration', 'item'])('checks a source-only marker at the direct sequence sink: %s', async mode => {
    const { applyKnowledgeImportSequenceOps } = await import('../importers/sequence-sink');
    await store.transaction(async tx => {
      const declaration = mode === 'declaration';
      await tx.withdrawals!.mark({
        groupId: 'g',
        entities: [],
        sources: [source('seq', declaration ? undefined : 'i')],
      });
      await expect(
        applyKnowledgeImportSequenceOps({
          storage: tx,
          importers: tx.importers!,
          bindingId: 'new-binding',
          importer: 'notes',
          writtenBy: 'importer:new-binding',
          schema: async () => null,
          declarations: declaration ? [{ sourceId: 'seq', title: 'Timeline', sequence: { orderBy: 'position' } }] : [],
          ops: declaration
            ? []
            : [{ op: 'sequenceItem', sequence: 'seq', sequenceItem: { externalId: 'i', body: 'text' } }],
        }),
      ).rejects.toMatchObject(denied);
    });
  });
  it('refuses maintenance, pin and schema writes before delegation', async () => {
    const unsupported = { name: 'KnowledgeUnsupportedCapabilityError' };
    const blocked = [
      () => store.addPinAudience({ pageId, audience: [scopeId], createdBy: provenance.author }),
      () => store.removePinAudience({ pageId, audience: [scopeId], removedBy: provenance.author }),
      () => store.saveImporterSchemas({ importer: 'notes', propertySchemas: {} }),
      () => store.sequences!.saveImporterSchemas({ importer: 'notes', plan: () => ({}) }),
      () => store.commitIndexRecords({ namespace: 'docs', changes: [{ key: 'x', expected: null, value: 'text' }] }),
      () => store.dangerouslyReset(),
      () => store.dangerouslyClearAll(),
    ];
    for (const write of blocked) await expect(write()).rejects.toMatchObject(unsupported);
    const rebase = Reflect.get(store, 'rebaseActivityFeed');
    if (rebase) await expect(rebase()).rejects.toMatchObject(unsupported);
  });
  it('binds a group to exactly one canonical membership', async () => {
    const mark = (sources: string[]) =>
      store.transaction(tx => tx.withdrawals!.mark({ groupId: 'g', entities: [], sources }));
    await mark(['a', 'b']);
    await mark(['b', 'a', 'a']);
    await expect(mark(['c'])).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    await store.transaction(tx => tx.withdrawals!.check([], ['c']));
  });
  it('refuses unguarded siblings and propagates checks through transparent wrappers', async () => {
    const { checkImportSources, withWithdrawalChecks } = await import('../../storage/domains/knowledge/withdrawal');
    const unsupported = { name: 'KnowledgeUnsupportedCapabilityError' };
    await expect(
      withWithdrawalChecks(
        new Proxy(sibling, {
          get(t, k) {
            return k === 'withdrawals' ? undefined : Reflect.get(t, k);
          },
        }),
        source,
      ),
    ).rejects.toMatchObject(unsupported);
    await expect(sibling.transaction(tx => checkImportSources(tx, []))).rejects.toMatchObject(unsupported);
    await store.transaction(async tx => {
      await tx.withdrawals!.mark({ groupId: 'a', entities: [], sources: [source('x')] });
      await expect(checkImportSources(new Proxy(tx, {}), [{ op: 'remove', sourceId: 'x' }])).rejects.toMatchObject(
        denied,
      );
    });
  });
  it('refuses unimplemented multi-entity and sequence mutations before delegation', async () => {
    const unsupported = { name: 'KnowledgeUnsupportedCapabilityError' };
    await expect(
      store.mergePages({ sourceId: pageId, targetId: scopeId, sourceVersion: 1, provenance }),
    ).rejects.toMatchObject(unsupported);
    await expect(
      store.retireScope({ id: scopeId, expectedVersion: 1, deletedBy: provenance.author }),
    ).rejects.toMatchObject(unsupported);
    await expect(
      store.deleteScopeChunk({
        address: 'org:acme',
        scopeId,
        remaining: [],
        known: [],
        maxNew: 1,
        deletedBy: provenance.author,
      }),
    ).rejects.toMatchObject(unsupported);
    await expect(
      store.sequences!.replaceItemLinks({ sequenceId: pageId, itemId: 'i', bodyLinks: [] }),
    ).rejects.toMatchObject(unsupported);
    await expect(
      store.sequences!.purgeItems({ sequenceId: pageId, deletedBefore: new Date(), limit: 1 }),
    ).rejects.toMatchObject(unsupported);
  });
  it('checks the parent page for direct note edits and body links', async () => {
    const n = await store.addNote({ pageId, text: 'text', mentions: [], stampScopeIds: [scopeId], provenance });
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'g', entities: [{ kind: 'page', id: pageId }], sources: [] }),
    );
    await expect(store.removeNote({ id: n.id, deletedBy: provenance.author, provenance })).rejects.toMatchObject(
      denied,
    );
    await expect(store.replacePageBodyLinks({ pageId, links: [] })).rejects.toMatchObject(denied);
  });
  it('acquires the marker fence before explicit row locks', async () => {
    const { KnowledgeWithdrawalLedger } = await import('../../storage/domains/knowledge/withdrawal-ledger');
    const lock = vi.spyOn(KnowledgeWithdrawalLedger.prototype, 'lock');
    try {
      await store.transaction(async tx => {
        await tx.lockPages([pageId]);
        expect(lock).toHaveBeenCalled();
      });
    } finally {
      lock.mockRestore();
    }
  });
  it.each([true, false])('serializes a waiting import against marker rollback=%s', async rollback => {
    const { checkImportSources } = await import('../../storage/domains/knowledge/withdrawal');
    let release!: () => void, marked!: () => void;
    const waiting = new Promise<void>(resolve => {
      release = resolve;
    });
    const ready = new Promise<void>(resolve => {
      marked = resolve;
    });
    const first = store.transaction(async tx => {
      await tx.withdrawals!.mark({ groupId: 'g', entities: [], sources: [source('a')] });
      marked();
      await waiting;
      if (rollback) throw new Error('rollback');
    });
    await Promise.race([ready, first]);
    const second = store.transaction(tx => checkImportSources(new Proxy(tx, {}), [{ op: 'remove', sourceId: 'a' }]));
    const result = second.then(
      () => 'allowed',
      e => e.name,
    );
    release();
    if (rollback) await expect(first).rejects.toThrow('rollback');
    else await first;
    expect(await result).toBe(rollback ? 'allowed' : 'KnowledgeWithdrawnError');
  });
  it('serializes restore after a marker and rolls back both marker and removal on failure', async () => {
    const note = await store.addNote({ pageId, text: 'test', stampScopeIds: [scopeId], mentions: [], provenance });
    const id = note.id;
    const withdraw = async (tx: KnowledgeStorage) => {
      await tx.removeNote({ id, deletedBy: provenance.author, provenance });
      await tx.withdrawals!.mark({ groupId: 'group', entities: [{ kind: 'note', id }], sources: [] });
    };
    await expect(
      store.transaction(async tx => {
        await withdraw(tx);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await store.getNote({ id, read: 'all' })).toMatchObject({ text: 'test' });
    let ready!: () => void;
    const marked = new Promise<void>(resolve => {
      ready = resolve;
    });
    let finish!: () => void;
    const wait = new Promise<void>(resolve => {
      finish = resolve;
    });
    const first = store.transaction(async tx => {
      await withdraw(tx);
      ready();
      await wait;
    });
    await Promise.race([marked, first]);
    const second = store.restoreNote({ id, provenance });
    finish();
    await first;
    await expect(second).rejects.toMatchObject(denied);
    await expect(
      store.restampNote({ id, expectedVersion: 1, stampScopeIds: [scopeId], provenance }),
    ).rejects.toMatchObject(denied);
  });
  it('refuses direct and batch item writes including restore, but not the neighboring item', async () => {
    const items = store.sequences!;
    await items.markSequence({ pageId, orderBy: 'position' });
    const item = { externalId: 'i', body: 'text', writtenBy: 'agent:test', resolvedSchema: null };
    await items.upsertItem({ sequenceId: pageId, ...item });
    await items.removeItem({ sequenceId: pageId, externalId: 'i', writtenBy: 'agent:test' });
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'g', entities: [{ kind: 'item', id: pageId, externalId: 'i' }], sources: [] }),
    );
    await expect(items.upsertItem({ sequenceId: pageId, ...item, restore: true })).rejects.toMatchObject(denied);
    await expect(items.upsertItems({ sequenceId: pageId, items: [item] })).rejects.toMatchObject(denied);
    await items.upsertItem({ sequenceId: pageId, ...item, externalId: 'other' });
  });
  it('denies a marked page and its linked source after rollback of an unrelated write', async () => {
    await store.transaction(async tx => {
      await tx.withdrawals!.link({ kind: 'page', id: pageId }, source('a'));
      await tx.withdrawals!.mark({ groupId: 'g', entities: [{ kind: 'page', id: pageId }], sources: [] });
    });
    await expect(
      store.updatePage({ id: pageId, expectedVersion: 1, body: 'change', provenance }),
    ).rejects.toMatchObject(denied);
    await expect(store.createPage({ id: pageId, parentId: scopeId, name: 'again', provenance })).rejects.toMatchObject(
      denied,
    );
    await expect(
      store.transaction(async tx => {
        await tx.createPage({ parentId: scopeId, name: 'other', key: 'other', provenance });
        const [scope] = await tx.getScopesByAddress(['org:acme']);
        await applyKnowledgeImportFlush({
          storage: tx,
          importers: tx.importers!,
          scope: scope!,
          binding: {
            id: 'rebound',
            target: 'org:acme#new',
            importer: 'notes',
            anchorPageId: null,
            createdAt: new Date(),
          },
          runId: 'r',
          ops: [{ op: 'upsert', item: { sourceId: 'a', title: 'again', body: 'payload' } }],
          provenance,
        });
      }),
    ).rejects.toMatchObject(denied);
    expect(await store.getPageByPath({ scopeId, path: ['other'], read: 'all' })).toBeNull();
  });
  it.each([source('seq'), source('seq', 'i')])('refuses a sequence-only flush for denied source %s', async key => {
    const getStorage = async () => store;
    const warn = () => {};
    const host = createLocalKnowledgeImporterHost(
      {
        runtime: new KnowledgeScopeRuntime({ 'org:$orgId': {} }, getStorage, warn),
        getStorage,
        warn,
        schema: async () => null,
        invalidateSchemas: () => {},
      },
      { bindings: [{ id: 'b', importer: 'notes', target: 'org:acme#new', settings: {}, credentials: {} }] },
    );
    const run = await host.startRun('b');
    if (run.status !== 'started') throw new Error('not started');
    await store.transaction(tx => tx.withdrawals!.mark({ groupId: 'g', entities: [], sources: [key] }));
    const ops: KnowledgeImporterOp[] = [
      { op: 'sequenceItem', sequence: 'seq', sequenceItem: { externalId: 'i', body: 'text' } },
    ];
    await expect(
      host.flush({
        runId: run.runId,
        generation: run.generation,
        seq: run.lastSeq + 1,
        digest: await knowledgeImporterFlushDigest({ ops }),
        ops,
      }),
    ).rejects.toMatchObject({ cause: denied });
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import { canonicalJson, knowledgeImporterFlushDigest } from '../importers/host';
import { createLocalKnowledgeImporterHost } from '../importers/local-host';
import { applyKnowledgeImportFlush } from '../importers/sink';
import type { KnowledgeImporterOp } from '../importers/types';
import type { KnowledgeImporterContext } from '../index';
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
  const uncertain = { name: 'KnowledgeWithdrawalReadError', code: 'KNOWLEDGE_WITHDRAWAL_UNVERIFIED' };
  const provision = () =>
    store.transaction(async tx => {
      await tx.withdrawals!.provision('tenant');
      for (const id of [scopeId, pageId]) await tx.withdrawals!.capture(ref(id).entity);
    });
  beforeEach(async () => {
    const raw = (await new InMemoryStore().getStore('knowledge'))!;
    sibling = raw;
    await raw.init();
    expect(raw.withdrawals).toBeDefined();
    const { withWithdrawalChecks } = await import('../../storage');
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
  it('opens guarded composite storage without exposing unverified content', async () => {
    await provision();
    const { MastraCompositeStore } = await import('../../storage/base');
    const verify = vi.fn(sibling.verifyKnowledgeLimits?.bind(sibling) ?? (async () => {}));
    const raw = Object.assign(sibling, { verifyKnowledgeLimits: verify });
    const { withWithdrawalChecks } = await import('../../storage');
    const composite = new MastraCompositeStore({
      id: 'checked',
      disableInit: true,
      domains: { knowledge: await withWithdrawalChecks(raw, source) },
    });
    const getStorage = async () => (await composite.getStore('knowledge'))!;
    const opened = await getStorage();
    expect(verify).toHaveBeenCalledOnce();
    const warn = () => {};
    const host = createLocalKnowledgeImporterHost(
      {
        runtime: new KnowledgeScopeRuntime({ 'org:$orgId': {} }, getStorage, warn),
        getStorage,
        warn,
        schema: async () => null,
        invalidateSchemas: () => {},
      },
      { bindings: [] },
    );
    expect(host.startRun).toBeTypeOf('function');
    const unseen = await sibling.createPage({ parentId: scopeId, name: 'Unverified', provenance });
    await expect(opened.getPage({ id: unseen.id, read: 'all' })).rejects.toMatchObject(uncertain);
  });
  it('counts only verified scope pages for each declaration', async () => {
    await provision();
    const other = await store.materializeScope({
      address: 'org:other',
      declaration: 'org:$orgId',
      name: 'Other',
      provenance,
    });
    await store.materializeScope({ address: 'team:one', declaration: 'team:$id', name: 'Team', provenance });
    expect(await store.listScopeDeclarations()).toEqual(await sibling.listScopeDeclarations());
    const hide = async (id: string) =>
      store.transaction(tx => tx.withdrawals!.mark({ groupId: id, entities: [ref(id).entity], sources: [] }));
    await store.materializeScope({
      address: 'team:nested',
      parentId: other.scope.id,
      declaration: 'nested:$id',
      name: 'Nested',
      provenance,
    });
    expect(await store.listScopeDeclarations()).toEqual(await sibling.listScopeDeclarations());
    await hide(pageId);
    expect(await store.listScopeDeclarations()).toEqual(await sibling.listScopeDeclarations());
    await hide(other.scope.id);
    expect(await store.listScopeDeclarations()).toEqual([
      { declaration: 'org:$orgId', scopes: 1 },
      { declaration: 'team:$id', scopes: 1 },
    ]);
    await hide(scopeId);
    expect(await store.listScopeDeclarations()).toEqual([{ declaration: 'team:$id', scopes: 1 }]);
  });
  it('refuses the entire declaration inventory when a scope lacks evidence', async () => {
    await provision();
    await sibling.materializeScope({ address: 'team:other', declaration: 'team:$id', name: 'Other', provenance });
    await expect(store.listScopeDeclarations()).rejects.toMatchObject(uncertain);
  });
  it.each(['lookup', 'search', 'children', 'notes', 'item', 'export'] as const)(
    'refuses uncaptured %s before the first marker',
    async kind => {
      await provision();
      const raw = await sibling.createPage({ parentId: scopeId, name: 'Sentinel', provenance });
      const read = async () => {
        switch (kind) {
          case 'lookup':
            return store.getPage({ id: raw.id, read: 'all' });
          case 'search':
            return store.searchPages({ query: 'Sentinel', read: 'all' });
          case 'children':
            return store.listChildPages({ parentId: scopeId, read: 'all' });
          case 'notes':
            return store.listNotes({ pageId: raw.id, read: 'all' });
          case 'item':
            await sibling.sequences!.markSequence({ pageId: raw.id, orderBy: 'position' });
            return store.sequences!.listItems({ sequenceId: raw.id, read: 'all', limit: 2 });
          case 'export':
            return store.listPages({ read: 'all' });
        }
      };
      await expect(read()).rejects.toMatchObject(uncertain);
    },
  );
  it.each(['history', 'bindings', 'index', 'links'] as const)(
    'refuses unverifiable %s instead of returning partial data',
    async kind => {
      await provision();
      const reads = {
        history: () => store.listPageActivity({ read: 'all' }),
        bindings: () => store.importers!.listBindings(),
        index: () => store.readIndexRecords({ namespace: 'docs', keys: ['doc'] }),
        links: () => store.listPageBodyLinkSources({ toPageIds: [pageId] }),
      };
      await expect(reads[kind]()).rejects.toMatchObject(uncertain);
    },
  );
  it.each(['home', 'target'] as const)('refuses a suppressed item body link %s', async kind => {
    await provision();
    const { knowledgeItemBodyLinks } = await import('../links');
    const home = await store.createPage({ parentId: scopeId, name: 'Home', provenance });
    await store.transaction(tx =>
      tx.withdrawals!.mark({
        groupId: 'deny',
        entities: [ref(kind === 'home' ? home.id : pageId).entity],
        sources: [],
      }),
    );
    await expect(knowledgeItemBodyLinks(store, home, [`[[${pageId}]]`])).rejects.toMatchObject(denied);
  });
  it('rejects a stale cursor without silently restarting after withdrawal', async () => {
    await provision();
    await store.createPage({ parentId: scopeId, name: 'Neighbor', provenance });
    const input = { parentId: scopeId, read: 'all' as const, limit: 1 };
    const first = await store.listChildPages(input);
    expect(first.nextCursor).toBeTruthy();
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'deny', entities: [ref(pageId).entity], sources: [] }),
    );
    await expect(store.listChildPages({ ...input, cursor: first.nextCursor })).rejects.toMatchObject({
      name: 'KnowledgeConflictError',
    });
    await expect(store.listChildPages({ ...input, parentId: pageId })).rejects.toMatchObject({
      ...denied,
      code: 'KNOWLEDGE_WITHDRAWN',
    });
  });
  it('does not publish an edit below a withdrawn parent', async () => {
    await provision();
    const child = await store.createPage({ parentId: pageId, name: 'Child', provenance });
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'deny', entities: [ref(pageId).entity], sources: [] }),
    );
    await expect(
      store.updatePage({ id: child.id, expectedVersion: child.version, body: 'edit', provenance }),
    ).rejects.toMatchObject(denied);
    expect((await sibling.getPage({ id: child.id, read: 'all' }))?.version).toBe(child.version);
  });
  it('reports only supported capabilities on guarded stores and transactions', async () => {
    const template = {
      address: 'team:docs',
      declaration: 'team:$teamId',
      name: 'Docs',
      parentId: scopeId,
      expectedParentId: scopeId,
      provenance,
    };
    for (const expansion of [
      { children: [{ address: 'project:guide', declaration: 'project:$projectId', name: 'Guide' }] },
      { pages: [{ key: 'guide', name: 'Guide' }] },
    ]) {
      await expect(store.materializeScope({ ...template, ...expansion })).rejects.toMatchObject({
        name: 'KnowledgeUnsupportedCapabilityError',
      });
    }
    const raw = sibling.getCapabilities();
    const expected = {
      ...raw,
      supportsIndexRecords: false,
      supportsExplicitReset: false,
      supportsPinKinds: false,
      supportsExpectedParent: false,
      supportsActivityDateRange: false,
      supportsActivityAscending: false,
    };
    expect(store.getCapabilities()).toEqual(expected);
    await store.transaction(async tx => {
      expect(tx.getCapabilities()).toMatchObject({
        supportsIndexRecords: false,
        supportsExplicitReset: false,
        supportsPinKinds: false,
        supportsExpectedParent: false,
        supportsActivityDateRange: false,
        supportsActivityAscending: false,
      });
    });
    expect(sibling.getCapabilities()).toEqual(raw);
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
  it('verifies emitted custom claim receipts without exposing public or unregistered lookups', async () => {
    await provision();
    const { emitKnowledgeChanges } = await import('../changes');
    const warn = () => {};
    const emit = (pages: KnowledgeStorage) => emitKnowledgeChanges(pages, warn, () => true, warn);
    let opened = emit(store);
    const getStorage = async () => opened;
    const host = createLocalKnowledgeImporterHost(
      {
        runtime: new KnowledgeScopeRuntime({ 'org:$orgId': {} }, getStorage, warn),
        getStorage,
        warn,
        schema: async () => null,
        invalidateSchemas: () => {},
      },
      {
        bindings: [{ id: 'b', importer: 'notes', target: 'org:acme#docs', settings: {}, credentials: {} }],
        leaseMs: 90000,
      },
    );
    const admit = vi.fn(async () => {});
    const run = await host.startRun('b', { admit });
    expect(admit).toHaveBeenCalled();
    if (run.status !== 'started') throw new Error('not started');
    const ops: KnowledgeImporterOp[] = [{ op: 'upsert', item: { sourceId: 'a', title: 'First', body: 'payload' } }];
    const flush = {
      runId: run.runId,
      generation: run.generation,
      seq: run.lastSeq + 1,
      digest: await knowledgeImporterFlushDigest({ ops }),
      ops,
    };
    const receipt = await host.flush(flush);
    expect(await host.flush(flush)).toEqual(receipt);
    await expect(opened.importers!.getFlush(run.runId, run.generation, flush.seq)).rejects.toThrow();
    opened = store;
    expect(await host.flush(flush)).toEqual(receipt);
    opened = emit(sibling);
    await expect(host.flush(flush)).rejects.toThrow();
  });
  it('keeps schema enumeration private on guarded stores and transactions', async () => {
    await provision();
    await expect(store.getSchemas()).rejects.toMatchObject(uncertain);
    await expect(store.transaction(tx => tx.getSchemas())).rejects.toMatchObject(uncertain);
  });
  it.each(['tickets', 'missing'])('checks schema %s when replaying into a guarded strict collection', async schema => {
    await provision();
    const { MastraCompositeStore } = await import('../../storage/base');
    const { Knowledge, KnowledgeImporter } = await import('../index');
    const scope = 'org:acme';
    const definition = {
      strict: true,
      revision: 'v1',
      types: {
        issue: {
          propertiesSchema: {
            type: 'object' as const,
            properties: { count: { type: 'number' as const } },
            required: ['count'],
          },
        },
      },
    };
    const facts = { schema, type: 'issue', properties: { count: 1 } };
    const replayed: string[] = [];
    class Feed extends KnowledgeImporter({ id: 'feed', label: 'Feed', propertySchemas: { tickets: definition } }) {
      async import(ctx: KnowledgeImporterContext<Record<string, never>, never>) {
        await ctx.items.upsert({ sourceId: 'item', body: '', title: 'Item' });
      }
      async replay(ctx: KnowledgeImporterContext<Record<string, never>, never>, records: { sourceId: string }[]) {
        for (const { sourceId } of records) {
          replayed.push(sourceId);
          await ctx.items.upsert({ sourceId, body: '', title: 'Item', ...facts });
        }
      }
    }
    const kb = new Knowledge({
      storage: new MastraCompositeStore({ id: 'guarded', disableInit: true, domains: { knowledge: store } }),
      scopes: { 'org:$orgId': {} },
      importers: [new Feed({ id: 'items', target: scope + '#feed' })],
    });
    const { page } = await kb.upsertPage({ scope, path: 'feed', name: 'Feed', requireStrictPages: true });
    await expect(kb.importers!.run('items')).resolves.toMatchObject({
      refused: [{ sourceId: 'item', reason: 'invalid' }],
    });
    const children = async () => (await store.listChildPages({ parentId: page.id, read: 'all' })).pages;
    expect(await children()).toEqual([]);
    const result = await kb.importers!.run('items', { replay: [{ sourceId: 'item' }] });
    expect(replayed).toEqual(['item']);
    if (schema === 'missing') {
      expect(result).toMatchObject({ refused: [{ sourceId: 'item', reason: 'invalid' }] });
      expect(await children()).toEqual([]);
      return;
    }
    expect(result).toMatchObject({ refused: [] });
    expect(await children()).toMatchObject([{ ...facts, schema: 'feed/tickets' }]);
  });
  const leasedHost = async (schemas: boolean) => {
    const { withdrawalResolver, withWithdrawalChecks } = await import('../../storage');
    const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const profile = (account: string) =>
      withdrawalResolver(key, {
        tenant: 'tenant',
        provider: 'notes',
        namespace: 'space',
        keyVersion: '1',
        binding: { importer: 'notes', account },
      });
    const resolve = profile('first');
    store = await withWithdrawalChecks(sibling, resolve);
    await store.transaction(async tx => {
      await tx.withdrawals!.provision('tenant');
      for (const id of [scopeId, pageId]) await tx.withdrawals!.capture({ kind: 'page', id });
    });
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
      {
        bindings: [{ id: 'b', importer: 'notes', target: 'org:acme#docs', settings: {}, credentials: {} }],
        leaseMs: 90000,
        flushBudgetMs: 45000,
        propertySchemas: () => (schemas ? { events: { types: { event: { label: 'Event' } } } } : undefined),
      },
    );
    return { host, resolve, profile, withWithdrawalChecks };
  };
  it.each([
    { linksPending: 1, timeouts: 2, chain: true },
    { linksPending: 0, timeouts: 2, chain: false },
    { linksPending: 1, timeouts: 3, chain: false },
  ])(
    'chains remaining repaired links only before the settle timeout: %j',
    async ({ linksPending, timeouts, chain }) => {
      const { host } = await leasedHost(false);
      const run = await host.startRun('b');
      if (run.status !== 'started') throw new Error('not started');
      const { runId, generation } = run;
      const record = (storage: KnowledgeStorage, generation: number) =>
        storage.transaction(async tx => {
          await tx.importers!.lockWriterGuard('share');
          await tx.importers!.lockRun(runId);
          await tx.importers!.recordFlush({
            runId,
            generation,
            seq: 1,
            digest: 'a'.repeat(64),
            receipt: { pending: true, linksPending },
            counts: { linksRepaired: 1 },
          });
          await tx.importers!.setState('b', { 'mastra:settle:timeouts': `${runId}:${timeouts}` });
        });
      const checked = store;
      store = (await new InMemoryStore().getStore('knowledge'))!;
      await store.init();
      await store.importers!.init();
      const plain = await host.startRun('b', { runId });
      if (plain.status !== 'started') throw new Error('plain run not started');
      const finish = (generation: number) =>
        host.finishRun({ runId, generation, lastSeq: 1, outcome: 'succeeded', backlog: false });
      await record(store, plain.generation);
      const expected = await finish(plain.generation);
      expect(expected.chain).toBe(chain);
      store = checked;
      await record(sibling, generation);
      await expect(store.importers!.getState('b')).rejects.toMatchObject(uncertain);
      // PostgreSQL JSONB reorders keys relative to the in-memory control.
      expect(canonicalJson(await finish(generation))).toBe(canonicalJson(expected));
    },
  );
  it.each([false, true])('starts and flushes a guarded leased importer (schemas: %s)', async schemas => {
    const { host, resolve, profile, withWithdrawalChecks } = await leasedHost(schemas);
    const run = await host.startRun('b');
    if (run.status !== 'started') throw new Error('not started');
    const ops: KnowledgeImporterOp[] = [{ op: 'upsert', item: { sourceId: 'a', title: 'First', body: 'payload' } }];
    const flush = {
      runId: run.runId,
      generation: run.generation,
      seq: run.lastSeq + 1,
      digest: await knowledgeImporterFlushDigest({ ops }),
      ops,
    };
    const receipt = await host.flush(flush);
    expect(await host.flush(flush)).toEqual(receipt);
    const unrelated = await resolve('unrelated');
    await store.transaction(tx => tx.withdrawals!.mark({ groupId: 'other', entities: [], sources: [unrelated] }));
    await expect(store.importers!.getRun(run.runId)).rejects.toThrow();
    await expect(store.importers!.getFlush(run.runId, run.generation, flush.seq)).rejects.toThrow();
    expect(await host.flush(flush)).toEqual(receipt);
    const finish = {
      runId: run.runId,
      generation: run.generation,
      lastSeq: flush.seq,
      outcome: 'succeeded' as const,
      backlog: false,
    };
    await expect(store.importers!.getBinding('b')).rejects.toMatchObject(uncertain);
    const original = store;
    store = await withWithdrawalChecks(sibling, profile('second'));
    await expect(host.finishRun(finish)).rejects.toThrow();
    const { emitKnowledgeChanges } = await import('../changes');
    store = schemas
      ? emitKnowledgeChanges(
          original,
          () => {},
          () => true,
          () => {},
        )
      : original;
    await expect(host.finishRun(finish)).resolves.toMatchObject({ outcome: 'succeeded', chain: false });
    await expect(store.importers!.listRuns('b')).rejects.toMatchObject(uncertain);
    const next = await host.startRun('b');
    expect(next.status).toBe('started');
    if (next.status !== 'started') throw new Error('not started');
    await host.finishRun({ ...finish, runId: next.runId, generation: next.generation, lastSeq: next.lastSeq });
    store = emitKnowledgeChanges(
      sibling,
      () => {},
      () => true,
      () => {},
    );
    await expect(host.startRun('b')).rejects.toThrow();
    store = original;
    if (schemas) {
      store = await withWithdrawalChecks(sibling, profile('second'));
      await expect(host.flush(flush)).rejects.toMatchObject({ cause: { name: 'KnowledgeUnsupportedCapabilityError' } });
    } else {
      const digest = await resolve('a');
      await store.transaction(tx => tx.withdrawals!.mark({ groupId: 'withdrawn', entities: [], sources: [digest] }));
      await expect(host.flush(flush)).rejects.toMatchObject({ cause: denied });
    }
    expect((await sibling.importers!.getRun(run.runId))?.lastSeq).toBe(run.lastSeq + 1);
    expect(Object.keys(await sibling.sequences!.listImporterSchemas())).toEqual(schemas ? ['notes/events'] : []);
  });
  it('refuses maintenance, pin and low-level schema writes before delegation', async () => {
    const unsupported = { name: 'KnowledgeUnsupportedCapabilityError' };
    const blocked = [
      () => store.addPinAudience({ pageId, audience: [scopeId], createdBy: provenance.author }),
      () => store.removePinAudience({ pageId, audience: [scopeId], removedBy: provenance.author }),
      () => store.sequences!.saveImporterSchemas({ importer: 'notes', plan: () => ({}) }),
      () => store.commitIndexRecords({ namespace: 'docs', changes: [{ key: 'x', expected: null, value: 'text' }] }),
      () => store.dangerouslyReset(),
      () => store.dangerouslyClearAll(),
    ];
    for (const write of blocked) await expect(write()).rejects.toMatchObject(unsupported);
    const rebase = Reflect.get(store, 'rebaseActivityFeed');
    if (rebase) await expect(rebase()).rejects.toMatchObject(unsupported);
  });
  const ref = (id: string, version = 1) => ({ namespaceId: 'tenant', entity: { kind: 'page' as const, id }, version });
  it('keeps versioned export receipts ordered and invalidates stale snapshots on withdrawal', async () => {
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      const stamp = await ledger.readStamp();
      const a = ref(pageId);
      await ledger.record(a, []);
      const b = ref((await tx.createPage({ parentId: scopeId, name: 'Summary', provenance })).id);
      await ledger.record(b, [a]);
      const c = ref((await tx.createPage({ parentId: scopeId, name: 'Digest', provenance })).id);
      await ledger.record(c, [b]);
      expect(
        await ledger.readReceipts({ stamp, refs: [a, ref(pageId, 2), { ...a, namespaceId: 'foreign' }, a, c] }),
      ).toMatchObject([
        { state: 'live' },
        { state: 'stale' },
        { state: 'unknown' },
        { state: 'live' },
        { state: 'live' },
      ]);
      const withdrawal = { groupId: 'one', entities: [a.entity], sources: [], expected: [a] };
      await ledger.mark(withdrawal);
      await ledger.mark(withdrawal);
      await expect(ledger.assertCurrent(stamp)).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
      const current = await ledger.readStamp();
      expect(current).toEqual({ ...stamp, generation: '1', withdrawalWatermark: '1' });
      expect(await ledger.readReceipts({ stamp: current, refs: [c] })).toEqual([{ state: 'withdrawn' }]);
      await expect(ledger.check([c.entity])).rejects.toMatchObject(denied);
    });
    await expect(store.getPage({ id: pageId, read: 'all' })).rejects.toMatchObject(denied);
  });
  it('does not certify missing, cyclic, stale or foreign derivations', async () => {
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      const a = ref(pageId);
      await ledger.record(a, []);
      for (const parent of [ref('missing'), ref('summary'), ref(pageId, 2), { ...a, namespaceId: 'foreign' }]) {
        await expect(ledger.record(ref('summary'), [parent])).rejects.toThrow();
      }
      await expect(
        ledger.mark({ groupId: 'stale', entities: [a.entity], sources: [], expected: [ref(pageId, 2)] }),
      ).rejects.toThrow();
      expect((await ledger.readStamp()).generation).toBe('0');
    });
  });
  it('retains source lineage after release and refuses takeover on a different binding', async () => {
    const node = {
      bindingId: 'first',
      sourceId: 'a',
      pageId,
      kind: null,
      parentSourceId: null,
      aliases: [],
      unresolvedLinks: [],
      links: [],
      linkSection: null,
      template: null,
      stub: false,
      adopted: false,
      unsettled: false,
    };
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      const rows = tx.importers!;
      const register = (id: string) => rows.registerBinding({ id, importer: 'notes', target: 'org:acme#docs' });
      await register('first');
      await rows.saveNode(node);
      await rows.deleteNode('first', 'a');
      await rows.retireBinding('first');
      const stamp = await ledger.readStamp();
      expect(await ledger.readReceipts({ stamp, refs: [ref(pageId)] })).toMatchObject([
        { state: 'live', receipt: { origin: 'imported', sources: [{ sourceRef: expect.any(String) }] } },
      ]);
      await ledger.mark({ groupId: 'g', entities: [ref(pageId).entity], sources: [] });
      await register('second');
      await expect(rows.saveNode({ ...node, bindingId: 'second', pageId: scopeId })).rejects.toMatchObject(denied);
      await expect(rows.dangerouslyClearAll()).rejects.toMatchObject({ name: 'KnowledgeUnsupportedCapabilityError' });
    });
  });
  it('rejects orphaned key rotation and preserves old source markers through a verified overlap', async () => {
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      await ledger.link(ref(pageId).entity, 'old');
      await ledger.mark({ groupId: 'old', entities: [], sources: ['old'] });
      const stamp = await ledger.readStamp();
      await expect(ledger.rotate(stamp, [])).rejects.toThrow();
      await ledger.rotate(stamp, [{ from: 'old', to: 'new' }]);
      await expect(ledger.check([], ['new'])).rejects.toMatchObject(denied);
      expect(await ledger.readStamp()).toEqual({ ...stamp, generation: '2' });
    });
  });
  it('rejects a changed subtree and keeps unrelated pages readable after an exact retry', async () => {
    await provision();
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      const root = await tx.createPage({ parentId: scopeId, key: 'root', name: 'Root', provenance });
      const child = await tx.createPage({ parentId: root.id, key: 'child', name: 'Child', provenance });
      const request = { groupId: 'tree', rootId: root.id, expected: [ref(root.id)] };
      await expect(ledger.withdrawTree(request)).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
      const confirmed = { ...request, expected: [ref(child.id), ref(root.id)] };
      await ledger.withdrawTree(confirmed);
      await ledger.withdrawTree(confirmed);
      expect((await ledger.readStamp()).generation).toBe('1');
    });
    await expect(store.getPageByPath({ scopeId, path: ['root', 'child'], read: 'all' })).rejects.toMatchObject(denied);
    expect(await store.getPage({ id: pageId, read: 'all' })).toMatchObject({ id: pageId });
    await expect(store.listPageActivity({ read: 'all' })).rejects.toMatchObject(uncertain);
  });
  it('does not reuse a stale receipt after a direct edit or restore', async () => {
    await provision();
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      const note = await tx.addNote({ pageId, text: 'fact', stampScopeIds: [scopeId], mentions: [], provenance });
      const updated = await tx.updatePage({ id: pageId, expectedVersion: 1, body: 'text', provenance });
      const stamp = await ledger.readStamp();
      const n = { namespaceId: 'tenant', entity: { kind: 'note' as const, id: note.id }, version: note.version };
      expect(await ledger.readReceipts({ stamp, refs: [ref(pageId), ref(pageId, updated.version), n] })).toMatchObject([
        { state: 'stale' },
        { state: 'live' },
        { state: 'live' },
      ]);
      await ledger.mark({ groupId: 'note', entities: [n.entity], sources: [], expected: [n] });
      await expect(tx.getNote({ id: note.id, read: 'all' })).rejects.toMatchObject(denied);
      await expect(tx.restoreNote({ id: note.id, provenance })).rejects.toMatchObject(denied);
    });
  });
  it('filters page hydration, search, scope lookups and note dependencies without hiding neighbors', async () => {
    await provision();
    const other = await store.createPage({ parentId: scopeId, name: 'Docs visible', provenance });
    const stamp = (
      await store.materializeScope({ address: 'org:second', declaration: 'org:$orgId', name: 'Second', provenance })
    ).scope;
    const add = (mentions: string[], stampScopeIds = [scopeId]) =>
      store.addNote({ pageId: other.id, text: 'fact', mentions, stampScopeIds, provenance });
    const mentioned = await add([pageId]);
    const stamped = await add([], [stamp.id]);
    const safe = await add([]);
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'hide', entities: [ref(pageId).entity, ref(stamp.id).entity], sources: [] }),
    );
    expect((await store.getScopesByAddress(['org:acme', 'org:second'])).map(p => p.id)).toEqual([scopeId]);
    expect((await store.getPages({ ids: [pageId, other.id], read: 'all' })).map(p => p.id)).toEqual([other.id]);
    expect((await store.searchPages({ query: 'Docs', read: 'all' })).map(hit => hit.page.id)).toEqual([other.id]);
    expect((await store.listChildPages({ parentId: scopeId, read: 'all' })).pages.map(p => p.id)).toEqual([other.id]);
    expect(await store.countChildPages({ parentIds: [scopeId], read: 'all' })).toEqual({ [scopeId]: 1 });
    for (const n of [mentioned, stamped])
      await expect(store.getNote({ id: n.id, read: 'all' })).rejects.toMatchObject(denied);
    expect((await store.listNotes({ pageId: other.id, read: 'all' })).notes.map(n => n.id)).toEqual([safe.id]);
    expect(await store.countNotes({ pageIds: [other.id], read: 'all' })).toEqual({ [other.id]: 1 });
    expect(await store.listPins({ read: 'all', audience: 'all' })).toMatchObject({ pins: [] });
  });
  it('omits a withdrawn child from sequence reads while retaining its sibling', async () => {
    await provision();
    const items = store.sequences!;
    await items.markSequence({ pageId, orderBy: 'position' });
    const hidden = await store.createPage({ parentId: pageId, name: 'Meeting hidden', provenance });
    const kept = await store.createPage({ parentId: pageId, name: 'Meeting kept', provenance });
    const list = () => items.listItems({ sequenceId: pageId, read: 'all', limit: 5 });
    const search = () => items.searchItems({ sequenceIds: [pageId], read: 'all', query: 'Meeting', limit: 5 });
    const before = (await list()).items;
    expect(before).toHaveLength(2);
    expect(await search()).toHaveLength(2);
    const entry = before.find(row => row.pageId === hidden.id)!;
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'child', entities: [ref(hidden.id).entity], sources: [] }),
    );
    const batch = await items.getItemsByExternalId({
      sequenceId: pageId,
      externalIds: before.map(row => row.externalId),
    });
    await expect(items.getItem({ sequenceId: pageId, id: entry.id, read: 'all' })).rejects.toMatchObject(denied);
    expect({
      batch: [...batch.values()].map(row => row.pageId),
      list: (await list()).items.map(row => row.pageId),
      search: (await search()).map(row => row.pageId),
    }).toEqual({ batch: [kept.id], list: [kept.id], search: [kept.id] });
  });
  it('drops a withdrawn sequence hit during hydration but retains adjacent items', async () => {
    await provision();
    const items = store.sequences!;
    await items.markSequence({ pageId, orderBy: 'position' });
    for (const externalId of ['one', 'two'])
      await items.upsertItem({
        sequenceId: pageId,
        externalId,
        body: 'text',
        writtenBy: 'agent:test',
        resolvedSchema: null,
      });
    await store.transaction(tx =>
      tx.withdrawals!.mark({
        groupId: 'hide',
        entities: [{ kind: 'item', id: pageId, externalId: 'one' }],
        sources: [],
      }),
    );
    expect([...(await items.getItemsByExternalId({ sequenceId: pageId, externalIds: ['one', 'two'] })).keys()]).toEqual(
      ['two'],
    );
    expect((await items.listItems({ sequenceId: pageId, read: 'all', limit: 5 })).items.map(i => i.externalId)).toEqual(
      ['two'],
    );
  });
  it('refuses to co-link sources even after releasing a node', async () => {
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.link(ref(pageId).entity, source('a'));
      await expect(ledger.link(ref(pageId).entity, source('b'))).rejects.toMatchObject({
        name: 'KnowledgeConflictError',
      });
      await ledger.mark({ groupId: 'hide', entities: [ref(pageId).entity], sources: [] });
      await ledger.check([], [source('b')]);
    });
  });
  it('rejects adopted records and retains only visible node mappings', async () => {
    await provision();
    const rows = store.importers!;
    await rows.registerBinding({ id: 'b', importer: 'notes', target: 'org:acme#docs' });
    const node = {
      bindingId: 'b',
      sourceId: 'a',
      pageId,
      kind: null,
      parentSourceId: null,
      aliases: [],
      unresolvedLinks: [],
      links: [],
      linkSection: null,
      template: null,
      stub: false,
      adopted: true,
      unsettled: false,
    };
    await expect(rows.saveNode(node)).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    await expect(rows.saveNode({ ...node, adopted: false, bindingId: 'missing' })).rejects.toMatchObject({
      name: 'KnowledgeUnsupportedCapabilityError',
    });
    await rows.saveNode({ ...node, adopted: false });
    const other = await store.createPage({ parentId: scopeId, name: 'Other', provenance });
    await rows.saveNode({ ...node, adopted: false, pageId: other.id, sourceId: 'other' });
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'hide', entities: [ref(pageId).entity], sources: [] }),
    );
    expect((await rows.listNodes('b')).items.map(n => n.pageId)).toEqual([other.id]);
    await expect(rows.getNodeByPage(pageId)).rejects.toMatchObject(denied);
  });
  it('hides descendants, preserves pagination, and refuses incomplete maintenance reads', async () => {
    await provision();
    const child = await store.createPage({ parentId: pageId, name: 'Private', provenance });
    const visible = [];
    for (const name of ['First', 'Last'])
      visible.push((await store.createPage({ parentId: scopeId, name, provenance })).id);
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'hide', entities: [ref(pageId).entity], sources: [] }),
    );
    await expect(store.getPage({ id: child.id, read: 'all' })).rejects.toMatchObject(denied);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const batch = await store.listChildPages({ read: 'all', parentId: scopeId, limit: 1, cursor });
      seen.push(...batch.pages.map(p => p.id));
      cursor = batch.nextCursor;
      if (cursor) expect(cursor).not.toContain(pageId);
      expect(seen.length).toBeLessThanOrEqual(2);
    } while (cursor);
    expect(seen.sort()).toEqual(visible.sort());
    await expect(store.listPageBodyLinkSources({ toPageIds: [child.id] })).rejects.toMatchObject(uncertain);
    await expect(store.importers!.listBindings()).rejects.toMatchObject(uncertain);
  });
  it('rejects shared anchor withdrawal without invalidating the stamp', async () => {
    await store.transaction(async tx => {
      const rows = tx.importers!;
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      const stamp = await ledger.readStamp();
      for (const id of ['a', 'b']) {
        await rows.registerBinding({ id, importer: 'notes', target: 'org:acme#docs' });
        await rows.setBindingAnchor({ bindingId: id, expected: null, pageId });
      }
      await expect(
        ledger.mark({ groupId: 'shared', entities: [ref(pageId).entity], sources: [] }),
      ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
      await ledger.assertCurrent(stamp);
    });
  });
  it('does not attribute an unchanged item to a new importer', async () => {
    await provision();
    const { applyKnowledgeImportSequenceOps } = await import('../importers/sequence-sink');
    await store.transaction(async tx => {
      const rows = tx.importers!;
      await rows.registerBinding({ id: 'b', importer: 'notes', target: 'org:acme#docs' });
      await rows.saveNode({
        bindingId: 'b',
        sourceId: 'seq',
        pageId,
        kind: null,
        parentSourceId: null,
        aliases: [],
        unresolvedLinks: [],
        links: [],
        linkSection: null,
        template: null,
        stub: false,
        adopted: false,
        unsettled: false,
      });
      await tx.sequences!.markSequence({ pageId, orderBy: 'position' });
      await tx.sequences!.upsertItem({
        sequenceId: pageId,
        externalId: 'i',
        body: 'text',
        writtenBy: 'importer:b',
        resolvedSchema: null,
      });
      await expect(
        applyKnowledgeImportSequenceOps({
          storage: tx,
          importers: rows,
          bindingId: 'b',
          importer: 'notes',
          writtenBy: 'importer:b',
          schema: async () => null,
          declarations: [],
          ops: [{ op: 'sequenceItem', sequence: 'seq', sequenceItem: { externalId: 'i', body: 'text' } }],
        }),
      ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    });
  });
  it('records scope versions on initial materialization and reparenting', async () => {
    await store.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      const stamp = await ledger.readStamp();
      const input = { address: 'project:a', declaration: 'project:$projectId', name: 'Project', provenance };
      const { scope } = await tx.materializeScope(input);
      const first = ref(scope.id, scope.version);
      expect(await ledger.readReceipts({ stamp, refs: [first] })).toMatchObject([{ state: 'live' }]);
      const moved = await tx.materializeScope({ ...input, parentId: scopeId });
      expect(await ledger.readReceipts({ stamp, refs: [first, ref(scope.id, moved.scope.version)] })).toMatchObject([
        { state: 'stale' },
        { state: 'live' },
      ]);
    });
  });
  it('pins one namespace while isolating importer and account identities across reconnects', async () => {
    const { withWithdrawalChecks, withdrawalResolver } = await import('../../storage');
    const { checkImportSources } = await import('../../storage/domains/knowledge/withdrawal');
    const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const open = async (importer: string, account: string, provider = 'notes') => {
      const resolver = withdrawalResolver(key, {
        tenant: 'tenant',
        provider,
        namespace: 'space',
        keyVersion: '1',
        binding: { importer, account },
      });
      return { resolver, view: await withWithdrawalChecks(sibling, resolver) };
    };
    const a = await open('notes', 'alpha');
    const b = await open('curator', 'alpha', 'curator');
    const c = await open('notes', 'beta');
    const unsupported = { name: 'KnowledgeUnsupportedCapabilityError' };
    const bind = (view: KnowledgeStorage, id: string, importer: string) =>
      view.importers!.registerBinding({ id, importer, target: `org:acme#${id}` });
    await a.view.transaction(tx => tx.withdrawals!.provision('tenant'));
    await bind(a.view, 'one', 'notes');
    await bind(b.view, 'two', 'curator');
    await bind(c.view, 'three', 'notes');
    await expect(bind(c.view, 'one', 'notes')).rejects.toMatchObject(unsupported);
    await expect(bind(a.view, 'four', 'curator')).rejects.toMatchObject(unsupported);
    const check = (view: KnowledgeStorage, id: string) =>
      view.transaction(tx => checkImportSources(tx, [{ op: 'remove', sourceId: 'same' }], id));
    await expect(check(b.view, 'one')).rejects.toMatchObject(unsupported);
    await expect(check(c.view, 'one')).rejects.toMatchObject(unsupported);
    const source = await a.resolver('same');
    expect(await (await open('other', 'alpha')).resolver('same')).not.toBe(source);
    await a.view.transaction(tx => tx.withdrawals!.mark({ groupId: 'withdraw', entities: [], sources: [source] }));
    await check(b.view, 'two');
    await check(c.view, 'three');
    const reconnect = await open('notes', 'alpha');
    await bind(reconnect.view, 'replacement', 'notes');
    await expect(check(reconnect.view, 'replacement')).rejects.toMatchObject(denied);
  });
  async function boundRotation() {
    const { withWithdrawalChecks, withdrawalResolver } = await import('../../storage');
    async function version(keyVersion: string) {
      const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      return (importer: string, account = 'alpha') =>
        withdrawalResolver(key, {
          tenant: 'tenant',
          provider: importer,
          namespace: 'space',
          keyVersion,
          binding: { importer, account },
        });
    }
    const [a, b, c] = await Promise.all([version('1'), version('2'), version('3')]);
    const open = (resolve: ReturnType<typeof a>) => withWithdrawalChecks(sibling, resolve);
    const first = await open(a('notes'));
    await first.transaction(tx => tx.withdrawals!.provision('tenant'));
    const stamp = await first.transaction(tx => tx.withdrawals!.readStamp());
    return { open, first, stamp, a, b, c };
  }
  it('rotates an empty bound namespace and fences concurrent rotations', async () => {
    const { open, first, stamp, b, c } = await boundRotation();
    const candidates = [b('notes'), c('notes')];
    const results = await Promise.allSettled(
      candidates.map(next => first.transaction(tx => tx.withdrawals!.rotateResolver(stamp, next, []))),
    );
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const current = await open(candidates[results.findIndex(r => r.status === 'fulfilled')]!);
    expect(await current.transaction(tx => tx.withdrawals!.readStamp())).toEqual({ ...stamp, generation: '1' });
    await expect(first.transaction(tx => tx.withdrawals!.readStamp())).rejects.toThrow();
  });
  it('rotates every bound profile including idle bindings across repeated reopens', async () => {
    const { open, first, a, b, c } = await boundRotation();
    const idle = await open(a('curator'));
    await first.transaction(tx => tx.withdrawals!.bind('one', 'notes'));
    await idle.transaction(tx => tx.withdrawals!.bind('two', 'curator'));
    const source = await a('notes')('same');
    await first.transaction(tx => tx.withdrawals!.mark({ groupId: 'withdrawn', entities: [], sources: [source] }));
    const sources = [{ sourceId: 'same' }];
    for (const [current, next] of [
      [a, b],
      [b, c],
    ] as const) {
      const view = await open(current('notes'));
      const stamp = await view.transaction(tx => tx.withdrawals!.readStamp());
      const rest = [{ current: current('curator'), next: next('curator'), sources: [] }];
      await view.transaction(async tx => {
        const ledger = tx.withdrawals!;
        await expect(ledger.rotateResolver(stamp, next('notes'), sources)).rejects.toThrow();
        await expect(ledger.rotateResolver(stamp, next('notes', 'other'), sources, rest)).rejects.toThrow();
        await expect(ledger.rotateResolver(stamp, next('notes'), [], rest)).rejects.toThrow();
        expect(await ledger.readStamp()).toEqual(stamp);
        await ledger.rotateResolver(stamp, next('notes'), sources, rest);
      });
      const reopened = await open(next('notes'));
      await reopened.transaction(async tx => {
        await tx.withdrawals!.requireBinding('one', 'notes');
        await expect(tx.withdrawals!.check([], [await next('notes')('same')])).rejects.toMatchObject(denied);
      });
      const other = await open(next('curator'));
      await other.transaction(tx => tx.withdrawals!.requireBinding('two', 'curator'));
      await expect(other.transaction(tx => tx.withdrawals!.requireBinding('one', 'curator'))).rejects.toThrow();
    }
  });
  it.each([true, false])('refuses changing binding mode during rotation (current bound: %s)', async currentBound => {
    const { withWithdrawalChecks, withdrawalResolver } = await import('../../storage');
    const { KnowledgeUnsupportedCapabilityError } = await import('../../storage/domains/knowledge/base');
    const profile = async (keyVersion: string, bound: boolean) =>
      withdrawalResolver(await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), {
        tenant: 'tenant',
        provider: 'notes',
        namespace: 'space',
        keyVersion,
        ...(bound ? { binding: { importer: 'notes', account: 'alpha' } } : {}),
      });
    const current = await withWithdrawalChecks(sibling, await profile('1', currentBound));
    const next = await profile('2', !currentBound);
    await current.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      const stamp = await ledger.readStamp();
      await expect(ledger.rotateResolver(stamp, next, [])).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
      expect(await ledger.readStamp()).toEqual(stamp);
    });
  });
  it('rejects key changes until rotation covers every withdrawn page and item', async () => {
    const { withWithdrawalChecks, withdrawalResolver } = await import('../../storage');
    const generate = () => crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const config = { tenant: 'tenant', provider: 'notes', namespace: 'space', keyVersion: '1' };
    const a = withdrawalResolver(await generate(), config);
    const b = withdrawalResolver(await generate(), { ...config, keyVersion: '2' });
    const old = await withWithdrawalChecks(sibling, a);
    const next = await withWithdrawalChecks(sibling, b);
    const before = await a('a');
    const after = await b('a');
    await old.transaction(async tx => {
      const ledger = tx.withdrawals!;
      await ledger.provision('tenant');
      await tx.importers!.registerBinding({ id: 'first', importer: 'notes', target: 'org:acme#docs' });
      await ledger.mark({ groupId: 'old', entities: [], sources: [before, await a('seq', 'i')] });
    });
    const node = {
      bindingId: 'first',
      sourceId: 'a',
      pageId,
      kind: null,
      parentSourceId: null,
      aliases: [],
      unresolvedLinks: [],
      links: [],
      linkSection: null,
      template: null,
      stub: false,
      adopted: false,
      unsettled: false,
    };
    const unsupported = { name: 'KnowledgeUnsupportedCapabilityError' };
    await expect(next.importers!.saveNode(node)).rejects.toMatchObject(unsupported);
    await expect(old.transaction(tx => tx.withdrawals!.link(ref(pageId).entity, after))).rejects.toMatchObject(
      unsupported,
    );
    const wrong = await withWithdrawalChecks(sibling, withdrawalResolver(await generate(), config));
    await expect(wrong.transaction(tx => tx.withdrawals!.readStamp())).rejects.toMatchObject(unsupported);
    await old.transaction(async tx => {
      const ledger = tx.withdrawals!;
      const stamp = await ledger.readStamp();
      await expect(ledger.rotateResolver(stamp, b, [{ sourceId: 'a' }])).rejects.toThrow();
      await ledger.rotateResolver(stamp, b, [{ sourceId: 'a' }, { sourceId: 'seq', externalId: 'i' }]);
    });
    await expect(next.importers!.saveNode(node)).rejects.toMatchObject(denied);
    await expect(next.transaction(async tx => tx.withdrawals!.check([], [await b('seq', 'i')]))).rejects.toMatchObject(
      denied,
    );
    await expect(old.transaction(tx => tx.withdrawals!.readStamp())).rejects.toMatchObject(unsupported);
  });
  it.each(['', '\uD800'])('rejects an invalid withdrawal resolver field %j with a typed error', async field => {
    const { withdrawalResolver } = await import('../../storage');
    const { KnowledgeUnsupportedCapabilityError } = await import('../../storage/domains/knowledge/base');
    const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const resolve = withdrawalResolver(key, {
      tenant: 'tenant',
      provider: 'test',
      namespace: 'space',
      keyVersion: '1',
    });
    await expect(resolve(field)).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  });
  it('keeps namespace and key identities pinned and frames source tuples without collisions', async () => {
    const { withdrawalResolver } = await import('../../storage');
    const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const a = withdrawalResolver(key, { tenant: 'tenant', provider: 'test', namespace: 'space', keyVersion: '1' });
    const b = withdrawalResolver(key, { tenant: 'other', provider: 'test', namespace: 'space', keyVersion: '1' });
    expect(await a('a:b', 'c')).not.toBe(await a('a', 'b:c'));
    expect(await a('é')).not.toBe(await a('e\u0301'));
    expect(await a('a')).not.toBe(await b('a'));
    await store.transaction(async tx => {
      await tx.withdrawals!.provision('tenant');
      await expect(tx.withdrawals!.provision('other')).rejects.toThrow();
    });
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
  it('distinguishes a removed withdrawn note from an ordinary deletion without revealing unreadable notes', async () => {
    await provision();
    const { id } = await store.addNote({ pageId, text: 'test', stampScopeIds: [scopeId], mentions: [], provenance });
    await store.removeNote({ id, deletedBy: provenance.author, provenance });
    const read = { addresses: ['org:acme'], prefixes: [], children: [] };
    expect(await store.getNote({ id, read })).toBeNull();
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'gone', entities: [{ kind: 'note', id }], sources: [] }),
    );
    expect(await store.getNote({ id, read: { ...read, addresses: [] } })).toBeNull();
    await expect(store.getNote({ id, read })).rejects.toMatchObject(denied);
    await expect(store.getNote({ id, read: 'all', includeDeleted: true })).rejects.toMatchObject(denied);
  });
  it('serializes restore after a marker and rolls back both marker and removal on failure', async () => {
    await provision();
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
    await provision();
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
  async function leased(deadline?: number) {
    await provision();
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
      {
        bindings: [{ id: 'b', importer: 'notes', target: 'org:acme#docs', settings: {}, credentials: {} }],
        leaseMs: 90000,
        flushBudgetMs: 45000,
      },
    );
    const run = await host.startRun('b', { deadline });
    if (run.status !== 'started') throw new Error('not started');
    const ops: KnowledgeImporterOp[] = [
      { op: 'upsert', item: { sourceId: 'source', title: 'Title', body: 'payload' } },
    ];
    const flush = {
      runId: run.runId,
      generation: run.generation,
      seq: run.lastSeq + 1,
      ops,
      digest: await knowledgeImporterFlushDigest({ ops }),
    };
    return { host, flush };
  }
  it('records guarded refusals without losing valid writes or storing withdrawn inputs', async () => {
    const { host, flush } = await leased();
    const invalid = (sourceId: string): KnowledgeImporterOp => ({
      op: 'upsert',
      item: { sourceId, title: 'bad', body: 'private body', key: 'bad|key' },
    });
    const ops = [...flush.ops, invalid('invalid')];
    const result = await host.flush({ ...flush, ops, digest: await knowledgeImporterFlushDigest({ ops }) });
    expect(result.refused).toMatchObject([{ sourceId: 'invalid', reason: 'invalid' }]);
    expect(await sibling.importers!.getNode('b', 'source')).toBeTruthy();
    const rows = await sibling.importers!.listRefusals!('b');
    expect(rows.items).toMatchObject([{ sourceId: 'invalid', runId: flush.runId }]);
    expect(JSON.stringify(rows)).not.toContain('private body');
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'hidden', entities: [], sources: [source('hidden')] }),
    );
    const hidden = [invalid('hidden')];
    await expect(
      host.flush({
        ...flush,
        seq: flush.seq + 1,
        ops: hidden,
        digest: await knowledgeImporterFlushDigest({ ops: hidden }),
      }),
    ).rejects.toMatchObject({ cause: denied });
    expect(await sibling.importers!.listRefusals!('b')).toEqual(rows);
  });
  it('keeps refusal access private and rejects writes for a different binding', async () => {
    const { flush } = await leased();
    const { verifiedImportFlush } = await import('../../storage/domains/knowledge/withdrawal');
    const input = { bindingId: 'b', importer: 'notes', runId: flush.runId, refused: [], accepted: [] };
    await store.transaction(async tx => {
      const rows = tx.importers!;
      await expect(rows.recordRefusals!(input)).rejects.toMatchObject({ name: 'KnowledgeUnsupportedCapabilityError' });
      await expect(rows.listRefusals!('b')).rejects.toMatchObject({ name: 'KnowledgeUnsupportedCapabilityError' });
      await rows.lockWriterGuard('update');
      await rows.lockRun(flush.runId);
      const verified = await verifiedImportFlush(tx, flush, async id => id);
      await expect(verified!.recordRefusals!({ ...input, bindingId: 'other' })).rejects.toMatchObject(uncertain);
      await expect(verified!.recordRefusals!({ ...input, runId: 'other' })).rejects.toMatchObject(uncertain);
    });
  });
  it.each(['move', 'remove'])('rolls back a denied leased %s and records a failed run', async action => {
    const { host, flush } = await leased();
    const first: KnowledgeImporterOp[] = [
      ...flush.ops,
      { op: 'upsert', item: { sourceId: 'parent', title: 'Parent', body: 'parent' } },
    ];
    await host.flush({ ...flush, ops: first, digest: await knowledgeImporterFlushDigest({ ops: first }) });
    const before = await sibling.importers!.getNode('b', 'source');
    expect(before).toBeTruthy();
    const ops: KnowledgeImporterOp[] = [
      { op: 'upsert', item: { sourceId: 'rollback', title: 'Rollback', body: 'test' } },
      action === 'move'
        ? { op: 'upsert', item: { sourceId: 'source', title: 'Title', body: 'move', parent: 'parent' } }
        : { op: 'remove', sourceId: 'source' },
    ];
    await expect(
      host.flush({ ...flush, ops, seq: flush.seq + 1, digest: await knowledgeImporterFlushDigest({ ops }) }),
    ).rejects.toMatchObject({ cause: uncertain });
    expect(await sibling.importers!.getNode('b', 'rollback')).toBeNull();
    expect(await sibling.importers!.getNode('b', 'source')).toEqual(before);
    expect(
      await host.finishRun({
        runId: flush.runId,
        generation: flush.generation,
        lastSeq: flush.seq,
        outcome: 'failed',
        backlog: false,
        error: { code: 'importer_error' },
      }),
    ).toMatchObject({ outcome: 'failed', lastSeq: flush.seq });
    expect((await sibling.importers!.getRun(flush.runId))?.status).toBe('failed');
    expect(await host.startRun('b')).toMatchObject({ status: 'started' });
  });
  it('excludes live leases and projects only running IDs after locked registration', async () => {
    const { host, flush } = await leased();
    expect(await host.startRun('b')).toMatchObject({ status: 'skipped' });
    const { verifiedRunningImportIds } = await import('../../storage/domains/knowledge/withdrawal');
    await store.transaction(async tx => {
      await expect(verifiedRunningImportIds(tx, 'b')).rejects.toMatchObject(uncertain);
      await tx.importers!.lockWriterGuard('share');
      await expect(verifiedRunningImportIds(tx, 'b')).rejects.toMatchObject(uncertain);
      await tx.importers!.registerBinding({ id: 'b', importer: 'notes', target: 'org:acme#docs' });
      await expect(verifiedRunningImportIds(tx, 'other')).rejects.toMatchObject(uncertain);
      expect(await verifiedRunningImportIds(tx, 'b')).toEqual([flush.runId]);
      await expect(tx.importers!.listRuns('b')).rejects.toMatchObject(uncertain);
      await expect(tx.importers!.getRun(flush.runId)).rejects.toMatchObject(uncertain);
    });
  });
  it('recovers an expired lease without opening run history', async () => {
    const { host, flush } = await leased(1);
    // A live row can sit behind more than the default 50 most recent attempts.
    await sibling.transaction(async tx => {
      for (let i = 0; i < 51; i++)
        await tx.importers!.startRun({ bindingId: 'b', runId: crypto.randomUUID(), generation: flush.generation });
    });
    const next = await host.startRun('b');
    expect(next.status).toBe('started');
    expect(next.runId).not.toBe(flush.runId);
    expect((await sibling.importers!.getRun(flush.runId))?.status).toBe('failed');
    await expect(store.importers!.listRuns('b')).rejects.toMatchObject(uncertain);
    await expect(store.importers!.getRun(flush.runId)).rejects.toMatchObject(uncertain);
  });
  it('paginates visible repair sources across withdrawals and fences link revisions', async () => {
    const { flush } = await leased();
    const { verifiedImportFlush } = await import('../../storage/domains/knowledge/withdrawal');
    const bodyLinks = [{ ref: 'docs', toPageId: pageId, count: 1 }];
    await store.sequences!.markSequence({ pageId, orderBy: 'position' });
    for (const externalId of ['one', 'two', 'three', 'four'])
      await store.sequences!.upsertItem({
        sequenceId: pageId,
        externalId,
        body: 'text',
        writtenBy: 'agent:test',
        resolvedSchema: null,
        bodyLinks,
      });
    const input = { toPageIds: [pageId] };
    const all = await sibling.sequences!.listItemLinkSources(input);
    expect(all).toHaveLength(4);
    const hidden = await store.sequences!.getItem({ sequenceId: pageId, id: all[1]!.itemId, read: 'all' });
    const hide = async () =>
      store.transaction(tx =>
        tx.withdrawals!.mark({
          groupId: 'item',
          entities: [{ kind: 'item', id: pageId, externalId: hidden!.externalId }],
          sources: [],
        }),
      );
    await hide();
    const repair = async (tx: KnowledgeStorage) =>
      (await verifiedImportFlush(tx, flush, async id => id))!.storage.sequences!;
    await store.transaction(async tx => {
      await expect(tx.sequences!.listItemLinkSources(input)).rejects.toMatchObject(uncertain);
      const items = await repair(tx);
      const first = await items.listItemLinkSources({ ...input, limit: 2 });
      expect(first).toEqual([all[0], all[2]]);
      expect(await items.listItemLinkSources({ ...input, limit: 2, after: first[1] })).toEqual([all[3]]);
      const revisions = await items.getItemLinkRevisions({ sequenceId: pageId, itemIds: all.map(row => row.itemId) });
      expect(revisions.has(hidden!.id)).toBe(false);
      const write = { ...all[0]!, expectedVersion: 1, expectedLinkRevision: revisions.get(all[0]!.itemId)!, bodyLinks };
      expect(await items.replaceItemLinks(write)).toBe(true);
      expect(await items.replaceItemLinks(write)).toBe(false);
    });
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'timeline', entities: [ref(pageId).entity], sources: [] }),
    );
    await store.transaction(async tx => {
      const items = await repair(tx);
      expect(await items.listItemLinkSources(input)).toEqual([]);
      expect(await items.replaceItemLinks({ ...all[0]!, expectedVersion: 1, expectedLinkRevision: 1, bodyLinks })).toBe(
        false,
      );
    });
  });
  it('replays a leased flush only for its verified binding without exposing run or flush reads', async () => {
    const { host, flush } = await leased();
    const run = flush;
    const receipt = await host.flush(flush);
    expect(await host.flush(flush)).toEqual(receipt);
    expect((await sibling.importers!.getRun(run.runId))?.lastSeq).toBe(flush.seq);
    await expect(store.importers!.getRun(run.runId)).rejects.toMatchObject(uncertain);
    await expect(store.importers!.getFlush(run.runId, run.generation, flush.seq)).rejects.toMatchObject(uncertain);
    const { verifiedImportFlush } = await import('../../storage/domains/knowledge/withdrawal');
    const check = vi.fn(async (bindingId: string) => bindingId);
    const read = () => store.transaction(tx => verifiedImportFlush(tx, flush, check));
    expect((await read())?.stored?.receipt).toEqual(receipt);
    expect(check).toHaveBeenCalledWith('b');
    const hidden = await store.createPage({ parentId: scopeId, name: 'Hidden', provenance });
    const child = await store.createPage({ parentId: hidden.id, name: 'Nested', provenance });
    const visible = await store.createPage({ parentId: scopeId, name: 'Visible', provenance });
    for (const row of [hidden, child, visible])
      await store.replacePageBodyLinks({ pageId: row.id, links: [{ ref: 'docs', toPageId: pageId, count: 1 }] });
    const links = { toPageIds: [pageId] };
    expect(await sibling.listPageBodyLinkSources(links)).toHaveLength(3);
    await store.transaction(tx =>
      tx.withdrawals!.mark({ groupId: 'elsewhere', entities: [ref(hidden.id).entity], sources: [] }),
    );
    await store.transaction(async tx => {
      const view = (await verifiedImportFlush(tx, flush, check))!.storage;
      expect(await view.listPageBodyLinkSources(links)).toEqual([visible.id]);
      await expect(tx.listPageBodyLinkSources(links)).rejects.toMatchObject(uncertain);
      await expect(tx.getLastChildPositions!({ parentIds: [scopeId] })).rejects.toMatchObject(uncertain);
    });
    const next: KnowledgeImporterOp[] = [{ op: 'upsert', item: { sourceId: 'new', title: 'Next', body: 'more' } }];
    expect(
      (
        await host.flush({
          ...flush,
          seq: flush.seq + 1,
          ops: next,
          digest: await knowledgeImporterFlushDigest({ ops: next }),
        })
      ).refused,
    ).toEqual([]);
    check.mockResolvedValue('other');
    await expect(read()).rejects.toMatchObject(uncertain);
    await store.transaction(tx => tx.withdrawals!.mark({ groupId: 'g', entities: [], sources: [source('source')] }));
    await expect(host.flush(flush)).rejects.toMatchObject({ cause: denied });
  });
  it('does not interpose on an ordinary unbound importer transaction', async () => {
    const plain = (await new InMemoryStore().getStore('knowledge'))!;
    const { verifiedImportFlush } = await import('../../storage/domains/knowledge/withdrawal');
    const check = vi.fn(async (bindingId: string) => bindingId);
    expect(
      await plain.transaction(tx =>
        verifiedImportFlush(tx, { runId: 'plain', generation: 0, seq: 1, digest: 'unused' }, check),
      ),
    ).toBeUndefined();
    expect(check).not.toHaveBeenCalled();
  });
  it.each([source('seq'), source('seq', 'i')])('refuses a sequence-only flush for denied source %s', async key => {
    await provision();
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

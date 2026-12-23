import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import type { KnowledgeSchemaPredecessors } from '@mastra/core/knowledge';
import { MastraCompositeStore } from '@mastra/core/storage';
import type { KnowledgePage } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';
import { KnowledgePG } from './index';

const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
const schemaName = `restore_page_${process.pid}`;
const pool = new Pool({ connectionString });
const otherPool = new Pool({ connectionString, application_name: schemaName });
const other = new KnowledgePG({ pool: otherPool, schemaName });
const storage = new PostgresStore({ id: 'restore', pool, schemaName, disableInit: true });
const scopes = knowledgeMemoryScopes();
const host = new Knowledge({
  storage,
  scopes,
  propertySchemas: { ticket: { propertiesSchema: { type: 'object', properties: { count: { type: 'number' } } } } },
});
const scope = 'org:demo';
const provenance = { author: 'sam' };
const create = async (path: string, body = 'original') =>
  (await host.upsertPage({ scope, path, name: path, body })).page;
const remove = async (page: KnowledgePage) => (await host.removePage({ id: page.id, expectedVersion: page.version }))!;
const input = (page: KnowledgePage) => ({
  id: page.id,
  expectedVersion: page.version,
  author: 'sam',
  check: async () => 'allow' as const,
});
const restore = (page: KnowledgePage) => host.restoreDeletedPage(input(page));
const note = (page: KnowledgePage) => ({
  pageId: page.id,
  stampScopeIds: [page.scopeId],
  text: 'attached',
  mentions: [],
  provenance,
});
beforeAll(async () => {
  await pool.query(`CREATE SCHEMA ${schemaName}`);
  await (await storage.getStore('knowledge'))!.init();
});
afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
  await Promise.all([pool.end(), otherPool.end()]);
});

it('restores the original record, notes, both link directions and activity but not pins', async () => {
  const store = await host.getStorage();
  const peer = await create('peer', '[[org:demo#ticket]]');
  const { page } = await host.upsertPage({
    scope,
    path: 'ticket',
    name: 'Ticket',
    body: `[[${peer.id}]]`,
    schema: 'ticket',
    properties: { count: 3 },
  });
  const saved = await store.addNote(note(page));
  await store.addPinAudience({ pageId: page.id, audience: [page.scopeId], createdBy: 'sam' });
  const links = () => store.listPageLinks({ pageIds: [page.id], read: 'all' });
  expect(await links()).toHaveLength(2);
  const deleted = await remove(page);
  expect(await links()).toHaveLength(0);
  await expect(new Knowledge({ storage, scopes }).restoreDeletedPage(input(deleted))).rejects.toMatchObject({
    reason: 'schema_invalid',
  });
  const restored = await restore(deleted);
  expect(restored).toMatchObject({
    id: page.id,
    version: deleted.version + 1,
    body: page.body,
    properties: { count: 3 },
    createdBy: page.createdBy,
  });
  expect(await store.getNote({ id: saved.id, read: 'all' })).toMatchObject({ text: 'attached' });
  expect(await links()).toHaveLength(2);
  expect((await store.listPins({ pageIds: [page.id], audience: 'all', read: 'all' })).pins).toEqual([]);
  expect((await store.listPageActivity({ pageId: page.id, read: 'all' })).events.map(e => e.action)).toContain(
    'page-restored',
  );
  await expect(restore(deleted)).rejects.toMatchObject({ reason: 'changed' });
});

it('restores a page bound to a listed earlier schema definition and refuses an unlisted one', async () => {
  const open = (
    extra: Record<string, { type: 'string' }>,
    schemaPredecessors?: Record<string, KnowledgeSchemaPredecessors>,
  ) =>
    new Knowledge({
      storage,
      scopes,
      propertySchemas: {
        order: {
          strict: true,
          revision: 'v1',
          types: {
            sale: {
              label: 'Sale',
              propertiesSchema: {
                type: 'object',
                properties: { count: { type: 'number' }, ...extra },
                required: ['count'],
              },
            },
          },
        },
      },
      ...(schemaPredecessors && { schemaPredecessors }),
    });
  const facts = { schema: 'order', type: 'sale', properties: { count: 1 } };
  const added = { note: { type: 'string' as const } };
  const { page } = await open({}).upsertPage({ scope, path: 'order', name: 'Order', ...facts });
  const { page: later } = await open(added).upsertPage({ scope, path: 'later', name: 'Later', ...facts });
  const current = later.schemaBinding!.fingerprint;
  const binding = page.schemaBinding!;
  expect(binding.fingerprint).not.toBe(current);
  const deleted = await remove(page);

  const unlisted = { order: { current, bindings: [{ ...binding, fingerprint: 'unlisted' }] } };
  for (const predecessors of [undefined, unlisted])
    await expect(open(added, predecessors).restoreDeletedPage(input(deleted))).rejects.toMatchObject({
      reason: 'schema_invalid',
    });

  const listed = { order: { current, bindings: [binding] } };
  expect(await open(added, listed).restoreDeletedPage(input(deleted))).toMatchObject({
    id: page.id,
    version: deleted.version + 1,
    properties: { count: 1 },
    schemaBinding: binding,
  });
});

it('requires a live parent and restores a sequence child in place', async () => {
  const store = await host.getStorage();
  const parent = await create('parent');
  await store.sequences!.markSequence({ pageId: parent.id, orderBy: 'position' });
  const child = await create('parent/child');
  const items = async () => (await store.sequences!.listItems({ sequenceId: parent.id, read: 'all', limit: 10 })).items;
  const [original] = await items();
  const gone = await remove(child);
  const root = (await host.removePage({ id: parent.id }))!;
  await expect(restore(gone)).rejects.toMatchObject({ reason: 'parent_missing' });
  await restore(root);
  expect(await items()).toEqual([]);
  await restore(gone);
  expect(await items()).toMatchObject([{ id: original!.id, position: original!.position }]);
});

it('refuses stale versions, revoked access, importer replacements, occupied paths and merges', async () => {
  const store = await host.getStorage();
  const page = await create('taken');
  const deleted = await remove(page);
  await expect(restore(page)).rejects.toMatchObject({ reason: 'changed' });
  for (const reason of ['access_denied', 'replaced'] as const) {
    await expect(host.restoreDeletedPage({ ...input(deleted), check: async () => reason })).rejects.toMatchObject({
      name: 'KnowledgePageRestoreError',
      reason,
    });
  }
  const next = await create('taken', 'new owner');
  await expect(restore(deleted)).rejects.toMatchObject({ reason: 'key_reused' });
  expect(await store.getPage({ id: next.id, read: 'all' })).toMatchObject({ body: 'new owner', version: next.version });
  const source = await create('source');
  await store.mergePages({ sourceId: source.id, sourceVersion: source.version, targetId: next.id, provenance });
  await expect(restore({ ...source, version: source.version + 1 })).rejects.toMatchObject({ reason: 'merged' });
});

it.each(['delete', 'create', 'note'])(
  'serializes a racing %s behind the locked restore',
  async race => {
    const deleted = await remove(await create(`race-${race}`));
    let writer: Promise<unknown> | undefined;
    const restored = await host.restoreDeletedPage({
      ...input(deleted),
      check: async () => {
        const write =
          race === 'note'
            ? other.addNote(note(deleted))
            : race === 'create'
              ? other.createPage({ parentId: deleted.parentId!, key: deleted.key!, name: 'replacement', provenance })
              : other.deletePage({ id: deleted.id, expectedVersion: deleted.version, deletedBy: 'sam' });
        writer = write.catch((error: unknown) => error);
        await vi.waitFor(
          async () => {
            const result = await pool.query(
              'SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND cardinality(pg_blocking_pids(pid))>0',
              [schemaName],
            );
            expect(result.rows.length).toBeGreaterThan(0);
          },
          { timeout: 4000 },
        );
        return 'allow';
      },
    });
    const result = await writer;
    if (race === 'note') expect(result).toMatchObject({ pageId: deleted.id, text: 'attached' });
    else
      expect(result).toMatchObject({
        name: race === 'create' ? 'KnowledgePageKeyConflictError' : 'KnowledgeConflictError',
      });
    expect(await other.getPage({ id: deleted.id, read: 'all' })).toEqual(restored);
  },
  10000,
);

it('restores a page in a store-declared scope as the first call on a new instance', async () => {
  const coldSchema = `${schemaName}_cold`;
  await pool.query(`CREATE SCHEMA ${coldSchema}`);
  try {
    const cold = new PostgresStore({ id: 'restore-cold', pool, schemaName: coldSchema, disableInit: true });
    const store = (await cold.getStore('knowledge'))!;
    await store.init();
    vi.spyOn(store, 'getScopeDeclarations').mockResolvedValue({ 'partner:$name': {} });
    const { scope: partner } = await store.materializeScope({
      address: 'partner:acme',
      declaration: 'partner:$name',
      name: 'Acme',
      provenance,
    });
    const page = await store.createPage({
      parentId: partner.id,
      key: 'plan',
      name: 'Plan',
      body: 'original',
      provenance,
    });
    const deleted = await new Knowledge({ storage: cold, scopes }).removePage({
      id: page.id,
      expectedVersion: page.version,
    });
    const restored = await new Knowledge({ storage: cold, scopes }).restoreDeletedPage(input(deleted!));
    expect(restored).toMatchObject({ id: page.id, version: deleted!.version + 1, body: 'original' });
    expect(await store.getPage({ id: page.id, read: 'all' })).toEqual(restored);
  } finally {
    await pool.query(`DROP SCHEMA ${coldSchema} CASCADE`);
  }
});

it('rolls back with an outer journal transaction and reports only committed restores', async () => {
  const deleted = await remove(await create('journal'));
  const store = await host.getStorage();
  const changed = vi.fn();
  const stop = host.onChange(changed);
  try {
    await expect(
      store.transaction(async tx => {
        const nested = new Knowledge({
          storage: new MastraCompositeStore({ id: 'journal', domains: { knowledge: tx } }),
          scopes,
        });
        await nested.restoreDeletedPage(input(deleted));
        throw new Error('journal failed');
      }),
    ).rejects.toThrow('journal failed');
    expect(changed).not.toHaveBeenCalled();
    const restored = await restore(deleted);
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ kind: 'page', op: 'restore', pageId: restored.id }));
  } finally {
    stop();
  }
});

it('restores a page with more linking pages than one refresh covers and keeps the outer transaction usable', async () => {
  const target = await create('popular');
  for (let i = 0; i < 101; i++) await create(`popular-source-${i}`, `[[${target.id}]]`);
  const deleted = await remove(target);
  const store = await host.getStorage();
  let warn!: ReturnType<typeof vi.spyOn>;
  const restored = await store.transaction(async tx => {
    const nested = new Knowledge({
      storage: new MastraCompositeStore({ id: 'journal', domains: { knowledge: tx } }),
      scopes,
    });
    warn = vi.spyOn(nested['logger'], 'warn').mockImplementation(() => {});
    const page = await nested.restoreDeletedPage(input(deleted));
    await tx.addNote(note(page));
    return page;
  });
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/reindexLinks\(\) to repair: .*At least 1 more pages/),
  );
  expect(await store.getPage({ id: target.id, read: 'all' })).toEqual(restored);
  expect((await store.listNotes({ pageId: target.id, read: 'all' })).notes).toHaveLength(1);
  await host.reindexLinks();
  const incoming = await store.listPageLinks({ pageIds: [target.id], read: 'all', direction: 'in', limit: 200 });
  expect(incoming).toHaveLength(101);
}, 60000);

it('restores a page when 100 pages share its name', async () => {
  const named = async (i: number) =>
    (await host.upsertPage({ scope, path: `shared-${i}`, name: 'Shared', body: 'original' })).page;
  for (let i = 0; i < 99; i++) await named(i);
  const deleted = await remove(await named(99));
  const warn = vi.spyOn(host['logger'], 'warn').mockImplementation(() => {});
  try {
    const restored = await restore(deleted);
    expect(restored).toMatchObject({ id: deleted.id, version: deleted.version + 1 });
    expect(await (await host.getStorage()).getPage({ id: deleted.id, read: 'all' })).toEqual(restored);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/reindexLinks\(\) to repair: .*More than 99 pages are named "Shared"/),
    );
  } finally {
    warn.mockRestore();
  }
}, 60000);

it('rolls back when the link refresh fails for any other reason', async () => {
  const deleted = await remove(await create('refresh-failure'));
  await expect(
    host.restoreDeletedPage({
      ...input(deleted),
      check: async ({ storage: tx }) => {
        vi.spyOn(tx, 'listPageBodyLinkSources').mockRejectedValue(new Error('connection lost'));
        return 'allow';
      },
    }),
  ).rejects.toThrow('connection lost');
  expect((await (await host.getStorage()).getPage({ id: deleted.id, read: 'all' }))?.version).toBe(deleted.version);
});

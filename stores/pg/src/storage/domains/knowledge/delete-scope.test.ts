import { Knowledge } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

const pool = new Pool({ connectionString: process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString });
const schemas: string[] = [];
afterAll(async () => {
  for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await pool.end();
});

async function setup(id: string) {
  const schemaName = `knowledge_delete_scope_${process.pid}_${id}`;
  schemas.push(schemaName);
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  const storage = new PostgresStore({ id, pool, schemaName });
  const knowledge = new Knowledge({
    storage,
    scopes: { 'docs:$orgId': { access: [{ principal: 'self', role: 'owner' }] } },
  });
  const { page } = await knowledge.upsertPage({
    scope: 'docs:acme',
    path: 'guide/install',
    name: 'Install',
    body: 'Old installation guide',
  });
  const store = await knowledge.getStorage();
  const [scope] = await store.getScopesByAddress(['docs:acme']);
  expect(scope).toBeDefined();
  expect(page.scopeId).toBe(scope!.id);
  return { knowledge, store, scope: scope!, page, schemaName };
}

describe('host-only Knowledge scope deletion on PostgreSQL', () => {
  it('refreshes incoming links after deletion and recreation', async () => {
    const { knowledge, store, page } = await setup('incoming_links');
    const source = await knowledge.upsertPage({
      scope: 'docs:other',
      path: 'source',
      name: 'Source',
      body: 'See [[docs:acme#guide/install]].',
    });
    expect(await store.listPageLinks({ pageIds: [source.page.id], read: 'all' })).toHaveLength(1);
    await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:test' });
    expect(await store.listPageLinks({ pageIds: [source.page.id], read: 'all' })).toEqual([]);
    const fresh = await knowledge.upsertPage({ scope: 'docs:acme', path: 'guide/install', name: 'Install' });
    expect(fresh.page.id).not.toBe(page.id);
    expect(await store.listPageLinks({ pageIds: [source.page.id], read: 'all' })).toEqual([
      { fromPageId: source.page.id, toPageId: fresh.page.id, kind: 'body', count: 1 },
    ]);
  });

  it('scans confirmed children only once more across deletion batches', async () => {
    const { knowledge, store, scope } = await setup('bounded_batches');
    for (let index = 0; index < 498; index++) {
      await store.createPage({ parentId: scope.id, name: `Page ${index}`, provenance: { author: 'host:test' } });
    }
    const transaction = store.transaction.bind(store);
    const counts: number[] = [];
    const transactions = vi.spyOn(store, 'transaction').mockImplementation(fn =>
      transaction(async tx => {
        const pages = vi.spyOn(tx, 'listChildPages');
        const scopes = vi.spyOn(tx, 'listChildScopes');
        try {
          return await fn(tx);
        } finally {
          counts.push(pages.mock.calls.length, scopes.mock.calls.length);
          pages.mockRestore();
          scopes.mockRestore();
        }
      }),
    );
    try {
      await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 501, author: 'host:test' });
      expect(counts.length).toBeGreaterThanOrEqual(4);
      expect(Math.max(...counts)).toBeLessThanOrEqual(500);
    } finally {
      transactions.mockRestore();
    }
  }, 60_000);

  it('uses the host author when none is supplied', async () => {
    const { knowledge } = await setup('default_author');
    expect(await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3 })).toMatchObject({
      status: 'completed',
      deletedBy: 'host',
      deleted: 3,
    });
  });

  it('excludes retired scopes from declaration changes', async () => {
    const { knowledge, store, scope } = await setup('retired_declarations');
    await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3 });
    expect(await store.listScopeDeclarations()).toEqual([]);
    const check = vi.fn();
    expect(await store.renameScopeDeclaration({ from: 'docs:$orgId', to: 'docs:$tenantId', check })).toBe(0);
    expect((await store.getPage({ id: scope.id, read: 'all' }))?.declaration).toBe('docs:$orgId');
  });

  it('keeps a child created after confirmation and its ancestors', async () => {
    const { knowledge, store, scope, page } = await setup('late_child');
    const sibling = await knowledge.upsertPage({ scope: 'docs:acme', path: 'disposable', name: 'Disposable' });
    const transaction = store.transaction.bind(store);
    let childId = '';
    const gate = vi.spyOn(store, 'transaction').mockImplementationOnce(async callback => {
      const child = await store.createPage({
        parentId: page.id,
        name: 'Arrived after confirmation',
        provenance: { author: 'host:writer' },
      });
      childId = child.id;
      return transaction(callback);
    });
    try {
      await expect(
        knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 4, author: 'host:test' }),
      ).resolves.toMatchObject({ deleted: 1, kept: 4 });
      for (const id of [scope.id, page.parentId!, page.id, childId]) {
        const kept = await store.getPage({ id, read: 'all' });
        expect(kept).not.toBeNull();
        expect(kept?.deletedAt).toBeFalsy();
      }
      expect((await store.getPage({ id: sibling.page.id, read: 'all' }))?.deletedAt).toBeTruthy();
    } finally {
      gate.mockRestore();
    }
  });

  it('waits at the structural fence before deleting a scope with an uncommitted move', async () => {
    const { knowledge, store, scope, page, schemaName } = await setup('forced_move');
    const moved = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const move = store.transaction(async tx => {
      await tx.movePage({
        id: page.id,
        expectedVersion: page.version,
        parentId: scope.id,
        provenance: { author: 'host:race' },
      });
      moved.resolve();
      await release.promise;
    });
    // Surface an unexpected move failure instead of leaving the barrier unresolved.
    void move.catch(moved.reject);
    await moved.promise;
    const deletion = knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:race' });
    void deletion.catch(() => {});
    try {
      const key = `"${schemaName}"."mastra_knowledge_pages":structure`;
      await vi.waitFor(
        async () => {
          const { rows } = await pool.query(
            `SELECT mode FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND classid = ((hashtext($1)::bigint >> 32) & 4294967295)::oid
            AND objid = (hashtext($1)::bigint & 4294967295)::oid AND objsubid = 1`,
            [key],
          );
          expect(rows).toEqual([{ mode: 'ExclusiveLock' }]);
        },
        { timeout: 2000, interval: 10 },
      );
    } finally {
      release.resolve();
      await Promise.allSettled([move, deletion]);
    }
    await move;
    await expect(deletion).rejects.toThrow(/version conflict/);
    expect((await store.getPage({ id: page.id, read: 'all' }))?.parentId).toBe(scope.id);
    expect(await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:race' })).toMatchObject({
      deleted: 3,
      kept: 0,
    });
    expect(await store.getScopesByAddress(['docs:acme'])).toEqual([]);
    expect((await store.getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeTruthy();
  });

  it.each(['child scope', 'same-scope move', 'cross-scope move'])(
    'preserves live parents during 200 deletion races with %s',
    async operation => {
      const { knowledge, store, schemaName } = await setup(
        `race_${operation.replaceAll(' ', '_').replaceAll('-', '_')}`,
      );
      const provenance = { author: 'host:race' };
      for (let iteration = 0; iteration < 200; iteration++) {
        const address = `docs:race${iteration}`;
        const { scope } = await store.materializeScope({
          address,
          declaration: 'docs:$orgId',
          name: address,
          provenance,
        });
        const parent = await store.createPage({ parentId: scope.id, name: 'Parent', provenance });
        const inner = await store.createPage({ id: `z-${iteration}`, parentId: parent.id, name: 'Inner', provenance });
        await store.createPage({
          id: `a-${iteration}`,
          parentId: inner.id,
          name: 'Descendant sorts first',
          provenance,
        });
        const destination =
          operation === 'cross-scope move'
            ? (
                await store.materializeScope({
                  address: `docs:other${iteration}`,
                  declaration: 'docs:$orgId',
                  name: 'Other',
                  provenance,
                })
              ).scope
            : scope;
        const results = await Promise.allSettled([
          knowledge.deleteScope({ scope: address, expectedPages: 4, author: 'host:race' }),
          operation === 'child scope'
            ? store.materializeScope({
                address: `team:child${iteration}`,
                declaration: 'team:$teamId',
                name: 'Child',
                parentId: inner.id,
                provenance,
              })
            : store.movePage({ id: inner.id, expectedVersion: inner.version, parentId: destination.id, provenance }),
        ]);
        for (const result of results) {
          if (result.status === 'rejected') {
            expect(String(result.reason)).not.toMatch(/deadlock|40P01|lock timeout/i);
            expect(String(result.reason)).toMatch(
              /not found|deleted|conflict|changed|children|live|expected|Scope has \d+ eligible pages, not \d+; confirm the current count/i,
            );
          }
        }
        const { rows } = await pool.query(
          `SELECT p.id FROM "${schemaName}".mastra_knowledge_pages p LEFT JOIN "${schemaName}".mastra_knowledge_pages parent ON parent.id=p."parentId" WHERE p."deletedAt" IS NULL AND p."parentId" IS NOT NULL AND (parent.id IS NULL OR parent."deletedAt" IS NOT NULL)`,
        );
        expect(rows).toEqual([]);
      }
    },
    180_000,
  );
  it.each([false, true])(
    'keeps structural lock state correct after savepoint rollback (outer lock: %s)',
    async outerLock => {
      const { store, page, scope, schemaName } = await setup(`savepoint_${outerLock}`);
      const key = `"${schemaName}"."mastra_knowledge_pages":structure`;
      const canDelete = async () => {
        const { rows } = await pool.query('SELECT pg_try_advisory_xact_lock(hashtext($1)::bigint) AS acquired', [key]);
        return rows[0].acquired;
      };
      await store.transaction(async tx => {
        if (outerLock) await tx.lockStructure();
        await expect(
          tx.transaction(async nested => {
            await nested.movePage({
              id: page.id,
              expectedVersion: page.version,
              parentId: scope.id,
              provenance: { author: 'host:test' },
            });
            throw new Error('roll back nested move');
          }),
        ).rejects.toThrow('roll back nested move');
        expect(await canDelete()).toBe(!outerLock);
        await tx.lockStructure();
        expect(await canDelete()).toBe(false);
        expect((await tx.getPage({ id: page.id, read: 'all' }))?.parentId).toBe(page.parentId);
      });
      expect(await canDelete()).toBe(true);
    },
  );

  it('retires the scope identity and records the original deletion target', async () => {
    const { knowledge, store, scope, page } = await setup('retire');
    const result = await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:test' });
    expect(result).toMatchObject({
      scope: 'docs:acme',
      scopeId: scope.id,
      deletedBy: 'host:test',
      deleted: 3,
      kept: 0,
    });
    expect(await store.getScopesByAddress(['docs:acme'])).toEqual([]);
    expect((await store.getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeTruthy();

    const fresh = await knowledge.upsertPage({ scope: 'docs:acme', path: 'new', name: 'New page' });
    expect(fresh.page.scopeId).not.toBe(scope.id);
    const live = await store.listPages({ scopeId: fresh.page.scopeId, read: 'all' });
    expect(live.pages.map(p => p.id)).toEqual([fresh.page.id]);
  });

  it('keeps nested scopes, their descendants and their ancestors', async () => {
    const { knowledge, store, scope, page } = await setup('nested');
    const { scope: child } = await store.materializeScope({
      address: 'team:nested',
      declaration: 'team:$teamId',
      name: 'Nested team',
      parentId: page.id,
      provenance: { author: 'host:test' },
    });
    const nestedPage = await store.createPage({
      parentId: child.id,
      name: 'Nested content',
      provenance: { author: 'host:test' },
    });
    const sibling = await knowledge.upsertPage({ scope: 'docs:acme', path: 'disposable', name: 'Disposable' });
    const result = await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 1, author: 'host:test' });
    expect(result).toMatchObject({ deleted: 1, kept: 5, scopeId: scope.id });
    expect((await store.getPage({ id: sibling.page.id, read: 'all' }))?.deletedAt).toBeTruthy();
    for (const id of [scope.id, page.parentId!, page.id, child.id, nestedPage.id]) {
      const kept = await store.getPage({ id, read: 'all' });
      expect(kept).not.toBeNull();
      expect(kept?.deletedAt).toBeFalsy();
    }
    expect((await store.getScopesByAddress(['docs:acme']))[0]?.id).toBe(scope.id);
  });

  it('retries with a new count after the first 500-page batch commits', async () => {
    const { knowledge, store, scope } = await setup('recovery');
    for (let index = 0; index < 498; index++) {
      await store.createPage({ parentId: scope.id, name: `Page ${index}`, provenance: { author: 'host:test' } });
    }
    const transaction = store.transaction.bind(store);
    const calls = vi
      .spyOn(store, 'transaction')
      .mockImplementationOnce(transaction)
      .mockRejectedValueOnce(new Error('interrupted between batches'));
    try {
      await expect(
        knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 501, author: 'host:test' }),
      ).rejects.toThrow('interrupted between batches');
      expect(calls).toHaveBeenCalledTimes(2);
    } finally {
      calls.mockRestore();
    }
    expect((await store.getScopesByAddress(['docs:acme']))[0]?.id).toBe(scope.id);
    expect((await store.listPages({ scopeId: scope.id, read: 'all' })).pages).toEqual([]);
    await expect(
      knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 1, author: 'host:retry' }),
    ).resolves.toMatchObject({ deleted: 1, kept: 0, scopeId: scope.id });
    expect(await store.getScopesByAddress(['docs:acme'])).toEqual([]);
  }, 60_000);

  it.each(['address', 'child'] as const)(
    'keeps retired history host-only after recreation with a %s grant',
    async grant => {
      const { knowledge, store, scope } = await setup(`history_${grant}`);
      const { scope: parent } = await store.materializeScope({
        address: 'org:parent',
        declaration: 'org:$orgId',
        name: 'Parent',
        provenance: { author: 'host:test' },
      });
      await store.materializeScope({
        address: 'docs:acme',
        declaration: 'docs:$orgId',
        name: 'Docs',
        parentId: parent.id,
        provenance: { author: 'host:test' },
      });
      const read = {
        addresses: grant === 'address' ? ['docs:acme'] : [],
        prefixes: [],
        children: grant === 'child' ? [{ declaration: 'docs:$orgId', parentId: parent.id }] : [],
      };
      const before = await store.listPageActivity({ read, scopeId: scope.id });
      expect(before.events.length).toBeGreaterThan(0);
      await knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 3, author: 'host:test' });
      const { scope: fresh } = await store.materializeScope({
        address: 'docs:acme',
        declaration: 'docs:$orgId',
        name: 'New docs',
        parentId: parent.id,
        provenance: { author: 'host:test' },
      });
      expect(fresh.id).not.toBe(scope.id);
      const historical = await store.listPageActivity({ read: 'all', scopeId: scope.id, limit: 100 });
      expect(historical.events.map(event => event.id)).toEqual(
        expect.arrayContaining(before.events.map(event => event.id)),
      );
      expect((await store.listPageActivity({ read, scopeId: scope.id })).events).toEqual([]);
      expect((await store.listPageActivity({ read, scopeId: fresh.id })).events.length).toBeGreaterThan(0);
    },
  );

  it('refuses a stale confirmation without changing any page', async () => {
    const { knowledge, store, scope, page } = await setup('count');
    await expect(knowledge.deleteScope({ scope: 'docs:acme', expectedPages: 2, author: 'host:test' })).resolves.toEqual(
      { status: 'refused', reason: 'count_changed', expectedPages: 2, actualPages: 3 },
    );
    expect((await store.getScopesByAddress(['docs:acme']))[0]?.id).toBe(scope.id);
    expect((await store.getPage({ id: page.id, read: 'all' }))?.deletedAt).toBeFalsy();
    expect((await store.listPages({ scopeId: scope.id, read: 'all' })).pages).toHaveLength(2);
  });
});

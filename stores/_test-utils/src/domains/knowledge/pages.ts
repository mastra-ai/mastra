import type {
  KnowledgePageActivityEvent,
  KnowledgePageWrite,
  KnowledgeReadScope,
  KnowledgeStorage,
} from '@mastra/core/storage';
import { knowledgePositionBetween, MAX_KNOWLEDGE_MOVE_PAGES, MAX_KNOWLEDGE_PAGE_DEPTH } from '@mastra/core/storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const host = { author: 'host' };
const alex = { author: 'agent:alex', sourceThreadId: 't1' };

const ORG = 'org:$orgId';
const TEAM = 'team:$orgId:$teamId';
const ACCOUNT = 'account:$orgId:$accountId';
const ACCOUNT_INTERNAL = 'account:$orgId:$accountId/internal';
const RESOURCE = 'resource:$resourceId';

const read = (
  addresses: string[],
  prefixes: Array<{ declaration: string; prefix: string }> = [],
  children: Array<{ declaration: string; parentId: string }> = [],
): KnowledgeReadScope => ({ addresses, prefixes, children });

const ids = (pages: Array<{ id: string }>) => pages.map(page => page.id);

async function rejectsNamed(promise: Promise<unknown>, name: string | RegExp): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error, `expected a rejection matching ${name}`).toBeInstanceOf(Error);
  const { name: actual, message } = error as Error;
  if (typeof name === 'string') expect(actual).toBe(name);
  else expect(message).toMatch(name);
}

/**
 * Shared schema-4 page-store contract (see `@mastra/core/storage` pages.ts). Every adapter runs it;
 * the in-memory store is the reference. `createStore` returns a fresh or cleared store each time.
 */
export function createKnowledgePageStoreTests(createStore: () => Promise<KnowledgeStorage> | KnowledgeStorage): void {
  describe('knowledge page store contract (schema 4)', () => {
    let store: KnowledgeStorage;

    beforeEach(async () => {
      store = await createStore();
      await store.init();
      await store.dangerouslyClearAll();
    });

    createKnowledgeManifestTests(() => store);

    const scope = async (address: string, declaration: string, parentId?: string | null) =>
      (await store.materializeScope({ address, declaration, name: address, parentId, provenance: host })).scope;
    const page = (
      parentId: string,
      name: string,
      extra: Partial<{ key: string; description: string; body: string; position: string }> = {},
    ) => store.createPage({ parentId, name, provenance: alex, ...extra });
    const move = (id: string, parentId: string) =>
      store.movePage({ id, expectedVersion: 1, parentId, provenance: host });
    const merge = (sourceId: string, targetId: string) =>
      store.mergePages({ sourceId, targetId, sourceVersion: 1, provenance: host });
    const note = (pageId: string, stampScopeIds: string[]) =>
      store.addNote({ pageId, text: 'n', stampScopeIds, mentions: [], provenance: alex });
    /**
     * Seeds `count` children under `parent` (at `depth`) for the move-cap tests: in batches on stores
     * with `applyPageWrites`, else as concurrent creates with positions worked out up front.
     */
    const seedChildren = async (
      parent: { id: string; scopeId: string },
      depth: number,
      count: number,
      prefix: string,
    ) => {
      const positions: string[] = [];
      for (let i = 0; i < count; i++) positions.push(knowledgePositionBetween(positions[i - 1]));
      const batch = store.applyPageWrites ? 1000 : 50;
      for (let start = 0; start < count; start += batch) {
        const chunk = positions.slice(start, start + batch).map((position, i) => ({ position, n: start + i }));
        if (store.applyPageWrites) {
          await store.applyPageWrites({
            writes: chunk.map(({ position, n }) => ({
              op: 'create' as const,
              id: `${prefix}-${n}`,
              scopeId: parent.scopeId,
              parentId: parent.id,
              name: `${prefix}${n}`,
              position,
              depth,
              provenance: alex,
            })),
          });
        } else {
          await Promise.all(chunk.map(({ position, n }) => page(parent.id, `${prefix}${n}`, { position })));
        }
      }
    };

    describe('scopes', () => {
      it('materializes a scope once, with its template children and keyed pages', async () => {
        const first = await store.materializeScope({
          address: 'account:acme:1',
          declaration: ACCOUNT,
          name: 'Account 1',
          children: [{ address: 'account:acme:1/internal', declaration: ACCOUNT_INTERNAL, name: 'internal' }],
          pages: [{ key: 'overview', name: 'Overview' }],
          provenance: host,
        });
        expect(first.created).toBe(true);
        expect(first.scope).toMatchObject({
          isScope: true,
          address: 'account:acme:1',
          declaration: ACCOUNT,
          parentId: null,
          version: 1,
        });
        expect(first.scope.scopeId).toBe(first.scope.id);

        const again = await store.materializeScope({
          address: 'account:acme:1',
          declaration: ACCOUNT,
          name: 'Account 1',
          children: [{ address: 'account:acme:1/internal', declaration: ACCOUNT_INTERNAL, name: 'internal' }],
          pages: [{ key: 'overview', name: 'Overview' }],
          provenance: host,
        });
        expect(again).toEqual({ scope: first.scope, created: false });

        const [internal] = await store.getScopesByAddress(['account:acme:1/internal']);
        expect(internal).toMatchObject({ parentId: first.scope.id, declaration: ACCOUNT_INTERNAL, isScope: true });
        const children = await store.listChildScopes({ parentId: first.scope.id });
        expect(ids(children.pages)).toEqual([internal!.id]);
        const overview = await store.getPageByPath({ scopeId: first.scope.id, path: ['overview'], read: 'all' });
        expect(overview).toMatchObject({ name: 'Overview', isScope: false, scopeId: first.scope.id });
      });

      it('links an unplaced scope once and never replaces its first non-null parent', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const resource = await scope('resource:u1', RESOURCE);
        expect(resource.parentId).toBeNull();
        const linked = await store.materializeScope({
          address: 'resource:u1',
          declaration: RESOURCE,
          name: 'u1',
          parentId: acme.id,
          provenance: host,
        });
        expect(linked).toMatchObject({ created: false, scope: { id: resource.id, parentId: acme.id } });
        expect(linked.parentConflict).toBeUndefined();
        const conflicting = await store.materializeScope({
          address: 'resource:u1',
          declaration: RESOURCE,
          name: 'u1',
          parentId: globex.id,
          provenance: host,
        });
        expect(conflicting.scope.parentId).toBe(acme.id);
        expect(conflicting.parentConflict).toEqual({ existingParentId: acme.id, requestedParentId: globex.id });
        expect((await store.getScopesByAddress(['resource:u1']))[0]!.parentId).toBe(acme.id);
      });

      it('accepts one concurrent first-parent placement and reports conflicts for the other writers', async () => {
        const parents = await Promise.all(
          Array.from({ length: 4 }, (_, index) => scope(`org:placement-${index}`, ORG)),
        );
        const resource = await scope('resource:u1', RESOURCE);
        const results = await Promise.all(
          parents.map((parent, index) =>
            store.materializeScope({
              address: 'resource:u1',
              declaration: RESOURCE,
              name: 'u1',
              parentId: parent.id,
              expectedParentId: parent.id,
              pages: [{ key: `writer-${index}`, name: `Writer ${index}` }],
              provenance: host,
            }),
          ),
        );
        const winners = results.filter(result => !result.parentConflict);
        expect(winners).toHaveLength(1);
        const winner = winners[0]!;
        expect(results.filter(result => result.parentConflict)).toHaveLength(3);
        for (const [index, result] of results.entries()) {
          const written = await store.getPageByPath({ scopeId: resource.id, path: [`writer-${index}`], read: 'all' });
          if (result.parentConflict) {
            expect(result.parentConflict).toEqual({
              existingParentId: winner.scope.parentId,
              requestedParentId: parents[index]!.id,
            });
            expect(written).toBeNull();
          } else {
            expect(written).toMatchObject({ name: `Writer ${index}` });
          }
        }
        expect((await store.getScopesByAddress(['resource:u1']))[0]).toMatchObject({
          id: resource.id,
          parentId: winner.scope.parentId,
        });
      });

      it.each(['different', 'unlinked'] as const)(
        'does not expand templates when the expected parent is %s',
        async expected => {
          const parent = await scope('org:acme', ORG);
          const other = await scope('org:globex', ORG);
          const account = await scope('account:acme:1', ACCOUNT, parent.id);
          const expectedParentId = expected === 'unlinked' ? null : other.id;
          const result = await store.materializeScope({
            address: 'account:acme:1',
            declaration: ACCOUNT,
            name: 'Account 1',
            expectedParentId,
            children: [{ address: 'account:acme:1/internal', declaration: ACCOUNT_INTERNAL, name: 'internal' }],
            pages: [{ key: 'overview', name: 'Overview' }],
            provenance: host,
          });
          expect(result.parentConflict).toEqual({ existingParentId: parent.id, requestedParentId: expectedParentId });
          expect(await store.getScopesByAddress(['account:acme:1/internal'])).toEqual([]);
          expect(await store.getPageByPath({ scopeId: account.id, path: ['overview'], read: 'all' })).toBeNull();
          await store.materializeScope({
            address: 'account:acme:1',
            declaration: ACCOUNT,
            name: 'Account 1',
            expectedParentId: parent.id,
            pages: [{ key: 'overview', name: 'Overview' }],
            provenance: host,
          });
          expect(await store.getPageByPath({ scopeId: account.id, path: ['overview'], read: 'all' })).not.toBeNull();
        },
      );

      it('adds template children and keyed pages declared after the scope was created', async () => {
        const account = await scope('account:acme:1', ACCOUNT);
        await store.materializeScope({
          address: 'account:acme:1',
          declaration: ACCOUNT,
          name: 'Account 1',
          children: [{ address: 'account:acme:1/internal', declaration: ACCOUNT_INTERNAL, name: 'internal' }],
          pages: [{ key: 'overview', name: 'Overview' }],
          provenance: host,
        });
        expect(await store.getScopesByAddress(['account:acme:1/internal'])).toHaveLength(1);
        expect(await store.getPageByPath({ scopeId: account.id, path: ['overview'], read: 'all' })).not.toBeNull();
      });

      it('keeps the first belongsTo parent and reports a later conflict', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const user = await scope('resource:u1', RESOURCE, acme.id);
        expect(user.parentId).toBe(acme.id);
        const later = await store.materializeScope({
          address: 'resource:u1',
          declaration: RESOURCE,
          name: 'u1',
          parentId: globex.id,
          provenance: host,
        });
        expect(later.created).toBe(false);
        expect(later.scope.parentId).toBe(acme.id);
        expect(later.parentConflict).toEqual({ existingParentId: acme.id, requestedParentId: globex.id });
      });

      it('lists root scopes and child scopes by position, paged', async () => {
        const roots = [];
        for (const name of ['a', 'b', 'c']) roots.push(await scope(`org:${name}`, ORG));
        const first = await store.listChildScopes({ parentId: null, limit: 2 });
        expect(ids(first.pages)).toEqual(ids(roots.slice(0, 2)));
        expect(first.nextCursor).toBeTruthy();
        const second = await store.listChildScopes({ parentId: null, limit: 2, cursor: first.nextCursor });
        expect(ids(second.pages)).toEqual([roots[2]!.id]);
        expect(second.nextCursor).toBeUndefined();
      });

      it('lists and counts only the child scopes a reader can see, filtered before the limit', async () => {
        const acme = await scope('org:acme', ORG);
        const hidden = await scope('team:acme:hidden', TEAM, acme.id);
        const eng = await scope('team:acme:eng', TEAM, acme.id);
        const ops = await scope('team:acme:ops', TEAM, acme.id);
        const reader = read(['org:acme', 'team:acme:eng', 'team:acme:ops']);

        // The unreadable scope comes first by position, so filtering after the limit would drop eng.
        const first = await store.listChildScopes({ parentId: acme.id, read: reader, limit: 1 });
        expect(ids(first.pages)).toEqual([eng.id]);
        const second = await store.listChildScopes({ parentId: acme.id, read: reader, cursor: first.nextCursor });
        expect(ids(second.pages)).toEqual([ops.id]);
        expect(second.nextCursor).toBeUndefined();
        // Prefix and child-of-parent grants read scopes the same way pages do.
        expect(
          ids(
            (
              await store.listChildScopes({
                parentId: acme.id,
                read: read([], [{ declaration: TEAM, prefix: 'team:acme:h' }]),
              })
            ).pages,
          ),
        ).toEqual([hidden.id]);
        expect(
          ids(
            (
              await store.listChildScopes({
                parentId: acme.id,
                read: read([], [], [{ declaration: TEAM, parentId: acme.id }]),
              })
            ).pages,
          ),
        ).toEqual([hidden.id, eng.id, ops.id]);
        // Without `read` the host still sees every child scope.
        expect(ids((await store.listChildScopes({ parentId: acme.id })).pages)).toEqual([hidden.id, eng.id, ops.id]);

        expect(
          await store.countChildScopes({ parentIds: [acme.id, acme.id, eng.id, 'missing'], read: reader }),
        ).toEqual({ [acme.id]: 2, [eng.id]: 0, missing: 0 });
        expect(await store.countChildScopes({ parentIds: [acme.id], read: 'all' })).toEqual({ [acme.id]: 3 });
        expect(await store.countChildScopes({ parentIds: [acme.id], read: read([]) })).toEqual({ [acme.id]: 0 });
        expect(await store.countChildScopes({ parentIds: [], read: reader })).toEqual({});
      });
    });

    describe('scope declaration keys', () => {
      const seed = async () => {
        await scope('org:acme', ORG);
        await scope('team:acme:eng', TEAM);
        await scope('team:acme:ops', TEAM);
        // A key that only shares a prefix with ACCOUNT, so a rename of ACCOUNT must leave it alone.
        await scope('accountx:acme:9', `${ACCOUNT}x`);
        const account = await store.materializeScope({
          address: 'account:acme:1',
          declaration: ACCOUNT,
          name: 'Account 1',
          children: [{ address: 'account:acme:1/internal', declaration: ACCOUNT_INTERNAL, name: 'internal' }],
          provenance: host,
        });
        return account.scope;
      };

      it('lists every stored declaration key with its scope count, in key order', async () => {
        await seed();
        expect(await store.listScopeDeclarations()).toEqual([
          { declaration: ACCOUNT, scopes: 1 },
          { declaration: ACCOUNT_INTERNAL, scopes: 1 },
          { declaration: `${ACCOUNT}x`, scopes: 1 },
          { declaration: ORG, scopes: 1 },
          { declaration: TEAM, scopes: 2 },
        ]);
      });

      it('renames a key and its template children, after the check sees every affected scope', async () => {
        const account = await seed();
        const seen: unknown[] = [];
        const renamed = await store.renameScopeDeclaration({
          from: ACCOUNT,
          to: 'acct:$orgId:$accountId',
          check: scopes => {
            seen.push(...scopes);
          },
        });
        expect(renamed).toBe(2);
        expect(seen).toHaveLength(2);
        expect(seen).toEqual(
          expect.arrayContaining([
            { address: 'account:acme:1', from: ACCOUNT, to: 'acct:$orgId:$accountId' },
            { address: 'account:acme:1/internal', from: ACCOUNT_INTERNAL, to: 'acct:$orgId:$accountId/internal' },
          ]),
        );
        expect(await store.listScopeDeclarations()).toEqual([
          { declaration: `${ACCOUNT}x`, scopes: 1 },
          { declaration: 'acct:$orgId:$accountId', scopes: 1 },
          { declaration: 'acct:$orgId:$accountId/internal', scopes: 1 },
          { declaration: ORG, scopes: 1 },
          { declaration: TEAM, scopes: 2 },
        ]);
        const [stored] = await store.getScopesByAddress(['account:acme:1']);
        expect(stored).toMatchObject({ id: account.id, declaration: 'acct:$orgId:$accountId' });
      });

      it('changes nothing when the check throws, and renames nothing for an unused key', async () => {
        await seed();
        const before = await store.listScopeDeclarations();
        await expect(
          store.renameScopeDeclaration({
            from: TEAM,
            to: 'squad:$orgId:$teamId',
            check: () => {
              throw new Error('pattern mismatch');
            },
          }),
        ).rejects.toThrow('pattern mismatch');
        expect(await store.listScopeDeclarations()).toEqual(before);
        expect(await store.renameScopeDeclaration({ from: 'gone:$x', to: ORG, check: () => {} })).toBe(0);
        expect(await store.listScopeDeclarations()).toEqual(before);
      });

      it('matches the key literally, so _ and % in it are not wildcards', async () => {
        await scope('a_c:1', 'a_c:$id');
        await scope('abc:1/internal', 'abc:$id/internal');
        await scope('a%c:1', 'a%c');
        await scope('axyc:1', 'axyc');
        expect(await store.renameScopeDeclaration({ from: 'a_c:$id', to: 'ac:$id', check: () => {} })).toBe(1);
        expect(await store.renameScopeDeclaration({ from: 'a%c', to: 'ac2', check: () => {} })).toBe(1);
        expect(await store.listScopeDeclarations()).toEqual([
          { declaration: 'abc:$id/internal', scopes: 1 },
          { declaration: 'ac2', scopes: 1 },
          { declaration: 'ac:$id', scopes: 1 },
          { declaration: 'axyc', scopes: 1 },
        ]);
      });

      it('renames keys with characters outside the BMP exactly as the check saw them', async () => {
        await scope('astral:1', 'a\u{1F600}:$id');
        await scope('astral:1/internal', 'a\u{1F600}:$id/internal');
        const seen: unknown[] = [];
        expect(
          await store.renameScopeDeclaration({
            from: 'a\u{1F600}:$id',
            to: 'b:$id',
            check: scopes => {
              seen.push(...scopes);
            },
          }),
        ).toBe(2);
        expect(seen).toEqual(
          expect.arrayContaining([
            { address: 'astral:1', from: 'a\u{1F600}:$id', to: 'b:$id' },
            { address: 'astral:1/internal', from: 'a\u{1F600}:$id/internal', to: 'b:$id/internal' },
          ]),
        );
        expect(await store.listScopeDeclarations()).toEqual([
          { declaration: 'b:$id', scopes: 1 },
          { declaration: 'b:$id/internal', scopes: 1 },
        ]);
      });
    });

    describe('key paths', () => {
      it('keeps keys unique among live siblings only', async () => {
        const acme = await scope('org:acme', ORG);
        const policies = await page(acme.id, 'Policies', { key: 'policies' });
        const handbook = await page(acme.id, 'Handbook', { key: 'handbook' });
        const refund = await page(policies.id, 'Refund policy', { key: 'refund' });
        const handbookRefund = await page(handbook.id, 'Refund section', { key: 'refund' });
        expect(handbookRefund.key).toBe('refund');

        await rejectsNamed(page(policies.id, 'Another refund', { key: 'refund' }), 'KnowledgePageKeyConflictError');
        await expect(page(policies.id, 'Another refund', { key: 'refund' })).rejects.toMatchObject({
          key: 'refund',
          parentId: policies.id,
        });

        await store.deletePage({ id: refund.id, expectedVersion: 1, deletedBy: 'alex' });
        await expect(page(policies.id, 'Refund policy v2', { key: 'refund' })).resolves.toMatchObject({
          key: 'refund',
        });
      });

      it('lets one of several concurrent creates of a key win and refuses the rest as a key conflict', async () => {
        const acme = await scope('org:acme', ORG);
        const results = await Promise.allSettled(
          Array.from({ length: 4 }, (_, i) => page(acme.id, `Install ${i}`, { key: 'install' })),
        );
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        for (const result of results) {
          if (result.status === 'rejected') expect(result.reason?.name).toBe('KnowledgePageKeyConflictError');
        }
      });

      it('refuses keys that are empty or contain "/", "#" or "%"', async () => {
        const acme = await scope('org:acme', ORG);
        for (const key of ['', 'a/b', 'a#b', 'a%2Fb']) {
          await expect(page(acme.id, `Bad ${key}`, { key })).rejects.toThrow(/Knowledge page key/);
        }
        expect((await store.listPages({ read: 'all' })).pages).toEqual([]);
      });

      it('resolves a key path by walking the tree, and an old path stops resolving after a move', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const policies = await page(acme.id, 'Policies', { key: 'policies' });
        const refund = await page(policies.id, 'Refund policy', { key: 'refund' });
        const archive = await page(acme.id, 'Archive', { key: 'archive' });
        const at = (scopeId: string, path: string[], r: KnowledgeReadScope = 'all') =>
          store.getPageByPath({ scopeId, path, read: r }).then(found => found?.id ?? null);

        expect(await at(acme.id, ['policies', 'refund'])).toBe(refund.id);
        expect(await at(acme.id, ['policies'])).toBe(policies.id);
        expect(await at(acme.id, ['refund'])).toBeNull();
        expect(await at(acme.id, ['policies', 'missing'])).toBeNull();
        expect(await at(acme.id, [])).toBeNull();
        expect(await at(globex.id, ['policies', 'refund'])).toBeNull();
        expect(await at(acme.id, ['policies', 'refund'], read(['org:globex']))).toBeNull();
        expect(await at(acme.id, ['policies', 'refund'], read(['org:acme']))).toBe(refund.id);

        await store.movePage({ id: refund.id, expectedVersion: 1, parentId: archive.id, provenance: host });
        expect(await at(acme.id, ['policies', 'refund'])).toBeNull();
        expect(await at(acme.id, ['archive', 'refund'])).toBe(refund.id);

        await store.movePage({ id: refund.id, expectedVersion: 2, parentId: policies.id, provenance: host });
        await store.movePage({ id: policies.id, expectedVersion: 1, parentId: archive.id, provenance: host });
        expect(await at(acme.id, ['policies', 'refund'])).toBeNull();
        expect(await at(acme.id, ['archive', 'policies', 'refund'])).toBe(refund.id);
      });

      describe('re-key on move (stores reporting supportsPageRekey)', () => {
        const rekey = () => store.getCapabilities().supportsPageRekey === true;
        const at = (scopeId: string, path: string[]) =>
          store.getPageByPath({ scopeId, path, read: 'all' }).then(found => found?.id ?? null);

        it('renames a page in place and its subtree follows, as delete and create at the new key would place it', async ctx => {
          if (!rekey()) ctx.skip();
          const acme = await scope('org:acme', ORG);
          const docs = await page(acme.id, 'Docs', { key: 'docs' });
          const guide = await page(docs.id, 'Guide', { key: 'guide' });
          const step = await page(guide.id, 'Step', { key: 'step' });
          const gone = await page(guide.id, 'Gone', { key: 'gone' });
          await store.deletePage({ id: gone.id, expectedVersion: 1, deletedBy: 'alex' });

          const moved = await store.movePage({
            id: guide.id,
            expectedVersion: 1,
            parentId: docs.id,
            key: 'tutorial',
            position: guide.position,
            provenance: host,
          });
          expect(moved).toMatchObject({ id: guide.id, key: 'tutorial', parentId: docs.id, version: 2 });
          expect(moved.position).toBe(guide.position);
          expect(await at(acme.id, ['docs', 'guide'])).toBeNull();
          expect(await at(acme.id, ['docs', 'tutorial'])).toBe(guide.id);
          expect(await at(acme.id, ['docs', 'tutorial', 'step'])).toBe(step.id);
          expect(await at(acme.id, ['docs', 'guide', 'step'])).toBeNull();
          expect(await store.getPage({ id: step.id, read: 'all' })).toMatchObject({ key: 'step', version: 1 });
          expect(await store.getPageParents({ parentId: step.id, read: 'all' })).toMatchObject([
            { id: step.id },
            { id: guide.id, key: 'tutorial' },
            { id: docs.id },
            { id: acme.id },
          ]);
          // The freed key is free again.
          await expect(page(docs.id, 'New guide', { key: 'guide' })).resolves.toMatchObject({ key: 'guide' });
        });

        it('moves a page to a new parent and key in one write, and gives a keyless page a key', async ctx => {
          if (!rekey()) ctx.skip();
          const acme = await scope('org:acme', ORG);
          const globex = await scope('org:globex', ORG);
          const a = await page(acme.id, 'A', { key: 'a' });
          const child = await page(a.id, 'Child', { key: 'c' });
          const bare = await page(acme.id, 'Bare');
          const moved = await store.movePage({
            id: a.id,
            expectedVersion: 1,
            parentId: globex.id,
            key: 'b',
            provenance: host,
          });
          expect(moved).toMatchObject({ key: 'b', parentId: globex.id, scopeId: globex.id });
          expect(await at(globex.id, ['b', 'c'])).toBe(child.id);
          expect(await at(acme.id, ['a'])).toBeNull();
          expect(await store.getPage({ id: child.id, read: 'all' })).toMatchObject({ scopeId: globex.id });

          await store.movePage({ id: bare.id, expectedVersion: 1, parentId: acme.id, key: 'bare', provenance: host });
          expect(await at(acme.id, ['bare'])).toBe(bare.id);
        });

        it('refuses a new key that a live sibling holds, or that is not a valid key, changing nothing', async ctx => {
          if (!rekey()) ctx.skip();
          const acme = await scope('org:acme', ORG);
          const x = await page(acme.id, 'X', { key: 'x' });
          const y = await page(acme.id, 'Y', { key: 'y' });
          await rejectsNamed(
            store.movePage({ id: x.id, expectedVersion: 1, parentId: acme.id, key: 'y', provenance: host }),
            'KnowledgePageKeyConflictError',
          );
          for (const key of ['', 'a/b', 'a#b', 'a%2F']) {
            await expect(
              store.movePage({ id: x.id, expectedVersion: 1, parentId: acme.id, key, provenance: host }),
            ).rejects.toThrow(/Knowledge page key/);
          }
          await rejectsNamed(
            store.movePage({ id: x.id, expectedVersion: 7, parentId: acme.id, key: 'z', provenance: host }),
            'KnowledgeConflictError',
          );
          expect(await store.getPage({ id: x.id, read: 'all' })).toMatchObject({ key: 'x', version: 1 });
          expect(await at(acme.id, ['y'])).toBe(y.id);
          expect(await at(acme.id, ['z'])).toBeNull();
          // Its own key is no clash: re-keying to the key it has is a plain move.
          await expect(
            store.movePage({ id: x.id, expectedVersion: 1, parentId: acme.id, key: 'x', provenance: host }),
          ).resolves.toMatchObject({ key: 'x', version: 2 });
        });

        it('applies a re-keying move in a batch as movePage would, one by one', async ctx => {
          if (!rekey() || !store.applyPageWrites) ctx.skip();
          const acme = await scope('org:acme', ORG);
          const docs = await page(acme.id, 'Docs', { key: 'docs' });
          const guide = await page(docs.id, 'Guide', { key: 'guide' });
          const step = await page(guide.id, 'Step', { key: 'step' });
          const other = await page(docs.id, 'Other', { key: 'other' });
          await store.applyPageWrites!({
            writes: [
              {
                op: 'move',
                id: guide.id,
                fromScopeId: acme.id,
                expectedVersion: 1,
                parentId: docs.id,
                scopeId: acme.id,
                depth: 2,
                position: guide.position,
                key: 'tutorial',
                provenance: host,
              },
              // A later move may take the key the first one freed, as it could one by one.
              {
                op: 'move',
                id: other.id,
                fromScopeId: acme.id,
                expectedVersion: 1,
                parentId: docs.id,
                scopeId: acme.id,
                depth: 2,
                position: other.position,
                key: 'guide',
                provenance: host,
              },
            ],
          });
          expect(await store.getPage({ id: guide.id, read: 'all' })).toMatchObject({ key: 'tutorial', version: 2 });
          expect(await at(acme.id, ['docs', 'tutorial', 'step'])).toBe(step.id);
          expect(await at(acme.id, ['docs', 'guide'])).toBe(other.id);

          // A re-key onto a key still held is refused, and nothing in the batch applies.
          await expect(
            store.applyPageWrites!({
              writes: [
                {
                  op: 'update',
                  id: step.id,
                  scopeId: acme.id,
                  expectedVersion: 1,
                  name: 'Renamed',
                  provenance: host,
                },
                {
                  op: 'move',
                  id: guide.id,
                  fromScopeId: acme.id,
                  expectedVersion: 2,
                  parentId: docs.id,
                  scopeId: acme.id,
                  depth: 2,
                  position: guide.position,
                  key: 'guide',
                  provenance: host,
                },
              ],
            }),
          ).rejects.toThrow();
          expect(await store.getPage({ id: guide.id, read: 'all' })).toMatchObject({ key: 'tutorial', version: 2 });
          expect(await store.getPage({ id: step.id, read: 'all' })).toMatchObject({ name: 'Step', version: 1 });
          await expect(
            store.applyPageWrites!({
              writes: [
                {
                  op: 'move',
                  id: guide.id,
                  fromScopeId: acme.id,
                  expectedVersion: 2,
                  parentId: docs.id,
                  scopeId: acme.id,
                  depth: 2,
                  position: guide.position,
                  key: 'a/b',
                  provenance: host,
                },
              ],
            }),
          ).rejects.toThrow(/Knowledge page key/);
        });
      });

      it('stops a path at a deleted page', async () => {
        const acme = await scope('org:acme', ORG);
        const policies = await page(acme.id, 'Policies', { key: 'policies' });
        await store.deletePage({ id: policies.id, expectedVersion: 1, deletedBy: 'alex' });
        expect(await store.getPageByPath({ scopeId: acme.id, path: ['policies'], read: 'all' })).toBeNull();
      });

      it("merges a child into its parent when the child's own child has the child's key", async () => {
        const acme = await scope('org:acme', ORG);
        const target = await page(acme.id, 'Target', { key: 't' });
        const source = await page(target.id, 'X', { key: 'x' });
        const grandchild = await page(source.id, 'Inner x', { key: 'x' });

        // The source is deleted by the merge, so its key no longer clashes with its arriving child.
        await store.mergePages({ sourceId: source.id, sourceVersion: 1, targetId: target.id, provenance: host });

        const at = (path: string[]) =>
          store.getPageByPath({ scopeId: acme.id, path, read: 'all' }).then(found => found?.id ?? null);
        expect(await at(['t', 'x'])).toBe(grandchild.id);
        expect(await at(['t', 'x', 'x'])).toBeNull();
        expect((await store.getPage({ id: source.id, read: 'all' }))?.deletedAt).toBeTruthy();
      });

      it('materializes concurrently without throwing or duplicating a template page', async () => {
        const nested = [{ key: 'policies', name: 'Policies', pages: [{ key: 'refund', name: 'Refund policy' }] }];
        const materialize = (pages: typeof nested) =>
          store.materializeScope({ address: 'org:acme', declaration: ORG, name: 'Acme', pages, provenance: host });
        const [a, b] = await Promise.all([materialize(nested), materialize(nested)]);
        expect(a.scope.id).toBe(b.scope.id);
        expect([a.created, b.created].filter(Boolean)).toHaveLength(1);

        // An existing scope missing a template child: both runs add it, one page results.
        const grown = [{ ...nested[0]!, pages: [...nested[0]!.pages, { key: 'returns', name: 'Returns' }] }];
        await Promise.all([materialize(grown), materialize(grown)]);

        const { pages } = await store.listPages({ read: 'all' });
        const live = pages.filter(entry => !entry.isScope);
        expect(live.map(entry => entry.key).sort()).toEqual(['policies', 'refund', 'returns']);
        expect((await store.getScopesByAddress(['org:acme'])).length).toBe(1);
      });

      it('materializes nested page templates once, adding nested templates declared later', async () => {
        const template = { key: 'policies', name: 'Policies', pages: [{ key: 'refund', name: 'Refund policy' }] };
        const { scope: acme } = await store.materializeScope({
          address: 'org:acme',
          declaration: ORG,
          name: 'Acme',
          pages: [template, { key: 'handbook', name: 'Handbook', pages: [{ key: 'refund', name: 'Refund section' }] }],
          provenance: host,
        });
        const policies = await store.getPageByPath({ scopeId: acme.id, path: ['policies'], read: 'all' });
        const refund = await store.getPageByPath({ scopeId: acme.id, path: ['policies', 'refund'], read: 'all' });
        expect(refund).toMatchObject({ parentId: policies!.id, scopeId: acme.id, name: 'Refund policy' });
        expect(
          await store.getPageByPath({ scopeId: acme.id, path: ['handbook', 'refund'], read: 'all' }),
        ).toMatchObject({
          name: 'Refund section',
        });

        await store.materializeScope({
          address: 'org:acme',
          declaration: ORG,
          name: 'Acme',
          pages: [{ ...template, pages: [...template.pages, { key: 'returns', name: 'Returns' }] }],
          provenance: host,
        });
        expect(ids((await store.listChildPages({ parentId: policies!.id, read: 'all' })).pages)).toEqual([
          refund!.id,
          (await store.getPageByPath({ scopeId: acme.id, path: ['policies', 'returns'], read: 'all' }))!.id,
        ]);
        expect((await store.listPages({ read: 'all' })).pages).toHaveLength(5);
      });
    });

    describe('page parents', () => {
      // What getPageParents must return: getPage's answer for each row, nearest first, up to and
      // including the first scope page, stopping at a row getPage returns null for.
      const walk = async (parentId: string, r: KnowledgeReadScope) => {
        const rows = [];
        for (let id: string | null = parentId; id && rows.length <= MAX_KNOWLEDGE_PAGE_DEPTH;) {
          const row = await store.getPage({ id, read: r });
          if (!row) break;
          rows.push(row);
          id = row.isScope ? null : row.parentId;
        }
        return rows;
      };

      it('returns the parent and its ancestors, nearest first, ending at the scope page', async () => {
        const acme = await scope('org:acme', ORG);
        const a = await page(acme.id, 'A', { key: 'a' });
        const b = await page(a.id, 'B', { key: 'b' });
        const c = await page(b.id, 'C', { key: 'c' });
        const parents = await store.getPageParents({ parentId: c.id, read: 'all' });
        expect(ids(parents)).toEqual([c.id, b.id, a.id, acme.id]);
        expect(parents).toEqual(await walk(c.id, 'all'));
        expect(ids(await store.getPageParents({ parentId: acme.id, read: 'all' }))).toEqual([acme.id]);
      });

      it('stops after the first scope page, even when that scope has a parent scope', async () => {
        const acme = await scope('org:acme', ORG);
        const eng = await scope('team:acme:eng', TEAM, acme.id);
        const a = await page(eng.id, 'A', { key: 'a' });
        expect(ids(await store.getPageParents({ parentId: a.id, read: 'all' }))).toEqual([a.id, eng.id]);
      });

      it('returns every row of the deepest chain the store allows: the deepest page, its parents and the scope', async () => {
        const acme = await scope('org:acme', ORG);
        let parentId = acme.id;
        const chain = [];
        for (let level = 1; level <= MAX_KNOWLEDGE_PAGE_DEPTH; level++) {
          const created = await page(parentId, `Level ${level}`, { key: `l${level}` });
          chain.unshift(created.id);
          parentId = created.id;
        }
        const parents = await store.getPageParents({ parentId, read: 'all' });
        expect(ids(parents)).toEqual([...chain, acme.id]);
        expect(parents).toHaveLength(MAX_KNOWLEDGE_PAGE_DEPTH + 1);
        expect(parents).toEqual(await walk(parentId, 'all'));
      });

      it('returns nothing for a missing parent', async () => {
        expect(await store.getPageParents({ parentId: 'missing', read: 'all' })).toEqual([]);
      });

      it('returns a deleted row exactly as getPage does', async () => {
        const acme = await scope('org:acme', ORG);
        const a = await page(acme.id, 'A', { key: 'a' });
        const b = await page(a.id, 'B', { key: 'b' });
        await store.deletePage({ id: b.id, expectedVersion: 1, deletedBy: 'alex' });
        const parents = await store.getPageParents({ parentId: b.id, read: 'all' });
        expect(ids(parents)).toEqual([b.id, a.id, acme.id]);
        expect(parents[0]!.deletedAt).toBeTruthy();
        expect(parents).toEqual(await walk(b.id, 'all'));
        const r = read(['org:acme']);
        expect(await store.getPageParents({ parentId: b.id, read: r })).toEqual(await walk(b.id, r));
      });

      it('filters each row like getPage: nothing from an unreadable scope', async () => {
        const acme = await scope('org:acme', ORG);
        const a = await page(acme.id, 'A', { key: 'a' });
        const b = await page(a.id, 'B', { key: 'b' });
        const r = read(['org:acme']);
        expect(ids(await store.getPageParents({ parentId: b.id, read: r }))).toEqual([b.id, a.id, acme.id]);
        expect(await store.getPageParents({ parentId: b.id, read: r })).toEqual(await walk(b.id, r));
        const other = read(['org:globex']);
        expect(await store.getPageParents({ parentId: b.id, read: other })).toEqual([]);
        expect(await walk(b.id, other)).toEqual([]);
      });
    });

    describe('batch reads', () => {
      // Each batch read must answer exactly as the single-row read it names, row for row.
      const fixture = async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const a = await page(acme.id, 'A', { key: 'a' });
        const b = await page(a.id, 'B', { key: 'b' });
        const c = await page(b.id, 'C', { key: 'c' });
        const gone = await page(a.id, 'Gone', { key: 'gone' });
        const under = await page(gone.id, 'Under gone', { key: 'under' });
        await store.deletePage({ id: under.id, expectedVersion: 1, deletedBy: 'alex' });
        await store.deletePage({ id: gone.id, expectedVersion: 1, deletedBy: 'alex' });
        const g = await page(globex.id, 'G', { key: 'g' });
        return { acme, globex, a, b, c, gone, under, g };
      };
      const reads: Array<[string, KnowledgeReadScope]> = [
        ['all', 'all'],
        ['org:acme only', read(['org:acme'])],
      ];

      it('getPageChains answers as getPageParents for each id', async ctx => {
        if (!store.getPageChains) ctx.skip();
        const f = await fixture();
        // A team scope under the org: a chain stops at the first scope, not at the root.
        const eng = await scope('team:acme:eng', TEAM, f.acme.id);
        const e = await page(eng.id, 'E', { key: 'e' });
        const asked = [f.c.id, f.under.id, f.gone.id, f.acme.id, f.g.id, 'missing', f.c.id, f.b.id, e.id, eng.id];
        for (const [, r] of reads) {
          const chains = await store.getPageChains!({ ids: asked, read: r });
          expect(Object.keys(chains).sort()).toEqual([...new Set(asked)].sort());
          for (const id of asked) {
            expect(chains[id]).toEqual(await store.getPageParents({ parentId: id, read: r }));
          }
        }
        expect(ids((await store.getPageChains!({ ids: [f.c.id], read: 'all' }))[f.c.id]!)).toEqual([
          f.c.id,
          f.b.id,
          f.a.id,
          f.acme.id,
        ]);
        expect(ids((await store.getPageChains!({ ids: [e.id], read: 'all' }))[e.id]!)).toEqual([e.id, eng.id]);
        expect(await store.getPageChains!({ ids: [], read: 'all' })).toEqual({});
      });

      it('getPageChains returns the deepest chain the store allows for every seed', async ctx => {
        if (!store.getPageChains) ctx.skip();
        const acme = await scope('org:acme', ORG);
        let parentId = acme.id;
        const chain: string[] = [];
        for (let level = 1; level <= MAX_KNOWLEDGE_PAGE_DEPTH; level++) {
          parentId = (await page(parentId, `Level ${level}`, { key: `l${level}` })).id;
          chain.push(parentId);
        }
        const seeds = [chain.at(-1)!, chain[3]!, chain[0]!];
        const chains = await store.getPageChains!({ ids: seeds, read: 'all' });
        for (const id of seeds) expect(chains[id]).toEqual(await store.getPageParents({ parentId: id, read: 'all' }));
        expect(chains[chain.at(-1)!]).toHaveLength(MAX_KNOWLEDGE_PAGE_DEPTH + 1);
      });

      it('getPagesByPaths answers as getPageByPath for each path, in input order', async ctx => {
        if (!store.getPagesByPaths) ctx.skip();
        const f = await fixture();
        await page(f.a.id, 'Gone', { key: 'gone' });
        const paths = [
          ['a', 'b', 'c'],
          ['a'],
          ['a', 'missing'],
          ['a', 'gone'],
          ['a', 'gone', 'under'],
          ['missing', 'b'],
          [],
          ['a', 'b', 'c'],
          ['a', 'b'],
        ];
        for (const scopeId of [f.acme.id, f.globex.id]) {
          for (const [, r] of reads) {
            const found = await store.getPagesByPaths!({ scopeId, paths, read: r });
            expect(found).toHaveLength(paths.length);
            for (const [i, path] of paths.entries()) {
              expect(found[i]).toEqual(await store.getPageByPath({ scopeId, path, read: r }));
            }
          }
        }
        const found = await store.getPagesByPaths!({ scopeId: f.acme.id, paths, read: 'all' });
        expect(found[0]?.id).toBe(f.c.id);
        expect(found[3]?.id).not.toBe(f.gone.id);
        expect(found[4]).toBeNull();
        expect(await store.getPagesByPaths!({ scopeId: f.acme.id, paths: [], read: 'all' })).toEqual([]);
      });

      it('getPagesAtPaths answers as getPageByPath for each scope and path, across scopes, in input order', async ctx => {
        if (!store.getPagesAtPaths) ctx.skip();
        const f = await fixture();
        await page(f.a.id, 'Gone', { key: 'gone' });
        const paths = [['a', 'b', 'c'], ['a'], ['a', 'missing'], ['a', 'gone'], ['missing', 'b'], [], ['a', 'b']];
        const lookups = [f.acme.id, f.globex.id, 'missing-scope'].flatMap(scopeId =>
          paths.map(path => ({ scopeId, path })),
        );
        lookups.push(lookups[0]!, { scopeId: f.globex.id, path: ['g'] });
        for (const [, r] of reads) {
          const found = await store.getPagesAtPaths!({ lookups, read: r });
          expect(found).toHaveLength(lookups.length);
          for (const [i, lookup] of lookups.entries()) {
            expect(found[i]).toEqual(await store.getPageByPath({ ...lookup, read: r }));
          }
        }
        const found = await store.getPagesAtPaths!({ lookups, read: 'all' });
        expect(found[0]?.id).toBe(f.c.id);
        expect(found.at(-1)?.id).toBe(f.g.id);
        expect(await store.getPagesAtPaths!({ lookups: [], read: 'all' })).toEqual([]);
      });

      it('findPagesByNames answers as findPagesByName for each name', async ctx => {
        if (!store.findPagesByNames) ctx.skip();
        const f = await fixture();
        // Same canonical name three ways, newest first; one deleted; one in another org.
        await page(f.acme.id, 'Shared', { key: 's1' });
        await page(f.b.id, ' shared ', { key: 's2' });
        await page(f.c.id, 'SHARED', { key: 's3' });
        const dead = await page(f.a.id, 'Shared', { key: 's4' });
        await store.deletePage({ id: dead.id, expectedVersion: 1, deletedBy: 'alex' });
        await page(f.globex.id, 'Shared', { key: 's5' });
        await page(f.globex.id, 'Only globex', { key: 'og' });
        const names = ['Shared', 'shared', 'C', 'Only globex', 'Nobody', 'Gone', 'Shared'];
        for (const [, r] of reads) {
          for (const scopeId of [undefined, f.acme.id, f.globex.id]) {
            for (const limit of [undefined, 1, 2]) {
              const found = await store.findPagesByNames!({ names, read: r, scopeId, limit });
              expect(Object.keys(found).sort()).toEqual([...new Set(names)].sort());
              for (const name of names) {
                expect(found[name]).toEqual(await store.findPagesByName({ name, read: r, scopeId, limit }));
              }
            }
          }
        }
        expect((await store.findPagesByNames!({ names: ['Shared'], read: 'all' })).Shared).toHaveLength(4);
        expect(await store.findPagesByNames!({ names: [], read: 'all' })).toEqual({});
      });

      it('getLastChildPositions gives the position createPage places a new child after', async ctx => {
        if (!store.getLastChildPositions) ctx.skip();
        const acme = await scope('org:acme', ORG);
        const parent = await page(acme.id, 'Parent', { key: 'parent' });
        const empty = await page(acme.id, 'Empty', { key: 'empty' });
        await page(parent.id, 'One', { key: 'one' });
        const last = await page(parent.id, 'Two', { key: 'two' });
        const leaf = await page(parent.id, 'Three', { key: 'three' });
        await store.deletePage({ id: leaf.id, expectedVersion: 1, deletedBy: 'alex' });
        const positions = await store.getLastChildPositions!({
          parentIds: [parent.id, empty.id, 'missing', parent.id],
        });
        expect(positions).toEqual({ [parent.id]: last.position, [empty.id]: null, missing: null });
        const next = await page(parent.id, 'Four', { key: 'four' });
        expect(next.position).toBe(knowledgePositionBetween(positions[parent.id] ?? undefined));
        const first = await page(empty.id, 'First', { key: 'first' });
        expect(first.position).toBe(knowledgePositionBetween(undefined));
        expect(await store.getLastChildPositions!({ parentIds: [] })).toEqual({});
      });

      it('getPageSubtrees finds the pages lockSubtree would lock, and null past the limit', async ctx => {
        if (!store.getPageSubtrees) ctx.skip();
        const f = await fixture();
        const d = await page(f.b.id, 'D', { key: 'd' });
        const roots = [f.a.id, f.b.id, f.c.id, f.gone.id, 'missing', f.a.id];
        const found = await store.getPageSubtrees!({ rootIds: roots, limit: 10 });
        expect(Object.keys(found).sort()).toEqual([...new Set(roots)].sort());
        for (const id of new Set(roots)) {
          const locked = id === 'missing' ? [] : await store.transaction(tx => tx.lockSubtree(id));
          expect(ids(found[id]!).sort()).toEqual([...locked].sort());
        }
        expect(ids(found[f.a.id]!).sort()).toEqual([f.b.id, f.c.id, d.id].sort());
        expect(found[f.a.id]!.find(each => each.id === f.c.id)).toEqual(
          await store.getPage({ id: f.c.id, read: 'all' }),
        );
        // Exactly at the limit is a full answer; one over is null, for that root only.
        expect(await store.getPageSubtrees!({ rootIds: [f.a.id, f.b.id], limit: 2 })).toMatchObject({
          [f.a.id]: null,
          [f.b.id]: expect.any(Array),
        });
        expect((await store.getPageSubtrees!({ rootIds: [f.a.id], limit: 3 }))[f.a.id]).toHaveLength(3);
        expect(await store.getPageSubtrees!({ rootIds: [], limit: 10 })).toEqual({});
      });

      it('batch reads key their answers by own properties, whatever the id or name', async ctx => {
        if (!store.getPageChains || !store.listNotesByPages) ctx.skip();
        const acme = await scope('org:acme', ORG);
        // Ids and names that are also Object.prototype members.
        const ctor = await store.createPage({
          id: 'constructor',
          parentId: acme.id,
          key: 'ctor',
          name: '__proto__',
          provenance: alex,
        });
        await store.addNote({ pageId: ctor.id, text: 'n', stampScopeIds: [acme.id], mentions: [], provenance: alex });
        const keys = ['__proto__', 'toString'];
        const own = (value: object) => Object.keys(value).sort();
        expect(own(await store.getPageChains!({ ids: keys, read: 'all' }))).toEqual([...keys].sort());
        expect(own(await store.listNotesByPages!({ pageIds: ['other'], read: 'all' }))).toEqual(['other']);
        expect(own(await store.listNotesByPages!({ pageIds: keys, read: 'all' }))).toEqual([...keys].sort());
        if (store.findPagesByNames) {
          const found = await store.findPagesByNames({ names: ['__proto__', 'toString'], read: 'all' });
          expect(own(found)).toEqual([...keys].sort());
          expect(found['__proto__']!.map(row => row.id)).toEqual(['constructor']);
        }
        if (store.getPageSubtrees) {
          expect(own(await store.getPageSubtrees({ rootIds: keys, limit: 5 }))).toEqual([...keys].sort());
        }
        if (store.getLastChildPositions) {
          expect(own(await store.getLastChildPositions({ parentIds: keys }))).toEqual([...keys].sort());
        }
      });

      it('listNotesByPages answers as every page of listNotes for each page', async ctx => {
        if (!store.listNotesByPages) ctx.skip();
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const one = await page(acme.id, 'One', { key: 'one' });
        const two = await page(acme.id, 'Two', { key: 'two' });
        const none = await page(acme.id, 'None', { key: 'none' });
        const hidden = await page(globex.id, 'Hidden', { key: 'hidden' });
        const add = (pageId: string, text: string, stampScopeIds: string[]) =>
          store.addNote({ pageId, text, stampScopeIds, mentions: [], provenance: alex });
        for (let i = 0; i < 3; i++) await add(one.id, `one ${i}`, [acme.id]);
        const removed = await add(one.id, 'removed', [acme.id]);
        await store.removeNote({ id: removed.id, deletedBy: 'agent:alex', provenance: alex });
        await add(two.id, 'two', [acme.id]);
        await add(two.id, 'globex-stamped', [globex.id]);
        await add(hidden.id, 'hidden', [globex.id]);
        const everyNote = async (pageId: string, r: KnowledgeReadScope) => {
          const notes = [];
          let cursor: string | undefined;
          do {
            const out = await store.listNotes({ pageId, read: r, limit: 2, ...(cursor ? { cursor } : {}) });
            notes.push(...out.notes);
            cursor = out.nextCursor;
          } while (cursor);
          return notes;
        };
        const asked = [one.id, two.id, none.id, hidden.id, 'missing', one.id];
        for (const [, r] of reads) {
          const notes = await store.listNotesByPages!({ pageIds: asked, read: r });
          expect(Object.keys(notes).sort()).toEqual([...new Set(asked)].sort());
          for (const id of asked) expect(notes[id]).toEqual(await everyNote(id, r));
        }
        expect((await store.listNotesByPages!({ pageIds: [one.id], read: 'all' }))[one.id]).toHaveLength(3);
        expect(await store.listNotesByPages!({ pageIds: [], read: 'all' })).toEqual({});
      });
    });

    describe('batch writes', () => {
      // applyPageWrites must leave what the single writes would, one by one in input order.
      const fixture = async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const p = await page(acme.id, 'P', { key: 'p', body: 'p' });
        const r = await page(p.id, 'R', { key: 'r' });
        const q = await page(acme.id, 'Q', { key: 'q', body: 'q' });
        const d = await page(acme.id, 'D', { key: 'd' });
        const s = await page(acme.id, 'S', { key: 's' });
        const t = await page(s.id, 'T', { key: 't' });
        const u = await page(t.id, 'U', { key: 'u' });
        await store.deletePage({ id: u.id, expectedVersion: 1, deletedBy: 'alex' });
        const n1 = await store.addNote({
          pageId: q.id,
          text: 'old',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        await store.replacePageBodyLinks({ pageId: d.id, links: [{ ref: 'q', toPageId: q.id, count: 1 }] });
        return { acme, globex, p, r, q, d, s, t, u, n1 };
      };
      type Fixture = Awaited<ReturnType<typeof fixture>>;
      const mover = { author: 'mover' };
      const editor = { author: 'editor' };
      const between = (before?: string) => knowledgePositionBetween(before);
      const writes = (f: Fixture): KnowledgePageWrite[] => {
        const xPos = between(f.s.position);
        return [
          { op: 'delete', id: f.d.id, scopeId: f.acme.id, expectedVersion: 1, deletedBy: 'alex' },
          { op: 'replace-links', pageId: f.d.id, links: [] },
          {
            op: 'create',
            id: 'bw-x',
            scopeId: f.acme.id,
            parentId: f.acme.id,
            key: 'x',
            name: 'X',
            body: '[[q]]',
            position: xPos,
            depth: 1,
            provenance: alex,
          },
          {
            op: 'create',
            id: 'bw-y',
            scopeId: f.acme.id,
            parentId: 'bw-x',
            key: 'y',
            name: 'Y',
            position: between(),
            depth: 2,
            provenance: alex,
          },
          { op: 'update', id: f.q.id, scopeId: f.acme.id, expectedVersion: 1, body: 'new', provenance: alex },
          // R moves with P and keeps its depth relative to it; Z, created after the move, does not move again.
          {
            op: 'move',
            id: f.p.id,
            fromScopeId: f.acme.id,
            expectedVersion: 1,
            parentId: f.q.id,
            scopeId: f.acme.id,
            depth: 2,
            position: between(),
            provenance: mover,
          },
          {
            op: 'create',
            id: 'bw-z',
            scopeId: f.acme.id,
            parentId: f.p.id,
            key: 'z',
            name: 'Z',
            position: between(f.r.position),
            depth: 3,
            provenance: alex,
          },
          {
            op: 'update',
            id: f.q.id,
            scopeId: f.acme.id,
            expectedVersion: 2,
            name: 'Q2',
            description: 'd',
            provenance: alex,
          },
          // P is moved then edited, S edited then moved: each ends with its input-last writer.
          { op: 'update', id: f.p.id, scopeId: f.acme.id, expectedVersion: 2, body: 'p2', provenance: editor },
          { op: 'update', id: f.s.id, scopeId: f.acme.id, expectedVersion: 1, body: 's2', provenance: editor },
          // S's subtree, its deleted row U included, moves to globex.
          {
            op: 'move',
            id: f.s.id,
            fromScopeId: f.acme.id,
            expectedVersion: 2,
            parentId: f.globex.id,
            scopeId: f.globex.id,
            depth: 1,
            position: between(),
            provenance: mover,
          },
          { op: 'update', id: f.t.id, scopeId: f.globex.id, expectedVersion: 1, body: 't', provenance: alex },
          {
            op: 'add-note',
            id: 'bw-n2',
            pageId: 'bw-x',
            scopeId: f.acme.id,
            text: 'new note',
            stampScopeIds: [f.acme.id],
            mentions: [f.q.id],
            provenance: alex,
          },
          { op: 'remove-note', id: f.n1.id, pageId: f.q.id, scopeId: f.acme.id, deletedBy: 'alex', provenance: alex },
          {
            op: 'replace-links',
            pageId: 'bw-x',
            links: [
              { ref: 'q', toPageId: f.q.id, count: 1 },
              { ref: 'nowhere', toPageId: null, count: 2 },
            ],
          },
          { op: 'replace-links', pageId: 'bw-y', links: [{ ref: 'x', toPageId: 'bw-x', count: 1 }] },
        ];
      };
      const single = async (tx: KnowledgeStorage, write: KnowledgePageWrite) => {
        switch (write.op) {
          case 'create':
            return tx.createPage({
              id: write.id,
              parentId: write.parentId,
              key: write.key,
              name: write.name,
              body: write.body,
              position: write.position,
              provenance: write.provenance,
            });
          case 'update': {
            const { op: _op, scopeId: _scope, ...rest } = write;
            return tx.updatePage(rest);
          }
          case 'move':
            return tx.movePage({
              id: write.id,
              expectedVersion: write.expectedVersion,
              parentId: write.parentId,
              position: write.position,
              provenance: write.provenance,
            });
          case 'delete':
            return tx.deletePage({ id: write.id, expectedVersion: write.expectedVersion, deletedBy: write.deletedBy });
          case 'add-note':
            return tx.addNote({
              id: write.id,
              pageId: write.pageId,
              text: write.text,
              stampScopeIds: write.stampScopeIds,
              mentions: write.mentions,
              provenance: write.provenance,
            });
          case 'remove-note':
            return tx.removeNote({ id: write.id, deletedBy: write.deletedBy, provenance: write.provenance });
          case 'replace-links':
            return tx.replacePageBodyLinks({ pageId: write.pageId, links: write.links });
        }
      };
      // Everything the writes can change, without clocks and generated ids.
      const state = async (db: KnowledgeStorage, f: Fixture, since: number) => {
        const pageIds = [f.p.id, f.r.id, f.q.id, f.d.id, f.s.id, f.t.id, f.u.id, 'bw-x', 'bw-y', 'bw-z'];
        // Single reads, so a batch-read defect can't hide a batch-write one.
        const pages = await Promise.all(
          pageIds.map(async id => {
            const { createdAt: _c, updatedAt: _u, deletedAt, ...row } = (await db.getPage({ id, read: 'all' }))!;
            const parents = row.parentId ? await db.getPageParents({ parentId: row.parentId, read: 'all' }) : [];
            return { ...row, deleted: Boolean(deletedAt), parents: parents.map(parent => parent.id) };
          }),
        );
        const notes = await Promise.all(
          [f.n1.id, 'bw-n2'].map(async id => {
            const note = await db.getNote({ id, read: 'all', includeDeleted: true });
            if (!note) return null;
            const { createdAt: _c, updatedAt: _u, deletedAt, ...row } = note;
            return { ...row, deleted: Boolean(deletedAt) };
          }),
        );
        const activity = (await db.listPageActivity({ read: 'all', order: 'asc', limit: 100 })).events
          .slice(since)
          .map(({ action, scopeId, pageId, noteId, provenance }) => ({ action, scopeId, pageId, noteId, provenance }));
        const links = await db.listPageLinks({ pageIds, read: 'all', direction: 'out' });
        const sources = {
          q: (await db.listPageBodyLinkSources({ toPageIds: [f.q.id] })).sort(),
          nowhere: await db.listPageBodyLinkSources({ refs: ['nowhere'] }),
        };
        return { pages, notes, activity, links, sources };
      };
      const activityCount = async () =>
        (await store.listPageActivity({ read: 'all', order: 'asc', limit: 100 })).events.length;
      // The fixture's ids by role, so two runs on fresh fixtures compare equal.
      const named = (f: Fixture, value: unknown) => {
        let text = JSON.stringify(value);
        for (const [role, row] of Object.entries(f)) text = text.split(row.id).join(`<${role}>`);
        return JSON.parse(text) as unknown;
      };

      it('applyPageWrites leaves what the single writes leave, activity in input order', async ctx => {
        if (!store.applyPageWrites) ctx.skip();
        // The activity feed shows only committed rows, so each path commits on its own fresh fixture.
        const run = async (apply: (f: Fixture) => Promise<void>) => {
          await store.dangerouslyClearAll();
          const f = await fixture();
          const since = await activityCount();
          await apply(f);
          return { f, raw: await state(store, f, since) };
        };
        const one = await run(async f => {
          await store.transaction(async tx => {
            for (const write of writes(f)) await single(tx, write);
          });
        });
        const batch = await run(f => store.applyPageWrites!({ writes: writes(f) }));
        expect(named(batch.f, batch.raw)).toEqual(named(one.f, one.raw));
        const { f, raw: actual } = batch;
        // Spot checks, so a shared mistake in both paths can't pass.
        const byId = Object.fromEntries(actual.pages.map(row => [row.id, row]));
        expect(byId[f.r.id]).toMatchObject({ parentId: f.p.id, parents: [f.p.id, f.q.id, f.acme.id] });
        expect(byId['bw-z']).toMatchObject({ parentId: f.p.id, parents: [f.p.id, f.q.id, f.acme.id] });
        expect(byId[f.u.id]).toMatchObject({ scopeId: f.globex.id, deleted: true });
        expect(byId[f.q.id]).toMatchObject({ name: 'Q2', body: 'new', description: 'd', version: 3 });
        expect(byId[f.p.id]).toMatchObject({ updatedBy: editor, version: 3 });
        expect(byId[f.s.id]).toMatchObject({ updatedBy: mover, version: 3 });
        expect(actual.activity.map(event => event.action)).toEqual([
          'page-deleted',
          'page-created',
          'page-created',
          'page-updated',
          'page-moved',
          'page-created',
          'page-updated',
          'page-updated',
          'page-updated',
          'page-moved',
          'page-updated',
          'note-added',
          'note-removed',
        ]);
      });

      it('applyPageWrites applies nothing when a write finds another version', async ctx => {
        if (!store.applyPageWrites) ctx.skip();
        const f = await fixture();
        const since = await activityCount();
        const update: Extract<KnowledgePageWrite, { op: 'update' }> = {
          op: 'update',
          id: f.q.id,
          scopeId: f.acme.id,
          expectedVersion: 1,
          body: 'one',
          provenance: alex,
        };
        const stale: KnowledgePageWrite[] = [
          {
            op: 'create',
            id: 'bw-x',
            scopeId: f.acme.id,
            parentId: f.acme.id,
            key: 'x',
            name: 'X',
            position: between(f.s.position),
            depth: 1,
            provenance: alex,
          },
          { op: 'update', id: f.q.id, scopeId: f.acme.id, expectedVersion: 1, body: 'one', provenance: alex },
          { op: 'update', id: f.q.id, scopeId: f.acme.id, expectedVersion: 1, body: 'two', provenance: alex },
        ];
        await expect(store.applyPageWrites!({ writes: stale })).rejects.toThrow();
        await expect(store.applyPageWrites!({ writes: [{ ...update, id: f.u.id }] })).rejects.toThrow();
        await expect(store.applyPageWrites!({ writes: [{ ...update, id: 'missing' }] })).rejects.toThrow();
        // A note removed under a page it isn't on.
        await expect(
          store.applyPageWrites!({
            writes: [
              stale[0]!,
              {
                op: 'remove-note',
                id: f.n1.id,
                pageId: f.p.id,
                scopeId: f.acme.id,
                deletedBy: 'alex',
                provenance: alex,
              },
            ],
          }),
        ).rejects.toThrow();
        expect(await store.getNote({ id: f.n1.id, read: 'all' })).toMatchObject({ pageId: f.q.id });
        // Consistent within the batch, but not what is stored: only the store's own check can refuse these.
        for (const write of [
          { ...update, expectedVersion: 7 },
          { op: 'delete', id: f.q.id, scopeId: f.acme.id, expectedVersion: 7, deletedBy: 'alex' },
          {
            op: 'move',
            id: f.q.id,
            fromScopeId: f.acme.id,
            expectedVersion: 7,
            parentId: f.acme.id,
            scopeId: f.acme.id,
            depth: 1,
            position: between(f.s.position),
            provenance: alex,
          },
        ] satisfies KnowledgePageWrite[]) {
          await rejectsNamed(store.applyPageWrites!({ writes: [stale[0]!, write] }), 'KnowledgeConflictError');
        }
        expect(await store.getPage({ id: 'bw-x', read: 'all' })).toBeNull();
        expect((await store.getPage({ id: f.q.id, read: 'all' }))?.body).toBe('q');
        expect(await activityCount()).toBe(since);
      });

      it('applyPageWrites refuses two creates, two moves or a delete plus another write of one page before writing', async ctx => {
        if (!store.applyPageWrites) ctx.skip();
        const f = await fixture();
        const since = await activityCount();
        const move = (expectedVersion: number): KnowledgePageWrite => ({
          op: 'move',
          id: f.d.id,
          fromScopeId: f.acme.id,
          expectedVersion,
          parentId: f.q.id,
          scopeId: f.acme.id,
          depth: 2,
          position: between(),
          provenance: alex,
        });
        const create: KnowledgePageWrite = {
          op: 'create',
          id: 'bw-x',
          scopeId: f.acme.id,
          parentId: f.acme.id,
          key: 'x',
          name: 'X',
          position: between(f.s.position),
          depth: 1,
          provenance: alex,
        };
        for (const bad of [
          [create, { ...create, key: 'x2' }],
          [create, move(1), move(2)],
          [
            create,
            { op: 'update', id: f.d.id, scopeId: f.acme.id, expectedVersion: 1, body: 'b', provenance: alex },
            { op: 'delete', id: f.d.id, scopeId: f.acme.id, expectedVersion: 2, deletedBy: 'alex' },
          ],
        ] as KnowledgePageWrite[][]) {
          await expect(store.applyPageWrites!({ writes: bad })).rejects.toThrow(/in one batch/);
        }
        // Two writes of one note: the stores apply removals before additions, so either order differs
        // from one by one.
        const removeN1: KnowledgePageWrite = {
          op: 'remove-note',
          id: f.n1.id,
          pageId: f.q.id,
          scopeId: f.acme.id,
          deletedBy: 'alex',
          provenance: alex,
        };
        const addX: KnowledgePageWrite = {
          op: 'add-note',
          id: 'bw-nx',
          pageId: f.q.id,
          scopeId: f.acme.id,
          text: 'fresh',
          stampScopeIds: [f.acme.id],
          mentions: [],
          provenance: alex,
        };
        for (const bad of [
          [create, removeN1, removeN1],
          [create, { ...removeN1, id: '' }, { ...removeN1, id: '' }],
          [create, addX, { ...removeN1, id: 'bw-nx' }],
        ] as KnowledgePageWrite[][]) {
          await expect(store.applyPageWrites!({ writes: bad })).rejects.toThrow(/in one batch/);
        }
        expect(await store.getNote({ id: f.n1.id, read: 'all' })).toMatchObject({ pageId: f.q.id });
        expect(await store.getNote({ id: 'bw-nx', read: 'all', includeDeleted: true })).toBeNull();
        expect(await store.getPage({ id: 'bw-x', read: 'all' })).toBeNull();
        expect(await activityCount()).toBe(since);
        // A delete may still clear the page's links.
        await store.applyPageWrites!({
          writes: [
            { op: 'delete', id: f.d.id, scopeId: f.acme.id, expectedVersion: 1, deletedBy: 'alex' },
            { op: 'replace-links', pageId: f.d.id, links: [] },
          ],
        });
        expect(await store.listPageBodyLinkSources({ toPageIds: [f.q.id] })).toEqual([]);
      });

      it("applyPageWrites keeps a created page's empty description as createPage does", async ctx => {
        if (!store.applyPageWrites) ctx.skip();
        const f = await fixture();
        const single = await store.createPage({
          parentId: f.acme.id,
          key: 'bw-single',
          name: 'Single',
          description: '',
          provenance: alex,
        });
        await store.applyPageWrites!({
          writes: [
            {
              op: 'create',
              id: 'bw-batched',
              scopeId: f.acme.id,
              parentId: f.acme.id,
              key: 'bw-batched',
              name: 'Batched',
              description: '',
              position: between(single.position),
              depth: 1,
              provenance: alex,
            },
          ],
        });
        const batched = await store.getPage({ id: 'bw-batched', read: 'all' });
        expect(batched?.description).toEqual((await store.getPage({ id: single.id, read: 'all' }))?.description);
      });

      it('applyPageWrites with no writes changes nothing', async ctx => {
        if (!store.applyPageWrites) ctx.skip();
        await fixture();
        const since = await activityCount();
        await store.applyPageWrites!({ writes: [] });
        expect(await activityCount()).toBe(since);
      });
    });

    describe('read scope filtering', () => {
      it('treats a page in an unreadable scope exactly like a missing one', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const visible = await page(acme.id, 'Refund policy', { key: 'refunds' });
        const hidden = await page(globex.id, 'Refund policy', { key: 'refunds' });
        const r = read(['org:acme']);

        expect(await store.getPage({ id: hidden.id, read: r })).toBeNull();
        expect(await store.getPage({ id: 'missing', read: r })).toBeNull();
        expect(await store.getPage({ id: visible.id, read: r })).toMatchObject({ id: visible.id });
        expect(await store.getPageByPath({ scopeId: globex.id, path: ['refunds'], read: r })).toBeNull();
        expect(ids(await store.findPagesByName({ name: '  refund   POLICY ', read: r }))).toEqual([visible.id]);
        expect(ids((await store.listPages({ read: r })).pages)).toEqual([visible.id]);
        expect(ids((await store.listChildPages({ parentId: globex.id, read: r })).pages)).toEqual([]);
        expect((await store.searchPages({ query: 'refund', read: r })).map(hit => hit.page.id)).toEqual([visible.id]);
        expect(ids((await store.listPages({ read: 'all' })).pages).sort()).toEqual([visible.id, hidden.id].sort());
      });

      it('matches prefixes exactly, case-sensitively and at segment boundaries', async () => {
        const acme = await scope('team:acme:eng', TEAM);
        const acmecorp = await scope('team:acmecorp:eng', TEAM);
        const upper = await scope('team:ACME:eng', TEAM);
        const literal = await scope('team:a_c%:eng', TEAM);
        const pages = await Promise.all([acme, acmecorp, upper, literal].map(s => page(s.id, `p-${s.address}`)));
        const visibleUnder = async (prefix: string) =>
          ids((await store.listPages({ read: read([], [{ declaration: TEAM, prefix }]) })).pages).sort();

        expect(await visibleUnder('team:acme:')).toEqual([pages[0]!.id]);
        expect(await visibleUnder('team:a_c%:')).toEqual([pages[3]!.id]);
        expect(await visibleUnder('team:a__%:')).toEqual([]);
        expect(await visibleUnder('')).toEqual(ids(pages).sort());
        // A prefix entry only matches scopes of its own declaration.
        expect(ids((await store.listPages({ read: read([], [{ declaration: ORG, prefix: '' }]) })).pages)).toEqual([]);
      });

      it("doesn't let a parent prefix reach template children; a children entry reaches by tree parent", async () => {
        const acme = await scope('org:acme', ORG);
        const account = await store.materializeScope({
          address: 'account:acme:1',
          declaration: ACCOUNT,
          name: 'Account 1',
          parentId: acme.id,
          children: [{ address: 'account:acme:1/internal', declaration: ACCOUNT_INTERNAL, name: 'internal' }],
          provenance: host,
        });
        const [internal] = await store.getScopesByAddress(['account:acme:1/internal']);
        const outer = await page(account.scope.id, 'Outer');
        const inner = await page(internal!.id, 'Inner');

        const prefix = read([], [{ declaration: ACCOUNT, prefix: 'account:acme:' }]);
        expect(ids((await store.listPages({ read: prefix })).pages)).toEqual([outer.id]);
        const byParent = read([], [], [{ declaration: ACCOUNT, parentId: acme.id }]);
        expect(ids((await store.listPages({ read: byParent })).pages)).toEqual([outer.id]);
        const child = read([], [], [{ declaration: ACCOUNT_INTERNAL, parentId: account.scope.id }]);
        expect(ids((await store.listPages({ read: child })).pages)).toEqual([inner.id]);
      });

      it('filters before paging, and handles a read scope of 1,000 addresses', async () => {
        const readable = [];
        for (let i = 0; i < 6; i++) {
          const hiddenScope = await scope(`org:hidden${i}`, ORG);
          await page(hiddenScope.id, `a${i}`);
          const shownScope = await scope(`org:shown${i}`, ORG);
          readable.push(await page(shownScope.id, `b${i}`));
        }
        const addresses = Array.from({ length: 994 }, (_, i) => `org:other${i}`);
        for (let i = 0; i < 6; i++) addresses.push(`org:shown${i}`);
        const r = read(addresses);
        const first = await store.listPages({ read: r, limit: 4 });
        expect(ids(first.pages)).toEqual(ids(readable.slice(0, 4)));
        const second = await store.listPages({ read: r, limit: 4, cursor: first.nextCursor });
        expect(ids(second.pages)).toEqual(ids(readable.slice(4)));
        expect(second.nextCursor).toBeUndefined();
      });
    });

    describe('read filters agree across methods', () => {
      it('lists and finds a page exactly when getPage returns it, for every read scope shape', async () => {
        const PROJECT = 'project:$projectId';
        const INTERNAL = 'account:$orgId:$accountId/internal';
        const made = new Map<string, string>();
        const make = async (address: string, declaration: string, parent?: string) => {
          const created = await scope(address, declaration, parent ? made.get(parent) : undefined);
          made.set(address, created.id);
        };
        await make('org:acme', ORG);
        await make('org:globex', ORG);
        await make('team:acme:eng', TEAM, 'org:acme');
        await make('team:acme:sales', TEAM, 'org:acme');
        await make('team:globex:eng', TEAM, 'org:globex');
        await make('team:acme:unlinked', TEAM);
        await make('policy:acme', 'policy:$orgId');
        await make('policy:globex', 'policy:$orgId');
        await make('account:acme:1', ACCOUNT);
        await make('account:acme:1/internal', INTERNAL, 'account:acme:1');
        await make('project:p1', PROJECT, 'team:acme:eng');
        await make('project:p2', PROJECT, 'team:acme:sales');
        await make('project:p3', PROJECT, 'team:globex:eng');
        await make('project:orphan', PROJECT);
        await make('feature:acme:a', 'feature:$orgId:$featureId');
        await make('resource:u-1', RESOURCE);
        await make('thread:t-1', 'thread:$threadId');
        // One page per scope, each with a word no other page has.
        const word = new Map<string, string>();
        for (const [address, scopeId] of made) {
          const unique = `zq${word.size}x${word.size}zq`;
          const created = await page(scopeId, `Page in ${address}`, { body: `About ${unique}.` });
          word.set(created.id, unique);
        }
        const team = (prefix: string) => ({ declaration: TEAM, prefix });
        const internal = (prefix: string) => ({ declaration: INTERNAL, prefix });
        const projects = (parent: string) => ({ declaration: PROJECT, parentId: made.get(parent)! });
        // The read scopes knowledgeReadScopeFor builds for the one-hop access suite's 13 principal sets.
        const reads: Record<string, KnowledgeReadScope> = {
          none: read([]),
          'org:acme': read(['org:acme', 'policy:acme'], [team('team:acme:')]),
          'org:globex': read(['org:globex', 'policy:globex'], [team('team:globex:')]),
          'team:acme:eng': read(['team:acme:eng', 'feature:acme:a'], [], [projects('team:acme:eng')]),
          'team:acme:sales': read(['team:acme:sales'], [], [projects('team:acme:sales')]),
          'team:globex:eng': read(['team:globex:eng'], [], [projects('team:globex:eng')]),
          'role:acme:admin': read(['policy:acme', 'feature:acme:a'], [internal('account:acme:')]),
          'role:globex:admin': read(['policy:globex'], [internal('account:globex:')]),
          'account:acme:1': read(['account:acme:1']),
          'org+admin+eng': read(
            ['org:acme', 'policy:acme', 'feature:acme:a', 'team:acme:eng'],
            [team('team:acme:'), internal('account:acme:')],
            [projects('team:acme:eng')],
          ),
          'org+globex team+memory': read(
            ['org:acme', 'policy:acme', 'team:globex:eng', 'resource:u-1', 'thread:t-1'],
            [team('team:acme:')],
            [projects('team:globex:eng')],
          ),
          'resource:u-1': read(['resource:u-1']),
          'thread:t-1': read(['thread:t-1']),
        };
        const seen: number[] = [];
        for (const [name, r] of Object.entries(reads)) {
          const gettable = new Set<string>();
          for (const id of word.keys()) if (await store.getPage({ id, read: r })) gettable.add(id);
          const listed = new Set<string>();
          let cursor: string | undefined;
          do {
            const out = await store.listPages({ read: r, cursor, limit: 7 });
            for (const p of out.pages) if (word.has(p.id)) listed.add(p.id);
            cursor = out.nextCursor;
          } while (cursor);
          seen.push(gettable.size);
          expect({ name, listed: [...listed].sort() }).toEqual({ name, listed: [...gettable].sort() });
          for (const [id, unique] of word) {
            const found = (await store.searchPages({ query: unique, read: r })).some(hit => hit.page.id === id);
            expect({ name, id, found }).toEqual({ name, id, found: gettable.has(id) });
          }
        }
        // Not vacuous: nothing for no principals, and every read scope sees some pages but not all.
        expect(seen[0]).toBe(0);
        expect(seen.slice(1).every(n => n > 0 && n < word.size)).toBe(true);
      });

      it('reaches addresses whose next character sorts below a space by prefix', async () => {
        const bare = await scope('team:acme:', TEAM);
        const tab = await scope('team:acme:\teng', TEAM);
        const control = await scope('team:acme:\u0001ops', TEAM);
        const space = await scope('team:acme: sales', TEAM);
        const other = await scope('team:acmf:eng', TEAM);
        const r = read([], [{ declaration: TEAM, prefix: 'team:acme:' }]);
        const reached = [];
        for (const s of [bare, tab, control, space, other])
          if (await store.getPage({ id: s.id, read: r })) reached.push(s.id);
        expect(reached.sort()).toEqual([bare.id, tab.id, control.id, space.id].sort());
        const listed = (await store.listPages({ read: r, limit: 100 })).pages.map(p => p.id);
        expect(listed).not.toContain(other.id);
      });
    });

    describe('pages', () => {
      it('rejects a list cursor it cannot decode with KnowledgeInvalidCursorError', async () => {
        const acme = await scope('org:acme', ORG);
        const invalid = { name: 'KnowledgeInvalidCursorError' };
        // `0x10` is a number to `Number()` and 400 nines is `Infinity`; no store issues either.
        for (const cursor of ['not-a-cursor', '0x10', '9'.repeat(400)]) {
          await expect(store.listChildPages({ parentId: acme.id, read: 'all', cursor })).rejects.toMatchObject(invalid);
          await expect(store.listPages({ read: 'all', cursor })).rejects.toMatchObject(invalid);
          await expect(store.listPageActivity({ read: 'all', cursor })).rejects.toMatchObject(invalid);
        }
      });

      it('creates pages in their home scope, ordered by position, with name order for listPages', async () => {
        const acme = await scope('org:acme', ORG);
        const b = await page(acme.id, 'beta');
        const a = await page(acme.id, 'Alpha');
        const child = await page(b.id, 'child');
        expect(child).toMatchObject({ scopeId: acme.id, parentId: b.id, isScope: false, version: 1 });
        expect(child.createdBy).toEqual(alex);
        expect(ids((await store.listChildPages({ parentId: acme.id, read: 'all' })).pages)).toEqual([b.id, a.id]);
        // Binary code-unit order on the stored name: 'Alpha' < 'beta' < 'child'.
        expect(ids((await store.listPages({ read: 'all' })).pages)).toEqual([a.id, b.id, child.id]);
        expect(ids((await store.listPages({ read: 'all', namePrefix: 'AL' })).pages)).toEqual([a.id]);
        const first = await page(acme.id, 'first', { position: knowledgePositionBetween(undefined, b.position) });
        expect(ids((await store.listChildPages({ parentId: acme.id, read: 'all' })).pages)[0]).toBe(first.id);
      });

      it('refuses a duplicate key in one scope, depth past the cap, and an over-long description', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        await page(acme.id, 'one', { key: 'k' });
        await rejectsNamed(page(acme.id, 'two', { key: 'k' }), /already exists/);
        await expect(page(globex.id, 'two', { key: 'k' })).resolves.toMatchObject({ key: 'k' });

        let parent = acme.id;
        for (let depth = 1; depth <= (store.knowledgeLimits?.pageDepth ?? MAX_KNOWLEDGE_PAGE_DEPTH); depth++)
          parent = (await page(parent, `d${depth}`)).id;
        await rejectsNamed(page(parent, 'too deep'), 'KnowledgePageDepthError');
        await rejectsNamed(page(acme.id, 'long', { description: 'word '.repeat(200) }), /token limit/);
      });

      it('updates with optimistic versions; an empty description clears it', async () => {
        const acme = await scope('org:acme', ORG);
        const created = await page(acme.id, 'p', { description: 'short' });
        const updated = await store.updatePage({
          id: created.id,
          expectedVersion: 1,
          name: 'renamed',
          description: '',
          body: 'long form',
          provenance: host,
        });
        expect(updated).toMatchObject({ name: 'renamed', body: 'long form', version: 2, updatedBy: host });
        expect(updated.description).toBeUndefined();
        await rejectsNamed(
          store.updatePage({ id: created.id, expectedVersion: 1, name: 'stale', provenance: host }),
          'KnowledgeConflictError',
        );
      });

      it.each<
        [what: string, id: string, act: (f: Record<'acme' | 'globex' | 'parent' | 'child', string>) => Promise<unknown>]
      >([
        ['an empty key', 'PAGE_KEY_INVALID', f => page(f.acme, 'n', { key: '' })],
        ['a key with a slash', 'PAGE_KEY_INVALID', f => page(f.acme, 'n', { key: 'private/key' })],
        ['moving a page under itself', 'PAGE_MOVE_CYCLE', f => move(f.parent, f.parent)],
        ['moving a page under its child', 'PAGE_MOVE_CYCLE', f => move(f.parent, f.child)],
        ['moving a scope page', 'SCOPE_PAGE_FIXED', f => move(f.acme, f.globex)],
        ['merging a page into itself', 'PAGE_MERGE_CYCLE', f => merge(f.parent, f.parent)],
        ['merging a page into its child', 'PAGE_MERGE_CYCLE', f => merge(f.parent, f.child)],
        ['merging a scope page', 'SCOPE_PAGE_FIXED', f => merge(f.acme, f.parent)],
        [
          'deleting a scope page',
          'SCOPE_PAGE_FIXED',
          f => store.deletePage({ id: f.acme, expectedVersion: 1, deletedBy: 'host' }),
        ],
        ['a note without stamps', 'NOTE_STAMP_REQUIRED', f => note(f.parent, [])],
        ['a note stamped with a page', 'NOTE_STAMP_INVALID', f => note(f.parent, [f.child])],
        [
          'a restamp without stamps',
          'NOTE_STAMP_REQUIRED',
          async f => {
            const { id, version } = await note(f.parent, [f.acme]);
            return store.restampNote({ id, expectedVersion: version, stampScopeIds: [], provenance: host });
          },
        ],
      ])('refuses %s with a stable ID and no submitted text in its logged form', async (_what, id, act) => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const parent = await page(acme.id, 'parent');
        const child = await page(parent.id, 'child');
        const error = await act({ acme: acme.id, globex: globex.id, parent: parent.id, child: child.id }).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        expect(error).toMatchObject({ id: `KNOWLEDGE_${id}` });
        const logged = JSON.stringify([error, String(error)]);
        for (const text of ['private', acme.id, parent.id, child.id]) expect(logged).not.toContain(text);
      });

      it('moves a subtree to another scope in one step', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const parent = await page(acme.id, 'parent');
        const child = await page(parent.id, 'child');
        const moved = await store.movePage({
          id: parent.id,
          expectedVersion: 1,
          parentId: globex.id,
          provenance: host,
        });
        expect(moved).toMatchObject({ parentId: globex.id, scopeId: globex.id, version: 2 });
        expect(await store.getPage({ id: child.id, read: read(['org:acme']) })).toBeNull();
        expect(await store.getPage({ id: child.id, read: read(['org:globex']) })).toMatchObject({ scopeId: globex.id });
      });

      it('refuses moving a scope page, into its own subtree, or past the depth cap', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const parent = await page(acme.id, 'parent');
        const child = await page(parent.id, 'child');
        await rejectsNamed(
          store.movePage({ id: acme.id, expectedVersion: 1, parentId: globex.id, provenance: host }),
          /scope/,
        );
        await rejectsNamed(
          store.movePage({ id: parent.id, expectedVersion: 1, parentId: child.id, provenance: host }),
          /subtree/,
        );

        let deep = globex.id;
        for (let depth = 1; depth < (store.knowledgeLimits?.pageDepth ?? MAX_KNOWLEDGE_PAGE_DEPTH); depth++)
          deep = (await page(deep, `d${depth}`)).id;
        // parent+child is two levels; under a page at depth 9 it would reach 11.
        await rejectsNamed(
          store.movePage({ id: parent.id, expectedVersion: 1, parentId: deep, provenance: host }),
          'KnowledgePageDepthError',
        );
      });

      it(`refuses moving more than ${MAX_KNOWLEDGE_MOVE_PAGES} pages at once`, async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const root = await page(acme.id, 'root');
        await seedChildren(root, 2, MAX_KNOWLEDGE_MOVE_PAGES, 'c');
        await rejectsNamed(
          store.movePage({ id: root.id, expectedVersion: 1, parentId: globex.id, provenance: host }),
          'KnowledgeMoveTooLargeError',
        );
        expect((await store.getPage({ id: root.id, read: 'all' }))!.scopeId).toBe(acme.id);
      });

      it("refuses a move that would duplicate a key among the new parent's children, changing nothing", async () => {
        const a = await scope('org:a', ORG);
        const b = await scope('org:b', ORG);
        const aPolicy = await page(a.id, 'A policy', { key: 'policy' });
        const bPolicy = await page(b.id, 'B policy', { key: 'policy' });
        const bParent = await page(b.id, 'B parent');
        const bChild = await page(bParent.id, 'B child', { key: 'policy' });

        await rejectsNamed(
          store.movePage({ id: bPolicy.id, expectedVersion: 1, parentId: a.id, provenance: host }),
          'KnowledgePageKeyConflictError',
        );
        await rejectsNamed(
          store.movePage({ id: bChild.id, expectedVersion: 1, parentId: b.id, provenance: host }),
          'KnowledgePageKeyConflictError',
        );
        expect(await store.getPage({ id: bPolicy.id, read: 'all' })).toMatchObject({ scopeId: b.id, version: 1 });
        expect(await store.getPage({ id: bChild.id, read: 'all' })).toMatchObject({ parentId: bParent.id, version: 1 });
        expect(await store.getPageByPath({ scopeId: a.id, path: ['policy'], read: 'all' })).toMatchObject({
          id: aPolicy.id,
        });

        // Descendants keep their parent, so a carried child's key never clashes; a page under another
        // parent may reuse a key; and a page never clashes with itself when reordered.
        await expect(
          store.movePage({ id: bParent.id, expectedVersion: 1, parentId: a.id, provenance: host }),
        ).resolves.toMatchObject({ parentId: a.id, scopeId: a.id });
        expect(await store.getPage({ id: bChild.id, read: 'all' })).toMatchObject({
          parentId: bParent.id,
          scopeId: a.id,
        });
        await expect(
          store.movePage({ id: bPolicy.id, expectedVersion: 1, parentId: aPolicy.id, provenance: host }),
        ).resolves.toMatchObject({ parentId: aPolicy.id, key: 'policy' });
        await expect(
          store.movePage({ id: aPolicy.id, expectedVersion: 1, parentId: a.id, provenance: host }),
        ).resolves.toMatchObject({ parentId: a.id, key: 'policy' });
      });

      it('counts only live pages toward move depth and carries deleted descendants along', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const parent = await page(acme.id, 'parent');
        const child = await page(parent.id, 'child');
        const grandchild = await page(child.id, 'grandchild');
        await store.deletePage({ id: grandchild.id, expectedVersion: 1, deletedBy: 'agent:alex' });

        let deep = globex.id;
        for (let depth = 1; depth <= (store.knowledgeLimits?.pageDepth ?? MAX_KNOWLEDGE_PAGE_DEPTH) - 2; depth++)
          deep = (await page(deep, `d${depth}`)).id;
        // Live parent+child land at depths 9 and 10; the deleted grandchild would be 11 and doesn't count.
        await store.movePage({ id: parent.id, expectedVersion: 1, parentId: deep, provenance: host });
        expect(await store.getPage({ id: child.id, read: 'all' })).toMatchObject({ scopeId: globex.id });
        expect(await store.getPage({ id: grandchild.id, read: 'all' })).toMatchObject({ scopeId: globex.id });
      });

      it('merges notes, child pages, pins and mentions into the target', async () => {
        const acme = await scope('org:acme', ORG);
        const source = await page(acme.id, 'Source');
        const target = await page(acme.id, 'Target');
        const other = await page(acme.id, 'Other');
        const sourceChild = await page(source.id, 'Source child');
        const sourceNote = await store.addNote({
          pageId: source.id,
          text: 'fact',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        const mentioning = await store.addNote({
          pageId: other.id,
          text: 'see [[Source]]',
          stampScopeIds: [acme.id],
          mentions: [source.id],
          provenance: alex,
        });
        await store.addPinAudience({ pageId: source.id, audience: ['org:acme'], createdBy: 'agent:alex' });
        await store.addPinAudience({ pageId: target.id, audience: ['team:acme:eng'], createdBy: 'agent:alex' });

        const merged = await store.mergePages({
          sourceId: source.id,
          sourceVersion: 1,
          targetId: target.id,
          provenance: host,
        });
        expect(merged.id).toBe(target.id);
        const gone = await store.getPage({ id: source.id, read: 'all' });
        expect(gone).toMatchObject({ mergedInto: target.id, version: 2 });
        expect(gone!.deletedAt).toBeInstanceOf(Date);
        expect((await store.getNote({ id: sourceNote.id, read: 'all' }))!.pageId).toBe(target.id);
        expect((await store.getNote({ id: mentioning.id, read: 'all' }))!.mentions).toEqual([target.id]);
        expect((await store.getPage({ id: sourceChild.id, read: 'all' }))!.parentId).toBe(target.id);
        const { pins } = await store.listPins({ audience: 'all', read: 'all' });
        expect(pins).toHaveLength(1);
        expect(pins[0]!.pageId).toBe(target.id);
        expect([...pins[0]!.audience].sort()).toEqual(['org:acme', 'team:acme:eng']);
        expect(ids((await store.listPages({ read: 'all' })).pages)).not.toContain(source.id);
      });

      it('refuses merging scope pages or into the source subtree', async () => {
        const acme = await scope('org:acme', ORG);
        const source = await page(acme.id, 'Source');
        const inside = await page(source.id, 'Inside');
        await rejectsNamed(
          store.mergePages({ sourceId: source.id, sourceVersion: 1, targetId: inside.id, provenance: host }),
          /subtree/,
        );
        await rejectsNamed(
          store.mergePages({ sourceId: source.id, sourceVersion: 1, targetId: acme.id, provenance: host }),
          /scope/,
        );
        await rejectsNamed(
          store.mergePages({ sourceId: source.id, sourceVersion: 1, targetId: source.id, provenance: host }),
          /subtree/,
        );
      });

      it("refuses a merge whose source children's keys clash with the target's children; the source's own key never does", async () => {
        const a = await scope('org:a', ORG);
        const b = await scope('org:b', ORG);
        const target = await page(a.id, 'Target');
        const targetChild = await page(target.id, 'Target policy', { key: 'policy' });
        const source = await page(b.id, 'Source');
        const sourceChild = await page(source.id, 'Source policy', { key: 'policy' });

        await rejectsNamed(
          store.mergePages({ sourceId: source.id, sourceVersion: 1, targetId: target.id, provenance: host }),
          'KnowledgePageKeyConflictError',
        );
        expect(await store.getPage({ id: source.id, read: 'all' })).toMatchObject({ version: 1, scopeId: b.id });
        expect((await store.getPage({ id: source.id, read: 'all' }))!.deletedAt).toBeUndefined();
        expect(await store.getPage({ id: sourceChild.id, read: 'all' })).toMatchObject({
          parentId: source.id,
          scopeId: b.id,
        });

        // A key used elsewhere in the target's scope (not among its children) doesn't clash, nor does
        // the source's own key.
        await page(a.id, 'A policy-b', { key: 'policy-b' });
        const keyedSource = await page(b.id, 'Keyed source', { key: 'policy-b' });
        await page(keyedSource.id, 'Grandchild', { key: 'other' });
        await expect(
          store.mergePages({ sourceId: keyedSource.id, sourceVersion: 1, targetId: target.id, provenance: host }),
        ).resolves.toMatchObject({ id: target.id });
        expect(await store.getPage({ id: targetChild.id, read: 'all' })).toMatchObject({ parentId: target.id });
      });

      it('refuses a merge past the depth cap or carrying too many pages, changing nothing', async () => {
        const acme = await scope('org:acme', ORG);
        const globex = await scope('org:globex', ORG);
        const source = await page(acme.id, 'Source');
        const c1 = await page(source.id, 'c1');
        await page(c1.id, 'c2');
        let deep = globex.id;
        for (let depth = 1; depth < (store.knowledgeLimits?.pageDepth ?? MAX_KNOWLEDGE_PAGE_DEPTH); depth++)
          deep = (await page(deep, `d${depth}`)).id;
        // The target sits at depth 9: c1 would land at 10, c2 at 11.
        await rejectsNamed(
          store.mergePages({ sourceId: source.id, sourceVersion: 1, targetId: deep, provenance: host }),
          'KnowledgePageDepthError',
        );
        expect(await store.getPage({ id: c1.id, read: 'all' })).toMatchObject({
          parentId: source.id,
          scopeId: acme.id,
        });

        const big = await page(acme.id, 'Big');
        const shallow = await page(globex.id, 'Shallow');
        await seedChildren(big, 2, MAX_KNOWLEDGE_MOVE_PAGES + 1, 'b');
        await rejectsNamed(
          store.mergePages({ sourceId: big.id, sourceVersion: 1, targetId: shallow.id, provenance: host }),
          'KnowledgeMoveTooLargeError',
        );
        expect((await store.getPage({ id: big.id, read: 'all' }))!.deletedAt).toBeUndefined();
      });

      it('deletes only a page without live children, dropping its pin; scope pages never', async () => {
        const acme = await scope('org:acme', ORG);
        const parent = await page(acme.id, 'parent');
        const child = await page(parent.id, 'child');
        await store.addPinAudience({ pageId: child.id, audience: ['org:acme'], createdBy: 'agent:alex' });
        await rejectsNamed(
          store.deletePage({ id: parent.id, expectedVersion: 1, deletedBy: 'agent:alex' }),
          'KnowledgePageHasChildrenError',
        );
        await rejectsNamed(store.deletePage({ id: acme.id, expectedVersion: 1, deletedBy: 'agent:alex' }), /scope/);
        const deleted = await store.deletePage({ id: child.id, expectedVersion: 1, deletedBy: 'agent:alex' });
        expect(deleted).toMatchObject({ deletedBy: 'agent:alex', version: 2 });
        expect((await store.listPins({ audience: 'all', read: 'all' })).pins).toEqual([]);
        await expect(
          store.deletePage({ id: parent.id, expectedVersion: 1, deletedBy: 'agent:alex' }),
        ).resolves.toBeTruthy();
      });
    });

    describe('notes', () => {
      it('shows a note when its page is readable and any stamp scope is readable', async () => {
        const acme = await scope('org:acme', ORG);
        const team = await scope('team:acme:eng', TEAM, acme.id);
        const user = await scope('resource:u1', RESOURCE, acme.id);
        const p = await page(acme.id, 'Customer');
        const shared = await store.addNote({
          pageId: p.id,
          text: 'shared',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        const either = await store.addNote({
          pageId: p.id,
          text: 'either',
          stampScopeIds: [team.id, user.id],
          mentions: [],
          provenance: alex,
        });
        const userOnly = await store.addNote({
          pageId: p.id,
          text: 'private',
          stampScopeIds: [user.id],
          mentions: [],
          provenance: alex,
        });

        const listed = async (addresses: string[]) =>
          ids((await store.listNotes({ pageId: p.id, read: read(addresses) })).notes);
        expect(await listed(['org:acme'])).toEqual([shared.id]);
        expect(await listed(['org:acme', 'team:acme:eng'])).toEqual([shared.id, either.id]);
        expect(await listed(['org:acme', 'resource:u1'])).toEqual([shared.id, either.id, userOnly.id]);
        // The page's scope must be readable even when a stamp is.
        expect(await listed(['resource:u1'])).toEqual([]);
        expect(await store.getNote({ id: userOnly.id, read: read(['org:acme']) })).toBeNull();
      });

      it('hides a note whose resolved mention points into an unreadable scope, deleted or not', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const p = await page(acme.id, 'Public');
        const target = await page(secret.id, 'Hidden');
        const note = await store.addNote({
          pageId: p.id,
          text: 'see [[Hidden]]',
          stampScopeIds: [acme.id],
          mentions: [target.id],
          provenance: alex,
        });
        expect(await store.getNote({ id: note.id, read: read(['org:acme']) })).toBeNull();
        expect(await store.getNote({ id: note.id, read: read(['org:acme', 'org:secret']) })).not.toBeNull();
        await store.deletePage({ id: target.id, expectedVersion: 1, deletedBy: 'host' });
        expect(await store.getNote({ id: note.id, read: read(['org:acme']) })).toBeNull();
        const mentioning = await store.listNotesMentioning({
          pageId: target.id,
          read: read(['org:acme', 'org:secret']),
        });
        expect(ids(mentioning.notes)).toEqual([note.id]);
      });

      it('removes, restores and restamps notes with versions', async () => {
        const acme = await scope('org:acme', ORG);
        const user = await scope('resource:u1', RESOURCE);
        const p = await page(acme.id, 'p');
        const note = await store.addNote({
          pageId: p.id,
          text: 'fact',
          when: new Date('2026-01-02'),
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        expect(note).toMatchObject({ version: 1, provenance: alex, stampScopeIds: [acme.id] });
        expect(note.when).toEqual(new Date('2026-01-02'));

        const removed = await store.removeNote({ id: note.id, deletedBy: 'agent:alex', provenance: alex });
        expect(removed).toMatchObject({ version: 2, deletedBy: 'agent:alex' });
        expect(await store.getNote({ id: note.id, read: 'all' })).toBeNull();
        expect(await store.getNote({ id: note.id, read: 'all', includeDeleted: true })).toMatchObject({ id: note.id });
        expect((await store.listNotes({ pageId: p.id, read: 'all' })).notes).toEqual([]);
        expect(ids((await store.listNotes({ pageId: p.id, read: 'all', includeDeleted: true })).notes)).toEqual([
          note.id,
        ]);
        // Removing it again is refused, as if it weren't there, and changes nothing.
        await expect(
          store.removeNote({ id: note.id, deletedBy: 'agent:alex', provenance: alex }),
        ).rejects.toMatchObject({ name: 'KnowledgeNotFoundError' });
        expect((await store.getNote({ id: note.id, read: 'all', includeDeleted: true }))?.version).toBe(2);

        const restored = await store.restoreNote({ id: note.id, provenance: host });
        if (store.getCapabilities().supportsIndexRecords) {
          const signals = await store.listIndexRecords({
            namespace: 'knowledgerestores',
            prefix: 'restore:',
            limit: 100,
          });
          expect(signals.map(row => JSON.parse(row.value))).toContainEqual({ id: note.id, version: restored.version });
        }
        expect(restored.version).toBe(3);
        expect(restored.deletedAt).toBeUndefined();
        const restamped = await store.restampNote({
          id: note.id,
          expectedVersion: 3,
          stampScopeIds: [user.id],
          provenance: host,
        });
        expect(restamped).toMatchObject({ version: 4, stampScopeIds: [user.id] });
        await rejectsNamed(
          store.restampNote({ id: note.id, expectedVersion: 3, stampScopeIds: [acme.id], provenance: host }),
          'KnowledgeConflictError',
        );
      });

      it('refuses empty stamps, non-scope stamps and over-long text', async () => {
        const acme = await scope('org:acme', ORG);
        const p = await page(acme.id, 'p');
        await rejectsNamed(
          store.addNote({ pageId: p.id, text: 'x', stampScopeIds: [], mentions: [], provenance: alex }),
          /stamp/,
        );
        await rejectsNamed(
          store.addNote({ pageId: p.id, text: 'x', stampScopeIds: [p.id], mentions: [], provenance: alex }),
          /stamp/,
        );
        await rejectsNamed(
          store.addNote({
            pageId: p.id,
            text: 'word '.repeat(400),
            stampScopeIds: [acme.id],
            mentions: [],
            provenance: alex,
          }),
          /token limit/,
        );
      });
    });

    describe('search and activity', () => {
      it('searches readable pages and visible notes only', async () => {
        const acme = await scope('org:acme', ORG);
        const user = await scope('resource:u1', RESOURCE);
        const p = await page(acme.id, 'Billing', { body: 'invoices go out monthly' });
        const q = await page(acme.id, 'Support');
        // The note must be strictly newer than the page: on an equal timestamp the page would rank first.
        await new Promise(resolve => setTimeout(resolve, 15));
        const note = await store.addNote({
          pageId: q.id,
          text: 'Invoices are emailed',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        await store.addNote({
          pageId: q.id,
          text: 'invoice dispute for u1',
          stampScopeIds: [user.id],
          mentions: [],
          provenance: alex,
        });
        const hits = await store.searchPages({ query: 'INVOICE', read: read(['org:acme']) });
        // Pages and notes share one ranking (r506): both match the one word in body-like text, so the newer note leads.
        expect(hits.map(hit => (hit.type === 'page' ? `page:${hit.page.id}` : `note:${hit.note.id}`))).toEqual([
          `note:${note.id}`,
          `page:${p.id}`,
        ]);
        expect(await store.searchPages({ query: 'invoice', read: read(['org:acme']), scopeIds: [user.id] })).toEqual(
          [],
        );
      });

      it('ranks a page matching a rare query word above pages matching only common ones (r506)', async () => {
        const acme = await scope('org:acme', ORG);
        const r = read(['org:acme']);
        // Distractors carry the common words of the query ("issues", "related", "to") but not the rare one.
        for (let i = 0; i < 30; i++) {
          await page(acme.id, `Issue ${i}: retries related to timeouts`, {
            description: 'Several issues related to the retry loop',
            body: `Steps to reproduce issue ${i}, related to the scheduler.`,
          });
        }
        const inName = await page(acme.id, 'LibSQLStore drops rows');
        const inDescription = await page(acme.id, 'Vector index', { description: 'Fails on libsql' });
        const inBody = await page(acme.id, 'Upserts hang', { body: 'Seen with the LibSQL adapter.' });
        const host = await page(acme.id, 'Migrations');
        const inNote = await store.addNote({
          pageId: host.id,
          text: 'Only reproduces on libsql.',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        const top = (await store.searchPages({ query: 'issues related to LibSQL', read: r, limit: 10 })).slice(0, 4);
        expect(new Set(top.map(hit => (hit.type === 'page' ? `page:${hit.page.id}` : `note:${hit.note.id}`)))).toEqual(
          new Set([`page:${inName.id}`, `page:${inDescription.id}`, `page:${inBody.id}`, `note:${inNote.id}`]),
        );
      });

      it('ranks notes together with pages, so a note matching a rare word takes a slot ahead of weaker pages (r506)', async () => {
        const acme = await scope('org:acme', ORG);
        const r = read(['org:acme']);
        for (let i = 0; i < 8; i++) await page(acme.id, `Deploy guide ${i}`, { body: 'How we deploy to staging.' });
        const runbook = await page(acme.id, 'Runbook');
        const note = await store.addNote({
          pageId: runbook.id,
          text: 'The hotfix deploy needs kubectl access.',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        const hits = await store.searchPages({ query: 'deploy kubectl', read: r, limit: 3 });
        expect(hits).toHaveLength(3);
        const first = hits[0]!;
        expect(first.type).toBe('note');
        if (first.type !== 'note') return;
        expect(first.note.id).toBe(note.id);
        // The note hit carries its parent page.
        expect(first.page.id).toBe(runbook.id);
        expect(hits.slice(1).every(hit => hit.type === 'page')).toBe(true);
      });

      it('weighs rarity only among matching pages and their notes', async () => {
        const acme = await scope('org:acme', ORG);
        const create = (name: string, body: string, open: boolean) =>
          store.createPage({ parentId: acme.id, name, body, provenance: alex, record: { properties: { open } } });
        const alpha = await create('First', 'alpha', true);
        const beta = await create('Second', 'beta', true);
        const note = (pageId: string, text: string) =>
          store.addNote({ pageId, text, stampScopeIds: [acme.id], mentions: [], provenance: alex });
        await note(beta.id, 'beta');
        // Either the excluded pages or their notes alone would make beta rarer than alpha.
        for (const name of ['Third', 'Fourth']) {
          const closed = await create(name, 'alpha', false);
          await note(closed.id, 'alpha');
        }
        const input = { query: 'alpha beta', read: read(['org:acme']) };
        expect((await store.searchPages(input))[0]?.page.id).toBe(beta.id);
        const hits = await store.searchPages({ ...input, properties: { open: true } });
        expect(hits.map(hit => hit.page.id)).toEqual([alpha.id, beta.id, beta.id]);
      });

      it('ignores notes on deleted pages when weighing query words (r506)', async () => {
        const acme = await scope('org:acme', ORG);
        const r = read(['org:acme']);
        // Among live pages and notes, "alpha" is rarer than "beta", so Ay outranks Bee.
        const ay = await page(acme.id, 'Ay', { body: 'alpha' });
        const bee = await page(acme.id, 'Bee', { body: 'beta' });
        await page(acme.id, 'Filler one', { body: 'beta' });
        await page(acme.id, 'Filler two', { body: 'beta' });
        const gone = await page(acme.id, 'Gone');
        for (let i = 0; i < 5; i++) {
          await store.addNote({
            pageId: gone.id,
            text: `alpha ${i}`,
            stampScopeIds: [acme.id],
            mentions: [],
            provenance: alex,
          });
        }
        await store.deletePage({ id: gone.id, expectedVersion: 1, deletedBy: 'alex' });
        const hits = await store.searchPages({ query: 'alpha beta', read: r, limit: 10 });
        expect(hits.every(hit => hit.type === 'page')).toBe(true);
        expect(hits.map(hit => (hit.type === 'page' ? hit.page.id : ''))[0]).toBe(ay.id);
        expect(hits.some(hit => hit.type === 'page' && hit.page.id === bee.id)).toBe(true);
      });

      it('does not let notes on deleted pages take the slots of live notes (r506)', async () => {
        const acme = await scope('org:acme', ORG);
        const r = read(['org:acme']);
        const host = await page(acme.id, 'Host');
        const kept = await store.addNote({
          pageId: host.id,
          text: 'alpha',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        const gone = await page(acme.id, 'Gone');
        // Newer than the live note, so they would sort ahead of it on a tie.
        await new Promise(resolve => setTimeout(resolve, 15));
        for (let i = 0; i < 3; i++) {
          await store.addNote({
            pageId: gone.id,
            text: 'alpha',
            stampScopeIds: [acme.id],
            mentions: [],
            provenance: alex,
          });
        }
        await store.deletePage({ id: gone.id, expectedVersion: 1, deletedBy: 'alex' });
        const hits = await store.searchPages({ query: 'alpha', read: r, limit: 1 });
        expect(hits.map(hit => (hit.type === 'note' ? hit.note.id : hit.page.id))).toEqual([kept.id]);
      });

      it('matches any query word, ranking phrase-in-name, then pages and notes together by rarity, words matched and field weight', async () => {
        const acme = await scope('org:acme', ORG);
        await scope('org:refund', ORG);
        const pause = () => new Promise(resolve => setTimeout(resolve, 15));
        const phrase = await page(acme.id, 'Refund approval rules');
        await pause();
        const scattered = await page(acme.id, 'Approval of a refund');
        await pause();
        const acrossFields = await page(acme.id, 'Refunds', { description: 'Who gives APPROVAL' });
        await pause();
        const inBody = await page(acme.id, 'Billing', { body: 'Each refund requires approval from finance.' });
        await pause();
        const nameOnly = await page(acme.id, 'Refund window');
        await pause();
        await page(acme.id, 'Unrelated', { body: 'Window cleaning schedule.' });
        const noteBoth = await store.addNote({
          pageId: nameOnly.id,
          text: 'Every refund needs approval.',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        await store.addNote({
          pageId: nameOnly.id,
          text: 'Approval is logged.',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        const r = read(['org:acme', 'org:refund']);
        const label = (hit: Awaited<ReturnType<typeof store.searchPages>>[number]) =>
          hit.type === 'page' ? `page:${hit.page.name}` : `note:${hit.note.text}`;

        // Any word matches. The phrase in the name first; then pages and notes in one list (r506), by the
        // rarity-weighted score of the words matched, then most words, then points (a matched word earns 3 in
        // the name, else 2 in the description, else 1 in the body or a note), newest first on ties. So both
        // words in a body or note beat one word in a name. 'Refund window' matches on "refund" alone; scope
        // pages (org:refund) never hit.
        expect((await store.searchPages({ query: '  refund   APPROVAL ', read: r })).map(label)).toEqual([
          `page:${phrase.name}`,
          `page:${scattered.name}`,
          `page:${acrossFields.name}`,
          `note:${noteBoth.text}`,
          `page:${inBody.name}`,
          `page:${nameOnly.name}`,
          'note:Approval is logged.',
        ]);
        expect((await store.searchPages({ query: 'refund approval', read: r, limit: 2 })).map(label)).toEqual([
          `page:${phrase.name}`,
          `page:${scattered.name}`,
        ]);
        // One word: substring, case-insensitive ("refund" matches "Refunds"), newest first per tier. The note and
        // the body page tie on points, and the note is newer.
        expect((await store.searchPages({ query: 'REFUND', read: r })).map(label)).toEqual([
          `page:${nameOnly.name}`,
          `page:${acrossFields.name}`,
          `page:${scattered.name}`,
          `page:${phrase.name}`,
          `note:${noteBoth.text}`,
          `page:${inBody.name}`,
        ]);
        expect(await store.searchPages({ query: '   ', read: r })).toEqual([]);
        // Repeated words count once for matching.
        expect((await store.searchPages({ query: 'refund approval refund', read: r })).map(label)).toHaveLength(7);
        expect((await store.searchPages({ query: 'approval  RULES', read: r })).map(label).slice(0, 1)).toEqual([
          `page:${phrase.name}`,
        ]);
      });

      it('ranks by rarity of the words matched, then words matched, field weight and recency, and never returns pages that match no word', async () => {
        const acme = await scope('org:acme', ORG);
        const pause = () => new Promise(resolve => setTimeout(resolve, 15));
        const inName = await page(acme.id, 'Zebra care');
        await pause();
        const inDescription = await page(acme.id, 'Stripes', { description: 'About a zebra' });
        await pause();
        const bothInBody = await page(acme.id, 'Safari', { body: 'A zebra and a giraffe walk by.' });
        await pause();
        const oneInBody = await page(acme.id, 'Savanna', { body: 'A giraffe grazes.' });
        await pause();
        await page(acme.id, 'Penguins', { body: 'Cold weather birds.' });
        const label = (hit: Awaited<ReturnType<typeof store.searchPages>>[number]) =>
          hit.type === 'page' ? hit.page.name : hit.note.text;
        const r = read(['org:acme']);
        // Compatibility (r397): a body-only hit carries the page body, which knowledge_search snippets are cut from.
        const giraffeHit = (await store.searchPages({ query: 'grazes', read: r })).find(hit => hit.type === 'page');
        expect(giraffeHit?.page.body).toBe('A giraffe grazes.');
        // Rarer words count more (r506), then words matched, then points, then newest. Safari matches both
        // zebra and giraffe. Giraffe is on 2 of 5 pages and zebra on 3, so Savanna (giraffe in the body) beats
        // Zebra care (zebra in the name); then Zebra care's 3 points beat Stripes' 2.
        expect((await store.searchPages({ query: 'zebra giraffe lion', read: r })).map(label)).toEqual([
          bothInBody.name,
          oneInBody.name,
          inName.name,
          inDescription.name,
        ]);
        // Same word count: name beats description beats body, though the body page is newer.
        expect((await store.searchPages({ query: 'zebra', read: r })).map(label)).toEqual([
          inName.name,
          inDescription.name,
          bothInBody.name,
        ]);
        // Equal points: newest first, and the limit applies after ranking.
        expect((await store.searchPages({ query: 'giraffe', read: r, limit: 1 })).map(label)).toEqual([oneInBody.name]);
      });

      it('ranks the page that has every query word above newer pages that match one word in their name', async () => {
        const acme = await scope('org:acme', ORG);
        const pause = () => new Promise(resolve => setTimeout(resolve, 15));
        // The podcast page names none of the words but contains all three in its body.
        const podcast = await page(acme.id, 'Opus 5.5 launches: is Anthropic back?', {
          body: 'Peter Steinberger, creator of OpenClaw, joins the show.',
        });
        await pause();
        const peter = await page(acme.id, 'Peter profile', { body: 'Bio.' });
        await pause();
        const steinberger = await page(acme.id, 'Steinberger interview', { body: 'Notes.' });
        await pause();
        const openclaw = await page(acme.id, 'OpenClaw roadmap', { body: 'Plans.' });
        const names = async (query: string) =>
          (await store.searchPages({ query, read: read(['org:acme']) })).map(hit =>
            hit.type === 'page' ? hit.page.name : hit.note.text,
          );
        expect(await names('Peter Steinberger OpenClaw')).toEqual([
          podcast.name,
          openclaw.name,
          steinberger.name,
          peter.name,
        ]);
      });

      it('uses only the first 16 distinct words of a long query', async () => {
        const acme = await scope('org:acme', ORG);
        const early = await page(acme.id, 'Alpha guide', { body: 'Body.' });
        await page(acme.id, 'Zulu guide', { body: 'Body.' });
        const filler = Array.from({ length: 15 }, (_, i) => `filler${i}`).join(' ');
        const hits = await store.searchPages({ query: `alpha ${filler} zulu`, read: read(['org:acme']) });
        expect(hits.map(hit => (hit.type === 'page' ? hit.page.name : hit.note.text))).toEqual([early.name]);
      });

      it('never counts a hidden note toward search results or the limit', async () => {
        const acme = await scope('org:acme', ORG);
        const user = await scope('resource:u1', RESOURCE);
        const p = await page(acme.id, 'Launch');
        const pause = () => new Promise(resolve => setTimeout(resolve, 15));
        const visible = await store.addNote({
          pageId: p.id,
          text: 'launch checklist approved',
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        await pause();
        await store.addNote({
          pageId: p.id,
          text: 'launch checklist private draft',
          stampScopeIds: [user.id],
          mentions: [],
          provenance: alex,
        });
        const hits = await store.searchPages({ query: 'checklist private', read: read(['org:acme']), limit: 1 });
        expect(hits.map(hit => (hit.type === 'note' ? hit.note.id : hit.page.id))).toEqual([visible.id]);
      });

      it('refuses a search word longer than 128 characters instead of dropping or cutting it', async () => {
        const acme = await scope('org:acme', ORG);
        const longest = 'a'.repeat(128);
        const p = await page(acme.id, 'Long words', { body: `see ${longest}` });
        const r = read(['org:acme']);
        const hits = await store.searchPages({ query: longest, read: r });
        expect(hits.map(hit => hit.page.id)).toEqual([p.id]);
        for (const word of ['a'.repeat(129), 'é'.repeat(129), 'x'.repeat(8_000)]) {
          await rejectsNamed(store.searchPages({ query: `long ${word}`, read: r }), 'KnowledgeInvalidSearchError');
          await rejectsNamed(store.searchPages({ query: word, read: r }), /at most 128 characters/);
        }
      });

      it('finds Chinese, Japanese and Korean pages from sentences written without spaces (#32361)', async () => {
        const acme = await scope('org:acme', ORG);
        const invoice = await page(acme.id, 'client-a-invoice-spec', {
          description: '客户 A 开票抬头与备注规范',
          body: '在财务系统为客户 A 开具增值税专用发票时，抬头必须填写完整工商全称，备注栏必须填写合同编号，否则系统自动退单。',
        });
        const japanese = await page(acme.id, '請求書の発行手順', { body: '経理システムで請求書を発行します。' });
        const korean = await page(acme.id, '환불 정책', { body: '환불은 구매 후 30일 이내에 요청해야 합니다.' });
        const english = await page(acme.id, 'Invoice process', { body: 'How we send an invoice to a client.' });
        const r = read(['org:acme']);
        const ids = async (query: string) =>
          (await store.searchPages({ query, read: r })).map(hit => (hit.type === 'page' ? hit.page.id : hit.note.id));

        expect((await ids('帮我给客户A开张专票'))[0]).toBe(invoice.id);
        expect(await ids('发票为什么被退单了')).toEqual([invoice.id]);
        expect(await ids('請求書を発行したい')).toEqual([japanese.id]);
        expect(await ids('환불받으려면')).toEqual([korean.id]);
        // A single CJK word still matches as before.
        expect(await ids('开票')).toEqual([invoice.id]);
        // English queries rank as before: the page named by the whole query first, then the page whose
        // name has "invoice" in it.
        expect(await ids('invoice process')).toEqual([english.id, invoice.id]);
        // A mixed query finds both.
        expect((await ids('invoice 退单')).sort()).toEqual([invoice.id, english.id].sort());
        // Full-width punctuation next to a Latin word is not part of the word.
        expect(await ids('说明（Process）')).toEqual([english.id]);
      });

      it('treats % and _ in the query as literal characters', async () => {
        const acme = await scope('org:acme', ORG);
        const percent = await page(acme.id, 'Discount 50% off');
        const underscore = await page(acme.id, 'Flag a_b');
        await page(acme.id, 'Discount 500 off');
        await page(acme.id, 'Flag axb');
        const r = read(['org:acme']);
        const ids = async (query: string) =>
          (await store.searchPages({ query, read: r })).map(hit => (hit.type === 'page' ? hit.page.id : hit.note.id));
        expect(await ids('50%')).toEqual([percent.id]);
        expect(await ids('a_b')).toEqual([underscore.id]);
        // "off" also matches 'Discount 500 off', but 50% (literal) and off both match only the first.
        expect((await ids('off 50%'))[0]).toBe(percent.id);
        expect(await ids('off 50%')).toHaveLength(2);
      });

      describe('activity date range (stores reporting supportsActivityDateRange)', () => {
        const dated = () => store.getCapabilities().supportsActivityDateRange === true;
        /** Writes each event at a chosen wall-clock time; ULIDs stay monotonic, so a step back puts id order against createdAt order. */
        async function at<T>(ms: number, write: () => Promise<T>): Promise<T> {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(ms);
          try {
            return await write();
          } finally {
            vi.useRealTimers();
          }
        }
        // Every test runs at its own, later base time: the reference store's clock never steps back, and
        // scopes are created just before the base so only the test's own events fall in range.
        let base = Date.UTC(2030, 0, 1);
        let T0 = base;
        beforeEach(() => {
          base += 10_000_000;
          T0 = base;
        });
        const scopeAt = (address: string) =>
          at(T0 - 60_000, () => scope(address, address.startsWith('resource:') ? RESOURCE : ORG));
        const keyed = (events: Array<{ createdAt: Date; id: string }>) =>
          events.map(event => `${event.createdAt.toISOString()}|${event.id}`);
        const datedOrder = <E extends { createdAt: Date; id: string }>(events: E[]) =>
          [...events].sort(
            (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
          );

        it('is inclusive at since and exclusive at until, either bound alone', async () => {
          if (!dated()) return;
          const acme = await scopeAt('org:acme');
          const r = read(['org:acme']);
          // The reference store may stamp the activity row a millisecond after the page, so keep a gap.
          const before = await at(T0 - 1000, () => page(acme.id, 'before'));
          const atSince = await at(T0, () => page(acme.id, 'at since'));
          const inside = await at(T0 + 1000, () => page(acme.id, 'inside'));
          const atUntil = await at(T0 + 2000, () => page(acme.id, 'at until'));
          const pages = async (input: { since?: Date; until?: Date }) =>
            (await store.listPageActivity({ read: r, ...input })).events.map(event => event.pageId);
          expect(await pages({ since: new Date(T0), until: new Date(T0 + 2000) })).toEqual([inside.id, atSince.id]);
          expect(await pages({ since: new Date(T0) })).toEqual([atUntil.id, inside.id, atSince.id]);
          // The scope itself was created before the base.
          expect(await pages({ until: new Date(T0) })).toEqual([before.id, acme.id]);
        });

        it('orders dated reads by createdAt then id, and keyset pages through ties and out-of-order ids', async () => {
          if (!dated()) return;
          const acme = await scopeAt('org:acme');
          const r = read(['org:acme']);
          await at(T0 + 5000, () => page(acme.id, 'late'));
          // Same millisecond: tied createdAt, increasing ids.
          await at(T0 + 3000, async () => {
            await page(acme.id, 'tie a');
            await page(acme.id, 'tie b');
            await page(acme.id, 'tie c');
          });
          // A clock stepped back: the next id sorts after every earlier id but createdAt is older.
          await at(T0 + 1000, () => page(acme.id, 'stepped back'));
          await at(T0 + 4000, () => page(acme.id, 'middle'));
          const since = new Date(T0);
          const whole = (await store.listPageActivity({ read: r, since, limit: 100 })).events;
          expect(whole).toHaveLength(6);
          const stepped = whole.find(event => event.createdAt.getTime() === T0 + 1000);
          if (stepped) {
            // The store kept the stepped-back time: its id sorts after every tied id but its createdAt is
            // older, so id order and dated order really disagree here.
            const ties = whole.filter(event => event.createdAt.getTime() === T0 + 3000);
            expect(ties).toHaveLength(3);
            expect(ties.every(tie => tie.id < stepped.id)).toBe(true);
          }
          expect(keyed(whole)).toEqual(keyed(datedOrder(whole)));

          for (const limit of [1, 2, 4]) {
            const walked: typeof whole = [];
            let position: { createdAt: Date; id: string } | undefined;
            for (let guard = 0; guard < 20; guard++) {
              const { events } = await store.listPageActivity({ read: r, since, limit, before: position });
              walked.push(...events);
              if (events.length < limit) break;
              const last = events[events.length - 1]!;
              position = { createdAt: last.createdAt, id: last.id };
            }
            expect(keyed(walked)).toEqual(keyed(whole));
          }

          // The store's own cursor works in dated mode too.
          const firstPage = await store.listPageActivity({ read: r, since, limit: 4 });
          const secondPage = await store.listPageActivity({ read: r, since, limit: 4, cursor: firstPage.nextCursor });
          expect(keyed([...firstPage.events, ...secondPage.events])).toEqual(keyed(whole));
        });

        it('never spends the limit on hidden or out-of-range events', async () => {
          if (!dated()) return;
          const acme = await scopeAt('org:acme');
          const secret = await scopeAt('org:secret');
          const user = await scopeAt('resource:u1');
          const visible = await at(T0 + 1000, () => page(acme.id, 'visible'));
          await at(T0 + 2000, () => page(secret.id, 'hidden page'));
          await at(T0 + 3000, () =>
            store.addNote({
              pageId: visible.id,
              text: 'private',
              stampScopeIds: [user.id],
              mentions: [],
              provenance: alex,
            }),
          );
          await at(T0 + 4000, () => page(acme.id, 'after until'));
          const { events } = await store.listPageActivity({
            read: read(['org:acme']),
            since: new Date(T0),
            until: new Date(T0 + 4000),
            limit: 1,
          });
          expect(events.map(event => [event.action, event.pageId])).toEqual([['page-created', visible.id]]);
        });

        it('refuses a keyset position together with a cursor', async () => {
          if (!dated()) return;
          await expect(
            store.listPageActivity({
              read: 'all',
              since: new Date(T0),
              cursor: 'x',
              before: { createdAt: new Date(T0), id: 'x' },
            }),
          ).rejects.toThrow();
        });

        describe('oldest first (stores reporting supportsActivityAscending)', () => {
          const ascending = () => store.getCapabilities().supportsActivityAscending === true;
          const names = async (events: Array<{ pageId: string }>) =>
            Promise.all(events.map(async event => (await store.getPage({ id: event.pageId, read: 'all' }))?.name));

          it('refuses order asc and after on a store that does not report it, instead of answering newest first', async () => {
            if (ascending()) return;
            await expect(store.listPageActivity({ read: 'all', order: 'asc' })).rejects.toThrow(RangeError);
            await expect(store.listPageActivity({ read: 'all', order: 'asc', after: '1' })).rejects.toThrow(RangeError);
          });

          it('lists one-after-another writes in the order they were made, not createdAt order, and pages with after positions without skipping or repeating', async () => {
            if (!ascending()) return;
            const acme = await scopeAt('org:acme');
            const r = read(['org:acme']);
            // Written one after another, so every store's feed order is this order, whatever the clocks said.
            await at(T0 + 5000, () => page(acme.id, 'late clock'));
            await at(T0 + 3000, async () => {
              await page(acme.id, 'tie a');
              await page(acme.id, 'tie b');
              await page(acme.id, 'tie c');
            });
            await at(T0 + 1000, () => page(acme.id, 'stepped back'));
            await at(T0 + 4000, () => page(acme.id, 'middle'));
            const since = new Date(T0);
            const whole = (await store.listPageActivity({ read: r, since, order: 'asc', limit: 100 })).events;
            expect(await names(whole)).toEqual(['late clock', 'tie a', 'tie b', 'tie c', 'stepped back', 'middle']);
            expect(whole.every(event => typeof event.position === 'string' && event.position.length > 0)).toBe(true);
            expect(new Set(whole.map(event => event.position)).size).toBe(whole.length);

            for (const limit of [1, 2, 4]) {
              const walked: typeof whole = [];
              let after: string | undefined;
              for (let guard = 0; guard < 20; guard++) {
                const { events } = await store.listPageActivity({ read: r, since, order: 'asc', limit, after });
                walked.push(...events);
                if (events.length < limit) break;
                after = events[events.length - 1]!.position;
              }
              expect(walked.map(event => event.id)).toEqual(whole.map(event => event.id));
            }

            // after is exclusive: continuing from the last event returns nothing new.
            const tail = await store.listPageActivity({ read: r, since, order: 'asc', after: whole[5]!.position });
            expect(tail.events).toEqual([]);

            // The store's own cursor pages oldest first too.
            const first = await store.listPageActivity({ read: r, since, order: 'asc', limit: 4 });
            const second = await store.listPageActivity({
              read: r,
              since,
              order: 'asc',
              limit: 4,
              cursor: first.nextCursor,
            });
            expect([...first.events, ...second.events].map(event => event.id)).toEqual(whole.map(event => event.id));
          });

          it('picks up an event written after the reader stopped, from where it stopped', async () => {
            if (!ascending()) return;
            const acme = await scopeAt('org:acme');
            const r = read(['org:acme']);
            await at(T0 + 1000, () => page(acme.id, 'one'));
            await at(T0 + 2000, () => page(acme.id, 'two'));
            const seen = (await store.listPageActivity({ read: r, since: new Date(T0), order: 'asc' })).events;
            // A clock behind the events already read: still after them in the feed.
            const later = await at(T0 + 500, () => page(acme.id, 'three'));
            const next = await store.listPageActivity({
              read: r,
              order: 'asc',
              after: seen[seen.length - 1]!.position,
            });
            expect(next.events.map(event => event.pageId)).toEqual([later.id]);
          });

          it("reads only the page's current scope with a scope filter, and keeps hiding unreadable and moved-out pages", async () => {
            if (!ascending()) return;
            const acme = await scopeAt('org:acme');
            const globex = await scopeAt('org:globex');
            const secret = await scopeAt('org:secret');
            const r = read(['org:acme', 'org:globex']);
            const stays = await at(T0 + 1000, () => page(acme.id, 'stays'));
            await at(T0 + 2000, () => page(globex.id, 'other scope'));
            await at(T0 + 3000, () => page(secret.id, 'hidden'));
            const leaves = await at(T0 + 4000, () => page(acme.id, 'leaves'));
            await at(T0 + 5000, () =>
              store.movePage({ id: leaves.id, expectedVersion: 1, parentId: secret.id, provenance: host }),
            );
            const scoped = await store.listPageActivity({
              read: r,
              scopeId: acme.id,
              since: new Date(T0),
              order: 'asc',
            });
            expect(scoped.events.map(event => [event.action, event.pageId])).toEqual([['page-created', stays.id]]);
            const all = await store.listPageActivity({ read: r, since: new Date(T0), order: 'asc', limit: 1 });
            expect(all.events.map(event => event.pageId)).toEqual([stays.id]);
          });

          it('stops folderId at child scopes even when both scopes are readable', async () => {
            if (!ascending()) return;
            const parent = await scope('account:acme:1', ACCOUNT);
            const child = await scope('account:acme:1/internal', ACCOUNT_INTERNAL, parent.id);
            const own = await page(parent.id, 'own');
            const nested = await page(child.id, 'nested');
            const { events } = await store.listPageActivity({ read: 'all', order: 'asc', folderId: parent.id });
            const ids = events.map(event => event.pageId);
            expect(ids).toContain(own.id);
            expect(ids).not.toContain(nested.id);
            expect(ids).not.toContain(child.id);
            expect(store.getCapabilities().supportsActivityFolder).toBe(true);
          });

          it('reads a folder and every page under it with folderId, by where pages are now', async () => {
            if (!ascending()) return;
            const acme = await scopeAt('org:acme');
            const secret = await scopeAt('org:secret');
            const user = await scopeAt('resource:u1');
            const r = read(['org:acme']);
            const folder = await at(T0 + 1000, () => page(acme.id, 'folder', { key: 'folder' }));
            const child = await at(T0 + 1100, () => page(folder.id, 'child'));
            const grandchild = await at(T0 + 1200, () => page(child.id, 'grandchild'));
            const outside = await at(T0 + 1300, () => page(acme.id, 'outside'));
            const arrives = await at(T0 + 1400, () => page(outside.id, 'arrives'));
            const leaves = await at(T0 + 1500, () => page(child.id, 'leaves'));
            const hidden = await at(T0 + 1600, () => page(child.id, 'hidden'));
            const deleted = await at(T0 + 1700, () => page(folder.id, 'deleted'));
            await at(T0 + 1800, () => note(grandchild.id, [acme.id]));
            await at(T0 + 1900, () => note(grandchild.id, [user.id]));
            await at(T0 + 2000, () => page(outside.id, 'stays outside'));
            await at(T0 + 2100, () => move(arrives.id, grandchild.id));
            await at(T0 + 2200, () => move(leaves.id, outside.id));
            await at(T0 + 2300, () => move(hidden.id, secret.id));
            await at(T0 + 2400, () => store.deletePage({ id: deleted.id, expectedVersion: 1, deletedBy: 'alex' }));
            const inside = new Set([folder.id, child.id, grandchild.id, arrives.id, deleted.id]);
            const since = new Date(T0);
            const whole = (await store.listPageActivity({ read: r, since, order: 'asc', limit: 100 })).events;
            const expected = whole.filter(event => inside.has(event.pageId));
            // The same visibility as without the filter: the note stamped for another reader stays hidden.
            expect(expected.filter(event => event.action === 'note-added')).toHaveLength(1);
            expect(expected.some(event => event.pageId === arrives.id && event.action === 'page-moved')).toBe(true);
            expect(expected.some(event => event.pageId === deleted.id && event.action === 'page-deleted')).toBe(true);

            const folderRead = (input: { limit?: number; after?: string } = {}) =>
              store.listPageActivity({ read: r, since, order: 'asc', folderId: folder.id, ...input });
            expect((await folderRead({ limit: 100 })).events.map(event => event.id)).toEqual(
              expected.map(event => event.id),
            );
            for (const limit of [1, 2, 3]) {
              const walked: typeof whole = [];
              let after: string | undefined;
              for (let guard = 0; guard < 30; guard++) {
                const result = await folderRead({ limit, after });
                walked.push(...result.events);
                if (!result.nextCursor) break;
                after = result.nextCursor;
              }
              expect(walked.map(event => event.id)).toEqual(expected.map(event => event.id));
            }
            const sub = await store.listPageActivity({ read: r, since, order: 'asc', folderId: grandchild.id });
            expect(new Set(sub.events.map(event => event.pageId))).toEqual(new Set([grandchild.id, arrives.id]));
            // A folder the reader can't see has no events for it.
            const unreadable = await store.listPageActivity({
              read: read(['org:secret']),
              since,
              order: 'asc',
              folderId: folder.id,
            });
            expect(unreadable.events).toEqual([]);
          });

          it('says how far it checked, so a reader continues past skipped events without missing later ones', async () => {
            if (!ascending()) return;
            const acme = await scopeAt('org:acme');
            const r = read(['org:acme']);
            const folder = await at(T0 + 1000, () => page(acme.id, 'folder'));
            const outside = await at(T0 + 1100, () => page(acme.id, 'outside'));
            for (let i = 0; i < 5; i++) await at(T0 + 1200 + i, () => page(outside.id, `noise ${i}`));
            const first = await store.listPageActivity({ read: r, order: 'asc', folderId: folder.id, limit: 10 });
            expect(first.events.map(event => event.pageId)).toEqual([folder.id]);
            expect(first.nextCursor).toBeUndefined();
            const everything = (await store.listPageActivity({ read: 'all', order: 'asc', limit: 100 })).events;
            expect(first.scannedTo).toBe(everything[everything.length - 1]!.position);

            // Nothing new: an empty answer that still says where it checked to.
            const quiet = await store.listPageActivity({
              read: r,
              order: 'asc',
              folderId: folder.id,
              after: first.scannedTo,
            });
            expect(quiet.events).toEqual([]);
            expect(quiet.scannedTo === undefined || quiet.scannedTo === first.scannedTo).toBe(true);

            const later = await at(T0 + 2000, () => page(folder.id, 'later'));
            await at(T0 + 2100, () => page(outside.id, 'more noise'));
            const next = await store.listPageActivity({
              read: r,
              order: 'asc',
              folderId: folder.id,
              after: first.scannedTo,
            });
            expect(next.events.map(event => event.pageId)).toEqual([later.id]);
            const tail = (await store.listPageActivity({ read: 'all', order: 'asc', after: first.scannedTo })).events;
            expect(next.scannedTo).toBe(tail[tail.length - 1]!.position);
          });

          it('keeps a folder with deep and wide subtrees whole', async () => {
            if (!ascending()) return;
            const acme = await scopeAt('org:acme');
            const r = read(['org:acme']);
            const folder = await at(T0 + 1000, () => page(acme.id, 'folder'));
            // The folder sits at depth 1 under the scope, so the deepest level is at 8.
            let deepest = folder;
            for (let depth = 0; depth < 7; depth++) {
              const parentId = deepest.id;
              deepest = await at(T0 + 1100 + depth, () => page(parentId, `level ${depth}`));
            }
            await at(T0 + 1200, () => seedChildren(deepest, 9, 120, 'wide'));
            const outside = await at(T0 + 1300, () => page(acme.id, 'outside'));
            const since = new Date(T0);
            const walk = async (folderId?: string) => {
              const seen: KnowledgePageActivityEvent[] = [];
              let after: string | undefined;
              for (let guard = 0; guard < 20; guard++) {
                const result = await store.listPageActivity({
                  read: r,
                  since,
                  order: 'asc',
                  limit: 100,
                  folderId,
                  after,
                });
                seen.push(...result.events);
                if (!result.nextCursor) break;
                after = result.nextCursor;
              }
              return seen;
            };
            const all = await walk();
            const folderEvents = await walk(folder.id);
            expect(folderEvents.map(event => event.id)).toEqual(
              all.filter(event => event.pageId !== outside.id).map(event => event.id),
            );
            expect(folderEvents).toHaveLength(1 + 7 + 120);
          });

          it('takes folderId only oldest first', async () => {
            const acme = await scope('org:acme', ORG);
            const folder = await page(acme.id, 'folder');
            await expect(store.listPageActivity({ read: 'all', folderId: folder.id })).rejects.toThrow(RangeError);
          });

          it('refuses after without order asc, after with a cursor, before with order asc, and a position it did not issue', async () => {
            if (!ascending()) return;
            const acme = await scopeAt('org:acme');
            await at(T0 + 1000, () => page(acme.id, 'one'));
            const [event] = (await store.listPageActivity({ read: 'all', since: new Date(T0), order: 'asc' })).events;
            const position = event!.position!;
            await expect(store.listPageActivity({ read: 'all', after: position })).rejects.toThrow(RangeError);
            await expect(
              store.listPageActivity({ read: 'all', order: 'asc', after: position, cursor: position }),
            ).rejects.toThrow(RangeError);
            await expect(
              store.listPageActivity({ read: 'all', order: 'asc', before: { createdAt: new Date(T0), id: 'x' } }),
            ).rejects.toThrow(RangeError);
            for (const bad of ['', 'not a position', '-1', '1.5', '99999999999999999999999999']) {
              await expect(store.listPageActivity({ read: 'all', order: 'asc', after: bad })).rejects.toThrow(
                RangeError,
              );
            }
            // Well-formed but past anything this feed has handed out: every number in it a billion higher.
            const ahead = position
              .split(':')
              .map(part => (/^\d+$/.test(part) ? String(Number(part) + 1_000_000_000) : part))
              .join(':');
            await expect(store.listPageActivity({ read: 'all', order: 'asc', after: ahead })).rejects.toThrow(
              /ahead of this feed/,
            );
          });

          it('leaves the default order newest first', async () => {
            if (!ascending()) return;
            const acme = await scopeAt('org:acme');
            const r = read(['org:acme']);
            await at(T0 + 1000, () => page(acme.id, 'older'));
            await at(T0 + 2000, () => page(acme.id, 'newer'));
            const desc = (await store.listPageActivity({ read: r, since: new Date(T0) })).events;
            const asc = (await store.listPageActivity({ read: r, since: new Date(T0), order: 'asc' })).events;
            expect(keyed(desc)).toEqual(keyed(datedOrder(desc)));
            expect(asc.map(event => event.id)).toEqual([...desc].reverse().map(event => event.id));
          });
        });
      });

      it('moves merged source history to the target scope, without retaining source-scope visibility', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const source = await page(acme.id, 'Source');
        const target = await page(secret.id, 'Target');
        const sourceRead = read(['org:acme']);
        const targetRead = read(['org:secret']);
        expect(
          (await store.listPageActivity({ read: sourceRead, pageId: source.id })).events.map(e => e.action),
        ).toEqual(['page-created']);
        expect((await store.listPageActivity({ read: targetRead, pageId: source.id })).events).toEqual([]);

        await store.mergePages({ sourceId: source.id, sourceVersion: 1, targetId: target.id, provenance: host });

        expect(await store.getPage({ id: source.id, read: 'all' })).toMatchObject({
          scopeId: secret.id,
          mergedInto: target.id,
        });
        expect(await store.getPage({ id: source.id, read: sourceRead })).toBeNull();
        expect((await store.listPageActivity({ read: sourceRead, pageId: source.id })).events).toEqual([]);
        expect(
          (await store.listPageActivity({ read: targetRead, pageId: source.id })).events.map(e => e.action),
        ).toEqual(['page-merged', 'page-created']);
      });

      it('filters activity by the page and note as they are now', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const p = await page(acme.id, 'p');
        const user = await scope('resource:u1', RESOURCE);
        await store.addNote({
          pageId: p.id,
          text: 'private',
          stampScopeIds: [user.id],
          mentions: [],
          provenance: alex,
        });
        const acmeRead = read(['org:acme']);
        const actions = async () =>
          (await store.listPageActivity({ read: acmeRead, pageId: p.id })).events.map(e => e.action);
        expect(await actions()).toEqual(['page-created']);
        expect(
          (await store.listPageActivity({ read: read(['org:acme', 'resource:u1']), pageId: p.id })).events.map(
            e => e.action,
          ),
        ).toEqual(['note-added', 'page-created']);
        await store.movePage({ id: p.id, expectedVersion: 1, parentId: secret.id, provenance: host });
        expect(await actions()).toEqual([]);
        const all = await store.listPageActivity({ read: 'all', pageId: p.id });
        expect(all.events[0]).toMatchObject({ action: 'page-moved', scopeId: secret.id, provenance: host });
      });
    });

    describe('pins', () => {
      it('keeps one pin per page and lists by audience on readable live pages', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const p = await page(acme.id, 'p');
        const hidden = await page(secret.id, 'hidden');
        const first = await store.addPinAudience({ pageId: p.id, audience: ['org:acme'], createdBy: 'agent:alex' });
        const second = await store.addPinAudience({
          pageId: p.id,
          audience: ['team:acme:eng', 'org:acme'],
          createdBy: 'agent:bo',
        });
        expect(second.id).toBe(first.id);
        expect([...second.audience].sort()).toEqual(['org:acme', 'team:acme:eng']);
        await store.addPinAudience({ pageId: hidden.id, audience: ['org:acme'], createdBy: 'agent:alex' });

        const acmeRead = read(['org:acme']);
        const listed = async (audience: string[] | 'all', pageIds?: string[]) =>
          (await store.listPins({ audience, read: acmeRead, pageIds })).pins.map(pin => pin.pageId);
        expect(await listed(['team:acme:eng'])).toEqual([p.id]);
        expect(await listed(['resource:u1'])).toEqual([]);
        expect(await listed('all')).toEqual([p.id]);
        expect(await listed('all', [hidden.id])).toEqual([]);

        expect(
          await store.removePinAudience({ pageId: p.id, audience: ['org:acme'], removedBy: 'agent:alex' }),
        ).toMatchObject({
          audience: ['team:acme:eng'],
        });
        expect(
          await store.removePinAudience({ pageId: p.id, audience: ['team:acme:eng'], removedBy: 'agent:alex' }),
        ).toBeNull();
        expect(await listed('all')).toEqual([]);
      });

      it('keeps a page pin and a list pin per page apart, with the list depth, through listing, merge and delete', async () => {
        const acme = await scope('org:acme', ORG);
        const p = await page(acme.id, 'P', { body: '' });
        const target = await page(acme.id, 'Target', { body: 'Target.' });
        const pagePin = await store.addPinAudience({ pageId: p.id, audience: ['org:acme'], createdBy: 'agent:alex' });
        expect(pagePin).toMatchObject({ kind: 'page', pageId: p.id });
        expect(pagePin.depth).toBeUndefined();
        const listPin = await store.addPinAudience({
          pageId: p.id,
          kind: 'list',
          audience: ['team:acme:eng'],
          createdBy: 'agent:alex',
        });
        expect(listPin).toMatchObject({ kind: 'list', depth: 1, audience: ['team:acme:eng'] });
        expect(listPin.id).not.toBe(pagePin.id);
        // Pinning again adds audience and sets the new depth; the page pin is untouched.
        const deeper = await store.addPinAudience({
          pageId: p.id,
          kind: 'list',
          depth: 3,
          audience: ['org:acme'],
          createdBy: 'agent:bo',
        });
        expect(deeper.id).toBe(listPin.id);
        expect(deeper.depth).toBe(3);
        expect([...deeper.audience].sort()).toEqual(['org:acme', 'team:acme:eng']);

        const acmeRead = read(['org:acme']);
        const kinds = async (input: Partial<Parameters<typeof store.listPins>[0]> = {}) =>
          (await store.listPins({ audience: ['org:acme'], read: acmeRead, ...input })).pins
            .map(pin => `${pin.kind}:${pin.pageId}:${pin.depth ?? '-'}`)
            .sort();
        expect(await kinds()).toEqual([`list:${p.id}:3`, `page:${p.id}:-`]);
        expect(await kinds({ kind: 'list' })).toEqual([`list:${p.id}:3`]);
        expect(await kinds({ kind: 'page' })).toEqual([`page:${p.id}:-`]);
        // withBody and excludePageIds leave list pins alone.
        expect(await kinds({ withBody: true })).toEqual([`list:${p.id}:3`]);
        expect(await kinds({ excludePageIds: [p.id] })).toEqual([`list:${p.id}:3`]);
        expect((await store.listPins({ audience: ['org:acme'], read: acmeRead, count: true })).total).toBe(2);

        // Removing from one kind leaves the other.
        expect(
          await store.removePinAudience({ pageId: p.id, audience: ['org:acme'], removedBy: 'agent:alex' }),
        ).toBeNull();
        expect(await kinds()).toEqual([`list:${p.id}:3`]);

        // A merge moves each kind onto the target's pin of that kind.
        await store.addPinAudience({ pageId: target.id, kind: 'list', audience: ['resource:u1'], createdBy: 'a' });
        await store.addPinAudience({ pageId: p.id, audience: ['org:acme'], createdBy: 'a' });
        await store.mergePages({ sourceId: p.id, sourceVersion: p.version, targetId: target.id, provenance: host });
        const merged = (await store.listPins({ audience: 'all', read: 'all' })).pins
          .map(pin => [pin.kind, pin.pageId, [...pin.audience].sort()])
          .sort();
        expect(merged).toEqual([
          ['list', target.id, ['org:acme', 'resource:u1', 'team:acme:eng']],
          ['page', target.id, ['org:acme']],
        ]);

        // Deleting the page drops both.
        const live = (await store.getPage({ id: target.id, read: 'all' }))!;
        await store.deletePage({ id: target.id, expectedVersion: live.version, deletedBy: 'host' });
        expect((await store.listPins({ audience: 'all', read: 'all' })).pins).toEqual([]);
      });

      it('lists pins with page names, newest first, filtered by body and excluded pages, with a total', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const pinned: Array<{ id: string }> = [];
        for (const [name, body] of [
          ['Empty', ''],
          ['Blank', '  \n '],
          ['Refunds', 'Refund within 30 days.'],
          ['Shipping', 'Ships in 2 days.'],
          ['Returns', 'Return with a label.'],
        ] as const) {
          const p = await page(acme.id, name, { body });
          await store.addPinAudience({ pageId: p.id, audience: ['org:acme'], createdBy: 'agent:alex' });
          pinned.push(p);
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        const hidden = await page(secret.id, 'Hidden', { body: 'Secret.' });
        await store.addPinAudience({ pageId: hidden.id, audience: ['org:acme'], createdBy: 'agent:alex' });
        const [, , refunds, shipping, returns] = pinned;
        const acmeRead = read(['org:acme']);

        const all = await store.listPins({ audience: ['org:acme'], read: acmeRead, withBody: true, count: true });
        expect(all.pins.map(pin => [pin.pageId, pin.pageName])).toEqual([
          [returns!.id, 'Returns'],
          [shipping!.id, 'Shipping'],
          [refunds!.id, 'Refunds'],
        ]);
        expect(all.total).toBe(3);

        const first = await store.listPins({
          audience: ['org:acme'],
          read: acmeRead,
          withBody: true,
          excludePageIds: [returns!.id],
          limit: 1,
          count: true,
        });
        expect(first.pins.map(pin => pin.pageId)).toEqual([shipping!.id]);
        expect(first.total).toBe(2);
        expect(first.nextCursor).toBeDefined();
        const rest = await store.listPins({
          audience: ['org:acme'],
          read: acmeRead,
          withBody: true,
          excludePageIds: [returns!.id],
          cursor: first.nextCursor,
        });
        expect(rest.pins.map(pin => pin.pageId)).toEqual([refunds!.id]);

        const both = await page(acme.id, 'Both', { body: 'Pinned for two audiences.' });
        await store.addPinAudience({
          pageId: both.id,
          audience: ['org:acme', 'team:acme:eng'],
          createdBy: 'agent:alex',
        });
        const twice = await store.listPins({
          audience: ['org:acme', 'team:acme:eng'],
          read: acmeRead,
          pageIds: [both.id],
          count: true,
        });
        expect(twice.pins.map(pin => pin.pageId)).toEqual([both.id]);
        expect(twice.total).toBe(1);
        await store.removePinAudience({
          pageId: both.id,
          audience: ['org:acme', 'team:acme:eng'],
          removedBy: 'agent:alex',
        });

        const plain = await store.listPins({ audience: ['org:acme'], read: acmeRead });
        expect(plain.pins).toHaveLength(5);
        expect(plain.total).toBeUndefined();
      });

      it('listPinsByTier ranks pins as listPins tier by tier, newest first in a tier, each pin once', async ctx => {
        if (!store.listPinsByTier) ctx.skip();
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const acmeRead = read(['org:acme']);
        const pinned: Array<{ id: string }> = [];
        const pin = async (name: string, body: string, audience: string[], kind?: 'list') => {
          const p = await page(acme.id, name, { body });
          await store.addPinAudience({ pageId: p.id, audience, createdBy: 'agent:alex', ...(kind ? { kind } : {}) });
          pinned.push(p);
          await new Promise(resolve => setTimeout(resolve, 15));
          return p;
        };
        await pin('Low old', 'low', ['team:low']);
        await pin('High old', 'high', ['agent:sam']);
        const both = await pin('Both', 'both', ['team:low', 'agent:sam']);
        await pin('Low empty', ' ', ['team:low']);
        const excluded = await pin('Low excluded', 'excluded', ['team:low']);
        await pin('Low listing', '', ['team:low'], 'list');
        await pin('Untiered', 'none', ['team:other']);
        await pin('High new', 'high', ['agent:sam', 'agent:kim']);
        await pin('Low new', 'low', ['team:low']);
        const hidden = await page(secret.id, 'Hidden', { body: 'Secret.' });
        await store.addPinAudience({ pageId: hidden.id, audience: ['agent:sam'], createdBy: 'agent:alex' });
        void both;

        const tiers = [['agent:sam', 'agent:kim'], ['team:low']];
        const base = { read: acmeRead, withBody: true, excludePageIds: [excluded.id] };
        // The reference: the tier loop pinned delivery ran before this method.
        const reference = async (want: number) => {
          const out: string[] = [];
          for (const audience of tiers) {
            for (const listed of (await store.listPins({ ...base, audience, limit: 100 })).pins) {
              if (!out.includes(listed.id) && out.length < want) out.push(listed.id);
            }
          }
          return out;
        };
        const total = (await store.listPins({ ...base, audience: tiers.flat(), count: true })).total;
        for (const want of [1, 2, 3, 4, 5, 6, 10]) {
          const ranked = await store.listPinsByTier!({ ...base, tiers, limit: want, count: true });
          expect(ranked.pins.map(listed => listed.id)).toEqual(await reference(want));
          expect(ranked.total).toBe(total);
        }
        const ranked = await store.listPinsByTier!({ ...base, tiers, limit: 10 });
        expect(ranked.pins.map(listed => listed.pageName)).toEqual([
          'High new',
          'Both',
          'High old',
          'Low new',
          'Low listing',
          'Low old',
        ]);
        expect(ranked.pins.find(listed => listed.pageName === 'Low listing')?.kind).toBe('list');
        expect(ranked.total).toBeUndefined();
        expect(await store.listPinsByTier!({ ...base, tiers: [], limit: 10, count: true })).toEqual({
          pins: [],
          total: 0,
        });
        expect((await store.listPinsByTier!({ ...base, tiers: [['team:nobody']], count: true })).total).toBe(0);
      });

      it('gets readable live pages by id in one call', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const a = await page(acme.id, 'a', { body: 'A' });
        const b = await page(acme.id, 'b');
        const gone = await page(acme.id, 'gone');
        await store.deletePage({ id: gone.id, expectedVersion: gone.version, deletedBy: 'agent:alex' });
        const hidden = await page(secret.id, 'hidden');
        const got = await store.getPages({
          ids: [a.id, b.id, a.id, gone.id, hidden.id, 'missing'],
          read: read(['org:acme']),
        });
        expect(got.map(p => p.id).sort()).toEqual([a.id, b.id].sort());
        expect(got.find(p => p.id === a.id)?.body).toBe('A');
        expect(await store.getPages({ ids: [], read: read(['org:acme']) })).toEqual([]);
      });

      it('counts the notes a reader can see on each page in one call', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const a = await page(acme.id, 'a');
        const b = await page(acme.id, 'b');
        const empty = await page(acme.id, 'empty');
        const note = (pageId: string, stampScopeIds: string[], mentions: string[] = []) =>
          store.addNote({ pageId, text: 'fact', stampScopeIds, mentions, provenance: alex });
        await note(a.id, [acme.id]);
        await note(a.id, [acme.id, secret.id]);
        await note(a.id, [secret.id]);
        const removed = await note(a.id, [acme.id]);
        await store.removeNote({ id: removed.id, deletedBy: 'agent:alex', provenance: alex });
        await note(b.id, [acme.id]);
        // Visible stamp, but it mentions a page the reader can't see.
        await note(b.id, [acme.id], [(await page(secret.id, 'hidden')).id]);

        expect(
          await store.countNotes({ pageIds: [a.id, b.id, a.id, empty.id, 'missing'], read: read(['org:acme']) }),
        ).toEqual({ [a.id]: 2, [b.id]: 1, [empty.id]: 0, missing: 0 });
        expect(await store.countNotes({ pageIds: [a.id], read: read(['org:acme', 'org:secret']) })).toEqual({
          [a.id]: 3,
        });
        expect(await store.countNotes({ pageIds: [], read: read(['org:acme']) })).toEqual({});
      });

      it('counts the child pages a reader can see under each parent in one call', async () => {
        const acme = await scope('org:acme', ORG);
        const team = await scope('team:acme:support', ORG, acme.id);
        const guides = await page(acme.id, 'guides');
        await page(guides.id, 'install');
        await page(guides.id, 'login');
        const gone = await page(guides.id, 'gone');
        await store.deletePage({ id: gone.id, expectedVersion: gone.version, deletedBy: 'agent:alex' });
        const leaf = await page(acme.id, 'leaf');
        await page(team.id, 'roster');

        // Child scopes are not child pages; deleted pages don't count.
        expect(
          await store.countChildPages({
            parentIds: [acme.id, guides.id, guides.id, leaf.id, 'missing'],
            read: read(['org:acme', 'team:acme:support']),
          }),
        ).toEqual({ [acme.id]: 2, [guides.id]: 2, [leaf.id]: 0, missing: 0 });
        // A reader who can't read the child scope sees none of its pages.
        expect(await store.countChildPages({ parentIds: [team.id], read: read(['org:acme']) })).toEqual({
          [team.id]: 0,
        });
        expect(await store.countChildPages({ parentIds: [], read: read(['org:acme']) })).toEqual({});
      });
    });

    describe('links', () => {
      const ACME = read(['org:acme']);
      const BOTH = read(['org:acme', 'org:secret']);
      const body = (toPageId: string | null, ref: string, count = 1) => ({ ref, toPageId, count });
      const sorted = (values: string[]) => [...values].sort();

      it('replaces a page body links and lists them out and in, one edge per page pair', async () => {
        const acme = await scope('org:acme', ORG);
        const a = await page(acme.id, 'a');
        const b = await page(acme.id, 'b');
        const c = await page(acme.id, 'c');
        await store.replacePageBodyLinks({
          pageId: a.id,
          links: [body(b.id, 'b', 2), body(c.id, 'org:acme#c'), body(null, 'nowhere')],
        });
        await store.replacePageBodyLinks({ pageId: b.id, links: [body(c.id, 'c')] });

        expect(await store.listPageLinks({ pageIds: [a.id], read: ACME, direction: 'out' })).toEqual(
          [
            { fromPageId: a.id, toPageId: b.id, kind: 'body', count: 2 },
            { fromPageId: a.id, toPageId: c.id, kind: 'body', count: 1 },
          ].sort((x, y) => (x.toPageId < y.toPageId ? -1 : 1)),
        );
        expect(await store.listPageLinks({ pageIds: [c.id], read: ACME, direction: 'in' })).toEqual(
          [
            { fromPageId: a.id, toPageId: c.id, kind: 'body', count: 1 },
            { fromPageId: b.id, toPageId: c.id, kind: 'body', count: 1 },
          ].sort((x, y) => (x.fromPageId < y.fromPageId ? -1 : 1)),
        );
        expect(await store.countPageLinks({ pageIds: [a.id, b.id, c.id, a.id, 'missing'], read: ACME })).toEqual({
          [a.id]: { in: 0, out: 2 },
          [b.id]: { in: 1, out: 1 },
          [c.id]: { in: 2, out: 0 },
          missing: { in: 0, out: 0 },
        });

        // Replacing drops what the new list leaves out; an empty list clears the page.
        await store.replacePageBodyLinks({ pageId: a.id, links: [body(c.id, 'c')] });
        expect(await store.countPageLinks({ pageIds: [a.id, b.id], read: ACME })).toEqual({
          [a.id]: { in: 0, out: 1 },
          [b.id]: { in: 0, out: 1 },
        });
        await store.replacePageBodyLinks({ pageId: a.id, links: [] });
        expect(await store.listPageLinks({ pageIds: [a.id], read: ACME })).toEqual([]);
        expect(await store.countPageLinks({ pageIds: [], read: ACME })).toEqual({});
        expect(await store.listPageLinks({ pageIds: [], read: ACME })).toEqual([]);
      });

      it('never counts or lists a link whose other end the reader cannot see', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const open = await page(acme.id, 'open');
        const hidden = await page(secret.id, 'hidden');
        await store.replacePageBodyLinks({ pageId: open.id, links: [body(hidden.id, 'hidden')] });
        await store.replacePageBodyLinks({ pageId: hidden.id, links: [body(open.id, 'open')] });

        expect(await store.countPageLinks({ pageIds: [open.id, hidden.id], read: ACME })).toEqual({
          [open.id]: { in: 0, out: 0 },
          // Unreadable ids look exactly like missing ones.
          [hidden.id]: { in: 0, out: 0 },
        });
        expect(await store.listPageLinks({ pageIds: [open.id, hidden.id], read: ACME })).toEqual([]);
        expect(await store.countPageLinks({ pageIds: [open.id], read: BOTH })).toEqual({
          [open.id]: { in: 1, out: 1 },
        });
        expect(await store.listPageLinks({ pageIds: [open.id], read: BOTH })).toHaveLength(2);
        // Prefix entries gate the same way as addresses.
        expect(
          await store.countPageLinks({ pageIds: [open.id], read: read([], [{ declaration: ORG, prefix: '' }]) }),
        ).toEqual({ [open.id]: { in: 1, out: 1 } });
      });

      it('hides links to and from deleted pages, and self-links', async () => {
        const acme = await scope('org:acme', ORG);
        const a = await page(acme.id, 'a');
        const b = await page(acme.id, 'b');
        const gone = await page(acme.id, 'gone');
        await store.replacePageBodyLinks({ pageId: a.id, links: [body(gone.id, 'gone'), body(a.id, 'a')] });
        await store.replacePageBodyLinks({ pageId: gone.id, links: [body(b.id, 'b')] });
        await store.deletePage({ id: gone.id, expectedVersion: gone.version, deletedBy: 'agent:alex' });

        expect(await store.countPageLinks({ pageIds: [a.id, b.id], read: ACME })).toEqual({
          [a.id]: { in: 0, out: 0 },
          [b.id]: { in: 0, out: 0 },
        });
        expect(await store.listPageLinks({ pageIds: [a.id, b.id, gone.id], read: ACME })).toEqual([]);
        // The rows stay until core clears them: the sources are still findable.
        expect(await store.listPageBodyLinkSources({ toPageIds: [gone.id] })).toEqual([a.id]);
      });

      it('counts note mentions as note links, only through notes the reader can see', async () => {
        const acme = await scope('org:acme', ORG);
        const secret = await scope('org:secret', ORG);
        const a = await page(acme.id, 'a');
        const b = await page(acme.id, 'b');
        const note = (pageId: string, stampScopeIds: string[], mentions: string[]) =>
          store.addNote({ pageId, text: 'fact', stampScopeIds, mentions, provenance: alex });
        await note(a.id, [acme.id], [b.id]);
        await note(a.id, [acme.id], [b.id]);
        // Stamped where the reader can't see it.
        await note(a.id, [secret.id], [b.id]);
        // Mentions a page the reader can't see, which hides the whole note.
        await note(a.id, [acme.id], [b.id, (await page(secret.id, 'hidden')).id]);
        const removed = await note(b.id, [acme.id], [a.id]);
        await store.removeNote({ id: removed.id, deletedBy: 'agent:alex', provenance: alex });
        await store.replacePageBodyLinks({ pageId: a.id, links: [body(b.id, 'b')] });

        expect(await store.listPageLinks({ pageIds: [a.id], read: ACME, direction: 'out' })).toEqual([
          { fromPageId: a.id, toPageId: b.id, kind: 'body', count: 1 },
          { fromPageId: a.id, toPageId: b.id, kind: 'note', count: 2 },
        ]);
        // Distinct pages: a body link and a note link to b count once.
        expect(await store.countPageLinks({ pageIds: [a.id, b.id], read: ACME })).toEqual({
          [a.id]: { in: 0, out: 1 },
          [b.id]: { in: 1, out: 0 },
        });
        expect(await store.countPageLinks({ pageIds: [a.id], read: ACME, kinds: ['note'] })).toEqual({
          [a.id]: { in: 0, out: 1 },
        });
        expect(await store.listPageLinks({ pageIds: [a.id], read: ACME, kinds: ['body'] })).toEqual([
          { fromPageId: a.id, toPageId: b.id, kind: 'body', count: 1 },
        ]);
        expect(
          (await store.listPageLinks({ pageIds: [b.id], read: BOTH, kinds: ['note'], direction: 'in' }))[0],
        ).toEqual({ fromPageId: a.id, toPageId: b.id, kind: 'note', count: 4 });
      });

      it('finds the source pages of unresolved refs and of links to given pages', async () => {
        const acme = await scope('org:acme', ORG);
        const a = await page(acme.id, 'a');
        const b = await page(acme.id, 'b');
        const c = await page(acme.id, 'c');
        await store.replacePageBodyLinks({ pageId: a.id, links: [body(null, 'later'), body(c.id, 'c')] });
        await store.replacePageBodyLinks({ pageId: b.id, links: [body(null, 'later'), body(null, 'org:acme#x')] });
        // A resolved row never matches by ref.
        await store.replacePageBodyLinks({ pageId: c.id, links: [body(a.id, 'later')] });

        expect(sorted(await store.listPageBodyLinkSources({ refs: ['later'] }))).toEqual(sorted([a.id, b.id]));
        expect(await store.listPageBodyLinkSources({ refs: ['org:acme#x', 'nothing'] })).toEqual([b.id]);
        expect(await store.listPageBodyLinkSources({ toPageIds: [c.id] })).toEqual([a.id]);
        expect(sorted(await store.listPageBodyLinkSources({ refs: ['org:acme#x'], toPageIds: [a.id] }))).toEqual(
          sorted([b.id, c.id]),
        );
        expect(await store.listPageBodyLinkSources({})).toEqual([]);
        expect(await store.listPageBodyLinkSources({ refs: [], toPageIds: [] })).toEqual([]);
      });

      it('finds the source pages of links by a ref that resolved to given pages', async ctx => {
        if (!store.listPageBodyLinkSourcesByRef) ctx.skip();
        const acme = await scope('org:acme', ORG);
        const home = await page(acme.id, 'home');
        const other = await page(acme.id, 'other');
        const byName = await page(acme.id, 'by name');
        const byPath = await page(acme.id, 'by path');
        const unresolved = await page(acme.id, 'unresolved');
        const elsewhere = await page(acme.id, 'elsewhere');
        await store.replacePageBodyLinks({ pageId: byName.id, links: [body(home.id, 'home')] });
        await store.replacePageBodyLinks({ pageId: byPath.id, links: [body(home.id, 'org:acme#home')] });
        await store.replacePageBodyLinks({ pageId: unresolved.id, links: [body(null, 'home')] });
        await store.replacePageBodyLinks({ pageId: elsewhere.id, links: [body(other.id, 'home')] });

        const byRef = store.listPageBodyLinkSourcesByRef!.bind(store);
        expect(await byRef({ refs: ['home'], toPageIds: [home.id] })).toEqual([byName.id]);
        expect(sorted(await byRef({ refs: ['home', 'org:acme#home'], toPageIds: [home.id, other.id] }))).toEqual(
          sorted([byName.id, byPath.id, elsewhere.id]),
        );
        expect(await byRef({ refs: ['home'], toPageIds: [] })).toEqual([]);
        expect(await byRef({ refs: [], toPageIds: [home.id] })).toEqual([]);
      });

      it('caps listed edges at limit, in from, to, kind order', async () => {
        const acme = await scope('org:acme', ORG);
        const hub = await page(acme.id, 'hub');
        const spokes = [];
        for (let i = 0; i < 5; i++) spokes.push(await page(acme.id, `spoke ${i}`));
        await store.replacePageBodyLinks({ pageId: hub.id, links: spokes.map(s => body(s.id, s.name)) });

        const all = await store.listPageLinks({ pageIds: [hub.id], read: ACME });
        expect(all.map(edge => edge.toPageId)).toEqual(sorted(spokes.map(s => s.id)));
        expect(await store.listPageLinks({ pageIds: [hub.id], read: ACME, limit: 2 })).toEqual(all.slice(0, 2));
      });

      it('dangerouslyClearAll clears links', async () => {
        const acme = await scope('org:acme', ORG);
        const a = await page(acme.id, 'a');
        await store.replacePageBodyLinks({ pageId: a.id, links: [body(null, 'later')] });
        await store.dangerouslyClearAll();
        expect(await store.listPageBodyLinkSources({ refs: ['later'] })).toEqual([]);
      });
    });
  });
}

/**
 * Keyword search folds stored capitals the way JavaScript lowercases them, non-ASCII ones included
 * (#31774). Opt-in until every adapter passes: LibSQL and the in-memory reference run it today;
 * PostgreSQL still misses capitals in page names and the Kelvin sign.
 */
export function createKnowledgeUnicodeCaseSearchTests(
  createStore: () => Promise<KnowledgeStorage> | KnowledgeStorage,
): void {
  describe('knowledge search with non-ASCII capitals', () => {
    let store: KnowledgeStorage;

    beforeEach(async () => {
      store = await createStore();
      await store.init();
      await store.dangerouslyClearAll();
    });

    const scope = async (address: string, declaration: string) =>
      (await store.materializeScope({ address, declaration, name: address, provenance: host })).scope;
    const page = (parentId: string, name: string, extra: Partial<{ description: string; body: string }> = {}) =>
      store.createPage({ parentId, name, provenance: alex, ...extra });

    it('matches stored words with non-ASCII capitals whatever case the query uses, in every field', async () => {
      const acme = await scope('org:acme', ORG);
      const area = await page(acme.id, 'Área financeira');
      const refund = await page(acme.id, 'Возврат средств');
      const greek = await page(acme.id, 'Επιστροφή χρημάτων');
      const about = await page(acme.id, 'Erstattungen', { description: 'Über Erstattungen' });
      const organs = await page(acme.id, 'Entidades', { body: 'ÓRGÃOS E ENTIDADES' });
      const city = await page(acme.id, 'Reisen', { body: 'Flug nach İSTANBUL' });
      const kelvin = await page(acme.id, 'Physik', { body: 'Gemessen in \u212Aelvin' });
      const mixed = await page(acme.id, 'Relatório', { body: 'Relatório da ÁrEa' });
      const lowercase = await page(acme.id, 'Gestão de riscos');
      const notePage = await page(acme.id, 'Ohne Treffer');
      const note = await store.addNote({
        pageId: notePage.id,
        text: 'Órgãos públicos',
        stampScopeIds: [acme.id],
        mentions: [],
        provenance: alex,
      });
      const r = read(['org:acme']);
      const ids = async (query: string) =>
        (await store.searchPages({ query, read: r })).map(hit =>
          hit.type === 'page' ? `page:${hit.page.id}` : `note:${hit.note.id}`,
        );

      // Lowercase non-ASCII letters already matched; this is the control.
      expect(await ids('gestão')).toEqual([`page:${lowercase.id}`]);
      // The query is lowercased in JS, so the stored capital decides the miss.
      expect(await ids('área')).toEqual([`page:${area.id}`, `page:${mixed.id}`]);
      expect(await ids('ÁREA')).toEqual([`page:${area.id}`, `page:${mixed.id}`]);
      expect(await ids('возврат')).toEqual([`page:${refund.id}`]);
      expect(await ids('ΕΠΙΣΤΡΟΦΉ')).toEqual([`page:${greek.id}`]);
      expect(await ids('über')).toEqual([`page:${about.id}`]);
      expect((await ids('órgãos')).sort()).toEqual([`page:${organs.id}`, `note:${note.id}`].sort());
      // Capitals whose lowercase is ASCII, or more than one character, fold the way JS folds them.
      expect(await ids('İstanbul')).toEqual([`page:${city.id}`]);
      expect(await ids('kelvin')).toEqual([`page:${kelvin.id}`]);
    });

    it.each(['', 'x'])('finds every dotted-I combination beyond eight alternatives (separator %j)', async separator => {
      const acme = await scope('org:acme', ORG);
      const expected: string[] = [];
      for (let mask = 0; mask < 16; mask++) {
        const text = Array.from({ length: 4 }, (_, i) => (mask & (1 << i) ? 'İ' : 'i\u0307') + separator).join('');
        const target = await page(acme.id, `Combination ${mask}`, { body: text });
        const note = await store.addNote({
          pageId: target.id,
          text,
          stampScopeIds: [acme.id],
          mentions: [],
          provenance: alex,
        });
        expected.push(target.id, note.id);
      }
      const r = read(['org:acme']);
      const pair = 'i\u0307' + separator;
      for (const query of [
        ('İ' + separator).repeat(4),
        pair.repeat(4),
        '\u0307' + separator + pair.repeat(3),
        pair.repeat(3) + 'i',
      ]) {
        const hits = await store.searchPages({ query, read: r, limit: 100 });
        expect(hits.map(hit => (hit.type === 'page' ? hit.page.id : hit.note.id)).sort(), query).toEqual(
          [...expected].sort(),
        );
      }
      expect(await store.searchPages({ query: 'i\u0307y'.repeat(4), read: r })).toEqual([]);
    });

    // Search words are capped at 128 characters (KNOWLEDGE_SEARCH_MAX_WORD_LENGTH), so the longest
    // word a store ever turns into a pattern is 128 cased non-Latin letters; anything longer is refused.
    it('finds a page using the longest allowed query word in a cased non-Latin script', async () => {
      const acme = await scope('org:acme', ORG);
      const word = 'ж'.repeat(128);
      const target = await page(acme.id, 'Long identifier', { body: word.toUpperCase() });
      const r = read(['org:acme']);
      const hits = await store.searchPages({ query: word, read: r });
      expect(hits.map(hit => (hit.type === 'page' ? hit.page.id : hit.note.id))).toEqual([target.id]);
      expect(await store.searchPages({ query: 'б'.repeat(128), read: r })).toEqual([]);
      await rejectsNamed(store.searchPages({ query: 'ж'.repeat(9_000), read: r }), 'KnowledgeInvalidSearchError');
    });

    it('answers long queries in cased non-Latin scripts', async () => {
      const acme = await scope('org:acme', ORG);
      const russian = await page(acme.id, 'Политика возврата', {
        body: 'ПОЛИТИКА ВОЗВРАТА СРЕДСТВ ДЛЯ КЛИЕНТОВ ЮРИДИЧЕСКИХ ЛИЦ В РУБЛЯХ И ЕВРО ПО ДОГОВОРУ ОФЕРТЫ',
      });
      const greek = await page(acme.id, 'Πολιτική επιστροφής', {
        description: 'ΠΟΛΙΤΙΚΉ ΕΠΙΣΤΡΟΦΉΣ ΧΡΗΜΆΤΩΝ ΓΙΑ ΠΕΛΆΤΕΣ ΚΑΙ ΣΥΝΕΡΓΆΤΕΣ ΜΕ ΤΙΜΟΛΌΓΙΟ ΣΕ ΕΥΡΏ',
      });
      const r = read(['org:acme']);
      const ids = async (query: string) =>
        (await store.searchPages({ query, read: r })).map(hit => (hit.type === 'page' ? hit.page.id : hit.note.id));

      // 16 words, the most a search uses, with many distinct capitals across them.
      expect(
        await ids(
          'Политика возврата средств для клиентов юридических лиц в рублях и евро по договору оферты Москва Жуковский',
        ),
      ).toContain(russian.id);
      expect(await ids('Πολιτική επιστροφής χρημάτων για πελάτες και συνεργάτες με τιμολόγιο σε ευρώ')).toContain(
        greek.id,
      );
    });
  });
}

export function createKnowledgeManifestTests(getStore: () => KnowledgeStorage) {
  let store: KnowledgeStorage;
  describe('semantic index manifest', () => {
    beforeEach(() => {
      store = getStore();
    });
    const namespace = 'krev1';
    const pending = { key: 'pending:1', expected: null, value: 'page' };
    const hit = { key: 'hit:ab', expected: null, value: 'pending:1' };

    it('commits a pending batch and its reverse lookup together or neither', async () => {
      expect(store.getCapabilities().contractVersion).toBe(5);
      if (store.getCapabilities().supportsIndexRecords !== true) {
        await expect(store.commitIndexRecords({ namespace, changes: [pending, hit] })).rejects.toMatchObject({
          name: 'KnowledgeUnsupportedCapabilityError',
        });
        return;
      }
      expect(await store.commitIndexRecords({ namespace, changes: [pending, hit] })).toBe(true);
      const keys = [hit.key, pending.key];
      const before = await store.readIndexRecords({ namespace, keys });
      expect(before).toEqual(
        keys.map((key, i) => ({ key, value: i ? 'page' : 'pending:1', version: expect.any(String) })),
      );
      expect(
        await store.commitIndexRecords({
          namespace,
          changes: [{ ...hit, value: null, expected: before[0]!.version }, pending],
        }),
      ).toBe(false);
      expect(await store.readIndexRecords({ namespace, keys })).toEqual(before);
      expect(await store.readIndexRecords({ namespace: 'krev2', keys })).toEqual([]);
      expect(
        await store.commitIndexRecords({
          namespace,
          changes: before.map(row => ({ key: row.key, expected: row.version, value: null })),
        }),
      ).toBe(true);
      expect(await store.readIndexRecords({ namespace, keys })).toEqual([]);
      expect(await store.commitIndexRecords({ namespace, changes: [hit] })).toBe(true);
      expect(
        await store.commitIndexRecords({
          namespace,
          changes: [{ ...hit, expected: before[0]!.version, value: null }],
        }),
      ).toBe(false);
    });

    it('preserves four-byte Unicode in index values', async () => {
      if (store.getCapabilities().supportsIndexRecords !== true) return;
      const value = '東京 \u{20000}';
      expect(await store.commitIndexRecords({ namespace, changes: [{ ...hit, value }] })).toBe(true);
      expect(await store.readIndexRecords({ namespace, keys: [hit.key] })).toEqual([
        { key: hit.key, value, version: expect.any(String) },
      ]);
    });

    it('allows exactly one concurrent insert of an absent key', async () => {
      if (store.getCapabilities().supportsIndexRecords !== true) return;
      const results = await Promise.all(
        ['first', 'second'].map(value => store.commitIndexRecords({ namespace, changes: [{ ...hit, value }] })),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await store.readIndexRecords({ namespace, keys: [hit.key] })).toEqual([
        { key: hit.key, value: results[0] ? 'first' : 'second', version: expect.any(String) },
      ]);
    });
    it('rejects embedded NUL in an index record value before writing any rows', async () => {
      if (store.getCapabilities().supportsIndexRecords !== true) return;
      await expect(
        store.commitIndexRecords({ namespace, changes: [pending, { ...hit, value: 'a\u0000b' }] }),
      ).rejects.toThrow(/value.*U\+0000/);
      expect(await store.listIndexRecords({ namespace, prefix: '', limit: 1 })).toEqual([]);
    });
    it('rejects values over 64 KiB before writing', async () => {
      if (store.getCapabilities().supportsIndexRecords !== true) return;
      await expect(
        store.commitIndexRecords({ namespace, changes: [pending, { ...hit, value: 'é'.repeat(32769) }] }),
      ).rejects.toThrow(/65536/);
      expect(await store.listIndexRecords({ namespace, prefix: '', limit: 1 })).toEqual([]);
    });
    it.each([true, false])('follows the transaction view on rollback: %s', async rollback => {
      if (!store.getCapabilities().supportsTransactions) return;
      const commit = store.transaction(async tx => {
        expect(await tx.commitIndexRecords({ namespace, changes: [hit] })).toBe(true);
        const rows = await tx.readIndexRecords({ namespace, keys: [hit.key] });
        expect(rows).toHaveLength(1);
        expect(await tx.listIndexRecords({ namespace, prefix: 'hit:', limit: 1 })).toEqual(rows);
        if (rollback) throw new Error('rollback index');
      });
      if (rollback) await expect(commit).rejects.toThrow('rollback index');
      else await commit;
      expect(await store.readIndexRecords({ namespace, keys: [hit.key] })).toHaveLength(rollback ? 0 : 1);
    });
    it('pages cleanup by key and clears the manifest with Knowledge', async () => {
      if (store.getCapabilities().supportsIndexRecords !== true) {
        await expect(store.listIndexRecords({ namespace, prefix: '', limit: 1 })).rejects.toMatchObject({
          name: 'KnowledgeUnsupportedCapabilityError',
        });
        return;
      }
      await store.commitIndexRecords({ namespace, changes: [pending, { ...hit, key: 'hit:cd' }, hit] });
      const input = { namespace, prefix: 'hit:', limit: 1 };
      const first = await store.listIndexRecords(input);
      expect(first.map(row => row.key)).toEqual(['hit:ab']);
      const next = await store.listIndexRecords({ ...input, after: first[0]!.key });
      expect(next.map(row => row.key)).toEqual(['hit:cd']);
      await store.dangerouslyClearAll();
      expect(await store.listIndexRecords({ namespace, prefix: '', limit: 10 })).toEqual([]);
    });

    it('rejects repeated keys before applying any changes', async () => {
      if (store.getCapabilities().supportsIndexRecords !== true) {
        await expect(store.readIndexRecords({ namespace, keys: [hit.key] })).rejects.toMatchObject({
          name: 'KnowledgeUnsupportedCapabilityError',
        });
        return;
      }
      await expect(store.commitIndexRecords({ namespace, changes: [hit, hit] })).rejects.toThrow(/duplicate/i);
      expect(await store.readIndexRecords({ namespace, keys: [hit.key] })).toEqual([]);
    });
  });
}
export async function checkKnowledgeManifestUpgrade(store: KnowledgeStorage, drop: () => Promise<unknown>) {
  await store.init();
  await store.dangerouslyClearAll();
  const { scope } = await store.materializeScope({
    address: 'org:upgrade',
    declaration: ORG,
    name: 'Upgrade',
    provenance: host,
  });
  const page = await store.createPage({ parentId: scope.id, name: 'Preserved', provenance: alex });
  await drop();
  await store.init();
  const namespace = 'upgrade';
  expect(
    await store.commitIndexRecords({ namespace, changes: [{ key: 'pending', expected: null, value: 'kept' }] }),
  ).toBe(true);
  await store.init();
  expect(await store.readIndexRecords({ namespace, keys: ['pending'] })).toMatchObject([{ value: 'kept' }]);
  expect(await store.getPage({ id: page.id, read: 'all' })).toEqual(page);
}

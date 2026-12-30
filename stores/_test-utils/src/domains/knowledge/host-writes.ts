import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { knowledgePositionBetween, MastraCompositeStore } from '@mastra/core/storage';
import type { KnowledgePageWrite, KnowledgeStorage } from '@mastra/core/storage';
import { beforeEach, describe, expect, it } from 'vitest';

const faq = { scope: 'org:acme', path: 'guides/faq', name: 'FAQ' };
const conflict = { name: 'KnowledgeConflictError' };
type Tools = Record<string, { execute?: (input: never, context: never) => unknown }>;

/**
 * `Knowledge.upsertPage` with `expected` against a real adapter: it updates only the page the host
 * read, at the version it read, and refuses (writing nothing) once that page was edited, removed or
 * replaced by a new page at the same path. A parent page moved after the read is followed. `createStore` returns a fresh or cleared store each time.
 */
export function createKnowledgeHostWriteTests(createStore: () => Promise<KnowledgeStorage> | KnowledgeStorage): void {
  describe('Knowledge host writes with an expected page (schema 4)', () => {
    let store: KnowledgeStorage;
    let knowledge: Knowledge;

    beforeEach(async () => {
      store = await createStore();
      await store.init();
      await store.dangerouslyClearAll();
      const storage = new MastraCompositeStore({ id: 'host-writes', domains: { knowledge: store } });
      knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    });

    /**
     * Runs `race` once, after the move's lookup and just before its write: before the write's
     * transaction on stores that have them (another writer can't get in once it holds its locks).
     */
    const beforeMoveWrite = (race: () => Promise<unknown>) => {
      if (store.getCapabilities().supportsTransactions) {
        const transaction = store.transaction.bind(store);
        store.transaction = async (operation, options) => {
          store.transaction = transaction;
          await race();
          return transaction(operation, options);
        };
        return;
      }
      const move = store.movePage.bind(store);
      store.movePage = async input => {
        store.movePage = move;
        await race();
        return move(input);
      };
    };

    describe('text with a NUL character, on a store that cannot save it', () => {
      const text = 'a\u0000b';
      const provenance = { author: 'ana' };
      const refused = (field: string) => ({ message: expect.stringMatching(new RegExp(`${field}.*NUL character`)) });

      it.each(['name', 'description', 'body'])('refuses a new page and an edit with it in %s', async field => {
        expect(store.getCapabilities().cannotSaveNulText).toBe(true);
        await expect(knowledge.upsertPage({ ...faq, [field]: text })).rejects.toMatchObject(refused(field));

        const { page, status } = await knowledge.upsertPage({ ...faq, description: 'before', body: 'before' });
        expect(status).toBe('created');
        await expect(knowledge.upsertPage({ ...faq, [field]: text })).rejects.toMatchObject(refused(field));
        expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({
          version: 1,
          name: faq.name,
          description: 'before',
          body: 'before',
        });
      });

      it.each([
        ['path', { path: `dir/${text}` }],
        ['path', { path: `${text}/leaf` }],
        ['scope', { scope: `org:${text}` }],
        ['body', { body: text }],
      ])('refuses a new page with it in the %s before creating its scope or parents: %j', async (field, odd) => {
        const page = { scope: 'org:newco', path: 'dir/leaf', name: 'Leaf', ...odd };
        await expect(knowledge.upsertPage(page)).rejects.toMatchObject(refused(field));
        expect(await store.getScopesByAddress(['org:newco'])).toEqual([]);
      });

      it('refuses a note with it in a mention, before creating the scopes it is stamped with', async () => {
        await knowledge.upsertPage(faq);
        const { scope, path } = faq;
        await expect(
          knowledge.addNote({ scope, path, text: `See [[org:acme#${text}]]`, stamps: ['org:newco'] }),
        ).rejects.toMatchObject(refused('text'));
        const note = await knowledge.addNote({ scope, path, text: 'fine' });
        await expect(knowledge.updateNote({ id: note.id, text: `[[org:acme#${text}]]` })).rejects.toMatchObject(
          refused('text'),
        );
        expect(await store.getScopesByAddress(['org:newco'])).toEqual([]);
        expect((await store.listNotes({ pageId: note.pageId, read: 'all' })).notes).toMatchObject([{ text: 'fine' }]);
      });

      it('finds no page or scope with it, and still finds the others', async () => {
        const { page } = await knowledge.upsertPage(faq);
        expect(await knowledge.removePage({ scope: faq.scope, path: text })).toBeNull();
        expect(await knowledge.removePage({ scope: `org:${text}`, path: 'faq' })).toBeNull();
        const { scopeId } = page;
        const paths = [[text], ['guides', 'faq'], ['guides', text]];
        const found = await store.getPagesByPaths!({ scopeId, paths, read: 'all' });
        expect(found.map(hit => hit?.id)).toEqual([undefined, page.id, undefined]);
        expect(await store.getScopesByAddress([`org:${text}`, faq.scope])).toMatchObject([{ id: scopeId }]);
      });

      it('refuses it in an author', async () => {
        const { page } = await knowledge.upsertPage(faq);
        const { scope, path } = faq;
        const note = await knowledge.addNote({ scope, path, text: 'fine' });
        const other = (await knowledge.upsertPage({ ...faq, path: 'guides/other' })).page;
        const odd = { author: text };

        await expect(knowledge.upsertPage({ ...faq, body: 'x', ...odd })).rejects.toMatchObject(refused('author'));
        await expect(knowledge.addNote({ scope, path, text: 'x', ...odd })).rejects.toMatchObject(refused('author'));
        await expect(knowledge.removePage({ scope, path, ...odd })).rejects.toMatchObject(refused('deletedBy'));
        await expect(store.removeNote({ id: note.id, deletedBy: text, provenance })).rejects.toMatchObject(
          refused('deletedBy'),
        );
        const merge = { sourceId: other.id, sourceVersion: other.version, targetId: page.id, provenance: odd };
        await expect(store.mergePages(merge)).rejects.toMatchObject(refused('provenance'));
        const restamp = { id: note.id, expectedVersion: note.version, stampScopeIds: [page.scopeId], provenance: odd };
        await expect(store.restampNote(restamp)).rejects.toMatchObject(refused('provenance'));
        if (store.restoreDeletedPage) {
          const deleted = (await knowledge.upsertPage({ ...faq, path: 'guides/deleted' })).page;
          const { version } = await store.deletePage({ id: deleted.id, expectedVersion: 1, deletedBy: 'ana' });
          const restore = { id: deleted.id, expectedVersion: version, provenance: odd, validate: async () => {} };
          await expect(store.restoreDeletedPage(restore)).rejects.toMatchObject(refused('provenance'));
        }

        for (const id of [page.id, other.id]) {
          const live = await store.getPage({ id, read: 'all' });
          expect(live?.version).toBe(1);
          expect(live?.deletedAt).toBeFalsy();
        }
        expect((await store.listNotes({ pageId: page.id, read: 'all' })).notes).toMatchObject([{ id: note.id }]);
      });

      // A run creates a thread's scope only when it first writes there.
      it.each([
        ['name', 'knowledge_page', { op: 'write', scope: 'thread:t-1', name: text }],
        ['body', 'knowledge_page', { op: 'write', scope: 'thread:t-1', name: 'Leaf', body: text }],
        ['text', 'knowledge_note', { op: 'add', page: 'org:acme#guides/faq', scope: ['thread:t-1'], text }],
      ])('refuses it in the %s of a %s call before creating a scope: %j', async (field, tool, input) => {
        await knowledge.upsertPage(faq);
        const tools = knowledge.createTools({ principals: ['org:acme', 'thread:t-1'] }) as Tools;
        const call = async () => tools[tool]!.execute!(input as never, {} as never);
        await expect(call()).rejects.toMatchObject(refused(field));
        expect(await store.getScopesByAddress(['thread:t-1'])).toEqual([]);
      });

      it('refuses it in a page id, a position, a link and a pin', async () => {
        const { page } = await knowledge.upsertPage(faq);
        const parentId = page.parentId!;
        const child = { parentId, key: 'odd', name: 'Odd', provenance };
        await expect(store.createPage({ ...child, id: text })).rejects.toMatchObject(refused('id'));
        await expect(store.createPage({ ...child, position: text })).rejects.toMatchObject(refused('position'));
        await expect(
          store.movePage({ id: page.id, expectedVersion: 1, parentId, position: text, provenance }),
        ).rejects.toMatchObject(refused('position'));
        await expect(
          store.replacePageBodyLinks({ pageId: page.id, links: [{ ref: text, toPageId: null, count: 1 }] }),
        ).rejects.toMatchObject(refused('links'));
        const pin = { pageId: page.id, audience: ['org:acme'], createdBy: 'ana' };
        await expect(store.addPinAudience({ ...pin, createdBy: text })).rejects.toMatchObject(refused('createdBy'));
        await expect(store.addPinAudience({ ...pin, audience: [text] })).rejects.toMatchObject(refused('audience'));
        await expect(
          store.removePinAudience({ pageId: page.id, audience: ['org:acme'], removedBy: text }),
        ).rejects.toMatchObject(refused('removedBy'));
      });

      it('refuses it in a key, for a new page and a move', async () => {
        const { page } = await knowledge.upsertPage(faq);
        const parentId = page.parentId!;
        await expect(store.createPage({ parentId, key: text, name: 'Odd', provenance })).rejects.toMatchObject(
          refused('key'),
        );
        await expect(
          store.movePage({ id: page.id, expectedVersion: 1, parentId, key: text, provenance }),
        ).rejects.toMatchObject(refused('key'));
        expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({ key: 'faq', version: 1 });
      });

      it('refuses it in a note', async () => {
        const { page } = await knowledge.upsertPage(faq);
        await expect(
          store.addNote({ pageId: page.id, text, stampScopeIds: [page.scopeId], mentions: [], provenance }),
        ).rejects.toMatchObject(refused('text'));
        expect((await store.listNotes({ pageId: page.id, read: 'all' })).notes).toEqual([]);
      });

      it('refuses it in a new scope', async () => {
        const scope = { address: 'org:odd', declaration: 'org:$orgId', name: 'Odd', provenance };
        await expect(store.materializeScope({ ...scope, address: `org:${text}` })).rejects.toMatchObject(
          refused('address'),
        );
        await expect(store.materializeScope({ ...scope, declaration: text })).rejects.toMatchObject(
          refused('declaration'),
        );
        await expect(store.materializeScope({ ...scope, pages: [{ key: 'home', name: text }] })).rejects.toMatchObject(
          refused('pages'),
        );
      });

      it('refuses a batch that holds it, and writes none of it', async () => {
        const { page } = await knowledge.upsertPage({ ...faq, body: 'before' });
        const { scopeId } = page;
        const update = { op: 'update' as const, id: page.id, scopeId, expectedVersion: 1, provenance };
        const note = { op: 'add-note' as const, id: 'note-1', pageId: page.id, scopeId, mentions: [], provenance };
        const writes: [string, KnowledgePageWrite][] = [
          ['body', { ...update, body: text }],
          ['name', { ...update, name: text }],
          ['text', { ...note, text, stampScopeIds: [scopeId] }],
          ['provenance', { ...update, body: 'x', provenance: { author: text } }],
          ['deletedBy', { op: 'delete', id: page.id, scopeId, expectedVersion: 1, deletedBy: text }],
        ];
        for (const [field, write] of writes) {
          await expect(
            store.applyPageWrites!({
              writes: [{ ...note, id: 'note-0', text: 'fine', stampScopeIds: [scopeId] }, write],
            }),
          ).rejects.toMatchObject(refused(field));
        }
        expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({ body: 'before', version: 1 });
        expect((await store.listNotes({ pageId: page.id, read: 'all' })).notes).toEqual([]);
      });

      it.each(['title', 'body', 'externalId'])('names the field of a sequence item with it in %s', async field => {
        const { page } = await knowledge.upsertPage(faq);
        await store.sequences!.markSequence({ pageId: page.id });
        const item = { externalId: 'one', occurredAt: new Date(), body: 'x', writtenBy: 'ana', resolvedSchema: null };
        await expect(
          store.sequences!.upsertItem({ sequenceId: page.id, ...item, [field]: text }),
        ).rejects.toMatchObject({ name: 'KnowledgeSequenceItemInvalidError', field });
      });
    });

    it('fills the page it read, and refuses once someone else has written it', async () => {
      const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });

      const filled = await knowledge.upsertPage({
        ...faq,
        body: 'See [[org:acme#guides]]',
        expected: { id: page.id, version: 1 },
      });
      expect(filled).toMatchObject({ status: 'updated', page: { id: page.id, version: 2 } });
      expect(await store.listPageLinks({ pageIds: [page.id], read: 'all', direction: 'out' })).toHaveLength(1);

      await knowledge.upsertPage({ ...faq, body: 'Agent notes', author: 'agent:a' });
      await expect(
        knowledge.upsertPage({ ...faq, body: 'imported', expected: { id: page.id, version: 2 } }),
      ).rejects.toMatchObject(conflict);
      expect((await store.getPage({ id: page.id, read: 'all' }))?.body).toBe('Agent notes');
    });

    it('refuses a different page that replaced it at the same path, also at version 1', async () => {
      const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
      await knowledge.removePage(faq);
      const replacement = await knowledge.upsertPage({ ...faq, body: 'Replacement' });
      expect(replacement.page.version).toBe(1);
      expect(replacement.page.id).not.toBe(page.id);

      await expect(
        knowledge.upsertPage({ ...faq, body: 'imported', expected: { id: page.id, version: 1 } }),
      ).rejects.toMatchObject(conflict);
      expect((await store.getPage({ id: replacement.page.id, read: 'all' }))?.body).toBe('Replacement');
    });

    it('follows the page it read when a parent page is moved between the read and the write', async () => {
      const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
      const archive = await knowledge.upsertPage({ scope: 'org:acme', path: 'archive', name: 'Archive' });
      const update = store.updatePage.bind(store);
      store.updatePage = async input => {
        store.updatePage = update;
        const guides = (await store.getPage({ id: page.parentId!, read: 'all' }))!;
        await store.movePage({
          id: guides.id,
          expectedVersion: guides.version,
          parentId: archive.page.id,
          provenance: { author: 'agent:a' },
        });
        return update(input);
      };

      const filled = await knowledge.upsertPage({ ...faq, body: 'imported', expected: { id: page.id, version: 1 } });
      expect(filled).toMatchObject({ status: 'updated', page: { id: page.id, version: 2, body: 'imported' } });
      const moved = await store.getPageByPath({
        scopeId: page.scopeId,
        path: ['archive', 'guides', 'faq'],
        read: 'all',
      });
      expect(moved?.id).toBe(page.id);
      expect(await knowledge.removePage(faq)).toBeNull();
      expect(await knowledge.removePage({ scope: 'org:acme', path: 'guides' })).toBeNull();
    });

    it('refuses a page edited or removed after its read, and creates nothing in its place', async () => {
      const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
      const update = store.updatePage.bind(store);
      store.updatePage = async input => {
        store.updatePage = update;
        await update({ id: page.id, expectedVersion: 1, body: 'Agent notes', provenance: { author: 'agent:a' } });
        return update(input);
      };
      await expect(
        knowledge.upsertPage({ ...faq, body: 'imported', expected: { id: page.id, version: 1 } }),
      ).rejects.toMatchObject(conflict);
      expect((await store.getPage({ id: page.id, read: 'all' }))?.body).toBe('Agent notes');

      store.updatePage = async input => {
        store.updatePage = update;
        // The page and its parent are removed between the host's read and its write.
        await store.deletePage({ id: page.id, expectedVersion: 2, deletedBy: 'agent:a' });
        const parent = (await store.getPage({ id: page.parentId!, read: 'all' }))!;
        await store.deletePage({ id: parent.id, expectedVersion: parent.version, deletedBy: 'agent:a' });
        return update(input);
      };
      await expect(
        knowledge.upsertPage({ ...faq, body: 'imported', expected: { id: page.id, version: 2 } }),
      ).rejects.toMatchObject(conflict);
      expect(await knowledge.removePage({ scope: 'org:acme', path: 'guides' })).toBeNull();
      expect(await knowledge.removePage(faq)).toBeNull();
    });

    it('removes the page it read, and refuses once someone else has written it or it was replaced', async () => {
      const { page } = await knowledge.upsertPage({ ...faq, body: 'imported' });
      await knowledge.upsertPage({ ...faq, body: 'Agent notes', author: 'agent:a' });
      await expect(knowledge.removePage({ ...faq, expected: { id: page.id, version: 1 } })).rejects.toMatchObject(
        conflict,
      );
      expect((await store.getPage({ id: page.id, read: 'all' }))?.body).toBe('Agent notes');

      await knowledge.removePage(faq);
      const replacement = await knowledge.upsertPage({ ...faq, body: 'Replacement' });
      await expect(knowledge.removePage({ ...faq, expected: { id: page.id, version: 1 } })).rejects.toMatchObject(
        conflict,
      );
      expect((await store.getPage({ id: replacement.page.id, read: 'all' }))?.body).toBe('Replacement');

      const removed = await knowledge.removePage({ ...faq, expected: { id: replacement.page.id, version: 1 } });
      expect(removed?.id).toBe(replacement.page.id);
      expect((await store.getPage({ id: replacement.page.id, read: 'all' }))?.deletedAt).toBeTruthy();
      // Gone before the lookup, or never there: still a conflict, not `null`.
      const gone = { id: replacement.page.id, version: 1 };
      await expect(knowledge.removePage({ ...faq, expected: gone })).rejects.toMatchObject(conflict);
      await expect(knowledge.removePage({ scope: 'org:nobody', path: 'faq', expected: gone })).rejects.toMatchObject(
        conflict,
      );
    });

    it('refuses to remove a page written or removed between its read and the delete', async () => {
      const { page } = await knowledge.upsertPage({ ...faq, body: 'imported' });
      const remove = store.deletePage.bind(store);
      store.deletePage = async input => {
        store.deletePage = remove;
        // Another writer lands after the host read the page at version 1.
        await store.updatePage({
          id: page.id,
          expectedVersion: 1,
          body: 'Agent notes',
          provenance: { author: 'agent:a' },
        });
        return remove(input);
      };
      await expect(knowledge.removePage({ ...faq, expected: { id: page.id, version: 1 } })).rejects.toMatchObject(
        conflict,
      );
      expect((await store.getPage({ id: page.id, read: 'all' }))?.body).toBe('Agent notes');

      store.deletePage = async input => {
        store.deletePage = remove;
        await remove({ id: page.id, expectedVersion: 2, deletedBy: 'agent:a' });
        return remove(input);
      };
      await expect(knowledge.removePage({ ...faq, expected: { id: page.id, version: 2 } })).rejects.toMatchObject(
        conflict,
      );
    });

    it('moves only the page it read: refuses one that took the path, before or after the lookup', async () => {
      const move = store.movePage.bind(store);
      for (const before of [true, false]) {
        const shelf = await knowledge.upsertPage({ scope: 'org:acme', path: `shelf-${before}`, name: 'Shelf' });
        const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
        // The page moves away and a fresh page, also at version 1, takes its path.
        const swap = async () => {
          await move({ id: page.id, expectedVersion: 1, parentId: shelf.page.id, provenance: { author: 'agent:a' } });
          return (await knowledge.upsertPage({ ...faq, body: 'Newcomer' })).page;
        };
        let newcomer = before ? await swap() : undefined;
        if (!before) beforeMoveWrite(async () => (newcomer = await swap()));
        await expect(
          knowledge.movePage({ ...faq, toScope: 'org:other', expected: { id: page.id, version: 1 } }),
        ).rejects.toMatchObject(conflict);
        const [other] = await store.getScopesByAddress(['org:other']);
        expect(other ? await store.getPageByPath({ scopeId: other.id, path: ['faq'], read: 'all' }) : null).toBeNull();
        expect(await store.getPage({ id: newcomer!.id, read: 'all' })).toMatchObject({
          version: 1,
          parentId: page.parentId,
        });
        await knowledge.removePage(faq);
      }
      const { page } = await knowledge.upsertPage({ ...faq, body: 'placeholder' });
      const moved = await knowledge.movePage({ ...faq, toScope: 'org:other', expected: { id: page.id, version: 1 } });
      expect(moved).toMatchObject({ id: page.id, version: 2 });
    });

    it('refuses a move whose page an ancestor move carried off after the lookup; a removed parent stays not found', async () => {
      const guides = (await knowledge.upsertPage({ scope: 'org:acme', path: 'guides', name: 'Guides' })).page;
      const page = (await knowledge.upsertPage({ scope: 'org:acme', path: 'guides/setup', name: 'Setup' })).page;
      const shelf = (await knowledge.upsertPage({ scope: 'org:acme', path: 'shelf', name: 'Shelf' })).page;
      const lookup = store.getPageByPath.bind(store);
      store.getPageByPath = async input => {
        store.getPageByPath = lookup;
        const found = await lookup(input);
        // Changes the page's path, not its version.
        await store.movePage({
          id: guides.id,
          expectedVersion: guides.version,
          parentId: shelf.id,
          provenance: { author: 'agent:a' },
        });
        return found;
      };
      await expect(
        knowledge.movePage({
          scope: 'org:acme',
          path: 'guides/setup',
          toScope: 'org:other',
          expected: { id: page.id, version: 1 },
        }),
      ).rejects.toMatchObject(conflict);
      expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({ version: 1, parentId: guides.id });

      const bin = (await knowledge.upsertPage({ scope: 'org:acme', path: 'bin', name: 'Bin' })).page;
      beforeMoveWrite(() => store.deletePage({ id: bin.id, expectedVersion: bin.version, deletedBy: 'agent:a' }));
      await expect(
        knowledge.movePage({
          scope: 'org:acme',
          path: 'shelf/guides/setup',
          parent: 'bin',
          expected: { id: page.id, version: 1 },
        }),
      ).rejects.toMatchObject({ name: 'KnowledgeNotFoundError' });
      expect(await store.getPage({ id: page.id, read: 'all' })).toMatchObject({ version: 1, parentId: guides.id });
    });

    it('re-resolves links by a renamed page’s former name', async () => {
      const out = async (pageId: string) =>
        (await store.listPageLinks({ pageIds: [pageId], read: 'all', direction: 'out' })).map(l => l.toPageId);
      const kept = (await knowledge.upsertPage({ scope: 'org:acme', path: 'notes-a', name: 'Notes' })).page;
      const renamed = (await knowledge.upsertPage({ scope: 'org:acme', path: 'notes-b', name: 'Notes' })).page;
      const hub = (await knowledge.upsertPage({ scope: 'org:acme', path: 'notes-hub', name: 'Hub', body: '[[Notes]]' }))
        .page;
      expect(await out(hub.id)).toEqual([]);
      await store.updatePage({ id: renamed.id, expectedVersion: 1, name: 'Other', provenance: { author: 'agent:a' } });
      await knowledge.relinkPage({ id: renamed.id, change: 'renamed', formerName: 'Notes' });
      expect(await out(hub.id)).toEqual([kept.id]);
    });

    it('relinks a page written by id: its own links, links to it, and a moved subtree', async () => {
      const provenance = { author: 'agent:a' };
      const out = async (pageId: string) =>
        (await store.listPageLinks({ pageIds: [pageId], read: 'all', direction: 'out' })).map(l => l.toPageId);
      const hub = (
        await knowledge.upsertPage({
          scope: 'org:acme',
          path: 'hub',
          name: 'Hub',
          body: 'See [[Target]] and [[org:acme#new/doc/kid]].',
        })
      ).page;
      const doc = (await knowledge.upsertPage({ scope: 'org:acme', path: 'doc', name: 'Doc', body: 'none' })).page;
      const target = (await knowledge.upsertPage({ scope: 'org:acme', path: 'draft', name: 'Draft' })).page;
      const kid = (await knowledge.upsertPage({ scope: 'org:acme', path: 'doc/kid', name: 'Kid' })).page;

      const edited = await store.updatePage({ id: doc.id, expectedVersion: 1, body: 'See [[Draft]].', provenance });
      await knowledge.relinkPage({ id: doc.id, change: 'body' });
      expect(await out(doc.id)).toEqual([target.id]);

      await store.updatePage({ id: target.id, expectedVersion: 1, name: 'Target', provenance });
      await knowledge.relinkPage({ id: target.id, change: 'renamed', formerName: 'Draft' });
      expect(await out(hub.id)).toEqual([target.id]);

      const destination = (await knowledge.upsertPage({ scope: 'org:acme', path: 'new', name: 'New' })).page;
      await store.movePage({ id: doc.id, expectedVersion: edited.version, parentId: destination.id, provenance });
      await knowledge.relinkPage({ id: doc.id, change: 'moved' });
      expect((await out(hub.id)).sort()).toEqual([target.id, kid.id].sort());

      await store.deletePage({ id: target.id, expectedVersion: 2, deletedBy: 'agent:a' });
      await knowledge.relinkPage({ id: target.id, change: 'removed' });
      expect(await out(hub.id)).toEqual([kid.id]);
    });
  });

  describe('Knowledge.removePage with children', () => {
    let store: KnowledgeStorage;
    let knowledge: Knowledge;

    beforeEach(async () => {
      store = await createStore();
      await store.init();
      await store.dangerouslyClearAll();
      const storage = new MastraCompositeStore({ id: 'host-tree-deletes', domains: { knowledge: store } });
      knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    });

    /** Root, two children and one grandchild under `org:acme#wiki`, plus a page linking to the grandchild. */
    const tree = async () => {
      const root = (await knowledge.upsertPage({ scope: 'org:acme', path: 'wiki', name: 'Wiki' })).page;
      await knowledge.upsertPage({ scope: 'org:acme', path: 'wiki/a', name: 'A' });
      await knowledge.upsertPage({ scope: 'org:acme', path: 'wiki/b', name: 'B' });
      const a1 = (await knowledge.upsertPage({ scope: 'org:acme', path: 'wiki/a/a1', name: 'A1' })).page;
      const linker = (
        await knowledge.upsertPage({
          scope: 'org:acme',
          path: 'linker',
          name: 'Linker',
          body: 'See [[org:acme#wiki/a/a1]]',
        })
      ).page;
      return { root, a1, linker };
    };
    const liveUnder = async (scopeId: string) =>
      (await store.listPages({ scopeId, read: 'all' })).pages.filter(page => !page.deletedAt).map(page => page.name);

    it('deletes the whole subtree by id, and links to its pages stop resolving', async () => {
      const { root, a1, linker } = await tree();
      expect((await store.listPageLinks({ pageIds: [linker.id], read: 'all', direction: 'out' }))[0]?.toPageId).toBe(
        a1.id,
      );

      await expect(knowledge.removePage({ id: root.id })).rejects.toThrow('"Wiki" has child pages: 4 pages with it.');
      const removed = await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 4 });

      expect(removed?.id).toBe(root.id);
      expect((await liveUnder(root.scopeId)).sort()).toEqual(['Linker']);
      const links = await store.listPageLinks({ pageIds: [linker.id], read: 'all', direction: 'out' });
      expect(links.map(link => link.toPageId).filter(Boolean)).toEqual([]);
    });

    it('deletes nothing when one page of the subtree fails to delete', async () => {
      const { root } = await tree();
      if (!store.getCapabilities().supportsTransactions) return;
      const transaction = store.transaction.bind(store);
      store.transaction = (operation, options) =>
        transaction(view => {
          const remove = view.deletePage.bind(view);
          let calls = 0;
          view.deletePage = async input => {
            if (++calls === 3) throw new Error('disk full');
            return remove(input);
          };
          return operation(view);
        }, options);

      await expect(knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 4 })).rejects.toThrow(
        'disk full',
      );
      store.transaction = transaction;
      expect((await liveUnder(root.scopeId)).sort()).toEqual(['A', 'A1', 'B', 'Linker', 'Wiki']);
    });

    /** `org:acme#wiki` with 20 keyed pages under it, and 150 pages outside it each linking one by path. */
    const linkedWiki = async () => {
      const root = (await knowledge.upsertPage({ scope: 'org:acme', path: 'wiki', name: 'Wiki' })).page;
      const paths = ['wiki'];
      const ids = [root.id];
      for (let i = 1; i <= 20; i++) {
        const { page } = await knowledge.upsertPage({ scope: 'org:acme', path: `wiki/p${i}`, name: `P${i}` });
        paths.push(`wiki/p${i}`);
        ids.push(page.id);
      }
      const linkers: string[] = [];
      for (let i = 0; i < 150; i++) {
        const { page } = await knowledge.upsertPage({
          scope: 'org:acme',
          path: `linker-${i}`,
          name: `Linker ${i}`,
          body: `See [[org:acme#${paths[i % paths.length]}]]`,
        });
        linkers.push(page.id);
      }
      return { root, ids, linkers };
    };
    const resolved = async (linkers: string[]) =>
      (await store.listPageLinks({ pageIds: linkers, read: 'all', direction: 'out' })).filter(link => link.toPageId)
        .length;

    it('re-resolves more than 100 pages linking into a deleted tree', async () => {
      const { root, ids, linkers } = await linkedWiki();
      expect(await resolved(linkers)).toBe(150);

      await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 21 });
      expect(await store.listPageBodyLinkSources({ toPageIds: ids })).toEqual([]);
    });

    it('re-resolves more than 100 pages linking into a moved tree by its old paths', async () => {
      const { linkers } = await linkedWiki();
      await knowledge.upsertPage({ scope: 'org:acme', path: 'archive', name: 'Archive' });
      expect(await resolved(linkers)).toBe(150);

      await knowledge.movePage({ scope: 'org:acme', path: 'wiki', parent: 'archive' });
      expect(await resolved(linkers)).toBe(0);
    });

    /** `org:acme#wiki` and keyless pages under it, `count` pages in all: 100 sections, the rest spread under them. */
    const bigWiki = async (count: number, scope = 'org:acme') => {
      const root = (await knowledge.upsertPage({ scope, path: 'wiki', name: 'Wiki' })).page;
      const provenance = { author: 'agent:seed' };
      const create = async (parentId: string, depth: number, prefix: string, n: number) => {
        const positions: string[] = [];
        for (let i = 0; i < n; i++) positions.push(knowledgePositionBetween(positions[i - 1]));
        const rows = positions.map((position, i) => ({ id: `${prefix}-${i}`, name: `${prefix} ${i}`, position }));
        for (let start = 0; start < rows.length; start += 1000) {
          const batch = rows.slice(start, start + 1000);
          if (store.applyPageWrites) {
            await store.applyPageWrites({
              writes: batch.map(row => ({
                op: 'create' as const,
                ...row,
                scopeId: root.scopeId,
                parentId,
                depth,
                provenance,
              })),
            });
          } else {
            for (let i = 0; i < batch.length; i += 50) {
              await Promise.all(
                batch
                  .slice(i, i + 50)
                  .map(row => store.createPage({ parentId, name: row.name, position: row.position, provenance })),
              );
            }
          }
        }
        return (await store.listChildPages({ parentId, read: 'all', limit: 100 })).pages;
      };
      // The root sits right under the scope page, at depth 1.
      const sections = await create(root.id, 2, 'section', 100);
      const rest = count - 101;
      for (const [i, section] of sections.entries()) {
        await create(section.id, 3, `s${i}-page`, Math.floor(rest / 100) + (i < rest % 100 ? 1 : 0));
      }
      return root;
    };
    /** Every live ordinary page in the scope, read page by page. */
    const livePages = async (scopeId: string) => {
      const pages: Awaited<ReturnType<KnowledgeStorage['listPages']>>['pages'] = [];
      let cursor: string | undefined;
      do {
        const out = await store.listPages({ scopeId, read: 'all', cursor, limit: 100 });
        pages.push(...out.pages);
        cursor = out.nextCursor;
      } while (cursor);
      return pages;
    };
    /** Counts transactions on the store, and how long each took. */
    const timedTransactions = () => {
      const transaction = store.transaction.bind(store);
      const times: number[] = [];
      store.transaction = async (operation, options) => {
        const start = performance.now();
        try {
          return await transaction(operation, options);
        } finally {
          times.push(Math.round(performance.now() - start));
        }
      };
      return { times, restore: () => (store.transaction = transaction) };
    };

    it('deletes a 10,000-page tree in one call, 1,000 pages per transaction', { timeout: 600_000 }, async () => {
      if (!store.getCapabilities().supportsTransactions) return;
      const root = await bigWiki(10_000);
      expect(await livePages(root.scopeId)).toHaveLength(10_000);

      const { times, restore } = timedTransactions();
      const start = performance.now();
      await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 10_000 });
      restore();
      console.info(
        `[tree-delete] 10,000 pages: ${Math.round(performance.now() - start)} ms total; per transaction ms: ${times.join(', ')}`,
      );
      expect(times).toHaveLength(10);
      expect(await liveUnder(root.scopeId)).toEqual([]);
    });

    it(
      'stops after a failed chunk with the rest of the tree whole, and a second call finishes it',
      { timeout: 600_000 },
      async () => {
        if (!store.getCapabilities().supportsTransactions) return;
        const root = await bigWiki(2_500);
        const transaction = store.transaction.bind(store);
        let chunks = 0;
        store.transaction = (operation, options) =>
          transaction(view => {
            if (++chunks !== 2) return operation(view);
            const remove = view.deletePage.bind(view);
            let calls = 0;
            view.deletePage = async input => {
              if (++calls === 500) throw new Error('disk full');
              return remove(input);
            };
            return operation(view);
          }, options);

        await expect(knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 2_500 })).rejects.toThrow(
          'Deleted 1000 of 2500 pages under "Wiki", then stopped: disk full. The rest of the tree is whole; to delete it, call again with expectedPages: 1500.',
        );
        store.transaction = transaction;
        // The failed chunk rolled back whole; every page left still has its parent.
        const left = await livePages(root.scopeId);
        const ids = new Set(left.map(p => p.id));
        expect(left).toHaveLength(1_500);
        for (const page of left) if (page.parentId !== root.scopeId) expect(ids.has(page.parentId!)).toBe(true);

        await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 1_500 });
        expect(await liveUnder(root.scopeId)).toEqual([]);
      },
    );

    it('refuses a stale root version from an agent before deleting any chunk', { timeout: 600_000 }, async () => {
      // The agent tool takes expectedVersion from the caller; the root itself goes in the last chunk.
      const tools = new Knowledge({
        storage: new MastraCompositeStore({ id: 'host-tree-deletes-tool', domains: { knowledge: store } }),
        scopes: knowledgeMemoryScopes(),
        tools: { read: true, write: { allowBulkEdits: true } },
      }).createTools();
      const root = await bigWiki(1_002, 'resource:u-1');
      await knowledge.upsertPage({ scope: 'resource:u-1', path: 'wiki', name: 'Wiki', body: 'edited after the read' });
      await expect(
        tools.knowledge_page!.execute!(
          {
            op: 'delete',
            page: root.id,
            expectedVersion: root.version,
            withChildren: true,
            expectedPages: 1_002,
          } as never,
          { agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } } as never,
        ),
      ).rejects.toThrow('version conflict');
      expect(await livePages(root.scopeId)).toHaveLength(1_002);
    });
  });
}

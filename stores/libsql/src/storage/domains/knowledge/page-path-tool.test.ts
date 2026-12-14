import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { LibSQLStore } from '../../index';
import { LibSQLKnowledgeSequences } from './sequences';
import { KnowledgeLibSQL } from './index';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-page-path-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('knowledge_page create with a path in name, on a LibSQL file', () => {
  it('a page the store refuses after its new parents are made writes nothing', async () => {
    const knowledge = new Knowledge({
      storage: new LibSQLStore({ id: 'page-path', url: `file:${join(dir, 'page-path.db')}` }),
      tools: true,
      scopes: knowledgeMemoryScopes(),
    });
    const tools = knowledge.createTools({ principals: ['org:acme'] });
    const create = (name: string) =>
      tools.knowledge_page!.execute!({ op: 'write', scope: 'org:acme', name } as never, {} as never) as Promise<any>;
    const createPage = KnowledgeLibSQL.prototype.createPage;
    const spy = vi
      .spyOn(KnowledgeLibSQL.prototype, 'createPage')
      .mockImplementation(function (this: KnowledgeLibSQL, input) {
        if (input.key === 'leaf') return Promise.reject(new Error('store refused the page'));
        return createPage.call(this, input);
      });

    await expect(create('p/r/leaf')).rejects.toThrow('store refused the page');
    // The parents were made inside the transaction before the page failed.
    expect(spy.mock.calls.map(([input]) => input.key)).toEqual(['p', 'r', 'leaf']);
    spy.mockRestore();

    const store = await knowledge.getStorage();
    const [scope] = await store.getScopesByAddress(['org:acme']);
    expect((await store.listChildPages({ parentId: scope!.id, read: 'all' })).pages).toEqual([]);

    const made = await create('p/r/leaf');
    expect(made.page.ref).toBe('org:acme#p/r/leaf');
  });

  it('marks the leaf of a new path a sequence, the parents plain, and a refused mark writes nothing', async () => {
    const knowledge = new Knowledge({
      storage: new LibSQLStore({ id: 'page-path-seq', url: `file:${join(dir, 'page-path-seq.db')}` }),
      tools: true,
      scopes: knowledgeMemoryScopes(),
    });
    const tools = knowledge.createTools({ principals: ['org:acme'] });
    const create = (name: string) =>
      tools.knowledge_page!.execute!(
        { op: 'write', scope: 'org:acme', name, sequence: { orderBy: 'position' } } as never,
        {} as never,
      ) as Promise<any>;
    const store = await knowledge.getStorage();

    const spy = vi
      .spyOn(LibSQLKnowledgeSequences.prototype, 'markSequence')
      .mockRejectedValueOnce(new Error('store refused the mark'));
    await expect(create('a/b/c')).rejects.toThrow('store refused the mark');
    spy.mockRestore();
    const [scope] = await store.getScopesByAddress(['org:acme']);
    expect((await store.listChildPages({ parentId: scope!.id, read: 'all' })).pages).toEqual([]);

    const made = await create('a/b/c');
    expect(made.page.ref).toBe('org:acme#a/b/c');
    expect(await store.sequences!.getSequence({ pageId: made.page.id })).toMatchObject({ orderBy: 'position' });
    for (const path of [['a'], ['a', 'b']]) {
      const parent = await store.getPageByPath({ scopeId: scope!.id, path, read: 'all' });
      expect(parent).toBeTruthy();
      expect(await store.sequences!.getSequence({ pageId: parent!.id })).toBeNull();
    }
  });

  it('refuses a single-page create whose ref is over 512 before writing it, and links one at exactly 512', async () => {
    const knowledge = new Knowledge({
      storage: new LibSQLStore({ id: 'page-ref-length', url: `file:${join(dir, 'page-ref-length.db')}` }),
      tools: true,
      scopes: knowledgeMemoryScopes(),
    });
    const tools = knowledge.createTools({ principals: ['org:acme'] });
    const create = (input: Record<string, unknown>) =>
      tools.knowledge_page!.execute!(
        { op: 'write', scope: 'org:acme', ...input } as never,
        {} as never,
      ) as Promise<any>;
    const store = await knowledge.getStorage();
    // "org:acme#" is 9 units and the "/" is 1: 255 + 248 is 513, 255 + 247 is 512.
    const top = `s${'a'.repeat(254)}`;
    const parent = (await create({ name: 'Top', key: top })).page;

    await expect(create({ name: 'Too long', key: 'b'.repeat(248), parent: `org:acme#${top}` })).rejects.toThrow(
      'over the 512 a [[link]] can reach',
    );
    expect((await store.listChildPages({ parentId: parent.id, read: 'all' })).pages).toEqual([]);

    const made = await create({ name: 'Just fits', key: 'b'.repeat(247), parent: `org:acme#${top}` });
    expect(made.page.ref).toHaveLength(512);
    const linking = await create({ name: 'Linker', key: 'linker', body: `See [[${made.page.ref}]].` });
    const links = await store.listPageLinks({ pageIds: [linking.page.id], direction: 'out', read: 'all' });
    expect(links.map(link => [link.toPageId, link.kind])).toEqual([[made.page.id, 'body']]);
  });

  it('refuses a create whose ref a [[link]] cannot hold before writing it, and links a plain control', async () => {
    const knowledge = new Knowledge({
      storage: new LibSQLStore({ id: 'page-ref-link', url: `file:${join(dir, 'page-ref-link.db')}` }),
      tools: true,
      scopes: knowledgeMemoryScopes(),
    });
    const tools = knowledge.createTools({ principals: ['org:acme'] });
    const store = await knowledge.getStorage();
    const create = (input: Record<string, unknown>) =>
      tools.knowledge_page!.execute!(
        { op: 'write', scope: 'org:acme', ...input } as never,
        {} as never,
      ) as Promise<any>;
    await expect(create({ name: 'Bracket', key: 'a]b' })).rejects.toThrow("can't be written as a [[link]]");
    await expect(create({ name: 'Code', key: 'a`b`' })).rejects.toThrow("can't be written as a [[link]]");
    await expect(create({ name: 'Trailing', key: 'ab ' })).rejects.toThrow("can't be written as a [[link]]");
    await expect(create({ name: 'pq/a]b' })).rejects.toThrow("can't be written as a [[link]]");
    const [scope] = await store.getScopesByAddress(['org:acme']);
    expect(scope ? (await store.listChildPages({ parentId: scope.id, read: 'all' })).pages : []).toEqual([]);
    const made = await create({ name: 'Control', key: 'a[b' });
    expect(made.page.ref).toBe('org:acme#a[b');
    const linking = await create({ name: 'Bracket linker', key: 'bracket-linker', body: `See [[${made.page.ref}]].` });
    const links = await store.listPageLinks({ pageIds: [linking.page.id], direction: 'out', read: 'all' });
    expect(links.map(link => [link.toPageId, link.kind])).toEqual([[made.page.id, 'body']]);
  });

  it('a first write refused by its own arguments creates no scope or template pages', async () => {
    const knowledge = new Knowledge({
      storage: new LibSQLStore({ id: 'page-first-write', url: `file:${join(dir, 'page-first-write.db')}` }),
      tools: true,
      scopes: {
        ...knowledgeMemoryScopes(),
        'team:$teamId': { access: [{ principal: 'self', role: 'editor' }], pages: [{ key: 'readme', name: 'Readme' }] },
      },
    });
    const tools = knowledge.createTools({ principals: ['team:eng'] });
    const store = await knowledge.getStorage();
    const create = (input: Record<string, unknown>) =>
      tools.knowledge_page!.execute!(
        { op: 'write', scope: 'team:eng', ...input } as never,
        {} as never,
      ) as Promise<any>;

    await expect(create({ name: 'Bracket', key: 'a]b' })).rejects.toThrow("can't be written as a [[link]]");
    await expect(create({ name: 'pq/a]b' })).rejects.toThrow("can't be written as a [[link]]");
    await expect(create({ name: `${'x'.repeat(250)}/${'y'.repeat(250)}/zzzz` })).rejects.toThrow('over the 512');
    await expect(create({ name: `Trips/${'x'.repeat(300)}` })).rejects.toThrow('at most 255 characters');
    await expect(create({ name: 'Trips//Japan' })).rejects.toThrow('must not be empty or blank');
    expect(await store.getScopesByAddress(['team:eng'])).toEqual([]);

    await create({ name: 'Control', key: 'control' });
    const [scope] = await store.getScopesByAddress(['team:eng']);
    expect(await store.getPageByPath({ scopeId: scope!.id, path: ['readme'], read: 'all' })).toMatchObject({
      name: 'Readme',
    });
  });
});

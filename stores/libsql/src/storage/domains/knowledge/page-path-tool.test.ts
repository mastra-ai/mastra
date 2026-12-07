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
});

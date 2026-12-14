import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { LibSQLStore } from '../../index';

import { LibSQLKnowledgeSequences } from './sequences';

const dir = mkdtempSync(join(tmpdir(), 'knowledge-thread-first-write-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('Knowledge Memory thread and resource scopes on a LibSQL file', () => {
  it('are created by the first write into the thread, resource first, while the tenant is created at write start', async () => {
    const storage = new LibSQLStore({ id: 'thread-first-write', url: `file:${join(dir, 'knowledge.db')}` });
    const knowledge = new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() });
    const store = await knowledge.getStorage();
    const tools = knowledge.createTools({ principals: ['org:acme', 'resource:u-1', 'thread:t-1'] });
    const page = (input: Record<string, unknown>) =>
      tools.knowledge_page!.execute!(input as never, {} as never) as Promise<any>;

    await page({ op: 'write', scope: 'org:acme', name: 'Holidays', key: 'holidays' });
    expect(
      (await store.getScopesByAddress(['org:acme', 'resource:u-1', 'thread:t-1'])).map(s => s.address).sort(),
    ).toEqual(['org:acme']);

    const { page: plan } = await page({ op: 'write', scope: 'thread:t-1', key: 'plan', name: 'Plan' });
    const [org] = await store.getScopesByAddress(['org:acme']);
    const [thread] = await store.getScopesByAddress(['thread:t-1']);
    const [resource] = await store.getScopesByAddress(['resource:u-1']);
    expect(resource?.parentId).toBe(org!.id);
    expect(thread?.parentId).toBe(resource!.id);
    expect((await store.getPageByPath({ scopeId: thread!.id, path: ['plan'], read: 'all' }))?.id).toBe(plan.id);
  });

  it('late-links an existing unlinked thread under the resource on a later write run holding both (#29775)', async () => {
    const storage = new LibSQLStore({ id: 'thread-late-link', url: `file:${join(dir, 'late-link.db')}` });
    const knowledge = new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() });
    const store = await knowledge.getStorage();
    const write = (principals: string[], input: Record<string, unknown>) =>
      knowledge.createTools({ principals }).knowledge_page!.execute!(input as never, {} as never) as Promise<any>;

    await write(['thread:t-late'], { op: 'write', scope: 'thread:t-late', name: 'Plan', key: 'plan' });
    expect((await store.getScopesByAddress(['thread:t-late']))[0]?.parentId ?? null).toBeNull();

    await write(['resource:u-late', 'thread:t-late'], {
      op: 'write',
      scope: 'resource:u-late',
      name: 'Prefs',
      key: 'prefs',
    });
    const [thread] = await store.getScopesByAddress(['thread:t-late']);
    const [resource] = await store.getScopesByAddress(['resource:u-late']);
    expect(thread?.parentId).toBe(resource!.id);
  });

  it('late-links a resource first written without the tenant once a write run holds both (#29775)', async () => {
    const storage = new LibSQLStore({ id: 'resource-late-link', url: `file:${join(dir, 'resource-late-link.db')}` });
    const knowledge = new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() });
    const store = await knowledge.getStorage();
    const write = (principals: string[], input: Record<string, unknown>) =>
      knowledge.createTools({ principals }).knowledge_page!.execute!(input as never, {} as never) as Promise<any>;

    await write(['resource:u-rl'], { op: 'write', scope: 'resource:u-rl', name: 'Prefs', key: 'prefs' });
    expect((await store.getScopesByAddress(['resource:u-rl']))[0]?.parentId ?? null).toBeNull();

    await write(['org:rl', 'resource:u-rl'], { op: 'write', scope: 'org:rl', name: 'Holidays', key: 'holidays' });
    const [resource] = await store.getScopesByAddress(['resource:u-rl']);
    const [org] = await store.getScopesByAddress(['org:rl']);
    expect(resource?.parentId).toBe(org!.id);
  });

  it('a path create into a new thread creates the resource, the thread, the parents and the page in one transaction', async () => {
    const storage = new LibSQLStore({ id: 'thread-path-create', url: `file:${join(dir, 'path-create.db')}` });
    const knowledge = new Knowledge({ storage, tools: { write: true }, scopes: knowledgeMemoryScopes() });
    const store = await knowledge.getStorage();
    const tools = knowledge.createTools({ principals: ['org:pp', 'resource:u-pp', 'thread:t-pp'] });
    const create = () =>
      tools.knowledge_page!.execute!(
        { op: 'write', scope: 'thread:t-pp', name: 'Trips/2027/Japan', sequence: { orderBy: 'timeline' } } as never,
        {} as never,
      ) as Promise<any>;
    const scopes = async () =>
      (await store.getScopesByAddress(['resource:u-pp', 'thread:t-pp'])).map(scope => scope.address).sort();

    // The leaf's sequence mark is the last row the write makes: refused, the scopes roll back with the pages.
    const spy = vi
      .spyOn(LibSQLKnowledgeSequences.prototype, 'markSequence')
      .mockRejectedValueOnce(new Error('store refused the mark'));
    await expect(create()).rejects.toThrow('store refused the mark');
    spy.mockRestore();
    expect(await scopes()).toEqual([]);

    const { page } = await create();
    const [resource] = await store.getScopesByAddress(['resource:u-pp']);
    const [thread] = await store.getScopesByAddress(['thread:t-pp']);
    expect(thread?.parentId).toBe(resource!.id);
    const trips = await store.getPageByPath({ scopeId: thread!.id, path: ['Trips'], read: 'all' });
    expect(trips?.parentId).toBe(thread!.id);
    const leaf = await store.getPageByPath({ scopeId: thread!.id, path: ['Trips', '2027', 'Japan'], read: 'all' });
    expect(leaf?.id).toBe(page.id);
    expect(await store.sequences!.getSequence({ pageId: page.id })).toMatchObject({ orderBy: 'timeline' });
  });
});

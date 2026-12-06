import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { afterAll, describe, expect, it } from 'vitest';

import { LibSQLStore } from '../../index';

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

    await page({ op: 'write', scope: 'org:acme', name: 'Holidays' });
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

    await write(['thread:t-late'], { op: 'write', scope: 'thread:t-late', name: 'Plan' });
    expect((await store.getScopesByAddress(['thread:t-late']))[0]?.parentId ?? null).toBeNull();

    await write(['resource:u-late', 'thread:t-late'], { op: 'write', scope: 'resource:u-late', name: 'Prefs' });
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

    await write(['resource:u-rl'], { op: 'write', scope: 'resource:u-rl', name: 'Prefs' });
    expect((await store.getScopesByAddress(['resource:u-rl']))[0]?.parentId ?? null).toBeNull();

    await write(['org:rl', 'resource:u-rl'], { op: 'write', scope: 'org:rl', name: 'Holidays' });
    const [resource] = await store.getScopesByAddress(['resource:u-rl']);
    const [org] = await store.getScopesByAddress(['org:rl']);
    expect(resource?.parentId).toBe(org!.id);
  });
});

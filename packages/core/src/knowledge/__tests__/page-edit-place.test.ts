import { describe, expect, it } from 'vitest';
import { InMemoryStore } from '../../storage';
import type { KnowledgeStorage } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

const MOVE = 'Editing a page takes no scope, parent or key; use op "move" to relocate it.';

async function setup() {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    storage,
    scopes: {
      ...knowledgeMemoryScopes(),
      'org:$orgId': { access: [{ principal: 'self', role: 'editor' }] },
      'team:$orgId:$team': { belongsTo: 'org:$orgId', access: [{ principal: 'self', role: 'editor' }] },
    },
    tools: { write: true },
  });
  const tools = knowledge.createTools({ principals: ['org:acme', 'team:acme:eng', 'resource:u-1', 'thread:t-1'] });
  const page = (input: Record<string, unknown>) =>
    tools.knowledge_page!.execute!(input as never, {} as never) as Promise<any>;
  const store = (await storage.getStore('knowledge')) as KnowledgeStorage;
  await page({ op: 'write', scope: 'org:acme', key: 'guide', name: 'Guide', body: 'v1' });
  await page({ op: 'write', scope: 'org:acme', name: 'guide/Setup', body: 'v1' });
  await page({ op: 'write', scope: 'team:acme:eng', name: 'Eng', body: 'eng' });
  const row = async (address: string, path?: string) => {
    const [scope] = await store.getScopesByAddress([address]);
    if (!scope || !path) return scope;
    return store.getPageByPath({ scopeId: scope.id, path: path.split('/'), read: 'all' });
  };
  return { page, store, row };
}

describe('knowledge_page edits that name where the page already is', () => {
  it.each([
    ['its own scope on a scope page', 'org:acme', undefined, { scope: 'org:acme' }],
    ['its own scope', 'org:acme', 'guide', { scope: 'org:acme' }],
    ['its own parent scope', 'org:acme', 'guide', { parent: 'org:acme' }],
    ['its own key', 'org:acme', 'guide', { key: 'guide' }],
    ['its own scope, parent and key', 'org:acme', 'guide', { scope: 'org:acme', parent: 'org:acme', key: 'guide' }],
    ['its own parent page', 'org:acme', 'guide/Setup', { parent: 'org:acme#guide' }],
    ['its own parent scope on a nested scope page', 'team:acme:eng', undefined, { parent: 'org:acme' }],
  ])('accepts %s and changes only the body', async (_label, address, path, place) => {
    const { page, row } = await setup();
    const before = (await row(address, path))!;
    const ref = path ? `${address}#${path}` : address;
    const out = await page({ op: 'write', page: ref, ...place, body: 'edited' });
    expect(out.page.version).toBe(before.version + 1);
    const after = (await row(address, path))!;
    const where = (p: typeof before) => [p.id, p.parentId, p.scopeId, p.key];
    expect(after.body).toBe('edited');
    expect(where(after)).toEqual(where(before));
  });

  it.each([
    ['another scope on a scope page', 'org:acme', undefined, { scope: 'team:acme:eng' }],
    ['a parent on a scope page', 'org:acme', undefined, { parent: 'org:acme' }],
    ['itself as parent on a nested scope page', 'team:acme:eng', undefined, { parent: 'team:acme:eng' }],
    ['another parent on a nested scope page', 'team:acme:eng', undefined, { parent: 'org:acme#guide' }],
    ['another scope', 'org:acme', 'guide', { scope: 'team:acme:eng' }],
    ['another key', 'org:acme', 'guide', { key: 'renamed' }],
    ['another parent', 'org:acme', 'guide/Setup', { parent: 'team:acme:eng' }],
    ['a parent that does not exist', 'org:acme', 'guide', { parent: 'org:acme#nowhere' }],
    ['its own scope with another key', 'org:acme', 'guide', { scope: 'org:acme', key: 'renamed' }],
  ])('refuses %s and writes nothing', async (_label, address, path, place) => {
    const { page, row } = await setup();
    const before = (await row(address, path))!;
    const ref = path ? `${address}#${path}` : address;
    await expect(page({ op: 'write', page: ref, ...place, body: 'edited' })).rejects.toThrow(MOVE);
    expect(await row(address, path)).toEqual(before);
  });

  it('reports a missing page as missing, not as a move', async () => {
    const { page } = await setup();
    await expect(page({ op: 'write', page: 'org:acme#nowhere', scope: 'org:acme', body: 'x' })).rejects.toThrow(
      /not found/,
    );
  });

  it('keeps the version check when the place matches', async () => {
    const { page, row } = await setup();
    const before = (await row('org:acme', 'guide'))!;
    await expect(
      page({ op: 'write', page: 'org:acme#guide', scope: 'org:acme', expectedVersion: before.version + 1, body: 'x' }),
    ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    expect(await row('org:acme', 'guide')).toEqual(before);
  });

  it("creates no held scope's page when an edit of it names another scope", async () => {
    const { page, row } = await setup();
    await expect(page({ op: 'write', page: 'thread:t-1', scope: 'org:acme', body: 'x' })).rejects.toThrow();
    expect(await row('thread:t-1')).toBeUndefined();
  });

  it("creates no held scope's page when an edit names it by a name rather than its address", async () => {
    const { page, row } = await setup();
    await expect(page({ op: 'write', page: 'Thread:t-1', scope: 'Thread:t-1', body: 'x' })).rejects.toThrow();
    expect(await row('thread:t-1')).toBeUndefined();
  });

  it("creates no held scope's page when an edit naming that scope also sets what config owns", async () => {
    const { page, row } = await setup();
    await expect(page({ op: 'write', page: 'thread:t-1', scope: 'thread:t-1', name: 'Plan' })).rejects.toThrow(
      /scope page/,
    );
    await expect(
      page({ op: 'write', page: 'thread:t-1', scope: 'thread:t-1', body: 'x', description: 'd' }),
    ).rejects.toThrow(/scope page/);
    await expect(
      page({ op: 'write', page: 'thread:t-1', scope: 'thread:t-1', body: 'x', occurredAt: '2026-12-01T00:00:00Z' }),
    ).rejects.toThrow(/scope page/);
    expect(await row('thread:t-1')).toBeUndefined();
  });

  it("creates no held scope's page when an edit naming that scope expects a version", async () => {
    const { page, row } = await setup();
    for (const expectedVersion of [1, 2]) {
      await expect(
        page({ op: 'write', page: 'thread:t-1', scope: 'thread:t-1', body: 'x', expectedVersion }),
      ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    }
    expect(await row('thread:t-1')).toBeUndefined();
  });

  it("writes a held scope's first page when an edit of it names that scope", async () => {
    const { page, row } = await setup();
    await page({ op: 'write', page: 'thread:t-1', scope: 'thread:t-1', body: 'Plan' });
    expect((await row('thread:t-1'))?.body).toBe('Plan');
  });
});

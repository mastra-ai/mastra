import { describe, expect, it } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { MAX_KNOWLEDGE_MOVE_PAGES } from '../../storage/domains/knowledge/pages';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

const memory = knowledgeMemoryScopes();

function setup(options: { allowBulkEdits?: boolean } = {}) {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    storage,
    tools: { read: true, write: options.allowBulkEdits ? { allowBulkEdits: true } : true },
    scopes: {
      ...memory,
      'org:$orgId': {
        ...memory['org:$orgId'],
        access: [{ principal: 'self', role: 'owner' }],
        pages: [{ key: 'policies', name: 'Policies' }],
      },
    },
  });
  const tools = knowledge.createTools();
  const requestContext = new RequestContext();
  setRunAgentScopes(requestContext, ['org:acme']);
  const context = { requestContext, agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } };
  const call = (tool: string, input: Record<string, unknown>) =>
    tools[tool]!.execute!(input as never, context as never) as Promise<any>;
  const create = async (name: string, extra: Record<string, unknown> = {}) =>
    (await call('knowledge_page', { op: 'write', scope: 'org:acme', name, body: `${name} body`, ...extra })).page;
  /** Root, two children and one grandchild; none has a key, like pages an importer made. */
  const tree = async () => {
    const root = await create('Old wiki');
    const a = await create('Old wiki A', { parent: root.id });
    const b = await create('Old wiki B', { parent: root.id });
    const a1 = await create('Old wiki A1', { parent: a.id });
    return { root, a, b, a1, all: [root, a, b, a1] };
  };
  const live = async (id: string) => {
    const store = await knowledge.getStorage();
    const page = await store.getPage({ id, read: 'all' });
    return page !== null && !page.deletedAt;
  };
  return { knowledge, tools, call, create, tree, live };
}

describe('knowledge_page delete with children (allowBulkEdits)', () => {
  it('deletes a page with its subtree in one call when the count matches', async () => {
    const { call, tree, live } = setup({ allowBulkEdits: true });
    const { root, all } = await tree();

    const result = await call('knowledge_page', {
      op: 'delete',
      page: root.id,
      withChildren: true,
      expectedPages: 4,
      expectedVersion: root.version,
    });

    expect(result.page.id).toBe(root.id);
    expect(result.deleted.map((page: any) => page.id).sort()).toEqual(all.map(page => page.id).sort());
    for (const page of all) expect(await live(page.id)).toBe(false);
  });

  it('says how many pages are under a page it refuses, so the agent can confirm the count', async () => {
    const { call, tree, live } = setup({ allowBulkEdits: true });
    const { root, all } = await tree();

    await expect(call('knowledge_page', { op: 'delete', page: root.id })).rejects.toThrow(
      '"Old wiki" has child pages: 4 pages with it. To delete them all, pass withChildren: true and expectedPages: 4.',
    );
    for (const page of all) expect(await live(page.id)).toBe(true);
  });

  it('deletes nothing when the subtree no longer has the expected number of pages', async () => {
    const { call, create, tree, live } = setup({ allowBulkEdits: true });
    const { root, a1, all } = await tree();
    const late = await create('Added since', { parent: a1.id });

    await expect(
      call('knowledge_page', { op: 'delete', page: root.id, withChildren: true, expectedPages: 4 }),
    ).rejects.toThrow('"Old wiki" has 5 pages with it now, not 4; read it again and pass expectedPages: 5.');
    for (const page of [...all, late]) expect(await live(page.id)).toBe(true);
  });

  it('needs expectedPages with withChildren', async () => {
    const { call, tree, live } = setup({ allowBulkEdits: true });
    const { root } = await tree();
    await expect(call('knowledge_page', { op: 'delete', page: root.id, withChildren: true })).rejects.toThrow(
      'withChildren needs expectedPages: how many pages you expect to delete, the page itself included.',
    );
    expect(await live(root.id)).toBe(true);
  });

  it('refuses a subtree past the move limit before deleting anything', async () => {
    const { knowledge, call, create, live } = setup({ allowBulkEdits: true });
    const root = await create('Huge');
    const store = await knowledge.getStorage();
    for (let i = 0; i < MAX_KNOWLEDGE_MOVE_PAGES; i++) {
      await store.createPage({ parentId: root.id, name: `Leaf ${i}`, provenance: { author: 'host' } });
    }

    await expect(
      call('knowledge_page', {
        op: 'delete',
        page: root.id,
        withChildren: true,
        expectedPages: MAX_KNOWLEDGE_MOVE_PAGES + 1,
      }),
    ).rejects.toThrow(`at most ${MAX_KNOWLEDGE_MOVE_PAGES} pages`);
    expect(await live(root.id)).toBe(true);
  });

  it('records one page-deleted change per page, by the same author', async () => {
    const { call, tree } = setup({ allowBulkEdits: true });
    const { root } = await tree();
    await call('knowledge_page', { op: 'delete', page: root.id, withChildren: true, expectedPages: 4 });

    const { changes } = await call('knowledge_activity', { since: '2000-01-01' });
    const deletes = changes.filter((change: any) => change.action === 'page-deleted');
    expect(deletes).toHaveLength(4);
    expect(new Set(deletes.map((change: any) => change.author))).toEqual(new Set(['agent:a']));
  });
});

describe('knowledge_page delete without allowBulkEdits', () => {
  it('keeps withChildren and expectedPages out of the schema and refuses them', async () => {
    const { tools, call, tree, live } = setup();
    const schema = JSON.stringify((tools.knowledge_page as any).inputSchema);
    expect(schema).not.toContain('withChildren');
    expect(schema).not.toContain('expectedPages');

    const { root } = await tree();
    // The schema has no such fields, so the call is refused before it runs.
    const refused = await call('knowledge_page', { op: 'delete', page: root.id, withChildren: true, expectedPages: 4 });
    expect(refused.error).toBe(true);
    await expect(call('knowledge_page', { op: 'delete', page: root.id })).rejects.toThrow(
      '"Old wiki" has child pages; move or delete them first.',
    );
    expect(await live(root.id)).toBe(true);
  });
});

describe('Knowledge.removePage by page id', () => {
  it('removes a keyless page by id', async () => {
    const { knowledge, create, live } = setup();
    const page = await create('No key');
    const removed = await knowledge.removePage({ id: page.id, expectedVersion: page.version });
    expect(removed?.id).toBe(page.id);
    expect(await live(page.id)).toBe(false);
  });

  it('removes a keyless page with its subtree by id, guarded by the count', async () => {
    const { knowledge, tree, live } = setup();
    const { root, all } = await tree();

    await expect(knowledge.removePage({ id: root.id })).rejects.toThrow(/has child pages/);
    await expect(knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 3 })).rejects.toThrow(
      /has 4 pages with it now, not 3/,
    );
    for (const page of all) expect(await live(page.id)).toBe(true);

    await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 4 });
    for (const page of all) expect(await live(page.id)).toBe(false);
  });

  it('refuses a stale version by id', async () => {
    const { knowledge, create, call, live } = setup();
    const page = await create('Edited');
    await call('knowledge_page', { op: 'write', page: page.id, body: 'newer' });
    await expect(knowledge.removePage({ id: page.id, expectedVersion: page.version })).rejects.toMatchObject({
      name: 'KnowledgeConflictError',
    });
    expect(await live(page.id)).toBe(true);
  });
});

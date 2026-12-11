import { describe, expect, it } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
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
    (
      await call('knowledge_page', {
        op: 'write',
        scope: 'org:acme',
        name,
        key: name.toLowerCase().replaceAll(' ', '-'),
        body: `${name} body`,
        ...extra,
      })
    ).page;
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

describe('page-tree limits', () => {
  /** `org:acme#wiki` with `size - 1` keyed pages under it, ten per parent, breadth first. */
  async function wiki(knowledge: Knowledge, size: number) {
    const root = (await knowledge.upsertPage({ scope: 'org:acme', path: 'wiki', name: 'Wiki' })).page;
    const store = await knowledge.getStorage();
    const pages = [{ page: root, path: 'wiki' }];
    for (let parent = 0; pages.length < size; parent++) {
      for (let c = 0; c < 10 && pages.length < size; c++) {
        const above = pages[parent]!;
        const key = `p${pages.length}`;
        const page = await store.createPage({
          parentId: above.page.id,
          key,
          name: `Wiki ${key}`,
          provenance: { author: 'host' },
        });
        pages.push({ page, path: `${above.path}/${key}` });
      }
    }
    return { root, pages };
  }

  /** `count` pages outside the wiki, each linking one of its first pages by path. */
  async function linkers(knowledge: Knowledge, count: number, paths: string[]) {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const { page } = await knowledge.upsertPage({
        scope: 'org:acme',
        path: `linker-${i}`,
        name: `Linker ${i}`,
        body: `See [[org:acme#${paths[i % paths.length]}]]`,
      });
      ids.push(page.id);
    }
    return ids;
  }

  async function resolvedLinks(knowledge: Knowledge, ids: string[]) {
    const store = await knowledge.getStorage();
    const links = await store.listPageLinks({ pageIds: ids, read: 'all', direction: 'out' });
    return links.filter(link => link.toPageId).length;
  }

  it('deletes a tree in transactions of 1,000 pages', async () => {
    const { knowledge, live } = setup();
    // In memory every call in a transaction snapshots the store, so this stays small; the shared
    // store tests delete 10,000 pages on real stores.
    const { root, pages } = await wiki(knowledge, 2_500);
    const store = await knowledge.getStorage();
    let transactions = 0;
    const transaction = store.transaction.bind(store);
    store.transaction = (operation, options) => {
      transactions++;
      return transaction(operation, options);
    };

    await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 2_500 });
    expect(transactions).toBe(3);
    for (const { page } of [pages[0]!, pages[1_250]!, pages[2_499]!]) expect(await live(page.id)).toBe(false);
  });

  it('refuses a stale root version before deleting any chunk', async () => {
    const { knowledge, call, live } = setup({ allowBulkEdits: true });
    const { root, pages } = await wiki(knowledge, 1_002);
    await knowledge.upsertPage({ scope: 'org:acme', path: 'wiki', name: 'Wiki', body: 'edited after the read' });

    await expect(
      call('knowledge_page', {
        op: 'delete',
        page: root.id,
        expectedVersion: root.version,
        withChildren: true,
        expectedPages: 1_002,
      }),
    ).rejects.toThrow('version conflict');
    for (const { page } of [pages[1]!, pages[1_001]!]) expect(await live(page.id)).toBe(true);
    await expect(
      knowledge.removePage({ id: root.id, expectedVersion: root.version, withChildren: true, expectedPages: 1_002 }),
    ).rejects.toMatchObject({ name: 'KnowledgeConflictError' });
    expect(await live(pages[1]!.page.id)).toBe(true);
  });

  it('refuses a delete past 10,000 pages before deleting anything', async () => {
    const { knowledge, live } = setup();
    const { root } = await wiki(knowledge, 10_001);

    await expect(knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 10_001 })).rejects.toThrow(
      '"Wiki" has more than 10000 pages with it; one delete takes at most 10000 pages. Delete parts of it first.',
    );
    expect(await live(root.id)).toBe(true);
  });

  it('stops after a failed chunk with the rest of the tree whole, and a second call finishes it', async () => {
    const { knowledge, live } = setup();
    const { root, pages } = await wiki(knowledge, 2_500);
    const store = await knowledge.getStorage();
    let deletes = 0;
    const deletePage = store.deletePage.bind(store);
    store.deletePage = input => {
      // The 1,501st delete is in the second chunk: the first chunk (1,000 pages) stays deleted.
      if (++deletes === 1_501) throw new Error('store down');
      return deletePage(input);
    };

    await expect(knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 2_500 })).rejects.toThrow(
      'Deleted 1000 of 2500 pages under "Wiki", then stopped: store down. The rest of the tree is whole; to delete it, call again with expectedPages: 1500.',
    );
    let alive = 0;
    for (const { page } of pages) {
      if (!(await live(page.id))) continue;
      alive++;
      // Deepest first: every page still there still has its parent.
      if (page.id !== root.id) expect(await live(page.parentId!)).toBe(true);
    }
    expect(alive).toBe(1_500);

    await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 1_500 });
    expect(await live(root.id)).toBe(false);
  });

  it('refuses a tree with a scope under one of its pages before deleting anything', async () => {
    const { knowledge, live } = setup();
    const { root, pages } = await wiki(knowledge, 1_002);
    const store = await knowledge.getStorage();
    // pages[1] goes in the last chunk, and no store deletes a scope page, so a scope under it would
    // stop the delete there. Core only puts scopes under scope pages and the in-memory store
    // refuses others, but PostgreSQL, LibSQL, MySQL and MongoDB take any live parent.
    const scopeParent = pages[1]!.page.id;
    const countChildScopes = store.countChildScopes.bind(store);
    store.countChildScopes = async input => ({
      ...(await countChildScopes(input)),
      ...(input.parentIds.includes(scopeParent) ? { [scopeParent]: 1 } : {}),
    });
    const listChildScopes = store.listChildScopes.bind(store);
    store.listChildScopes = async input =>
      input.parentId === scopeParent
        ? { pages: [{ ...root, id: 'scope-inner', name: 'Inner', isScope: true }] }
        : listChildScopes(input);

    await expect(knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 1_002 })).rejects.toThrow(
      '"Wiki p1" has a scope under it ("Inner"); a scope page can\'t be deleted, so move that scope out first.',
    );
    for (const { page } of pages) expect(await live(page.id)).toBe(true);
  });

  it('stops before a chunk when a page left in the tree moved since it was read', async () => {
    const { knowledge, live } = setup();
    const { root, pages } = await wiki(knowledge, 2_500);
    const archive = (await knowledge.upsertPage({ scope: 'org:acme', path: 'archive', name: 'Archive' })).page;
    const store = await knowledge.getStorage();
    // pages[50] goes in the last chunk and its children, pages[501..510], in the second.
    const moved = pages[50]!.page;
    const child = pages[501]!.page;
    expect(child.parentId).toBe(moved.id);
    let transactions = 0;
    const transaction = store.transaction.bind(store);
    store.transaction = async (operation, options) => {
      if (++transactions === 2) {
        await store.movePage({
          id: moved.id,
          expectedVersion: moved.version,
          parentId: archive.id,
          provenance: { author: 'other' },
        });
      }
      return transaction(operation, options);
    };

    await expect(knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 2_500 })).rejects.toThrow(
      /^Deleted 1000 of 2500 pages under "Wiki", then stopped/,
    );
    // The moved page took its children out of the tree: none of them is deleted.
    expect(await live(moved.id)).toBe(true);
    expect(await live(child.id)).toBe(true);
  });

  it('re-resolves the pages a merge carries, however large the page it merges into', async () => {
    const { knowledge, call } = setup({ allowBulkEdits: true });
    const target = (await knowledge.upsertPage({ scope: 'org:acme', path: 'big', name: 'Big' })).page;
    const store = await knowledge.getStorage();
    for (let i = 0; i < 10_001; i++) {
      await store.createPage({ parentId: target.id, name: `Big ${i}`, provenance: { author: 'host' } });
    }
    await knowledge.upsertPage({ scope: 'org:acme', path: 'small', name: 'Small' });
    await knowledge.upsertPage({ scope: 'org:acme', path: 'small/carried', name: 'Carried' });
    const [linker] = await linkers(knowledge, 1, ['big/carried']);
    expect(await resolvedLinks(knowledge, [linker!])).toBe(0);

    await call('knowledge_page', { op: 'merge', page: 'org:acme#small', into: 'org:acme#big' });
    // The carried page sits past the first 10,000 pages under "Big", where a walk of the whole tree stops.
    expect(await resolvedLinks(knowledge, [linker!])).toBe(1);
  }, 120_000);

  it('goes on to the next 100 linking pages when one 100 uses up its lookups', async () => {
    const { knowledge } = setup();
    const { root } = await wiki(knowledge, 2);
    const ids: string[] = [];
    // Each linking page looks up 11 refs of its own, so 100 of them pass the 1,000-lookup budget.
    for (let i = 0; i < 150; i++) {
      const missing = Array.from({ length: 11 }, (_, j) => `[[Missing ${i}-${j}]]`).join(' ');
      const { page } = await knowledge.upsertPage({
        scope: 'org:acme',
        path: `linker-${i}`,
        name: `Linker ${i}`,
        body: `See [[org:acme#wiki]] ${missing}`,
      });
      ids.push(page.id);
    }

    await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 2 });
    const store = await knowledge.getStorage();
    // The first 100 stop after 91 pages (1,002 lookups); the second 100 holds the last 50 and does them all.
    expect(await store.listPageBodyLinkSources({ toPageIds: [root.id] })).toHaveLength(9);
  });

  it('stops reading a refused tree once it passes the delete limit', async () => {
    const { knowledge, live } = setup();
    const root = (await knowledge.upsertPage({ scope: 'org:acme', path: 'flat', name: 'Flat' })).page;
    const store = await knowledge.getStorage();
    // One wide parent with 12,000 children; reading all of them takes 120 list calls, and each child is a parent too.
    for (let i = 0; i < 12_000; i++) {
      await store.createPage({ parentId: root.id, name: `Flat ${i}`, provenance: { author: 'host' } });
    }
    let reads = 0;
    const listChildPages = store.listChildPages.bind(store);
    store.listChildPages = input => {
      reads++;
      return listChildPages(input);
    };

    await expect(knowledge.removePage({ id: root.id })).rejects.toThrow('"Flat" has more than 10000 pages with it');
    await expect(knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 12_001 })).rejects.toThrow(
      'one delete takes at most 10000 pages',
    );
    // 10,001 pages at 100 a read is 101 reads per call.
    expect(reads).toBeLessThanOrEqual(2 * 101);
    expect(await live(root.id)).toBe(true);
  });

  it('moves a 10,000-page tree in one call and refuses 10,001', async () => {
    const { knowledge } = setup();
    const { pages } = await wiki(knowledge, 10_001);
    await knowledge.upsertPage({ scope: 'org:acme', path: 'archive', name: 'Archive' });
    const store = await knowledge.getStorage();
    const leaf = pages[10_000]!.page;

    await expect(knowledge.movePage({ scope: 'org:acme', path: 'wiki', parent: 'archive' })).rejects.toThrow(
      /at most 10000 move at once/,
    );
    await knowledge.removePage({ id: leaf.id });
    const moved = await knowledge.movePage({ scope: 'org:acme', path: 'wiki', parent: 'archive' });
    expect(moved.id).toBe(pages[0]!.page.id);
    expect((await store.getPage({ id: pages[9_999]!.page.id, read: 'all' }))?.deletedAt).toBeFalsy();
  }, 120_000);

  it('re-resolves up to 5,000 pages linking into a deleted tree', async () => {
    const { knowledge } = setup();
    const { root, pages } = await wiki(knowledge, 20);
    const ids = await linkers(
      knowledge,
      250,
      pages.map(entry => entry.path),
    );
    expect(await resolvedLinks(knowledge, ids)).toBe(250);

    await knowledge.removePage({ id: root.id, withChildren: true, expectedPages: 20 });
    // Reads hide links to deleted pages, so check what the link index still holds for them.
    const store = await knowledge.getStorage();
    expect(await store.listPageBodyLinkSources({ toPageIds: pages.map(entry => entry.page.id) })).toEqual([]);
  });

  it('re-resolves up to 5,000 pages linking into a moved tree by its old paths', async () => {
    const { knowledge } = setup();
    const { pages } = await wiki(knowledge, 20);
    await knowledge.upsertPage({ scope: 'org:acme', path: 'archive', name: 'Archive' });
    const ids = await linkers(
      knowledge,
      250,
      pages.map(entry => entry.path),
    );
    expect(await resolvedLinks(knowledge, ids)).toBe(250);

    await knowledge.movePage({ scope: 'org:acme', path: 'wiki', parent: 'archive' });
    expect(await resolvedLinks(knowledge, ids)).toBe(0);
  });
});

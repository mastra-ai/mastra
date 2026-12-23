import { describe, expect, it } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';
import { knowledgeBodyLinkRefs, refreshKnowledgeLinksTo } from '../links';

const memory = knowledgeMemoryScopes();

function setup(storage = new InMemoryStore()) {
  const knowledge = new Knowledge({
    storage,
    tools: true,
    scopes: {
      ...memory,
      'org:$orgId': { ...memory['org:$orgId'], access: [{ principal: 'self', role: 'owner' }] },
    },
  });
  const warnings: string[] = [];
  (knowledge as any).logger = { warn: (m: string) => warnings.push(m), debug() {}, info() {}, error() {} };
  const tools = knowledge.createTools();
  const requestContext = new RequestContext();
  setRunAgentScopes(requestContext, ['org:acme']);
  const context = { requestContext, agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } };
  const call = (tool: string, input: Record<string, unknown>) =>
    tools[tool]!.execute!(input as never, context as never) as Promise<any>;
  const write = async (name: string, body: string, extra: Record<string, unknown> = {}) =>
    (await call('knowledge_page', { op: 'write', scope: 'org:acme', name, body, ...extra })).page;
  const edit = async (page: { id: string; version: number }, patch: Record<string, unknown>) =>
    (await call('knowledge_page', { op: 'write', page: page.id, expectedVersion: page.version, ...patch })).page;
  const store = async () => (await storage.getStore('knowledge'))!;
  const out = async (pageId: string) =>
    (await (await store()).listPageLinks({ pageIds: [pageId], read: 'all', direction: 'out' })).map(
      link => link.toPageId,
    );
  /** Counts every knowledge store call made while `work` runs, by method. */
  const countCalls = async (work: () => Promise<unknown>) => {
    const target = (await store()) as unknown as Record<string, unknown>;
    const calls: Record<string, number> = {};
    const originals = new Map<string, unknown>();
    let proto = Object.getPrototypeOf(target);
    while (proto && proto !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        const fn = target[name];
        if (name === 'constructor' || typeof fn !== 'function' || originals.has(name)) continue;
        originals.set(name, fn);
        target[name] = (...args: unknown[]) => {
          calls[name] = (calls[name] ?? 0) + 1;
          return (fn as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      proto = Object.getPrototypeOf(proto);
    }
    try {
      await work();
    } finally {
      for (const name of originals.keys()) delete target[name];
    }
    return { calls, total: Object.values(calls).reduce((sum, n) => sum + n, 0) };
  };
  return { knowledge, storage, call, write, edit, store, out, warnings, countCalls };
}

describe('Knowledge page link index', () => {
  it('indexes labeled refs without treating their labels as addresses', async () => {
    expect([...knowledgeBodyLinkRefs('[[ customers:org_example#feedback/saved-views |saved-views|details]]')]).toEqual([
      ['customers:org_example#feedback/saved-views', 1],
    ]);
    const { write, out, store } = setup();
    const target = await write('Saved views', 'Saved filters.', { key: 'saved-views' });
    const hub = await write('Hub', '[[ org:acme#saved-views |saved-views|details]]');
    expect(await out(hub.id)).toEqual([target.id]);
    expect((await (await store()).getPage({ id: hub.id, read: 'all' }))?.body).toContain('|saved-views|details]]');
  });

  it('links an existing page whose key holds "|" only through an escaped "\\|"', async () => {
    const { knowledge, write, out, store } = setup();
    const plain = await write('A', 'Plain.', { key: 'a' });
    const scope = (await (await store()).getScopesByAddress(['org:acme']))[0]!;
    // Saved before new keys refused "|".
    const piped = await (
      await store()
    ).createPage({ parentId: scope.id, key: 'a|b', name: 'A or B', body: '', provenance: { author: 'test' } });

    const whole = await write('Whole', 'See [[org:acme#a|b]].');
    const escaped = await write('Escaped', 'See [[org:acme#a\\|b]].');
    const labeled = await write('Labeled', 'See [[org:acme#a|details]].');
    // An unescaped "|" starts the label, even though a page answers to the whole text.
    expect(await out(whole.id)).toEqual([plain.id]);
    expect(await out(escaped.id)).toEqual([piped.id]);
    expect(await out(labeled.id)).toEqual([plain.id]);

    const host = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'host',
      name: 'Host',
      body: '[[org:acme#a|b]] [[org:acme#a\\|b]]',
    });
    expect(await out(host.page.id)).toEqual([plain.id, piped.id].sort());
    // A bare key is rewritten to its full ref, with the key's "|" escaped so the ref stays whole.
    const bare = await write('Bare', 'See [[a\\|b]].');
    expect((await (await store()).getPage({ id: bare.id, read: 'all' }))?.body).toBe('See [[org:acme#a\\|b]].');
    expect(await out(bare.id)).toEqual([piped.id]);
  });

  it('keeps the label of a rewritten link whose key ends in "\\"', async () => {
    const { write, out, store } = setup();
    await write('Seed', 'Makes the scope.');
    const scope = (await (await store()).getScopesByAddress(['org:acme']))[0]!;
    const slashed = await (
      await store()
    ).createPage({ parentId: scope.id, key: 'dir\\', name: 'Dir', body: '', provenance: { author: 'test' } });
    const hub = await write('Hub', 'See [[dir\\ |details]].');
    const body = (await (await store()).getPage({ id: hub.id, read: 'all' }))?.body;
    expect(body).toBe('See [[org:acme#dir\\ |details]].');
    expect([...knowledgeBodyLinkRefs(body!)]).toEqual([['org:acme#dir\\', 1]]);
    expect(await out(hub.id)).toEqual([slashed.id]);
  });

  it('reports an escaped link to an existing page whose key holds "|" as resolved', async () => {
    const { call, write, store } = setup();
    await write('Seed', 'Makes the scope.');
    const scope = (await (await store()).getScopesByAddress(['org:acme']))[0]!;
    await (
      await store()
    ).createPage({ parentId: scope.id, key: 'a|b', name: 'A or B', body: '', provenance: { author: 'test' } });
    const result = await call('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Hub',
      body: '[[org:acme#a\\|b]]',
    });
    expect(result.unresolvedLinks).toBeUndefined();
    const labeled = await call('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Labeled',
      body: '[[org:acme#a|b]]',
    });
    expect(labeled.unresolvedLinks).toEqual([{ ref: 'org:acme#a' }]);
    const missing = await call('knowledge_page', {
      op: 'write',
      scope: 'org:acme',
      name: 'Other',
      body: '[[org:acme#c|label]]',
    });
    expect(missing.unresolvedLinks).toEqual([{ ref: 'org:acme#c' }]);
  });

  it('keeps a labeled link on its ref when a page whose key holds "|" appears', async () => {
    const { write, out, store } = setup();
    const plain = await write('A', 'Plain.', { key: 'a' });
    const hub = await write('Hub', 'See [[org:acme#a|b]].');
    const unresolved = await write('Unresolved', 'See [[org:acme#c|d]].');
    expect(await out(hub.id)).toEqual([plain.id]);
    expect(await out(unresolved.id)).toEqual([]);

    const scope = (await (await store()).getScopesByAddress(['org:acme']))[0]!;
    const created = (key: string) =>
      store().then(s => s.createPage({ parentId: scope.id, key, name: key, body: '', provenance: { author: 'test' } }));
    const piped = await created('a|b');
    const other = await created('c|d');
    await refreshKnowledgeLinksTo(await store(), [piped, other]);
    expect(await out(hub.id)).toEqual([plain.id]);
    expect(await out(unresolved.id)).toEqual([]);
  });

  it('refuses a "|" key before touching the store', async () => {
    const { write, countCalls } = setup();
    const { total } = await countCalls(() =>
      expect(write('Plain', 'x', { key: 'a|b' })).rejects.toThrow('Knowledge page key "a|b" must not contain "|"'),
    );
    expect(total).toBe(0);
  });

  it('lets an agent create and rename pages whose name holds "|", and links them with \\|', async () => {
    const { write, edit, out } = setup();
    const piped = await write('A | B', 'x');
    expect(piped).toMatchObject({ name: 'A | B' });
    const hub = await write('Hub', 'See [[A \\| B]].');
    expect(await out(hub.id)).toEqual([piped.id]);

    const plain = await write('Plain', 'x');
    const renamed = await edit(plain, { name: 'C | D' });
    expect(renamed).toMatchObject({ name: 'C | D' });
  });

  it('refuses a "|" in the key of a page an agent creates, keeping names free', async () => {
    const { write, store } = setup();
    await expect(write('Plain', 'x', { key: 'a|b' })).rejects.toThrow('must not contain "|"');
    // A path's titles become keys, so a title holding "|" needs a key for the leaf and can't name a new folder.
    await expect(write('Folder/A | B', 'x')).rejects.toThrow('Knowledge page key "A | B" must not contain "|"');
    await expect(write('F | G/Leaf', 'x')).rejects.toThrow('Knowledge page key "F | G" must not contain "|"');
    const leaf = await write('Folder/A | B', 'x', { key: 'a-or-b' });
    expect(await (await store()).getPage({ id: leaf.id, read: 'all' })).toMatchObject({ name: 'A | B', key: 'a-or-b' });
  });

  it('refuses to recreate a "|"-keyed folder removed after the path check', async () => {
    const { write, store } = setup();
    await write('Seed', 'Makes the scope.');
    const s = await store();
    const scope = (await s.getScopesByAddress(['org:acme']))[0]!;
    // Saved before new keys refused "|".
    const folder = await s.createPage({
      parentId: scope.id,
      key: 'F | G',
      name: 'F | G',
      body: '',
      provenance: { author: 'test' },
    });
    const target = s as { getPageByPath: typeof s.getPageByPath };
    const original = target.getPageByPath.bind(s);
    target.getPageByPath = async input => {
      const found = await original(input);
      // Another writer removes the folder right after the check sees it.
      if (found?.id === folder.id) {
        target.getPageByPath = original;
        await s.deletePage({ id: folder.id, expectedVersion: found.version, deletedBy: 'test' });
      }
      return found;
    };

    await expect(write('F | G/Leaf', 'x')).rejects.toThrow('Knowledge page key "F | G" must not contain "|"');
    expect(await original({ scopeId: scope.id, path: ['F | G'], read: 'all' })).toBeNull();
  });

  it('lets upsertPage write a name holding "|" but not a new key holding it', async () => {
    const { knowledge } = setup();
    await expect(knowledge.upsertPage({ scope: 'org:acme', path: 'a|b', name: 'A', body: 'x' })).rejects.toThrow(
      'Knowledge page key "a|b" must not contain "|"',
    );
    const created = await knowledge.upsertPage({ scope: 'org:acme', path: 'host', name: 'A | B', body: 'x' });
    expect(created).toMatchObject({ status: 'created', page: { name: 'A | B' } });
    const renamed = await knowledge.upsertPage({ scope: 'org:acme', path: 'host', name: 'C | D', body: 'x' });
    expect(renamed.page).toMatchObject({ name: 'C | D' });
  });

  it('keeps a page whose existing key holds "|" editable and renamable', async () => {
    const { write, edit, store } = setup();
    await write('Seed', 'Makes the scope.');
    const scope = (await (await store()).getScopesByAddress(['org:acme']))[0]!;
    // Saved before new keys refused "|".
    const legacy = await (
      await store()
    ).createPage({ parentId: scope.id, key: 'a|b', name: 'A | B', body: 'Old.', provenance: { author: 'test' } });

    await edit(legacy, { name: 'A | B', body: 'New.' });
    const saved = (await (await store()).getPage({ id: legacy.id, read: 'all' }))!;
    expect(saved).toMatchObject({ key: 'a|b', name: 'A | B', body: 'New.' });
    await edit(saved, { name: 'C | D' });
    expect(await (await store()).getPage({ id: legacy.id, read: 'all' })).toMatchObject({ key: 'a|b', name: 'C | D' });
  });

  it('indexes body links by id, path, scope address and name, and skips code', async () => {
    const { write, out, store } = setup();
    const refunds = await write('Refunds', 'How refunds work.', { key: 'refunds' });
    const shipping = await write('Shipping', 'How shipping works.');
    const hub = await write(
      'Hub',
      `See [[Refunds]], [[org:acme#refunds]] and [[${shipping.id}]]. Home: [[org:acme]].\n\n` +
        '```\n[[Shipping]] in code\n```\n\nand `[[Shipping]]` inline.',
    );
    const scope = (await (await store()).getScopesByAddress(['org:acme']))[0]!;
    expect((await out(hub.id)).sort()).toEqual([refunds.id, shipping.id, scope.id].sort());
    const counts = await (await store()).countPageLinks({ pageIds: [refunds.id, hub.id], read: 'all' });
    // Two refs from one page to the same target count as one linking page.
    expect(counts[refunds.id]).toEqual({ in: 1, out: 0 });
  });

  it('leaves a ref longer than the stored ref limit as plain text', async () => {
    const { write, store } = setup();
    const target = await write('Target', 't');
    const oversized = 'x'.repeat((await store()).knowledgeLimits!.linkRefLength + 1);
    const hub = await write('Hub', `See [[Target]] and [[${oversized}]].`);
    const links = await (await store()).listPageBodyLinkSources({ toPageIds: [target.id] });
    expect(links).toEqual([hub.id]);
    const rows = await (await store()).listPageBodyLinkSources({ refs: [oversized] });
    expect(rows).toEqual([]);
  });

  it('resolves a dangling link once its target page is created, and unresolves it on delete', async () => {
    const { call, write, out } = setup();
    const hub = await write('Hub', 'Later: [[Returns]].');
    expect(await out(hub.id)).toEqual([]);
    const returns = await write('Returns', 'How returns work.');
    expect(await out(hub.id)).toEqual([returns.id]);
    await call('knowledge_page', { op: 'delete', page: returns.id });
    expect(await out(hub.id)).toEqual([]);
  });

  it('unresolves a link by name once a second page takes that name', async () => {
    const { write, out } = setup();
    const target = await write('Target', 'The first.');
    const hub = await write('Hub', 'See [[Target]].');
    expect(await out(hub.id)).toEqual([target.id]);
    await write('Target', 'The second.', { parent: 'Hub' });
    expect(await out(hub.id)).toEqual([]);
  });

  it('replaces outgoing links when the body is rewritten', async () => {
    const { write, edit, out } = setup();
    const a = await write('Alpha', 'a');
    const b = await write('Beta', 'b');
    const hub = await write('Hub', 'See [[Alpha]].');
    expect(await out(hub.id)).toEqual([a.id]);
    await edit(hub, { body: 'See [[Beta]] instead.' });
    expect(await out(hub.id)).toEqual([b.id]);
  });

  it('follows renames and moves for links by name and by path', async () => {
    const { call, write, edit, out } = setup();
    const folder = await write('Folder', 'f', { key: 'folder' });
    const doc = await write('Doc', 'd', { key: 'doc' });
    const byName = await write('By name', 'See [[Policy]].');
    const byPath = await write('By path', 'See [[org:acme#folder/doc]].');
    expect(await out(byName.id)).toEqual([]);
    expect(await out(byPath.id)).toEqual([]);

    await edit(doc, { name: 'Policy' });
    expect(await out(byName.id)).toEqual([doc.id]);

    await call('knowledge_page', { op: 'move', page: doc.id, scope: 'org:acme', parent: folder.id });
    expect(await out(byPath.id)).toEqual([doc.id]);
  });

  it('points links at a merged page to nothing and keeps links into the target', async () => {
    const { call, write, out } = setup();
    const keep = await write('Keep', 'k');
    const gone = await write('Gone', 'g');
    const toGone = await write('To gone', 'See [[Gone]].');
    const toKeep = await write('To keep', 'See [[Keep]].');
    await call('knowledge_page', { op: 'merge', page: gone.id, into: keep.id });
    expect(await out(toGone.id)).toEqual([]);
    expect(await out(toKeep.id)).toEqual([keep.id]);
  });

  it('reindexLinks backfills pages written straight to the store', async () => {
    const { knowledge, write, store, out } = setup();
    const target = await write('Target', 't');
    const hub = await write('Hub', 'nothing yet');
    const knowledgeStore = await store();
    await knowledgeStore.updatePage({
      id: hub.id,
      expectedVersion: hub.version,
      body: 'See [[Target]].',
      provenance: { author: 'host' },
    });
    expect(await out(hub.id)).toEqual([]);
    expect(await knowledge.reindexLinks()).toBeGreaterThanOrEqual(3);
    expect(await out(hub.id)).toEqual([target.id]);
  });

  it('indexes links written and removed through upsertPage and removePage', async () => {
    const { knowledge, out, store } = setup();
    const hub = await knowledge.upsertPage({
      scope: 'org:acme',
      path: 'docs/hub',
      name: 'Hub',
      body: 'See [[org:acme#docs/guide]].',
    });
    expect(await out(hub.page.id)).toEqual([]);
    const guide = await knowledge.upsertPage({ scope: 'org:acme', path: 'docs/guide', name: 'Guide', body: 'g' });
    expect(await out(hub.page.id)).toEqual([guide.page.id]);
    await knowledge.upsertPage({ scope: 'org:acme', path: 'docs/hub', name: 'Hub', body: 'Nothing linked.' });
    expect(await out(hub.page.id)).toEqual([]);
    await knowledge.upsertPage({ scope: 'org:acme', path: 'docs/hub', name: 'Hub', body: 'Back to [[Guide]].' });
    expect(await out(hub.page.id)).toEqual([guide.page.id]);
    await knowledge.removePage({ scope: 'org:acme', path: 'docs/guide' });
    expect(await out(hub.page.id)).toEqual([]);
    expect(await (await store()).listPageBodyLinkSources({ toPageIds: [guide.page.id] })).toEqual([]);
  });

  it('re-resolves at most 100 linking pages per write, in id order, and leaves the rest to reindexLinks', async () => {
    const { knowledge, out, warnings, countCalls } = setup();
    const sources: string[] = [];
    for (let i = 0; i < 150; i++) {
      const { page } = await knowledge.upsertPage({
        scope: 'org:acme',
        path: `docs/s${i}`,
        name: `Source ${i}`,
        body: `See [[Target]], [[Missing ${i} a]] and [[Missing ${i} b]].`,
      });
      sources.push(page.id);
    }
    sources.sort();
    let target!: { id: string };
    const { calls, total } = await countCalls(async () => {
      target = (await knowledge.upsertPage({ scope: 'org:acme', path: 'docs/target', name: 'Target', body: 't' })).page;
    });
    // 100 sources, each a few batched lookups plus one row replace; one source used to cost ~14 calls.
    expect(total).toBeLessThan(800);
    expect(calls.replacePageBodyLinks).toBe(101);
    for (const id of sources.slice(0, 100)) expect(await out(id)).toEqual([target.id]);
    for (const id of sources.slice(100)) expect(await out(id)).toEqual([]);
    expect(warnings.some(w => w.includes('50 more pages') && w.includes('knowledge.reindexLinks()'))).toBe(true);

    await knowledge.reindexLinks();
    for (const id of sources) expect(await out(id)).toEqual([target.id]);
  });

  it('resolves a link by name to the page left once one of two namesakes is removed', async () => {
    const { knowledge, out } = setup();
    const kept = (await knowledge.upsertPage({ scope: 'org:acme', path: 'a', name: 'Target' })).page;
    await knowledge.upsertPage({ scope: 'org:acme', path: 'b', name: 'Target' });
    const hub = (await knowledge.upsertPage({ scope: 'org:acme', path: 'hub', name: 'Hub', body: 'See [[Target]].' }))
      .page;
    expect(await out(hub.id)).toEqual([]);
    await knowledge.removePage({ scope: 'org:acme', path: 'b' });
    expect(await out(hub.id)).toEqual([kept.id]);
  });

  it('reports when more than 99 pages share the name a write checks, and leaves the rest to reindexLinks', async () => {
    const { knowledge, out, warnings } = setup();
    const first = (await knowledge.upsertPage({ scope: 'org:acme', path: 'old', name: 'Target' })).page;
    const hub = (await knowledge.upsertPage({ scope: 'org:acme', path: 'hub', name: 'Hub', body: 'See [[Target]].' }))
      .page;
    expect(await out(hub.id)).toEqual([first.id]);
    // Newer namesakes elsewhere push the oldest past the checked 99.
    for (let i = 0; i < 99; i++) {
      await knowledge.upsertPage({ scope: 'resource:u-1', path: `t${i}`, name: 'Target' });
    }
    warnings.length = 0;
    await knowledge.upsertPage({ scope: 'org:acme', path: 'new', name: 'Target' });
    expect(
      warnings.some(w => w.includes('More than 99 pages are named "Target"') && w.includes('reindexLinks()')),
    ).toBe(true);

    await knowledge.reindexLinks();
    expect(await out(hub.id)).toEqual([]);
  });

  it('skips the link refresh when a write keeps the name it had', async () => {
    const { knowledge, write, edit, countCalls } = setup();
    const page = await write('Policy', 'v1');
    const sameName = await countCalls(() => edit(page, { name: 'Policy', body: 'v2' }));
    expect(sameName.calls.listPageBodyLinkSources ?? 0).toBe(0);

    await knowledge.upsertPage({ scope: 'org:acme', path: 'docs/guide', name: 'Guide', body: 'g1' });
    const bodyOnly = await countCalls(() =>
      knowledge.upsertPage({ scope: 'org:acme', path: 'docs/guide', name: 'Guide', body: 'g2' }),
    );
    expect(bodyOnly.calls.listPageBodyLinkSources ?? 0).toBe(0);

    const renamed = await countCalls(() =>
      knowledge.upsertPage({ scope: 'org:acme', path: 'docs/guide', name: 'Handbook', body: 'g2' }),
    );
    expect(renamed.calls.listPageBodyLinkSources).toBe(1);
  });
});

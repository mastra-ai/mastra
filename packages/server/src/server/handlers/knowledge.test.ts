import { Knowledge } from '@mastra/core/knowledge';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { MASTRA_AUTH_MODE_KEY, MASTRA_KNOWLEDGE_PRINCIPALS_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import { knowledgeActivityQuerySchema, knowledgeSearchQuerySchema } from '../schemas/knowledge';
import { deriveAction, extractResource } from '../server-adapter/routes/permissions';
import {
  GET_KNOWLEDGE_ACTIVITY_ROUTE,
  GET_KNOWLEDGE_GRAPH_ROUTE,
  GET_KNOWLEDGE_LINK_COUNTS_ROUTE,
  GET_KNOWLEDGE_PAGE_LINKS_ROUTE,
  GET_KNOWLEDGE_PAGE_ROUTE,
  GET_KNOWLEDGE_TREE_ROUTE,
  LIST_KNOWLEDGE_ROUTE,
  SEARCH_KNOWLEDGE_ROUTE,
} from './knowledge';

const provenance = { author: 'agent:alex' };

/** org:acme ─┬─ team:acme:support ─ Refunds (note mentions Roadmap)
 *            └─ team:acme:eng ─ Roadmap (pinned) */
async function setup(scopes: ConstructorParameters<typeof Knowledge>[0]['scopes'] = {}) {
  const knowledge = new Knowledge({ id: 'kb', scopes, storage: new InMemoryStore({ id: 'kb' }) });
  const store = await knowledge.getStorage();
  const acme = (
    await store.materializeScope({ address: 'org:acme', declaration: 'org:$orgId', name: 'Acme', provenance })
  ).scope;
  const scope = async (address: string, name: string) =>
    (
      await store.materializeScope({
        address,
        declaration: 'team:$orgId:$teamId',
        name,
        parentId: acme.id,
        provenance,
      })
    ).scope;
  const support = await scope('team:acme:support', 'Support');
  const eng = await scope('team:acme:eng', 'Engineering');
  const refunds = await store.createPage({ parentId: support.id, name: 'Refunds', provenance });
  const roadmap = await store.createPage({ parentId: eng.id, name: 'Roadmap', provenance });
  await store.addNote({
    pageId: refunds.id,
    text: 'Refund tooling ships with [[Roadmap]]',
    stampScopeIds: [support.id, eng.id],
    mentions: [roadmap.id],
    provenance,
  });
  await store.addPinAudience({ pageId: roadmap.id, audience: ['team:acme:eng'], createdBy: 'host' });
  const mastra = new Mastra({ logger: false, knowledge: { main: knowledge } });
  return { mastra, acme, support, eng, refunds, roadmap };
}

const call = (route: { handler: (args: any) => Promise<any> }, args: Record<string, unknown>) => route.handler(args);
const names = (pages: Array<{ name: string }>) => pages.map(page => page.name);

describe('Knowledge read routes', () => {
  it('returns page facts independently of sequence properties', async () => {
    const { mastra, support } = await setup();
    const store = await mastra.getKnowledge('main')!.getStorage();
    const record = { type: 'issue', properties: { count: 2 } };
    const page = await store.createPage({ parentId: support.id, name: 'Case', record, provenance });
    const args = { mastra, knowledgeKey: 'main' };
    expect((await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: page.id })).page).toMatchObject(record);
    expect((await call(GET_KNOWLEDGE_TREE_ROUTE, { ...args, parentId: support.id })).pages).toContainEqual(
      expect.objectContaining(record),
    );
  });

  it('lists registered instances by key', async () => {
    const { mastra } = await setup();
    expect(await call(LIST_KNOWLEDGE_ROUTE, { mastra })).toEqual({ instances: [{ key: 'main', id: 'kb' }] });
  });

  it('reads the whole tree as the owner, one level at a time', async () => {
    const { mastra, acme, support } = await setup();
    const args = { mastra, knowledgeKey: 'main' };
    expect(names((await call(GET_KNOWLEDGE_TREE_ROUTE, args)).pages)).toEqual(['Acme']);
    expect(names((await call(GET_KNOWLEDGE_TREE_ROUTE, { ...args, parentId: acme.id })).pages)).toEqual([
      'Support',
      'Engineering',
    ]);
    expect(names((await call(GET_KNOWLEDGE_TREE_ROUTE, { ...args, parentId: support.id })).pages)).toEqual(['Refunds']);
  });

  it('says how many children sit under each page of a tree level', async () => {
    const { mastra, acme } = await setup();
    const level = await call(GET_KNOWLEDGE_TREE_ROUTE, { mastra, knowledgeKey: 'main', parentId: acme.id });
    expect(level.pages.map((page: { name: string; childCount?: number }) => [page.name, page.childCount])).toEqual([
      ['Support', 1],
      ['Engineering', expect.any(Number)],
    ]);
  });

  it('returns a page with ancestors, notes, references and pin, and 404s an unknown page', async () => {
    const { mastra, refunds, roadmap } = await setup();
    const args = { mastra, knowledgeKey: 'main' };
    const page = await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: refunds.id });
    expect(names(page.ancestors)).toEqual(['Acme', 'Support']);
    expect(page.notes.map((note: { text: string }) => note.text)).toEqual(['Refund tooling ships with [[Roadmap]]']);
    expect(names(page.related)).toContain('Roadmap');
    expect((await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: roadmap.id })).pin.audience).toEqual([
      'team:acme:eng',
    ]);
    await expect(call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: 'missing' })).rejects.toMatchObject({ status: 404 });
  });

  it('opens a page by the reference tool results name it with: a scope address or scope#key/path', async () => {
    const { mastra, support } = await setup();
    const store = await mastra.getKnowledge('main')!.getStorage();
    const guide = await store.createPage({ parentId: support.id, key: 'guides', name: 'Guides', provenance });
    const refundsGuide = await store.createPage({
      parentId: guide.id,
      key: 'refunds',
      name: 'Refunds guide',
      provenance,
    });
    const args = { mastra, knowledgeKey: 'main' };
    expect((await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: 'team:acme:support' })).page.id).toBe(support.id);
    const page = await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: 'team:acme:support#guides/refunds' });
    expect(page.page.id).toBe(refundsGuide.id);
    expect(names(page.ancestors)).toEqual(['Acme', 'Support', 'Guides']);
    await expect(
      call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: 'team:acme:support#guides/nowhere' }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("labels scope pages with their declaration's displayLabel, params filled in, in the tree, page and graph", async () => {
    const { mastra, acme, refunds } = await setup({ 'org:$orgId': { displayLabel: '$orgId organization' } });
    const args = { mastra, knowledgeKey: 'main' };
    const labels = (pages: Array<{ name: string; displayLabel?: string }>) =>
      pages.map(page => [page.name, page.displayLabel]);
    expect(labels((await call(GET_KNOWLEDGE_TREE_ROUTE, args)).pages)).toEqual([['Acme', 'acme organization']]);
    // Undeclared scope types and ordinary pages carry no label.
    expect(labels((await call(GET_KNOWLEDGE_TREE_ROUTE, { ...args, parentId: acme.id })).pages)).toEqual([
      ['Support', undefined],
      ['Engineering', undefined],
    ]);
    const page = await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: refunds.id });
    expect(labels(page.ancestors)).toEqual([
      ['Acme', 'acme organization'],
      ['Support', undefined],
    ]);
    expect((await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: acme.id })).page.displayLabel).toBe(
      'acme organization',
    );
    const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, args);
    expect(graph.pages.find((p: { id: string }) => p.id === acme.id).displayLabel).toBe('acme organization');
  });

  it('returns the bounded page graph with parent and mention edges across scopes', async () => {
    const { mastra, refunds, roadmap, support } = await setup();
    const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, knowledgeKey: 'main' });
    expect(names(graph.pages).sort()).toEqual(['Acme', 'Engineering', 'Refunds', 'Roadmap', 'Support']);
    expect(graph.edges).toContainEqual({ source: support.id, target: refunds.id, kind: 'parent' });
    expect(graph.edges).toContainEqual({ source: refunds.id, target: roadmap.id, kind: 'mention', count: 1 });
    expect(graph.pinnedIds).toEqual([roadmap.id]);
    const small = await call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, knowledgeKey: 'main', maxPages: 2 });
    expect(small.truncated).toBe(true);
    await expect(
      call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, knowledgeKey: 'main', rootId: 'missing' }),
    ).rejects.toMatchObject({ status: 404 });
  });

  describe('grants between scopes', () => {
    const declarations = {
      'org:$orgId': {},
      'role:$orgId:admin': { displayLabel: '$orgId admin' },
      'team:$orgId:$teamId': {
        access: [
          { principal: 'org:$orgId', role: 'viewer' as const },
          { principal: 'role:$orgId:admin', role: 'owner' as const },
        ],
      },
    };

    it('sends the owner every declared grant, with a declared principal nothing was written to', async () => {
      const { mastra, acme, support, eng } = await setup(declarations);
      const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, knowledgeKey: 'main' });
      expect(graph.grants).toEqual(
        expect.arrayContaining([
          { principal: 'org:acme', principalId: acme.id, target: support.id, role: 'viewer' },
          { principal: 'org:acme', principalId: acme.id, target: eng.id, role: 'viewer' },
          { principal: 'role:acme:admin', principalLabel: 'acme admin', target: support.id, role: 'owner' },
          { principal: 'role:acme:admin', principalLabel: 'acme admin', target: eng.id, role: 'owner' },
        ]),
      );
      expect(graph.grants).toHaveLength(4);
    });

    it("sends the store's declared grants and labels on the first request, before anything else resolved them", async () => {
      const { mastra, support, eng } = await setup();
      const store = await mastra.getKnowledge('main')!.getStorage();
      vi.spyOn(store, 'getScopeDeclarations').mockResolvedValue({
        ...declarations,
        'org:$orgId': { displayLabel: '$orgId organization' },
      });
      const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, knowledgeKey: 'main' });
      expect(graph.grants).toEqual(
        expect.arrayContaining([
          { principal: 'role:acme:admin', principalLabel: 'acme admin', target: support.id, role: 'owner' },
          { principal: 'role:acme:admin', principalLabel: 'acme admin', target: eng.id, role: 'owner' },
        ]),
      );
      expect(graph.grants).toHaveLength(4);
    });

    it("labels scope pages from the store's declarations on the first tree request", async () => {
      const { mastra } = await setup();
      const store = await mastra.getKnowledge('main')!.getStorage();
      vi.spyOn(store, 'getScopeDeclarations').mockResolvedValue({
        'org:$orgId': { displayLabel: '$orgId organization' },
      });
      const tree = await call(GET_KNOWLEDGE_TREE_ROUTE, { mastra, knowledgeKey: 'main' });
      expect(tree.pages.map((page: { displayLabel?: string }) => page.displayLabel)).toEqual(['acme organization']);
    });

    it('sends a signed-in caller only grants from principal scopes it can read', async () => {
      const { mastra, acme, support } = await setup(declarations);
      const knowledge = mastra.listKnowledge().main as unknown as Record<string, unknown>;
      knowledge.readScopeFor = vi.fn(async (principals: string[]) => ({
        addresses: principals,
        prefixes: [],
        children: [],
      }));
      (mastra as any).getServer = () => ({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'u1' });
      requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, ['org:acme', 'team:acme:support']);
      const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, requestContext, knowledgeKey: 'main' });
      expect(graph.grants).toEqual([
        { principal: 'org:acme', principalId: acme.id, target: support.id, role: 'viewer' },
      ]);
    });
  });

  describe('none rules and exclusive scopes', () => {
    const declarations = {
      'org:$orgId': {},
      'audience:$orgId:public': { displayLabel: '$orgId public' },
      'agent:$agentId': {},
      'team:$orgId:$teamId': {
        access: [
          { principal: 'org:$orgId', role: 'viewer' as const },
          { principal: 'audience:$orgId:public', role: 'none' as const },
          { principal: 'agent:$agentId', role: 'none' as const },
        ],
      },
      'client:$orgId:$clientId': { access: [{ principal: 'self', role: 'editor' as const }], exclusive: true as const },
    };

    function signedIn(mastra: Mastra, principals: string[]) {
      (mastra as any).getServer = () => ({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'u1' });
      requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, principals);
      return requestContext;
    }

    it('sends the owner every declared none rule on the graph, wildcards included', async () => {
      const { mastra, support, eng } = await setup(declarations);
      const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, knowledgeKey: 'main' });
      expect(graph.denials).toEqual(
        expect.arrayContaining([
          {
            principal: 'audience:acme:public',
            principalLabel: 'acme public',
            target: support.id,
            declaredOn: 'team:$orgId:$teamId',
          },
          { principal: 'agent:$agentId', target: eng.id, declaredOn: 'team:$orgId:$teamId' },
        ]),
      );
      expect(graph.denials).toHaveLength(4);
      // Grants stay the declared ones; the none rules ride alongside, not instead.
      expect(graph.grants).toContainEqual(expect.objectContaining({ principal: 'org:acme', target: support.id }));
    });

    it('sends a signed-in caller only none rules from principal scopes it can read', async () => {
      const { mastra } = await setup(declarations);
      const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, {
        mastra,
        requestContext: signedIn(mastra, ['org:acme']),
        knowledgeKey: 'main',
      });
      expect(graph.denials).toBeUndefined();
    });

    it('hides a team from a caller holding the denied audience, with the same 404 as a missing page', async () => {
      const { mastra, refunds } = await setup(declarations);
      const allowed = await call(GET_KNOWLEDGE_PAGE_ROUTE, {
        mastra,
        requestContext: signedIn(mastra, ['org:acme']),
        knowledgeKey: 'main',
        pageId: refunds.id,
      });
      expect(allowed.page.id).toBe(refunds.id);
      const requestContext = signedIn(mastra, ['org:acme', 'audience:acme:public']);
      for (const pageId of [refunds.id, 'missing']) {
        await expect(
          call(GET_KNOWLEDGE_PAGE_ROUTE, { mastra, requestContext, knowledgeKey: 'main', pageId }),
        ).rejects.toMatchObject({ status: 404 });
      }
    });

    it('answers 403 when the caller holds two keys of one exclusive scope', async () => {
      const { mastra } = await setup(declarations);
      await expect(
        call(GET_KNOWLEDGE_TREE_ROUTE, {
          mastra,
          requestContext: signedIn(mastra, ['client:acme:a']),
          knowledgeKey: 'main',
        }),
      ).resolves.toBeDefined();
      await expect(
        call(GET_KNOWLEDGE_TREE_ROUTE, {
          mastra,
          requestContext: signedIn(mastra, ['client:acme:a', 'client:acme:b']),
          knowledgeKey: 'main',
        }),
      ).rejects.toMatchObject({ status: 403 });
    });
  });

  describe('page links', () => {
    /** Refunds links out to Roadmap in its body, and a new page links in; the UI has loaded none of them. */
    async function linked() {
      const world = await setup();
      const store = await world.mastra.listKnowledge().main!.getStorage();
      const billing = await store.createPage({ parentId: world.support.id, name: 'Billing', provenance });
      await store.replacePageBodyLinks({
        pageId: world.refunds.id,
        links: [{ ref: 'Roadmap', toPageId: world.roadmap.id, count: 2 }],
      });
      await store.replacePageBodyLinks({
        pageId: billing.id,
        links: [{ ref: 'Refunds', toPageId: world.refunds.id, count: 1 }],
      });
      return { ...world, billing };
    }

    it('counts the links in and out of pages, from the store, for any pages asked about', async () => {
      const { mastra, refunds, roadmap } = await linked();
      const { counts } = await call(GET_KNOWLEDGE_LINK_COUNTS_ROUTE, {
        mastra,
        knowledgeKey: 'main',
        pageId: [refunds.id, roadmap.id, 'missing'],
      });
      // Refunds: Billing links in, Roadmap out plus the note mention to Roadmap (one distinct page).
      expect(counts[refunds.id]).toEqual({ in: 1, out: 1 });
      expect(counts[roadmap.id]).toEqual({ in: 1, out: 0 });
      expect(counts.missing).toEqual({ in: 0, out: 0 });
    });

    it("lists one page's links with the pages at their other ends", async () => {
      const { mastra, refunds, roadmap, billing } = await linked();
      const links = await call(GET_KNOWLEDGE_PAGE_LINKS_ROUTE, { mastra, knowledgeKey: 'main', pageId: refunds.id });
      expect(
        links.edges.map((edge: { fromPageId: string; toPageId: string }) => [edge.fromPageId, edge.toPageId]),
      ).toEqual(
        expect.arrayContaining([
          [refunds.id, roadmap.id],
          [billing.id, refunds.id],
        ]),
      );
      expect(names(links.pages).sort()).toEqual(['Billing', 'Roadmap']);
      expect(links.truncated).toBe(false);
      const out = await call(GET_KNOWLEDGE_PAGE_LINKS_ROUTE, {
        mastra,
        knowledgeKey: 'main',
        pageId: refunds.id,
        direction: 'out',
      });
      expect(names(out.pages)).toEqual(['Roadmap']);
    });

    it('checks both link routes against the knowledge key under FGA and refuses a denied caller', async () => {
      const { mastra, refunds } = await linked();
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'u1' });
      const filterAccessible = vi.fn(async (_user: unknown, items: unknown[]) => items);
      const routes = [
        [GET_KNOWLEDGE_LINK_COUNTS_ROUTE, { pageId: [refunds.id] }],
        [GET_KNOWLEDGE_PAGE_LINKS_ROUTE, { pageId: refunds.id }],
      ] as const;

      (mastra as any).getServer = () => ({ fga: { filterAccessible, check: async () => false } });
      for (const [route, params] of routes) {
        await expect(call(route, { mastra, requestContext, knowledgeKey: 'main', ...params })).rejects.toMatchObject({
          status: 404,
        });
      }

      const check = vi.fn(async () => true);
      (mastra as any).getServer = () => ({ fga: { filterAccessible, check } });
      for (const [route, params] of routes) {
        await call(route, { mastra, requestContext, knowledgeKey: 'main', ...params });
      }
      expect(check).toHaveBeenCalledTimes(2);
      expect(check).toHaveBeenCalledWith(
        { id: 'u1' },
        { resource: { type: 'knowledge', id: 'main' }, permission: 'knowledge:read' },
      );
    });

    it('shows a caller no link to, from or count for a page it cannot read', async () => {
      const { mastra, refunds, roadmap } = await linked();
      const knowledge = mastra.listKnowledge().main as unknown as Record<string, unknown>;
      knowledge.readScopeFor = vi.fn(async (principals: string[]) => ({
        addresses: principals,
        prefixes: [],
        children: [],
      }));
      (mastra as any).getServer = () => ({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'u1' });
      requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, ['team:acme:support']);
      const args = { mastra, requestContext, knowledgeKey: 'main' };
      const { counts } = await call(GET_KNOWLEDGE_LINK_COUNTS_ROUTE, { ...args, pageId: [refunds.id, roadmap.id] });
      expect(counts[roadmap.id]).toEqual({ in: 0, out: 0 });
      expect(counts[refunds.id].out).toBe(0);
      const own = await call(GET_KNOWLEDGE_PAGE_LINKS_ROUTE, { ...args, pageId: refunds.id });
      expect(names(own.pages)).not.toContain('Roadmap');
      expect(await call(GET_KNOWLEDGE_PAGE_LINKS_ROUTE, { ...args, pageId: roadmap.id })).toEqual({
        edges: [],
        pages: [],
        truncated: false,
      });
    });
  });

  it('searches every scope, or only the given scopes, and pages activity', async () => {
    const { mastra, support, eng } = await setup();
    const args = { mastra, knowledgeKey: 'main' };
    const all = await call(SEARCH_KNOWLEDGE_ROUTE, { ...args, q: 'roadmap' });
    expect(all.results.map((hit: { page: { name: string } }) => hit.page.name)).toContain('Roadmap');
    const narrowed = await call(SEARCH_KNOWLEDGE_ROUTE, { ...args, q: 'roadmap', scopeId: [eng.id] });
    expect(narrowed.results.every((hit: { page: { scopeId: string } }) => hit.page.scopeId === eng.id)).toBe(true);
    const supportOnly = await call(SEARCH_KNOWLEDGE_ROUTE, { ...args, q: 'refunds', scopeId: [support.id] });
    expect(supportOnly.results.length).toBeGreaterThan(0);

    const first = await call(GET_KNOWLEDGE_ACTIVITY_ROUTE, { ...args, limit: 2 });
    expect(first.events).toHaveLength(2);
    const next = await call(GET_KNOWLEDGE_ACTIVITY_ROUTE, { ...args, limit: 2, cursor: first.nextCursor });
    expect(next.events[0].id).not.toBe(first.events[0].id);
  });

  it('404s an unknown instance', async () => {
    const { mastra } = await setup();
    await expect(call(GET_KNOWLEDGE_TREE_ROUTE, { mastra, knowledgeKey: 'nope' })).rejects.toBeInstanceOf(
      HTTPException,
    );
  });

  it.each(['constructor', '__proto__', 'toString'])('404s %s rather than reading Object.prototype', async key => {
    const { mastra } = await setup();
    await expect(call(GET_KNOWLEDGE_TREE_ROUTE, { mastra, knowledgeKey: key })).rejects.toMatchObject({ status: 404 });
  });

  it('treats an empty tree cursor as no cursor', async () => {
    const { mastra } = await setup();
    expect(names((await call(GET_KNOWLEDGE_TREE_ROUTE, { mastra, knowledgeKey: 'main', cursor: '' })).pages)).toEqual([
      'Acme',
    ]);
  });

  it('400s a search word over 128 characters', async () => {
    const { mastra } = await setup();
    await expect(
      call(SEARCH_KNOWLEDGE_ROUTE, { mastra, knowledgeKey: 'main', q: `roadmap ${'x'.repeat(129)}` }),
    ).rejects.toMatchObject({
      status: 400,
      message: 'Knowledge search words can be at most 128 characters; one word has 129',
    });
  });

  it('400s a cursor the store cannot decode', async () => {
    const { mastra, acme } = await setup();
    const args = { mastra, knowledgeKey: 'main', cursor: 'not-a-cursor' };
    // The 400 keeps the caller's cursor out of the message.
    const badRequest = { status: 400, message: 'Invalid Knowledge cursor: this store cannot decode it' };
    await expect(call(GET_KNOWLEDGE_TREE_ROUTE, { ...args, parentId: acme.id })).rejects.toMatchObject(badRequest);
    await expect(call(GET_KNOWLEDGE_ACTIVITY_ROUTE, args)).rejects.toMatchObject(badRequest);
  });

  it('filters instances and gates reads by FGA when configured', async () => {
    const { mastra } = await setup();
    const filterAccessible = vi.fn(async (_user: unknown, items: Array<{ key: string }>) =>
      items.filter(i => i.key !== 'main'),
    );
    (mastra as any).getServer = () => ({ fga: { filterAccessible, check: async () => false } });
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'u1' });
    expect(await call(LIST_KNOWLEDGE_ROUTE, { mastra, requestContext })).toEqual({ instances: [] });
    expect(filterAccessible.mock.calls[0]![1]).toEqual([{ key: 'main', id: 'main' }]);
    expect(filterAccessible.mock.calls[0]![2]).toBe('knowledge');
    expect(filterAccessible.mock.calls[0]![3]).toBe('knowledge:read');
    for (const route of [GET_KNOWLEDGE_TREE_ROUTE, GET_KNOWLEDGE_GRAPH_ROUTE, GET_KNOWLEDGE_ACTIVITY_ROUTE]) {
      await expect(call(route, { mastra, requestContext, knowledgeKey: 'main' })).rejects.toMatchObject({
        status: 404,
      });
    }

    const check = vi.fn(async () => true);
    (mastra as any).getServer = () => ({ fga: { filterAccessible, check } });
    expect(
      names((await call(GET_KNOWLEDGE_TREE_ROUTE, { mastra, requestContext, knowledgeKey: 'main' })).pages),
    ).toEqual(['Acme']);
    expect(check).toHaveBeenCalledWith(
      { id: 'u1' },
      { resource: { type: 'knowledge', id: 'main' }, permission: 'knowledge:read' },
    );
  });

  describe('when only studio.fga is configured', () => {
    const studioRequest = () => {
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'u1' });
      requestContext.set(MASTRA_AUTH_MODE_KEY, 'studio');
      return requestContext;
    };

    it('filters instances and gates reads for Studio requests', async () => {
      const { mastra } = await setup();
      const filterAccessible = vi.fn(async () => []);
      (mastra as any).getStudio = () => ({ fga: { filterAccessible, check: async () => false } });
      const requestContext = studioRequest();
      expect(await call(LIST_KNOWLEDGE_ROUTE, { mastra, requestContext })).toEqual({ instances: [] });
      expect(filterAccessible).toHaveBeenCalledOnce();
      for (const route of [GET_KNOWLEDGE_TREE_ROUTE, GET_KNOWLEDGE_GRAPH_ROUTE, GET_KNOWLEDGE_ACTIVITY_ROUTE]) {
        await expect(call(route, { mastra, requestContext, knowledgeKey: 'main' })).rejects.toMatchObject({
          status: 404,
        });
      }
    });

    it('refuses requests that did not come through Studio auth', async () => {
      const { mastra } = await setup();
      (mastra as any).getStudio = () => ({ fga: { filterAccessible: async () => [], check: async () => true } });
      const requestContext = new RequestContext();
      requestContext.set('user', { id: 'u1' });
      await expect(call(LIST_KNOWLEDGE_ROUTE, { mastra, requestContext })).rejects.toMatchObject({ status: 403 });
      await expect(
        call(GET_KNOWLEDGE_TREE_ROUTE, { mastra, requestContext, knowledgeKey: 'main' }),
      ).rejects.toMatchObject({ status: 403 });
    });
  });

  it('checks a Studio request against studio.fga when both providers are set', async () => {
    const { mastra } = await setup();
    const serverCheck = vi.fn(async () => true);
    const serverFilter = vi.fn(async (_user: unknown, items: unknown[]) => items);
    const studioCheck = vi.fn(async () => false);
    const studioFilter = vi.fn(async () => []);
    (mastra as any).getServer = () => ({ fga: { filterAccessible: serverFilter, check: serverCheck } });
    (mastra as any).getStudio = () => ({ fga: { filterAccessible: studioFilter, check: studioCheck } });
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'u1' });
    requestContext.set(MASTRA_AUTH_MODE_KEY, 'studio');
    expect(await call(LIST_KNOWLEDGE_ROUTE, { mastra, requestContext })).toEqual({ instances: [] });
    await expect(
      call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, requestContext, knowledgeKey: 'main' }),
    ).rejects.toMatchObject({ status: 404 });
    expect(studioFilter).toHaveBeenCalledOnce();
    expect(studioCheck).toHaveBeenCalledOnce();
    expect(serverFilter).not.toHaveBeenCalled();
    expect(serverCheck).not.toHaveBeenCalled();
  });

  it('parses repeated scopeId params and bounds query values', () => {
    expect(knowledgeSearchQuerySchema.parse({ q: 'x', scopeId: 'a' }).scopeId).toEqual(['a']);
    expect(knowledgeSearchQuerySchema.parse({ q: 'x', scopeId: ['a', 'b'] }).scopeId).toEqual(['a', 'b']);
    expect(knowledgeSearchQuerySchema.safeParse({ q: '' }).success).toBe(false);
    expect(knowledgeActivityQuerySchema.safeParse({ limit: '1000' }).success).toBe(false);
  });

  it('is gated by knowledge:read, and only GET routes exist', () => {
    for (const route of [
      LIST_KNOWLEDGE_ROUTE,
      GET_KNOWLEDGE_TREE_ROUTE,
      GET_KNOWLEDGE_PAGE_ROUTE,
      GET_KNOWLEDGE_GRAPH_ROUTE,
      SEARCH_KNOWLEDGE_ROUTE,
      GET_KNOWLEDGE_ACTIVITY_ROUTE,
    ]) {
      expect(route.method).toBe('GET');
      expect(route.requiresAuth).toBe(true);
      expect(`${extractResource(route.path)}:${deriveAction(route.method, route.path)}`).toBe('knowledge:read');
    }
  });
});

describe('Knowledge read routes with app auth', () => {
  /**
   * Stubs `Knowledge.readScopeFor` so each principal reads the scope at its own address, and an
   * undeclared principal fails the way the real method does.
   */
  async function setupWithAuth() {
    const ctx = await setup();
    const knowledge = ctx.mastra.listKnowledge().main as unknown as Record<string, unknown>;
    knowledge.readScopeFor = vi.fn(async (principals: string[]) => {
      if (principals.includes('unknown:x')) {
        throw Object.assign(new Error('Knowledge run scope "unknown:x" does not match a declared scope type.'), {
          name: 'KnowledgeDeclarationError',
        });
      }
      return { addresses: principals, prefixes: [], children: [] };
    });
    (ctx.mastra as any).getServer = () => ({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
    return { ...ctx, readScopeFor: knowledge.readScopeFor as ReturnType<typeof vi.fn> };
  }

  const asCaller = (principals: unknown) => {
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'u1' });
    if (principals !== undefined) requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, principals);
    return requestContext;
  };

  it('refuses a signed-in caller the app has not mapped to principals', async () => {
    const { mastra } = await setupWithAuth();
    for (const route of [
      GET_KNOWLEDGE_TREE_ROUTE,
      GET_KNOWLEDGE_GRAPH_ROUTE,
      SEARCH_KNOWLEDGE_ROUTE,
      GET_KNOWLEDGE_ACTIVITY_ROUTE,
    ]) {
      await expect(
        call(route, { mastra, requestContext: asCaller(undefined), knowledgeKey: 'main', q: 'refunds' }),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it('refuses when auth is configured only for Studio', async () => {
    const { mastra } = await setup();
    (mastra as any).getStudio = () => ({ auth: {} });
    await expect(
      call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, requestContext: asCaller(undefined), knowledgeKey: 'main' }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it('404s a page by reference outside what the caller can read', async () => {
    const { mastra } = await setupWithAuth();
    const read = (pageId: string) =>
      call(GET_KNOWLEDGE_PAGE_ROUTE, {
        mastra,
        requestContext: asCaller(['team:acme:support']),
        knowledgeKey: 'main',
        pageId,
      });
    expect((await read('team:acme:support')).page.name).toBe('Support');
    await expect(read('team:acme:eng')).rejects.toMatchObject({ status: 404 });
  });

  it("reads only the pages the caller's principals can read", async () => {
    const { mastra, readScopeFor } = await setupWithAuth();
    const requestContext = asCaller(['team:acme:support']);
    const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, requestContext, knowledgeKey: 'main' });
    expect(names(graph.pages).sort()).toEqual(['Refunds', 'Support']);
    expect(graph.pinnedIds).toEqual([]);
    expect(readScopeFor).toHaveBeenCalledWith(['team:acme:support']);

    const search = await call(SEARCH_KNOWLEDGE_ROUTE, { mastra, requestContext, knowledgeKey: 'main', q: 'roadmap' });
    expect(search.results.map((hit: { page: { name: string } }) => hit.page.name)).not.toContain('Roadmap');
  });

  it("lists only the note stamp scopes the caller's principals can read", async () => {
    const { mastra, support, eng, refunds } = await setupWithAuth();
    const store = await (mastra.listKnowledge().main as any).getStorage();
    const stampScopeIds = [support.id, eng.id];
    const own = await store.addNote({
      pageId: refunds.id,
      text: 'Refunds close at 5pm',
      stampScopeIds,
      mentions: [],
      provenance,
    });
    const macros = await store.createPage({ parentId: support.id, name: 'Macros', provenance });
    const mentioning = await store.addNote({
      pageId: macros.id,
      text: 'See [[Refunds]]',
      stampScopeIds,
      mentions: [refunds.id],
      provenance,
    });

    const read = (principals: unknown) =>
      call(GET_KNOWLEDGE_PAGE_ROUTE, {
        mastra,
        requestContext: asCaller(principals),
        knowledgeKey: 'main',
        pageId: refunds.id,
      });
    const stampsOf = (notes: Array<{ id: string; stampScopeIds: string[] }>, id: string) =>
      notes.find(note => note.id === id)?.stampScopeIds;
    const page = await read(['team:acme:support']);
    expect(stampsOf(page.notes, own.id)).toEqual([support.id]);
    expect(stampsOf(page.mentionedBy, mentioning.id)).toEqual([support.id]);
    const everything = await read('all');
    expect(stampsOf(everything.notes, own.id)).toEqual(stampScopeIds);
    expect(stampsOf(everything.mentionedBy, mentioning.id)).toEqual(stampScopeIds);

    const search = (principals: unknown) =>
      call(SEARCH_KNOWLEDGE_ROUTE, { mastra, requestContext: asCaller(principals), knowledgeKey: 'main', q: '5pm' });
    const searchStamps = (results: Array<{ type: string; note?: { id: string; stampScopeIds: string[] } }>) =>
      results.find(hit => hit.type === 'note' && hit.note?.id === own.id)?.note?.stampScopeIds;
    expect(searchStamps((await search(['team:acme:support'])).results)).toEqual([support.id]);
    expect(searchStamps((await search('all')).results)).toEqual(stampScopeIds);
  });

  it('404s a page outside what the caller can read', async () => {
    const { mastra, roadmap } = await setupWithAuth();
    await expect(
      call(GET_KNOWLEDGE_PAGE_ROUTE, {
        mastra,
        requestContext: asCaller(['team:acme:support']),
        knowledgeKey: 'main',
        pageId: roadmap.id,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("reads everything for a caller the app maps to 'all'", async () => {
    const { mastra, readScopeFor } = await setupWithAuth();
    const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, {
      mastra,
      requestContext: asCaller('all'),
      knowledgeKey: 'main',
    });
    expect(names(graph.pages).sort()).toEqual(['Acme', 'Engineering', 'Refunds', 'Roadmap', 'Support']);
    expect(readScopeFor).not.toHaveBeenCalled();
  });

  it('reads nothing for a caller mapped to no principals', async () => {
    const { mastra } = await setupWithAuth();
    const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, requestContext: asCaller([]), knowledgeKey: 'main' });
    expect(graph.pages).toEqual([]);
  });

  it('reports a malformed mapping or an undeclared principal as a server misconfiguration', async () => {
    const { mastra } = await setupWithAuth();
    for (const principals of ['team:acme:support', [1], ['unknown:x']]) {
      await expect(
        call(GET_KNOWLEDGE_GRAPH_ROUTE, { mastra, requestContext: asCaller(principals), knowledgeKey: 'main' }),
      ).rejects.toMatchObject({ status: 500 });
    }
  });
});

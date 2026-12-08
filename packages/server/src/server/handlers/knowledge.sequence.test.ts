import { Knowledge } from '@mastra/core/knowledge';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { MASTRA_KNOWLEDGE_PRINCIPALS_KEY } from '../constants';
import { knowledgeSequenceQuerySchema } from '../schemas/knowledge';
import { deriveAction, extractResource } from '../server-adapter/routes/permissions';
import {
  GET_KNOWLEDGE_GRAPH_ROUTE,
  GET_KNOWLEDGE_PAGE_ROUTE,
  GET_KNOWLEDGE_SEQUENCE_ROUTE,
  GET_KNOWLEDGE_TREE_ROUTE,
} from './knowledge';

const provenance = { author: 'agent:alex' };
const writtenBy = 'importer:slack';

/** org:acme ─┬─ team:acme:support ─ #support (a sequence) and Refunds (a page)
 *            └─ team:acme:eng ─ #eng (a sequence) */
async function setup(propertySchemas?: ConstructorParameters<typeof Knowledge>[0]['propertySchemas']) {
  const knowledge = new Knowledge({
    id: 'kb',
    scopes: {},
    storage: new InMemoryStore({ id: 'kb' }),
    ...(propertySchemas ? { propertySchemas } : {}),
  });
  const store = await knowledge.getStorage();
  const sequences = store.sequences!;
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
  const channel = await store.createPage({ parentId: support.id, name: '#support', provenance });
  const engChannel = await store.createPage({ parentId: eng.id, name: '#eng', provenance });
  const refunds = await store.createPage({ parentId: support.id, name: 'Refunds', provenance });
  await sequences.markSequence({ pageId: channel.id });
  await sequences.markSequence({ pageId: engChannel.id });
  const post = (sequenceId: string, externalId: string, day: number, body: string, type?: string) =>
    sequences.upsertItem({
      sequenceId,
      externalId,
      occurredAt: new Date(Date.UTC(2026, 10, day, 12)),
      body,
      ...(type ? { type } : {}),
      properties: { author: 'Dana' },
      writtenBy,
      resolvedSchema: null,
    });
  await post(channel.id, 'm1', 1, 'refund request from Globex');
  await post(channel.id, 'm2', 2, 'looking into it', 'thread-reply');
  await post(channel.id, 'm3', 3, 'refund approved', 'thread-reply');
  await post(channel.id, 'm4', 4, 'unrelated standup notes');
  await post(engChannel.id, 'e1', 2, 'refund service deploy');
  const mastra = new Mastra({ logger: false, knowledge: { main: knowledge } });
  return { mastra, knowledge, channel, engChannel, refunds, support, eng };
}

const call = (route: { handler: (args: any) => Promise<any> }, args: Record<string, unknown>) => route.handler(args);
const ids = (result: { items: Array<{ externalId: string }> }) => result.items.map(item => item.externalId);

describe('Knowledge sequence route', () => {
  it('loads one item directly beyond the first list page', async () => {
    const { mastra, channel } = await setup();
    const args = { mastra, knowledgeKey: 'main', pageId: channel.id };
    const first = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, limit: 1 });
    const rest = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, cursor: first.nextCursor });
    const target = rest.items[rest.items.length - 1];
    const direct = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, itemId: target.id });
    expect(direct.items.map((item: { id: string }) => item.id)).toEqual([target.id]);
    expect(direct.nextCursor).toBeNull();
  });

  it('hides missing, deleted, wrong-sequence and unreadable directly requested items', async () => {
    const { mastra, knowledge, channel, engChannel, eng, support } = await setup();
    const sequences = (await knowledge.getStorage()).sequences!;
    const otherSequence = await sequences.upsertItem({
      sequenceId: engChannel.id,
      externalId: 'other',
      occurredAt: new Date(),
      body: 'other timeline',
      writtenBy,
      resolvedSchema: null,
    });
    const hidden = await sequences.upsertItem({
      sequenceId: channel.id,
      externalId: 'hidden',
      occurredAt: new Date(),
      body: 'private',
      stampScopeIds: [eng.id],
      writtenBy,
      resolvedSchema: null,
    });
    const visible = await sequences.upsertItem({
      sequenceId: channel.id,
      externalId: 'visible',
      occurredAt: new Date(),
      body: 'shared',
      stampScopeIds: [support.id, eng.id],
      writtenBy,
      resolvedSchema: null,
    });
    const removed = await sequences.upsertItem({
      sequenceId: channel.id,
      externalId: 'removed',
      occurredAt: new Date(),
      body: 'removed',
      writtenBy,
      resolvedSchema: null,
    });
    await sequences.removeItem({ sequenceId: channel.id, externalId: 'removed', writtenBy });
    vi.spyOn(knowledge, 'readScopeFor').mockResolvedValue({
      addresses: ['team:acme:support'],
      prefixes: [],
      children: [],
    });
    vi.spyOn(mastra, 'getServer').mockReturnValue({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'u1' });
    requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, ['team:acme:support']);
    const args = { mastra, requestContext, knowledgeKey: 'main', pageId: channel.id };
    for (const itemId of ['missing', hidden.item.id, removed.item.id, otherSequence.item.id]) {
      await expect(call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, itemId })).rejects.toMatchObject({ status: 404 });
    }
    await expect(
      call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, pageId: engChannel.id, itemId: visible.item.id }),
    ).rejects.toMatchObject({ status: 404 });
    const direct = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, itemId: visible.item.id });
    expect(direct.items).toHaveLength(1);
    expect(direct.items[0].stampScopeIds).toEqual([support.id]);
  });

  it('404s a directly requested item of a type the read hides (itemTypeAccess)', async () => {
    const { mastra, knowledge, channel } = await setup();
    const all = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { mastra, knowledgeKey: 'main', pageId: channel.id });
    const byExternalId = (externalId: string) =>
      all.items.find((item: { externalId: string }) => item.externalId === externalId).id;
    vi.spyOn(knowledge, 'readScopeFor').mockResolvedValue({
      addresses: ['team:acme:support'],
      prefixes: [],
      children: [],
      hiddenItemTypes: [{ declaration: 'team:$orgId:$teamId', types: ['thread-reply'] }],
    });
    vi.spyOn(mastra, 'getServer').mockReturnValue({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'u1' });
    requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, ['team:acme:support']);
    const args = { mastra, requestContext, knowledgeKey: 'main', pageId: channel.id };
    await expect(call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, itemId: byExternalId('m3') })).rejects.toMatchObject({
      status: 404,
    });
    const untyped = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, itemId: byExternalId('m1') });
    expect(ids(untyped)).toEqual(['m1']);
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, args))).toEqual(['m4', 'm1']);
  });

  it('rejects direct item reads combined with list filters', () => {
    expect(knowledgeSequenceQuerySchema.safeParse({ itemId: 'item', cursor: 't0_other' }).success).toBe(false);
    expect(knowledgeSequenceQuerySchema.safeParse({ itemId: 'item', q: 'refund' }).success).toBe(false);
    expect(knowledgeSequenceQuerySchema.safeParse({ itemId: 'item' }).success).toBe(true);
  });

  it('reads newest first and pages with nextCursor', async () => {
    const { mastra, channel } = await setup();
    const args = { mastra, knowledgeKey: 'main', pageId: channel.id };
    const first = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, limit: 3 });
    expect(ids(first)).toEqual(['m4', 'm3', 'm2']);
    expect(first.items[0]).toMatchObject({ body: 'unrelated standup notes', properties: { author: 'Dana' } });
    expect(first.nextCursor).toEqual(expect.any(String));
    const rest = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, limit: 3, cursor: first.nextCursor });
    expect(ids(rest)).toEqual(['m1']);
    expect(rest.nextCursor).toBeNull();
  });

  it('reads a date range oldest first, and one item type', async () => {
    const { mastra, channel } = await setup();
    const args = { mastra, knowledgeKey: 'main', pageId: channel.id };
    const range = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, {
      ...args,
      since: '2026-11-02T00:00:00Z',
      until: '2026-11-04T00:00:00Z',
      order: 'asc',
    });
    expect(ids(range)).toEqual(['m2', 'm3']);
    const replies = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, type: ['thread-reply'], order: 'asc' });
    expect(ids(replies)).toEqual(['m2', 'm3']);
  });

  it("searches one sequence's items by keyword, inside the date range", async () => {
    const { mastra, channel } = await setup();
    const args = { mastra, knowledgeKey: 'main', pageId: channel.id };
    const hits = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, q: 'refund' });
    expect(ids(hits)).toEqual(['m3', 'm1']);
    expect(hits.nextCursor).toBeNull();
    const ranged = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, q: 'refund', since: '2026-11-02T00:00:00Z' });
    expect(ids(ranged)).toEqual(['m3']);
  });

  it('excludes tombstones before limiting live-only previews and retains them in the full list', async () => {
    const { mastra, knowledge, channel } = await setup();
    const sequences = (await knowledge.getStorage()).sequences!;
    await sequences.removeItem({ sequenceId: channel.id, externalId: 'm4', writtenBy });
    const args = { mastra, knowledgeKey: 'main', pageId: channel.id, limit: 3 };
    const preview = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, includeDeleted: false });
    expect(ids(preview)).toEqual(['m3', 'm2', 'm1']);
    expect(preview.nextCursor).toBeNull();
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, args))).toEqual(['m4', 'm3', 'm2']);
  });

  it('rejects malformed sequence cursors at the HTTP boundary', () => {
    for (const cursor of ['bad', 'tNaN_id', 't9007199254740992_id', 't0_']) {
      expect(knowledgeSequenceQuerySchema.safeParse({ cursor }).success).toBe(false);
    }
    for (const cursor of ['bad', 'p_id', 'pA_id', 'p1_']) {
      expect(knowledgeSequenceQuerySchema.safeParse({ cursor }).success).toBe(false);
    }
    for (const cursor of ['t0_id', 't-1_item:with_underscores', 't9007199254740991_id', 'p1_id', 'pa0z_x_y']) {
      expect(knowledgeSequenceQuerySchema.safeParse({ cursor }).success).toBe(true);
    }
  });

  it('lists deleted items as body-free tombstones', async () => {
    const { mastra, knowledge, channel } = await setup();
    const store = await knowledge.getStorage();
    await store.sequences!.removeItem({ sequenceId: channel.id, externalId: 'm2', writtenBy });
    const result = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { mastra, knowledgeKey: 'main', pageId: channel.id });
    expect(result.items.find((item: { externalId: string }) => item.externalId === 'm2')).toMatchObject({
      body: null,
      deletedAt: expect.any(Date),
    });
  });

  it("returns each item's title, type, links and properties, and the sequence's resolved item schema", async () => {
    const deploys = {
      types: {
        deploy: { label: 'Deploy', propertiesSchema: { type: 'object', properties: { env: { type: 'string' } } } },
      },
    } as const;
    const { mastra, knowledge, channel } = await setup({ deploys });
    const sequences = (await knowledge.getStorage()).sequences!;
    await sequences.markSequence({ pageId: channel.id, itemSchema: 'deploys' });
    await sequences.upsertItem({
      sequenceId: channel.id,
      externalId: 'd1',
      occurredAt: new Date(Date.UTC(2026, 10, 5, 12)),
      type: 'deploy',
      title: 'Deploy 1.84',
      links: [{ url: 'https://example.com/run/1', title: 'Run 1' }],
      properties: { env: 'prod' },
      writtenBy,
      resolvedSchema: deploys,
    });
    const result = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { mastra, knowledgeKey: 'main', pageId: channel.id });
    expect(result.items[0]).toMatchObject({
      externalId: 'd1',
      type: 'deploy',
      title: 'Deploy 1.84',
      body: null,
      links: [{ url: 'https://example.com/run/1', title: 'Run 1' }],
      properties: { env: 'prod' },
    });
    const page = await call(GET_KNOWLEDGE_PAGE_ROUTE, { mastra, knowledgeKey: 'main', pageId: channel.id });
    expect(page.sequence).toEqual({
      orderBy: 'timeline',
      itemSchema: { name: 'deploys', resolved: deploys, schemaMissing: false },
    });
  });

  it('says when config no longer has the schema a sequence names', async () => {
    const { mastra, knowledge, channel } = await setup();
    await (await knowledge.getStorage()).sequences!.markSequence({ pageId: channel.id, itemSchema: 'deploys' });
    const page = await call(GET_KNOWLEDGE_PAGE_ROUTE, { mastra, knowledgeKey: 'main', pageId: channel.id });
    expect(page.sequence).toEqual({
      orderBy: 'timeline',
      itemSchema: { name: 'deploys', resolved: null, schemaMissing: true },
    });
  });

  it('filters by type and untyped, for reads and searches', async () => {
    const { mastra, knowledge, channel } = await setup();
    const sequences = (await knowledge.getStorage()).sequences!;
    const typed = (externalId: string, type: string, day: number) =>
      sequences.upsertItem({
        sequenceId: channel.id,
        externalId,
        occurredAt: new Date(Date.UTC(2026, 10, day, 13)),
        type,
        body: `refund ${type}`,
        writtenBy,
        resolvedSchema: null,
      });
    await typed('d1', 'deploy', 5);
    await typed('i1', 'incident', 6);
    const args = { mastra, knowledgeKey: 'main', pageId: channel.id };
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, type: ['deploy'] }))).toEqual(['d1']);
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, type: ['deploy', 'incident'] }))).toEqual([
      'i1',
      'd1',
    ]);
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, untyped: true }))).toEqual(['m4', 'm1']);
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, q: 'refund', type: ['incident'] }))).toEqual(['i1']);
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, q: 'refund', untyped: true }))).toEqual(['m1']);
    expect(knowledgeSequenceQuerySchema.parse({ type: 'deploy', untyped: 'true' })).toMatchObject({
      type: ['deploy'],
      untyped: true,
    });
    expect(knowledgeSequenceQuerySchema.safeParse({ type: 'Deploy' }).success).toBe(false);
    expect(knowledgeSequenceQuerySchema.safeParse({ untyped: 'yes' }).success).toBe(false);
  });

  it('reads a position sequence in position order and 400s a date range or a timeline cursor', async () => {
    const { mastra, knowledge, refunds } = await setup();
    const store = await knowledge.getStorage();
    const sequences = store.sequences!;
    await sequences.markSequence({ pageId: refunds.id, orderBy: 'position' });
    for (const [externalId, title] of [
      ['s1', 'Check the order'],
      ['s2', 'Issue the refund'],
      ['s3', 'Email the customer'],
    ] as const) {
      await sequences.upsertItem({ sequenceId: refunds.id, externalId, title, writtenBy, resolvedSchema: null });
    }
    const args = { mastra, knowledgeKey: 'main', pageId: refunds.id };
    const first = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, limit: 2 });
    expect(ids(first)).toEqual(['s1', 's2']);
    expect(first.nextCursor).toMatch(/^p/);
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, cursor: first.nextCursor }))).toEqual(['s3']);
    await expect(call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, since: '2026-11-02T00:00:00Z' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, cursor: 't0_id' })).rejects.toMatchObject({
      status: 400,
    });
  });

  it("lists child pages as items that carry the page's id and current name", async () => {
    const { mastra, knowledge, refunds } = await setup();
    const store = await knowledge.getStorage();
    await store.sequences!.markSequence({ pageId: refunds.id, orderBy: 'position' });
    const step = await store.createPage({ parentId: refunds.id, name: 'Approve the refund', provenance });
    await store.updatePage({
      id: step.id,
      expectedVersion: step.version,
      name: 'Approve or deny the refund',
      provenance,
    });
    const result = await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { mastra, knowledgeKey: 'main', pageId: refunds.id });
    expect(result.items).toEqual([
      expect.objectContaining({ externalId: `page:${step.id}`, pageId: step.id, title: 'Approve or deny the refund' }),
    ]);
  });

  it('404s a page that is not a sequence, and an unknown page', async () => {
    const { mastra, refunds } = await setup();
    const args = { mastra, knowledgeKey: 'main' };
    await expect(call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, pageId: refunds.id })).rejects.toMatchObject({
      status: 404,
    });
    await expect(call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, pageId: 'nope' })).rejects.toMatchObject({
      status: 404,
    });
  });

  it('marks sequence pages on the page route', async () => {
    const { mastra, channel, refunds } = await setup();
    const args = { mastra, knowledgeKey: 'main' };
    expect((await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: channel.id })).sequence).toEqual({
      orderBy: 'timeline',
      itemSchema: null,
    });
    expect((await call(GET_KNOWLEDGE_PAGE_ROUTE, { ...args, pageId: refunds.id })).sequence).toBeUndefined();
  });

  it('marks sequence pages with their order and item count on the tree and graph routes', async () => {
    const { mastra, channel, engChannel, refunds, support } = await setup();
    const args = { mastra, knowledgeKey: 'main' };
    const level = await call(GET_KNOWLEDGE_TREE_ROUTE, { ...args, parentId: support.id });
    const inTree = new Map(level.pages.map((page: { id: string }) => [page.id, page]));
    expect(inTree.get(channel.id)).toMatchObject({ sequence: { orderBy: 'timeline', itemCount: 4 } });
    expect(inTree.get(refunds.id)).not.toHaveProperty('sequence');
    const graph = await call(GET_KNOWLEDGE_GRAPH_ROUTE, args);
    const inGraph = new Map(graph.pages.map((page: { id: string }) => [page.id, page]));
    expect(inGraph.get(engChannel.id)).toMatchObject({ sequence: { orderBy: 'timeline', itemCount: 1 } });
    expect(inGraph.get(refunds.id)).not.toHaveProperty('sequence');
  });

  it("404s a sequence outside what the caller's principals can read", async () => {
    const { mastra, knowledge, channel, engChannel } = await setup();
    (knowledge as unknown as Record<string, unknown>).readScopeFor = vi.fn(async (principals: string[]) => ({
      addresses: principals,
      prefixes: [],
      children: [],
    }));
    (mastra as any).getServer = () => ({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'u1' });
    requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, ['team:acme:support']);
    const args = { mastra, requestContext, knowledgeKey: 'main' };
    expect(ids(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, pageId: channel.id }))).toHaveLength(4);
    await expect(call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, pageId: engChannel.id })).rejects.toMatchObject({
      status: 404,
    });
  });

  it("returns only the stamp scopes the caller's principals can read", async () => {
    const { mastra, knowledge, channel, support, eng } = await setup();
    const store = await knowledge.getStorage();
    await store.sequences!.upsertItem({
      sequenceId: channel.id,
      externalId: 'm5',
      occurredAt: new Date(Date.UTC(2026, 10, 5, 12)),
      body: 'refund escalated to engineering',
      stampScopeIds: [support.id, eng.id],
      writtenBy,
      resolvedSchema: null,
    });
    (knowledge as unknown as Record<string, unknown>).readScopeFor = vi.fn(async (principals: string[]) => ({
      addresses: principals,
      prefixes: [],
      children: [],
    }));
    (mastra as any).getServer = () => ({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
    const requestContext = new RequestContext();
    requestContext.set('user', { id: 'u1' });
    requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, ['team:acme:support']);
    const args = { mastra, requestContext, knowledgeKey: 'main', pageId: channel.id };
    const stamps = (result: { items: Array<{ externalId: string; stampScopeIds: string[] | null }> }) =>
      result.items.find(item => item.externalId === 'm5')?.stampScopeIds;
    expect(stamps(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, args))).toEqual([support.id]);
    expect(stamps(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, { ...args, q: 'escalated' }))).toEqual([support.id]);
    requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, ['team:acme:support', 'team:acme:eng']);
    expect(stamps(await call(GET_KNOWLEDGE_SEQUENCE_ROUTE, args))).toEqual([support.id, eng.id]);
  });

  it('bounds its query values and is a knowledge:read GET', () => {
    expect(knowledgeSequenceQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(knowledgeSequenceQuerySchema.safeParse({ since: 'yesterday' }).success).toBe(false);
    expect(knowledgeSequenceQuerySchema.safeParse({ order: 'sideways' }).success).toBe(false);
    expect(
      knowledgeSequenceQuerySchema.safeParse({ type: Array.from({ length: 21 }, (_, i) => `t${i}`) }).success,
    ).toBe(false);
    expect(knowledgeSequenceQuerySchema.parse({ limit: '5', since: '2026-11-02T00:00:00Z' })).toMatchObject({
      limit: 5,
    });
    const route = GET_KNOWLEDGE_SEQUENCE_ROUTE;
    expect(route.method).toBe('GET');
    expect(route.requiresAuth).toBe(true);
    expect(`${extractResource(route.path)}:${deriveAction(route.method, route.path)}`).toBe('knowledge:read');
  });
});

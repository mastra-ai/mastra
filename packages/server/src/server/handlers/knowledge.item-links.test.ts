import { Knowledge } from '@mastra/core/knowledge';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';
import { MASTRA_KNOWLEDGE_PRINCIPALS_KEY } from '../constants';
import { knowledgeItemLinksQuerySchema } from '../schemas/knowledge';
import { deriveAction, extractResource } from '../server-adapter/routes/permissions';
import { GET_KNOWLEDGE_ITEM_LINKS_ROUTE } from './knowledge';

const provenance = { author: 'agent:alex' };
const writtenBy = 'importer:slack';

/**
 * org:acme ─┬─ team:acme:support ─ #support (timeline) and Refunds (a page)
 *           └─ team:acme:eng ─ #eng (timeline)
 * #support m1 links [[Refunds]]; m3 is linked by #eng e1 and by #support s1, stamped for eng only.
 */
async function setup() {
  const knowledge = new Knowledge({ id: 'kb', scopes: {}, storage: new InMemoryStore({ id: 'kb' }) });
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
  const post = async (
    sequenceId: string,
    externalId: string,
    day: number,
    title: string,
    extra: Record<string, unknown> = {},
  ) => {
    const [result] = await sequences.upsertItems({
      sequenceId,
      items: [
        {
          externalId,
          occurredAt: new Date(Date.UTC(2026, 10, day, 12)),
          title,
          writtenBy,
          resolvedSchema: null,
          ...extra,
        },
      ],
    });
    return result!.item!;
  };
  const m1 = await post(channel.id, 'm1', 1, 'refund request', {
    bodyLinks: [{ ref: 'refunds', toPageId: refunds.id, count: 1 }],
  });
  const m3 = await post(channel.id, 'm3', 3, 'refund approved', { type: 'decision' });
  const toM3 = [{ ref: `#support@${m3.id}`, toPageId: channel.id, toItemId: m3.id, count: 1 }];
  const e1 = await post(engChannel.id, 'e1', 4, 'refund service deploy', { type: 'deploy', bodyLinks: toM3 });
  const s1 = await post(channel.id, 's1', 5, 'eng-only follow-up', { stampScopeIds: [eng.id], bodyLinks: toM3 });
  const mastra = new Mastra({ logger: false, knowledge: { main: knowledge } });
  return { mastra, knowledge, channel, engChannel, refunds, m1, m3, e1, s1 };
}

const call = (args: Record<string, unknown>) => GET_KNOWLEDGE_ITEM_LINKS_ROUTE.handler(args as any) as Promise<any>;
const ends = (
  page: { edges: Array<{ from: { itemId: string | null }; to: { itemId: string | null } }> },
  side: 'from' | 'to',
) => page.edges.map(edge => edge[side].itemId);

function narrowTo(mastra: Mastra, knowledge: Knowledge, principals: string[], extra: Record<string, unknown> = {}) {
  (knowledge as unknown as Record<string, unknown>).readScopeFor = vi.fn(async (held: string[]) => ({
    addresses: held,
    prefixes: [],
    children: [],
    ...extra,
  }));
  (mastra as any).getServer = () => ({ auth: { authenticateToken: async () => ({ id: 'u1' }) } });
  const requestContext = new RequestContext();
  requestContext.set('user', { id: 'u1' });
  requestContext.set(MASTRA_KNOWLEDGE_PRINCIPALS_KEY, principals);
  return requestContext;
}

describe('Knowledge item links route', () => {
  it("reads each item's links in and out, with the pages and items at the other ends", async () => {
    const { mastra, channel, engChannel, refunds, m1, m3, e1, s1 } = await setup();
    const result = await call({ mastra, knowledgeKey: 'main', pageId: channel.id, itemId: [m1.id, m3.id] });
    expect(result.items.map((item: { itemId: string }) => item.itemId)).toEqual([m1.id, m3.id]);
    const [first, decided] = result.items;
    expect(first.out.edges).toEqual([
      { from: { pageId: channel.id, itemId: m1.id }, to: { pageId: refunds.id, itemId: null }, count: 1 },
    ]);
    expect(first.in).toEqual({ edges: [], more: false });
    expect(new Set(ends(decided.in, 'from'))).toEqual(new Set([e1.id, s1.id]));
    expect(result.pages.map((page: { id: string }) => page.id).sort()).toEqual([engChannel.id, refunds.id].sort());
    expect(result.endItems).toEqual(
      expect.arrayContaining([
        { pageId: engChannel.id, itemId: e1.id, title: 'refund service deploy', type: 'deploy' },
        { pageId: channel.id, itemId: s1.id, title: 'eng-only follow-up', type: null },
      ]),
    );
  });

  it('leaves out links from items and pages the caller cannot read, stamps included', async () => {
    const { mastra, knowledge, channel, refunds, m1, m3 } = await setup();
    const requestContext = narrowTo(mastra, knowledge, ['team:acme:support']);
    const result = await call({
      mastra,
      requestContext,
      knowledgeKey: 'main',
      pageId: channel.id,
      itemId: [m1.id, m3.id],
    });
    const [, decided] = result.items;
    expect(decided.in.edges).toEqual([]);
    expect(result.pages.map((page: { id: string }) => page.id)).toEqual([refunds.id]);
    expect(result.endItems).toEqual([]);
  });

  it('leaves out links from items of a type the read hides (itemTypeAccess)', async () => {
    const { mastra, knowledge, channel, engChannel, m3, s1 } = await setup();
    const requestContext = narrowTo(mastra, knowledge, ['team:acme:support', 'team:acme:eng'], {
      hiddenItemTypes: [{ declaration: 'team:$orgId:$teamId', types: ['deploy'] }],
    });
    const result = await call({ mastra, requestContext, knowledgeKey: 'main', pageId: channel.id, itemId: [m3.id] });
    const [decided] = result.items;
    expect(ends(decided.in, 'from')).toEqual([s1.id]);
    expect(result.pages.map((page: { id: string }) => page.id)).not.toContain(engChannel.id);
    expect(result.endItems).toEqual([{ pageId: channel.id, itemId: s1.id, title: 'eng-only follow-up', type: null }]);
  });

  it('404s a page that is not a timeline the caller can read', async () => {
    const { mastra, knowledge, engChannel, refunds, m1 } = await setup();
    const args = { mastra, knowledgeKey: 'main', itemId: [m1.id] };
    await expect(call({ ...args, pageId: refunds.id })).rejects.toMatchObject({ status: 404 });
    await expect(call({ ...args, pageId: 'nope' })).rejects.toMatchObject({ status: 404 });
    const requestContext = narrowTo(mastra, knowledge, ['team:acme:support']);
    await expect(call({ ...args, requestContext, pageId: engChannel.id })).rejects.toMatchObject({ status: 404 });
  });

  it('bounds its query values and is a knowledge:read GET', () => {
    expect(knowledgeItemLinksQuerySchema.parse({ itemId: 'a' })).toEqual({ itemId: ['a'] });
    expect(knowledgeItemLinksQuerySchema.safeParse({}).success).toBe(false);
    expect(
      knowledgeItemLinksQuerySchema.safeParse({ itemId: Array.from({ length: 21 }, (_, i) => `i${i}`) }).success,
    ).toBe(false);
    expect(knowledgeItemLinksQuerySchema.safeParse({ itemId: 'a', limit: '101' }).success).toBe(false);
    const route = GET_KNOWLEDGE_ITEM_LINKS_ROUTE;
    expect(route.method).toBe('GET');
    expect(route.requiresAuth).toBe(true);
    expect(`${extractResource(route.path)}:${deriveAction(route.method, route.path)}`).toBe('knowledge:read');
  });
});

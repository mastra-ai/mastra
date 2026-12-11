import { describe, expect, it } from 'vitest';
import { setRunAgentScopes } from '../../agent/scopes';
import { RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

const memory = knowledgeMemoryScopes();

function setup() {
  const storage = new InMemoryStore();
  const knowledge = new Knowledge({
    storage,
    tools: true,
    scopes: {
      ...memory,
      'org:$orgId': { ...memory['org:$orgId'], access: [{ principal: 'self', role: 'owner' }] },
    },
  });
  const tools = knowledge.createTools();
  const requestContext = new RequestContext();
  setRunAgentScopes(requestContext, ['org:acme']);
  const context = { requestContext, agent: { agentId: 'a', resourceId: 'u-1', threadId: 't-1' } };
  const page = (input: Record<string, unknown>) =>
    tools.knowledge_page!.execute!({ op: 'write', ...input } as never, context as never) as Promise<any>;
  const read = (ref: string) =>
    tools.knowledge_read!.execute!({ page: ref } as never, context as never) as Promise<any>;
  const timeline = async () => {
    const store = (await storage.getStore('knowledge'))!;
    const [scope] = await store.getScopesByAddress(['org:acme']);
    const channel = (await store.getPageByPath({ scopeId: scope!.id, path: ['channel'], read: 'all' }))!;
    const { items } = await store.sequences!.listItems({
      sequenceId: channel.id,
      read: 'all',
      order: 'asc',
      limit: 50,
    });
    return Promise.all(
      items.map(async item => ({
        name: (await store.getPage({ id: item.pageId!, read: 'all' }))!.name,
        at: item.occurredAt!.toISOString(),
      })),
    );
  };
  return { page, read, timeline };
}

describe('knowledge_page occurredAt', () => {
  it('places agent-written pages on a timeline at their time, and edits move or clear it', async () => {
    const { page, read, timeline } = setup();
    await page({ scope: 'org:acme', name: 'channel', key: 'channel', sequence: { orderBy: 'timeline' } });
    const late = await page({
      scope: 'org:acme',
      parent: 'org:acme#channel',
      name: 'late',
      key: 'late',
      occurredAt: '2024-03-01T00:00:00Z',
    });
    expect(late.page.occurredAt).toBe('2024-03-01T00:00:00.000Z');
    const early = await page({
      scope: 'org:acme',
      parent: 'org:acme#channel',
      name: 'early',
      key: 'early',
      occurredAt: '2024-01-01T00:00:00Z',
    });
    expect(early.page).toMatchObject({ ref: 'org:acme#channel/early', occurredAt: '2024-01-01T00:00:00.000Z' });
    // A path create sets the leaf's time.
    const middle = await page({ scope: 'org:acme', name: 'channel/middle', occurredAt: '2024-02-01T00:00:00Z' });
    expect(middle.page).toMatchObject({ ref: 'org:acme#channel/middle', occurredAt: '2024-02-01T00:00:00.000Z' });
    expect(await timeline()).toEqual([
      { name: 'early', at: '2024-01-01T00:00:00.000Z' },
      { name: 'middle', at: '2024-02-01T00:00:00.000Z' },
      { name: 'late', at: '2024-03-01T00:00:00.000Z' },
    ]);
    expect((await read('org:acme#channel/late')).page.occurredAt).toBe('2024-03-01T00:00:00.000Z');

    const moved = await page({ page: 'org:acme#channel/late', occurredAt: '2023-12-01T00:00:00Z' });
    expect(moved.page.occurredAt).toBe('2023-12-01T00:00:00.000Z');
    expect((await timeline()).map(entry => entry.name)).toEqual(['late', 'early', 'middle']);

    const cleared = await page({ page: 'org:acme#channel/late', occurredAt: null });
    expect(cleared.page.occurredAt).toBeUndefined();
    expect((await read('org:acme#channel/late')).page.occurredAt).toBeUndefined();
    expect((await timeline()).map(entry => entry.name)).toEqual(['early', 'middle', 'late']);
  });

  it('keeps a time on a page outside a sequence and refuses a bad one', async () => {
    const { page, read } = setup();
    await page({ scope: 'org:acme', name: 'Notes', key: 'notes', occurredAt: '2024-05-01T09:30:00+02:00' });
    expect((await read('org:acme#notes')).page.occurredAt).toBe('2024-05-01T07:30:00.000Z');
    await expect(page({ scope: 'org:acme', name: 'Bad', key: 'bad', occurredAt: '2024-05-01' })).rejects.toThrow(
      'occurredAt must be an ISO 8601 date-time with a zone',
    );
    await expect(page({ scope: 'org:acme', name: 'Bad', key: 'bad', occurredAt: null })).rejects.toThrow(
      'occurredAt null clears it on an edit',
    );
    await expect(
      page({ op: 'move', page: 'org:acme#notes', scope: 'org:acme', occurredAt: '2024-05-01T00:00:00Z' }),
    ).rejects.toThrow('occurredAt is taken only when writing a page');
  });
});

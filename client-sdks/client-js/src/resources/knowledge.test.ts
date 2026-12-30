import { afterEach, describe, expect, it, vi } from 'vitest';
import { MastraClient } from '../client';

function mockFetch(body: unknown = {}) {
  const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify(body), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('Knowledge resource', () => {
  const client = new MastraClient({ baseUrl: 'http://localhost:4111', retries: 0 });
  const url = (fetchMock: ReturnType<typeof mockFetch>, call: number) => fetchMock.mock.calls[call]![0];

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('retains structured page metadata in the page response', async () => {
    const page = { schema: 'cases/tickets', type: 'issue', properties: { count: 2 } };
    mockFetch({ page });
    const result = await client.getKnowledge('main').page('one');
    expect(result.page.properties).toEqual(page.properties);
    expect(result.page).toMatchObject(page);
  });

  it('uses the current tree response even when a prior page was visible', async () => {
    const kb = client.getKnowledge('main');
    mockFetch({ pages: [{ id: 'first' }], nextCursor: 'opaque/a' });
    const first = await kb.tree();
    const fetch = mockFetch({ pages: [], nextCursor: null });
    expect(await kb.tree({ cursor: first.nextCursor ?? undefined })).toEqual({ pages: [], nextCursor: null });
    expect(new URL(url(fetch, 0)).searchParams.get('cursor')).toBe('opaque/a');
  });

  it('lists instances', async () => {
    const fetchMock = mockFetch({ instances: [{ key: 'main', id: 'kb' }] });
    expect(await client.listKnowledge()).toEqual({ instances: [{ key: 'main', id: 'kb' }] });
    expect(url(fetchMock, 0)).toBe('http://localhost:4111/api/knowledge');
  });

  it('reads the tree, a page and the graph, encoding path segments', async () => {
    const fetchMock = mockFetch({ pages: [] });
    const kb = client.getKnowledge('my kb');
    await kb.tree();
    await kb.tree({ parentId: 'p1', cursor: 'c1', limit: 10 });
    await kb.page('p/1', { noteLimit: 5 });
    await kb.graph({ rootId: 'p1' });
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'http://localhost:4111/api/knowledge/my%20kb/tree',
      'http://localhost:4111/api/knowledge/my%20kb/tree?parentId=p1&cursor=c1&limit=10',
      'http://localhost:4111/api/knowledge/my%20kb/pages/p%2F1?noteLimit=5',
      'http://localhost:4111/api/knowledge/my%20kb/graph?rootId=p1',
    ]);
  });

  it('sends scope ids as repeated params on search and pages activity', async () => {
    const fetchMock = mockFetch({ results: [] });
    await client.getKnowledge('kb').search('pay', { scopeIds: ['s1', 's2'] });
    expect(url(fetchMock, 0)).toBe('http://localhost:4111/api/knowledge/kb/search?q=pay&scopeId=s1&scopeId=s2');
    await client.getKnowledge('kb').activity({ pageId: 'p1', cursor: 'c1', limit: 10 });
    expect(url(fetchMock, 1)).toBe('http://localhost:4111/api/knowledge/kb/activity?pageId=p1&cursor=c1&limit=10');
  });

  it("reads a sequence page's items by range, types and keywords", async () => {
    const fetchMock = mockFetch({ items: [], nextCursor: null });
    const kb = client.getKnowledge('kb');
    await kb.sequence('p/1');
    await kb.sequence('p/1', {
      since: '2026-11-01T00:00:00.000Z',
      until: '2026-11-02T00:00:00.000Z',
      order: 'asc',
      cursor: 'c1',
      limit: 10,
    });
    await kb.sequence('p/1', { q: 'deploy', types: ['deploy', 'incident'], untyped: true });
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'http://localhost:4111/api/knowledge/kb/pages/p%2F1/sequence',
      'http://localhost:4111/api/knowledge/kb/pages/p%2F1/sequence?since=2026-11-01T00%3A00%3A00.000Z&until=2026-11-02T00%3A00%3A00.000Z&order=asc&cursor=c1&limit=10',
      'http://localhost:4111/api/knowledge/kb/pages/p%2F1/sequence?q=deploy&type=deploy&type=incident&untyped=true',
    ]);
  });

  it('reads link counts with repeated page ids, a page links and item links', async () => {
    const fetchMock = mockFetch({ counts: {} });
    const kb = client.getKnowledge('kb');
    await kb.linkCounts(['a', 'b/c']);
    await kb.pageLinks('p/1', { direction: 'out' });
    await kb.itemLinks('p/1', { itemIds: ['i1', 'i/2'], limit: 50 });
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      'http://localhost:4111/api/knowledge/kb/link-counts?pageId=a&pageId=b%2Fc',
      'http://localhost:4111/api/knowledge/kb/pages/p%2F1/links?direction=out',
      'http://localhost:4111/api/knowledge/kb/pages/p%2F1/item-links?itemId=i1&itemId=i%2F2&limit=50',
    ]);
  });

  it('streams change notices from the events route', async () => {
    const body = ': connected\n\ndata: {"kind":"page","op":"update","pageId":"p1","at":"t"}\n\ndata: [DONE]\n\n';
    const fetchMock = vi.fn(
      async (_url: string) => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const stream = await client.getKnowledge('kb').events();
    const notices = [];
    for await (const notice of stream) notices.push(notice);
    expect(url(fetchMock, 0)).toBe('http://localhost:4111/api/knowledge/kb/events');
    expect(notices).toEqual([{ kind: 'page', op: 'update', pageId: 'p1', at: 't' }]);
  });

  it('rejects when the server cannot stream changes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":"nope"}', { status: 501 })),
    );
    await expect(client.getKnowledge('kb').events()).rejects.toMatchObject({ status: 501 });
  });
});

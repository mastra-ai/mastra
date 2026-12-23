import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { InMemoryStore } from '@mastra/core/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformKnowledge, encodeKnowledgeTransport } from './index';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function fixture() {
  const storage = new InMemoryStore();
  const scopes = knowledgeMemoryScopes();
  const local = new Knowledge({ storage, scopes, tools: true });
  const store = await local.getStorage();
  const { page } = await local.upsertPage({
    scope: 'resource:r',
    path: 'guide',
    name: 'Guide',
    body: 'pinword '.repeat(10000),
  });
  await store.addPinAudience({ pageId: page.id, audience: ['resource:r'], createdBy: 'host' });
  const budgets: Record<string, unknown> = { a: 2000, b: 8000 };
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const [id, , op] = url.split('/').slice(-3);
    requests.push(op!);
    if (op === 'getScopeDeclarations')
      return new Response(encodeKnowledgeTransport({ result: scopes, pinnedMaxTokens: budgets[id!] }));
    const { input } = JSON.parse(String(init.body));
    const result = await Reflect.apply(Reflect.get(store, op!), store, [input]);
    return new Response(encodeKnowledgeTransport({ result }));
  });
  const client = (instanceId: string, maxTokens?: number) =>
    new PlatformKnowledge({
      instanceId,
      accessToken: 'test',
      apiUrl: 'http://localhost',
      pinnedContext: { maxTokens },
    });
  return { local, budgets, client, requests };
}
async function size(k: Knowledge, agent = false) {
  const pins = agent
    ? await k.__deliveredPins({ agent: { resourceId: 'r' } })
    : await k.getPinnedContext({ principals: ['resource:r'] });
  expect(pins[0]?.text).toContain('pinword');
  return pins[0]!.text.length;
}

it('uses the instance setting on the first run, respects code and keeps clients separate', async () => {
  const { local, client, requests } = await fixture();
  const a = client('a'),
    b = client('b');
  const small = await size(local);
  expect(small).toBeLessThan(2500);
  const first = await size(a, true);
  expect(first).toBeGreaterThan(small * 3);
  expect(requests[0]).toBe('getScopeDeclarations');
  expect(await size(b)).toBeGreaterThan(first * 3);
  expect(await size(a)).toBe(first);
  expect(requests.filter(op => op === 'getScopeDeclarations')).toHaveLength(2);
  expect(await size(client('b', 500))).toBe(small);
});
it('keeps the last valid setting through malformed refreshes and uses 500 on older services', async () => {
  const { local, client, budgets } = await fixture();
  const a = client('a');
  const initial = await size(a);
  const fallback = await size(local);
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  for (const value of [undefined, 499, 8001, 750.5, '700', null]) {
    budgets.a = value;
    now += 31000;
    expect(await size(a)).toBe(initial);
    expect(await size(client('a'))).toBe(fallback);
  }
  budgets.a = 8000;
  expect(await size(a)).toBe(initial);
  now += 31000;
  expect(await size(a)).toBeGreaterThan(initial * 3);
});

it('snapshots a single token budget before fetching pin pages', async () => {
  const { local } = await fixture();
  const storage = await local.getStorage();
  const read = vi.fn().mockReturnValueOnce(2000).mockReturnValue(500);
  Object.defineProperty(storage, 'pinnedMaxTokens', { get: read });
  const first = await size(local);
  expect(read).toHaveBeenCalledTimes(1);
  expect(await size(local)).toBeLessThan(first / 3);
  expect(read).toHaveBeenCalledTimes(2);
});

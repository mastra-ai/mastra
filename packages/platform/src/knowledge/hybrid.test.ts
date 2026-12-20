import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformKnowledge } from './index';
const options = { instanceId: 'search', accessToken: 'host', apiUrl: 'http://localhost' };
const input = { query: 'refunds', read: 'all' as const, scopeIds: ['visible'], limit: 4 };
afterEach(() => vi.unstubAllGlobals());
it.each(['keyword', 'hybrid'])('opts into a guarded page search and accepts explicit %s results', async mode => {
  const send = vi.fn(async () => Response.json({ result: { mode, hits: [] } }));
  vi.stubGlobal('fetch', send);
  await expect(new PlatformKnowledge({ ...options, hybridSearch: true }).searchPages(input)).resolves.toEqual([]);
  expect(send).toHaveBeenCalledWith(
    expect.stringMatching(/operations\/searchPagesHybrid$/),
    expect.objectContaining({ body: JSON.stringify({ input }) }),
  );
});
it('preserves app token scope restrictions', async () => {
  const send = vi.fn(async () => Response.json({ result: { mode: 'hybrid', hits: [] } }));
  vi.stubGlobal('fetch', send);
  await new PlatformKnowledge({
    appToken: 'mkt_test',
    instanceId: 'search',
    scopes: [],
    hybridSearch: true,
  }).searchPages(input);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/app\/operations\/scoped.searchPagesHybrid$/),
    expect.objectContaining({ body: JSON.stringify({ input: { scopes: [], input } }) }),
  );
});
it.each([404, 200])('never retries an unsupported search on a plain route (%i)', async status => {
  const send = vi.fn(async () =>
    Response.json(status === 404 ? { detail: 'Knowledge operation not found' } : { result: [] }, { status }),
  );
  vi.stubGlobal('fetch', send);
  await expect(new PlatformKnowledge({ ...options, hybridSearch: true }).searchPages(input)).rejects.toBeInstanceOf(
    KnowledgeUnsupportedCapabilityError,
  );
  expect(send).toHaveBeenCalledTimes(1);
});

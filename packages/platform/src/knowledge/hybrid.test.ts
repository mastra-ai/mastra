import { createServer } from 'node:http';
import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { expect, it, onTestFinished, vi } from 'vitest';
import { PlatformKnowledge } from './index';

const input = { query: 'refunds', read: 'all' as const, scopeIds: ['visible'], limit: 4 };
const hits = [{ page: { id: 'refund-policy' } }];

async function serve(...responses: { status: number; body: string }[]) {
  const calls: { path?: string; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, body: JSON.parse(body) });
    const response = responses.shift();
    res.writeHead(response?.status ?? 500, { 'content-type': 'application/json' });
    res.end(response?.body);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
  return { calls, options: { instanceId: 'search', apiUrl: `http://127.0.0.1:${address.port}` } };
}

it('uses hosted search by default and keeps asking after a keyword response', async () => {
  const { calls, options } = await serve(
    { status: 200, body: JSON.stringify({ result: { mode: 'keyword', reason: 'indexing', hits: [] } }) },
    { status: 200, body: JSON.stringify({ result: { mode: 'hybrid', hits } }) },
  );
  const client = new PlatformKnowledge({ ...options, accessToken: 'host' });
  await expect(client.searchPages(input)).resolves.toEqual([]);
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  expect(calls.map(call => call.path)).toEqual(Array(2).fill('/v1/knowledge/search/operations/searchPagesHybrid'));
});

it('remembers an unknown operation only on the calling client and retains scope restrictions', async () => {
  const legacy = { status: 200, body: JSON.stringify({ result: hits }) };
  const { calls, options } = await serve(
    { status: 404, body: JSON.stringify({ detail: 'Knowledge operation not found' }) },
    legacy,
    legacy,
    { status: 200, body: JSON.stringify({ result: { mode: 'hybrid', hits } }) },
  );
  const app = { ...options, appToken: 'mkt_test', scopes: ['visible'] };
  const client = new PlatformKnowledge(app);
  const later = { ...input, query: 'returns' };
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  await expect(client.searchPages(later)).resolves.toEqual(hits);
  await expect(new PlatformKnowledge(app).searchPages(input)).resolves.toEqual(hits);
  const path = '/v1/knowledge/search/app/operations/scoped.searchPages';
  const body = { input: { scopes: app.scopes, input } };
  expect(calls).toEqual([
    { path: `${path}Hybrid`, body },
    { path, body },
    { path, body: { input: { scopes: app.scopes, input: later } } },
    { path: `${path}Hybrid`, body },
  ]);
});

it('tries hosted search again after five minutes so existing clients pick up upgraded services', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const unknown = { status: 404, body: JSON.stringify({ detail: 'Knowledge operation not found' }) };
  const legacy = { status: 200, body: JSON.stringify({ result: hits }) };
  const hybrid = { status: 200, body: JSON.stringify({ result: { mode: 'hybrid', hits } }) };
  const { calls, options } = await serve(unknown, legacy, legacy, unknown, legacy, legacy, hybrid, hybrid);
  const client = new PlatformKnowledge({ ...options, accessToken: 'host' });
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  vi.advanceTimersByTime(299_000);
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  vi.advanceTimersByTime(2_000);
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  vi.advanceTimersByTime(301_000);
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  vi.advanceTimersByTime(600_000);
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  const path = '/v1/knowledge/search/operations/searchPages';
  expect(calls.map(call => call.path)).toEqual([
    `${path}Hybrid`,
    path,
    path,
    `${path}Hybrid`,
    path,
    path,
    `${path}Hybrid`,
    `${path}Hybrid`,
  ]);
});

it.each(['null', 'not JSON', '{"result":[]}'])('rejects malformed search success without retrying: %s', async body => {
  const { calls, options } = await serve({ status: 200, body });
  await expect(new PlatformKnowledge({ ...options, accessToken: 'host' }).searchPages(input)).rejects.toBeInstanceOf(
    KnowledgeUnsupportedCapabilityError,
  );
  expect(calls).toHaveLength(1);
});

const writeDenial = 'Missing permission: knowledge:write';
it('remembers legacy services that classify unknown searches as writes for read-only credentials', async () => {
  const legacy = { status: 200, body: JSON.stringify({ result: hits }) };
  const { calls, options } = await serve(
    { status: 403, body: JSON.stringify({ detail: writeDenial }) },
    legacy,
    legacy,
  );
  const client = new PlatformKnowledge({ ...options, accessToken: 'reader' });
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  await expect(client.searchPages(input)).resolves.toEqual(hits);
  const path = '/v1/knowledge/search/operations/searchPages';
  expect(calls.map(call => call.path)).toEqual([`${path}Hybrid`, path, path]);
});

it.each([
  [403, 'Missing permission: org:read'],
  [401, writeDenial],
  [403, 'Instance unavailable'],
  [404, 'Instance unavailable'],
  [500, 'Instance unavailable'],
] as const)('propagates HTTP %i %s without changing routes', async (status, message) => {
  const { calls, options } = await serve({ status, body: JSON.stringify({ detail: message }) });
  await expect(new PlatformKnowledge({ ...options, accessToken: 'host' }).searchPages(input)).rejects.toMatchObject({
    status,
    message,
  });
  expect(calls.map(call => call.path)).toEqual(['/v1/knowledge/search/operations/searchPagesHybrid']);
});

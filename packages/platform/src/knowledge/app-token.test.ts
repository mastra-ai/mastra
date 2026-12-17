import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformKnowledge, encodeKnowledgeTransport } from './index';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const options = { instanceId: 'scope-test', appToken: 'mkt_synthetic', apiUrl: 'http://localhost' };
it('sends app-token calls only through the scoped endpoint and refuses raw storage', async () => {
  vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', 'owner');
  const send = vi.fn(async () => new Response(encodeKnowledgeTransport({ result: [] })));
  vi.stubGlobal('fetch', send);
  const k = new PlatformKnowledge(options);
  await expect(k.getStorage()).rejects.toBeInstanceOf(KnowledgeUnsupportedCapabilityError);
  await expect(k.searchPages({ query: 'acts', read: 'all' })).resolves.toEqual([]);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    'http://localhost/v1/knowledge/scope-test/app/operations/searchPages',
    expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer mkt_synthetic' }) }),
  );
});
it('never downgrades an explicit missing app token to an owner credential', () => {
  vi.stubEnv('MASTRA_PLATFORM_SECRET_KEY', 'owner');
  expect(() => new PlatformKnowledge({ ...options, appToken: undefined })).toThrow(/appToken/);
  expect(() => new PlatformKnowledge({ ...options, accessToken: 'owner' })).toThrow(/appToken/);
});

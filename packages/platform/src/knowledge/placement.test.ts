import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformKnowledge } from './index';

afterEach(() => vi.unstubAllGlobals());
const scope = { address: 'org:one', declaration: 'org:$id', name: 'One', provenance: { author: 'host' } };
const storage = () => new PlatformKnowledge({ instanceId: 'test', accessToken: 'test' }).getStorage();

it.each([null, 'parent'])('preserves expected parent %s on guarded placement', async expectedParentId => {
  const send = vi.fn().mockResolvedValue(Response.json({ result: { scope: { id: 'one' } } }));
  vi.stubGlobal('fetch', send);
  const store = await storage();
  expect(store.getCapabilities().supportsExpectedParent).toBe(true);
  await store.materializeScope({ ...scope, expectedParentId });
  expect(send).toHaveBeenCalledWith(
    expect.stringMatching(/\/materializeScopeWithExpectedParent$/),
    expect.objectContaining({ body: JSON.stringify({ input: { ...scope, expectedParentId } }) }),
  );
});
it('never retries placement without a parent check on older services', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ detail: 'Knowledge operation not found' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ result: { scope: { id: 'one' } } }));
  vi.stubGlobal('fetch', send);
  const store = await storage();
  for (let i = 0; i < 2; i++)
    await expect(store.materializeScope({ ...scope, expectedParentId: null })).rejects.toThrow(
      KnowledgeUnsupportedCapabilityError,
    );
  expect(store.getCapabilities().supportsExpectedParent).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  await store.materializeScope(scope);
  expect(send.mock.lastCall?.[0]).toMatch(/\/materializeScope$/);
});

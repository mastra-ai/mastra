import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformKnowledge } from './index';

afterEach(() => vi.unstubAllGlobals());
const storage = () => new PlatformKnowledge({ instanceId: 'test', accessToken: 'test' }).getStorage();

it('forwards dated, oldest-first activity and the continuation position', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({ result: { events: [] } }));
  vi.stubGlobal('fetch', send);
  const store = await storage();
  expect(store.getCapabilities()).toMatchObject({ supportsActivityDateRange: true, supportsActivityAscending: true });
  const since = new Date('2026-01-01');
  await store.listPageActivity({ read: 'all', since, order: 'asc', after: 'position' });
  expect(send).toHaveBeenCalledWith(
    expect.stringMatching(/\/listPageActivityRange$/),
    expect.objectContaining({
      body: JSON.stringify({
        input: { read: 'all', since: { __knowledgeDate: since.toISOString() }, order: 'asc', after: 'position' },
      }),
    }),
  );
});
it('refuses unsupported ranges without retrying a broader query', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ detail: 'Knowledge operation not found' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ result: { events: [] } }));
  vi.stubGlobal('fetch', send);
  const store = await storage();
  for (let i = 0; i < 2; i++)
    await expect(store.listPageActivity({ read: 'all', until: new Date() })).rejects.toThrow(
      KnowledgeUnsupportedCapabilityError,
    );
  expect(store.getCapabilities()).toMatchObject({ supportsActivityDateRange: false, supportsActivityAscending: false });
  expect(send).toHaveBeenCalledTimes(1);
  await store.listPageActivity({ read: 'all' });
  expect(send.mock.lastCall?.[0]).toMatch(/\/listPageActivity$/);
});

it('rejects folderId rather than letting a service ignore it', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  const store = await storage();
  expect(store.getCapabilities().supportsActivityFolder).not.toBe(true);
  await expect(store.listPageActivity({ read: 'all', order: 'asc', folderId: 'folder' })).rejects.toBeInstanceOf(
    KnowledgeUnsupportedCapabilityError,
  );
  expect(send).not.toHaveBeenCalled();
});

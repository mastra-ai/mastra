import { createSampleMessageV2 } from '@internal/storage-test-utils';
import { beforeAll, describe, expect, it } from 'vitest';
import type { MySQLStore } from '../../index';
import { useStoreDatabase } from '../../test-utils';

describe('MySQL thread updatedAt', async () => {
  const { open } = await useStoreDatabase('thread_updated_at');
  const store: MySQLStore = open('thread-updated-at');

  beforeAll(() => store.init());

  it('keeps a thread at the top of the list when older messages are imported into it', async () => {
    const memory = (await store.getStore('memory'))!;
    const resourceId = 'user-1';
    const yesterday = new Date(Date.now() - 86_400_000);
    for (const id of ['active', 'other']) {
      await memory.saveThread({
        thread: { id, resourceId, title: id, metadata: {}, createdAt: yesterday, updatedAt: yesterday },
      });
    }
    const { updatedAt: renamedAt } = await memory.updateThread({ id: 'active', title: 'Renamed' });

    const lastYear = new Date(Date.now() - 365 * 86_400_000);
    await memory.saveMessages({
      messages: [createSampleMessageV2({ threadId: 'active', resourceId, createdAt: lastYear })],
    });

    const { threads } = await memory.listThreads({
      filter: { resourceId },
      orderBy: { field: 'updatedAt', direction: 'DESC' },
    });
    expect(threads.map(thread => thread.id)).toEqual(['active', 'other']);
    expect(threads[0]!.updatedAt.getTime()).toBeGreaterThanOrEqual(renamedAt.getTime());
  });
});

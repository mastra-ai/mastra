import type { MastraStorage, MemoryStorage } from '@mastra/core/storage';
import { beforeAll } from 'vitest';
import type { TestCapabilities } from '../../factory';
import { createMessagesBulkDeleteTest } from './messages-bulk-delete';
import { createMessagesListTest } from './messages-list';
import { createListMessagesTest } from './messages-paginated';
import { createMessagesResaveTest } from './messages-resave';
import { createMessagesUpdateTest } from './messages-update';
import { createObservationalMemoryTest } from './observational-memory';
import { createPendingSignalsTest } from './pending-signals';
import { createResourcesTest } from './resources';
import { createThreadMetadataTest } from './thread-metadata';
import { createThreadOwnershipTest } from './thread-ownership';
import { createThreadsTest } from './threads';
import { createWorkingMemoryMergeTest } from './working-memory-merge';

export function createMemoryTest({
  storage,
  peerStorage,
  capabilities,
}: {
  storage: MastraStorage;
  peerStorage?: MastraStorage;
  capabilities?: TestCapabilities;
}) {
  let memoryStorage: MemoryStorage;

  beforeAll(async () => {
    const store = await storage.getStore('memory');
    if (!store) {
      throw new Error('Memory storage not found');
    }
    memoryStorage = store;
    await peerStorage?.init();

    const start = Date.now();
    console.log('Clearing memory domain data before tests');
    await memoryStorage.dangerouslyClearAll();
    const end = Date.now();
    console.log(`Memory domain cleared in ${end - start}ms`);
  });

  createThreadsTest({ storage });

  createThreadOwnershipTest({ storage, peerStorage, capabilities });

  createThreadMetadataTest({ storage, peerStorage, capabilities });

  createMessagesListTest({ storage });

  createListMessagesTest({ storage });

  createMessagesUpdateTest({ storage });

  createMessagesResaveTest({ storage, capabilities });

  createMessagesBulkDeleteTest({ storage });

  createResourcesTest({ storage, peerStorage, capabilities });

  createWorkingMemoryMergeTest({ storage, peerStorage, capabilities });

  createObservationalMemoryTest({ storage });

  createPendingSignalsTest({ storage, peerStorage, capabilities });
}

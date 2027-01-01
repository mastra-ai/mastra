import { createTestSuite } from '@internal/storage-test-utils';
import { vi } from 'vitest';
import { ValkeyStore } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

createTestSuite(
  new ValkeyStore({ id: 'valkey-test-store', host: 'localhost', port: 6382, password: 'valkey_password' }),
  {
    workflowResultsNoopWhenRunMissing: false,
    // Core's default moves a thread through `saveThread`, then its messages.
    threadOwnerCheck: false,
    atomicThreadMove: false,
    // Reads a row, changes it and writes it back, without a lock.
    atomicThreadUpdates: false,
    atomicResourceUpdates: false,
    // Replaces a stored message without reading it.
    savedMessagesKeepCreatedAt: false,
  },
);

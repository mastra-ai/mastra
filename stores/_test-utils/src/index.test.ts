import { InMemoryDB, InMemoryMemory, MastraCompositeStore, MockStore } from '@mastra/core/storage';
import type { ObservabilityStorage } from '@mastra/core/storage';
import { describe, expect, it } from 'vitest';
import { createMastraStorageCompositionTests } from './composite-tests';
import {
  createKnowledgeImporterHostTests,
  createKnowledgeHostedImporterHostTests,
  createKnowledgeImporterReadbackTests,
  createKnowledgeImportersStorageTests,
  createKnowledgePageStoreTests,
  createKnowledgeSequenceTests,
  createKnowledgeUnicodeCaseSearchTests,
} from './domains/knowledge';
import { createSignalAdmissionTest } from './domains/memory/signal-admission';
import { createObservabilityVNextTests } from './domains/observability-vnext';
import { createTestSuite } from './factory';

// Test InMemoryStore (MockStore)
// It moves a thread through `saveThread`, core's default, so `saveThread` can't refuse another owner.
createTestSuite(new MockStore(), { scopedTraceDeletion: true, threadOwnerCheck: false });

describe('Pending agent signals on InMemoryStore', () => {
  it('are supported and not shared across processes', async () => {
    const memory = await new MockStore().getStore('memory');
    expect(memory?.supportsPendingSignals).toBe(true);
    expect(memory?.pendingSignalsSharedAcrossProcesses).toBe(false);
  });
});

// The rows live in one process, so the peer is the same store.
describe('Signal run admission on the in-memory memory store', () => {
  const db = new InMemoryDB();
  const storage = new MastraCompositeStore({
    id: 'in-memory-admission',
    domains: { memory: new InMemoryMemory({ db }) },
  });
  createSignalAdmissionTest({
    storage,
    peerStorage: storage,
    inspect: {
      async signalRows(threadId) {
        const rows: Record<string, string> = {};
        for (const row of db.messages.values()) {
          if (row.thread_id.startsWith('mastra-queue:') && row.thread_id.endsWith(`:${threadId}`)) {
            rows[row.id] = row.thread_id.replace(threadId, 'T');
          }
        }
        return rows;
      },
      async fenceGeneration(runId) {
        return db.runFences.get(runId)?.generation;
      },
    },
  });
});

// Test MastraStorage composition with InMemoryStore backing
createMastraStorageCompositionTests();

// Test the shared observability vNext suite against the in-memory adapter.
// Each test gets a fresh store so delta cursors / feature-flag state don't
// leak between tests.
createObservabilityVNextTests({
  capabilities: {
    label: 'InMemoryStore',
    preferredStrategy: 'batch-with-updates',
  },
  getStorage: async () => {
    const store = new MockStore();
    return (await store.getStore('observability')) as ObservabilityStorage;
  },
});

// The shared Knowledge schema-4 page-store contract against the in-memory reference store.
createKnowledgePageStoreTests(async () => (await new MockStore().getStore('knowledge'))!);
createKnowledgeUnicodeCaseSearchTests(async () => (await new MockStore().getStore('knowledge'))!);

// The sequence item contract (r437) against the in-memory reference store.
createKnowledgeSequenceTests(async () => (await new MockStore().getStore('knowledge'))!);

// The shared importer bookkeeping contract (r347 O2) against the in-memory reference store. One
// process, so the reader is the same store and transactions are serialized.
createKnowledgeImportersStorageTests(async () => {
  const store = (await new MockStore().getStore('knowledge'))!;
  return { store, reader: store, concurrentTransactions: false, cleanup: async () => {} };
});

// The local importer host (r347 O3) through Knowledge, on a fresh in-memory store per test.
createKnowledgeImporterHostTests(async () => ({ storage: new MockStore(), cleanup: async () => {} }));
createKnowledgeHostedImporterHostTests(async () => ({ storage: new MockStore(), cleanup: async () => {} }));
createKnowledgeImporterReadbackTests(async () => ({ storage: new MockStore(), cleanup: async () => {} }));

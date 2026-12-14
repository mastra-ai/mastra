import { createVectorTestSuite } from '@internal/storage-test-utils';
import { Collection, MongoClient, MongoServerError, ObjectId } from 'mongodb';
import { vi, describe, it, expect, beforeAll, beforeEach, afterAll, test } from 'vitest';
import { dropCollectionWithSearchIndexes } from './__fixtures__/atlas-local';
import { MongoDBVector } from './index';
import type { MongoDBCreateIndexParams } from './index';

// Tests for GitHub issue #6563 - Configurable embedding field path
// https://github.com/mastra-ai/mastra/issues/6563
describe('MongoDBVector embedding field path configuration (#6563)', () => {
  it('should accept an optional embeddingFieldPath parameter', () => {
    // User wants to store embeddings in a nested field like text.contentEmbedding
    expect(() => {
      new MongoDBVector({
        id: 'test',
        uri: 'mongodb://localhost:27017',
        dbName: 'test_db',
        embeddingFieldPath: 'text.contentEmbedding',
      });
    }).not.toThrow();
  });

  it('should default to "embedding" when embeddingFieldPath is not provided', () => {
    const vectorDB = new MongoDBVector({
      id: 'test',
      uri: 'mongodb://localhost:27017',
      dbName: 'test_db',
    });

    // Access the private property via type assertion for testing
    // @ts-expect-error - accessing private property for test validation
    expect(vectorDB.embeddingFieldName).toBe('embedding');
  });

  it('should use custom embedding field path when provided', () => {
    const vectorDB = new MongoDBVector({
      id: 'test',
      uri: 'mongodb://localhost:27017',
      dbName: 'test_db',
      embeddingFieldPath: 'nested.embedding.vector',
    });

    // Access the private property via type assertion for testing
    // @ts-expect-error - accessing private property for test validation
    expect(vectorDB.embeddingFieldName).toBe('nested.embedding.vector');
  });
});

// Tests for GitHub issue #11697 - MongoDBVector constructor
// https://github.com/mastra-ai/mastra/issues/11697
describe('MongoDBVector constructor (#11697)', () => {
  it('should accept "uri" parameter', () => {
    expect(() => {
      new MongoDBVector({
        id: 'test',
        uri: 'mongodb://localhost:27017',
        dbName: 'test_db',
      });
    }).not.toThrow();
  });

  it('should work with MongoDB Atlas connection strings', () => {
    expect(() => {
      new MongoDBVector({
        id: 'test',
        uri: 'mongodb+srv://user:pass@cluster.mongodb.net',
        dbName: 'test_db',
      });
    }).not.toThrow();
  });

  it('should throw clear error when uri is not provided', () => {
    expect(() => {
      new MongoDBVector({
        id: 'test',
        dbName: 'test_db',
      } as any);
    }).toThrow(/uri|connection/i);
  });
});

// Give tests enough time to complete database operations
vi.setConfig({ testTimeout: 300000, hookTimeout: 300000 });

// Concrete MongoDB configuration values – adjust these for your environment
const uri =
  'mongodb://mongodb:mongodb@localhost:27018/?authSource=admin&directConnection=true&serverSelectionTimeoutMS=2000';
const dbName = 'vector_db';

// Track whether Atlas Search readiness has been verified (shared across suites)
let atlasSearchReady = false;
// Set once the warm-up timed out, so every later suite fails at once instead of waiting again.
let atlasSearchFailure: Error | undefined;

async function waitForAtlasSearchReady(
  vectorDB: MongoDBVector,
  indexName: string = 'dummy_vector_index',
  dimension: number = 1,
  metric: 'cosine' | 'euclidean' | 'dotproduct' = 'cosine',
  timeout: number = 300000,
  interval: number = 1000,
) {
  if (atlasSearchReady) return;
  if (atlasSearchFailure) throw atlasSearchFailure;
  const start = Date.now();
  let lastError: any = null;
  let attempt = 0;
  while (Date.now() - start < timeout) {
    attempt++;
    try {
      await vectorDB.createIndex({ indexName, dimension, metric });
      // If it succeeds, we're ready
      console.log(`[waitForAtlasSearchReady] Atlas Search is ready! (attempt ${attempt})`);
      atlasSearchReady = true;
      return;
    } catch (e: any) {
      lastError = e;
      console.log(`[waitForAtlasSearchReady] Not ready yet (attempt ${attempt}): ${e.message}`);
      await new Promise(res => setTimeout(res, interval));
    }
  }
  atlasSearchFailure = new Error(
    'Atlas Search did not become ready in time. Last error: ' + (lastError ? lastError.message : 'unknown'),
  );
  throw atlasSearchFailure;
}

// deleteIndex and createSearchIndex read the durable registry, not the in-process cache.
const stubRegistered = (v: MongoDBVector, entries: Record<string, object>) =>
  vi
    .spyOn(v as any, 'readRegistryEntry')
    .mockImplementation(async (name: any) => (entries[name] ? { _id: name, indexName: name, ...entries[name] } : null));

// What a mocked P0 registry write returns: its pin, and the pre-image of the entry it updated.
const P0 = { pin: { generation: 'g0', claimToken: 'c0', rev: 1 }, before: { _id: 'x', generation: 'g0', rev: 0 } };
// What a mocked P0 `findOneAndUpdate` (pre-image with result metadata) returns.
const P0_RAW = { value: { generation: 'g0', rev: 0 }, lastErrorObject: { updatedExisting: true } };

// Mocked collections that hold no Atlas Search indexes yet.
const noSearchIndexes = () => ({ toArray: async () => [] });
// Mocked collections that list one live search index, `existing`.
const listing = (existing: string) => (name: string) => ({
  toArray: async () => (name === existing ? [{ name, id: '0'.repeat(23) + 'f', status: 'READY' }] : []),
});

// Mocked db: the target collection exists, the call's own registration is live, no other one is being deleted,
// and every registry write matches.
/** The literal values a pipeline (or classic `$set`) update writes. */
const literalsOf = (update: any): Record<string, unknown> =>
  Array.isArray(update)
    ? Object.fromEntries(
        Object.entries(update[0].$set as Record<string, any>)
          .filter(([, v]) => v && typeof v === 'object' && '$literal' in v)
          .map(([k, v]) => [k, v.$literal]),
      )
    : update.$set;

/**
 * A mocked provisioning journal, where every write succeeds and nothing is left to reconcile, and a
 * P7 transaction that runs its callback directly, since there is no server.
 */
const stubJournal = (v: MongoDBVector) => {
  vi.spyOn(v as any, 'inTransaction').mockImplementation((fn: any) => fn(undefined));
  return {
    createIndexes: async () => [],
    find: () => ({ limit: () => ({ toArray: async () => [] }), toArray: async () => [] }),
    // No orphan cleanup pending (the P3 handshake's M8 check).
    findOne: async () => null,
    updateOne: async () => ({ matchedCount: 1 }),
    // The fence (P3b) returns the fenced doc.
    findOneAndUpdate: async ({ _id }: { _id: string }) => ({ _id, creatingAt: new Date() }),
    findOneAndDelete: async () => null,
    deleteOne: async () => ({ deletedCount: 1 }),
  };
};

const stubDb = (v: MongoDBVector) => {
  // The pre-provision check reads the call's own entry back and expects the targets it is about
  // to provision, so the fake registry returns the cached target plus the fields last written.
  const written: Record<string, unknown> = {};
  const journal = stubJournal(v);
  (v as any).db = {
    listCollections: () => ({ hasNext: async () => true }),
    // The primary's clock, read before each create.
    admin: () => ({ command: async () => ({ localTime: new Date() }) }),
    // Search-index commands go through db.command; a create answers like Atlas, with ids.
    command: vi.fn(async (cmd: any) =>
      'createSearchIndexes' in cmd
        ? {
            ok: 1,
            // Fresh ObjectIds: an id older than the create is classified foreign by its timestamp.
            indexesCreated: cmd.indexes.map((i: any) => ({ id: new ObjectId().toHexString(), name: i.name })),
          }
        : { ok: 1 },
    ),
    collection: (name: string) =>
      name === '__mastra_vector_ops__'
        ? journal
        : {
            findOne: async ({ _id }: { _id: string }) => ({
              _id,
              ...(v as any).indexTargets.get(_id),
              ...written,
              generation: 'g0',
            }),
            find: () => ({ toArray: async () => [] }),
            // Pipeline updates wrap written values in $literal; anything else is an expression.
            updateOne: async (_filter: unknown, update: any) => {
              Object.assign(written, literalsOf(update));
              return { matchedCount: 1 };
            },
            findOneAndUpdate: async ({ _id }: { _id: string }, update: any) => {
              Object.assign(written, literalsOf(update));
              return { ...P0_RAW, value: { _id, ...P0_RAW.value } };
            },
          },
  };
};

/** The command mock installed by {@link stubDb}. */
const commandOf = (v: MongoDBVector): ReturnType<typeof vi.fn> => (v as any).db.command;

/** Index descriptions the store sent in `createSearchIndexes` commands, in order. */
const createdIndexes = (v: MongoDBVector): any[] =>
  commandOf(v)
    .mock.calls.filter(([cmd]: any[]) => 'createSearchIndexes' in cmd)
    .map(([cmd]: any[]) => cmd.indexes[0]);

// Helper function to wait for a condition with timeout
async function waitForCondition(
  condition: () => Promise<boolean>,
  timeout: number = 10000,
  interval: number = 500,
): Promise<boolean> {
  const startTime = Date.now();
  while (Date.now() - startTime < timeout) {
    if (await condition()) return true;
    await new Promise(resolve => setTimeout(resolve, interval));
  }
  return false;
}

// Poll until upserted/updated data is visible to vector search queries
async function waitForSync(
  vectorDB: MongoDBVector,
  indexName: string,
  check: () => Promise<boolean>,
  timeout: number = 10000,
  interval: number = 200,
): Promise<void> {
  const ok = await waitForCondition(check, timeout, interval);
  if (!ok) throw new Error(`waitForSync timed out for index "${indexName}"`);
}

// Create index and wait until the search index (named `${indexName}_vector_index`) is READY
async function createIndexAndWait(
  vectorDB: MongoDBVector,
  params: MongoDBCreateIndexParams,
  readyTimeoutMs: number = 60000,
) {
  const { indexName } = params;
  await vectorDB.createIndex(params);
  await vectorDB.waitForIndexReady({ indexName, timeoutMs: readyTimeoutMs, checkIntervalMs: 500 });
  const created = await waitForCondition(
    async () => {
      const cols = await vectorDB.listIndexes();
      return cols.includes(indexName);
    },
    30000,
    500,
  );
  if (!created) throw new Error('Timed out waiting for collection to be created');
}

// Delete index (collection) and wait until it is removed
async function deleteIndexAndWait(vectorDB: MongoDBVector, indexName: string) {
  try {
    await vectorDB.deleteIndex({ indexName });
    const deleted = await waitForCondition(
      async () => {
        const cols = await vectorDB.listIndexes();
        return !cols.includes(indexName);
      },
      30000,
      500,
    );
    if (!deleted) throw new Error('Timed out waiting for collection to be deleted');
  } catch (error) {
    console.error(`Error deleting index ${indexName}:`, error);
  }
}

describe('MongoDBVector Integration Tests', () => {
  let vectorDB: MongoDBVector;
  const testIndexName = 'my_vectors';
  const testIndexName2 = 'my_vectors_2';
  const emptyIndexName = 'empty-index';

  beforeAll(async () => {
    vectorDB = new MongoDBVector({ uri, dbName, id: 'mongodb-test' });
    await vectorDB.connect();

    // Wait for Atlas Search to be ready
    await waitForAtlasSearchReady(vectorDB);

    // Cleanup any existing collections
    try {
      // deleteIndex refuses unregistered/unowned names, so leftovers from aborted runs are dropped with the raw driver.
      // Scoped to this suite's own names: other test files share this database and run in parallel.
      const own = [testIndexName, testIndexName2, emptyIndexName, 'dummy_vector_index'];
      const raw = new MongoClient(uri);
      try {
        const rawDb = raw.db(dbName);
        for (const name of own) await dropCollectionWithSearchIndexes(rawDb, name).catch(() => {});
        await rawDb.collection('__mastra_vector_indexes__').deleteMany({ _id: { $in: own } as any });
      } finally {
        await raw.close();
      }
    } catch (error) {
      console.error('Failed to delete test collections:', error);
      throw error;
    }

    await Promise.all([
      createIndexAndWait(vectorDB, { indexName: testIndexName, dimension: 4, metric: 'cosine' }),
      createIndexAndWait(vectorDB, { indexName: testIndexName2, dimension: 4, metric: 'cosine' }),
      createIndexAndWait(vectorDB, { indexName: emptyIndexName, dimension: 4, metric: 'cosine' }),
    ]);
  }, 500000);

  afterAll(async () => {
    try {
      await vectorDB.deleteIndex({ indexName: testIndexName });
    } catch (error) {
      console.error('Failed to delete test collection:', error);
    }
    try {
      await vectorDB.deleteIndex({ indexName: testIndexName2 });
    } catch (error) {
      console.error('Failed to delete test collection:', error);
    }
    try {
      await vectorDB.deleteIndex({ indexName: emptyIndexName });
    } catch (error) {
      console.error('Failed to delete test collection:', error);
    }
    await vectorDB.disconnect();
  });

  describe('Metadata Field Filtering Bug Reproduction', () => {
    const bugTestIndexName = 'metadata_filter_bug_test_' + Date.now();

    beforeAll(async () => {
      // Create index for bug reproduction
      await createIndexAndWait(vectorDB, { indexName: bugTestIndexName, dimension: 4, metric: 'cosine' });

      // Insert vectors with thread_id and resource_id in metadata
      // Simulating what the Memory system does
      const vectors = [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, 0],
        [0, 0, 0, 1],
      ];

      const metadata = [
        { thread_id: 'thread-123', resource_id: 'resource-123', message: 'first' },
        { thread_id: 'thread-123', resource_id: 'resource-123', message: 'second' },
        { thread_id: 'thread-456', resource_id: 'resource-456', message: 'third' },
        { thread_id: 'thread-456', resource_id: 'resource-456', message: 'fourth' },
      ];

      await vectorDB.upsert({
        indexName: bugTestIndexName,
        vectors,
        metadata,
      });

      // Wait for indexing
      await waitForSync(vectorDB, bugTestIndexName, async () => {
        const r = await vectorDB.query({ indexName: bugTestIndexName, queryVector: [0.5, 0.5, 0.5, 0.5], topK: 10 });
        return r.length === 4;
      });
    });

    afterAll(async () => {
      await deleteIndexAndWait(vectorDB, bugTestIndexName);
    });

    test('filtering by thread_id WITHOUT metadata prefix works correctly', async () => {
      const results = await vectorDB.query({
        indexName: bugTestIndexName,
        queryVector: [1, 0, 0, 0],
        topK: 10,
        filter: { thread_id: 'thread-123' }, // Now correctly filters by thread_id
      });

      // Verify the fix works - should return only documents from thread-123
      expect(results).toHaveLength(2);
      expect(results.every(r => r.metadata?.thread_id === 'thread-123')).toBe(true);

      // Should NOT contain documents from other threads
      const threadIds = results.map(r => r.metadata?.thread_id);
      expect(threadIds).not.toContain('thread-456');
    });

    test('filtering by resource_id WITHOUT metadata prefix works correctly', async () => {
      const results = await vectorDB.query({
        indexName: bugTestIndexName,
        queryVector: [0, 1, 0, 0],
        topK: 10,
        filter: { resource_id: 'resource-123' }, // Now correctly filters by resource_id
      });

      // Verify the fix works - should return only documents from resource-123
      expect(results).toHaveLength(2);
      expect(results.every(r => r.metadata?.resource_id === 'resource-123')).toBe(true);

      // Should NOT contain documents from other resources
      const resourceIds = results.map(r => r.metadata?.resource_id);
      expect(resourceIds).not.toContain('resource-456');
    });

    test('filtering WITH metadata. prefix works correctly (workaround)', async () => {
      // This is the workaround - using metadata.thread_id
      const results = await vectorDB.query({
        indexName: bugTestIndexName,
        queryVector: [1, 0, 0, 0],
        topK: 10,
        filter: { 'metadata.thread_id': 'thread-123' },
      });

      // This works correctly
      expect(results).toHaveLength(2);
      expect(results[0]?.metadata?.thread_id).toBe('thread-123');
      expect(results[1]?.metadata?.thread_id).toBe('thread-123');
    });

    test('semantic search without filter returns all vectors (shows data exists)', async () => {
      // Verify that the data exists and can be retrieved without filters
      const results = await vectorDB.query({
        indexName: bugTestIndexName,
        queryVector: [0.5, 0.5, 0.5, 0.5],
        topK: 10,
      });

      // Should return all 4 vectors
      expect(results).toHaveLength(4);

      // Verify metadata is stored correctly
      const threadIds = results.map(r => r.metadata?.thread_id);
      expect(threadIds).toContain('thread-123');
      expect(threadIds).toContain('thread-456');
    });
  });

  // ─── Hardening: NODE-7556 ───────────────────────────────────────────────────
  describe('Hardening: NODE-7556', () => {
    test('F2: updateVector with a vector must not throw when collectionForValidation was never set', async () => {
      const indexName = `f2-npe-${Date.now()}`;

      // Create the index and upsert a document via the shared vectorDB instance.
      // createIndex writes the sentinel (__index_metadata__); upsert writes the doc.
      await createIndexAndWait(vectorDB, { indexName, dimension: 4, metric: 'cosine' });
      await vectorDB.upsert({ indexName, vectors: [[1, 0, 0, 0]], ids: ['f2-doc'] });

      // Reproduce the edge case where the Atlas Search index has been modified outside
      // Mastra (e.g. via the Atlas UI or mongosh) but the __index_metadata__ document
      // was not updated alongside it — or was dropped entirely during that operation.
      const rawClient = new MongoClient(uri);
      await rawClient.connect();
      try {
        await rawClient
          .db(dbName)
          .collection(indexName)
          .deleteOne({ _id: '__index_metadata__' as any });
      } finally {
        await rawClient.close();
      }

      // Fresh instance — collectionForValidation is null (upsert was never called on it).
      // describeIndex now returns dimension=0 (no sentinel) → validateVectorDimensions
      // calls setIndexDimension → this.collectionForValidation! is null → TypeError.
      const vectorDB2 = new MongoDBVector({ uri, dbName, id: 'f2-fresh' });
      await vectorDB2.connect();
      try {
        // Currently throws: TypeError: Cannot read properties of null (reading 'updateOne')
        // After fix: resolves without error
        await expect(
          vectorDB2.updateVector({ indexName, id: 'f2-doc', update: { vector: [0.5, 0.5, 0.5, 0.5] } }),
        ).resolves.not.toThrow();
      } finally {
        await vectorDB2.disconnect();
        await deleteIndexAndWait(vectorDB, indexName);
      }
    });

    test.todo(
      'F1: concurrent upserts to the same index must not write dimension metadata to the wrong collection ' +
        '(non-deterministic timing: requires a controlled async yield between upsert calls)',
    );

    test.todo(
      'F6: query with a pre-filter matching >370 000 documents must not hit the 16 MB BSON limit ' +
        '(requires seeding ~400 000 documents — impractical in CI; fix is to pass combinedFilter directly to $vectorSearch)',
    );

    test.todo(
      'F12: upsert immediately after createIndex must not fail with index-not-ready ' +
        '(non-deterministic in atlas-local where indexes become READY within milliseconds; ' +
        'fix: callers must call waitForIndexReady after createIndex before querying — ' +
        'see createIndex JSDoc and the createIndexAndWait helper in this test file)',
    );

    test.todo(
      'F15: getCollection with throwIfNotExists=true must throw after the collection is dropped externally ' +
        '(failure mode is a wrong error message not silence, making a clear red/green assertion impractical; ' +
        'fix: phantom handles are no longer cached when collectionExists=false)',
    );
  });
  // ─────────────────────────────────────────────────────────────────────────────
});

// Shared vector store test suite
const mongodbVector = new MongoDBVector({ uri, dbName, id: 'mongodb-shared-test' });

createVectorTestSuite({
  vector: mongodbVector,
  connect: async () => {
    await mongodbVector.connect();
    await waitForAtlasSearchReady(mongodbVector);
  },
  disconnect: async () => {
    await mongodbVector.disconnect();
  },
  createIndex: async (indexName, options) => {
    await createIndexAndWait(mongodbVector, { indexName, dimension: 1536, metric: options?.metric ?? 'cosine' });
  },
  deleteIndex: async (indexName: string) => {
    await deleteIndexAndWait(mongodbVector, indexName);
  },
  waitForIndexing: async (indexName: string) => {
    // Poll until mongot's $vectorSearch result count matches countDocuments (immediate).
    // Uses a large topK and exact-match check so this works for upserts and deletes:
    //   - Upsert (count goes up):  stale mongot returns fewer  → keeps polling
    //   - Delete (count goes down): stale mongot returns more   → keeps polling
    // For updates (count unchanged), count matches on the first poll so we can't
    // detect the change. A minimum sleep of 1000ms covers this case — mongot on
    // atlas-local CI typically indexes within 200-500ms, so 1000ms is a 2-5× buffer.
    // This is still half the original 2000ms fixed sleep.
    const interval = 200;
    const timeout = 10000;
    const largeTopK = 10000;
    const minSleep = 1000;
    const start = Date.now();
    let firstPoll = true;
    while (Date.now() - start < timeout) {
      try {
        const stats = await mongodbVector.describeIndex({ indexName });
        const docCount = stats?.count ?? 0;
        if (docCount === 0) {
          await mongodbVector.query({ indexName, queryVector: new Array(1536).fill(0.1), topK: 1 });
          return;
        }
        const results = await mongodbVector.query({
          indexName,
          queryVector: new Array(1536).fill(0.1),
          topK: largeTopK,
        });
        if (results.length === docCount) {
          if (firstPoll) {
            // Count matched immediately — likely an update (count didn't change).
            // Sleep to give mongot time to re-index the updated data.
            await new Promise(resolve => setTimeout(resolve, minSleep));
          }
          return;
        }
      } catch {
        // Index not queryable yet — keep polling.
      }
      firstPoll = false;
      await new Promise(resolve => setTimeout(resolve, interval));
    }
    // Timeout — don't throw. Let the test assertion surface the real failure.
  },
  supportsContains: false,
  // MongoDB limitations:
  // - $not at top level doesn't work (MongoDB requires $not inside a field filter)
  // - Empty logical operator arrays ($and: [], $or: [], $nor: []) are rejected
  // - Malformed operator syntax returns empty array instead of throwing
  supportsNotOperator: false,
  supportsEmptyLogicalOperators: false,
  supportsStrictOperatorValidation: false,
});

// Tests for GitHub issue #18587 - filterFields index-level filter hints
// https://github.com/mastra-ai/mastra/issues/18587
// These run without a live MongoDB by mocking the collection handle, mirroring
// the constructor unit tests above.
describe('MongoDBVector filterFields (#18587)', () => {
  const makeVector = () => new MongoDBVector({ id: 'test', uri: 'mongodb://localhost:27017', dbName: 'test_db' });

  describe('createIndex', () => {
    const stubCreateIndex = (v: MongoDBVector) => {
      // Collection already exists so createIndex skips db.createCollection.
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      // createIndex now persists to the durable registry collection; stub the registry
      // helpers so these mocked, unconnected instances don't hit a real MongoDB.
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);
      return v;
    };
    const filterPathsOf = (v: MongoDBVector) =>
      createdIndexes(v)[0]
        .definition.fields.filter((f: any) => f.type === 'filter')
        .map((f: any) => f.path);

    it('registers each filterFields entry as a metadata.<field> filter field', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'idx', dimension: 4, filterFields: ['category', 'tenant_id'] });

      const filterPaths = filterPathsOf(v);
      expect(filterPaths).toEqual(['_id', 'document', 'metadata.category', 'metadata.tenant_id']);
      expect((v as any).declaredFilterPaths.get('idx')?.paths).toEqual(
        new Set(['document', 'metadata.category', 'metadata.tenant_id']),
      );
    });

    it('declares only _id and document when filterFields is omitted', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'idx', dimension: 4 });

      expect(filterPathsOf(v)).toEqual(['_id', 'document']);
      expect((v as any).declaredFilterPaths.get('idx')?.paths).toEqual(new Set(['document']));
    });

    it('still creates the full-text index when the vector index already exists, without caching paths', async () => {
      const v = makeVector();
      stubDb(v);
      // The vector index is listed before the create, so it is attached, not created.
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({
        listSearchIndexes: listing('idx_vector_index'),
      });
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);

      await v.createIndex({ indexName: 'idx', dimension: 4, filterFields: ['category'] });

      // The shared catch used to swallow IndexAlreadyExists from the first
      // call and skip the second, leaving the full-text index missing.
      expect(createdIndexes(v)).toHaveLength(1);
      expect(createdIndexes(v)[0].name).toBe('idx_search_index');
      // The existing index may declare different paths — nothing is cached.
      expect((v as any).declaredFilterPaths.has('idx')).toBe(false);
    });

    it('does NOT auto-create a full-text index for a BYO collection (opt-in) (#round3-fix3)', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      // BYO: collectionName provided. Only the vector index should be created — no companion
      // `${collection}_search_index`.
      await v.createIndex({ indexName: 'idx', dimension: 4, collectionName: 'ops_col' });

      expect(createdIndexes(v)).toHaveLength(1);
      expect(createdIndexes(v)[0].type).toBe('vectorSearch');
      // Registry entry must leave textSearchIndexName UNSET until createSearchIndex opts in.
      const writeRegistryEntry = (v as any).writeRegistryEntry as ReturnType<typeof vi.spyOn>;
      const persisted = writeRegistryEntry.mock.calls[0][1];
      expect(persisted.isByo).toBe(true);
      expect(persisted.textSearchIndexName).toBeUndefined();
    });

    it('DOES auto-create the companion full-text index for a MANAGED collection (back-compat) (#round3-fix3)', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      // Managed: no collectionName. Vector index + companion dynamic full-text index.
      await v.createIndex({ indexName: 'idx', dimension: 4 });

      expect(createdIndexes(v)).toHaveLength(2);
      expect(createdIndexes(v)[1].name).toBe('idx_search_index');
      expect(createdIndexes(v)[1].type).toBe('search');
    });

    it('throws a USER MastraError when retargeting an index to a different collection (#round3-fix4)', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);
      // An entry already exists pointing at a DIFFERENT collection.
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        _id: 'idx',
        indexName: 'idx',
        collectionName: 'old_col',
        searchIndexName: 'idx_vector_index',
        isByo: true,
      });

      // Capture the thrown error so we can assert its CLASSIFICATION survives, not just its
      // message: the catch in createIndex must re-throw the pre-classified MastraError as-is
      // rather than re-wrapping it as a generic THIRD_PARTY CREATE_INDEX/FAILED.
      let caught: any;
      try {
        await v.createIndex({ indexName: 'idx', dimension: 4, collectionName: 'new_col' });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeDefined();
      expect(caught.message).toMatch(/already registered against collection "old_col"/);
      // USER category and the CONFLICT id must be preserved for callers/telemetry.
      expect(caught.category).toBe('USER');
      expect(caught.id).toMatch(/CONFLICT/);
      expect(caught.id).not.toMatch(/FAILED/);
      // The conflicting call must not have provisioned any index.
      expect(createdIndexes(v)).toHaveLength(0);
    });

    it('allows idempotent re-createIndex against the SAME collection (#round3-fix4)', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);
      // Existing entry points at the SAME collection this call resolves to.
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        _id: 'idx',
        indexName: 'idx',
        collectionName: 'same_col',
        searchIndexName: 'idx_vector_index',
        isByo: true,
      });

      await expect(
        v.createIndex({ indexName: 'idx', dimension: 4, collectionName: 'same_col' }),
      ).resolves.toBeUndefined();
    });

    it('tolerates the full-text index already existing', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: listing('idx_search_index') });
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);

      await expect(
        v.createIndex({ indexName: 'idx', dimension: 4, filterFields: ['category'] }),
      ).resolves.toBeUndefined();

      // The vector index was created by this call, so its declaration is cached.
      expect((v as any).declaredFilterPaths.get('idx')?.paths).toEqual(new Set(['document', 'metadata.category']));
    });
  });

  describe('buildDeclaredMetadataPaths', () => {
    it('prefixes bare names, dedupes, drops blanks, and preserves an existing metadata. prefix', () => {
      const v = makeVector();
      expect(
        (v as any).buildDeclaredMetadataPaths(['category', 'category', 'metadata.tenant', '', '  spaced  ']),
      ).toEqual(['metadata.category', 'metadata.tenant', 'metadata.spaced']);
    });

    it('returns an empty array for undefined or empty input', () => {
      const v = makeVector();
      expect((v as any).buildDeclaredMetadataPaths(undefined)).toEqual([]);
      expect((v as any).buildDeclaredMetadataPaths([])).toEqual([]);
    });

    // NODE-7967: BYO documents keep their fields at the root, where document-mode filters look.
    it('declares bring-your-own names as written, including nested paths', () => {
      const v = makeVector();
      expect(
        (v as any).buildDeclaredMetadataPaths(['category', 'specs.gpu', 'metadata.category', '_id', 'document'], true),
      ).toEqual(['category', 'specs.gpu', 'metadata.category']);
    });
  });

  describe('canPushDownFilter', () => {
    const v = makeVector();
    const declared = new Set(['metadata.category', 'document']);
    const can = (f: any) => (v as any).canPushDownFilter(f, declared);

    it('allows declared fields combined with supported operators', () => {
      expect(can({ 'metadata.category': 'x' })).toBe(true);
      expect(can({ 'metadata.category': { $in: ['a', 'b'] } })).toBe(true);
      expect(can({ 'metadata.category': { $gte: 1, $lt: 10 } })).toBe(true);
      expect(can({ $and: [{ 'metadata.category': 'a' }, { document: 'd' }] })).toBe(true);
    });

    it('rejects filters that reference an undeclared field', () => {
      expect(can({ 'metadata.other': 'x' })).toBe(false);
      expect(can({ $or: [{ 'metadata.category': 'a' }, { 'metadata.other': 'b' }] })).toBe(false);
    });

    it('rejects operators that $vectorSearch.filter does not support', () => {
      expect(can({ 'metadata.category': { $regex: 'x' } })).toBe(false);
      expect(can({ 'metadata.category': { $exists: true } })).toBe(false);
      expect(can({ 'metadata.category': { $size: 2 } })).toBe(false);
    });
  });

  describe('buildProjection document-mode embedding exclusion (#round3-fix2)', () => {
    it('appends a $unset to strip the embedding from metadata in document mode by default', () => {
      const v = makeVector();
      const stages = (v as any).buildProjection('document', false, 'vectorSearchScore');
      // [ {$project: {metadata:'$$ROOT', ...}}, {$unset: 'metadata.embedding'} ]
      expect(stages).toHaveLength(2);
      expect(stages[0].$project.metadata).toBe('$$ROOT');
      expect(stages[0].$project.vector).toBeUndefined();
      expect(stages[1]).toEqual({ $unset: 'metadata.embedding' });
    });

    it('keeps the embedding in metadata AND exposes vector when includeVector is true', () => {
      const v = makeVector();
      const stages = (v as any).buildProjection('document', true, 'vectorSearchScore');
      // No $unset: embedding stays inside metadata; a top-level `vector` is also projected.
      expect(stages).toHaveLength(1);
      expect(stages[0].$project.metadata).toBe('$$ROOT');
      expect(stages[0].$project.vector).toBe('$embedding');
    });

    it('honors a dot-path embeddingFieldName in the $unset', () => {
      const v = new MongoDBVector({
        id: 'test',
        uri: 'mongodb://localhost:27017',
        dbName: 'test_db',
        embeddingFieldPath: 'text.contentEmbedding',
      });
      const stages = (v as any).buildProjection('document', false, 'vectorSearchScore');
      expect(stages[1]).toEqual({ $unset: 'metadata.text.contentEmbedding' });
    });

    it('field mode never $unsets (managed metadata subdocument has no embedding)', () => {
      const v = makeVector();
      const stages = (v as any).buildProjection('field', false, 'vectorSearchScore');
      expect(stages).toHaveLength(1);
      expect(stages[0].$project.metadata).toBe('$metadata');
      expect(stages[0].$project.document).toBe('$document');
    });
  });

  describe('getDeclaredFilterPaths', () => {
    const declaration = (extraFields: any[] = []) => ({
      fields: [
        { type: 'vector', path: 'embedding' },
        { type: 'filter', path: '_id' },
        { type: 'filter', path: 'document' },
        ...extraFields,
      ],
    });

    it('does not cache when the index definition is missing, then hydrates once it is READY', async () => {
      const v = makeVector();
      let indexes: any[] = []; // index not found yet
      const listSearchIndexes = vi.fn(() => ({ toArray: async () => indexes }));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes });

      // Miss: returns an empty set and leaves nothing cached, so a later call retries.
      expect(await (v as any).getDeclaredFilterPaths('idx')).toEqual(new Set());
      expect((v as any).declaredFilterPaths.has('idx')).toBe(false);

      // The index definition becomes available and READY.
      indexes = [
        {
          name: 'idx_vector_index',
          status: 'READY',
          latestDefinition: declaration([{ type: 'filter', path: 'metadata.category' }]),
        },
      ];

      // Now it reads the real declaration (excluding `_id`) and caches it.
      const paths = await (v as any).getDeclaredFilterPaths('idx');
      expect(paths).toEqual(new Set(['document', 'metadata.category']));
      expect((v as any).declaredFilterPaths.get('idx')?.paths).toEqual(new Set(['document', 'metadata.category']));
    });

    it('ignores a building latestDefinition until the index is READY (staged-definition race)', async () => {
      const v = makeVector();
      // An index update added metadata.category to the *requested* definition,
      // but the rebuild is still in progress: queries are still served by the
      // previous definition, which does not declare the field.
      let indexes: any[] = [
        {
          name: 'idx_vector_index',
          status: 'BUILDING',
          latestDefinition: declaration([{ type: 'filter', path: 'metadata.category' }]),
        },
      ];
      const listSearchIndexes = vi.fn(() => ({ toArray: async () => indexes }));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes });

      // The staged definition must not be trusted or cached — otherwise
      // pushdown would target a field the active index can't filter on.
      expect(await (v as any).getDeclaredFilterPaths('idx')).toEqual(new Set());
      expect((v as any).declaredFilterPaths.has('idx')).toBe(false);

      // Once the rebuild finishes, the same definition is trusted and cached.
      indexes = [{ ...indexes[0], status: 'READY' }];
      expect(await (v as any).getDeclaredFilterPaths('idx')).toEqual(new Set(['document', 'metadata.category']));
      expect((v as any).declaredFilterPaths.get('idx')?.paths).toEqual(new Set(['document', 'metadata.category']));
    });
  });

  describe('query push-down', () => {
    const makeCursor = (docs: any[]) => ({
      toArray: async () => docs,
      map: (cb: (d: any) => any) => ({ toArray: async () => docs.map(cb) }),
      async *[Symbol.asyncIterator]() {
        yield* docs;
      },
      close: async () => {},
    });

    it('passes the metadata filter straight to $vectorSearch when every field is declared', async () => {
      const v = makeVector();
      const aggregate = vi.fn().mockReturnValue(makeCursor([]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'getDeclaredFilterPaths').mockResolvedValue(new Set(['metadata.category', 'document']));

      await v.query({ indexName: 'idx', queryVector: [0.1, 0.2], filter: { category: 'news' } });

      // Only the final search pipeline runs — no $match materialisation.
      expect(aggregate).toHaveBeenCalledTimes(1);
      expect(aggregate.mock.calls[0][0][0].$vectorSearch.filter).toEqual({ 'metadata.category': 'news' });
    });

    it('materialises candidate _ids via $match when a field is not declared', async () => {
      const v = makeVector();
      const aggregate = vi.fn().mockReturnValue(makeCursor([{ _id: 'a' }]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'getDeclaredFilterPaths').mockResolvedValue(new Set(['document']));

      await v.query({ indexName: 'idx', queryVector: [0.1, 0.2], filter: { category: 'news' } });

      // First aggregate materialises _ids via $match, second runs the search.
      expect(aggregate).toHaveBeenCalledTimes(2);
      expect(aggregate.mock.calls[0][0]).toEqual([
        { $match: { 'metadata.category': 'news' } },
        { $project: { _id: 1 } },
        { $limit: 100_001 },
      ]);
      expect(aggregate.mock.calls[1][0][0].$vectorSearch.filter).toEqual({ _id: { $in: ['a'] } });
    });

    it('uses the fallback while an index update declaring the filtered field is still building', async () => {
      const v = makeVector();
      // The *requested* definition declares metadata.category, but the rebuild
      // has not finished — the active index still serves the old definition.
      const listSearchIndexes = vi.fn(() => ({
        toArray: async () => [
          {
            name: 'idx_vector_index',
            status: 'BUILDING',
            latestDefinition: {
              fields: [
                { type: 'vector', path: 'embedding' },
                { type: 'filter', path: '_id' },
                { type: 'filter', path: 'document' },
                { type: 'filter', path: 'metadata.category' },
              ],
            },
          },
        ],
      }));
      const aggregate = vi.fn().mockReturnValue(makeCursor([{ _id: 'a' }]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate, listSearchIndexes });

      await v.query({ indexName: 'idx', queryVector: [0.1, 0.2], filter: { category: 'news' } });

      // Pushing { metadata.category } into $vectorSearch.filter could fail on
      // the active index — the query must take the candidate-ID fallback.
      expect(aggregate).toHaveBeenCalledTimes(2);
      expect(aggregate.mock.calls[0][0]).toEqual([
        { $match: { 'metadata.category': 'news' } },
        { $project: { _id: 1 } },
        { $limit: 100_001 },
      ]);
      expect(aggregate.mock.calls[1][0][0].$vectorSearch.filter).toEqual({ _id: { $in: ['a'] } });
    });
  });

  describe('hybridQuery per-branch push-down', () => {
    const makeCursor = (docs: any[]) => ({
      toArray: async () => docs,
      map: (cb: (d: any) => any) => ({ toArray: async () => docs.map(cb) }),
      async *[Symbol.asyncIterator]() {
        yield* docs;
      },
      close: async () => {},
    });
    const stubHybrid = (v: MongoDBVector, target: { isByo: boolean }, declared: string[]) => {
      const aggregate = vi.fn().mockReturnValue(makeCursor([{ _id: 'a' }]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'assertRankFusionSupported').mockResolvedValue(undefined);
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'idx',
        searchIndexName: 'idx_vector_index',
        textSearchIndexName: 'idx_search_index',
        ...target,
      });
      const getDeclaredFilterPaths = vi.spyOn(v as any, 'getDeclaredFilterPaths').mockResolvedValue(new Set(declared));
      return { aggregate, getDeclaredFilterPaths };
    };
    // The search pipeline is the last aggregate; a fallback runs a $match aggregate before it.
    const vectorSearchOf = (aggregate: ReturnType<typeof vi.fn>) =>
      aggregate.mock.calls.at(-1)![0][0].$rankFusion.input.pipelines.vector[0].$vectorSearch;

    it('passes a declared filter straight to $vectorSearch on the registered index', async () => {
      const v = makeVector();
      const { aggregate } = stubHybrid(v, { isByo: false }, ['metadata.category']);

      await v.hybridQuery({
        indexName: 'idx',
        vector: { queryVector: [0.1, 0.2] },
        text: { query: 'q', paths: ['document'] },
        filter: { category: 'news' },
      });

      expect(aggregate).toHaveBeenCalledTimes(1);
      expect(vectorSearchOf(aggregate).filter).toEqual({ 'metadata.category': 'news' });
    });

    it('falls back to candidate _ids when vector.searchIndexName overrides the vector index', async () => {
      const v = makeVector();
      // `category` is declared on the registered index, so without the override it is pushed down.
      const { aggregate, getDeclaredFilterPaths } = stubHybrid(v, { isByo: true }, ['category']);
      const request = {
        indexName: 'idx',
        text: { query: 'q', paths: ['note'] },
        filter: { category: 'news' },
      };

      await v.hybridQuery({ ...request, vector: { queryVector: [0.1, 0.2] } });
      expect(aggregate).toHaveBeenCalledTimes(1);
      expect(vectorSearchOf(aggregate).filter).toEqual({ category: 'news' });

      aggregate.mockClear();
      getDeclaredFilterPaths.mockClear();
      await v.hybridQuery({ ...request, vector: { queryVector: [0.1, 0.2], searchIndexName: 'alt_vectors' } });

      // The declared fields belong to the registered index, so they aren't consulted for the override.
      expect(getDeclaredFilterPaths).not.toHaveBeenCalled();
      expect(aggregate).toHaveBeenCalledTimes(2);
      expect(aggregate.mock.calls[0][0]).toEqual([
        { $match: { category: 'news' } },
        { $project: { _id: 1 } },
        { $limit: 100_001 },
      ]);
      expect(vectorSearchOf(aggregate).index).toBe('alt_vectors');
      expect(vectorSearchOf(aggregate).filter).toEqual({ _id: { $in: ['a'] } });
    });
  });

  describe('bring-your-own collection', () => {
    const opsCol = 'ops_txns';
    const idxName = 'txn_precedent';
    const searchIdx = 'txn_vec_idx';
    // This block needs a live, connected store. The enclosing filterFields suite
    // only builds mocked, unconnected instances, so own the lifecycle here.
    let byoVector: MongoDBVector;

    beforeAll(async () => {
      byoVector = new MongoDBVector({ uri, dbName, id: 'mongodb-byo-test' });
      await byoVector.connect();
      const col = byoVector['db'].collection(opsCol);
      await col.deleteMany({});
      // Non-collinear vectors: under cosine similarity, collinear vectors (e.g. all-0.1 vs
      // all-0.9) score identically, so 'a' and 'b' must point in different directions for the
      // query to rank 'b' unambiguously first.
      await col.insertMany([
        { _id: 'a', embedding: [1, 0, 0, 0], amount: 100, lane: 'clean' },
        { _id: 'b', embedding: [0, 1, 0, 0], amount: 5000, lane: 'fraud' },
      ]);
      await byoVector.createIndex({
        indexName: idxName,
        dimension: 4,
        collectionName: opsCol,
        searchIndexName: searchIdx,
      });
      await byoVector.waitForIndexReady({ indexName: idxName, timeoutMs: 60000 });
    });

    afterAll(async () => {
      // Drop the operational collection we created, then disconnect.
      await dropCollectionWithSearchIndexes(byoVector['db'], opsCol).catch(() => {});
      await byoVector.disconnect();
    });

    it('creates the vector index on the operational collection, not a managed one', async () => {
      const idxs = await byoVector['db'].collection(opsCol).listSearchIndexes().toArray();
      expect(idxs.some((i: any) => i.name === searchIdx)).toBe(true);
      const managedExists = await byoVector['db'].listCollections({ name: idxName }).hasNext();
      expect(managedExists).toBe(false);
    });

    it('queries the operational collection and returns full docs as metadata in document mode', async () => {
      // $vectorSearch becomes queryable slightly after the index reports READY, so poll
      // until the just-inserted docs are indexed and 'b' (the exact-match vector) ranks first.
      const queryDocMode = () =>
        byoVector.query({ indexName: idxName, queryVector: [0, 1, 0, 0], topK: 1, metadataMode: 'document' });
      await waitForSync(byoVector, idxName, async () => {
        const r = await queryDocMode();
        return r.length === 1 && r[0].id === 'b';
      });

      const res = await queryDocMode();
      expect(res).toHaveLength(1);
      expect(res[0].id).toBe('b');
      expect(res[0].metadata).toMatchObject({ amount: 5000, lane: 'fraud' });
    });

    it('describeIndex reports dimension/metric for a BYO index', async () => {
      const stats = await byoVector.describeIndex({ indexName: idxName });
      expect(stats.dimension).toBe(4);
    });

    it('deleteIndex drops only the search index, not the BYO collection or its documents', async () => {
      // Verify collection and documents exist before deletion
      const col = byoVector['db'].collection(opsCol);
      const docCountBefore = await col.countDocuments();
      expect(docCountBefore).toBe(2);

      // Verify the search index exists
      const idxsBefore = await col.listSearchIndexes().toArray();
      expect(idxsBefore.some((i: any) => i.name === searchIdx)).toBe(true);

      // Delete the index
      await byoVector.deleteIndex({ indexName: idxName });

      // CRITICAL: The BYO collection must still exist with all its documents
      const docCountAfter = await col.countDocuments();
      expect(docCountAfter).toBe(2);

      // Verify the documents are intact
      const docs = await col.find().toArray();
      expect(docs).toHaveLength(2);
      expect(docs.some((d: any) => d._id === 'a' && d.amount === 100)).toBe(true);
      expect(docs.some((d: any) => d._id === 'b' && d.amount === 5000)).toBe(true);

      // Wait for the search index to be dropped (async operation)
      // Poll until the index is gone or timeout
      const maxWait = 30000;
      const pollInterval = 500;
      const startTime = Date.now();
      let indexGone = false;

      while (Date.now() - startTime < maxWait) {
        const idxsAfter = await col.listSearchIndexes().toArray();
        if (!idxsAfter.some((i: any) => i.name === searchIdx)) {
          indexGone = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, pollInterval));
      }

      expect(indexGone).toBe(true);
    });
  });

  describe('text and hybrid search', () => {
    const searchCol = 'fraud_reports';
    const idxName = 'fraud_precedents';
    const searchIdx = 'fraud_vec_idx';
    // Native ObjectId _ids: a real operational collection keys on ObjectId, not strings.
    // Inserting explicit string _ids would be legal MongoDB, but it would not exercise the
    // id-coercion path (QueryResult.id is a string) that BYO users actually hit.
    const oidA = new ObjectId();
    const oidB = new ObjectId();
    const oidC = new ObjectId();
    let searchVector: MongoDBVector;

    beforeAll(async () => {
      searchVector = new MongoDBVector({ uri, dbName, id: 'mongodb-search-test' });
      await searchVector.connect();
      // Clear any stale registry entry from a previous run: createIndex preserves an existing
      // textSearchIndexName (by design), which would defeat the opt-in assertion below.
      await searchVector['db']
        .collection('__mastra_vector_indexes__')
        .deleteOne({ _id: idxName as any })
        .catch(() => {});
      const col = searchVector['db'].collection(searchCol);
      await col.deleteMany({});
      // Non-collinear vectors: avoid ties under cosine similarity
      await col.insertMany([
        { _id: oidA as any, embedding: [1, 0, 0, 0], amount: 100, note: 'wire transfer to shell company' },
        { _id: oidB as any, embedding: [0, 1, 0, 0], amount: 5000, note: 'invoice from offshore entity shell company' },
        { _id: oidC as any, embedding: [0, 0, 1, 0], amount: 200, note: 'legitimate payment to vendor' },
      ]);
      await searchVector.createIndex({
        indexName: idxName,
        dimension: 4,
        collectionName: searchCol,
        searchIndexName: searchIdx,
      });
      await searchVector.waitForIndexReady({ indexName: idxName, timeoutMs: 60000 });
    });

    afterAll(async () => {
      await dropCollectionWithSearchIndexes(searchVector['db'], searchCol).catch(() => {});
      await searchVector['db']
        .collection('__mastra_vector_indexes__')
        .deleteOne({ _id: idxName as any })
        .catch(() => {});
      await searchVector.disconnect();
    });

    it('createIndex on a BYO collection does NOT auto-create a dynamic full-text index (opt-in) (#round3-fix3)', async () => {
      // For a BYO collection, createIndex provisions ONLY the vector index. The billable
      // dynamic `${searchCol}_search_index` must NOT appear until the caller opts in via
      // createSearchIndex. This test runs first (before the createSearchIndex test below).
      const col = searchVector['db'].collection(searchCol);
      const idxs = await col.listSearchIndexes().toArray();
      expect(idxs.some((i: any) => i.name === searchIdx)).toBe(true); // vector index present
      expect(idxs.some((i: any) => i.name === `${searchCol}_search_index`)).toBe(false); // no auto text index
      // textQuery without an opted-in text index errors clearly instead of hitting a missing index.
      await expect(
        searchVector.textQuery({ indexName: idxName, query: 'shell company', paths: ['note'], topK: 5 }),
      ).rejects.toThrow(/createSearchIndex|full-text search index/i);
    });

    it('createSearchIndex with fields provisions a DISTINCT field-mapped Atlas Search index', async () => {
      await searchVector.createSearchIndex({ indexName: idxName, fields: ['note'] });
      // With `fields` (and no explicit searchIndexName), the field-mapped index is created under a
      // DISTINCT name that is unique per LOGICAL index (`${searchCol}_${idxName}_search_fields_index`,
      // FIX 6) so two logical indexes on one collection don't collide. textQuery/hybridQuery
      // resolve this persisted name.
      const fieldIndexName = `${searchCol}_${idxName}_search_fields_index`;
      const col = searchVector['db'].collection(searchCol);
      const maxWait = 60000;
      const pollInterval = 1000;
      const startTime = Date.now();
      let indexCreated = false;

      while (Date.now() - startTime < maxWait) {
        const idxs = await col.listSearchIndexes().toArray();
        const searchIndex = idxs.find((i: any) => i.name === fieldIndexName);
        if (searchIndex && searchIndex.status === 'READY') {
          indexCreated = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, pollInterval));
      }

      expect(indexCreated).toBe(true);
    });

    it('textQuery returns BM25 matches from the search index', async () => {
      // Poll until the search index has indexed the documents
      const queryText = () =>
        searchVector.textQuery({
          indexName: idxName,
          query: 'shell company',
          paths: ['note'],
          topK: 5,
          metadataMode: 'document',
        });

      await waitForSync(searchVector, idxName, async () => {
        const r = await queryText();
        return r.length > 0;
      });

      const res = await queryText();
      expect(res.length).toBeGreaterThan(0);
      // Both 'a' and 'b' contain "shell company" in their notes
      expect(res.some(h => h.metadata?.note?.includes('shell company'))).toBe(true);
    });

    it('hybridQuery fuses vector and text results via $rankFusion', async () => {
      // Query vector closest to 'b' [0,1,0,0], text query matches 'a' and 'b'
      const queryHybrid = () =>
        searchVector.hybridQuery({
          indexName: idxName,
          queryVector: [0, 1, 0, 0],
          query: 'offshore entity',
          paths: ['note'],
          topK: 2,
          metadataMode: 'document',
        });

      await waitForSync(searchVector, idxName, async () => {
        const r = await queryHybrid();
        return r.length > 0;
      });

      const res = await queryHybrid();
      expect(res.length).toBeGreaterThan(0);
      // 'b' matches both vector (exact match to [0,1,0,0]) and text (contains "offshore entity").
      // The ObjectId _id must surface as its hex string (the QueryResult.id contract).
      expect(res[0].id).toBe(oidB.toHexString());
      // Every fused hit must carry a positive RRF score. This guards the $rankFusion score
      // source: using $meta:'searchScore' (the text-branch score) leaves vector-only hits
      // with no score, which this assertion would catch; $meta:'score' scores every hit.
      expect(res.every(r => typeof r.score === 'number' && r.score > 0)).toBe(true);
      // RRF scores are rank-based reciprocals, so distinct-rank hits get distinct scores.
      if (res.length > 1) expect(res[0].score).toBeGreaterThan(res[1].score);
    });
  });

  // ─── BYO write guard: read-only by default, writes are opt-in ────────────────────────
  describe('BYO write guard (unit)', () => {
    const makeVector = () => new MongoDBVector({ id: 'test', uri: 'mongodb://localhost:27017', dbName: 'test_db' });

    const byoTarget = (allowWrites: boolean) => ({
      collectionName: 'ops_txns',
      searchIndexName: 'ops_vec',
      isByo: true,
      allowWrites,
    });

    it('upsert refuses a read-only BYO index with a USER-category error', async () => {
      const v = makeVector();
      (v as any).indexTargets.set('idx', byoTarget(false));
      const bulkWrite = vi.fn();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ bulkWrite });

      await expect(v.upsert({ indexName: 'idx', vectors: [[1, 0, 0, 0]] })).rejects.toThrow(/read-only/i);
      expect(bulkWrite).not.toHaveBeenCalled();
    });

    it('updateVector refuses a read-only BYO index', async () => {
      const v = makeVector();
      (v as any).indexTargets.set('idx', byoTarget(false));
      const findOneAndUpdate = vi.fn();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ findOneAndUpdate });

      await expect(v.updateVector({ indexName: 'idx', id: 'a', update: { metadata: { x: 1 } } })).rejects.toThrow(
        /read-only/i,
      );
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('deleteVector refuses a read-only BYO index', async () => {
      const v = makeVector();
      (v as any).indexTargets.set('idx', byoTarget(false));
      const deleteOne = vi.fn();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ deleteOne });

      await expect(v.deleteVector({ indexName: 'idx', id: 'a' })).rejects.toThrow(/read-only/i);
      expect(deleteOne).not.toHaveBeenCalled();
    });

    it('deleteVectors refuses a read-only BYO index (both ids and filter forms)', async () => {
      const v = makeVector();
      (v as any).indexTargets.set('idx', byoTarget(false));
      const deleteMany = vi.fn();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ deleteMany });

      await expect(v.deleteVectors({ indexName: 'idx', ids: ['a'] })).rejects.toThrow(/read-only/i);
      await expect(v.deleteVectors({ indexName: 'idx', filter: { lane: 'fraud' } })).rejects.toThrow(/read-only/i);
      expect(deleteMany).not.toHaveBeenCalled();
    });

    it('allows writes on a BYO index that opted in via allowWrites', async () => {
      const v = makeVector();
      (v as any).indexTargets.set('idx', byoTarget(true));
      const deleteOne = vi.fn().mockResolvedValue({ deletedCount: 1 });
      const findOneAndUpdate = vi.fn().mockResolvedValue({});
      const deleteMany = vi.fn().mockResolvedValue({ deletedCount: 1 });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ deleteOne, findOneAndUpdate, deleteMany });

      await v.deleteVector({ indexName: 'idx', id: 'a' });
      await v.updateVector({ indexName: 'idx', id: 'a', update: { metadata: { x: 1 } } });
      await v.deleteVectors({ indexName: 'idx', ids: ['a'] });

      expect(deleteOne).toHaveBeenCalledTimes(1);
      expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(deleteMany).toHaveBeenCalledTimes(1);
    });

    it('managed indexes are always writable (no guard)', async () => {
      const v = makeVector();
      // No in-memory target, no registry entry → managed default (writable).
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      const deleteOne = vi.fn().mockResolvedValue({ deletedCount: 1 });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ deleteOne });

      await v.deleteVector({ indexName: 'managed_idx', id: 'a' });
      expect(deleteOne).toHaveBeenCalledTimes(1);
    });

    it('fails closed: a hydrated BYO registry entry WITHOUT allowWrites is read-only (restart durability)', async () => {
      const v = makeVector();
      // Fresh process: in-memory map empty; registry entry predates the write policy
      // (no allowWrites field). The guard must treat it as read-only, not writable.
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        _id: 'precedents',
        indexName: 'precedents',
        collectionName: 'transactions',
        searchIndexName: 'txn_vec_idx',
        isByo: true,
      });
      const deleteOne = vi.fn();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ deleteOne });

      await expect(v.deleteVector({ indexName: 'precedents', id: 'a' })).rejects.toThrow(/read-only/i);
      expect(deleteOne).not.toHaveBeenCalled();
    });

    it('createIndex persists the write policy (allowWrites: true) to the durable registry', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      const writeRegistryEntry = vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);

      await v.createIndex({ indexName: 'idx', dimension: 4, collectionName: 'ops_col', allowWrites: true });

      const persisted = writeRegistryEntry.mock.calls[0][1] as any;
      expect(persisted.isByo).toBe(true);
      expect(persisted.allowWrites).toBe(true);
    });

    it('createSearchIndex maps nested fields as document mappings, since Atlas Search reads dotted keys literally', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);
      vi.spyOn(v as any, 'recordOwnership').mockResolvedValue(true);
      // Already registered under the default field-mapped name, so no rename touches the (unstubbed) registry.
      stubRegistered(v, {
        cat: {
          collectionName: 'cat',
          searchIndexName: 'cat_vector_index',
          isByo: false,
          textSearchIndexName: 'cat_cat_search_fields_index',
        },
      });

      await v.createSearchIndex({ indexName: 'cat', fields: ['metadata.name', 'metadata.specs.gpu', 'title'] });

      expect(createdIndexes(v)[0].definition.mappings).toEqual({
        dynamic: false,
        fields: {
          metadata: {
            type: 'document',
            fields: { name: [{ type: 'string' }], specs: { type: 'document', fields: { gpu: [{ type: 'string' }] } } },
          },
          title: [{ type: 'string' }],
        },
      });
    });

    it('createIndex warns that allowWrites: true is deprecated on a BYO index, and still honors it', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      const writeRegistryEntry = vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);
      const warn = vi.spyOn((v as any).logger, 'warn');

      await v.createIndex({ indexName: 'ro', dimension: 4, collectionName: 'ops_col' });
      await v.createIndex({ indexName: 'ro2', dimension: 4, collectionName: 'ops_col', allowWrites: false });
      expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/allowWrites/));

      await v.createIndex({ indexName: 'rw', dimension: 4, collectionName: 'ops_col', allowWrites: true });
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/allowWrites: true.*deprecated/));
      expect(
        writeRegistryEntry.mock.calls.some(([name, entry]: any[]) => name === 'rw' && entry.allowWrites === true),
      ).toBe(true);
    });

    it('upsert rejects circular metadata fast instead of hanging in bson calculateObjectSize', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      const bulkWrite = vi.fn();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ bulkWrite });
      const circular: any = { name: 'test' };
      circular.self = circular;

      // bson@7.x's iterative calculateObjectSize has no cycle detection and spins forever
      // on circular input (reproduced standalone against 7.3.1); the pre-flight guard must
      // reject BEFORE bulkWrite is reached.
      await expect(v.upsert({ indexName: 'idx', vectors: [[1, 0, 0, 0]], metadata: [circular] })).rejects.toThrow(
        /circular/i,
      );
      expect(bulkWrite).not.toHaveBeenCalled();
    });

    it('updateVector rejects circular metadata fast', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      const findOneAndUpdate = vi.fn();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ findOneAndUpdate });
      const circular: any = { name: 'test' };
      circular.nested = { deeper: circular };

      await expect(v.updateVector({ indexName: 'idx', id: 'a', update: { metadata: circular } })).rejects.toThrow(
        /circular/i,
      );
      expect(findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('shared (non-circular DAG) references in metadata are still allowed', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      // Shared subobject referenced twice — legal BSON, must NOT be rejected.
      const shared = { unit: 'usd' };
      const meta = { a: shared, b: shared };
      expect(() => (v as any).assertNoCircularReferences(meta, 'UPSERT')).not.toThrow();
    });

    it('createIndex defaults BYO to read-only (allowWrites omitted → false)', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      const writeRegistryEntry = vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);

      await v.createIndex({ indexName: 'idx', dimension: 4, collectionName: 'ops_col' });

      const persisted = writeRegistryEntry.mock.calls[0][1] as any;
      expect(persisted.isByo).toBe(true);
      expect(persisted.allowWrites).toBe(false);
    });
  });

  // ─── Round 5 external-review fixes (unit): registry integrity & drop safety ──────────
  describe('round5 registry-integrity fixes (unit)', () => {
    const makeVector = () => new MongoDBVector({ id: 'test', uri: 'mongodb://localhost:27017', dbName: 'test_db' });

    const stubCreate = (v: MongoDBVector, existingEntry: any = null) => {
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(existingEntry);
      const writeRegistryEntry = vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);
      return { writeRegistryEntry };
    };

    it('R5-1: re-createIndex WITHOUT collectionName must not reclassify a same-name BYO index as managed', async () => {
      const v = makeVector();
      // Existing registry entry: BYO whose collectionName equals its indexName.
      const { writeRegistryEntry } = stubCreate(v, {
        _id: 'docs',
        indexName: 'docs',
        collectionName: 'docs',
        searchIndexName: 'docs_vector_index',
        isByo: true,
        allowWrites: true,
      });

      // A generic re-provision call that omits collectionName — the retarget guard passes
      // (same resolved collection), but classification must remain BYO.
      await v.createIndex({ indexName: 'docs', dimension: 4 });

      const persisted = writeRegistryEntry.mock.calls[0][1] as any;
      expect(persisted.isByo).toBe(true); // NOT flipped to managed
      expect(persisted.allowWrites).toBe(true); // write policy preserved on refresh
      // Still no auto-created companion text index for the (still-)BYO index.
      expect(createdIndexes(v)).toHaveLength(1);
      expect(createdIndexes(v)[0].type).toBe('vectorSearch');
    });

    it('R5-1b: allowWrites explicitly passed on refresh updates the persisted policy', async () => {
      const v = makeVector();
      const { writeRegistryEntry } = stubCreate(v, {
        _id: 'docs',
        indexName: 'docs',
        collectionName: 'docs',
        searchIndexName: 'docs_vector_index',
        isByo: true,
        allowWrites: false,
      });

      await v.createIndex({ indexName: 'docs', dimension: 4, collectionName: 'docs', allowWrites: true });

      const persisted = writeRegistryEntry.mock.calls[0][1] as any;
      expect(persisted.isByo).toBe(true);
      expect(persisted.allowWrites).toBe(true);
    });

    it('R5-3: createIndex rejects a vector searchIndexName that collides with the companion text index name', async () => {
      const v = makeVector();
      stubCreate(v);

      await expect(
        v.createIndex({
          indexName: 'idx',
          dimension: 4,
          collectionName: 'ops_col',
          searchIndexName: 'ops_col_search_index', // the companion text default
        }),
      ).rejects.toThrow(/collides/i);
    });

    it('R5-3b: createSearchIndex rejects a text name that collides with the vector index name', async () => {
      const v = makeVector();
      stubRegistered(v, {
        idx: { collectionName: 'ops_col', searchIndexName: 'ops_vec', isByo: true, allowWrites: false },
      });

      await expect(v.createSearchIndex({ indexName: 'idx', searchIndexName: 'ops_vec' })).rejects.toThrow(/collides/i);
    });

    it('R5-4: createSearchIndex persists the registry target BEFORE provisioning (crash-safe ordering)', async () => {
      const v = makeVector();
      stubDb(v);
      const order: string[] = [];
      commandOf(v).mockImplementation(async (cmd: any) => {
        order.push('provision');
        return { ok: 1, indexesCreated: [{ id: new ObjectId().toHexString(), name: cmd.indexes[0].name }] };
      });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      (v as any).indexTargets.set('idx', {
        collectionName: 'ops',
        searchIndexName: 'idx_vector_index',
        isByo: true,
        allowWrites: false,
      });
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      const write = (v as any).writeRegistryEntry.bind(v);
      vi.spyOn(v as any, 'writeRegistryEntry').mockImplementation(async (...args: unknown[]) => {
        order.push('persist');
        return write(...args);
      });
      const record = (v as any).recordOwnership.bind(v);
      vi.spyOn(v as any, 'recordOwnership').mockImplementation(async (...args: unknown[]) => {
        order.push('persist');
        return record(...args);
      });

      await v.createSearchIndex({ indexName: 'idx', fields: ['note'] });

      // Crash between the two steps must leave a REGISTERED (possibly not-yet-existing)
      // index, never an unregistered physical index leaked onto a caller-owned collection.
      // The final write records ownership once the index exists.
      expect(order).toEqual(['persist', 'provision', 'persist']);
    });

    it('R5-7: upsert matches existing ObjectId documents via dual-form _id (no duplicate insert)', async () => {
      const v = makeVector();
      const oid = new ObjectId();
      const hex = oid.toHexString();
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      vi.spyOn(v as any, 'readVectorIndexDefinition').mockResolvedValue({ dimension: 4, metric: 'cosine' });
      const bulkWrite = vi.fn().mockResolvedValue({});
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ bulkWrite });

      await v.upsert({ indexName: 'idx', vectors: [[1, 0, 0, 0]], ids: [hex] });

      const op = bulkWrite.mock.calls[0][0][0].updateOne;
      // Filter must match BOTH the string and ObjectId forms of a 24-hex id.
      expect(op.filter._id.$in).toHaveLength(2);
      expect(op.filter._id.$in[0]).toBe(hex);
      expect(op.filter._id.$in[1]).toBeInstanceOf(ObjectId);
      // With an operator filter the server cannot infer _id on insert: it must be pinned.
      expect(op.update.$setOnInsert).toEqual({ _id: hex });
      expect(op.upsert).toBe(true);
    });

    it('R5-7b: upsert keeps the plain equality filter (and no $setOnInsert) for non-hex string ids', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      vi.spyOn(v as any, 'readVectorIndexDefinition').mockResolvedValue({ dimension: 4, metric: 'cosine' });
      const bulkWrite = vi.fn().mockResolvedValue({});
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ bulkWrite });

      await v.upsert({ indexName: 'idx', vectors: [[1, 0, 0, 0]], ids: ['vec-1'] });

      const op = bulkWrite.mock.calls[0][0][0].updateOne;
      expect(op.filter._id).toBe('vec-1'); // unchanged managed behavior
      expect(op.update.$setOnInsert).toBeUndefined();
    });
  });

  // ─── Round 4 external-review fixes (unit) ────────────────────────────────────────────
  describe('round4 fixes (unit)', () => {
    const makeVector = () => new MongoDBVector({ id: 'test', uri: 'mongodb://localhost:27017', dbName: 'test_db' });

    // FIX 1: createSearchIndex must persist a COMPLETE target, and resolveIndexTarget must
    // defensively hydrate missing collectionName/searchIndexName from the managed default.
    it('FIX1: createSearchIndex persists a COMPLETE registry target (never partial)', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      // A legacy managed index with no registry entry yet: the first write creates a full one.
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
      // Passes through to the fake registry, which the pre-provision check reads back.
      const writeRegistryEntry = vi.spyOn(v as any, 'writeRegistryEntry');

      await v.createSearchIndex({ indexName: 'idx', fields: ['note'] });

      const persisted = writeRegistryEntry.mock.calls[0][1];
      // The persisted doc must carry collectionName + searchIndexName + isByo, NOT just
      // textSearchIndexName (which would strand a later resolveIndexTarget with undefined fields).
      expect(persisted.collectionName).toBe('idx');
      expect(persisted.searchIndexName).toBe('idx_vector_index');
      expect(persisted.isByo).toBe(false);
      expect(persisted.textSearchIndexName).toBeDefined();
    });

    it('FIX1: resolveIndexTarget falls back to managed defaults for a partial registry entry', async () => {
      const v = makeVector();
      // A partial/legacy entry that only recorded a textSearchIndexName (the pre-fix bug shape).
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        _id: 'legacy',
        indexName: 'legacy',
        textSearchIndexName: 'legacy_search_index',
      });

      const target = await (v as any).resolveIndexTarget('legacy');
      // Must NOT return undefined — hydrate the managed defaults so downstream ops work.
      expect(target.collectionName).toBe('legacy');
      expect(target.searchIndexName).toBe('legacy_vector_index');
      expect(target.isByo).toBe(false);
      expect(target.textSearchIndexName).toBe('legacy_search_index');
    });

    // FIX 6: field-mapped default name includes the logical indexName so two logical indexes
    // on the same collection get distinct text indexes.
    it('FIX6: field-mapped search index name is unique per logical index', async () => {
      const v = makeVector();
      stubDb(v);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);
      const target = { collectionName: 'shared_col', searchIndexName: 'a_vec', isByo: true };
      // Already registered under the default field-mapped names, so no rename touches the (unstubbed) registry.
      stubRegistered(v, {
        logical_a: { ...target, textSearchIndexName: 'shared_col_logical_a_search_fields_index' },
        logical_b: {
          ...target,
          searchIndexName: 'b_vec',
          textSearchIndexName: 'shared_col_logical_b_search_fields_index',
        },
      });

      await v.createSearchIndex({ indexName: 'logical_a', fields: ['note'] });
      await v.createSearchIndex({ indexName: 'logical_b', fields: ['note'] });

      expect(createdIndexes(v)[0].name).toBe('shared_col_logical_a_search_fields_index');
      expect(createdIndexes(v)[1].name).toBe('shared_col_logical_b_search_fields_index');
      expect(createdIndexes(v)[0].name).not.toBe(createdIndexes(v)[1].name);
    });
    it('hybridQuery reranks with the generally available rerank-2.5 model by default', async () => {
      const v = makeVector();
      const aggregate = vi.fn().mockReturnValue({ toArray: async () => [] });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'assertRankFusionSupported').mockResolvedValue(undefined);
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'c',
        searchIndexName: 'c_vec',
        isByo: false,
      });
      vi.spyOn(v as any, 'resolveTextSearchIndexName').mockResolvedValue('c_search');
      const rerank = { query: 'q', paths: ['document'], numDocsToRerank: 5 };

      await v.hybridQuery({
        indexName: 'idx',
        vector: { queryVector: [0.1, 0.2] },
        text: { query: 'q', paths: ['document'] },
        rerank,
      });
      await v.hybridQuery({
        indexName: 'idx',
        vector: { queryVector: [0.1, 0.2] },
        text: { query: 'q', paths: ['document'] },
        rerank: { ...rerank, model: 'rerank-3' },
      });

      const model = (call: number) => aggregate.mock.calls[call][0].find((s: any) => s.$rerank).$rerank.model;
      expect(model(0)).toBe('rerank-2.5');
      expect(model(1)).toBe('rerank-3');
    });

    // FIX 3: hybridQuery must floor numCandidates at the branch limit (perBranch), not topK,
    // so numCandidates < limit never reaches the server.
    it('FIX3: hybridQuery floors numCandidates at the branch limit (topK:10, numCandidates:10)', async () => {
      const v = makeVector();
      const makeCursor = (docs: any[]) => ({ toArray: async () => docs });
      const aggregate = vi.fn().mockReturnValue(makeCursor([]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'assertRankFusionSupported').mockResolvedValue(undefined);
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'c',
        searchIndexName: 'c_vec',
        isByo: false,
        textSearchIndexName: 'c_search',
      });

      await v.hybridQuery({
        indexName: 'idx',
        queryVector: [0.1, 0.2],
        query: 'q',
        paths: ['note'],
        topK: 10,
        numCandidates: 10,
      });

      const rankFusion = aggregate.mock.calls[0][0][0].$rankFusion;
      const vectorSearch = rankFusion.input.pipelines.vector[0].$vectorSearch;
      // perBranch = max(topK*4, 20) = 40; candidates must be floored at 40 (>= limit 40).
      expect(vectorSearch.limit).toBe(40);
      expect(vectorSearch.numCandidates).toBeGreaterThanOrEqual(vectorSearch.limit);
      expect(vectorSearch.numCandidates).toBe(40);
    });

    // FIX (round5-1): a large topK (topK*4 > 10000) must not make the branch limit exceed the
    // 10000-capped numCandidates. Cap perBranch at 10000 so numCandidates >= limit still holds.
    it('round5: hybridQuery caps the branch limit at 10000 for large topK (topK:3000)', async () => {
      const v = makeVector();
      const makeCursor = (docs: any[]) => ({ toArray: async () => docs });
      const aggregate = vi.fn().mockReturnValue(makeCursor([]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'assertRankFusionSupported').mockResolvedValue(undefined);
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'c',
        searchIndexName: 'c_vec',
        isByo: false,
        textSearchIndexName: 'c_search',
      });

      await v.hybridQuery({ indexName: 'idx', queryVector: [0.1, 0.2], query: 'q', paths: ['note'], topK: 3000 });

      const vectorSearch = aggregate.mock.calls[0][0][0].$rankFusion.input.pipelines.vector[0].$vectorSearch;
      // topK*4 = 12000 would exceed the 10000 numCandidates cap; both are clamped to 10000.
      expect(vectorSearch.limit).toBe(10000);
      expect(vectorSearch.numCandidates).toBe(10000);
      expect(vectorSearch.numCandidates).toBeGreaterThanOrEqual(vectorSearch.limit);
    });

    // FIX (round5-2): recreating createSearchIndex for the SAME logical index with different
    // fields must actually change the mapping. createSearchIndex is a no-op on IndexAlreadyExists,
    // so the code must updateSearchIndex in place when the index already exists.
    it('round5: createSearchIndex updates the mapping in place when the index already exists', async () => {
      const v = makeVector();
      stubDb(v);
      // The index is listed before the create, so it is attached and updated, not created.
      const expectedName = 'ops_idx_search_fields_index';
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({
        listSearchIndexes: (name: string) => ({
          toArray: async () => (name === expectedName ? [{ name, id: 'r1', status: 'READY' }] : []),
        }),
      });
      // Only a text index this registration created, at the incarnation it recorded, may be updated in place.
      stubRegistered(v, {
        idx: {
          collectionName: 'ops',
          searchIndexName: 'ops_vec',
          isByo: true,
          textSearchIndexName: expectedName,
          ownsTextIndex: true,
          indexIds: [{ name: expectedName, id: 'r1' }],
        },
      });
      vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);

      await v.createSearchIndex({ indexName: 'idx', fields: ['note', 'title'] });

      // Since the index already existed, the mapping is updated in place (not silently skipped), by id (I1).
      const updates = commandOf(v).mock.calls.filter(([cmd]: any[]) => 'updateSearchIndex' in cmd);
      expect(updates).toHaveLength(1);
      expect(updates[0][0].id).toBe('r1');
      expect(updates[0][0]).not.toHaveProperty('name');
      const def = updates[0][0].definition;
      expect(def.mappings.dynamic).toBe(false);
      expect(Object.keys(def.mappings.fields).sort()).toEqual(['note', 'title']);
    });

    // Live end-to-end validation showed $rankFusion runs on real Atlas 8.0.x, so the guard admits
    // >= 8.0 (was >= 8.1) and rejects only clearly-unsupported older servers.
    it('round6: assertRankFusionSupported admits MongoDB 8.0.x and rejects 7.x', async () => {
      const okCases = ['8.0.27', '8.0.0', '8.1.0', '9.0.0'];
      for (const version of okCases) {
        const v = makeVector();
        (v as any).db = { admin: () => ({ buildInfo: async () => ({ version }) }) };
        await expect((v as any).assertRankFusionSupported()).resolves.toBeUndefined();
      }
      const badCases = ['7.0.14', '6.0.0'];
      for (const version of badCases) {
        const v = makeVector();
        (v as any).db = { admin: () => ({ buildInfo: async () => ({ version }) }) };
        await expect((v as any).assertRankFusionSupported()).rejects.toThrow(/requires MongoDB >= 8\.0/);
      }
    });

    // FIX 7: document-mode filters operate on ROOT fields (no metadata. prefix); field mode
    // keeps prefixing for back-compat.
    it('FIX7: transformMetadataFilter does NOT prefix bare fields in document mode', () => {
      const v = makeVector();
      expect((v as any).transformMetadataFilter({ lane: 'fraud' }, 'document')).toEqual({ lane: 'fraud' });
      expect((v as any).transformMetadataFilter({ $and: [{ amount: { $gt: 100 } }] }, 'document')).toEqual({
        $and: [{ amount: { $gt: 100 } }],
      });
      // Field (managed) mode still prefixes for back-compat.
      expect((v as any).transformMetadataFilter({ lane: 'fraud' }, 'field')).toEqual({ 'metadata.lane': 'fraud' });
      // Default (no arg) is field mode.
      expect((v as any).transformMetadataFilter({ lane: 'fraud' })).toEqual({ 'metadata.lane': 'fraud' });
    });

    it('FIX7: query threads document metadataMode into the root-field filter', async () => {
      const v = makeVector();
      const makeCursor = (docs: any[]) => ({
        toArray: async () => docs,
        map: (cb: (d: any) => any) => ({ toArray: async () => docs.map(cb) }),
        async *[Symbol.asyncIterator]() {
          yield* docs;
        },
        close: async () => {},
      });
      const aggregate = vi.fn().mockReturnValue(makeCursor([{ _id: 'b' }]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      // No fields declared → fallback materialisation path, which reveals the $match filter.
      vi.spyOn(v as any, 'getDeclaredFilterPaths').mockResolvedValue(new Set());

      await v.query({
        indexName: 'idx',
        queryVector: [0.1, 0.2],
        filter: { lane: 'fraud' },
        metadataMode: 'document',
      });

      // The $match uses the ROOT field, not metadata.lane.
      expect(aggregate.mock.calls[0][0]).toEqual([
        { $match: { lane: 'fraud' } },
        { $project: { _id: 1 } },
        { $limit: 100_001 },
      ]);
    });

    // FIX 2: idToString + buildIdMatch behavior.
    it('FIX2: idToString coerces ObjectId to its hex string', () => {
      const v = makeVector();
      const oid = new ObjectId('507f1f77bcf86cd799439011');
      expect((v as any).idToString(oid)).toBe('507f1f77bcf86cd799439011');
      expect((v as any).idToString('plain-string')).toBe('plain-string');
    });

    it('FIX2: buildIdMatch matches both string and ObjectId for a 24-hex id, string-only otherwise', () => {
      const v = makeVector();
      const hex = '507f1f77bcf86cd799439011';
      const match = (v as any).buildIdMatch(hex);
      expect(match.$in).toBeDefined();
      expect(match.$in[0]).toBe(hex);
      expect(match.$in[1]).toBeInstanceOf(ObjectId);
      // A non-hex (managed UUID/string) id matches as-is, preserving managed string behavior.
      expect((v as any).buildIdMatch('managed-uuid-123')).toBe('managed-uuid-123');
    });

    // FIX 5: text-index readiness waiter polls listSearchIndexes for the resolved text index
    // status === READY.
    it('FIX5: waitForSearchIndexReady resolves once the text index reports READY', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'c',
        searchIndexName: 'c_vec',
        isByo: true,
        textSearchIndexName: 'c_text_idx',
      });
      let status = 'BUILDING';
      const listSearchIndexes = vi.fn(() => ({ toArray: async () => [{ name: 'c_text_idx', status }] }));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes });

      // Flip to READY on the second poll.
      setTimeout(() => {
        status = 'READY';
      }, 10);

      await expect(
        v.waitForSearchIndexReady({ indexName: 'idx', timeoutMs: 5000, checkIntervalMs: 5 }),
      ).resolves.toBeUndefined();
      expect(listSearchIndexes).toHaveBeenCalled();
    });

    it('FIX5: waitForSearchIndexReady throws when the text index never becomes ready', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'c',
        searchIndexName: 'c_vec',
        isByo: false,
        textSearchIndexName: 'c_text_idx',
      });
      const listSearchIndexes = vi.fn(() => ({ toArray: async () => [{ name: 'c_text_idx', status: 'BUILDING' }] }));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes });

      await expect(v.waitForSearchIndexReady({ indexName: 'idx', timeoutMs: 30, checkIntervalMs: 5 })).rejects.toThrow(
        /did not become ready/,
      );
    });
  });
});

// ─── Durability: BYO target survives a process restart (registry-backed) ─────────────
// Self-contained live suite: owns its connected instances and cleans up its scratch
// collection. Proves the CRITICAL fix — a BYO index created by one MongoDBVector instance
// is correctly classified as BYO by a SECOND fresh instance (no shared in-memory Map), so
// deleteIndex drops ONLY the search index and preserves the caller's operational collection.
describe('MongoDBVector BYO durability across instances', () => {
  const opsCol = 'durable_ops_txns';
  const idxName = 'durable_precedents';
  const searchIdx = 'durable_txn_vec_idx';

  let creator: MongoDBVector;

  beforeAll(async () => {
    creator = new MongoDBVector({ uri, dbName, id: 'mongodb-durable-creator' });
    await creator.connect();
    await waitForAtlasSearchReady(creator);
    const col = creator['db'].collection(opsCol);
    await col.deleteMany({});
    await col.insertMany([
      { _id: 'a', embedding: [1, 0, 0, 0], amount: 100, lane: 'clean' },
      { _id: 'b', embedding: [0, 1, 0, 0], amount: 5000, lane: 'fraud' },
    ]);
    await creator.createIndex({ indexName: idxName, dimension: 4, collectionName: opsCol, searchIndexName: searchIdx });
    await creator.waitForIndexReady({ indexName: idxName, timeoutMs: 60000 });
  }, 500000);

  afterAll(async () => {
    await dropCollectionWithSearchIndexes(creator['db'], opsCol).catch(() => {});
    // Clean up the registry entry in case a test path left one behind.
    await creator['db']
      .collection('__mastra_vector_indexes__')
      .deleteOne({ _id: idxName as any })
      .catch(() => {});
    await creator.disconnect();
  });

  it('a fresh instance deleteIndex drops only the search index; the BYO collection + docs SURVIVE', async () => {
    const col = creator['db'].collection(opsCol);
    expect(await col.countDocuments()).toBe(2);

    // Second, fully independent instance — its in-memory indexTargets Map is empty, so it
    // MUST hydrate isByo/collectionName from the durable registry written by `creator`.
    const fresh = new MongoDBVector({ uri, dbName, id: 'mongodb-durable-fresh' });
    await fresh.connect();
    try {
      await fresh.deleteIndex({ indexName: idxName });
    } finally {
      await fresh.disconnect();
    }

    // The operational collection and all documents must be intact.
    expect(await col.countDocuments()).toBe(2);
    const docs = await col.find().toArray();
    expect(docs.some((d: any) => d._id === 'a' && d.amount === 100)).toBe(true);
    expect(docs.some((d: any) => d._id === 'b' && d.amount === 5000)).toBe(true);

    // Only the search index is dropped (async) — poll until gone.
    const start = Date.now();
    let gone = false;
    while (Date.now() - start < 30000) {
      const idxs = await col.listSearchIndexes().toArray();
      if (!idxs.some((i: any) => i.name === searchIdx)) {
        gone = true;
        break;
      }
      await new Promise(r => setTimeout(r, 500));
    }
    expect(gone).toBe(true);
  });
});

// ─── listIndexes returns LOGICAL index names ─────────────────────────────────────────
describe('MongoDBVector listIndexes logical names', () => {
  const opsCol = 'listidx_ops';
  const byoIdx = 'listidx_precedents';
  const byoSearchIdx = 'listidx_vec_idx';
  const managedIdx = 'listidx_managed';

  let store: MongoDBVector;

  beforeAll(async () => {
    store = new MongoDBVector({ uri, dbName, id: 'mongodb-listidx' });
    await store.connect();
    await waitForAtlasSearchReady(store);
    const col = store['db'].collection(opsCol);
    await col.deleteMany({});
    await col.insertOne({ _id: 'a', embedding: [1, 0, 0, 0], lane: 'clean' });
    await store.createIndex({
      indexName: byoIdx,
      dimension: 4,
      collectionName: opsCol,
      searchIndexName: byoSearchIdx,
    });
    await store.waitForIndexReady({ indexName: byoIdx, timeoutMs: 60000 });
    await createIndexAndWait(store, { indexName: managedIdx, dimension: 4, metric: 'cosine' });
  }, 500000);

  afterAll(async () => {
    await store.deleteIndex({ indexName: managedIdx }).catch(() => {});
    await store.deleteIndex({ indexName: byoIdx }).catch(() => {});
    await dropCollectionWithSearchIndexes(store['db'], opsCol).catch(() => {});
    await store.disconnect();
  });

  it('lists the LOGICAL index name for BYO (not the physical collection), and the managed index', async () => {
    const names = await store.listIndexes();
    // BYO index appears under its logical name, NOT its physical collection name.
    expect(names).toContain(byoIdx);
    expect(names).not.toContain(opsCol);
    // Managed index appears (registry-backed).
    expect(names).toContain(managedIdx);
    // The registry collection itself is never listed.
    expect(names).not.toContain('__mastra_vector_indexes__');
  });
});

// ─── metadataMode: 'document' returns a clean source doc (no synthetic score pollution) ──
describe('MongoDBVector document-mode clean projection', () => {
  const opsCol = 'docmode_ops';
  const idxName = 'docmode_idx';
  const searchIdx = 'docmode_vec_idx';

  let store: MongoDBVector;

  beforeAll(async () => {
    store = new MongoDBVector({ uri, dbName, id: 'mongodb-docmode' });
    await store.connect();
    await waitForAtlasSearchReady(store);
    const col = store['db'].collection(opsCol);
    await col.deleteMany({});
    // Note: a real source field literally named `score` must be preserved, NOT clobbered
    // by the synthetic relevance score.
    await col.insertMany([
      { _id: 'a', embedding: [1, 0, 0, 0], amount: 100, score: 42 },
      { _id: 'b', embedding: [0, 1, 0, 0], amount: 5000, score: 99 },
    ]);
    await store.createIndex({ indexName: idxName, dimension: 4, collectionName: opsCol, searchIndexName: searchIdx });
    await store.waitForIndexReady({ indexName: idxName, timeoutMs: 60000 });
  }, 500000);

  afterAll(async () => {
    await store.deleteIndex({ indexName: idxName }).catch(() => {});
    await dropCollectionWithSearchIndexes(store['db'], opsCol).catch(() => {});
    await store.disconnect();
  });

  it('metadata is the clean source doc: preserves a real `score` field and is not the synthetic relevance score', async () => {
    const runQuery = () =>
      store.query({ indexName: idxName, queryVector: [0, 1, 0, 0], topK: 1, metadataMode: 'document' });
    await waitForSync(store, idxName, async () => {
      const r = await runQuery();
      return r.length === 1 && r[0].id === 'b';
    });

    const res = await runQuery();
    expect(res).toHaveLength(1);
    const hit = res[0];
    // Top-level relevance score is populated by the search stage.
    expect(typeof hit.score).toBe('number');
    // metadata carries the CLEAN source doc: the real `score:99` field survives and was not
    // overwritten by the synthetic relevance score.
    expect(hit.metadata?.score).toBe(99);
    expect(hit.metadata?.amount).toBe(5000);
    // And the synthetic relevance score did not leak in equal to metadata.score.
    expect(hit.metadata?.score).not.toBe(hit.score);
  });

  it('document mode omits the embedding from metadata by default, but retains other source fields (#round3-fix2)', async () => {
    const runQuery = () =>
      store.query({ indexName: idxName, queryVector: [0, 1, 0, 0], topK: 1, metadataMode: 'document' });
    await waitForSync(store, idxName, async () => {
      const r = await runQuery();
      return r.length === 1 && r[0].id === 'b';
    });

    const res = await runQuery();
    const hit = res[0];
    // The large embedding field is stripped from metadata by default (payload bloat fix)...
    expect(hit.metadata?.embedding).toBeUndefined();
    // ...but the rest of the source document is preserved.
    expect(hit.metadata?.amount).toBe(5000);
    expect(hit.metadata?.score).toBe(99);
    // And no top-level vector is returned unless requested.
    expect(hit.vector).toBeUndefined();
  });

  it('document mode includes the embedding in metadata AND exposes vector when includeVector is true (#round3-fix2)', async () => {
    const runQuery = () =>
      store.query({
        indexName: idxName,
        queryVector: [0, 1, 0, 0],
        topK: 1,
        metadataMode: 'document',
        includeVector: true,
      });
    await waitForSync(store, idxName, async () => {
      const r = await runQuery();
      return r.length === 1 && r[0].id === 'b';
    });

    const res = await runQuery();
    const hit = res[0];
    // With includeVector, the embedding is retained inside metadata...
    expect(hit.metadata?.embedding).toEqual([0, 1, 0, 0]);
    // ...and also exposed at the top level via `vector`.
    expect(hit.vector).toEqual([0, 1, 0, 0]);
    expect(hit.metadata?.amount).toBe(5000);
  });
});

// ─── FIX 2: BYO collections with native ObjectId _ids (string-id contract) ───────────────
// Self-contained live suite: owns its connected instance + scratch collection + registry entry.
describe('MongoDBVector BYO ObjectId _ids (round4-fix2)', () => {
  const opsCol = 'objectid_ops_txns';
  const idxName = 'objectid_precedents';
  const searchIdx = 'objectid_vec_idx';

  let store: MongoDBVector;
  const oidA = new ObjectId();
  const oidB = new ObjectId();

  beforeAll(async () => {
    store = new MongoDBVector({ uri, dbName, id: 'mongodb-objectid' });
    await store.connect();
    await waitForAtlasSearchReady(store);
    const col = store['db'].collection(opsCol);
    await col.deleteMany({});
    // Seed with native ObjectId _ids (typical of a BYO operational collection).
    await col.insertMany([
      { _id: oidA, embedding: [1, 0, 0, 0], amount: 100, lane: 'clean' },
      { _id: oidB, embedding: [0, 1, 0, 0], amount: 5000, lane: 'fraud' },
    ] as any);
    // allowWrites: this suite exercises deleteVector/updateVector against the BYO
    // collection, which is read-only by default.
    await store.createIndex({
      indexName: idxName,
      dimension: 4,
      collectionName: opsCol,
      searchIndexName: searchIdx,
      allowWrites: true,
    });
    await store.waitForIndexReady({ indexName: idxName, timeoutMs: 60000 });
  }, 500000);

  afterAll(async () => {
    await dropCollectionWithSearchIndexes(store['db'], opsCol).catch(() => {});
    await store['db']
      .collection('__mastra_vector_indexes__')
      .deleteOne({ _id: idxName as any })
      .catch(() => {});
    await store.disconnect();
  });

  it('query returns ObjectId _ids coerced to string', async () => {
    const runQuery = () =>
      store.query({ indexName: idxName, queryVector: [0, 1, 0, 0], topK: 1, metadataMode: 'document' });
    await waitForSync(store, idxName, async () => {
      const r = await runQuery();
      return r.length === 1 && r[0].id === oidB.toString();
    });

    const res = await runQuery();
    expect(res).toHaveLength(1);
    expect(typeof res[0].id).toBe('string');
    expect(res[0].id).toBe(oidB.toString());
  });

  it('upsert by the string id UPDATES the existing ObjectId-keyed doc instead of inserting a duplicate', async () => {
    const col = store['db'].collection(opsCol);
    expect(await col.countDocuments()).toBe(2);

    // Re-upsert oidB with the same vector and fresh metadata via its hex string id.
    await store.upsert({
      indexName: idxName,
      vectors: [[0, 1, 0, 0]],
      ids: [oidB.toHexString()],
      metadata: [{ upserted: true }],
    });

    // No duplicate string-keyed document was inserted; the ObjectId doc was updated in place.
    expect(await col.countDocuments()).toBe(2);
    expect(await col.countDocuments({ _id: oidB.toHexString() } as any)).toBe(0);
    const doc = await col.findOne({ _id: oidB } as any);
    expect(doc?.metadata?.upserted).toBe(true);
  });

  it('deleteVector by the string id actually removes the ObjectId-keyed doc', async () => {
    const col = store['db'].collection(opsCol);
    expect(await col.countDocuments({ _id: oidA } as any)).toBe(1);

    await store.deleteVector({ indexName: idxName, id: oidA.toString() });

    expect(await col.countDocuments({ _id: oidA } as any)).toBe(0);
    // The other doc is untouched.
    expect(await col.countDocuments({ _id: oidB } as any)).toBe(1);
  });

  it('updateVector by the string id updates the ObjectId-keyed doc', async () => {
    await store.updateVector({
      indexName: idxName,
      id: oidB.toString(),
      update: { metadata: { lane: 'flagged' } },
    });
    const col = store['db'].collection(opsCol);
    const doc = await col.findOne({ _id: oidB } as any);
    expect(doc?.metadata?.lane).toBe('flagged');
  });
});

// ─── FIX 8: describeIndex counts only documents with the embedding field ─────────────────
describe('MongoDBVector describeIndex embedded-only count (round4-fix8)', () => {
  const opsCol = 'count_ops_txns';
  const idxName = 'count_precedents';
  const searchIdx = 'count_vec_idx';

  let store: MongoDBVector;

  beforeAll(async () => {
    store = new MongoDBVector({ uri, dbName, id: 'mongodb-count' });
    await store.connect();
    await waitForAtlasSearchReady(store);
    const col = store['db'].collection(opsCol);
    await col.deleteMany({});
    // Two embedded docs and one NON-embedded operational doc (no embedding field).
    await col.insertMany([
      { _id: 'e1', embedding: [1, 0, 0, 0], amount: 100 },
      { _id: 'e2', embedding: [0, 1, 0, 0], amount: 200 },
      { _id: 'no-embed', amount: 300 },
    ] as any);
    await store.createIndex({ indexName: idxName, dimension: 4, collectionName: opsCol, searchIndexName: searchIdx });
    await store.waitForIndexReady({ indexName: idxName, timeoutMs: 60000 });
  }, 500000);

  afterAll(async () => {
    await dropCollectionWithSearchIndexes(store['db'], opsCol).catch(() => {});
    await store['db']
      .collection('__mastra_vector_indexes__')
      .deleteOne({ _id: idxName as any })
      .catch(() => {});
    await store.disconnect();
  });

  it('count excludes documents without the embedding field', async () => {
    const stats = await store.describeIndex({ indexName: idxName });
    // 3 docs in the collection, but only 2 carry an embedding.
    expect(stats.count).toBe(2);
    expect(stats.dimension).toBe(4);
  });
});

// The conditional registry write is only as good as MongoDB's matching rules, so exercise the
// claim against a real server rather than a mocked collection: whether an equality-to-null
// matches an entry that predates autoEmbed, and whether a losing claim raises a duplicate key
// instead of silently overwriting, are both server behaviours.
describe('MongoDBVector registry claim', () => {
  const claimIdx = 'claim_probe_idx';
  let store: MongoDBVector;
  let registry: any;

  beforeAll(async () => {
    store = new MongoDBVector({ uri, dbName, id: 'mongodb-registry-claim' });
    await store.connect();
    registry = store['db'].collection('__mastra_vector_indexes__');
  });

  afterAll(async () => {
    await registry.deleteOne({ _id: claimIdx }).catch(() => {});
    await store.disconnect();
  });

  const claimFor = (autoEmbed?: { path: string; model: string }) => ({
    collectionName: claimIdx,
    ...(autoEmbed ? { 'autoEmbed.path': autoEmbed.path, 'autoEmbed.model': autoEmbed.model } : { autoEmbed: null }),
  });
  const write = (entry: Record<string, unknown>, claim: Record<string, unknown>) =>
    (store as any).writeRegistryEntry(claimIdx, entry, claim);

  it('inserts on a first claim and accepts an identical second one', async () => {
    await registry.deleteOne({ _id: claimIdx });
    const entry = { collectionName: claimIdx, autoEmbed: { path: 'fullplot', model: 'voyage-4' } };
    const claim = claimFor({ path: 'fullplot', model: 'voyage-4' });

    await write(entry, claim);
    await write(entry, claim);

    expect(await registry.findOne({ _id: claimIdx })).toMatchObject({
      collectionName: claimIdx,
      autoEmbed: { path: 'fullplot', model: 'voyage-4' },
    });
  });

  it('rejects a claim that does not match the registered embedding', async () => {
    await registry.deleteOne({ _id: claimIdx });
    await write(
      { collectionName: claimIdx, autoEmbed: { path: 'fullplot', model: 'voyage-4' } },
      claimFor({ path: 'fullplot', model: 'voyage-4' }),
    );

    await expect(
      write(
        { collectionName: claimIdx, autoEmbed: { path: 'document', model: 'voyage-4' } },
        claimFor({ path: 'document', model: 'voyage-4' }),
      ),
    ).rejects.toMatchObject({ code: 11000 });

    // The winner's entry is untouched.
    expect(await registry.findOne({ _id: claimIdx })).toMatchObject({ autoEmbed: { path: 'fullplot' } });
  });

  it('matches an entry written before autoEmbed existed, which carries no such field', async () => {
    await registry.deleteOne({ _id: claimIdx });
    await registry.insertOne({ _id: claimIdx, indexName: claimIdx, collectionName: claimIdx, dimension: 4 });

    await expect(write({ collectionName: claimIdx, dimension: 4 }, claimFor())).resolves.toMatchObject({
      pin: { rev: 1 },
    });
  });

  it('rejects an autoEmbed claim over a client-side entry', async () => {
    await registry.deleteOne({ _id: claimIdx });
    await write({ collectionName: claimIdx, dimension: 4 }, claimFor());

    await expect(
      write(
        { collectionName: claimIdx, autoEmbed: { path: 'document', model: 'voyage-4' } },
        claimFor({ path: 'document', model: 'voyage-4' }),
      ),
    ).rejects.toMatchObject({ code: 11000 });
  });
});

// ─── Automated Embedding (autoEmbed indexes) ─────────────────────────────────────────────
describe('MongoDBVector autoEmbed', () => {
  const makeVector = () => new MongoDBVector({ id: 'test', uri: 'mongodb://localhost:27017', dbName: 'test_db' });

  const stubCreateIndex = (v: MongoDBVector) => {
    stubDb(v);
    vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
    vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue(null);
    vi.spyOn(v as any, 'writeRegistryEntry').mockResolvedValue(P0);
    return v;
  };
  const vectorDefOf = (v: MongoDBVector) => createdIndexes(v)[0].definition.fields;

  describe('createIndex', () => {
    it('emits an autoEmbed field instead of a vector field', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' } });

      const fields = vectorDefOf(v);
      expect(fields).toContainEqual({
        type: 'autoEmbed',
        modality: 'text',
        path: 'document',
        model: 'voyage-4',
      });
      expect(fields.some((f: any) => f.type === 'vector')).toBe(false);
    });

    it('forwards the optional autoEmbed tuning knobs', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({
        indexName: 'movies',
        autoEmbed: {
          model: 'voyage-4-large',
          numDimensions: 512,
          quantization: 'binary',
          indexingMethod: 'flat',
          hnswOptions: { maxEdges: 32, numEdgeCandidates: 200 },
        },
      });

      const field = vectorDefOf(v).find((f: any) => f.type === 'autoEmbed');
      expect(field).toMatchObject({
        model: 'voyage-4-large',
        numDimensions: 512,
        quantization: 'binary',
        indexingMethod: 'flat',
        hnswOptions: { maxEdges: 32, numEdgeCandidates: 200 },
      });
    });

    it('omits tuning knobs that were not supplied so MongoDB applies its defaults', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' } });

      const field = vectorDefOf(v).find((f: any) => f.type === 'autoEmbed');
      expect(Object.keys(field).sort()).toEqual(['modality', 'model', 'path', 'type']);
    });

    it('does not declare the embedded field as a filter field', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' }, filterFields: ['year'] });

      const filterPaths = vectorDefOf(v)
        .filter((f: any) => f.type === 'filter')
        .map((f: any) => f.path);
      expect(filterPaths).toEqual(['_id', 'metadata.year']);
    });

    it('keeps document as a filter field when a custom path is embedded', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4', path: 'fullplot' } });

      const filterPaths = vectorDefOf(v)
        .filter((f: any) => f.type === 'filter')
        .map((f: any) => f.path);
      expect(filterPaths).toEqual(['_id', 'document']);
    });

    it('does not infer a similarity function from the default metric', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      // `similarity` is rejected outright by the Community mongot build that ships in the
      // preview image, so it must never be sent unless the caller asked for it.
      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' } });

      const field = vectorDefOf(v).find((f: any) => f.type === 'autoEmbed');
      expect(field.similarity).toBeUndefined();
    });

    it('sends a similarity function only when explicitly configured', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4', similarity: 'dotProduct' } });

      const field = vectorDefOf(v).find((f: any) => f.type === 'autoEmbed');
      expect(field.similarity).toBe('dotProduct');
    });

    it('rejects dimension combined with autoEmbed', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await expect(
        v.createIndex({ indexName: 'movies', dimension: 1024, autoEmbed: { model: 'voyage-4' } }),
      ).rejects.toThrow(/dimension cannot be combined with autoEmbed/);
    });

    it('rejects metric combined with autoEmbed', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await expect(
        v.createIndex({ indexName: 'movies', metric: 'dotproduct', autoEmbed: { model: 'voyage-4' } }),
      ).rejects.toThrow(/metric cannot be combined with autoEmbed/);
    });

    it('rejects metric combined with autoEmbed even when it matches the default', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      // 'cosine' is the value `metric` defaults to, so accepting it here would depend on
      // whether the caller typed it rather than on what the index does with it.
      await expect(
        v.createIndex({ indexName: 'movies', metric: 'cosine', autoEmbed: { model: 'voyage-4' } }),
      ).rejects.toThrow(/metric cannot be combined with autoEmbed/);
    });

    it('creates an autoEmbed index when metric is omitted', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' } });

      const field = vectorDefOf(v).find((f: any) => f.type === 'autoEmbed');
      expect(field).toMatchObject({ model: 'voyage-4' });
      expect(field.similarity).toBeUndefined();
    });

    it('does not cache the embedded field as a declared filter path', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' }, filterFields: ['year'] });

      expect((v as any).declaredFilterPaths.get('movies')?.paths).toEqual(new Set(['metadata.year']));
    });

    it('persists the autoEmbed config so another process can rebuild the query stage', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4', path: 'fullplot' } });

      const writeRegistryEntry = (v as any).writeRegistryEntry as ReturnType<typeof vi.spyOn>;
      expect(writeRegistryEntry.mock.calls[0][1]).toMatchObject({
        autoEmbed: { model: 'voyage-4', path: 'fullplot' },
      });
    });

    it('rejects a re-create that changes the embedded path', async () => {
      const v = makeVector();
      stubCreateIndex(v);
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: { model: 'voyage-4', path: 'fullplot' },
      });

      await expect(v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' } })).rejects.toThrow(
        /already registered/,
      );
    });

    it('rejects a re-create that swaps autoEmbed for client-side vectors', async () => {
      const v = makeVector();
      stubCreateIndex(v);
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: { model: 'voyage-4', path: 'document' },
      });

      await expect(v.createIndex({ indexName: 'movies', dimension: 1024 })).rejects.toThrow(/already registered/);
    });

    it('allows an idempotent re-create with the same autoEmbed config', async () => {
      const v = makeVector();
      stubCreateIndex(v);
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: { model: 'voyage-4', path: 'document' },
      });

      await expect(v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' } })).resolves.toBeUndefined();
    });

    it('reports that it embeds server-side only when configured with autoEmbed defaults', () => {
      const configured = new MongoDBVector({
        id: 'test',
        uri: 'mongodb://localhost:27017',
        dbName: 'test_db',
        autoEmbed: { model: 'voyage-4' },
      });
      const plain = makeVector();

      expect(configured.isSelfEmbedding).toBe(true);
      expect(plain.isSelfEmbedding).toBe(false);
    });

    it('applies the store autoEmbed defaults to a createIndex that names neither config nor dimension', async () => {
      const v = new MongoDBVector({
        id: 'test',
        uri: 'mongodb://localhost:27017',
        dbName: 'test_db',
        autoEmbed: { model: 'voyage-4', path: 'fullplot' },
      });
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies' });

      const fields = createdIndexes(v)[0].definition.fields;
      expect(fields[0]).toMatchObject({ type: 'autoEmbed', modality: 'text', path: 'fullplot', model: 'voyage-4' });
    });

    it('lets an explicit dimension opt a single index out of the store defaults', async () => {
      const v = new MongoDBVector({
        id: 'test',
        uri: 'mongodb://localhost:27017',
        dbName: 'test_db',
        autoEmbed: { model: 'voyage-4' },
      });
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', dimension: 1536 });

      const fields = createdIndexes(v)[0].definition.fields;
      expect(fields[0]).toMatchObject({ type: 'vector', numDimensions: 1536 });
    });

    it('rejects a createIndex whose registry claim is lost to a concurrent call', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      // The entry the winning call registered after this one read an empty registry.
      const winner = {
        _id: 'movies',
        indexName: 'movies',
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        allowWrites: true,
        autoEmbed: { model: 'voyage-4', path: 'fullplot' },
      };
      const duplicateKey = Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
      const registry = {
        // Empty on the guard's read, populated by the time this call writes.
        findOne: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(winner),
        findOneAndUpdate: vi.fn().mockRejectedValue(duplicateKey),
      };
      (v as any).db = {
        listCollections: () => ({ hasNext: async () => true }),
        command: vi.fn(async () => ({ ok: 1 })),
        collection: () => registry,
      };

      let caught: any;
      try {
        await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' } });
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      expect(caught.message).toMatch(/registered concurrently/);
      // The message names what the winner registered, so the caller can see which side lost.
      expect(caught.message).toMatch(/path "fullplot"/);
      expect(caught.category).toBe('USER');
      expect(caught.id).toMatch(/CONFLICT/);
      // Losing the claim must stop the call before it provisions anything.
      expect(commandOf(v)).not.toHaveBeenCalled();
    });

    it('conditions the registry write on the resolved embedding target', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      const registry = {
        // Nothing registered on the first read; the call's own entry on the post-write check.
        findOne: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({
          _id: 'movies',
          collectionName: 'movies',
          searchIndexName: 'movies_vector_index',
          textSearchIndexName: 'movies_search_index',
          generation: 'g0',
        }),
        findOneAndUpdate: vi.fn().mockResolvedValue(P0_RAW),
        updateOne: vi.fn().mockResolvedValue({ matchedCount: 1 }),
        find: () => ({ toArray: async () => [] }),
      };
      const journal = stubJournal(v);
      (v as any).db = {
        listCollections: () => ({ hasNext: async () => true }),
        admin: () => ({ command: async () => ({ localTime: new Date() }) }),
        command: vi.fn(async (cmd: any) => ({
          ok: 1,
          indexesCreated: cmd.indexes?.map((i: any) => ({ id: new ObjectId().toHexString(), name: i.name })),
        })),
        collection: (name: string) => (name === '__mastra_vector_ops__' ? journal : registry),
      };

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4', path: 'fullplot' } });

      expect(registry.findOneAndUpdate.mock.calls[0][0]).toEqual({
        _id: 'movies',
        collectionName: 'movies',
        deleting: { $ne: true },
        'autoEmbed.path': 'fullplot',
        'autoEmbed.model': 'voyage-4',
        // No entry was read, so the write must not land on one registered since.
        claimToken: { $exists: false },
        // Nor on one whose text index took the vector name since.
        textSearchIndexName: { $ne: 'movies_vector_index' },
        retiredTextIndexNames: { $ne: 'movies_vector_index' },
      });
    });

    it('conditions the registry write of a client-side index on the absence of autoEmbed', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ listSearchIndexes: noSearchIndexes });
      const registry = {
        // Nothing registered on the first read; the call's own entry on the post-write check.
        findOne: vi.fn().mockResolvedValueOnce(null).mockResolvedValue({
          _id: 'movies',
          collectionName: 'movies',
          searchIndexName: 'movies_vector_index',
          textSearchIndexName: 'movies_search_index',
          generation: 'g0',
        }),
        findOneAndUpdate: vi.fn().mockResolvedValue(P0_RAW),
        updateOne: vi.fn().mockResolvedValue({ matchedCount: 1 }),
        find: () => ({ toArray: async () => [] }),
      };
      const journal = stubJournal(v);
      (v as any).db = {
        listCollections: () => ({ hasNext: async () => true }),
        admin: () => ({ command: async () => ({ localTime: new Date() }) }),
        command: vi.fn(async (cmd: any) => ({
          ok: 1,
          indexesCreated: cmd.indexes?.map((i: any) => ({ id: new ObjectId().toHexString(), name: i.name })),
        })),
        collection: (name: string) => (name === '__mastra_vector_ops__' ? journal : registry),
      };

      await v.createIndex({ indexName: 'movies', dimension: 1024 });

      // `autoEmbed: null` rather than `$exists: false`: the driver stores an undefined
      // autoEmbed as null, and an equality-to-null also matches entries written before
      // autoEmbed existed, which carry no such key at all.
      expect(registry.findOneAndUpdate.mock.calls[0][0]).toEqual({
        _id: 'movies',
        collectionName: 'movies',
        deleting: { $ne: true },
        autoEmbed: null,
        // No entry was read, so the write must not land on one registered since.
        claimToken: { $exists: false },
        // Nor on one whose text index took the vector name since.
        textSearchIndexName: { $ne: 'movies_vector_index' },
        retiredTextIndexNames: { $ne: 'movies_vector_index' },
      });
    });

    it('still creates the companion full-text index for a managed autoEmbed index', async () => {
      const v = makeVector();
      stubCreateIndex(v);

      await v.createIndex({ indexName: 'movies', autoEmbed: { model: 'voyage-4' } });

      expect(createdIndexes(v)).toHaveLength(2);
      expect(createdIndexes(v)[1].type).toBe('search');
    });
  });

  describe('query', () => {
    const makeCursor = (docs: any[]) => ({ toArray: async () => docs });
    const stubQuery = (v: MongoDBVector, autoEmbed: any = { model: 'voyage-4', path: 'document' }) => {
      // null means 'index has no autoEmbed config'; undefined would re-trigger the default.
      const aggregate = vi.fn().mockReturnValue(makeCursor([]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: autoEmbed ?? undefined,
      });
      return aggregate;
    };

    it('sends the query string to MongoDB instead of a vector', async () => {
      const v = makeVector();
      const aggregate = stubQuery(v);

      await v.query({ indexName: 'movies', queryText: 'space opera', topK: 5 });

      const vectorSearch = aggregate.mock.calls[0][0][0].$vectorSearch;
      expect(vectorSearch.query).toEqual({ text: 'space opera' });
      expect(vectorSearch.queryVector).toBeUndefined();
    });

    it('points the search at the embedded text field, not the embedding field', async () => {
      const v = makeVector();
      const aggregate = stubQuery(v, { model: 'voyage-4', path: 'fullplot' });

      await v.query({ indexName: 'movies', queryText: 'space opera' });

      expect(aggregate.mock.calls[0][0][0].$vectorSearch.path).toBe('fullplot');
    });

    it('pre-filters on document instead of pushing it into $vectorSearch when it is the embedded field', async () => {
      const v = makeVector();
      // First aggregate call materialises candidate _ids; the second runs $vectorSearch.
      const aggregate = vi
        .fn()
        .mockReturnValueOnce({
          map: () => ({ toArray: async () => ['doc-1'] }),
          toArray: async () => [{ _id: 'doc-1' }],
          async *[Symbol.asyncIterator]() {
            yield { _id: 'doc-1' };
          },
          close: async () => {},
        })
        .mockReturnValueOnce({ toArray: async () => [] });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: { model: 'voyage-4', path: 'document' },
      });

      await v.query({ indexName: 'movies', queryText: 'space opera', documentFilter: { $eq: 'astronaut' } });

      // The embedded field is not a declared filter field, so it cannot be pushed down.
      const vectorSearch = aggregate.mock.calls[1][0][0].$vectorSearch;
      expect(JSON.stringify(vectorSearch.filter)).not.toContain('astronaut');
      expect(vectorSearch.filter).toEqual({ _id: { $in: ['doc-1'] } });
      expect(aggregate.mock.calls[0][0][0].$match).toEqual({ document: { $eq: 'astronaut' } });
    });

    it('still pushes documentFilter into $vectorSearch on a client-embedded index', async () => {
      const v = makeVector();
      const aggregate = vi.fn().mockReturnValue({ toArray: async () => [] });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      const getDeclaredFilterPaths = vi.spyOn(v as any, 'getDeclaredFilterPaths');
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
      });

      await v.query({ indexName: 'movies', queryVector: [0.1], documentFilter: { $eq: 'astronaut' } });

      expect(aggregate.mock.calls[0][0][0].$vectorSearch.filter).toEqual({ document: { $eq: 'astronaut' } });
      // createIndex always declares `document` on a managed index, so the declaration does not
      // need reading. Reading it would also disable pushdown while the index is rebuilding.
      expect(getDeclaredFilterPaths).not.toHaveBeenCalled();
    });

    it('pushes documentFilter on a BYO index that declares the document field', async () => {
      const v = makeVector();
      const aggregate = vi.fn().mockReturnValue({ toArray: async () => [] });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'getDeclaredFilterPaths').mockResolvedValue(new Set(['document']));
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'ops_col',
        searchIndexName: 'ops_vec_idx',
        isByo: true,
      });

      await v.query({ indexName: 'precedents', queryVector: [0.1], documentFilter: { $eq: 'astronaut' } });

      expect(aggregate.mock.calls[0][0][0].$vectorSearch.filter).toEqual({ document: { $eq: 'astronaut' } });
    });

    it('pre-filters documentFilter on a BYO index whose search index does not declare it', async () => {
      const v = makeVector();
      const aggregate = vi
        .fn()
        .mockReturnValueOnce({
          map: () => ({ toArray: async () => ['doc-1'] }),
          toArray: async () => [{ _id: 'doc-1' }],
          async *[Symbol.asyncIterator]() {
            yield { _id: 'doc-1' };
          },
          close: async () => {},
        })
        .mockReturnValueOnce({ toArray: async () => [] });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      // An Atlas index Mastra did not create: no `document` filter field.
      vi.spyOn(v as any, 'getDeclaredFilterPaths').mockResolvedValue(new Set());
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'ops_col',
        searchIndexName: 'external_vec_idx',
        isByo: true,
      });

      await v.query({ indexName: 'precedents', queryVector: [0.1], documentFilter: { $eq: 'astronaut' } });

      // Pushing it would fail server-side with "Path 'document' needs to be indexed as filter".
      const vectorSearch = aggregate.mock.calls[1][0][0].$vectorSearch;
      expect(vectorSearch.filter).toEqual({ _id: { $in: ['doc-1'] } });
      expect(aggregate.mock.calls[0][0][0].$match).toEqual({ document: { $eq: 'astronaut' } });
    });

    it.each([
      ['a $regex operator', { $regex: /astronaut/ }],
      ['a bare RegExp', /astronaut/],
      ['a RegExp inside $in', { $in: [/astronaut/] }],
      ['a RegExp inside $ne', { $ne: /astronaut/ }],
    ])('pre-filters a documentFilter with %s, which $vectorSearch.filter rejects', async (_, documentFilter) => {
      const v = makeVector();
      const aggregate = vi
        .fn()
        .mockReturnValueOnce({
          map: () => ({ toArray: async () => ['doc-1'] }),
          toArray: async () => [{ _id: 'doc-1' }],
          async *[Symbol.asyncIterator]() {
            yield { _id: 'doc-1' };
          },
          close: async () => {},
        })
        .mockReturnValueOnce({ toArray: async () => [] });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
      });

      await v.query({ indexName: 'movies', queryVector: [0.1], documentFilter: documentFilter as any });

      expect(aggregate.mock.calls[0][0][0].$match).toEqual({ document: documentFilter });
      expect(aggregate.mock.calls[1][0][0].$vectorSearch.filter).toEqual({ _id: { $in: ['doc-1'] } });
    });

    it('returns the embedded text as document when a custom path is configured', async () => {
      const v = makeVector();
      const aggregate = stubQuery(v, { model: 'voyage-4', path: 'fullplot' });

      await v.query({ indexName: 'movies', queryText: 'space opera' });

      const projection = aggregate.mock.calls[0][0].at(-1).$project;
      expect(projection.document).toBe('$fullplot');
    });

    it('applies documentFilter to the embedded field when a custom path is configured', async () => {
      const v = makeVector();
      const aggregate = vi
        .fn()
        .mockReturnValueOnce({
          map: () => ({ toArray: async () => ['doc-1'] }),
          toArray: async () => [{ _id: 'doc-1' }],
          async *[Symbol.asyncIterator]() {
            yield { _id: 'doc-1' };
          },
          close: async () => {},
        })
        .mockReturnValueOnce({ toArray: async () => [] });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: { model: 'voyage-4', path: 'fullplot' },
      });

      await v.query({ indexName: 'movies', queryText: 'space opera', documentFilter: { $eq: 'astronaut' } });

      // The embedded field is never a declared filter field, so it is pre-filtered.
      expect(aggregate.mock.calls[0][0][0].$match).toEqual({ fullplot: { $eq: 'astronaut' } });
      expect(aggregate.mock.calls[1][0][0].$vectorSearch.filter).toEqual({ _id: { $in: ['doc-1'] } });
    });

    it('rejects supplying both queryText and queryVector', async () => {
      const v = makeVector();
      stubQuery(v);

      await expect(v.query({ indexName: 'movies', queryText: 'space opera', queryVector: [0.1] })).rejects.toThrow(
        /mutually exclusive/i,
      );
    });

    it('rejects queryText against an index that was not created with autoEmbed', async () => {
      const v = makeVector();
      stubQuery(v, null);

      // Classification matters as much as the message: a caller mistake must stay USER, or
      // callers that branch on category treat it as a MongoDB failure and retry it.
      let caught: any;
      try {
        await v.query({ indexName: 'movies', queryText: 'space opera' });
      } catch (e) {
        caught = e;
      }
      expect(caught.message).toMatch(/autoEmbed/);
      expect(caught.category).toBe('USER');
      expect(caught.id).toMatch(/NOT_AUTO_EMBED/);
      expect(caught.id).not.toMatch(/FAILED/);
    });

    it('rejects includeVector on an autoEmbed index as a USER error', async () => {
      const v = makeVector();
      stubQuery(v);

      let caught: any;
      try {
        await v.query({ indexName: 'movies', queryText: 'space opera', includeVector: true });
      } catch (e) {
        caught = e;
      }
      expect(caught.message).toMatch(/includeVector is not supported/);
      expect(caught.category).toBe('USER');
      expect(caught.id).toMatch(/INVALID_ARGS/);
      expect(caught.id).not.toMatch(/FAILED/);
    });

    it('still rejects a query with neither input', async () => {
      const v = makeVector();
      stubQuery(v);

      await expect(v.query({ indexName: 'movies' })).rejects.toThrow(/queryVector/);
    });

    it('lets a query override the index model', async () => {
      const v = makeVector();
      const aggregate = stubQuery(v);

      await v.query({ indexName: 'movies', queryText: 'space opera', model: 'voyage-4-lite' });

      expect(aggregate.mock.calls[0][0][0].$vectorSearch.model).toBe('voyage-4-lite');
    });

    it('leaves the model out so the index model applies', async () => {
      const v = makeVector();
      const aggregate = stubQuery(v);

      await v.query({ indexName: 'movies', queryText: 'space opera' });

      expect('model' in aggregate.mock.calls[0][0][0].$vectorSearch).toBe(false);
    });

    it('rejects a model override alongside a precomputed vector', async () => {
      const v = makeVector();
      stubQuery(v);

      await expect(v.query({ indexName: 'movies', queryVector: [0.1], model: 'voyage-4-lite' })).rejects.toThrow(
        /model/,
      );
    });

    it('rejects includeVector on an autoEmbed index because no vector is stored', async () => {
      const v = makeVector();
      stubQuery(v);

      await expect(v.query({ indexName: 'movies', queryText: 'space opera', includeVector: true })).rejects.toThrow(
        /includeVector/,
      );
    });
  });

  describe('hybridQuery', () => {
    const makeCursor = (docs: any[]) => ({ toArray: async () => docs });
    const stubHybrid = (v: MongoDBVector, autoEmbed: any = { model: 'voyage-4', path: 'document' }) => {
      const aggregate = vi.fn().mockReturnValue(makeCursor([]));
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'assertRankFusionSupported').mockResolvedValue(undefined);
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        textSearchIndexName: 'movies_search_index',
        autoEmbed,
      });
      return aggregate;
    };

    it('feeds the vector branch a query string while the text branch keeps its own term', async () => {
      const v = makeVector();
      const aggregate = stubHybrid(v);

      await v.hybridQuery({
        indexName: 'movies',
        queryText: 'database connection keeps dropping',
        query: 'ERR_4821',
        paths: ['document'],
      });

      const pipelines = aggregate.mock.calls[0][0][0].$rankFusion.input.pipelines;
      expect(pipelines.vector[0].$vectorSearch.query).toEqual({ text: 'database connection keeps dropping' });
      expect(pipelines.vector[0].$vectorSearch.queryVector).toBeUndefined();
      expect(pipelines.text[0].$search.text.query).toBe('ERR_4821');
    });

    it('lets a hybrid query override the index model for its vector branch', async () => {
      const v = makeVector();
      const aggregate = stubHybrid(v);

      await v.hybridQuery({
        indexName: 'movies',
        queryText: 'lonely in space',
        query: 'Paris',
        paths: ['document'],
        model: 'voyage-4-lite',
      });

      const pipelines = aggregate.mock.calls[0][0][0].$rankFusion.input.pipelines;
      expect(pipelines.vector[0].$vectorSearch.model).toBe('voyage-4-lite');
    });

    it('rejects a hybrid query with neither queryVector nor queryText', async () => {
      const v = makeVector();
      stubHybrid(v);

      await expect(
        v.hybridQuery({ indexName: 'movies', query: 'ERR_4821', paths: ['document'] } as any),
      ).rejects.toThrow(/queryVector/);
    });
  });

  // A second store instance starts with an empty in-memory cache, so it must read the
  // autoEmbed config back from the registry collection.
  describe('registry hydration in a fresh process', () => {
    const stubFromRegistry = (v: MongoDBVector) => {
      const aggregate = vi.fn().mockReturnValue({ toArray: async () => [] });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ aggregate });
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        _id: 'movies',
        indexName: 'movies',
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        allowWrites: true,
        autoEmbed: { model: 'voyage-4', path: 'fullplot' },
      });
      return aggregate;
    };

    it('queries by text using the persisted autoEmbed config', async () => {
      const v = makeVector();
      const aggregate = stubFromRegistry(v);

      await v.query({ indexName: 'movies', queryText: 'space opera' });

      const vectorSearch = aggregate.mock.calls[0][0][0].$vectorSearch;
      expect(vectorSearch.query).toEqual({ text: 'space opera' });
      expect(vectorSearch.path).toBe('fullplot');
    });

    it('accepts a text upsert using the persisted autoEmbed config', async () => {
      const v = makeVector();
      const bulkWrite = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ bulkWrite });
      vi.spyOn(v as any, 'assertWritable').mockResolvedValue(undefined);
      vi.spyOn(v as any, 'readRegistryEntry').mockResolvedValue({
        _id: 'movies',
        indexName: 'movies',
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        allowWrites: true,
        autoEmbed: { model: 'voyage-4', path: 'document' },
      });

      await v.upsert({ indexName: 'movies', documents: ['a lonely astronaut'] });

      expect(bulkWrite.mock.calls[0][0][0].updateOne.update.$set.embedding).toBeUndefined();
    });
  });

  describe('upsert', () => {
    const stubUpsert = (v: MongoDBVector, autoEmbed: any = { model: 'voyage-4', path: 'document' }) => {
      const bulkWrite = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ bulkWrite });
      vi.spyOn(v as any, 'assertWritable').mockResolvedValue(undefined);
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: autoEmbed ?? undefined,
      });
      return bulkWrite;
    };

    it('writes the text without an embedding field', async () => {
      const v = makeVector();
      const bulkWrite = stubUpsert(v);

      await v.upsert({ indexName: 'movies', documents: ['a lonely astronaut'], metadata: [{ year: 1972 }] });

      const update = bulkWrite.mock.calls[0][0][0].updateOne.update.$set;
      expect(update).toEqual({ document: 'a lonely astronaut', metadata: { year: 1972 } });
      expect(update.embedding).toBeUndefined();
    });

    it('writes the text to the configured autoEmbed path', async () => {
      const v = makeVector();
      const bulkWrite = stubUpsert(v, { model: 'voyage-4', path: 'fullplot' });

      await v.upsert({ indexName: 'movies', documents: ['a lonely astronaut'] });

      const update = bulkWrite.mock.calls[0][0][0].updateOne.update.$set;
      expect(update.fullplot).toBe('a lonely astronaut');
      expect(update.document).toBeUndefined();
    });

    it('generates one id per document', async () => {
      const v = makeVector();
      const bulkWrite = stubUpsert(v);

      const ids = await v.upsert({ indexName: 'movies', documents: ['one', 'two', 'three'] });

      expect(ids).toHaveLength(3);
      expect(bulkWrite.mock.calls[0][0]).toHaveLength(3);
    });

    it('does not consult describeIndex, since there is no dimension to validate', async () => {
      const v = makeVector();
      stubUpsert(v);
      const describeIndex = vi.spyOn(v, 'describeIndex');

      await v.upsert({ indexName: 'movies', documents: ['one'] });

      expect(describeIndex).not.toHaveBeenCalled();
    });

    it('rejects vectors supplied alongside documents on an autoEmbed index', async () => {
      const v = makeVector();
      stubUpsert(v);

      await expect(v.upsert({ indexName: 'movies', vectors: [[0.1]], documents: ['one'] })).rejects.toThrow(
        /autoEmbed/,
      );
    });

    it('rejects an empty documents array', async () => {
      const v = makeVector();
      stubUpsert(v);

      await expect(v.upsert({ indexName: 'movies', documents: [] })).rejects.toThrow(/documents/i);
    });

    it('rejects metadata that does not line up with documents', async () => {
      const v = makeVector();
      stubUpsert(v);

      await expect(v.upsert({ indexName: 'movies', documents: ['one', 'two'], metadata: [{ a: 1 }] })).rejects.toThrow(
        /metadata/i,
      );
    });
  });

  describe('describeIndex', () => {
    const stubDescribe = (v: MongoDBVector, definition: any) => {
      const countDocuments = vi.fn().mockResolvedValue(2);
      const listSearchIndexes = vi.fn().mockReturnValue({
        toArray: async () => [{ name: 'movies_vector_index', latestDefinition: definition }],
      });
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ countDocuments, listSearchIndexes });
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: { model: 'voyage-4', path: 'fullplot' },
      });
      return countDocuments;
    };

    it.each(['float', 'scalar', 'binary', 'binaryNoRescore'])(
      'reports no metric for a %s autoEmbed index that declares no similarity',
      async quantization => {
        const v = makeVector();
        // Atlas reports no `similarity` for an autoEmbed index that did not set one, whatever
        // the quantization, so the function it applies cannot be read back.
        stubDescribe(v, {
          fields: [{ type: 'autoEmbed', modality: 'text', path: 'fullplot', model: 'voyage-4', quantization }],
        });

        const stats = await v.describeIndex({ indexName: 'movies' });

        expect(stats.metric).toBeUndefined();
        expect(stats.count).toBe(2);
      },
    );

    it('reports the similarity an autoEmbed index declares', async () => {
      const v = makeVector();
      stubDescribe(v, {
        fields: [
          {
            type: 'autoEmbed',
            modality: 'text',
            path: 'fullplot',
            model: 'voyage-4',
            quantization: 'binary',
            similarity: 'dotProduct',
          },
        ],
      });

      const stats = await v.describeIndex({ indexName: 'movies' });

      expect(stats.metric).toBe('dotproduct');
    });

    it('reads stats from an autoEmbed definition instead of throwing', async () => {
      const v = makeVector();
      stubDescribe(v, {
        fields: [{ type: 'autoEmbed', modality: 'text', path: 'fullplot', model: 'voyage-4', similarity: 'cosine' }],
      });

      const stats = await v.describeIndex({ indexName: 'movies' });

      expect(stats).toMatchObject({ count: 2, metric: 'cosine' });
    });

    it("reports MongoDB's default embedding size when the index does not pin one", async () => {
      const v = makeVector();
      stubDescribe(v, {
        fields: [{ type: 'autoEmbed', modality: 'text', path: 'fullplot', model: 'voyage-4' }],
      });

      expect((await v.describeIndex({ indexName: 'movies' })).dimension).toBe(1024);
    });

    it('reports the pinned embedding size when the index declares one', async () => {
      const v = makeVector();
      stubDescribe(v, {
        fields: [{ type: 'autoEmbed', modality: 'text', path: 'fullplot', model: 'voyage-4', numDimensions: 512 }],
      });

      expect((await v.describeIndex({ indexName: 'movies' })).dimension).toBe(512);
    });

    it('counts documents carrying the embedded text, not an embedding field', async () => {
      const v = makeVector();
      const countDocuments = stubDescribe(v, {
        fields: [{ type: 'autoEmbed', modality: 'text', path: 'fullplot', model: 'voyage-4' }],
      });

      await v.describeIndex({ indexName: 'movies' });

      expect(countDocuments.mock.calls[0][0]).toMatchObject({ fullplot: { $exists: true } });
    });
  });

  describe('updateVector', () => {
    it('rejects a vector update on an autoEmbed index instead of writing a dead field', async () => {
      const v = makeVector();
      vi.spyOn(v as any, 'assertWritable').mockResolvedValue(undefined);
      vi.spyOn(v as any, 'getCollection').mockResolvedValue({ updateOne: vi.fn() });
      vi.spyOn(v as any, 'resolveIndexTarget').mockResolvedValue({
        collectionName: 'movies',
        searchIndexName: 'movies_vector_index',
        isByo: false,
        autoEmbed: { model: 'voyage-4', path: 'document' },
      });

      await expect(v.updateVector({ indexName: 'movies', id: '1', update: { vector: [0.1, 0.2] } })).rejects.toThrow(
        /autoEmbed/,
      );
    });
  });
});

// ─── Live Automated Embedding ────────────────────────────────────────────────────────────
// These write documents and consume Voyage AI embedding tokens, so they need an explicit
// opt-in as well as credentials:
//   TEST_MONGODB_AUTOEMBEDDING=1 pnpm --filter @mastra/mongodb test
//
// Against Atlas: set MONGODB_AUTOEMBED_URL to a cluster connection string.
// Against the local container: set VOYAGE_API_KEY and ATLAS_LOCAL_TAG=preview, then recreate
// the container. The pinned image has no autoEmbed support.
const AUTOEMBED_URL = process.env.MONGODB_AUTOEMBED_URL;
const VOYAGE_API_KEY = process.env.VOYAGE_API_KEY;
const describeAutoEmbed =
  process.env.TEST_MONGODB_AUTOEMBEDDING === '1' && (AUTOEMBED_URL || VOYAGE_API_KEY) ? describe : describe.skip;

describeAutoEmbed('MongoDBVector Automated Embedding (live)', () => {
  const indexName = `autoembed_movies_${Date.now()}`;
  const autoEmbedUri = AUTOEMBED_URL || uri;
  let store: MongoDBVector;

  const movies = [
    'A lonely astronaut adrift near a strange ocean planet, haunted by his memories.',
    'A crew of thieves robs a bank vault in the middle of Paris.',
    'Explorers travel through a wormhole in deep space to save humanity.',
  ];
  const metadata = [{ year: 1972 }, { year: 2001 }, { year: 2014 }];

  // Voyage enforces per-minute token limits, and the lower AI tiers are easy to hit with
  // back-to-back queries. Retry rather than fail the assertion.
  const retryOnRateLimit = async <T>(operation: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await operation();
      } catch (error: any) {
        const rateLimited = /rate limit/i.test(String(error?.message ?? '') + String(error?.cause?.message ?? ''));
        if (!rateLimited || attempt >= 5) throw error;
        await new Promise(resolve => setTimeout(resolve, 15000 * (attempt + 1)));
      }
    }
  };

  // Embeddings are generated asynchronously after the write, so a query can legitimately
  // return nothing for a while after the index reports READY.
  const queryUntilPopulated = async (text: string) => {
    let results: Awaited<ReturnType<MongoDBVector['query']>> = [];
    await waitForSync(
      store,
      indexName,
      async () => {
        results = await retryOnRateLimit(() => store.query({ indexName, queryText: text, topK: 3 }));
        return results.length > 0;
      },
      300000,
      5000,
    );
    return results;
  };

  beforeAll(async () => {
    store = new MongoDBVector({ id: 'autoembed', uri: autoEmbedUri, dbName });
    await store.connect();
    try {
      await createIndexAndWait(store, { indexName, autoEmbed: { model: 'voyage-4' }, filterFields: ['year'] }, 300000);
    } catch (error: any) {
      if (/not registered|unrecognized field/i.test(String(error?.cause?.message ?? error?.message ?? ''))) {
        throw new Error(
          'This deployment cannot create autoEmbed indexes. Point MONGODB_AUTOEMBED_URL at an Atlas cluster, ' +
            'or set ATLAS_LOCAL_TAG=preview and recreate the container.',
          { cause: error },
        );
      }
      throw error;
    }
    await store.upsert({ indexName, documents: movies, metadata });
  }, 600000);

  afterAll(async () => {
    await store.deleteIndex({ indexName }).catch(() => {});
    await store.disconnect();
  });

  it('writes plain text with no embedding field in the document', async () => {
    const doc = await store['db'].collection(indexName).findOne({ document: movies[0] });
    expect(doc).toBeTruthy();
    expect(doc?.embedding).toBeUndefined();
  });

  it('ranks by meaning for a query string the server embeds', async () => {
    const results = await queryUntilPopulated('space opera about isolation');
    expect(results[0]?.document).toBe(movies[0]);
  });

  it('applies a metadata pre-filter to a text query', async () => {
    await queryUntilPopulated('space opera about isolation');
    const results = await retryOnRateLimit(() =>
      store.query({
        indexName,
        queryText: 'space opera about isolation',
        topK: 3,
        filter: { year: { $gt: 2000 } },
      }),
    );
    expect(results.length).toBeGreaterThan(0);
    expect(results.every(r => (r.metadata?.year as number) > 2000)).toBe(true);
  });

  it('fuses a server-embedded vector branch with a BM25 branch', async () => {
    await queryUntilPopulated('space opera about isolation');
    const results = await retryOnRateLimit(() =>
      store.hybridQuery({
        indexName,
        queryText: 'space opera about isolation',
        query: 'Paris',
        paths: ['document'],
        topK: 3,
      }),
    );
    expect(results.length).toBeGreaterThan(0);
  });

  it('honours a query-time model override from the same family', async () => {
    await queryUntilPopulated('space opera about isolation');
    const results = await retryOnRateLimit(() =>
      store.query({ indexName, queryText: 'space opera about isolation', model: 'voyage-4-lite', topK: 3 }),
    );
    expect(results.length).toBeGreaterThan(0);
  });

  it("surfaces MongoDB's rejection of an incompatible model", async () => {
    await expect(
      retryOnRateLimit(() => store.query({ indexName, queryText: 'space opera', model: 'voyage-code-3', topK: 3 })),
    ).rejects.toThrow(/not compatible/);
  });

  it('reports stats for an autoEmbed index', async () => {
    const stats = await store.describeIndex({ indexName });
    expect(stats.count).toBe(movies.length);
    expect(stats.dimension).toBe(1024);
  });
});

// SDAP review hardening: writes, prototype safety and error messages, against a real cluster.
describe('MongoDBVector SDAP hardening', () => {
  const opsCol = 'sdap_ops';
  const byoIdx = 'sdap_byo';
  const managedIdx = 'sdap_managed';
  let v: MongoDBVector;
  const commands: { name: string; command: any }[] = [];

  beforeAll(async () => {
    // monitorCommands lets the tests assert on what actually went over the wire.
    v = new MongoDBVector({ uri, dbName, id: 'mongodb-sdap', options: { monitorCommands: true } });
    await v.connect();
    await waitForAtlasSearchReady(v);
    (v as any).client.on('commandStarted', (e: any) => commands.push({ name: e.commandName, command: e.command }));

    const col = v['db'].collection(opsCol);
    await col.deleteMany({});
    await col.insertMany([
      { _id: 'a', embedding: [1, 0, 0, 0], lane: 'clean' },
      { _id: 'b', embedding: [0, 1, 0, 0], lane: 'fraud' },
    ] as any[]);
    await v.createIndex({ indexName: byoIdx, dimension: 4, collectionName: opsCol, allowWrites: true });
    await createIndexAndWait(v, { indexName: managedIdx, dimension: 4 });
    await v.waitForIndexReady({ indexName: byoIdx, timeoutMs: 60000 });
  }, 500000);

  afterAll(async () => {
    await v.deleteIndex({ indexName: byoIdx }).catch(() => {});
    await v.deleteIndex({ indexName: managedIdx }).catch(() => {});
    await dropCollectionWithSearchIndexes(v['db'], opsCol).catch(() => {});
    await v.disconnect();
  });

  // countDocuments runs as an aggregate ending in a { $group: { n: { $sum: 1 } } } stage.
  const countCommands = () =>
    commands.filter(
      c => c.name === 'count' || (c.name === 'aggregate' && c.command.pipeline?.some((s: any) => s.$group?.n)),
    );

  it('upsert and updateVector validate dimensions without counting the collection (PENGINT-278)', async () => {
    commands.length = 0;
    await v.upsert({ indexName: managedIdx, vectors: [[1, 0, 0, 0]], ids: ['w1'] });
    await v.updateVector({ indexName: managedIdx, id: 'w1', update: { vector: [0, 1, 0, 0] } });
    expect(countCommands()).toHaveLength(0);

    // Dimension validation still runs off the index definition.
    await expect(v.upsert({ indexName: managedIdx, vectors: [[1, 0]], ids: ['w2'] })).rejects.toThrow(
      /invalid dimension 2. Expected 4/,
    );

    // describeIndex still reports the exact count.
    commands.length = 0;
    const stats = await v.describeIndex({ indexName: managedIdx });
    expect(stats).toMatchObject({ dimension: 4, count: 1, metric: 'cosine' });
    expect(countCommands()).toHaveLength(1);
  });

  it('stores a __proto__ metadata key as data instead of changing the prototype (PENGINT-279)', async () => {
    const metadata = JSON.parse('{"__proto__":{"polluted":true},"category":"a"}');
    await v.upsert({ indexName: managedIdx, vectors: [[1, 0, 0, 0]], ids: ['p1'], metadata: [metadata] });

    const stored = await v['db'].collection(managedIdx).findOne({ _id: 'p1' as any });
    expect(Object.keys(stored!.metadata)).toEqual(['__proto__', 'category']);
    expect(Object.getPrototypeOf(stored!.metadata)).toBe(Object.prototype);
    expect(({} as any).polluted).toBeUndefined();

    await v.updateVector({ indexName: managedIdx, id: 'p1', update: { metadata } });
    const updated = await v['db'].collection(managedIdx).findOne({ _id: 'p1' as any });
    expect(Object.keys(updated!.metadata)).toEqual(['__proto__', 'category']);
  });

  it('matches an own __proto__ metadata key written by upsert', async () => {
    await v.upsert({
      indexName: managedIdx,
      vectors: [[1, 0, 0, 0]],
      ids: ['proto-match'],
      metadata: [JSON.parse('{"__proto__":"match"}')],
    });
    await waitForSync(v, managedIdx, async () => {
      const rows = await v.query({ indexName: managedIdx, queryVector: [1, 0, 0, 0], topK: 10 });
      return rows.some(row => row.id === 'proto-match');
    });

    for (const filter of [JSON.parse('{"__proto__":"match"}'), { $and: [JSON.parse('{"__proto__":"match"}')] }]) {
      const rows = await v.query({ indexName: managedIdx, queryVector: [1, 0, 0, 0], filter });
      expect(rows.map(row => row.id)).toEqual(['proto-match']);
    }
    const rootMatches = await v.query({
      indexName: managedIdx,
      queryVector: [1, 0, 0, 0],
      filter: JSON.parse('{"__proto__":"match"}'),
      metadataMode: 'document',
    });
    expect(rootMatches).toEqual([]);
  });

  it('a __proto__ filter key never widens a query to every document (PENGINT-279)', async () => {
    // No document has a `__proto__` field, so the filter must match nothing. Before the fix the
    // key was dropped, the filter became {} and the query returned every document.
    const filter = JSON.parse('{"__proto__":"x"}');
    const query = (metadataMode: 'field' | 'document') =>
      v.query({ indexName: byoIdx, queryVector: [1, 0, 0, 0], topK: 10, filter, metadataMode });
    await waitForSync(
      v,
      byoIdx,
      async () => (await v.query({ indexName: byoIdx, queryVector: [1, 0, 0, 0] })).length === 2,
    );

    expect(await query('document')).toEqual([]);
    expect(await query('field')).toEqual([]);
  });

  it('names the physical collection when the search index is missing (PENGINT-286)', async () => {
    await v['db'].collection('sdap_other').insertOne({ _id: 'x' } as any);
    try {
      await v.createIndex({ indexName: 'sdap_missing', dimension: 4, collectionName: 'sdap_other' });
      // Simulate an index dropped outside Mastra.
      await v['db'].collection('sdap_other').dropSearchIndex('sdap_missing_vector_index');
      await waitForCondition(
        async () => (await v['db'].collection('sdap_other').listSearchIndexes().toArray()).length === 0,
        30000,
      );
      const error = await v.describeIndex({ indexName: 'sdap_missing' }).catch(e => e);
      expect(error.message).toContain('does not exist on collection "sdap_other"');
      expect(error.details).toMatchObject({ indexName: 'sdap_missing', collectionName: 'sdap_other' });
    } finally {
      await v.deleteIndex({ indexName: 'sdap_missing' }).catch(() => {});
      await dropCollectionWithSearchIndexes(v['db'], 'sdap_other').catch(() => {});
    }
  });
});

// PENGINT-280/281: Mastra only drops or modifies search indexes and collections it created, and a
// failed creation leaves no registry entry behind.
describe('MongoDBVector index ownership', () => {
  // Atlas Local keeps a dropped collection's search indexes, so every run uses fresh names.
  const run = Date.now();
  const col = `own_ops_${run}`;
  const managed = `own_managed_${run}`;
  const failing = `own_fail_${run}`;
  let v: MongoDBVector;
  const registry = () => v['db'].collection('__mastra_vector_indexes__');
  const searchIndexNames = async (name: string) =>
    (await v['db'].collection(name).listSearchIndexes().toArray()).map(i => i.name);
  // Atlas drops search indexes asynchronously; poll until the name is gone.
  const gone = (name: string, index: string) =>
    waitForCondition(async () => !(await searchIndexNames(name)).includes(index), 30000);
  const fresh = () => new MongoDBVector({ uri, dbName, id: 'mongodb-own-fresh' });

  beforeAll(async () => {
    v = new MongoDBVector({ uri, dbName, id: 'mongodb-own' });
    await v.connect();
    await waitForAtlasSearchReady(v);
  }, 500000);

  beforeEach(async () => {
    for (const name of [col, managed, failing]) {
      await dropCollectionWithSearchIndexes(v['db'], name).catch(() => {});
    }
    await registry().deleteMany({ _id: { $in: ['own_byo', managed, failing] as any[] } });
    await v['db'].collection(col).insertOne({ _id: 'a', embedding: [1, 0, 0, 0], note: 'n' } as any);
    (v as any).indexTargets.clear();
    (v as any).collections.clear();
  });

  afterAll(async () => {
    try {
      for (const name of [col, managed, failing]) {
        await dropCollectionWithSearchIndexes(v['db'], name).catch(() => {});
      }
      await registry().deleteMany({ _id: { $in: ['own_byo', managed, failing] as any[] } });
    } finally {
      await v.disconnect();
    }
  });

  it("keeps a caller's existing vector index when a BYO registration on it is deleted", async () => {
    await v['db'].collection(col).createSearchIndex({
      name: 'caller_vec',
      type: 'vectorSearch',
      // Exactly the definition createIndex sends: the server then answers createIndex's own
      // create with success, which must not be mistaken for Mastra having built the index.
      definition: {
        fields: [
          { type: 'vector', path: 'embedding', numDimensions: 4, similarity: 'cosine' },
          { type: 'filter', path: '_id' },
          { type: 'filter', path: 'document' },
        ],
      },
    });
    await v.createIndex({ indexName: 'own_byo', dimension: 4, collectionName: col, searchIndexName: 'caller_vec' });

    await v.deleteIndex({ indexName: 'own_byo' });

    expect(await searchIndexNames(col)).toContain('caller_vec');
    expect(await v['db'].collection(col).countDocuments()).toBe(1);
    expect(await registry().findOne({ _id: 'own_byo' as any })).toBeNull();
  });

  it('drops a vector index it created, from a fresh instance after a repeated createIndex', async () => {
    await v.createIndex({ indexName: 'own_byo', dimension: 4, collectionName: col, searchIndexName: 'own_vec' });
    // The repeat hits IndexAlreadyExists and must not downgrade ownership.
    await v.createIndex({ indexName: 'own_byo', dimension: 4, collectionName: col, searchIndexName: 'own_vec' });

    const other = fresh();
    try {
      await other.deleteIndex({ indexName: 'own_byo' });
    } finally {
      await other.disconnect();
    }

    expect(await gone(col, 'own_vec')).toBe(true);
    expect(await v['db'].collection(col).countDocuments()).toBe(1);
  });

  it('keeps the indexes of a registration written before ownership was recorded', async () => {
    await v.createIndex({ indexName: 'own_byo', dimension: 4, collectionName: col, searchIndexName: 'own_vec' });
    await registry().updateOne({ _id: 'own_byo' as any }, { $unset: { ownsVectorIndex: '', ownsCollection: '' } });

    const other = fresh();
    try {
      await other.deleteIndex({ indexName: 'own_byo' });
    } finally {
      await other.disconnect();
    }

    expect(await searchIndexNames(col)).toContain('own_vec');
  });

  it("does not modify a caller's existing text index, and refuses a different mapping", async () => {
    await v['db'].collection(col).createSearchIndex({
      name: 'caller_text',
      type: 'search',
      definition: { mappings: { dynamic: false, fields: { note: { type: 'string' } } } },
    });
    await v.createIndex({ indexName: 'own_byo', dimension: 4, collectionName: col, searchIndexName: 'own_vec' });

    const conflict = await v
      .createSearchIndex({ indexName: 'own_byo', fields: ['title'], searchIndexName: 'caller_text' })
      .catch(e => e);
    expect(conflict.id).toMatch(/CREATE_SEARCH_INDEX.*CONFLICT/);
    expect(conflict.category).toBe('USER');
    // The failed call left the registration as it was.
    expect((await registry().findOne({ _id: 'own_byo' as any }))?.textSearchIndexName).toBeUndefined();

    // Same fields: attach without touching it.
    await v.createSearchIndex({ indexName: 'own_byo', fields: ['note'], searchIndexName: 'caller_text' });
    const [text] = await v['db'].collection(col).listSearchIndexes('caller_text').toArray();
    expect(Object.keys((text as any).latestDefinition.mappings.fields)).toEqual(['note']);

    await v.deleteIndex({ indexName: 'own_byo' });
    expect(await gone(col, 'own_vec')).toBe(true);
    expect(await searchIndexNames(col)).toContain('caller_text');
  });

  it('does not drop an existing collection that a managed createIndex adopted', async () => {
    await v['db'].collection(managed).insertOne({ _id: 'keep', embedding: [1, 0, 0, 0] } as any);

    await v.createIndex({ indexName: managed, dimension: 4 });
    await v.deleteIndex({ indexName: managed });

    expect(await v['db'].collection(managed).countDocuments()).toBe(1);
    // The indexes Mastra created on it are removed.
    expect(await gone(managed, `${managed}_vector_index`)).toBe(true);
    expect(await gone(managed, `${managed}_search_index`)).toBe(true);
  });

  it('still drops a managed collection it created', async () => {
    await v.createIndex({ indexName: managed, dimension: 4 });
    await v.deleteIndex({ indexName: managed });
    expect(await v['db'].listCollections({ name: managed }).hasNext()).toBe(false);
  });

  it('leaves no registration or collection behind when vector index creation fails, and a retry converges', async () => {
    // Atlas rejects numDimensions above 8192.
    await expect(v.createIndex({ indexName: failing, dimension: 9000 })).rejects.toThrow(/numDimensions/);

    expect(await registry().findOne({ _id: failing as any })).toBeNull();
    expect(await v['db'].listCollections({ name: failing }).hasNext()).toBe(false);
    expect(await v.listIndexes()).not.toContain(failing);

    await v.createIndex({ indexName: failing, dimension: 4 });
    expect(await registry().findOne({ _id: failing as any })).toMatchObject({ ownsVectorIndex: true });
    await v.deleteIndex({ indexName: failing });
  });

  it('restores a working registration when text index creation fails', async () => {
    await v.createIndex({ indexName: 'own_byo', dimension: 4, collectionName: col, searchIndexName: 'own_vec' });
    await v.createSearchIndex({ indexName: 'own_byo', searchIndexName: 'own_text' });
    const before = await registry().findOne({ _id: 'own_byo' as any });

    let failed = false;
    (v as any).testHooks = {
      createSearchIndexesCommand: async (_cmd: unknown, run: () => Promise<unknown>) => {
        if (failed) return run();
        failed = true;
        // A server refusal: the create is known not to have happened, so the rename is rolled back.
        throw new MongoServerError({ code: 2, codeName: 'BadValue', errmsg: 'injected' });
      },
    };
    try {
      await expect(
        v.createSearchIndex({ indexName: 'own_byo', fields: ['note'], searchIndexName: 'own_text_2' }),
      ).rejects.toThrow(/injected/);
    } finally {
      (v as any).testHooks = undefined;
    }
    // The failure came from the injected refusal, not from something earlier.
    expect(failed).toBe(true);

    const after = await registry().findOne({ _id: 'own_byo' as any });
    expect(after).toEqual({ ...before, rev: before!.rev + 2, claimToken: after?.claimToken });
    expect(after?.claimToken).not.toBe(before?.claimToken);
    // The in-process cache does not serve the failed target either.
    expect((await (v as any).resolveIndexTarget('own_byo')).textSearchIndexName).toBe('own_text');

    // A retry converges and the new index is recorded as owned.
    await v.createSearchIndex({ indexName: 'own_byo', fields: ['note'], searchIndexName: 'own_text_2' });
    expect(await registry().findOne({ _id: 'own_byo' as any })).toMatchObject({
      textSearchIndexName: 'own_text_2',
      ownsTextIndex: true,
    });
    await v.deleteIndex({ indexName: 'own_byo' });
  });
});

// PENGINT-282: filters on a BYO collection can run inside $vectorSearch, and the fallback that
// loads candidate _ids into memory is bounded.
describe('MongoDBVector pre-filter bounds', () => {
  const run = Date.now();
  const col = `bound_ops_${run}`;
  const idx = `bound_${run}`;
  let v: MongoDBVector;
  const commands: any[] = [];

  beforeAll(async () => {
    v = new MongoDBVector({ uri, dbName, id: 'mongodb-bound', options: { monitorCommands: true } });
    await v.connect();
    await waitForAtlasSearchReady(v);
    (v as any).client.on('commandStarted', (e: any) => e.commandName === 'aggregate' && commands.push(e.command));
    await v['db'].collection(col).insertMany([
      { _id: 'a', embedding: [1, 0, 0, 0], amount: 100, lane: 'clean', note: 'refund', document: 'refund a' },
      { _id: 'b', embedding: [0, 1, 0, 0], amount: 5000, lane: 'fraud', note: 'refund', document: 'refund b' },
    ] as any[]);
    await v.createIndex({ indexName: idx, dimension: 4, collectionName: col, filterFields: ['lane'] });
    await v.waitForIndexReady({ indexName: idx, timeoutMs: 60000 });
    await v.createSearchIndex({ indexName: idx, waitUntilReady: true });
    await waitForSync(v, idx, async () => (await v.query({ indexName: idx, queryVector: [1, 0, 0, 0] })).length === 2);
  }, 500000);

  afterAll(async () => {
    await v.deleteIndex({ indexName: idx }).catch(() => {});
    await dropCollectionWithSearchIndexes(v['db'], col).catch(() => {});
    await v.disconnect();
  });

  it('runs a document-mode filter on a declared root field inside $vectorSearch', async () => {
    const [def] = await v['db'].collection(col).listSearchIndexes(`${idx}_vector_index`).toArray();
    expect((def as any).latestDefinition.fields).toContainEqual({ type: 'filter', path: 'lane' });

    commands.length = 0;
    const res = await v.query({
      indexName: idx,
      queryVector: [1, 0, 0, 0],
      filter: { lane: 'fraud' },
      metadataMode: 'document',
    });

    expect(res.map(r => r.id)).toEqual(['b']);
    // One aggregate, the $vectorSearch itself, carrying the filter: no candidate _id pass.
    expect(commands).toHaveLength(1);
    expect(commands[0].pipeline[0].$vectorSearch.filter).toEqual({ lane: 'fraud' });
  });

  it('bounds candidate BSON bytes for query and both hybrid query forms', async () => {
    const statics = MongoDBVector as any;
    const budget = statics.MAX_PREFILTER_ID_BYTES;
    const longIds = ['c', 'd'].map(prefix => prefix + 'x'.repeat(4096));
    await v['db']
      .collection(col)
      .insertMany(longIds.map(_id => ({ _id, embedding: [1, 0, 0, 0], amount: 9000, note: 'refund' })) as any[]);
    statics.MAX_PREFILTER_ID_BYTES = 8192;
    try {
      const filter = { amount: 9000 };
      const errors = [
        await v.query({ indexName: idx, queryVector: [1, 0, 0, 0], filter, metadataMode: 'document' }).catch(e => e),
        await v
          .hybridQuery({
            indexName: idx,
            queryVector: [1, 0, 0, 0],
            query: 'refund',
            paths: ['note'],
            filter,
            metadataMode: 'document',
          })
          .catch(e => e),
        await v
          .hybridQuery({
            indexName: idx,
            filter,
            vector: { queryVector: [1, 0, 0, 0] },
            text: { query: 'refund', paths: ['note'] },
          })
          .catch(e => e),
      ];
      for (const [i, error] of errors.entries()) {
        expect(error.id).toMatch(i === 0 ? /QUERY.*TOO_MANY_CANDIDATES/ : /HYBRID_QUERY.*TOO_MANY_CANDIDATES/);
        expect(error.category).toBe('USER');
        expect(error.details).toMatchObject({ maxCandidateBytes: 8192 });
      }
      const rows = await v.query({
        indexName: idx,
        queryVector: [1, 0, 0, 0],
        filter: { amount: 100 },
        metadataMode: 'document',
      });
      expect(rows.map(row => row.id)).toEqual(['a']);
    } finally {
      statics.MAX_PREFILTER_ID_BYTES = budget;
      await v['db'].collection(col).deleteMany({ _id: { $in: longIds } } as any);
    }
  });

  it('fails with a USER error instead of loading an oversized candidate list', async () => {
    const statics = MongoDBVector as any;
    const max = statics.MAX_PREFILTER_CANDIDATES;
    statics.MAX_PREFILTER_CANDIDATES = 1;
    try {
      // `amount` is not declared, so the filter falls back to loading candidate _ids.
      const tooMany = { amount: { $gte: 0 } };
      const queryError = await v
        .query({ indexName: idx, queryVector: [1, 0, 0, 0], filter: tooMany, metadataMode: 'document' })
        .catch(e => e);
      expect(queryError.id).toMatch(/QUERY.*TOO_MANY_CANDIDATES/);
      expect(queryError.category).toBe('USER');

      const hybridError = await v
        .hybridQuery({
          indexName: idx,
          queryVector: [1, 0, 0, 0],
          query: 'refund',
          paths: ['note'],
          filter: tooMany,
          metadataMode: 'document',
        })
        .catch(e => e);
      expect(hybridError.id).toMatch(/HYBRID_QUERY.*TOO_MANY_CANDIDATES/);

      // PR #30067 review: a pushable filter narrows the fallback too. The regex alone matches both
      // documents, past the cap of 1; with `lane` it matches one, so the query must succeed.
      const narrowed = await v.query({
        indexName: idx,
        queryVector: [1, 0, 0, 0],
        filter: { lane: 'fraud' },
        documentFilter: { $regex: '^refund' },
        metadataMode: 'document',
      });
      expect(narrowed.map(r => r.id)).toEqual(['b']);

      // A fallback within the limit still works.
      const res = await v.query({
        indexName: idx,
        queryVector: [1, 0, 0, 0],
        filter: { amount: 100 },
        metadataMode: 'document',
      });
      expect(res.map(r => r.id)).toEqual(['a']);
    } finally {
      statics.MAX_PREFILTER_CANDIDATES = max;
    }
  });
});

// PR #30067 review: pointing an index at another existing search index kept the filter paths
// cached for the old one, so a filter on a path the new index lacks was pushed down and failed.
describe('MongoDBVector retarget to an existing search index', () => {
  it('stops pushing down a filter the new index does not declare', async () => {
    const v = new MongoDBVector({ uri, dbName, id: 'mongodb-retarget' });
    await v.connect();
    await waitForAtlasSearchReady(v);
    const run = Date.now();
    const col = `retarget_${run}`;
    const idx = `retarget_${run}`;
    try {
      await v['db'].collection(col).insertMany([
        { _id: 'a', embedding: [1, 0, 0, 0], lane: 'clean' },
        { _id: 'b', embedding: [0, 1, 0, 0], lane: 'fraud' },
      ] as any[]);
      await v.createIndex({ indexName: idx, dimension: 4, collectionName: col, filterFields: ['lane'] });
      await v.waitForIndexReady({ indexName: idx, timeoutMs: 60000 });
      await v['db'].collection(col).createSearchIndex({
        name: 'plain',
        type: 'vectorSearch',
        // `_id` declared as the docs require of a BYO index; `lane` deliberately not.
        definition: {
          fields: [
            { type: 'vector', path: 'embedding', numDimensions: 4, similarity: 'cosine' },
            { type: 'filter', path: '_id' },
          ],
        },
      });
      await v.createIndex({ indexName: idx, dimension: 4, collectionName: col, searchIndexName: 'plain' });
      await v.waitForIndexReady({ indexName: idx, timeoutMs: 60000 });
      await waitForSync(
        v,
        idx,
        async () => (await v.query({ indexName: idx, queryVector: [1, 0, 0, 0] })).length === 2,
      );

      const res = await v.query({
        indexName: idx,
        queryVector: [1, 0, 0, 0],
        filter: { lane: 'fraud' },
        metadataMode: 'document',
      });
      expect(res.map(r => r.id)).toEqual(['b']);
    } finally {
      await v.deleteIndex({ indexName: idx }).catch(() => {});
      await dropCollectionWithSearchIndexes(v['db'], col).catch(() => {});
      await v.disconnect();
    }
  }, 300000);
});

// PR #30067 review: a refresh that conflicted with the registered collection used to create
// the collection it resolved to before refusing, leaving an empty collection behind.
describe('MongoDBVector refused retarget', () => {
  it('creates no collection when the index is registered against another one', async () => {
    const v = new MongoDBVector({ uri, dbName, id: 'mongodb-refused-retarget' });
    await v.connect();
    const run = Date.now();
    const byo = `ops_${run}`;
    const idx = `movies_${run}`;
    try {
      await v['db'].collection(byo).insertOne({ _id: 'a', embedding: [1, 0, 0, 0] } as any);
      await v.createIndex({ indexName: idx, dimension: 4, collectionName: byo });
      const err = await v.createIndex({ indexName: idx, dimension: 4 }).catch(e => e);
      expect(err?.id).toBe('MASTRA_VECTOR_MONGODB_CREATE_INDEX_CONFLICT');
      expect(await v['db'].listCollections({ name: idx }).hasNext()).toBe(false);
    } finally {
      await v.deleteIndex({ indexName: idx }).catch(() => {});
      await dropCollectionWithSearchIndexes(v['db'], byo).catch(() => {});
      await dropCollectionWithSearchIndexes(v['db'], idx).catch(() => {});
      await v.disconnect();
    }
  }, 120000);
});

// PR #30067 review: with the client option `ignoreUndefined`, an undefined registry field was stored
// as `{}`, so a client-embedded index read back as an auto-embedding one.
describe('MongoDBVector with ignoreUndefined', () => {
  it('creates, describes and deletes an index', async () => {
    const v = new MongoDBVector({ uri, dbName, id: 'mongodb-ignore-undefined', options: { ignoreUndefined: true } });
    await v.connect();
    const idx = `ign_${Date.now()}`;
    try {
      await v.createIndex({ indexName: idx, dimension: 4 });
      const entry = await v['db'].collection('__mastra_vector_indexes__').findOne({ _id: idx as any });
      expect(entry?.dimension).toBe(4);
      expect(entry?.autoEmbed ?? null).toBeNull();
      expect((await v.describeIndex({ indexName: idx })).dimension).toBe(4);
      await v.deleteIndex({ indexName: idx });
      expect(await v['db'].listCollections({ name: idx }).hasNext()).toBe(false);
    } finally {
      await dropCollectionWithSearchIndexes(v['db'], idx).catch(() => {});
      await v.disconnect();
    }
  });
});

// Sequences from the security review of the ownership change: none of them may drop or modify
// a collection or search index Mastra did not create.
describe('MongoDBVector ownership review regressions', () => {
  const run = Date.now();
  let v: MongoDBVector;
  const others: MongoDBVector[] = [];
  const created: string[] = [];
  const instance = async () => {
    const o = new MongoDBVector({ uri, dbName, id: 'mongodb-own-review' });
    await o.connect();
    others.push(o);
    return o;
  };
  const indexNames = async (name: string) =>
    (await v['db'].collection(name).listSearchIndexes().toArray()).map(i => i.name);
  const callerCollection = async (name: string) => {
    created.push(name);
    await v['db'].collection(name).insertOne({ _id: 'keep', embedding: [1, 0, 0, 0] } as any);
  };
  const callerVectorIndex = (col: string, name: string) =>
    v['db'].collection(col).createSearchIndex({
      name,
      type: 'vectorSearch',
      definition: { fields: [{ type: 'vector', path: 'embedding', numDimensions: 4, similarity: 'cosine' }] },
    });

  beforeAll(async () => {
    v = new MongoDBVector({ uri, dbName, id: 'mongodb-own-review-main' });
    await v.connect();
    await waitForAtlasSearchReady(v);
  }, 500000);

  afterAll(async () => {
    for (const name of created) {
      await dropCollectionWithSearchIndexes(v['db'], name).catch(() => {});
      await v['db']
        .collection('__mastra_vector_indexes__')
        .deleteOne({ _id: name as any })
        .catch(() => {});
    }
    await Promise.all(others.map(o => o.disconnect()));
    await v.disconnect();
  });

  it("a repeated deleteIndex never drops a caller's collection that carries <indexName>_vector_index", async () => {
    // BYO index named after its collection, on a vector index the caller already had.
    const name = `twice_${run}`;
    await callerCollection(name);
    await callerVectorIndex(name, `${name}_vector_index`);
    await v.createIndex({ indexName: name, dimension: 4, collectionName: name });

    await v.deleteIndex({ indexName: name });
    // A retry, or another process: the registration is gone now.
    await expect(v.deleteIndex({ indexName: name })).rejects.toThrow();

    expect(await v['db'].collection(name).countDocuments()).toBe(1);
    expect(await indexNames(name)).toContain(`${name}_vector_index`);
  });

  it("pointing a registration at a caller's existing vector index does not carry ownership over", async () => {
    const col = `rename_${run}`;
    await callerCollection(col);
    await callerVectorIndex(col, 'caller_vs');
    await v.createIndex({ indexName: col, dimension: 4, collectionName: col, searchIndexName: 'mastra_vs' });
    await v.createIndex({ indexName: col, dimension: 4, collectionName: col, searchIndexName: 'caller_vs' });

    expect((await v['db'].collection('__mastra_vector_indexes__').findOne({ _id: col as any }))?.ownsVectorIndex).toBe(
      false,
    );
    await v.deleteIndex({ indexName: col });
    expect(await indexNames(col)).toContain('caller_vs');
  });

  it("a stale cache in another instance never drops a collection re-registered as the caller's", async () => {
    const name = `stale_${run}`;
    created.push(name);
    const a = await instance();
    const b = await instance();
    // A caches the managed registration it created.
    await a.createIndex({ indexName: name, dimension: 4 });
    // B deletes it; then the name is reused for a caller's own collection.
    await b.deleteIndex({ indexName: name });
    await waitForCondition(async () => !(await v['db'].listCollections({ name }).hasNext()), 30000);
    await v['db'].collection(name).insertOne({ _id: 'keep', embedding: [1, 0, 0, 0] } as any);
    await b.createIndex({ indexName: name, dimension: 4, collectionName: name, searchIndexName: `${name}_byo` });

    await a.deleteIndex({ indexName: name });

    expect(await v['db'].collection(name).countDocuments()).toBe(1);
  });
});

// ─── hybridQuery with per-branch options (NODE-7937) ─────────────────────────────────────
// Three articles: "password-reset" is the only keyword match for "password", and the query
// vector [1, 0, 0, 0] ranks "overdue-invoice", then "password-reset", then "spreadsheet-sort".
const ARTICLE_IDS = ['password-reset', 'overdue-invoice', 'spreadsheet-sort'];
const ARTICLES = [
  'To reset your password, open account settings and request a password reset email.',
  'Pay an overdue invoice by opening billing settings and selecting the unpaid invoice.',
  'Sort a spreadsheet by selecting a column and choosing ascending or descending order.',
];
const CATEGORIES = ['account', 'billing', 'spreadsheet'];
const ARTICLE_VECTORS = [
  [0.8, 0.6, 0, 0],
  [1, 0, 0, 0],
  [0, 0, 1, 0],
];

/** Managed collection: the store creates it, and the article text lives in `document`. */
async function seedManaged(store: MongoDBVector, indexName: string, { autoEmbed = false } = {}) {
  await store.createIndex({ indexName, ...(autoEmbed ? { autoEmbed: { model: 'voyage-4' } } : { dimension: 4 }) });
  await store.upsert({
    indexName,
    ids: ARTICLE_IDS,
    documents: ARTICLES,
    metadata: CATEGORIES.map(category => ({ category })),
    ...(autoEmbed ? {} : { vectors: ARTICLE_VECTORS }),
  });
  await store.waitForIndexReady({ indexName, timeoutMs: 300000 });
  await store.createSearchIndex({ indexName, waitUntilReady: true });
}

/** BYO collection: the caller owns it, and the article text lives in `note`. */
async function seedByo(store: MongoDBVector, indexName: string, { autoEmbed = false } = {}) {
  const collectionName = `${indexName}_source`;
  await store['db'].collection(collectionName).insertMany(
    ARTICLES.map((note, i) => ({
      _id: ARTICLE_IDS[i] as any,
      note,
      category: CATEGORIES[i],
      ...(autoEmbed ? {} : { embedding: ARTICLE_VECTORS[i] }),
    })),
  );
  await store.createIndex({
    indexName,
    collectionName,
    searchIndexName: `${indexName}_vectors`,
    ...(autoEmbed ? { autoEmbed: { model: 'voyage-4', path: 'note' } } : { dimension: 4 }),
  });
  await store.waitForIndexReady({ indexName, timeoutMs: 300000 });
  await store.createSearchIndex({ indexName, waitUntilReady: true });
}

/**
 * Index readiness doesn't mean every document is searchable yet. Poll each branch independently
 * so a full-text hit cannot hide a missing vector result in the fused union.
 */
async function waitUntilSearchable(store: MongoDBVector, indexName: string, vector: any, path: string) {
  await waitForSync(
    store,
    indexName,
    async () => {
      const vectorIds = ids(
        await store.query({
          indexName,
          queryVector: vector.queryVector,
          queryText: vector.query,
          model: vector.model,
          topK: 3,
        }),
      );
      return (
        ARTICLE_IDS.every(id => vectorIds.includes(id)) &&
        ids(await store.textQuery({ indexName, query: 'password', paths: [path] })).includes('password-reset')
      );
    },
    300000,
    2000,
  );
}

async function cleanUp(store: MongoDBVector, indexName: string, byo: boolean) {
  await store.deleteIndex({ indexName }).catch(() => {});
  if (byo) await dropCollectionWithSearchIndexes(store['db'], `${indexName}_source`).catch(() => {});
  await store.disconnect();
}

async function waitForSearchIndexesReady(collection: any, names: string[]) {
  const ready = await waitForCondition(
    async () => {
      const indexes: any[] = await collection.listSearchIndexes().toArray();
      return names.every(name => indexes.find(index => index.name === name)?.status === 'READY');
    },
    300000,
    1000,
  );
  if (!ready) throw new Error(`Search indexes ${names.join(', ')} did not become ready`);
}

const ids = (results: { id: string }[]) => results.map(result => result.id);

describe('hybridQuery per-branch options: managed collection (Atlas Local)', () => {
  const indexName = `hq_managed_${Date.now()}`;
  const store = new MongoDBVector({ id: 'hq-managed', uri, dbName });

  beforeAll(async () => {
    await store.connect();
    await seedManaged(store, indexName);
    await waitUntilSearchable(store, indexName, { queryVector: [1, 0, 0, 0] }, 'document');
  }, 600000);
  afterAll(() => cleanUp(store, indexName, false));

  it('fuses vector and text results', async () => {
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['document'] },
    });
    // "password-reset" is in both branches, so fusion ranks it first.
    expect(ids(results)).toEqual(['password-reset', 'overdue-invoice', 'spreadsheet-sort']);
  });

  it('returns the managed metadata and document fields, without the embedding', async () => {
    const [first] = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['document'] },
      topK: 1,
    });
    expect(first.metadata).toEqual({ category: 'account' });
    expect(first.document).toBe(ARTICLES[0]);
    expect(first).not.toHaveProperty('vector');
  });

  it('returns the stored embedding with includeVector', async () => {
    let [first] = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['document'] },
      topK: 1,
      includeVector: false,
    });
    expect(first.vector).toBeUndefined();

    [first] = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['document'] },
      topK: 1,
      includeVector: true,
    });
    expect(first.vector).toEqual(ARTICLE_VECTORS[0]);
  });

  it('filters both branches before fusion', async () => {
    // Unfiltered, the text branch returns only "password-reset" and the vector branch ranks
    // "overdue-invoice" first. Only "spreadsheet-sort" survives if both branches are filtered.
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['document'] },
      filter: { category: 'spreadsheet' },
    });
    expect(ids(results)).toEqual(['spreadsheet-sort']);
  });

  it('filters with query operators', async () => {
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['document'] },
      filter: { category: { $in: ['account', 'spreadsheet'] } },
    });
    expect(ids(results)).toEqual(['password-reset', 'spreadsheet-sort']);
  });

  it('returns nothing when the filter matches no documents', async () => {
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['document'] },
      filter: { category: 'no-such-category' },
    });
    expect(results).toEqual([]);
  });

  it('limits the vector branch to vector.limit', async () => {
    // The vector branch keeps only "overdue-invoice", and the text branch matches only
    // "password-reset", so "spreadsheet-sort" is in neither.
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0], limit: 1 },
      text: { query: 'password', paths: ['document'] },
    });
    expect(ids(results).sort()).toEqual(['overdue-invoice', 'password-reset']);
  });

  it('limits the text branch to text.limit', async () => {
    // "settings" also matches "overdue-invoice", but "password-reset" scores higher on both
    // terms, so a text limit of 1 keeps only it. The vector branch keeps only "spreadsheet-sort".
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [0, 0, 1, 0], limit: 1 },
      text: { query: 'password settings', paths: ['document'], limit: 1 },
    });
    expect(ids(results).sort()).toEqual(['password-reset', 'spreadsheet-sort']);
  });

  it('sends an explicit vector.numCandidates unchanged, so MongoDB rejects one below vector.limit', async () => {
    const results = store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0], limit: 3, numCandidates: 2 },
      text: { query: 'password', paths: ['document'] },
    });
    await expect(results).rejects.toMatchObject({ category: 'THIRD_PARTY', cause: { message: /numCandidates/ } });
  });

  it('rejects search index name overrides, which are for BYO collections only', async () => {
    const withVectorOverride = store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0], searchIndexName: `${indexName}_vector_index` },
      text: { query: 'password', paths: ['document'] },
    });
    await expect(withVectorOverride).rejects.toMatchObject({ category: 'USER', message: /bring-your-own/ });

    const withTextOverride = store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['document'], searchIndexName: `${indexName}_search_index` },
    });
    await expect(withTextOverride).rejects.toMatchObject({ category: 'USER', message: /bring-your-own/ });
  });
});

describe('hybridQuery per-branch options: BYO collection (Atlas Local)', () => {
  const indexName = `hq_byo_${Date.now()}`;
  const store = new MongoDBVector({ id: 'hq-byo', uri, dbName });

  beforeAll(async () => {
    await store.connect();
    await seedByo(store, indexName);
    // Existing indexes the caller owns, alongside the registered ones, for the override tests.
    const collection = store['db'].collection(`${indexName}_source`);
    await collection.createSearchIndex({
      name: `${indexName}_alt_vectors`,
      type: 'vectorSearch',
      definition: { fields: [{ type: 'vector', path: 'embedding', numDimensions: 2, similarity: 'cosine' }] },
    });
    await collection.createSearchIndex({
      name: `${indexName}_alt_text`,
      type: 'search',
      definition: { mappings: { dynamic: false, fields: { note: { type: 'string', analyzer: 'lucene.keyword' } } } },
    });
    await waitForSearchIndexesReady(collection, [`${indexName}_alt_vectors`, `${indexName}_alt_text`]);
    await waitUntilSearchable(store, indexName, { queryVector: [1, 0, 0, 0] }, 'note');
  }, 600000);
  afterAll(() => cleanUp(store, indexName, true));

  it('fuses vector and text results', async () => {
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
    });
    expect(ids(results)).toEqual(['password-reset', 'overdue-invoice', 'spreadsheet-sort']);
  });

  it('returns the source document as metadata, without the embedding', async () => {
    const [first] = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
      topK: 1,
    });
    expect(first.metadata).toEqual({ _id: 'password-reset', note: ARTICLES[0], category: 'account' });
    expect(first).not.toHaveProperty('vector');
  });

  it('returns the stored embedding with includeVector', async () => {
    let [first] = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
      topK: 1,
      includeVector: false,
    });
    expect(first).not.toHaveProperty('vector');

    [first] = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
      topK: 1,
      includeVector: true,
    });
    expect(first.vector).toEqual(ARTICLE_VECTORS[0]);
  });

  it('filters both branches before fusion', async () => {
    // BYO filters target source fields at the document root, not a managed `metadata` field.
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
      filter: { category: 'spreadsheet' },
    });
    expect(ids(results)).toEqual(['spreadsheet-sort']);
  });

  it('filters with query operators', async () => {
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
      filter: { category: { $in: ['account', 'spreadsheet'] } },
    });
    expect(ids(results)).toEqual(['password-reset', 'spreadsheet-sort']);
  });

  it('returns nothing when the filter matches no documents', async () => {
    const results = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
      filter: { category: 'no-such-category' },
    });
    expect(results).toEqual([]);
  });

  it('searches the vector index named in vector.searchIndexName', async () => {
    const registered = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
    });
    expect(ids(registered)).toEqual(['password-reset', 'overdue-invoice', 'spreadsheet-sort']);

    // The alternate index declares 2 dimensions, so MongoDB rejects the 4-dimension query
    // vector. It can only fail this way if the override reached that index.
    const overridden = store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0], searchIndexName: `${indexName}_alt_vectors` },
      text: { query: 'password', paths: ['note'] },
    });
    await expect(overridden).rejects.toMatchObject({ category: 'THIRD_PARTY', cause: { message: /dimension/i } });
  });

  it('searches the text index named in text.searchIndexName', async () => {
    const registered = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'] },
    });
    // The registered index matches "password", so fusion moves "password-reset" first.
    expect(ids(registered)).toEqual(['password-reset', 'overdue-invoice', 'spreadsheet-sort']);

    // The alternate index keeps each note as one keyword token, so it matches a note only as a
    // whole string. The vector branch ranks "spreadsheet-sort" last, so only a text match from
    // the alternate index can put it first. Poll, because READY doesn't mean documents are indexed.
    const wholeNote = () =>
      store.hybridQuery({
        indexName,
        vector: { queryVector: [1, 0, 0, 0] },
        text: { query: ARTICLES[2], paths: ['note'], searchIndexName: `${indexName}_alt_text` },
      });
    await waitForSync(store, indexName, async () => ids(await wholeNote())[0] === 'spreadsheet-sort', 30000, 1000);
    expect(ids(await wholeNote())[0]).toBe('spreadsheet-sort');

    // A single word matches nothing in the alternate index, so only the vector order remains.
    const overridden = await store.hybridQuery({
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'password', paths: ['note'], searchIndexName: `${indexName}_alt_text` },
    });
    expect(ids(overridden)).toEqual(['overdue-invoice', 'password-reset', 'spreadsheet-sort']);
  });
});

// ─── hybridQuery against Atlas: native reranking and automatic embeddings ────────────────
// These run against an Atlas cluster and consume Voyage AI embedding and reranking tokens.
// Set MONGODB_URI in stores/mongodb/.env to run them; skipped otherwise.
// Native reranking also needs MongoDB 9.0+, M10 or larger, and Native Reranking enabled in the
// project, so its tests need an explicit opt-in as well:
//   TEST_RERANKER=1 pnpm --filter @mastra/mongodb test
const ATLAS_URI = process.env.MONGODB_URI;
const RERANKING_ENABLED = Boolean(ATLAS_URI) && process.env.TEST_RERANKER === '1';
const describeAtlas = ATLAS_URI ? describe : describe.skip;
const describeReranking = RERANKING_ENABLED ? describe : describe.skip;
const itReranks = RERANKING_ENABLED ? it : it.skip;
const RERANK_QUERY = 'How do I reset my password?';

describeReranking('hybridQuery native reranking: managed collection (Atlas)', () => {
  const indexName = `hq_atlas_managed_${Date.now()}`;
  let store: MongoDBVector;

  beforeAll(async () => {
    store = new MongoDBVector({ id: 'hq-atlas-managed', uri: ATLAS_URI!, dbName });
    await store.connect();
    await seedManaged(store, indexName);
    await waitUntilSearchable(store, indexName, { queryVector: [1, 0, 0, 0] }, 'document');
  }, 600000);
  afterAll(() => cleanUp(store, indexName, false));

  it('reranks the fused results', async () => {
    const request = {
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'invoice', paths: ['document'] },
      topK: 3,
    };
    const fused = await store.hybridQuery(request);
    // Both branches favour "overdue-invoice", so fusion alone ranks it first.
    expect(ids(fused)[0]).toBe('overdue-invoice');

    const reranked = await store.hybridQuery({
      ...request,
      rerank: { query: RERANK_QUERY, paths: ['document'], numDocsToRerank: 3 },
    });
    // The reranker judges relevance to the password question and moves "password-reset" first.
    expect(ids(reranked)[0]).toBe('password-reset');
    expect(new Set(ids(reranked))).toEqual(new Set(ids(fused)));
    // $rerank replaces the fusion score with its own relevance score.
    const fusedScore = fused.find(result => result.id === 'password-reset')!.score;
    expect(reranked[0].score).not.toBe(fusedScore);
  });
});

describeReranking('hybridQuery native reranking: BYO collection (Atlas)', () => {
  const indexName = `hq_atlas_byo_${Date.now()}`;
  let store: MongoDBVector;

  beforeAll(async () => {
    store = new MongoDBVector({ id: 'hq-atlas-byo', uri: ATLAS_URI!, dbName });
    await store.connect();
    await seedByo(store, indexName);
    await waitUntilSearchable(store, indexName, { queryVector: [1, 0, 0, 0] }, 'note');
  }, 600000);
  afterAll(() => cleanUp(store, indexName, true));

  it('reranks the fused results', async () => {
    const request = {
      indexName,
      vector: { queryVector: [1, 0, 0, 0] },
      text: { query: 'invoice', paths: ['note'] },
      topK: 3,
    };
    const fused = await store.hybridQuery(request);
    expect(ids(fused)[0]).toBe('overdue-invoice');

    const reranked = await store.hybridQuery({
      ...request,
      rerank: { query: RERANK_QUERY, paths: ['note'], numDocsToRerank: 3 },
    });
    expect(ids(reranked)[0]).toBe('password-reset');
    expect(new Set(ids(reranked))).toEqual(new Set(ids(fused)));
    const fusedScore = fused.find(result => result.id === 'password-reset')!.score;
    expect(reranked[0].score).not.toBe(fusedScore);
  });
});

describeAtlas('hybridQuery with automatic embeddings: managed collection (Atlas)', () => {
  const indexName = `hq_atlas_managed_auto_${Date.now()}`;
  let store: MongoDBVector;

  beforeAll(async () => {
    store = new MongoDBVector({ id: 'hq-atlas-managed-auto', uri: ATLAS_URI!, dbName });
    await store.connect();
    await seedManaged(store, indexName, { autoEmbed: true });
    await waitUntilSearchable(store, indexName, { query: RERANK_QUERY }, 'document');
  }, 600000);
  afterAll(() => cleanUp(store, indexName, false));

  it('fuses vector and text results', async () => {
    const results = await store.hybridQuery({
      indexName,
      vector: { query: RERANK_QUERY },
      text: { query: 'password', paths: ['document'] },
    });
    expect(ids(results)[0]).toBe('password-reset');
  });

  itReranks('reranks the fused results', async () => {
    const request = {
      indexName,
      vector: { query: 'pay an overdue invoice' },
      text: { query: 'invoice', paths: ['document'] },
      topK: 3,
    };
    const fused = await store.hybridQuery(request);
    // Both branches favour "overdue-invoice", so fusion alone ranks it first.
    expect(ids(fused)[0]).toBe('overdue-invoice');

    const reranked = await store.hybridQuery({
      ...request,
      rerank: { query: RERANK_QUERY, paths: ['document'], numDocsToRerank: 3 },
    });
    // The reranker judges relevance to the password question and moves "password-reset" first.
    expect(ids(reranked)[0]).toBe('password-reset');
    expect(new Set(ids(reranked))).toEqual(new Set(ids(fused)));
    // $rerank replaces the fusion score with its own relevance score.
    const fusedScore = fused.find(result => result.id === 'password-reset')!.score;
    expect(reranked[0].score).not.toBe(fusedScore);
  });
});

describeAtlas('hybridQuery with automatic embeddings: BYO collection (Atlas)', () => {
  const indexName = `hq_atlas_byo_auto_${Date.now()}`;
  let store: MongoDBVector;

  beforeAll(async () => {
    store = new MongoDBVector({ id: 'hq-atlas-byo-auto', uri: ATLAS_URI!, dbName });
    await store.connect();
    await seedByo(store, indexName, { autoEmbed: true });
    await waitUntilSearchable(store, indexName, { query: RERANK_QUERY }, 'note');
  }, 600000);
  afterAll(() => cleanUp(store, indexName, true));

  it('fuses vector and text results', async () => {
    const results = await store.hybridQuery({
      indexName,
      vector: { query: RERANK_QUERY },
      text: { query: 'password', paths: ['note'] },
    });
    expect(ids(results)[0]).toBe('password-reset');
  });

  itReranks('reranks the fused results', async () => {
    const request = {
      indexName,
      vector: { query: 'pay an overdue invoice' },
      text: { query: 'invoice', paths: ['note'] },
      topK: 3,
    };
    const fused = await store.hybridQuery(request);
    expect(ids(fused)[0]).toBe('overdue-invoice');

    const reranked = await store.hybridQuery({
      ...request,
      rerank: { query: RERANK_QUERY, paths: ['note'], numDocsToRerank: 3 },
    });
    expect(ids(reranked)[0]).toBe('password-reset');
    expect(new Set(ids(reranked))).toEqual(new Set(ids(fused)));
    const fusedScore = fused.find(result => result.id === 'password-reset')!.score;
    expect(reranked[0].score).not.toBe(fusedScore);
  });
});

import { createClient } from '@clickhouse/client';
import {
  createTestSuite,
  createConfigValidationTests,
  createClientAcceptanceTests,
  createDomainDirectTests,
} from '@internal/storage-test-utils';
import { EntityType, SpanType } from '@mastra/core/observability';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { MemoryStorageClickhouse } from './domains/memory';
import { ObservabilityStorageClickhouse } from './domains/observability';
import { ScoresStorageClickhouse } from './domains/scores';
import { WorkflowsStorageClickhouse } from './domains/workflows';
import { ClickhouseStore } from './index';
import type { ClickhouseConfig } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const TEST_CONFIG: ClickhouseConfig = {
  id: 'clickhouse-test',
  url: process.env.CLICKHOUSE_URL || 'http://localhost:8123',
  username: process.env.CLICKHOUSE_USERNAME || 'default',
  password: process.env.CLICKHOUSE_PASSWORD || 'password',
};

// Helper to create a fresh client for each test
const createTestClient = () =>
  createClient({
    url: TEST_CONFIG.url,
    username: TEST_CONFIG.username,
    password: TEST_CONFIG.password,
  });

const storage = new ClickhouseStore(TEST_CONFIG);

createTestSuite(storage, {
  // Core's default moves a thread through `saveThread`, then its messages.
  threadOwnerCheck: false,
  atomicThreadMove: false,
  // ClickHouse has no transactions: a row is read, changed and inserted again.
  atomicThreadUpdates: false,
  atomicResourceUpdates: false,
  saveMessagesReturnsStoredDate: false,
});

// Configuration validation tests
createConfigValidationTests({
  storeName: 'ClickhouseStore',
  createStore: config => new ClickhouseStore(config as any),
  validConfigs: [
    {
      description: 'URL/credentials config',
      config: { id: 'test-store', url: 'http://localhost:8123', username: 'default', password: 'password' },
    },
    {
      description: 'empty string for username and password (default user)',
      config: { id: 'test-store', url: 'http://localhost:8123', username: '', password: '' },
    },
    {
      description: 'config with TTL options',
      config: {
        id: 'test-store',
        url: 'http://localhost:8123',
        username: 'default',
        password: 'password',
        ttl: { mastra_traces: { row: { interval: 600, unit: 'SECOND' } } },
      },
    },
    { description: 'pre-configured client', config: { id: 'test-store', client: createTestClient() } },
    {
      description: 'client with TTL options',
      config: {
        id: 'test-store',
        client: createTestClient(),
        ttl: { mastra_traces: { row: { interval: 600, unit: 'SECOND' } } },
      },
    },
    {
      description: 'disableInit with URL config',
      config: {
        id: 'test-store',
        url: 'http://localhost:8123',
        username: 'default',
        password: 'password',
        disableInit: true,
      },
    },
    {
      description: 'disableInit with client config',
      config: { id: 'test-store', client: createTestClient(), disableInit: true },
    },
  ],
  invalidConfigs: [
    {
      description: 'empty url',
      config: { id: 'test-store', url: '', username: 'default', password: 'password' },
      expectedError: /url is required/i,
    },
    {
      description: 'username not a string',
      config: { id: 'test-store', url: 'http://localhost:8123', username: undefined, password: 'password' },
      expectedError: /username must be a string/i,
    },
    {
      description: 'password not a string',
      config: { id: 'test-store', url: 'http://localhost:8123', username: 'default', password: undefined },
      expectedError: /password must be a string/i,
    },
  ],
});

// Pre-configured client acceptance tests
createClientAcceptanceTests({
  storeName: 'ClickhouseStore',
  expectedStoreName: 'ClickhouseStore',
  createStoreWithClient: () =>
    new ClickhouseStore({
      id: 'clickhouse-client-test',
      client: createTestClient(),
    }),
  createStoreWithClientAndOptions: () =>
    new ClickhouseStore({
      id: 'clickhouse-client-opts-test',
      client: createTestClient(),
      ttl: { mastra_traces: { row: { interval: 600, unit: 'SECOND' } } },
    }),
});

// Domain-level pre-configured client tests
createDomainDirectTests({
  storeName: 'ClickHouse',
  createMemoryDomain: () => new MemoryStorageClickhouse({ client: createTestClient() }),
  createWorkflowsDomain: () => new WorkflowsStorageClickhouse({ client: createTestClient() }),
  createScoresDomain: () => new ScoresStorageClickhouse({ client: createTestClient() }),
  createMemoryDomainWithOptions: () =>
    new MemoryStorageClickhouse({
      client: createTestClient(),
      ttl: { mastra_threads: { row: { interval: 30, unit: 'DAY' } } },
    }),
});

describe('MemoryStorageClickhouse error propagation (no empty-on-error)', () => {
  // These reads used to swallow DB errors and return an empty page, so an outage
  // looked exactly like "no data". They should throw instead.
  const createFailingDomain = () => {
    const client = { query: vi.fn().mockRejectedValue(new Error('simulated backend outage')) };
    return new MemoryStorageClickhouse({ client: client as any });
  };

  // Also check the cause is the original error, so a broken mock can't pass as
  // a real outage.
  const expectOutage = async (promise: Promise<unknown>, idPattern: RegExp) => {
    const err: any = await promise.then(
      () => {
        throw new Error('expected the read to reject, but it resolved');
      },
      e => e,
    );
    expect(err).toMatchObject({ id: expect.stringMatching(idPattern) });
    expect(String(err?.cause?.message ?? err?.message)).toContain('simulated backend outage');
  };

  it('listThreads re-throws backend failures instead of returning empty', async () => {
    await expectOutage(createFailingDomain().listThreads({}), /LIST_THREADS.*FAILED/);
  });

  it('listMessages re-throws backend failures instead of returning empty', async () => {
    await expectOutage(createFailingDomain().listMessages({ threadId: 'thread-err' }), /LIST_MESSAGES.*FAILED/);
  });
});

// Additional ClickHouse-specific tests
describe('ClickHouse Domain with URL/credentials config', () => {
  it('should allow domains to accept URL/credentials config directly', async () => {
    const memoryDomain = new MemoryStorageClickhouse({
      url: TEST_CONFIG.url,
      username: TEST_CONFIG.username || 'default',
      password: TEST_CONFIG.password || '',
    });

    expect(memoryDomain).toBeDefined();
    await memoryDomain.init();

    const thread = {
      id: `thread-url-test-${Date.now()}`,
      resourceId: 'test-resource',
      title: 'Test URL Thread',
      metadata: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const savedThread = await memoryDomain.saveThread({ thread });
    expect(savedThread.id).toBe(thread.id);

    await memoryDomain.deleteThread({ threadId: thread.id });
  });

  // Test empty/null/malformed metadata handling
  describe('Thread Metadata Handling', () => {
    it('should handle threads with empty string metadata without crashing', async () => {
      const memoryDomain = new MemoryStorageClickhouse({
        url: TEST_CONFIG.url,
        username: TEST_CONFIG.username || 'default',
        password: TEST_CONFIG.password || '',
      });

      await memoryDomain.init();

      const threadId = `thread-empty-metadata-${Date.now()}`;
      const resourceId = 'test-resource-empty-meta';

      // Simulate a thread with empty string metadata by inserting directly
      // This bypasses serializeMetadata() to reproduce the exact scenario from the issue
      const client = createTestClient();
      await client.insert({
        table: 'mastra_threads',
        values: [
          {
            id: threadId,
            resourceId: resourceId,
            title: 'Test Thread with Empty Metadata',
            metadata: '', // Empty string - the problematic case
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        format: 'JSONEachRow',
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      // Test 1: getThreadById should not crash with empty metadata
      const thread = await memoryDomain.getThreadById({ threadId });
      expect(thread).toBeDefined();
      expect(thread?.id).toBe(threadId);
      expect(thread?.metadata).toEqual({}); // Should return empty object, not crash

      // Test 2: saveMessages should work even if thread has empty metadata
      const message = {
        id: `msg-${Date.now()}`,
        threadId: threadId,
        resourceId: resourceId,
        content: 'Test message',
        role: 'user' as const,
        type: 'v2' as const,
        createdAt: new Date(),
      };

      // saveMessages should work even with empty metadata
      await expect(memoryDomain.saveMessages({ messages: [message] })).resolves.toBeDefined();

      // Cleanup
      await memoryDomain.deleteThread({ threadId });
      await client.close();
    });

    it('should handle threads with null metadata without crashing', async () => {
      const memoryDomain = new MemoryStorageClickhouse({
        url: TEST_CONFIG.url,
        username: TEST_CONFIG.username || 'default',
        password: TEST_CONFIG.password || '',
      });

      await memoryDomain.init();

      const threadId = `thread-null-metadata-${Date.now()}`;
      const resourceId = 'test-resource-null-meta';

      // Insert thread with null metadata
      const client = createTestClient();
      await client.insert({
        table: 'mastra_threads',
        values: [
          {
            id: threadId,
            resourceId: resourceId,
            title: 'Test Thread with Null Metadata',
            metadata: null, // Null metadata
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        format: 'JSONEachRow',
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      // Should handle null metadata gracefully
      const thread = await memoryDomain.getThreadById({ threadId });
      expect(thread).toBeDefined();
      expect(thread?.metadata).toEqual({});

      // Cleanup
      await memoryDomain.deleteThread({ threadId });
      await client.close();
    });

    it('should handle threads with malformed JSON metadata without crashing', async () => {
      const memoryDomain = new MemoryStorageClickhouse({
        url: TEST_CONFIG.url,
        username: TEST_CONFIG.username || 'default',
        password: TEST_CONFIG.password || '',
      });

      await memoryDomain.init();

      const threadId = `thread-malformed-metadata-${Date.now()}`;
      const resourceId = 'test-resource-malformed-meta';

      // Insert thread with malformed JSON
      const client = createTestClient();
      await client.insert({
        table: 'mastra_threads',
        values: [
          {
            id: threadId,
            resourceId: resourceId,
            title: 'Test Thread with Malformed JSON',
            metadata: '{invalid json', // Malformed JSON
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        format: 'JSONEachRow',
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      // Should handle malformed JSON gracefully
      const thread = await memoryDomain.getThreadById({ threadId });
      expect(thread).toBeDefined();
      expect(thread?.metadata).toEqual({});

      // Cleanup
      await memoryDomain.deleteThread({ threadId });
      await client.close();
    });

    it('should apply DEFAULT constraint to metadata column on new tables', async () => {
      const memoryDomain = new MemoryStorageClickhouse({
        url: TEST_CONFIG.url,
        username: TEST_CONFIG.username || 'default',
        password: TEST_CONFIG.password || '',
      });

      // Drop and recreate table to ensure we get fresh schema with DEFAULT
      const client = createTestClient();
      await client.command({
        query: 'DROP TABLE IF EXISTS mastra_threads',
      });

      await memoryDomain.init();

      // Check if DEFAULT constraint was applied by querying table schema
      const describeResult = await client.query({
        query: 'DESCRIBE TABLE mastra_threads',
        format: 'JSONEachRow',
      });
      const columns = (await describeResult.json()) as Array<{ name: string; default_expression: string }>;
      const metadataColumn = columns.find(col => col.name === 'metadata');

      // Verify DEFAULT '{}' was applied
      expect(metadataColumn).toBeDefined();
      expect(metadataColumn?.default_expression).toBe("'{}'");

      await client.close();
    });

    it('should handle old tables without DEFAULT constraint', async () => {
      const client = createTestClient();

      // Manually create an OLD table WITHOUT the DEFAULT constraint
      // This simulates tables created before Dec 18, 2025
      await client.command({
        query: 'DROP TABLE IF EXISTS mastra_threads',
      });

      await client.command({
        query: `
          CREATE TABLE IF NOT EXISTS mastra_threads (
            "id" String,
            "resourceId" String,
            "title" String,
            "metadata" Nullable(String),
            "createdAt" DateTime64(3),
            "updatedAt" DateTime64(3)
          )
          ENGINE = ReplacingMergeTree()
          PRIMARY KEY (createdAt, id)
          ORDER BY (createdAt, id)
          SETTINGS index_granularity = 8192
        `,
      });

      const memoryDomain = new MemoryStorageClickhouse({
        url: TEST_CONFIG.url,
        username: TEST_CONFIG.username || 'default',
        password: TEST_CONFIG.password || '',
      });

      // Don't call init() - we want to use the manually created table
      const threadId = `thread-old-table-${Date.now()}`;
      const resourceId = 'test-resource-old-table';

      // Insert thread with empty metadata (simulating the bug)
      await client.insert({
        table: 'mastra_threads',
        values: [
          {
            id: threadId,
            resourceId: resourceId,
            title: 'Test Thread in Old Table',
            metadata: '', // Empty string - would have caused crash before parseMetadata()
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        format: 'JSONEachRow',
        clickhouse_settings: {
          date_time_input_format: 'best_effort',
          use_client_time_zone: 1,
          output_format_json_quote_64bit_integers: 0,
        },
      });

      // parseMetadata() should save us even with old table structure
      const thread = await memoryDomain.getThreadById({ threadId });
      expect(thread).toBeDefined();
      expect(thread?.metadata).toEqual({});

      // saveMessages should also work
      const message = {
        id: `msg-${Date.now()}`,
        threadId: threadId,
        resourceId: resourceId,
        content: 'Test message',
        role: 'user' as const,
        type: 'v2' as const,
        createdAt: new Date(),
      };

      await expect(memoryDomain.saveMessages({ messages: [message] })).resolves.toBeDefined();

      // Cleanup
      await memoryDomain.deleteThread({ threadId });
      await client.close();
    });

    it('should use DEFAULT value when inserting thread without metadata via saveThread', async () => {
      const memoryDomain = new MemoryStorageClickhouse({
        url: TEST_CONFIG.url,
        username: TEST_CONFIG.username || 'default',
        password: TEST_CONFIG.password || '',
      });

      const client = createTestClient();

      // Drop and recreate to ensure DEFAULT is applied
      await client.command({
        query: 'DROP TABLE IF EXISTS mastra_threads',
      });

      await memoryDomain.init();

      const threadId = `thread-default-test-${Date.now()}`;
      const resourceId = 'test-resource-default';

      // Use saveThread which calls serializeMetadata(), but let's verify DB level
      const thread = {
        id: threadId,
        resourceId: resourceId,
        title: 'Test Thread',
        metadata: {}, // Empty object
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      await memoryDomain.saveThread({ thread });

      // Query DB directly to see what was actually stored
      const result = await client.query({
        query: 'SELECT metadata FROM mastra_threads WHERE id = {threadId:String}',
        query_params: { threadId },
        format: 'JSONEachRow',
      });

      const rows = (await result.json()) as Array<{ metadata: string }>;
      expect(rows.length).toBe(1);
      expect(rows[0].metadata).toBe('{}'); // Should be stored as '{}'

      // Cleanup
      await memoryDomain.deleteThread({ threadId });
      await client.close();
    });
  });
});

describe('ClickHouse memory updateMessages', () => {
  const domainConfig = {
    url: TEST_CONFIG.url,
    username: TEST_CONFIG.username || 'default',
    password: TEST_CONFIG.password || '',
  };
  const memory = new MemoryStorageClickhouse(domainConfig);

  beforeAll(async () => {
    await memory.init();
  });

  it('applies a partial content update in place without deleting and re-inserting the message', async () => {
    const threadId = `thread-update-${Date.now()}`;
    const resourceId = 'resource-update';
    const messageId = `msg-update-${Date.now()}`;
    await memory.saveThread({
      thread: { id: threadId, resourceId, title: 'update', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
    });
    await memory.saveMessages({
      messages: [
        {
          id: messageId,
          threadId,
          resourceId,
          role: 'user',
          type: 'v2',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'hello' }], metadata: { kept: true } },
        },
      ],
    });

    const command = vi.spyOn((memory as unknown as { client: ReturnType<typeof createClient> }).client, 'command');
    try {
      const [updated] = await memory.updateMessages({
        messages: [{ id: messageId, content: { metadata: { added: 1 } } }],
      });

      const deletes = command.mock.calls.filter(([params]) => /DELETE FROM/i.test(params.query));
      expect(deletes).toEqual([]);
      expect(updated?.content).toMatchObject({
        parts: [{ type: 'text', text: 'hello' }],
        metadata: { kept: true, added: 1 },
      });

      const { messages } = await memory.listMessagesById({ messageIds: [messageId] });
      expect(messages[0]?.content).toMatchObject({
        parts: [{ type: 'text', text: 'hello' }],
        metadata: { kept: true, added: 1 },
      });
    } finally {
      command.mockRestore();
      await memory.deleteThread({ threadId });
    }
  });

  // The existence read sent one query parameter per ID, so large batches hit
  // ClickHouse's HTTP form field limit before any update ran. (#32636)
  it('updates the retained message in a batch that also names 1,500 expired messages', async () => {
    const threadId = `thread-large-update-${Date.now()}`;
    const resourceId = 'resource-large-update';
    const retainedId = `msg-retained-${Date.now()}`;
    const expiredIds = Array.from({ length: 1500 }, (_, i) => `msg-expired-${Date.now()}-${i}`);
    await memory.saveThread({
      thread: { id: threadId, resourceId, title: 'large', metadata: {}, createdAt: new Date(), updatedAt: new Date() },
    });
    await memory.saveMessages({
      messages: [
        {
          id: retainedId,
          threadId,
          resourceId,
          role: 'user',
          type: 'v2',
          createdAt: new Date(),
          content: { format: 2, parts: [{ type: 'text', text: 'hello' }], metadata: { kept: true } },
        },
      ],
    });

    try {
      const updated = await memory.updateMessages({
        messages: [
          ...expiredIds.slice(0, 750).map(id => ({ id, content: { metadata: { added: 1 } } })),
          { id: retainedId, content: { metadata: { added: 1 } } },
          ...expiredIds.slice(750).map(id => ({ id, content: { metadata: { added: 1 } } })),
        ],
      });

      expect(updated.map(m => m.id)).toEqual([retainedId]);
      expect(updated[0]?.content).toMatchObject({ metadata: { kept: true, added: 1 } });

      const { messages } = await memory.listMessagesById({ messageIds: [retainedId] });
      expect(messages[0]?.content).toMatchObject({
        parts: [{ type: 'text', text: 'hello' }],
        metadata: { kept: true, added: 1 },
      });
    } finally {
      await memory.deleteThread({ threadId });
    }
  });
});

describe('ClickHouse legacy observability listTraces', () => {
  const observability = new ObservabilityStorageClickhouse({
    url: TEST_CONFIG.url,
    username: TEST_CONFIG.username || 'default',
    password: TEST_CONFIG.password || '',
  });
  const suffix = Date.now();
  const failingTrace = `trace-child-error-${suffix}`;
  const cleanTrace = `trace-child-ok-${suffix}`;
  const span = (traceId: string, spanId: string, parentSpanId: string | null, error: unknown) => ({
    traceId,
    spanId,
    parentSpanId,
    name: spanId,
    spanType: SpanType.AGENT_RUN,
    isEvent: false,
    entityType: EntityType.AGENT,
    entityId: `agent-child-error-${suffix}`,
    entityName: 'childErrorAgent',
    attributes: null,
    metadata: null,
    links: null,
    input: null,
    output: null,
    error,
    startedAt: new Date(),
    endedAt: new Date(),
  });

  beforeAll(async () => {
    await observability.init();
    await observability.batchCreateSpans({
      records: [
        span(failingTrace, 'root', null, null),
        span(failingTrace, 'child', 'root', { message: 'child failed' }),
        span(cleanTrace, 'root', null, null),
        span(cleanTrace, 'child', 'root', null),
      ] as never,
    });
  });

  afterAll(async () => {
    await observability.batchDeleteTraces({ traceIds: [failingTrace, cleanTrace] });
  });

  it.each([
    [true, failingTrace],
    [false, cleanTrace],
  ])('filters by hasChildError: %s', async (hasChildError, expected) => {
    const result = await observability.listTraces({
      filters: { entityId: `agent-child-error-${suffix}`, hasChildError },
    });
    expect(result.spans.map(s => s.traceId)).toEqual([expected]);
  });
});

// ClickHouse 26.8+ reads bare JSONEachRow numbers in DateTime64 columns as Unix
// seconds, so epoch-millisecond writes landed at 9999-12-31.
describe('ClickHouse legacy observability timestamps', () => {
  const observability = new ObservabilityStorageClickhouse({
    url: TEST_CONFIG.url,
    username: TEST_CONFIG.username || 'default',
    password: TEST_CONFIG.password || '',
  });
  const traceId = `trace-timestamps-${Date.now()}`;
  const startedAt = new Date('2024-01-01T00:00:00.000Z');
  const span = (spanId: string) => ({
    traceId,
    spanId,
    parentSpanId: null,
    name: spanId,
    spanType: SpanType.GENERIC,
    isEvent: false,
    attributes: null,
    metadata: null,
    links: null,
    input: null,
    output: null,
    error: null,
    startedAt,
    endedAt: null,
  });

  beforeAll(async () => {
    await observability.init();
  });

  afterAll(async () => {
    await observability.batchDeleteTraces({ traceIds: [traceId] });
  });

  it('round-trips startedAt and endedAt through create and update', async () => {
    await observability.createSpan({ span: span('single') as never });
    await observability.batchCreateSpans({ records: [span('batch') as never] });
    const endedAt = new Date('2024-01-01T00:00:05.000Z');
    await observability.updateSpan({ traceId, spanId: 'single', updates: { endedAt } });
    await observability.batchUpdateSpans({ records: [{ traceId, spanId: 'batch', updates: { endedAt } }] });

    const trace = await observability.getTrace({ traceId });
    const byId = new Map(trace!.spans.map(s => [s.spanId, s]));
    for (const spanId of ['single', 'batch']) {
      expect(byId.get(spanId)!.startedAt).toEqual(startedAt);
      expect(byId.get(spanId)!.endedAt).toEqual(endedAt);
    }
  });
});

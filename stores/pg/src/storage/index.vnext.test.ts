import { randomUUID } from 'node:crypto';
import {
  createObservabilityVNextTests,
  normalizeTraceQueryResponse,
  SPAN_AGGREGATE_CONFORMANCE_CASES,
  SPAN_AGGREGATE_FIXTURE_DATA,
  TRACE_AGGREGATE_CONFORMANCE_CASES,
  TRACE_AGGREGATE_FIXTURE_DATA,
  TRACE_AGGREGATE_TOKEN_CONFORMANCE_CASES,
  TRACE_AGGREGATE_TOKEN_EDGE_CONFORMANCE_CASES,
  TRACE_AGGREGATE_TOKEN_EDGE_FIXTURE_DATA,
  TRACE_AGGREGATE_TOKEN_FIXTURE_DATA,
  TRACE_AGGREGATE_YEAR_CONFORMANCE_CASES,
  TRACE_AGGREGATE_YEAR_FIXTURE_DATA,
  traceAggregateResponseMismatch,
  writeTraceAggregateFixture,
  writeTraceQueryFixture,
} from '@internal/storage-test-utils';
import { coreFeatures } from '@mastra/core/features';
import { SpanType } from '@mastra/core/observability';
import {
  parseTraceAggregateRequest,
  parseTraceQueryRequest,
  planSpanAggregate,
  planSpanQuery,
  planTraceAggregate,
  planTraceQuery,
} from '@mastra/core/storage';
import type { TraceQueryTenantScope } from '@mastra/core/storage';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { PoolAdapter } from './client';
import { ObservabilityPG } from './domains/observability';
import { ObservabilityStoragePostgresVNext } from './domains/observability/v-next';
import { TEST_CONFIG } from './test-utils';
import { PostgresStore, PostgresStoreVNext } from './index';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const TIMESCALE_URL = process.env.PG_VNEXT_TIMESCALE_URL ?? 'postgres://postgres:postgres@localhost:5435/mastra';

/**
 * The local `TEST_CONFIG` is a host-based primary config (typed as the union
 * `PostgresStoreConfig`, so we cast for the field reads). For tests we point
 * `observability` at the same DB instance — the constructor will log the
 * collision warning, which is fine in tests but exactly the production
 * anti-pattern callers should avoid.
 */
const hostConfig = TEST_CONFIG as {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
};
const observabilityFromTestConfig: Parameters<typeof PostgresStoreVNext>[0]['observability'] = {
  host: hostConfig.host,
  port: hostConfig.port,
  database: hostConfig.database,
  user: hostConfig.user,
  password: hostConfig.password,
  max: 2,
};
const primaryTestConfig = { ...TEST_CONFIG, max: 2 };

afterEach(() => {
  vi.restoreAllMocks();
});

function parseConnectionString(url: string) {
  const parsed = new URL(url);
  return {
    connectionString: url,
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 5432,
    database: parsed.pathname.replace(/^\//, ''),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

describe('PostgresStoreVNext', () => {
  describe('domain wiring', () => {
    const store = new PostgresStoreVNext({
      ...primaryTestConfig,
      observability: { ...observabilityFromTestConfig, port: hostConfig.port + 100 },
    });

    afterAll(async () => {
      await store.close();
    });

    it('wires the vNext observability domain', () => {
      expect(store.stores.observability).toBeInstanceOf(ObservabilityStoragePostgresVNext);
    });

    it('does not use the legacy observability domain', () => {
      expect(store.stores.observability).not.toBeInstanceOf(ObservabilityPG);
    });

    it('still subclasses PostgresStore', () => {
      expect(store).toBeInstanceOf(PostgresStore);
    });

    it('exposes vNext observability through getStore()', async () => {
      const observability = await store.getStore('observability');
      expect(observability).toBeInstanceOf(ObservabilityStoragePostgresVNext);
    });

    it('identifies as PostgresStoreVNext via the name field', () => {
      expect(store.name).toBe('PostgresStoreVNext');
    });

    it('declares the event-sourced observability strategy', () => {
      const observability = store.stores.observability as ObservabilityStoragePostgresVNext;
      expect(observability.observabilityStrategy).toEqual({
        preferred: 'event-sourced',
        supported: ['event-sourced'],
      });
    });

    it('advertises trace query discovery and queries with or without delta polling', () => {
      const observability = store.stores.observability as ObservabilityStoragePostgresVNext;
      const originalFeatures = new Set(coreFeatures);

      try {
        coreFeatures.add('observability-delta-polling');
        expect(observability.getFeatures()).toEqual([
          'metrics',
          'logs',
          'entity-type-discovery',
          'entity-name-discovery',
          'service-name-discovery',
          'environment-discovery',
          'tag-discovery',
          'metric-discovery',
          'delta-polling',
          'trace-query',
          'trace-aggregate',
          'aggregate-time-to-first-measures',
          'span-query',
          'span-query-context-fields',
          'span-query-duration-sort',
          'span-query-model-provider-sort',
          'span-query-model-fields',
          'span-aggregate',
          'span-aggregate-model-dimensions',
          'thread-query-rows',
          'trace-query-root-duration',
          'trace-query-discovery',
          'thread-query',
          'trace-query-tenant-scope',
          'feedback',
          'feedback-replacement',
          'trace-query-context-ids',
          'trace-query-context-fields',
          'trace-query-time-to-first-chunk',
          'trace-query-time-to-first-chunk-sort',
          'trace-query-time-to-first-token',
          'trace-query-time-to-first-token-sort',
          'span-query-outcome-fields',
          'trace-query-outcome-fields',
          'trace-query-root-span-fields',
          'trace-query-root-entity-id',
        ]);

        coreFeatures.delete('observability-delta-polling');
        expect(observability.getFeatures()).toEqual([
          'metrics',
          'logs',
          'entity-type-discovery',
          'entity-name-discovery',
          'service-name-discovery',
          'environment-discovery',
          'tag-discovery',
          'metric-discovery',
          'trace-query',
          'trace-aggregate',
          'aggregate-time-to-first-measures',
          'span-query',
          'span-query-context-fields',
          'span-query-duration-sort',
          'span-query-model-provider-sort',
          'span-query-model-fields',
          'span-aggregate',
          'span-aggregate-model-dimensions',
          'thread-query-rows',
          'trace-query-root-duration',
          'trace-query-discovery',
          'thread-query',
          'trace-query-tenant-scope',
          'feedback',
          'feedback-replacement',
          'trace-query-context-ids',
          'trace-query-context-fields',
          'trace-query-time-to-first-chunk',
          'trace-query-time-to-first-chunk-sort',
          'trace-query-time-to-first-token',
          'trace-query-time-to-first-token-sort',
          'span-query-outcome-fields',
          'trace-query-outcome-fields',
          'trace-query-root-span-fields',
          'trace-query-root-entity-id',
        ]);
      } finally {
        coreFeatures.clear();
        for (const feature of originalFeatures) coreFeatures.add(feature);
      }
    });
  });

  describe('lifecycle', () => {
    it('allows PostgresStore.close() to be called multiple times', async () => {
      const store = new PostgresStore({ ...primaryTestConfig, id: 'pg-close-idempotency-test' });

      await store.close();
      await expect(store.close()).resolves.toBeUndefined();
    });

    it('allows PostgresStoreVNext.close() to be called multiple times', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const store = new PostgresStoreVNext({
        ...primaryTestConfig,
        id: 'pgvnext-close-idempotency-test',
        observability: observabilityFromTestConfig,
      });

      await store.close();
      await expect(store.close()).resolves.toBeUndefined();
    });
  });

  describe('initialization', () => {
    it('runs init() end-to-end without throwing', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const store = new PostgresStoreVNext({
        ...primaryTestConfig,
        id: 'pgvnext-init-test',
        observability: observabilityFromTestConfig,
      });

      try {
        await store.init();
        const observability = store.stores.observability as ObservabilityStoragePostgresVNext;
        expect(['native', 'partman', 'timescale']).toContain(observability.partitionMode);
      } finally {
        await store.close();
      }
    });

    it('honors an explicit partitioning.mode override', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const store = new PostgresStoreVNext({
        ...primaryTestConfig,
        id: 'pgvnext-explicit-mode-test',
        observability: { ...observabilityFromTestConfig, partitioning: { mode: 'native' } },
      });
      try {
        await store.init();
        const observability = store.stores.observability as ObservabilityStoragePostgresVNext;
        expect(observability.partitionMode).toBe('native');
      } finally {
        await store.close();
      }
    });
  });
});

// Runs on every `pnpm test`: the `pretest` script starts the Timescale service from
// docker-compose.vnext.yaml. Shared fixtures use fixed historical dates, which native
// partitioning (today − 1 … today + 14) cannot store.
describe('PostgresStoreVNext / shared observability suite', () => {
  let sharedSchema: string | undefined;
  let sharedClient: PoolAdapter | undefined;
  let sharedPool: Pool | undefined;
  let sharedStorage: ObservabilityStoragePostgresVNext | undefined;

  beforeAll(async () => {
    const connection = parseConnectionString(TIMESCALE_URL);
    sharedSchema = `pgvnext_shared_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    sharedPool = new Pool({ connectionString: connection.connectionString, max: 2 });
    sharedClient = new PoolAdapter(sharedPool);
    await sharedClient.none('CREATE EXTENSION IF NOT EXISTS timescaledb CASCADE');
    await sharedClient.none(`CREATE SCHEMA IF NOT EXISTS "${sharedSchema}"`);

    sharedStorage = new ObservabilityStoragePostgresVNext({
      client: sharedClient,
      schemaName: sharedSchema,
      // Shared conformance fixtures use fixed dates, outside the rolling discovery window.
      discovery: { lookbackSeconds: 0 },
    });
    await sharedStorage.init();
  });
  afterAll(async () => {
    try {
      if (sharedClient && sharedSchema) {
        await sharedClient.none(`DROP SCHEMA IF EXISTS "${sharedSchema}" CASCADE`);
      }
      if (sharedPool) {
        await sharedPool.end();
      }
    } finally {
      sharedStorage = undefined;
      sharedSchema = undefined;
      sharedClient = undefined;
      sharedPool = undefined;
    }
  });

  createObservabilityVNextTests({
    getStorage: async () => {
      if (!sharedStorage) {
        throw new Error('shared observability storage was not initialized');
      }
      return sharedStorage;
    },
    capabilities: {
      label: 'Postgres vNext',
      preferredStrategy: 'event-sourced',
      traceQuery: true,
      traceQueryDiscovery: true,
      threadQuery: true,
    },
    cleanup: async storage => {
      await storage.dangerouslyClearAll();
    },
  });

  it('reads accepted feedback identity from the primary while the read client has a stale snapshot', async () => {
    if (!sharedClient || !sharedSchema || !sharedStorage) throw new Error('shared storage was not initialized');
    await sharedStorage.dangerouslyClearAll();
    const readPool = new Pool({ connectionString: TIMESCALE_URL, max: 1 });
    const readClient = new PoolAdapter(readPool);
    const splitStore = new ObservabilityStoragePostgresVNext({
      client: sharedClient,
      readClient,
      schemaName: sharedSchema,
    });
    const feedback = {
      feedbackId: 'replica-feedback',
      traceId: 'replica-trace',
      timestamp: new Date(),
      feedbackType: 'thumbs',
      feedbackSource: 'user',
      value: 1,
    };
    try {
      // A real repeatable-read snapshot models a replica that has not replayed the primary write.
      await readClient.none('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await readClient.any(`SELECT * FROM "${sharedSchema}".mastra_feedback_events`);
      await splitStore.createFeedback({ feedback, onConflict: 'ignore' });
      await splitStore.createFeedback({
        feedback: { ...feedback, timestamp: new Date(feedback.timestamp.getTime() + 1), value: -1 },
        onConflict: 'ignore',
      });
      expect(await readClient.any(`SELECT * FROM "${sharedSchema}".mastra_feedback_events`)).toEqual([]);
      expect(await splitStore.getFeedbackById(feedback.feedbackId)).toMatchObject(feedback);
    } finally {
      await readClient.none('ROLLBACK');
      await readPool.end();
      await sharedStorage.dangerouslyClearAll();
    }
  });

  it('ignores duplicate feedback in overlapping batches with reversed ID order', async () => {
    if (!sharedStorage) throw new Error('shared storage was not initialized');
    await sharedStorage.dangerouslyClearAll();
    const feedbacks = Array.from({ length: 1000 }, (_, i) => ({
      feedbackId: `batch-feedback-${i}`,
      traceId: 'batch-trace',
      timestamp: new Date(),
      feedbackType: 'thumbs',
      feedbackSource: 'user',
      value: 1,
    }));
    try {
      await Promise.all([
        sharedStorage.batchCreateFeedback({ feedbacks, onConflict: 'ignore' }),
        sharedStorage.batchCreateFeedback({
          feedbacks: [...feedbacks]
            .reverse()
            .map(feedback => ({ ...feedback, timestamp: new Date(feedback.timestamp.getTime() + 1) })),
          onConflict: 'ignore',
        }),
      ]);
      expect((await sharedStorage.getFeedbackAggregate({ feedbackType: 'thumbs', aggregation: 'count' })).value).toBe(
        1000,
      );
    } finally {
      await sharedStorage.dangerouslyClearAll();
    }
  });

  it('retains changed-timestamp feedback versions while querying only the latest accepted write', async () => {
    if (!sharedStorage || !sharedClient || !sharedSchema)
      throw new Error('shared observability storage was not initialized');
    await sharedStorage.dangerouslyClearAll();
    try {
      await sharedStorage.createSpan({
        span: {
          traceId: 'feedback-physical-trace',
          spanId: 'feedback-physical-root',
          parentSpanId: null,
          name: 'feedback-physical-root',
          spanType: SpanType.AGENT_RUN,
          isEvent: false,
          startedAt: new Date('2026-08-10T00:00:00Z'),
          endedAt: new Date('2026-08-10T00:00:01Z'),
        },
      });
      const feedback = {
        feedbackId: 'feedback-physical-supersession',
        timestamp: new Date('2026-08-10T02:00:00Z'),
        traceId: 'feedback-physical-trace',
        spanId: null,
        feedbackSource: 'old-physical-source',
        feedbackType: 'rating',
        value: 1,
        comment: null,
        experimentId: null,
        sourceId: null,
        metadata: null,
      };
      await sharedStorage.createFeedback({ feedback });
      await sharedStorage.createFeedback({
        feedback: {
          ...feedback,
          timestamp: new Date('2026-08-10T01:00:00Z'),
          feedbackSource: 'current-physical-source',
        },
      });

      const rows = await sharedClient.any<{ cursorId: string; feedbackSource: string }>(
        `SELECT "cursorId", "feedbackSource" FROM "${sharedSchema}"."mastra_feedback_events" WHERE "feedbackId" = $1 ORDER BY "cursorId"`,
        [feedback.feedbackId],
      );
      expect(rows.map(row => row.feedbackSource)).toEqual(['old-physical-source', 'current-physical-source']);

      const queryBySource = async (feedbackSource: string) => {
        const response = await sharedStorage!.queryTraces(
          planTraceQuery(
            parseTraceQueryRequest({
              timeRange: { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' },
              where: {
                feedback: {
                  some: { op: 'eq', left: { path: 'feedbackSource' }, right: { literal: feedbackSource } },
                },
              },
            }),
          ),
        );
        return normalizeTraceQueryResponse(response);
      };
      await expect(queryBySource('old-physical-source')).resolves.toEqual([]);
      await expect(queryBySource('current-physical-source')).resolves.toEqual([{ traceId: 'feedback-physical-trace' }]);

      await sharedStorage.createFeedback({
        feedback: {
          ...feedback,
          timestamp: new Date('2026-08-10T01:00:00Z'),
          feedbackSource: 'same-timestamp-current-source',
          value: 'updated value',
          comment: 'updated comment',
        },
      });
      const updatedRows = await sharedClient.any<{
        comment: string | null;
        cursorId: string;
        feedbackSource: string;
        valueNumber: number | null;
        valueString: string | null;
      }>(
        `SELECT "cursorId", "feedbackSource", "valueString", "valueNumber", "comment" FROM "${sharedSchema}"."mastra_feedback_events" WHERE "feedbackId" = $1 ORDER BY "cursorId"`,
        [feedback.feedbackId],
      );
      expect(updatedRows).toHaveLength(2);
      expect(updatedRows[1]).toMatchObject({
        feedbackSource: 'same-timestamp-current-source',
        valueString: 'updated value',
        valueNumber: null,
        comment: 'updated comment',
      });
      expect(BigInt(updatedRows[1]!.cursorId)).toBeGreaterThan(BigInt(rows[1]!.cursorId));
      await expect(queryBySource('current-physical-source')).resolves.toEqual([]);
      await expect(queryBySource('same-timestamp-current-source')).resolves.toEqual([
        { traceId: 'feedback-physical-trace' },
      ]);
    } finally {
      await sharedStorage.dangerouslyClearAll();
    }
  });

  describe('aggregateTraces', () => {
    const TIME_RANGE = { from: '2026-08-01T00:00:00Z', to: '2026-08-08T00:00:00Z' };

    beforeAll(async () => {
      if (!sharedStorage) throw new Error('shared observability storage was not initialized');
      await sharedStorage.dangerouslyClearAll();
      await writeTraceQueryFixture(sharedStorage, TRACE_AGGREGATE_FIXTURE_DATA, 'event-sourced');
    });
    afterAll(async () => {
      await sharedStorage?.dangerouslyClearAll();
    });

    it.each(TRACE_AGGREGATE_CONFORMANCE_CASES.map(testCase => [testCase.name, testCase] as const))(
      'matches the reference evaluator: %s',
      async (_name, testCase) => {
        const plan = planTraceAggregate(parseTraceAggregateRequest(testCase.request), { scope: testCase.scope });
        const response = await sharedStorage!.aggregateTraces(plan);
        expect(traceAggregateResponseMismatch(response, testCase), JSON.stringify(response)).toBeNull();
      },
    );

    it.each<[string, Record<string, unknown> | undefined, TraceQueryTenantScope | undefined]>([
      ['the whole window', undefined, undefined],
      ['a where filter', { op: 'eq', left: { path: 'status' }, right: { literal: 'error' } }, undefined],
      ['a metadata filter', { op: 'eq', left: { path: 'metadata.tenant' }, right: { literal: 'acme' } }, undefined],
      [
        'a root entityId filter',
        { op: 'eq', left: { path: 'entityId' }, right: { literal: 'nightly-scorer' } },
        undefined,
      ],
      ['a tenant scope', undefined, { organizationId: 'org-b' }],
    ])('counts the same traces as queryTraces for %s', async (_name, where, scope) => {
      const aggregate = await sharedStorage!.aggregateTraces(
        planTraceAggregate(parseTraceAggregateRequest({ timeRange: TIME_RANGE, where, measures: ['count'] }), {
          scope,
        }),
      );
      const traces = await sharedStorage!.queryTraces(
        planTraceQuery(parseTraceQueryRequest({ timeRange: TIME_RANGE, where, pagination: { page: 0, perPage: 1 } }), {
          scope,
        }),
      );
      const total = 'pagination' in traces ? traces.pagination?.total : undefined;
      expect(total).toBeGreaterThan(0);
      expect(aggregate.rows).toEqual([{ measures: { count: total } }]);
    });
  });

  describe('aggregateTraces over a 365-day window', () => {
    beforeAll(async () => {
      if (!sharedStorage) throw new Error('shared observability storage was not initialized');
      await sharedStorage.dangerouslyClearAll();
      await writeTraceQueryFixture(sharedStorage, TRACE_AGGREGATE_YEAR_FIXTURE_DATA, 'event-sourced');
    });
    afterAll(async () => {
      await sharedStorage?.dangerouslyClearAll();
    });

    it.each(TRACE_AGGREGATE_YEAR_CONFORMANCE_CASES.map(testCase => [testCase.name, testCase] as const))(
      'matches the reference evaluator: %s',
      async (_name, testCase) => {
        const plan = planTraceAggregate(parseTraceAggregateRequest(testCase.request), { scope: testCase.scope });
        const response = await sharedStorage!.aggregateTraces(plan);
        expect(traceAggregateResponseMismatch(response, testCase), JSON.stringify(response)).toBeNull();
      },
    );
  });

  describe('aggregateTraces token and cost measures', () => {
    beforeAll(async () => {
      if (!sharedStorage) throw new Error('shared observability storage was not initialized');
      await sharedStorage.dangerouslyClearAll();
      await writeTraceAggregateFixture(sharedStorage, TRACE_AGGREGATE_TOKEN_FIXTURE_DATA, 'event-sourced');
    });
    afterAll(async () => {
      await sharedStorage?.dangerouslyClearAll();
    });

    it.each(TRACE_AGGREGATE_TOKEN_CONFORMANCE_CASES.map(testCase => [testCase.name, testCase] as const))(
      'matches the reference evaluator: %s',
      async (_name, testCase) => {
        const plan = planTraceAggregate(parseTraceAggregateRequest(testCase.request), { scope: testCase.scope });
        const response = await sharedStorage!.aggregateTraces(plan);
        expect(traceAggregateResponseMismatch(response, testCase), JSON.stringify(response)).toBeNull();
      },
    );

    it('counts the same traces as queryTraces with token measures requested', async () => {
      const timeRange = { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' };
      const aggregate = await sharedStorage!.aggregateTraces(
        planTraceAggregate(parseTraceAggregateRequest({ timeRange, measures: ['count', 'tokens.total.sum'] })),
      );
      const traces = await sharedStorage!.queryTraces(
        planTraceQuery(parseTraceQueryRequest({ timeRange, pagination: { page: 0, perPage: 1 } })),
      );
      const total = 'pagination' in traces ? traces.pagination?.total : undefined;
      expect(total).toBe(11);
      expect(aggregate.rows[0]?.measures.count).toBe(total);
    });
  });

  describe('aggregateSpans', () => {
    beforeAll(async () => {
      if (!sharedStorage) throw new Error('shared observability storage was not initialized');
      await sharedStorage.dangerouslyClearAll();
      await writeTraceAggregateFixture(sharedStorage, SPAN_AGGREGATE_FIXTURE_DATA, 'event-sourced');
    });
    afterAll(async () => {
      await sharedStorage?.dangerouslyClearAll();
    });

    it.each(SPAN_AGGREGATE_CONFORMANCE_CASES.map(testCase => [testCase.name, testCase] as const))(
      'matches the reference evaluator: %s',
      async (_name, testCase) => {
        const plan = planSpanAggregate(testCase.request, { scope: testCase.scope });
        const response = await sharedStorage!.aggregateSpans(plan);
        expect(traceAggregateResponseMismatch(response, testCase), JSON.stringify(response)).toBeNull();
      },
    );

    it('counts the same spans querySpans pages through', async () => {
      const timeRange = { from: '2026-08-01T00:00:00Z', to: '2026-08-04T00:00:00Z' };
      const aggregate = await sharedStorage!.aggregateSpans(planSpanAggregate({ timeRange, measures: ['count'] }));
      const spans = await sharedStorage!.querySpans(planSpanQuery({ timeRange }));
      expect(spans.spans).toHaveLength(8);
      expect(aggregate.rows[0]?.measures.count).toBe(spans.spans.length);
    });
  });

  describe('aggregateTraces token metric edge cases', () => {
    beforeAll(async () => {
      if (!sharedStorage) throw new Error('shared observability storage was not initialized');
      await sharedStorage.dangerouslyClearAll();
      await writeTraceAggregateFixture(sharedStorage, TRACE_AGGREGATE_TOKEN_EDGE_FIXTURE_DATA, 'event-sourced');
    });
    afterAll(async () => {
      await sharedStorage?.dangerouslyClearAll();
    });

    it.each(TRACE_AGGREGATE_TOKEN_EDGE_CONFORMANCE_CASES.map(testCase => [testCase.name, testCase] as const))(
      '%s',
      async (_name, testCase) => {
        // The primary key is (metricId, timestamp), so both retried copies are stored.
        const rows = await sharedClient!.any<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM "${sharedSchema}"."mastra_metric_events" WHERE "metricId" = 'edge-dup'`,
        );
        expect(rows).toEqual([{ count: '2' }]);
        const plan = planTraceAggregate(parseTraceAggregateRequest(testCase.request), { scope: testCase.scope });
        const response = await sharedStorage!.aggregateTraces(plan);
        expect(traceAggregateResponseMismatch(response, testCase), JSON.stringify(response)).toBeNull();
      },
    );
  });
});

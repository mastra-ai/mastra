export * from './outcome-fields';
export * from './span-aggregate';
export * from './trace-aggregate';
export * from './trace-query';
export * from './trace-query-discovery';

import { coreFeatures } from '@mastra/core/features';
import { EntityType, SpanType } from '@mastra/core/observability';
import {
  parseGetTraceQueryFieldsArgs,
  parseGetTraceQueryValuesArgs,
  parseQueryThreadsInput,
  parseTraceQueryRequest,
  planThreadQuery,
  planTraceQuery,
  planTraceQueryObservedFields,
  planTraceQueryValues,
  TraceQueryCursorError,
} from '@mastra/core/storage';
import type {
  TraceQueryTenantScope,
  CreateFeedbackRecord,
  CreateMetricRecord,
  CreateScoreRecord,
  CreateSpanRecord,
  ObservabilityStorage,
  TraceQueryRequest,
} from '@mastra/core/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VNEXT_BASE_DATE, makeSpan } from './data';
import { createOutcomeFieldTests } from './outcome-fields';
import { TIMING_FIELDS, timingValue } from './timing-fields';
import type { TraceAggregateFixtureData } from './trace-aggregate';
import {
  collectTraceQueryPages,
  normalizeTraceQueryResponse,
  THREAD_QUERY_CONFORMANCE_CASES,
  THREAD_QUERY_FIXTURE_DATA,
  TRACE_QUERY_CONFORMANCE_CASES,
  TRACE_QUERY_FEEDBACK_REPLACEMENT_SCENARIOS,
  TRACE_QUERY_FIXTURE_DATA,
  TRACE_QUERY_ORDINAL_FIXTURE_DATA,
  TRACE_QUERY_SCORE_REPLACEMENT_CASES,
  TRACE_QUERY_SCORE_REPLACEMENT_FIXTURE_DATA,
} from './trace-query';
import type { ThreadQueryConformanceCase, TraceQueryConformanceCase, TraceQueryFixtureData } from './trace-query';
import {
  TRACE_QUERY_DISCOVERY_FIXTURE_DATA,
  TRACE_QUERY_DISCOVERY_TIME_RANGE,
  TRACE_QUERY_DISCOVERY_SCOPED_TIME_RANGE,
} from './trace-query-discovery';

export interface ObservabilityVNextCapabilities {
  /**
   * Adapter label used in the describe title (e.g. "InMemoryStore", "DuckDB",
   * "ClickHouse vNext"). Lets each adapter's shared-suite output be greppable.
   */
  label: string;
  /**
   * Preferred tracing strategy this adapter reports through
   * `observabilityStrategy.preferred`. Currently informational — strategy-specific
   * tests live in adapter test files until they are lifted into this suite.
   */
  preferredStrategy: 'event-sourced' | 'insert-only' | 'batch-with-updates';
  /** Whether this adapter implements the advanced trusted trace-query plan. */
  traceQuery?: boolean;
  /** Whether this adapter implements bounded trace-query field and value discovery. */
  traceQueryDiscovery?: boolean;
  /** Whether this adapter implements the trusted thread-query plan. */
  threadQuery?: boolean;
  /**
   * The span write model used to seed trace-query conformance fixtures. Completion-only
   * adapters receive only completed span records. Score and feedback history is always
   * written unchanged so adapters must implement their own current-record semantics.
   */
  traceQuerySpanWriteModel?: 'event-sourced' | 'completion-only';
  /** Whether feedback value predicates distinguish numbers from numeric-looking strings. Defaults to true. */
  traceQueryStrictFeedbackValueTypes?: boolean;
  /** Whether concurrent replacements atomically preserve feedback identity. Defaults to true. */
  concurrentFeedbackIdentity?: boolean;
}

export interface CreateObservabilityVNextTestsOptions {
  /**
   * Factory called once per test (after the previous run's storage has been
   * cleaned up) that returns a fresh ObservabilityStorage instance.
   */
  getStorage: () => Promise<ObservabilityStorage> | ObservabilityStorage;
  capabilities: ObservabilityVNextCapabilities;
  /**
   * Optional teardown hook called after each test. Defaults to
   * `storage.dangerouslyClearAll()`.
   */
  cleanup?: (storage: ObservabilityStorage) => Promise<void> | void;
  /**
   * Optional hook for adapters whose discovery surface is fed by asynchronous
   * helper tables (e.g. ClickHouse vNext's refreshable materialized views).
   * Called after the discovery test fixtures are written but before any
   * discovery assertion runs. Adapters with synchronous discovery (InMemory,
   * DuckDB) can omit this — discovery reads will already reflect the writes.
   */
  refreshDiscovery?: (storage: ObservabilityStorage) => Promise<void> | void;
  /**
   * Optional hook for adapters whose signal-table dedup happens via background
   * merges instead of inline on insert (ClickHouse's `ReplacingMergeTree`).
   * Called inside retry-idempotency tests between the duplicate insert and the
   * read assertion so the duplicate is collapsed in time. Adapters that dedupe
   * inline (InMemory upsert-by-id, DuckDB `INSERT OR IGNORE`) can omit this.
   */
  flushPendingMerges?: (storage: ObservabilityStorage) => Promise<void> | void;
}

/**
 * Shared observability vNext test suite. Captures behaviour every adapter that
 * implements the vNext ObservabilityStorage contract must satisfy: score and
 * feedback OLAP queries, logs, metrics aggregates/breakdowns/time-series/
 * percentiles, delta polling, listBranches, getBranch, getStructure /
 * getTraceLight.
 *
 * Adapter-specific behaviour (strategy-specific reconstruction, migration,
 * retention, retry idempotency on persistent storage, internal helpers like
 * `extractBranchSpans`) stays in the adapter's own test file.
 */
/**
 * Polls `fn` until `predicate` returns true. Used in tests that read through
 * adapter components with eventual visibility (e.g. ClickHouse incremental
 * materialized views) so the assertion isn't racey. Adapters with synchronous
 * reads (InMemory, DuckDB) satisfy the predicate on the first call.
 */
/**
 * How a completion-only store receives root versions. By default each trace gets its current root
 * once. `superseded-first` and `current-first` write every completed version of a root, in that
 * order, as an exporter that re-exports a resumed run would (a store that never merges them must
 * still read the current one).
 */
export type TraceRootVersionWrites = 'current-only' | 'superseded-first' | 'current-first';

function traceQueryFixtureForWriteModel(
  data: TraceQueryFixtureData,
  writeModel: ObservabilityVNextCapabilities['traceQuerySpanWriteModel'],
  rootVersions: TraceRootVersionWrites,
) {
  if (writeModel !== 'completion-only') {
    return { spans: data.spans, relatedSpans: [], scores: data.scores, feedback: data.feedback };
  }

  const roots = new Map<string | null, TraceQueryFixtureData['spans'][number]>();
  const superseded: TraceQueryFixtureData['spans'] = [];
  const spans = new Map<string, TraceQueryFixtureData['spans'][number]>();
  for (const span of data.spans) {
    if (span.parentSpanId === null) {
      const previous = roots.get(span.traceId);
      if (previous && !previous.isPending) superseded.push(previous);
      roots.set(span.traceId, span);
    } else {
      spans.set(`${span.traceId}\u0000${span.spanId}`, span);
    }
  }

  const current = [...roots.values()].filter(root => !root.isPending);
  return {
    spans:
      rootVersions === 'superseded-first'
        ? [...superseded, ...current]
        : rootVersions === 'current-first'
          ? [...current, ...superseded]
          : current,
    // Completion-only writers never see a span before it ends.
    relatedSpans: [...spans.values()].filter(span => !span.isPending),
    scores: data.scores,
    feedback: data.feedback,
  };
}

export async function writeTraceQueryFixture(
  storage: ObservabilityStorage,
  data: TraceQueryFixtureData,
  writeModel: ObservabilityVNextCapabilities['traceQuerySpanWriteModel'],
  rootVersions: TraceRootVersionWrites = 'current-only',
) {
  const fixture = traceQueryFixtureForWriteModel(data, writeModel, rootVersions);
  const records: CreateSpanRecord[] = [...fixture.spans, ...fixture.relatedSpans]
    .filter(span => span.traceId !== null)
    .map(span => ({
      traceId: span.traceId!,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      name: span.name,
      spanType: span.spanType as SpanType,
      isEvent: false,
      startedAt: new Date(span.startedAt),
      endedAt: span.endedAt ? new Date(span.endedAt) : null,
      threadId: span.threadId,
      resourceId: span.resourceId,
      entityType: span.entityType as EntityType,
      entityId: span.entityId,
      entityName: span.entityName,
      entityVersionId: span.entityVersionId,
      parentEntityVersionId: span.parentEntityVersionId,
      rootEntityVersionId: span.rootEntityVersionId,
      environment: span.environment,
      organizationId: span.organizationId,
      serviceName: span.serviceName ?? null,
      // Spans carry execution provenance as `source`; stores expose it as `executionSource`.
      source: span.executionSource ?? null,
      runId: span.runId ?? null,
      userId: span.userId ?? null,
      sessionId: span.sessionId ?? null,
      experimentId: span.experimentId ?? null,
      requestId: span.requestId ?? null,
      parentEntityType: (span.parentEntityType ?? null) as EntityType | null,
      parentEntityId: span.parentEntityId ?? null,
      parentEntityName: span.parentEntityName ?? null,
      rootEntityType: (span.rootEntityType ?? null) as EntityType | null,
      rootEntityId: span.rootEntityId ?? null,
      rootEntityName: span.rootEntityName ?? null,
      model: span.model ?? null,
      provider: span.provider ?? null,
      timeToFirstChunkMs: span.timeToFirstChunkMs ?? null,
      timeToFirstTokenMs: span.timeToFirstTokenMs ?? null,
      tags: span.tags,
      attributes: span.attributes,
      metadata: span.metadata,
      error: span.error as CreateSpanRecord['error'],
    }));
  for (const span of records) await storage.createSpan({ span });

  const scores = fixture.scores
    .filter(score => score.score !== null)
    .map(score => {
      const timestamp = new Date(score.timestamp);
      return {
        id: score.scoreId,
        scoreId: score.scoreId,
        traceId: score.traceId,
        spanId: score.spanId,
        scorerId: score.scorerId,
        scorerVersion: score.scorerVersion,
        scoreSource: score.scoreSource,
        score: score.score!,
        entityVersionId: score.entityVersionId,
        parentEntityVersionId: score.parentEntityVersionId,
        rootEntityVersionId: score.rootEntityVersionId,
        organizationId: score.organizationId ?? undefined,
        resourceId: score.resourceId ?? undefined,
        timestamp,
        createdAt: timestamp,
        updatedAt: null,
      };
    });
  for (const score of scores) await storage.createScore({ score });

  for (const feedback of fixture.feedback) {
    await storage.createFeedback({
      feedback: {
        feedbackId: feedback.feedbackId,
        traceId: feedback.traceId,
        spanId: null,
        timestamp: new Date(feedback.timestamp),
        feedbackType: feedback.feedbackType,
        feedbackSource: feedback.feedbackSource,
        feedbackUserId: feedback.feedbackUserId,
        sourceId: feedback.sourceId,
        value: feedback.value,
        comment: feedback.comment,
        entityVersionId: feedback.entityVersionId,
        parentEntityVersionId: feedback.parentEntityVersionId,
        rootEntityVersionId: feedback.rootEntityVersionId,
        organizationId: feedback.organizationId ?? undefined,
        resourceId: feedback.resourceId ?? undefined,
        metadata: null,
      },
    });
  }
}

/**
 * Writes a trace-aggregate fixture: the trace-query fixture plus its token metric rows.
 * The n-th copy of each `metricId` goes in batch n, so duplicates always arrive in
 * separate inserts (ClickHouse writes each insert as its own part, which is what an
 * exporter retry produces).
 */
export async function writeTraceAggregateFixture(
  storage: ObservabilityStorage,
  data: TraceAggregateFixtureData,
  writeModel: ObservabilityVNextCapabilities['traceQuerySpanWriteModel'],
  rootVersions: TraceRootVersionWrites = 'current-only',
) {
  await writeTraceQueryFixture(storage, data, writeModel, rootVersions);

  const batches: CreateMetricRecord[][] = [];
  const copies = new Map<string, number>();
  for (const metric of data.metrics ?? []) {
    const copy = copies.get(metric.metricId) ?? 0;
    copies.set(metric.metricId, copy + 1);
    (batches[copy] ??= []).push({
      metricId: metric.metricId,
      timestamp: new Date(metric.timestamp),
      name: metric.name,
      value: metric.value,
      traceId: metric.traceId,
      spanId: metric.spanId,
      provider: metric.provider,
      model: metric.model,
      estimatedCost: metric.estimatedCost,
      costUnit: metric.costUnit,
      costMetadata: metric.costMetadata,
      organizationId: metric.organizationId,
      resourceId: metric.resourceId,
      labels: {},
    });
  }
  for (const metrics of batches) await storage.batchCreateMetrics({ metrics });
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const intervalMs = opts.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  let lastValue: T | undefined;
  while (Date.now() < deadline) {
    lastValue = await fn();
    if (predicate(lastValue)) return lastValue;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return lastValue as T;
}

export function createObservabilityVNextTests(options: CreateObservabilityVNextTestsOptions) {
  const { capabilities, getStorage, cleanup, refreshDiscovery, flushPendingMerges } = options;

  describe(`observability vNext shared suite — ${capabilities.label}`, () => {
    let storage: ObservabilityStorage;

    beforeEach(async () => {
      storage = await getStorage();
    });

    afterEach(async () => {
      if (cleanup) {
        await cleanup(storage);
      } else {
        await storage.dangerouslyClearAll();
      }
    });

    const runsConformanceCase = (testCase: TraceQueryConformanceCase | ThreadQueryConformanceCase) =>
      !(testCase.requiresStrictFeedbackValueTypes && capabilities.traceQueryStrictFeedbackValueTypes === false) &&
      (testCase.requiresFeature === undefined || storage.getFeatures()?.includes(testCase.requiresFeature) === true);

    it('reports observability strategy preference', () => {
      expect(storage.observabilityStrategy?.preferred).toBe(capabilities.preferredStrategy);
    });

    if (capabilities.traceQueryDiscovery) {
      const observedFields = async (
        args: {
          predicateScope: 'trace' | 'spans' | 'scores' | 'feedback';
          search?: string;
          limit?: number;
          timeRange?: { from: string; to: string };
        },
        scope?: TraceQueryTenantScope,
      ) => {
        const normalized = parseGetTraceQueryFieldsArgs({
          timeRange: TRACE_QUERY_DISCOVERY_TIME_RANGE,
          ...args,
        });
        return storage.getTraceQueryObservedFields(planTraceQueryObservedFields(normalized, { scope }));
      };
      const values = async (
        args: {
          predicateScope: 'trace' | 'spans' | 'scores' | 'feedback';
          path: string;
          search?: string;
          limit?: number;
          timeRange?: { from: string; to: string };
        },
        scope?: TraceQueryTenantScope,
      ) => {
        const normalized = parseGetTraceQueryValuesArgs({
          timeRange: TRACE_QUERY_DISCOVERY_TIME_RANGE,
          ...args,
        });
        return storage.getTraceQueryValues(planTraceQueryValues(normalized, { scope }));
      };

      const writeDiscoveryFixture = () =>
        writeTraceQueryFixture(storage, TRACE_QUERY_DISCOVERY_FIXTURE_DATA, capabilities.traceQuerySpanWriteModel);

      it('discovers only executable top-level string metadata fields from current qualified roots', async () => {
        await writeDiscoveryFixture();
        await expect(observedFields({ predicateScope: 'trace' })).resolves.toEqual({
          observedFields: [
            expect.objectContaining({ path: 'metadata.customer', occurrences: 3 }),
            expect.objectContaining({ path: 'metadata.region', occurrences: 3 }),
            expect.objectContaining({ path: 'metadata.escapedValue', occurrences: 2 }),
            expect.objectContaining({ path: 'metadata.literalPattern', occurrences: 2 }),
            expect.objectContaining({ path: 'metadata.unicodeValue', occurrences: 2 }),
            expect.objectContaining({ path: 'metadata.percent%key', occurrences: 1 }),
            expect.objectContaining({ path: 'metadata.under_score', occurrences: 1 }),
          ],
          observedFieldsTruncated: false,
        });
        await expect(observedFields({ predicateScope: 'trace', search: 'REGION' })).resolves.toEqual({
          observedFields: [expect.objectContaining({ path: 'metadata.region', occurrences: 3 })],
          observedFieldsTruncated: false,
        });
        await expect(observedFields({ predicateScope: 'trace', search: '%' })).resolves.toEqual({
          observedFields: [expect.objectContaining({ path: 'metadata.percent%key', occurrences: 1 })],
          observedFieldsTruncated: false,
        });
        await expect(observedFields({ predicateScope: 'trace', search: '_' })).resolves.toEqual({
          observedFields: [expect.objectContaining({ path: 'metadata.under_score', occurrences: 1 })],
          observedFieldsTruncated: false,
        });
        await expect(observedFields({ predicateScope: 'trace', limit: 2 })).resolves.toEqual({
          observedFields: [
            expect.objectContaining({ path: 'metadata.customer', occurrences: 3 }),
            expect.objectContaining({ path: 'metadata.region', occurrences: 3 }),
          ],
          observedFieldsTruncated: true,
        });
        await expect(observedFields({ predicateScope: 'spans' })).resolves.toEqual({
          observedFields: [],
          observedFieldsTruncated: false,
        });
      });

      it('discovers deterministic string values across every predicate scope', async () => {
        await writeDiscoveryFixture();
        await expect(values({ predicateScope: 'trace', path: 'metadata.region' })).resolves.toEqual({
          values: [
            { value: 'us-west-2', count: 2 },
            { value: 'eu-west-1', count: 1 },
          ],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'trace', path: 'metadata.escapedValue' })).resolves.toEqual({
          values: [{ value: 'quote" and slash\\ with 雪', count: 2 }],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'trace', path: 'metadata.unicodeValue' })).resolves.toEqual({
          values: [
            { value: '大阪', count: 1 },
            { value: '東京', count: 1 },
          ],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'trace', path: 'environment', limit: 1 })).resolves.toEqual({
          values: [{ value: 'production', count: 2 }],
          valuesTruncated: true,
        });
        // Root span name/type come from current qualified roots only: no superseded, pending, or child spans.
        await expect(values({ predicateScope: 'trace', path: 'spanType' })).resolves.toEqual({
          values: [
            { value: 'agent_run', count: 2 },
            { value: 'workflow_run', count: 1 },
          ],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'trace', path: 'name', search: 'SYNC' })).resolves.toEqual({
          values: [{ value: 'nightly-sync', count: 1 }],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'spans', path: 'model' })).resolves.toEqual({
          values: [
            { value: 'claude-sonnet-4-6', count: 2 },
            { value: 'gpt-5', count: 1 },
          ],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'scores', path: 'scorerId' })).resolves.toEqual({
          values: [
            { value: 'quality', count: 2 },
            { value: 'safety', count: 1 },
          ],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'feedback', path: 'feedbackType' })).resolves.toEqual({
          values: [
            { value: 'thumbs', count: 2 },
            { value: 'rating', count: 1 },
          ],
          valuesTruncated: false,
        });
      });

      it('applies the trusted tenant scope to field and value discovery', async () => {
        await writeDiscoveryFixture();
        const timeRange = TRACE_QUERY_DISCOVERY_SCOPED_TIME_RANGE;
        await expect(values({ predicateScope: 'trace', path: 'environment', timeRange })).resolves.toEqual({
          values: [
            { value: 'scoped-a-env', count: 1 },
            { value: 'scoped-b-env', count: 1 },
          ],
          valuesTruncated: false,
        });
        await expect(
          values({ predicateScope: 'trace', path: 'environment', timeRange }, { organizationId: 'org-a' }),
        ).resolves.toEqual({ values: [{ value: 'scoped-a-env', count: 1 }], valuesTruncated: false });
        await expect(
          values(
            { predicateScope: 'trace', path: 'environment', timeRange },
            { organizationId: 'org-a', resourceId: 'project-2' },
          ),
        ).resolves.toEqual({ values: [], valuesTruncated: false });
        await expect(
          observedFields({ predicateScope: 'trace', timeRange }, { organizationId: 'org-b' }),
        ).resolves.toEqual({
          observedFields: [expect.objectContaining({ path: 'metadata.tenantB', occurrences: 1 })],
          observedFieldsTruncated: false,
        });
      });

      it('treats value search wildcard characters as literal substring text', async () => {
        await writeDiscoveryFixture();
        await expect(
          values({ predicateScope: 'trace', path: 'metadata.literalPattern', search: '%PROD_' }),
        ).resolves.toEqual({
          values: [{ value: '%prod_', count: 1 }],
          valuesTruncated: false,
        });
      });

      it('discovers tag values with per-trace counts from current qualified roots', async () => {
        await writeDiscoveryFixture();
        await expect(values({ predicateScope: 'trace', path: 'tags' })).resolves.toEqual({
          values: [
            { value: 'beta', count: 2 },
            { value: 'alpha', count: 1 },
          ],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'trace', path: 'tags', search: 'ALP' })).resolves.toEqual({
          values: [{ value: 'alpha', count: 1 }],
          valuesTruncated: false,
        });
        await expect(values({ predicateScope: 'trace', path: 'tags', limit: 1 })).resolves.toEqual({
          values: [{ value: 'beta', count: 2 }],
          valuesTruncated: true,
        });
      });
    }

    if (capabilities.traceQuery) {
      it('matches advanced predicate conformance when polling trace deltas', async () => {
        const feature = 'observability-delta-polling';
        const wasEnabled = coreFeatures.has(feature);
        coreFeatures.add(feature);
        try {
          const cases = TRACE_QUERY_CONFORMANCE_CASES.filter(
            testCase => !testCase.request.group && runsConformanceCase(testCase),
          );
          const requests = await Promise.all(
            cases.map(async testCase => {
              const request = {
                timeRange: testCase.request.timeRange,
                where: testCase.request.where,
                mode: 'delta' as const,
                limit: 2,
              };
              const bootstrap = await storage.queryTraces(
                planTraceQuery(parseTraceQueryRequest(request), { scope: testCase.scope }),
              );
              if (!('delta' in bootstrap)) throw new Error('Expected delta');
              return { testCase, request, after: bootstrap.deltaCursor };
            }),
          );
          await writeTraceQueryFixture(storage, TRACE_QUERY_FIXTURE_DATA, capabilities.traceQuerySpanWriteModel);
          for (const { testCase, request, after } of requests) {
            const expected = testCase.expected.map(row => ('traceId' in row ? row.traceId : '')).sort();
            const result = await waitFor(
              async () => {
                let cursor = after;
                const ids: string[] = [];
                for (let page = 0; page < 20; page++) {
                  const batch = await storage.queryTraces(
                    planTraceQuery(parseTraceQueryRequest({ ...request, after: cursor }), { scope: testCase.scope }),
                  );
                  if (!('delta' in batch)) throw new Error('Expected delta');
                  ids.push(...batch.traces.map(trace => trace.traceId));
                  cursor = batch.deltaCursor;
                  if (!batch.delta.hasMore) return ids.sort();
                }
                throw new Error('Delta pagination did not terminate');
              },
              ids => JSON.stringify(ids) === JSON.stringify(expected),
            );
            expect(result, testCase.name).toEqual(expected);
          }
        } finally {
          if (!wasEnabled) coreFeatures.delete(feature);
        }
      });

      it('hands numbered trace pages to delta polling and drains matching completed roots', async () => {
        const feature = 'observability-delta-polling';
        const wasEnabled = coreFeatures.has(feature);
        coreFeatures.add(feature);
        try {
          const timeRange = { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' };
          const predicate = {
            op: 'and' as const,
            args: [
              { op: 'exists' as const, path: 'threadId' },
              {
                op: 'not' as const,
                arg: { op: 'eq' as const, left: { path: 'traceId' }, right: { literal: 'excluded' } },
              },
            ],
          };
          const query = (fields: Partial<TraceQueryRequest>) =>
            storage.queryTraces(planTraceQuery(parseTraceQueryRequest({ timeRange, where: predicate, ...fields })));
          const page = await query({ pagination: { page: 0, perPage: 2 } });
          if (!('pagination' in page)) throw new Error('Expected numbered page');
          expect(page.traces).toEqual([]);
          expect(page.deltaCursor).toBeTruthy();
          const bootstrap = await query({ mode: 'delta' });
          if (!('delta' in bootstrap)) throw new Error('Expected delta');
          expect(bootstrap.traces).toEqual([]);
          expect(bootstrap.delta).toEqual({ limit: 10, hasMore: false });

          const template = TRACE_QUERY_FIXTURE_DATA.spans.find(span => span.parentSpanId === null && !span.isPending)!;
          const rows = ['delta-a', 'delta-b', 'delta-c'].map((traceId, i) => ({
            ...template,
            traceId,
            spanId: traceId,
            cursorId: 100 + i,
            threadId: 'delta-thread',
          }));
          await writeTraceQueryFixture(
            storage,
            {
              spans: [{ ...rows[0]!, traceId: 'excluded', spanId: 'excluded', name: 'excluded' }, ...rows],
              scores: [],
              feedback: [],
            },
            capabilities.traceQuerySpanWriteModel,
          );
          const first = await waitFor(
            () => query({ mode: 'delta', after: page.deltaCursor, limit: 2 }),
            result => 'delta' in result && result.traces.length === 2,
          );
          if (!('delta' in first)) throw new Error('Expected delta');
          expect(first.delta).toEqual({ limit: 2, hasMore: true });
          const second = await query({ mode: 'delta', after: first.deltaCursor, limit: 2 });
          if (!('delta' in second)) throw new Error('Expected delta');
          expect(second.delta.hasMore).toBe(false);
          expect([...first.traces, ...second.traces].map(trace => trace.traceId).sort()).toEqual([
            'delta-a',
            'delta-b',
            'delta-c',
          ]);
          const empty = await query({ mode: 'delta', after: second.deltaCursor });
          if (!('delta' in empty)) throw new Error('Expected delta');
          expect(empty.traces).toEqual([]);
          expect(empty.delta.hasMore).toBe(false);

          // A child write does not constitute a new root/completion candidate.
          await writeTraceQueryFixture(
            storage,
            { spans: [{ ...rows[0]!, spanId: 'child', parentSpanId: rows[0]!.spanId }], scores: [], feedback: [] },
            capabilities.traceQuerySpanWriteModel,
          );
          const childPoll = await query({ mode: 'delta', after: empty.deltaCursor });
          expect('traces' in childPoll && childPoll.traces).toEqual([]);
        } finally {
          if (!wasEnabled) coreFeatures.delete(feature);
        }
      });

      it('returns a root completed after the delta bootstrap', async () => {
        const feature = 'observability-delta-polling';
        const wasEnabled = coreFeatures.has(feature);
        coreFeatures.add(feature);
        try {
          const timeRange = { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' };
          const template = TRACE_QUERY_FIXTURE_DATA.spans.find(span => span.parentSpanId === null && !span.isPending)!;
          const root = { ...template, traceId: 'delta-completion', spanId: 'delta-completion' };
          await writeTraceQueryFixture(
            storage,
            { spans: [{ ...root, isPending: true, endedAt: null }], scores: [], feedback: [] },
            capabilities.traceQuerySpanWriteModel,
          );
          const bootstrap = await storage.queryTraces(
            planTraceQuery(parseTraceQueryRequest({ timeRange, mode: 'delta' })),
          );
          if (!('delta' in bootstrap)) throw new Error('Expected delta');
          await writeTraceQueryFixture(
            storage,
            { spans: [root], scores: [], feedback: [] },
            capabilities.traceQuerySpanWriteModel,
          );
          const poll = await waitFor(
            () =>
              storage.queryTraces(
                planTraceQuery(parseTraceQueryRequest({ timeRange, mode: 'delta', after: bootstrap.deltaCursor })),
              ),
            result => 'traces' in result && result.traces.length === 1,
          );
          expect('traces' in poll && poll.traces.map(trace => trace.traceId)).toEqual(['delta-completion']);
        } finally {
          if (!wasEnabled) coreFeatures.delete(feature);
        }
      });

      it('matches the shared advanced trace-query conformance cases without merge assistance', async () => {
        await writeTraceQueryFixture(storage, TRACE_QUERY_FIXTURE_DATA, capabilities.traceQuerySpanWriteModel);

        for (const testCase of TRACE_QUERY_CONFORMANCE_CASES) {
          if (!runsConformanceCase(testCase)) continue;
          const plan = planTraceQuery(parseTraceQueryRequest(testCase.request), { scope: testCase.scope });
          const response = await storage.queryTraces(plan);
          expect(normalizeTraceQueryResponse(response), testCase.name).toEqual(testCase.expected);
        }

        const pagedTraceIds: string[] = [];
        let after: string | undefined;
        do {
          const pagePlan = planTraceQuery(
            parseTraceQueryRequest({
              timeRange: { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' },
              page: { limit: 2, ...(after ? { after } : {}) },
            }),
          );
          const response = await storage.queryTraces(pagePlan);
          if (!('traces' in response) || !('page' in response)) throw new Error('Expected keyset trace results');
          pagedTraceIds.push(...response.traces.map(trace => trace.traceId));
          after = response.page.next ?? undefined;
        } while (after);
        expect(pagedTraceIds).toEqual(['trace-d', 'trace-c', 'trace-a', 'trace-b']);
        expect(new Set(pagedTraceIds).size).toBe(pagedTraceIds.length);
      });

      describe('score replacement conformance', () => {
        it('uses one current score per scoreId before trace predicates', async () => {
          await writeTraceQueryFixture(
            storage,
            TRACE_QUERY_SCORE_REPLACEMENT_FIXTURE_DATA,
            capabilities.traceQuerySpanWriteModel,
          );

          for (const testCase of TRACE_QUERY_SCORE_REPLACEMENT_CASES) {
            const plan = planTraceQuery(parseTraceQueryRequest(testCase.request));
            const response = await storage.queryTraces(plan);
            expect.soft(normalizeTraceQueryResponse(response), testCase.name).toEqual(testCase.expected);
          }
        });
      });

      it('matches list-compatible trace-query page boundaries and metadata', async () => {
        await writeTraceQueryFixture(storage, TRACE_QUERY_FIXTURE_DATA, capabilities.traceQuerySpanWriteModel);
        const pages = [
          { page: 0, ids: ['trace-d', 'trace-c'], hasMore: true },
          { page: 1, ids: ['trace-a', 'trace-b'], hasMore: false },
          { page: 2, ids: [], hasMore: false },
        ];

        const consecutiveIds: string[] = [];
        for (const expected of pages) {
          const plan = planTraceQuery(
            parseTraceQueryRequest({
              timeRange: { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' },
              pagination: { page: expected.page, perPage: 2 },
            }),
          );
          const response = await storage.queryTraces(plan);
          if (!('traces' in response) || !('pagination' in response)) throw new Error('Expected paginated traces');
          expect(response.traces.map(trace => trace.traceId)).toEqual(expected.ids);
          expect(response.pagination).toEqual({
            total: 4,
            page: expected.page,
            perPage: 2,
            hasMore: expected.hasMore,
          });
          if (expected.page < 2) consecutiveIds.push(...response.traces.map(trace => trace.traceId));
        }
        expect(consecutiveIds).toEqual(['trace-d', 'trace-c', 'trace-a', 'trace-b']);
        expect(new Set(consecutiveIds).size).toBe(consecutiveIds.length);

        const filteredPlan = planTraceQuery(
          parseTraceQueryRequest({
            timeRange: { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' },
            where: { op: 'exists', path: 'threadId' },
            orderBy: [{ field: 'startedAt', direction: 'asc' }],
            pagination: { page: 0, perPage: 3 },
          }),
        );
        const filtered = await storage.queryTraces(filteredPlan);
        if (!('traces' in filtered) || !('pagination' in filtered)) throw new Error('Expected paginated traces');
        expect(filtered.traces.map(trace => trace.traceId)).toEqual(['trace-a', 'trace-b', 'trace-c']);
        expect(filtered.pagination).toEqual({ total: 3, page: 0, perPage: 3, hasMore: false });

        const emptyPlan = planTraceQuery(
          parseTraceQueryRequest({
            timeRange: { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' },
            where: { op: 'eq', left: { path: 'traceId' }, right: { literal: 'missing' } },
            pagination: { page: 0, perPage: 10 },
          }),
        );
        const empty = await storage.queryTraces(emptyPlan);
        if (!('traces' in empty) || !('pagination' in empty)) throw new Error('Expected paginated traces');
        expect(empty).toMatchObject({
          traces: [],
          pagination: { total: 0, page: 0, perPage: 10, hasMore: false },
        });
      });

      describe('feedback replacement conformance', () => {
        for (const scenario of TRACE_QUERY_FEEDBACK_REPLACEMENT_SCENARIOS) {
          it(scenario.name, async () => {
            for (const span of scenario.fixture.spans) {
              await storage.createSpan({
                span: {
                  traceId: span.traceId!,
                  spanId: span.spanId,
                  parentSpanId: span.parentSpanId,
                  name: span.name,
                  spanType: span.spanType as SpanType,
                  isEvent: false,
                  startedAt: new Date(span.startedAt),
                  endedAt: span.endedAt ? new Date(span.endedAt) : null,
                  threadId: span.threadId,
                  resourceId: span.resourceId,
                  entityType: span.entityType as EntityType,
                  entityId: span.entityId,
                  entityName: span.entityName,
                  entityVersionId: span.entityVersionId,
                  parentEntityVersionId: span.parentEntityVersionId,
                  rootEntityVersionId: span.rootEntityVersionId,
                  environment: span.environment,
                  attributes: span.attributes,
                  metadata: span.metadata,
                  error: span.error as CreateSpanRecord['error'],
                },
              });
            }

            for (const write of scenario.writes) {
              const feedbacks: CreateFeedbackRecord[] = write.feedback.map(feedback => ({
                feedbackId: feedback.feedbackId,
                traceId: feedback.traceId,
                spanId: null,
                timestamp: new Date(feedback.timestamp),
                feedbackType: feedback.feedbackType,
                feedbackSource: feedback.feedbackSource,
                feedbackUserId: feedback.feedbackUserId,
                sourceId: feedback.sourceId,
                value: feedback.value,
                comment: feedback.comment,
                entityVersionId: feedback.entityVersionId,
                parentEntityVersionId: feedback.parentEntityVersionId,
                rootEntityVersionId: feedback.rootEntityVersionId,
                metadata: null,
              }));
              if (write.method === 'batch') {
                await storage.batchCreateFeedback({ feedbacks });
              } else {
                await storage.createFeedback({ feedback: feedbacks[0]! });
              }
            }

            if (flushPendingMerges) await flushPendingMerges(storage);

            for (const assertion of scenario.assertions) {
              const plan = planTraceQuery(parseTraceQueryRequest(assertion.request));
              const response = await storage.queryTraces(plan);
              expect.soft(normalizeTraceQueryResponse(response), assertion.name).toEqual(assertion.expected);
            }
          });
        }
      });

      it('paginates mixed-case and non-ASCII trace and thread IDs in ordinal order', async () => {
        for (const span of TRACE_QUERY_ORDINAL_FIXTURE_DATA.spans) {
          await storage.createSpan({
            span: {
              traceId: span.traceId!,
              spanId: span.spanId,
              parentSpanId: span.parentSpanId,
              name: span.spanId,
              spanType: span.spanType as SpanType,
              isEvent: false,
              startedAt: new Date(span.startedAt),
              endedAt: span.endedAt ? new Date(span.endedAt) : null,
              threadId: span.threadId,
              resourceId: span.resourceId,
              entityName: span.entityName,
              entityType: span.entityType as EntityType,
              environment: span.environment,
              error: span.error as CreateSpanRecord['error'],
            },
          });
        }

        const collectPages = async (request: TraceQueryRequest) => {
          const values: string[] = [];
          let after: string | undefined;
          do {
            const plan = planTraceQuery(
              parseTraceQueryRequest({ ...request, page: { limit: 1, ...(after ? { after } : {}) } }),
            );
            const response = await storage.queryTraces(plan);
            if ('traces' in response) {
              values.push(...response.traces.map(trace => trace.traceId));
            } else {
              values.push(...response.groups.map(group => group.threadId));
            }
            if (!('page' in response)) throw new Error('Expected keyset results');
            after = response.page.next ?? undefined;
          } while (after);
          return values;
        };

        const timeRange = { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' };
        const expected = ['A', 'a', 'é', 'Ω'];
        await expect(collectPages({ timeRange, orderBy: [{ field: 'startedAt', direction: 'asc' }] })).resolves.toEqual(
          expected,
        );
        await expect(collectPages({ timeRange, group: { by: ['threadId'] } })).resolves.toEqual(expected);
      });
    }

    if (capabilities.threadQuery) {
      it('matches the shared thread-query conformance cases without merge assistance', async () => {
        await writeTraceQueryFixture(storage, THREAD_QUERY_FIXTURE_DATA, capabilities.traceQuerySpanWriteModel);

        for (const testCase of THREAD_QUERY_CONFORMANCE_CASES) {
          if (!runsConformanceCase(testCase)) continue;
          const plan = planThreadQuery(parseQueryThreadsInput(testCase.request), { scope: testCase.scope });
          const response = await storage.queryThreads(plan);
          expect(response.threads, testCase.name).toEqual(testCase.expected);
        }

        const threadIds: string[] = [];
        let after: string | undefined;
        do {
          const pagePlan = planThreadQuery(
            parseQueryThreadsInput({
              traces: { timeRange: { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' } },
              page: { limit: 1, ...(after ? { after } : {}) },
            }),
          );
          const response = await storage.queryThreads(pagePlan);
          threadIds.push(...response.threads.map(thread => thread.threadId));
          after = response.page.next ?? undefined;
        } while (after);
        expect(threadIds).toEqual(['thread-1', 'thread-2']);
        expect(new Set(threadIds).size).toBe(threadIds.length);
      });

      it('paginates mixed-case and non-ASCII thread IDs in ordinal order', async () => {
        await writeTraceQueryFixture(storage, TRACE_QUERY_ORDINAL_FIXTURE_DATA, capabilities.traceQuerySpanWriteModel);

        const threadIds: string[] = [];
        let after: string | undefined;
        do {
          const plan = planThreadQuery(
            parseQueryThreadsInput({
              traces: { timeRange: { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' } },
              page: { limit: 1, ...(after ? { after } : {}) },
            }),
          );
          const response = await storage.queryThreads(plan);
          threadIds.push(...response.threads.map(thread => thread.threadId));
          after = response.page.next ?? undefined;
        } while (after);

        expect(threadIds).toEqual(['A', 'a', 'é', 'Ω']);
        expect(new Set(threadIds).size).toBe(threadIds.length);
      });
    }

    it('gets a score by ID without paginating through list results', async () => {
      const now = new Date('2026-01-02T00:00:00.000Z');

      await storage.batchCreateScores({
        scores: Array.from({ length: 101 }, (_, index) => ({
          id: `score-${index}`,
          scoreId: `score-${index}`,
          timestamp: now,
          scorerId: 'test-scorer',
          score: index,
          createdAt: now,
          updatedAt: null,
        })),
      });

      await expect(storage.getScoreById('score-100')).resolves.toMatchObject({ scoreId: 'score-100' });
      await expect(storage.getScoreById('missing-score')).resolves.toBeNull();
    });

    it('listLogs applies shared observability context filters', async () => {
      const now = new Date('2026-01-02T00:00:00.000Z');

      await storage.batchCreateLogs({
        logs: [
          {
            logId: 'log-ctx-kept',
            timestamp: now,
            level: 'info',
            message: 'kept',
            traceId: 'trace-1',
            spanId: 'span-1',
            entityType: EntityType.AGENT,
            entityName: 'my-agent',
            parentEntityType: EntityType.WORKFLOW_RUN,
            parentEntityName: 'my-workflow',
            rootEntityType: EntityType.WORKFLOW_RUN,
            rootEntityName: 'root-workflow',
            organizationId: 'org-1',
            resourceId: 'resource-1',
            runId: 'run-1',
            sessionId: 'session-1',
            threadId: 'thread-1',
            requestId: 'request-1',
            serviceName: 'api',
            environment: 'prod',
            executionSource: 'cloud',
            tags: ['prod', 'alpha'],
          },
          {
            logId: 'log-ctx-filtered',
            timestamp: now,
            level: 'info',
            message: 'filtered-out',
            traceId: 'trace-2',
            spanId: 'span-2',
            entityType: EntityType.AGENT,
            entityName: 'other-agent',
            parentEntityType: EntityType.WORKFLOW_RUN,
            parentEntityName: 'other-workflow',
            rootEntityType: EntityType.WORKFLOW_RUN,
            rootEntityName: 'other-root',
            organizationId: 'org-2',
            resourceId: 'resource-2',
            runId: 'run-2',
            sessionId: 'session-2',
            threadId: 'thread-2',
            requestId: 'request-2',
            serviceName: 'worker',
            environment: 'dev',
            executionSource: 'local',
            tags: ['dev'],
          },
        ],
      });

      const result = await storage.listLogs({
        filters: {
          traceId: 'trace-1',
          spanId: 'span-1',
          entityType: EntityType.AGENT,
          entityName: 'my-agent',
          parentEntityType: EntityType.WORKFLOW_RUN,
          parentEntityName: 'my-workflow',
          rootEntityType: EntityType.WORKFLOW_RUN,
          rootEntityName: 'root-workflow',
          organizationId: 'org-1',
          resourceId: 'resource-1',
          runId: 'run-1',
          sessionId: 'session-1',
          threadId: 'thread-1',
          requestId: 'request-1',
          serviceName: 'api',
          environment: 'prod',
          executionSource: 'cloud',
          tags: ['prod'],
        },
      });

      expect(result.logs).toHaveLength(1);
      expect(result.logs[0]!.message).toBe('kept');
    });

    it('listMetrics supports storage-layer inspection with shared filters', async () => {
      await storage.batchCreateMetrics({
        metrics: [
          {
            metricId: 'metric-auto-1',
            labels: {},
            timestamp: new Date('2026-01-02T12:00:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 10,
            traceId: 'trace-1',
            organizationId: 'org-1',
            threadId: 'thread-1',
            tags: ['prod'],
            estimatedCost: 0.01,
            costUnit: 'usd',
          },
          {
            metricId: 'metric-auto-2',
            labels: {},
            timestamp: new Date('2026-01-02T13:00:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 20,
            traceId: 'trace-2',
            organizationId: 'org-2',
            threadId: 'thread-2',
            tags: ['dev'],
            estimatedCost: 0.02,
            costUnit: 'usd',
          },
        ],
      });

      const result = await storage.listMetrics({
        filters: {
          traceId: 'trace-1',
          organizationId: 'org-1',
          threadId: 'thread-1',
          tags: ['prod'],
        },
      });

      expect(result.metrics).toHaveLength(1);
      expect(result.metrics[0]!.value).toBe(10);
    });

    it('getMetricAggregate applies shared filters and returns aggregated cost from one filtered scan', async () => {
      await storage.batchCreateMetrics({
        metrics: [
          {
            metricId: 'metric-auto-3',
            labels: {},
            timestamp: new Date('2026-01-02T12:00:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 100,
            traceId: 'trace-1',
            spanId: 'span-1',
            entityType: EntityType.AGENT,
            entityName: 'my-agent',
            parentEntityType: EntityType.WORKFLOW_RUN,
            parentEntityName: 'my-workflow',
            rootEntityType: EntityType.WORKFLOW_RUN,
            rootEntityName: 'root-workflow',
            organizationId: 'org-1',
            resourceId: 'resource-1',
            runId: 'run-1',
            sessionId: 'session-1',
            threadId: 'thread-1',
            requestId: 'request-1',
            serviceName: 'api',
            environment: 'prod',
            executionSource: 'cloud',
            tags: ['prod'],
            provider: 'openai',
            model: 'gpt-4o-mini',
            estimatedCost: 0.1,
            costUnit: 'usd',
          },
          {
            metricId: 'metric-auto-4',
            labels: {},
            timestamp: new Date('2026-01-02T13:00:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 50,
            traceId: 'trace-1',
            spanId: 'span-2',
            entityType: EntityType.AGENT,
            entityName: 'my-agent',
            parentEntityType: EntityType.WORKFLOW_RUN,
            parentEntityName: 'my-workflow',
            rootEntityType: EntityType.WORKFLOW_RUN,
            rootEntityName: 'root-workflow',
            organizationId: 'org-1',
            resourceId: 'resource-1',
            runId: 'run-1',
            sessionId: 'session-1',
            threadId: 'thread-1',
            requestId: 'request-1',
            serviceName: 'api',
            environment: 'prod',
            executionSource: 'cloud',
            tags: ['prod'],
            provider: 'openai',
            model: 'gpt-4o-mini',
            estimatedCost: 0.05,
            costUnit: 'usd',
          },
          {
            metricId: 'metric-auto-5',
            labels: {},
            timestamp: new Date('2026-01-01T12:00:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 80,
            traceId: 'trace-1',
            spanId: 'span-0',
            entityType: EntityType.AGENT,
            entityName: 'my-agent',
            parentEntityType: EntityType.WORKFLOW_RUN,
            parentEntityName: 'my-workflow',
            rootEntityType: EntityType.WORKFLOW_RUN,
            rootEntityName: 'root-workflow',
            organizationId: 'org-1',
            resourceId: 'resource-1',
            runId: 'run-1',
            sessionId: 'session-1',
            threadId: 'thread-1',
            requestId: 'request-1',
            serviceName: 'api',
            environment: 'prod',
            executionSource: 'cloud',
            tags: ['prod'],
            provider: 'openai',
            model: 'gpt-4o-mini',
            estimatedCost: 0.08,
            costUnit: 'usd',
          },
          {
            metricId: 'metric-auto-6',
            labels: {},
            timestamp: new Date('2026-01-02T12:00:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 999,
            traceId: 'trace-2',
            spanId: 'span-9',
            organizationId: 'org-2',
            tags: ['other'],
            estimatedCost: 9.99,
            costUnit: 'usd',
          },
        ],
      });

      const result = await storage.getMetricAggregate({
        name: ['mastra_model_total_input_tokens'],
        aggregation: 'sum',
        comparePeriod: 'previous_period',
        filters: {
          timestamp: {
            start: new Date('2026-01-02T00:00:00.000Z'),
            end: new Date('2026-01-03T00:00:00.000Z'),
          },
          traceId: 'trace-1',
          entityType: EntityType.AGENT,
          entityName: 'my-agent',
          parentEntityType: EntityType.WORKFLOW_RUN,
          parentEntityName: 'my-workflow',
          rootEntityType: EntityType.WORKFLOW_RUN,
          rootEntityName: 'root-workflow',
          organizationId: 'org-1',
          resourceId: 'resource-1',
          runId: 'run-1',
          sessionId: 'session-1',
          threadId: 'thread-1',
          requestId: 'request-1',
          serviceName: 'api',
          environment: 'prod',
          executionSource: 'cloud',
          tags: ['prod'],
          provider: 'openai',
          model: 'gpt-4o-mini',
          costUnit: 'usd',
        },
      });

      expect(result.value).toBe(150);
      expect(result.estimatedCost).toBeCloseTo(0.15);
      expect(result.costUnit).toBe('usd');
      expect(result.previousValue).toBe(80);
      expect(result.previousEstimatedCost).toBeCloseTo(0.08);
      expect(result.changePercent).toBe(87.5);
      expect(result.costChangePercent).toBeCloseTo(87.5);
    });

    it('getMetricBreakdown returns grouped cost alongside grouped value', async () => {
      await storage.batchCreateMetrics({
        metrics: [
          {
            metricId: 'metric-auto-7',
            labels: {},
            timestamp: new Date('2026-01-02T12:00:00.000Z'),
            name: 'mastra_model_total_output_tokens',
            value: 40,
            entityName: 'agent-a',
            organizationId: 'org-1',
            tags: ['prod'],
            estimatedCost: 0.04,
            costUnit: 'usd',
          },
          {
            metricId: 'metric-auto-8',
            labels: {},
            timestamp: new Date('2026-01-02T13:00:00.000Z'),
            name: 'mastra_model_total_output_tokens',
            value: 60,
            entityName: 'agent-a',
            organizationId: 'org-1',
            tags: ['prod'],
            estimatedCost: 0.06,
            costUnit: 'usd',
          },
          {
            metricId: 'metric-auto-9',
            labels: {},
            timestamp: new Date('2026-01-02T14:00:00.000Z'),
            name: 'mastra_model_total_output_tokens',
            value: 999,
            entityName: 'agent-b',
            organizationId: 'org-2',
            tags: ['dev'],
            estimatedCost: 9.99,
            costUnit: 'usd',
          },
        ],
      });

      const result = await storage.getMetricBreakdown({
        name: ['mastra_model_total_output_tokens'],
        groupBy: ['entityName'],
        aggregation: 'sum',
        filters: {
          organizationId: 'org-1',
          tags: ['prod'],
        },
      });

      expect(result.groups).toEqual([
        {
          dimensions: { entityName: 'agent-a' },
          value: 100,
          estimatedCost: 0.1,
          costUnit: 'usd',
        },
      ]);
    });

    it('getMetricTimeSeries returns estimatedCost per bucket and series', async () => {
      await storage.batchCreateMetrics({
        metrics: [
          {
            metricId: 'metric-auto-10',
            labels: {},
            timestamp: new Date('2026-01-02T12:10:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 10,
            serviceName: 'api',
            tags: ['prod'],
            estimatedCost: 0.01,
            costUnit: 'usd',
          },
          {
            metricId: 'metric-auto-11',
            labels: {},
            timestamp: new Date('2026-01-02T12:20:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 15,
            serviceName: 'api',
            tags: ['prod'],
            estimatedCost: 0.015,
            costUnit: 'usd',
          },
          {
            metricId: 'metric-auto-12',
            labels: {},
            timestamp: new Date('2026-01-02T13:10:00.000Z'),
            name: 'mastra_model_total_input_tokens',
            value: 20,
            serviceName: 'worker',
            tags: ['dev'],
            estimatedCost: 0.02,
            costUnit: 'usd',
          },
        ],
      });

      const result = await storage.getMetricTimeSeries({
        name: ['mastra_model_total_input_tokens'],
        interval: '1h',
        aggregation: 'sum',
        filters: {
          serviceName: 'api',
          tags: ['prod'],
        },
      });

      expect(result.series).toEqual([
        {
          name: 'mastra_model_total_input_tokens',
          costUnit: 'usd',
          points: [
            {
              timestamp: new Date('2026-01-02T12:00:00.000Z'),
              value: 25,
              estimatedCost: 0.025,
            },
          ],
        },
      ]);
    });

    it('getMetricPercentiles still honors shared filters', async () => {
      // Use a single matching point so the percentile is unambiguous across
      // adapters (some use nearest-rank, others linear interpolation).
      await storage.batchCreateMetrics({
        metrics: [
          {
            metricId: 'metric-auto-13',
            labels: {},
            timestamp: new Date('2026-01-02T12:10:00.000Z'),
            name: 'mastra_tool_duration_ms',
            value: 42,
            threadId: 'thread-1',
            tags: ['prod'],
          },
          {
            metricId: 'metric-auto-15',
            labels: {},
            timestamp: new Date('2026-01-02T12:30:00.000Z'),
            name: 'mastra_tool_duration_ms',
            value: 999,
            threadId: 'thread-2',
            tags: ['dev'],
          },
        ],
      });

      const result = await storage.getMetricPercentiles({
        name: 'mastra_tool_duration_ms',
        percentiles: [0.5],
        interval: '1h',
        filters: {
          threadId: 'thread-1',
          tags: ['prod'],
        },
      });

      expect(result.series).toEqual([
        {
          percentile: 0.5,
          points: [
            {
              timestamp: new Date('2026-01-02T12:00:00.000Z'),
              value: 42,
            },
          ],
        },
      ]);
    });

    it('score OLAP queries key by scorerId', async () => {
      await storage.batchCreateScores({
        scores: [
          {
            scoreId: 'score-auto-1',
            timestamp: new Date('2026-01-02T12:00:00.000Z'),
            traceId: 'trace-1',
            scorerId: 'relevance',
            scoreSource: 'manual',
            score: 0.8,
            experimentId: 'exp-1',
            entityName: 'agent-a',
          },
          {
            scoreId: 'score-auto-2',
            timestamp: new Date('2026-01-02T12:30:00.000Z'),
            traceId: 'trace-2',
            scorerId: 'relevance',
            scoreSource: 'manual',
            score: 0.6,
            experimentId: 'exp-2',
            entityName: 'agent-b',
          },
          {
            scoreId: 'score-auto-3',
            timestamp: new Date('2026-01-02T12:45:00.000Z'),
            traceId: 'trace-3',
            scorerId: 'toxicity',
            scoreSource: 'manual',
            score: 0.1,
            experimentId: 'exp-1',
            entityName: 'agent-a',
          },
          {
            scoreId: 'score-auto-4',
            timestamp: new Date('2026-01-02T12:50:00.000Z'),
            traceId: 'trace-4',
            scorerId: 'relevance',
            scoreSource: 'automated',
            score: 0.2,
            experimentId: 'exp-3',
            entityName: 'agent-c',
          },
        ],
      });

      const aggregate = await storage.getScoreAggregate({
        scorerId: 'relevance',
        scoreSource: 'manual',
        aggregation: 'avg',
      });
      expect(aggregate.value).toBeCloseTo(0.7);

      const breakdown = await storage.getScoreBreakdown({
        scorerId: 'relevance',
        scoreSource: 'manual',
        aggregation: 'avg',
        groupBy: ['experimentId'],
      });
      expect(breakdown.groups).toEqual([
        { dimensions: { experimentId: 'exp-1' }, value: 0.8 },
        { dimensions: { experimentId: 'exp-2' }, value: 0.6 },
      ]);

      const series = await storage.getScoreTimeSeries({
        scorerId: 'relevance',
        scoreSource: 'manual',
        aggregation: 'avg',
        interval: '1h',
      });
      expect(series.series).toEqual([
        {
          name: 'relevance|manual',
          points: [{ timestamp: new Date('2026-01-02T12:00:00.000Z'), value: 0.7 }],
        },
      ]);

      const percentiles = await storage.getScorePercentiles({
        scorerId: 'relevance',
        scoreSource: 'manual',
        percentiles: [0.5],
        interval: '1h',
      });
      expect(percentiles.series).toEqual([
        {
          percentile: 0.5,
          points: [{ timestamp: new Date('2026-01-02T12:00:00.000Z'), value: 0.7 }],
        },
      ]);
    });

    it('score last aggregation uses the latest timestamp, not insertion order', async () => {
      await storage.batchCreateScores({
        scores: [
          {
            scoreId: 'score-auto-5',
            timestamp: new Date('2026-01-02T12:30:00.000Z'),
            traceId: 'trace-last-1',
            scorerId: 'relevance',
            score: 0.3,
          },
          {
            scoreId: 'score-auto-6',
            timestamp: new Date('2026-01-02T12:45:00.000Z'),
            traceId: 'trace-last-2',
            scorerId: 'relevance',
            score: 0.9,
          },
          {
            scoreId: 'score-auto-7',
            timestamp: new Date('2026-01-02T12:15:00.000Z'),
            traceId: 'trace-last-3',
            scorerId: 'relevance',
            score: 0.1,
          },
        ],
      });

      expect(
        await storage.getScoreAggregate({
          scorerId: 'relevance',
          aggregation: 'last',
        }),
      ).toEqual({ value: 0.9 });

      expect(
        await storage.getScoreBreakdown({
          scorerId: 'relevance',
          aggregation: 'last',
          groupBy: ['scorerId'],
        }),
      ).toEqual({
        groups: [{ dimensions: { scorerId: 'relevance' }, value: 0.9 }],
      });

      expect(
        await storage.getScoreTimeSeries({
          scorerId: 'relevance',
          aggregation: 'last',
          interval: '1h',
        }),
      ).toEqual({
        series: [
          {
            name: 'relevance',
            points: [{ timestamp: new Date('2026-01-02T12:00:00.000Z'), value: 0.9 }],
          },
        ],
      });
    });

    it('feedback OLAP queries key by feedbackType and optionally feedbackSource, ignoring non-numeric values', async () => {
      await storage.batchCreateFeedback({
        feedbacks: [
          {
            feedbackId: 'feedback-auto-1',
            timestamp: new Date('2026-01-02T12:00:00.000Z'),
            traceId: 'trace-1',
            feedbackType: 'rating',
            feedbackSource: 'user',
            value: 5,
            entityName: 'agent-a',
          },
          {
            feedbackId: 'feedback-auto-2',
            timestamp: new Date('2026-01-02T12:15:00.000Z'),
            traceId: 'trace-2',
            feedbackType: 'rating',
            feedbackSource: 'user',
            value: 4,
            entityName: 'agent-b',
          },
          {
            feedbackId: 'feedback-auto-3',
            timestamp: new Date('2026-01-02T12:30:00.000Z'),
            traceId: 'trace-3',
            feedbackType: 'rating',
            feedbackSource: 'system',
            value: 1,
            entityName: 'agent-a',
          },
          {
            feedbackId: 'feedback-auto-4',
            timestamp: new Date('2026-01-02T12:45:00.000Z'),
            traceId: 'trace-4',
            feedbackType: 'rating',
            feedbackSource: 'user',
            value: 'needs-review',
            entityName: 'agent-a',
          },
        ],
      });

      const aggregate = await storage.getFeedbackAggregate({
        feedbackType: 'rating',
        feedbackSource: 'user',
        aggregation: 'avg',
      });
      expect(aggregate.value).toBe(4.5);

      const breakdown = await storage.getFeedbackBreakdown({
        feedbackType: 'rating',
        feedbackSource: 'user',
        aggregation: 'avg',
        groupBy: ['entityName'],
      });
      expect(breakdown.groups).toEqual([
        { dimensions: { entityName: 'agent-a' }, value: 5 },
        { dimensions: { entityName: 'agent-b' }, value: 4 },
      ]);

      const series = await storage.getFeedbackTimeSeries({
        feedbackType: 'rating',
        feedbackSource: 'user',
        aggregation: 'avg',
        interval: '1h',
      });
      expect(series.series).toEqual([
        {
          name: 'rating|user',
          points: [{ timestamp: new Date('2026-01-02T12:00:00.000Z'), value: 4.5 }],
        },
      ]);

      const percentiles = await storage.getFeedbackPercentiles({
        feedbackType: 'rating',
        feedbackSource: 'user',
        percentiles: [0.5],
        interval: '1h',
      });
      expect(percentiles.series).toEqual([
        {
          percentile: 0.5,
          points: [{ timestamp: new Date('2026-01-02T12:00:00.000Z'), value: 4.5 }],
        },
      ]);
    });

    describe('delta polling', () => {
      let hadDeltaPollingFlag = false;

      beforeEach(() => {
        hadDeltaPollingFlag = coreFeatures.has('observability-delta-polling');
        coreFeatures.add('observability-delta-polling');
      });

      afterEach(() => {
        if (!hadDeltaPollingFlag) {
          coreFeatures.delete('observability-delta-polling');
        }
      });

      function makeSpan(
        overrides: Partial<CreateSpanRecord> & Pick<CreateSpanRecord, 'traceId' | 'spanId'>,
      ): CreateSpanRecord {
        const startedAt = overrides.startedAt ?? new Date('2026-01-02T12:00:00.000Z');
        return {
          parentSpanId: null,
          name: overrides.name ?? overrides.spanId,
          spanType: overrides.spanType ?? SpanType.AGENT_RUN,
          isEvent: false,
          startedAt,
          endedAt: overrides.endedAt ?? new Date(startedAt.getTime() + 1000),
          ...overrides,
        } as CreateSpanRecord;
      }

      it('hides delta behavior when the feature flag is absent', async () => {
        coreFeatures.delete('observability-delta-polling');

        try {
          expect(storage.getFeatures()).not.toContain('delta-polling');

          const page = await storage.listLogs({});
          expect(page.deltaCursor).toBeUndefined();

          await expect(storage.listLogs({ mode: 'delta' })).rejects.toThrow(
            'does not support observability delta polling',
          );
        } finally {
          coreFeatures.add('observability-delta-polling');
        }
      });

      it('returns a page deltaCursor for empty trace results and delta without after starts from now', async () => {
        const page = await storage.listTraces({ filters: { entityName: 'Observer' } });
        expect(page.spans).toEqual([]);
        expect(page.deltaCursor).toBeDefined();

        const start = await storage.listTraces({ mode: 'delta', filters: { entityName: 'Observer' } });
        expect(start.spans).toEqual([]);
        expect(start.delta).toEqual({ limit: 10, hasMore: false });
        expect(start.deltaCursor).toBeDefined();

        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'trace-1',
              spanId: 'root-1',
              spanType: SpanType.AGENT_RUN,
              entityType: EntityType.AGENT,
              entityName: 'Observer',
            }),
          ],
        });

        // ClickHouse populates trace_roots through an incremental MV; the row
        // is normally visible immediately but occasionally lags a tick under
        // CI load. Poll briefly so the assertion is not racey.
        const deltaFromPage = await waitFor(
          () =>
            storage.listTraces({
              mode: 'delta',
              filters: { entityName: 'Observer' },
              after: page.deltaCursor!,
            }),
          result => result.spans.length === 1,
        );
        expect(deltaFromPage.spans.map(span => span.traceId)).toEqual(['trace-1']);

        const deltaFromStart = await waitFor(
          () =>
            storage.listTraces({
              mode: 'delta',
              filters: { entityName: 'Observer' },
              after: start.deltaCursor!,
            }),
          result => result.spans.length === 1,
        );
        expect(deltaFromStart.spans.map(span => span.traceId)).toEqual(['trace-1']);
      });

      it('does not re-emit existing traces when later spans update them', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'trace-1',
              spanId: 'root-1',
              spanType: SpanType.WORKFLOW_RUN,
              entityType: EntityType.WORKFLOW_RUN,
              entityName: 'workflow',
            }),
          ],
        });

        const page = await storage.listTraces({ filters: { entityName: 'workflow' } });

        await storage.createSpan({
          span: makeSpan({
            traceId: 'trace-1',
            spanId: 'child-1',
            parentSpanId: 'root-1',
            spanType: SpanType.TOOL_CALL,
            entityType: EntityType.TOOL,
            entityName: 'search',
            startedAt: new Date('2026-01-02T12:00:01.000Z'),
          }),
        });

        const delta = await storage.listTraces({
          mode: 'delta',
          filters: { entityName: 'workflow' },
          after: page.deltaCursor!,
        });

        expect(delta.spans).toEqual([]);
        expect(delta.delta).toEqual({ limit: 10, hasMore: false });
      });

      it('returns only newly listed branch rows in delta mode', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'trace-1',
              spanId: 'root-1',
              spanType: SpanType.WORKFLOW_RUN,
              entityType: EntityType.WORKFLOW_RUN,
              entityName: 'workflow',
            }),
            makeSpan({
              traceId: 'trace-1',
              spanId: 'observer-1',
              parentSpanId: 'root-1',
              spanType: SpanType.AGENT_RUN,
              entityType: EntityType.AGENT,
              entityName: 'Observer',
              startedAt: new Date('2026-01-02T12:00:01.000Z'),
            }),
          ],
        });

        const page = await storage.listBranches({ filters: { entityName: 'Observer' } });

        // updateSpan is unsupported on event-sourced strategies (e.g. DuckDB) by
        // design. The behavior under test — that updates don't re-emit as new
        // branch rows in delta mode — is only meaningful when the adapter can
        // update at all. Skip the update on strategies that reject it.
        try {
          await storage.updateSpan({
            traceId: 'trace-1',
            spanId: 'observer-1',
            updates: { endedAt: new Date('2026-01-02T12:00:09.000Z') },
          });
        } catch (err) {
          if (!(err instanceof Error && /does not support updating spans/i.test(err.message))) {
            throw err;
          }
        }

        await storage.createSpan({
          span: makeSpan({
            traceId: 'trace-1',
            spanId: 'observer-2',
            parentSpanId: 'root-1',
            spanType: SpanType.AGENT_RUN,
            entityType: EntityType.AGENT,
            entityName: 'Observer',
            startedAt: new Date('2026-01-02T12:00:02.000Z'),
          }),
        });

        const delta = await storage.listBranches({
          mode: 'delta',
          filters: { entityName: 'Observer' },
          after: page.deltaCursor!,
        });

        expect(delta.branches.map(branch => branch.spanId)).toEqual(['observer-2']);
      });

      it('returns append-only metric deltas and sets hasMore via limit + 1', async () => {
        const start = await storage.listMetrics({
          mode: 'delta',
          filters: { name: ['latency_ms'], threadId: 'thread-1' },
          limit: 1,
        });

        expect(start.metrics).toEqual([]);
        expect(start.delta).toEqual({ limit: 1, hasMore: false });

        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-auto-16',
              labels: {},
              timestamp: new Date('2026-01-02T12:00:00.000Z'),
              name: 'latency_ms',
              value: 999,
              threadId: 'thread-2',
            },
            {
              metricId: 'metric-auto-17',
              labels: {},
              timestamp: new Date('2026-01-02T12:00:01.000Z'),
              name: 'latency_ms',
              value: 10,
              threadId: 'thread-1',
            },
            {
              metricId: 'metric-auto-18',
              labels: {},
              timestamp: new Date('2026-01-02T12:00:02.000Z'),
              name: 'latency_ms',
              value: 20,
              threadId: 'thread-1',
            },
          ],
        });

        const first = await storage.listMetrics({
          mode: 'delta',
          filters: { name: ['latency_ms'], threadId: 'thread-1' },
          after: start.deltaCursor!,
          limit: 1,
        });
        expect(first.metrics.map(metric => metric.value)).toEqual([10]);
        expect(first.delta).toEqual({ limit: 1, hasMore: true });

        const second = await storage.listMetrics({
          mode: 'delta',
          filters: { name: ['latency_ms'], threadId: 'thread-1' },
          after: first.deltaCursor!,
          limit: 1,
        });
        expect(second.metrics.map(metric => metric.value)).toEqual([20]);
        expect(second.delta).toEqual({ limit: 1, hasMore: false });
      });

      it('returns append-only log deltas after the cursor', async () => {
        const start = await storage.listLogs({ mode: 'delta', filters: { traceId: 'trace-1' } });

        await storage.batchCreateLogs({
          logs: [
            {
              logId: 'log-auto-1',
              timestamp: new Date('2026-01-02T12:00:00.000Z'),
              level: 'info',
              message: 'skip',
              traceId: 'trace-2',
            },
            {
              logId: 'log-auto-2',
              timestamp: new Date('2026-01-02T12:00:01.000Z'),
              level: 'info',
              message: 'keep',
              traceId: 'trace-1',
            },
          ],
        });

        const delta = await storage.listLogs({
          mode: 'delta',
          filters: { traceId: 'trace-1' },
          after: start.deltaCursor!,
        });

        expect(delta.logs.map(log => log.message)).toEqual(['keep']);
      });

      it('returns append-only score deltas after the cursor', async () => {
        const start = await storage.listScores({ mode: 'delta', filters: { scorerId: 'relevance' } });

        await storage.batchCreateScores({
          scores: [
            {
              scoreId: 'score-auto-8',
              timestamp: new Date('2026-01-02T12:00:00.000Z'),
              traceId: 'trace-1',
              scorerId: 'toxicity',
              score: 0.1,
            },
            {
              scoreId: 'score-auto-9',
              timestamp: new Date('2026-01-02T12:00:01.000Z'),
              traceId: 'trace-2',
              scorerId: 'relevance',
              score: 0.9,
            },
          ],
        });

        const delta = await storage.listScores({
          mode: 'delta',
          filters: { scorerId: 'relevance' },
          after: start.deltaCursor!,
        });

        expect(delta.scores.map(score => score.score)).toEqual([0.9]);
      });

      it('returns append-only feedback deltas after the cursor', async () => {
        const start = await storage.listFeedback({ mode: 'delta', filters: { traceId: 'trace-1' } });

        await storage.batchCreateFeedback({
          feedbacks: [
            {
              feedbackId: 'feedback-auto-5',
              timestamp: new Date('2026-01-02T12:00:00.000Z'),
              traceId: 'trace-2',
              feedbackType: 'rating',
              value: 1,
            },
            {
              feedbackId: 'feedback-auto-6',
              timestamp: new Date('2026-01-02T12:00:01.000Z'),
              traceId: 'trace-1',
              feedbackType: 'rating',
              value: 5,
            },
          ],
        });

        const delta = await storage.listFeedback({
          mode: 'delta',
          filters: { traceId: 'trace-1' },
          after: start.deltaCursor!,
        });

        expect(delta.feedback.map(feedback => feedback.value)).toEqual([5]);
      });
    });

    describe('listBranches', () => {
      function makeSpan(
        overrides: Partial<CreateSpanRecord> & Pick<CreateSpanRecord, 'traceId' | 'spanId'>,
      ): CreateSpanRecord {
        const startedAt = overrides.startedAt ?? new Date('2026-01-02T12:00:00.000Z');
        return {
          parentSpanId: null,
          name: overrides.name ?? 'span',
          spanType: overrides.spanType ?? SpanType.AGENT_RUN,
          isEvent: false,
          startedAt,
          endedAt: overrides.endedAt ?? new Date(startedAt.getTime() + 1000),
          ...overrides,
        } as CreateSpanRecord;
      }

      it('returns branch rows for both root and nested anchor spans, excluding sub-operations', async () => {
        // Root: workflow_run. Children: agent_run (Observer, nested), tool_call,
        // and a model_step (sub-operation, must be excluded).
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 't1',
              spanId: 'root',
              spanType: SpanType.WORKFLOW_RUN,
              entityType: EntityType.WORKFLOW_RUN,
              entityName: 'orderWorkflow',
            }),
            makeSpan({
              traceId: 't1',
              spanId: 'observer',
              parentSpanId: 'root',
              spanType: SpanType.AGENT_RUN,
              entityType: EntityType.AGENT,
              entityName: 'Observer',
              startedAt: new Date('2026-01-02T12:00:01.000Z'),
            }),
            makeSpan({
              traceId: 't1',
              spanId: 'search',
              parentSpanId: 'observer',
              spanType: SpanType.TOOL_CALL,
              entityType: EntityType.TOOL,
              entityName: 'web_search',
              startedAt: new Date('2026-01-02T12:00:02.000Z'),
            }),
            makeSpan({
              traceId: 't1',
              spanId: 'model-step',
              parentSpanId: 'observer',
              spanType: SpanType.MODEL_STEP,
              entityName: 'gpt-4',
              startedAt: new Date('2026-01-02T12:00:02.500Z'),
            }),
          ],
        });

        const result = await storage.listBranches({});
        const names = result.branches.map(s => s.entityName).sort();
        expect(names).toEqual(['Observer', 'orderWorkflow', 'web_search']);
        expect(result.pagination?.total).toBe(3);
      });

      it('finds nested-only entities that listTraces would miss', async () => {
        // Observer only ever runs as a child of orderWorkflow. listTraces({entityName:'Observer'}) returns nothing.
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 't1',
              spanId: 'root',
              spanType: SpanType.WORKFLOW_RUN,
              entityType: EntityType.WORKFLOW_RUN,
              entityName: 'orderWorkflow',
            }),
            makeSpan({
              traceId: 't1',
              spanId: 'observer-1',
              parentSpanId: 'root',
              spanType: SpanType.AGENT_RUN,
              entityType: EntityType.AGENT,
              entityName: 'Observer',
              startedAt: new Date('2026-01-02T12:00:01.000Z'),
            }),
            makeSpan({
              traceId: 't1',
              spanId: 'observer-2',
              parentSpanId: 'root',
              spanType: SpanType.AGENT_RUN,
              entityType: EntityType.AGENT,
              entityName: 'Observer',
              startedAt: new Date('2026-01-02T12:00:03.000Z'),
            }),
          ],
        });

        const traces = await storage.listTraces({ filters: { entityName: 'Observer' } });
        expect(traces.spans).toHaveLength(0);

        const branches = await storage.listBranches({ filters: { entityName: 'Observer' } });
        // Two Observer invocations in the same trace surface as two rows.
        expect(branches.branches).toHaveLength(2);
        expect(branches.branches.every(s => s.entityName === 'Observer')).toBe(true);
      });

      it('orders by startedAt DESC by default and supports pagination', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 't1',
              spanId: 's1',
              entityName: 'A',
              startedAt: new Date('2026-01-02T12:00:01.000Z'),
            }),
            makeSpan({
              traceId: 't2',
              spanId: 's2',
              entityName: 'B',
              startedAt: new Date('2026-01-02T12:00:02.000Z'),
            }),
            makeSpan({
              traceId: 't3',
              spanId: 's3',
              entityName: 'C',
              startedAt: new Date('2026-01-02T12:00:03.000Z'),
            }),
          ],
        });

        const page0 = await storage.listBranches({ pagination: { page: 0, perPage: 2 } });
        expect(page0.branches.map(s => s.entityName)).toEqual(['C', 'B']);
        expect(page0.pagination).toEqual({ total: 3, page: 0, perPage: 2, hasMore: true });

        const page1 = await storage.listBranches({ pagination: { page: 1, perPage: 2 } });
        expect(page1.branches.map(s => s.entityName)).toEqual(['A']);
        expect(page1.pagination?.hasMore).toBe(false);
      });

      it('narrows by spanType when filter provided', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 't1',
              spanId: 'agent',
              spanType: SpanType.AGENT_RUN,
              entityName: 'Agent',
            }),
            makeSpan({
              traceId: 't1',
              spanId: 'tool',
              parentSpanId: 'agent',
              spanType: SpanType.TOOL_CALL,
              entityName: 'web_search',
              startedAt: new Date('2026-01-02T12:00:01.000Z'),
            }),
          ],
        });

        const onlyTools = await storage.listBranches({ filters: { spanType: SpanType.TOOL_CALL } });
        expect(onlyTools.branches).toHaveLength(1);
        expect(onlyTools.branches[0]!.entityName).toBe('web_search');

        // Non-branch span types yield no rows even when explicitly requested.
        const noModelSteps = await storage.listBranches({ filters: { spanType: SpanType.MODEL_STEP } });
        expect(noModelSteps.branches).toHaveLength(0);
      });

      it('filters by per-span context fields like threadId and tags', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 't1',
              spanId: 'a',
              entityName: 'A',
              threadId: 'thread-1',
              tags: ['prod'],
            }),
            makeSpan({
              traceId: 't2',
              spanId: 'b',
              entityName: 'B',
              threadId: 'thread-2',
              tags: ['prod', 'beta'],
              startedAt: new Date('2026-01-02T12:00:01.000Z'),
            }),
            makeSpan({
              traceId: 't3',
              spanId: 'c',
              entityName: 'C',
              threadId: 'thread-1',
              tags: ['dev'],
              startedAt: new Date('2026-01-02T12:00:02.000Z'),
            }),
          ],
        });

        const byThread = await storage.listBranches({ filters: { threadId: 'thread-1' } });
        expect(byThread.branches.map(s => s.entityName).sort()).toEqual(['A', 'C']);

        const byTags = await storage.listBranches({ filters: { tags: ['prod', 'beta'] } });
        expect(byTags.branches.map(s => s.entityName)).toEqual(['B']);
      });
    });

    describe('getBranch', () => {
      beforeEach(async () => {
        // root → A (1) → A1
        //              → A2
        //      → B (1) → B1 → B1a
        await storage.batchCreateSpans({
          records: [
            {
              traceId: 't1',
              spanId: 'root',
              parentSpanId: null,
              name: 'root',
              spanType: SpanType.WORKFLOW_RUN,
              isEvent: false,
              startedAt: new Date('2026-01-02T12:00:00.000Z'),
              endedAt: new Date('2026-01-02T12:00:10.000Z'),
            },
            {
              traceId: 't1',
              spanId: 'A',
              parentSpanId: 'root',
              name: 'A',
              spanType: SpanType.AGENT_RUN,
              isEvent: false,
              startedAt: new Date('2026-01-02T12:00:01.000Z'),
              endedAt: new Date('2026-01-02T12:00:05.000Z'),
            },
            {
              traceId: 't1',
              spanId: 'A1',
              parentSpanId: 'A',
              name: 'A1',
              spanType: SpanType.TOOL_CALL,
              isEvent: false,
              startedAt: new Date('2026-01-02T12:00:02.000Z'),
              endedAt: new Date('2026-01-02T12:00:03.000Z'),
            },
            {
              traceId: 't1',
              spanId: 'A2',
              parentSpanId: 'A',
              name: 'A2',
              spanType: SpanType.TOOL_CALL,
              isEvent: false,
              startedAt: new Date('2026-01-02T12:00:03.500Z'),
              endedAt: new Date('2026-01-02T12:00:04.500Z'),
            },
            {
              traceId: 't1',
              spanId: 'B',
              parentSpanId: 'root',
              name: 'B',
              spanType: SpanType.AGENT_RUN,
              isEvent: false,
              startedAt: new Date('2026-01-02T12:00:06.000Z'),
              endedAt: new Date('2026-01-02T12:00:09.000Z'),
            },
            {
              traceId: 't1',
              spanId: 'B1',
              parentSpanId: 'B',
              name: 'B1',
              spanType: SpanType.TOOL_CALL,
              isEvent: false,
              startedAt: new Date('2026-01-02T12:00:07.000Z'),
              endedAt: new Date('2026-01-02T12:00:08.500Z'),
            },
            {
              traceId: 't1',
              spanId: 'B1a',
              parentSpanId: 'B1',
              name: 'B1a',
              spanType: SpanType.MODEL_STEP,
              isEvent: false,
              startedAt: new Date('2026-01-02T12:00:07.500Z'),
              endedAt: new Date('2026-01-02T12:00:08.000Z'),
            },
          ],
        });
      });

      it('returns the full subtree when depth is omitted', async () => {
        const branch = await storage.getBranch({ traceId: 't1', spanId: 'A' });
        expect(branch).not.toBeNull();
        expect(branch!.spans.map(s => s.spanId)).toEqual(['A', 'A1', 'A2']);
      });

      it('depth=0 returns just the anchor span', async () => {
        const branch = await storage.getBranch({ traceId: 't1', spanId: 'A', depth: 0 });
        expect(branch!.spans.map(s => s.spanId)).toEqual(['A']);
      });

      it('depth=1 returns anchor + immediate children only', async () => {
        const branch = await storage.getBranch({ traceId: 't1', spanId: 'B', depth: 1 });
        expect(branch!.spans.map(s => s.spanId)).toEqual(['B', 'B1']);
      });

      it('depth=2 returns anchor + two levels', async () => {
        const branch = await storage.getBranch({ traceId: 't1', spanId: 'B', depth: 2 });
        expect(branch!.spans.map(s => s.spanId)).toEqual(['B', 'B1', 'B1a']);
      });

      it('returns null for missing trace', async () => {
        const branch = await storage.getBranch({ traceId: 'missing', spanId: 'A' });
        expect(branch).toBeNull();
      });

      it('returns null when the anchor span is not in the trace', async () => {
        const branch = await storage.getBranch({ traceId: 't1', spanId: 'nonexistent' });
        expect(branch).toBeNull();
      });

      it('rooted at the trace root returns every span in the trace', async () => {
        const branch = await storage.getBranch({ traceId: 't1', spanId: 'root' });
        expect(branch!.spans).toHaveLength(7);
      });
    });

    if (capabilities.traceQuery) {
      describe.each(TIMING_FIELDS)('$field', ({ field, sortFeature }) => {
        describe('on traces', () => {
          const at = (ms: number) => new Date(VNEXT_BASE_DATE.getTime() + ms);
          const timeRange = { from: at(-60_000).toISOString(), to: at(60_000).toISOString() };
          const traceTtfc = async (where?: TraceQueryRequest['where']) => {
            const response = await storage.queryTraces(planTraceQuery(parseTraceQueryRequest({ timeRange, where })));
            if (!('traces' in response)) throw new Error('Expected traces');
            return Object.fromEntries(response.traces.map(trace => [trace.traceId, trace[field]]));
          };

          beforeEach(async () => {
            const span = (traceId: string, spanId: string, value: number | null, extra = {}) =>
              makeSpan({ traceId, spanId, ...timingValue(field, value), ...extra });
            await storage.batchCreateSpans({
              records: [
                // The root agent answers at 300 ms; its own generation and a nested agent never replace that.
                span('ttfc-agent', 'agent-root', 300),
                span('ttfc-agent', 'agent-generation', 320, {
                  parentSpanId: 'agent-root',
                  spanType: SpanType.MODEL_GENERATION,
                }),
                span('ttfc-agent', 'nested-agent', 50, { parentSpanId: 'agent-root' }),
                // A workflow root never streams, even when an agent inside it does.
                span('ttfc-workflow', 'workflow-root', null, { spanType: SpanType.WORKFLOW_RUN }),
                span('ttfc-workflow', 'workflow-agent', 200, { parentSpanId: 'workflow-root' }),
                span('ttfc-zero', 'zero-root', 0),
              ],
            });
            if (flushPendingMerges) await flushPendingMerges(storage);
          });

          it("returns the root span's value, null when the root never streamed", async () => {
            expect(await traceTtfc()).toEqual({ 'ttfc-agent': 300, 'ttfc-workflow': null, 'ttfc-zero': 0 });
          });

          it('filters by the root value, counting zero as a value and missing as empty', async () => {
            const path = { path: field };
            expect(Object.keys(await traceTtfc({ op: 'gt', left: path, right: { literal: 100 } }))).toEqual([
              'ttfc-agent',
            ]);
            expect(Object.keys(await traceTtfc({ op: 'eq', left: path, right: { literal: 0 } }))).toEqual([
              'ttfc-zero',
            ]);
            expect(Object.keys(await traceTtfc({ op: 'exists', path: field })).sort()).toEqual([
              'ttfc-agent',
              'ttfc-zero',
            ]);
            expect(Object.keys(await traceTtfc({ op: 'notExists', path: field }))).toEqual(['ttfc-workflow']);
          });

          it('returns the value in numbered pages and delta polls', async () => {
            const page = await storage.queryTraces(
              planTraceQuery(parseTraceQueryRequest({ timeRange, pagination: { page: 0, perPage: 10 } })),
            );
            if (!('traces' in page)) throw new Error('Expected traces');
            expect(Object.fromEntries(page.traces.map(trace => [trace.traceId, trace[field]]))).toEqual({
              'ttfc-agent': 300,
              'ttfc-workflow': null,
              'ttfc-zero': 0,
            });

            const feature = 'observability-delta-polling';
            const wasEnabled = coreFeatures.has(feature);
            coreFeatures.add(feature);
            try {
              const request = { timeRange, mode: 'delta' as const, limit: 10 };
              const bootstrap = await storage.queryTraces(planTraceQuery(parseTraceQueryRequest(request)));
              if (!('delta' in bootstrap)) throw new Error('Expected delta');
              await storage.batchCreateSpans({
                records: [makeSpan({ traceId: 'ttfc-late', spanId: 'late-root', ...timingValue(field, 75) })],
              });
              if (flushPendingMerges) await flushPendingMerges(storage);
              const polled = await waitFor(
                async () => {
                  const batch = await storage.queryTraces(
                    planTraceQuery(parseTraceQueryRequest({ ...request, after: bootstrap.deltaCursor })),
                  );
                  if (!('delta' in batch)) throw new Error('Expected delta');
                  return batch.traces.map(trace => [trace.traceId, trace[field]]);
                },
                rows => rows.length > 0,
              );
              expect(polled).toEqual([['ttfc-late', 75]]);
            } finally {
              if (!wasEnabled) coreFeatures.delete(feature);
            }
          });

          it("filters by any span's value", async () => {
            const fast = await traceTtfc({
              spans: { some: { op: 'lt', left: { path: field }, right: { literal: 100 } } },
            });
            expect(Object.keys(fast).sort()).toEqual(['ttfc-agent', 'ttfc-zero']);
          });
        });

        describe('sort on traces', () => {
          const at = (ms: number) => new Date(VNEXT_BASE_DATE.getTime() + ms);
          const timeRange = { from: at(-60_000).toISOString(), to: at(60_000).toISOString() };
          // Ties break by traceId; empty values sort last in both directions.
          const expected = {
            asc: [
              'sort-zero',
              'sort-fast',
              'sort-fraction',
              'sort-tie-a',
              'sort-tie-b',
              'sort-empty-a',
              'sort-empty-b',
            ],
            desc: [
              'sort-tie-a',
              'sort-tie-b',
              'sort-fraction',
              'sort-fast',
              'sort-zero',
              'sort-empty-a',
              'sort-empty-b',
            ],
          };
          const orderBy = (direction: 'asc' | 'desc') => [{ field, direction }];

          beforeEach(async () => {
            const root = (traceId: string, value: number | null, offsetMs: number) =>
              makeSpan({ traceId, spanId: `${traceId}-root`, ...timingValue(field, value), startedAt: at(offsetMs) });
            await storage.batchCreateSpans({
              records: [
                root('sort-tie-b', 300, 1000),
                root('sort-empty-b', null, 2000),
                root('sort-fraction', 120.5, 3000),
                root('sort-tie-a', 300, 4000),
                root('sort-zero', 0, 5000),
                root('sort-empty-a', null, 6000),
                root('sort-fast', 50, 7000),
                // Only the root's value counts, never a child's.
                makeSpan({
                  traceId: 'sort-empty-a',
                  spanId: 'sort-empty-a-child',
                  parentSpanId: 'sort-empty-a-root',
                  ...timingValue(field, 1),
                  startedAt: at(6000),
                }),
              ],
            });
            if (flushPendingMerges) await flushPendingMerges(storage);
          });

          it('advertises the sort', () => {
            expect(storage.getFeatures()).toContain(sortFeature);
          });

          it.each(['asc', 'desc'] as const)('pages %s with empty values last at every page size', async direction => {
            for (const limit of [1, 2, 3, 7]) {
              const pages = await collectTraceQueryPages(request => storage.queryTraces(planTraceQuery(request)), {
                timeRange,
                orderBy: orderBy(direction),
                page: { limit },
              });
              expect(pages, `limit ${limit}`).toEqual(expected[direction].map(traceId => ({ traceId })));
            }
          });

          it.each(['asc', 'desc'] as const)('numbers pages %s in the same order', async direction => {
            const traceIds: string[] = [];
            for (let page = 0; page < 4; page++) {
              const response = await storage.queryTraces(
                planTraceQuery(
                  parseTraceQueryRequest({ timeRange, orderBy: orderBy(direction), pagination: { page, perPage: 2 } }),
                ),
              );
              if (!('traces' in response)) throw new Error('Expected traces');
              traceIds.push(...response.traces.map(trace => trace.traceId));
            }
            expect(traceIds).toEqual(expected[direction]);
          });

          it('resumes after an empty value and rejects the cursor once the sort changes', async () => {
            const request = { timeRange, orderBy: orderBy('asc'), page: { limit: 6 } };
            const first = await storage.queryTraces(planTraceQuery(parseTraceQueryRequest(request)));
            if (!('page' in first) || !('traces' in first)) throw new Error('Expected a keyset trace page');
            expect(first.traces.at(-1)).toMatchObject({ traceId: 'sort-empty-a', [field]: null });
            const after = first.page.next!;
            const rest = await storage.queryTraces(
              planTraceQuery(parseTraceQueryRequest({ ...request, page: { limit: 6, after } })),
            );
            expect('traces' in rest && rest.traces.map(trace => trace.traceId)).toEqual(['sort-empty-b']);

            for (const changed of [orderBy('desc'), [{ field: 'startedAt' as const, direction: 'asc' as const }]]) {
              expect(() =>
                planTraceQuery(parseTraceQueryRequest({ ...request, orderBy: changed, page: { limit: 6, after } })),
              ).toThrowError(TraceQueryCursorError);
            }
          });
        });
      });
    }

    describe('native span fields', () => {
      const fields = {
        externalParentSpanId: 'b7ad6b7169203331',
        resumedFromSpanId: 'initial-run',
        model: 'gpt-6.1-sol',
        provider: 'openai',
        outcome: 'success',
        stopReason: 'max_steps',
        stopReasonContext: { maxSteps: 10 },
        timeToFirstTokenMs: 321.5,
        errorCount: 2,
      };
      const unset = Object.fromEntries(Object.keys(fields).map(key => [key, null]));
      // Read through getTrace: it collapses a span's start and end rows the same
      // way on every store, where getSpan may return either row before they merge.
      const readSpan = async (spanId: string) => {
        const trace = await storage.getTrace({ traceId: 'native-fields' });
        const span = trace?.spans.find(candidate => candidate.spanId === spanId);
        if (!span) throw new Error(`span ${spanId} was not stored`);
        return span;
      };

      it('round-trips supplied values and reads unset ones as null', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({ traceId: 'native-fields', spanId: 'set', ...fields }),
            makeSpan({ traceId: 'native-fields', spanId: 'unset', ...unset }),
            // Records built by a core version that predates the fields leave them out.
            makeSpan({ traceId: 'native-fields', spanId: 'missing' }),
          ],
        });
        if (flushPendingMerges) await flushPendingMerges(storage);

        expect(await readSpan('set')).toMatchObject(fields);
        expect(await readSpan('unset')).toMatchObject(unset);
        const missing = await readSpan('missing');
        for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
          expect(missing[key] ?? null).toBeNull();
        }
      });

      it('adds the outcome on the ended write, which re-sends the fields written at start', async () => {
        const started = { model: 'gpt-6.1-sol', provider: 'openai' };
        await storage.createSpan({
          span: makeSpan({ traceId: 'native-fields', spanId: 'lifecycle', endedAt: null, ...started }),
        });
        await storage.batchCreateSpans({
          records: [makeSpan({ traceId: 'native-fields', spanId: 'lifecycle', ...started, outcome: 'success' })],
        });
        if (flushPendingMerges) await flushPendingMerges(storage);

        const span = await readSpan('lifecycle');
        expect(span).toMatchObject({ ...started, outcome: 'success' });
        expect(span.stopReason ?? null).toBeNull();
      });

      if (capabilities.traceQuery) {
        it('reads model and provider from attributes when the columns are empty', async () => {
          // Rows written before the columns existed are never backfilled, so a
          // span read must agree with trace-query filters and span-query results,
          // which fall back to the model-call attributes. Span-query filters read
          // only the columns.
          await storage.batchCreateSpans({
            records: [
              makeSpan({
                traceId: 'native-fields',
                spanId: 'legacy',
                spanType: SpanType.MODEL_GENERATION,
                attributes: { model: 'gpt-6.1-sol', provider: 'openai', outcome: 'ignored' },
              }),
            ],
          });
          if (flushPendingMerges) await flushPendingMerges(storage);

          const span = await readSpan('legacy');
          expect(span).toMatchObject({ model: 'gpt-6.1-sol', provider: 'openai' });
          expect(span.outcome ?? null).toBeNull();
        });
      }
    });

    if (capabilities.traceQuery) {
      createOutcomeFieldTests({ getStorage: () => storage, flushPendingMerges, refreshDiscovery });
    }

    describe('getStructure / getTraceLight', () => {
      beforeEach(async () => {
        await storage.createSpan({
          span: {
            traceId: 't1',
            spanId: 'root',
            parentSpanId: null,
            name: 'root',
            spanType: SpanType.AGENT_RUN,
            isEvent: false,
            entityName: 'agent',
            startedAt: new Date('2026-01-02T12:00:00.000Z'),
            endedAt: new Date('2026-01-02T12:00:01.000Z'),
            // Heavy fields that getStructure must drop:
            input: { prompt: 'hello' },
            output: { answer: 'world' },
            attributes: { model: 'gpt-4' },
            metadata: { foo: 'bar' },
            tags: ['prod'],
          },
        });
      });

      it('getStructure returns lightweight spans without heavy fields', async () => {
        const result = await storage.getStructure({ traceId: 't1' });
        expect(result).not.toBeNull();
        expect(result!.spans).toHaveLength(1);
        const span = result!.spans[0]!;
        expect(span.spanId).toBe('root');
        expect(span.entityName).toBe('agent');
        // Heavy fields are not present on the lightweight schema.
        expect((span as Record<string, unknown>).input).toBeUndefined();
        expect((span as Record<string, unknown>).output).toBeUndefined();
        expect((span as Record<string, unknown>).attributes).toBeUndefined();
      });

      it('getTraceLight forwards to getStructure (deprecated alias)', async () => {
        const fromAlias = await storage.getTraceLight({ traceId: 't1' });
        const fromCanonical = await storage.getStructure({ traceId: 't1' });
        expect(fromAlias).toEqual(fromCanonical);
      });

      // Technical: a guardrail tripwire ends the run without an error, so a trace view that reads
      // only the light spans showed a blocked run as a success. How the run ended must reach them. (OBS-974)
      it('shows that a guardrail blocked the run, in the trace structure and the light trace list (OBS-974)', async () => {
        const blocked = {
          outcome: 'blocked',
          stopReason: 'guardrail',
          stopReasonContext: { processorId: 'prompt-injection-detector' },
        };
        await storage.createSpan({
          span: {
            traceId: 't-blocked',
            spanId: 'blocked-root',
            parentSpanId: null,
            name: 'agent run',
            spanType: SpanType.AGENT_RUN,
            isEvent: false,
            entityName: 'docs-agent',
            startedAt: new Date('2026-01-02T12:00:02.000Z'),
            endedAt: new Date('2026-01-02T12:00:03.000Z'),
            ...blocked,
          },
        });
        if (flushPendingMerges) await flushPendingMerges(storage);

        const structure = await storage.getStructure({ traceId: 't-blocked' });
        expect(structure!.spans).toEqual([expect.objectContaining(blocked)]);

        // Trace roots can fill asynchronously (ClickHouse materialized views).
        const list = await waitFor(
          () => storage.listTracesLight({}),
          page => ['t-blocked', 't1'].every(traceId => page.spans.some(span => span.traceId === traceId)),
        );
        const byTrace = Object.fromEntries(list.spans.map(span => [span.traceId, span]));
        expect(byTrace['t-blocked']).toMatchObject(blocked);
        // A run that recorded no outcome still reads as none, not as a success.
        expect(byTrace.t1).toBeDefined();
        expect(byTrace.t1!.outcome ?? null).toBeNull();
        expect((await storage.getStructure({ traceId: 't1' }))!.spans[0]!.outcome ?? null).toBeNull();
      });
    });

    describe('listTraces', () => {
      it('batch creates and lists traces', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'trace-3',
              spanId: 'root-span',
              name: 'workflow-run',
              spanType: SpanType.WORKFLOW_RUN,
              entityType: EntityType.WORKFLOW_RUN,
              entityId: 'wf-1',
              entityName: 'myWorkflow',
              environment: 'production',
              serviceName: 'svc',
              tags: ['v1'],
              startedAt: new Date('2026-01-01T00:00:00Z'),
              endedAt: null,
            }),
            makeSpan({
              traceId: 'trace-3',
              spanId: 'child-span',
              parentSpanId: 'root-span',
              name: 'agent-step',
              entityType: EntityType.AGENT,
              entityId: 'agent-1',
              entityName: 'myAgent',
              environment: 'production',
              serviceName: 'svc',
              startedAt: new Date('2026-01-01T00:00:01Z'),
              endedAt: null,
            }),
          ],
        });

        const trace = await storage.getTrace({ traceId: 'trace-3' });
        expect(trace).not.toBeNull();
        expect(trace!.spans).toHaveLength(2);

        const rootResult = await storage.getRootSpan({ traceId: 'trace-3' });
        expect(rootResult).not.toBeNull();
        expect(rootResult!.span.name).toBe('workflow-run');
        expect(rootResult!.span.parentSpanId).toBeNull();

        const traces = await storage.listTraces({});
        expect(traces.spans.length).toBeGreaterThanOrEqual(1);
      });

      it('applies scalar prefilter and tag post-filter correctly', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'trace-scalar-a',
              spanId: 'root-a',
              name: 'agent-run',
              entityType: EntityType.AGENT,
              entityId: 'agent-a',
              entityName: 'agentA',
              environment: 'production',
              serviceName: 'svc-a',
              tags: ['keep'],
              startedAt: new Date('2026-01-02T00:00:00Z'),
              endedAt: new Date('2026-01-02T00:00:02Z'),
            }),
            makeSpan({
              traceId: 'trace-scalar-b',
              spanId: 'root-b',
              name: 'agent-run',
              entityType: EntityType.AGENT,
              entityId: 'agent-b',
              entityName: 'agentB',
              environment: 'staging',
              serviceName: 'svc-b',
              tags: ['skip'],
              startedAt: new Date('2026-01-02T00:00:05Z'),
              endedAt: new Date('2026-01-02T00:00:06Z'),
            }),
          ],
        });

        const byEnv = await storage.listTraces({
          filters: { environment: 'production', startedAt: { start: new Date('2026-01-02T00:00:00Z') } },
        });
        const envTraceIds = byEnv.spans.map(s => s.traceId);
        expect(envTraceIds).toContain('trace-scalar-a');
        expect(envTraceIds).not.toContain('trace-scalar-b');

        const byTag = await storage.listTraces({
          filters: { tags: ['keep'], startedAt: { start: new Date('2026-01-02T00:00:00Z') } },
        });
        const tagTraceIds = byTag.spans.map(s => s.traceId);
        expect(tagTraceIds).toContain('trace-scalar-a');
        expect(tagTraceIds).not.toContain('trace-scalar-b');
      });

      it('intersects startedAt and endedAt upper bounds on the prefilter', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'trace-bound-a',
              spanId: 'root-a',
              name: 'within-window',
              entityType: EntityType.AGENT,
              entityId: 'agent-a',
              entityName: 'agentA',
              startedAt: new Date('2026-02-01T12:00:00Z'),
              endedAt: new Date('2026-02-01T12:01:00Z'),
            }),
            makeSpan({
              traceId: 'trace-bound-b',
              spanId: 'root-b',
              name: 'started-after-startedAt-end',
              entityType: EntityType.AGENT,
              entityId: 'agent-b',
              entityName: 'agentB',
              startedAt: new Date('2026-02-01T12:30:00Z'),
              endedAt: new Date('2026-02-01T12:35:00Z'),
            }),
          ],
        });

        const filters = {
          startedAt: { end: new Date('2026-02-01T12:10:00Z') },
          endedAt: { end: new Date('2026-02-01T13:00:00Z') },
        };
        const tightUpperBound = await storage.listTraces({ filters });
        const traceIds = tightUpperBound.spans.map(s => s.traceId);
        expect(traceIds).toContain('trace-bound-a');
        expect(traceIds).not.toContain('trace-bound-b');

        const filtersReversed = {
          endedAt: { end: new Date('2026-02-01T13:00:00Z') },
          startedAt: { end: new Date('2026-02-01T12:10:00Z') },
        };
        const reversed = await storage.listTraces({ filters: filtersReversed });
        const reversedIds = reversed.spans.map(s => s.traceId);
        expect(reversedIds).toContain('trace-bound-a');
        expect(reversedIds).not.toContain('trace-bound-b');
      });

      it('supports page deltaCursor and delta polling for traces', async () => {
        const hadFlag = coreFeatures.has('observability-delta-polling');
        coreFeatures.add('observability-delta-polling');
        try {
          await storage.batchCreateSpans({
            records: [
              makeSpan({
                traceId: 'trace-delta-existing',
                spanId: 'root-existing',
                name: 'existing-root',
                entityType: EntityType.AGENT,
                entityId: 'agent-existing',
                entityName: 'Existing Agent',
                environment: 'production',
                serviceName: 'svc-traces',
                tags: ['keep'],
                startedAt: new Date('2026-02-02T00:00:00Z'),
                endedAt: new Date('2026-02-02T00:00:01Z'),
              }),
            ],
          });

          const page = await storage.listTraces({ filters: { environment: 'production' } });
          expect(page.deltaCursor).toBeTruthy();

          const bootstrap = await storage.listTraces({
            mode: 'delta',
            filters: { environment: 'production' },
          });
          expect(bootstrap.spans).toEqual([]);
          expect(bootstrap.delta).toEqual({ limit: 10, hasMore: false });
          expect(bootstrap.deltaCursor).toBeTruthy();

          await storage.createSpan({
            span: makeSpan({
              traceId: 'trace-delta-existing',
              spanId: 'child-existing',
              parentSpanId: 'root-existing',
              name: 'child',
              spanType: SpanType.TOOL_CALL,
              entityType: EntityType.TOOL,
              entityId: 'tool-existing',
              entityName: 'Tool Existing',
              environment: 'production',
              serviceName: 'svc-traces',
              tags: ['keep'],
              startedAt: new Date('2026-02-02T00:00:02Z'),
              endedAt: new Date('2026-02-02T00:00:03Z'),
            }),
          });

          const afterExistingUpdate = await storage.listTraces({
            mode: 'delta',
            filters: { environment: 'production' },
            after: bootstrap.deltaCursor!,
          });
          expect(afterExistingUpdate.spans).toEqual([]);

          await storage.createSpan({
            span: makeSpan({
              traceId: 'trace-delta-new',
              spanId: 'root-new',
              name: 'new-root',
              entityType: EntityType.AGENT,
              entityId: 'agent-new',
              entityName: 'New Agent',
              environment: 'production',
              serviceName: 'svc-traces',
              tags: ['keep'],
              startedAt: new Date('2026-02-02T00:00:04Z'),
              endedAt: new Date('2026-02-02T00:00:05Z'),
            }),
          });
          await storage.createSpan({
            span: makeSpan({
              traceId: 'trace-delta-ignore',
              spanId: 'root-ignore',
              name: 'ignore-root',
              entityType: EntityType.AGENT,
              entityId: 'agent-ignore',
              entityName: 'Ignore Agent',
              environment: 'staging',
              serviceName: 'svc-traces',
              tags: ['keep'],
              startedAt: new Date('2026-02-02T00:00:06Z'),
              endedAt: new Date('2026-02-02T00:00:07Z'),
            }),
          });

          const delta = await storage.listTraces({
            mode: 'delta',
            filters: { environment: 'production' },
            after: bootstrap.deltaCursor!,
          });
          expect(delta.spans.map(span => span.traceId)).toEqual(['trace-delta-new']);
          expect(delta.deltaCursor).toBeTruthy();

          const afterPageCursor = await storage.listTraces({
            mode: 'delta',
            filters: { environment: 'production' },
            after: page.deltaCursor!,
          });
          expect(afterPageCursor.spans.map(span => span.traceId)).toEqual(['trace-delta-new']);
        } finally {
          if (!hadFlag) coreFeatures.delete('observability-delta-polling');
        }
      });

      it('batch deletes traces and cascades to signal events', async () => {
        const ts = new Date('2026-02-03T00:00:00Z');
        await storage.batchCreateSpans({
          records: [
            makeSpan({ traceId: 'trace-del', spanId: 'span-del', name: 'delete-me', startedAt: ts }),
            makeSpan({ traceId: 'trace-keep', spanId: 'span-keep', name: 'keep-me', startedAt: ts }),
          ],
        });
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-del',
              timestamp: ts,
              name: 'cascade_metric',
              value: 1,
              labels: {},
              traceId: 'trace-del',
            },
            {
              metricId: 'metric-keep',
              timestamp: ts,
              name: 'cascade_metric',
              value: 2,
              labels: {},
              traceId: 'trace-keep',
            },
          ],
        });
        await storage.batchCreateLogs({
          logs: [
            {
              logId: 'log-del',
              timestamp: ts,
              level: 'info',
              message: 'del',
              traceId: 'trace-del',
              spanId: 'span-del',
            },
            {
              logId: 'log-keep',
              timestamp: ts,
              level: 'info',
              message: 'keep',
              traceId: 'trace-keep',
              spanId: 'span-keep',
            },
          ],
        });
        await storage.createScore({
          score: {
            scoreId: 'score-del',
            timestamp: ts,
            traceId: 'trace-del',
            spanId: null,
            scorerId: 'q',
            score: 0.5,
            reason: null,
            experimentId: null,
            metadata: null,
          },
        });
        await storage.createScore({
          score: {
            scoreId: 'score-keep',
            timestamp: ts,
            traceId: 'trace-keep',
            spanId: null,
            scorerId: 'q',
            score: 0.8,
            reason: null,
            experimentId: null,
            metadata: null,
          },
        });
        // Trace-less score: must survive the cascade untouched.
        await storage.createScore({
          score: {
            scoreId: 'score-no-trace',
            timestamp: ts,
            traceId: null,
            spanId: null,
            scorerId: 'q',
            score: 0.9,
            reason: null,
            experimentId: null,
            metadata: null,
          },
        });
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-del',
            timestamp: ts,
            traceId: 'trace-del',
            spanId: null,
            feedbackSource: 'user',
            feedbackType: 'thumbs',
            value: 1,
            comment: null,
            experimentId: null,
            feedbackUserId: null,
            sourceId: null,
            metadata: null,
          },
        });
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-keep',
            timestamp: ts,
            traceId: 'trace-keep',
            spanId: null,
            feedbackSource: 'user',
            feedbackType: 'thumbs',
            value: 2,
            comment: null,
            experimentId: null,
            feedbackUserId: null,
            sourceId: null,
            metadata: null,
          },
        });

        await storage.batchDeleteTraces({ traceIds: ['trace-del'] });

        expect(await storage.getSpan({ traceId: 'trace-del', spanId: 'span-del' })).toBeNull();
        expect((await storage.getSpan({ traceId: 'trace-keep', spanId: 'span-keep' }))?.span.spanId).toBe('span-keep');

        const traces = await waitFor(
          () => storage.listTraces({}),
          value => value.spans.every(span => span.traceId !== 'trace-del'),
        );
        expect(traces.spans.map(span => span.traceId)).toEqual(['trace-keep']);

        const metrics = await storage.listMetrics({ filters: { name: ['cascade_metric'] } });
        expect(metrics.metrics.map(metric => metric.metricId)).toEqual(['metric-keep']);

        const logs = await storage.listLogs({});
        expect(logs.logs.map(log => log.logId)).toEqual(['log-keep']);

        const scores = await storage.listScores({});
        expect(scores.scores.map(score => score.scoreId).sort()).toEqual(['score-keep', 'score-no-trace']);

        const feedback = await storage.listFeedback({});
        expect(feedback.feedback.map(item => item.feedbackId)).toEqual(['feedback-keep']);
      });

      it('batch delete with tenant scope only deletes matching rows and signals', async () => {
        const ts = new Date('2026-02-03T00:00:00Z');
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'trace-scope',
              spanId: 'span-org-a',
              name: 'org-a',
              startedAt: ts,
              organizationId: 'org-a',
              resourceId: 'res-a',
            }),
            makeSpan({
              traceId: 'trace-scope',
              spanId: 'span-org-b',
              name: 'org-b',
              startedAt: ts,
              organizationId: 'org-b',
              resourceId: 'res-b',
            }),
          ],
        });
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-org-a',
              timestamp: ts,
              name: 'scope_metric',
              value: 1,
              labels: {},
              traceId: 'trace-scope',
              organizationId: 'org-a',
              resourceId: 'res-a',
            },
            {
              metricId: 'metric-org-b',
              timestamp: ts,
              name: 'scope_metric',
              value: 2,
              labels: {},
              traceId: 'trace-scope',
              organizationId: 'org-b',
              resourceId: 'res-b',
            },
          ],
        });
        await storage.batchCreateLogs({
          logs: [
            {
              logId: 'log-org-a',
              timestamp: ts,
              level: 'info',
              message: 'a',
              traceId: 'trace-scope',
              spanId: 'span-org-a',
              organizationId: 'org-a',
              resourceId: 'res-a',
            },
            {
              logId: 'log-org-b',
              timestamp: ts,
              level: 'info',
              message: 'b',
              traceId: 'trace-scope',
              spanId: 'span-org-b',
              organizationId: 'org-b',
              resourceId: 'res-b',
            },
          ],
        });
        for (const organization of ['a', 'b']) {
          await storage.createScore({
            score: {
              scoreId: `score-org-${organization}`,
              timestamp: ts,
              traceId: 'trace-scope',
              spanId: null,
              scorerId: 'q',
              score: 0.5,
              reason: null,
              experimentId: null,
              metadata: null,
              organizationId: `org-${organization}`,
              resourceId: `res-${organization}`,
            },
          });
          await storage.createFeedback({
            feedback: {
              feedbackId: `feedback-org-${organization}`,
              timestamp: ts,
              traceId: 'trace-scope',
              spanId: null,
              feedbackSource: 'user',
              feedbackType: 'thumbs',
              value: 1,
              comment: null,
              experimentId: null,
              feedbackUserId: null,
              sourceId: null,
              metadata: null,
              organizationId: `org-${organization}`,
              resourceId: `res-${organization}`,
            },
          });
        }

        await storage.batchDeleteTraces({ traceIds: ['trace-scope'], organizationId: 'org-a', resourceId: 'res-a' });

        expect(await storage.getSpan({ traceId: 'trace-scope', spanId: 'span-org-a' })).toBeNull();
        expect(await storage.getSpan({ traceId: 'trace-scope', spanId: 'span-org-b' })).not.toBeNull();
        expect(
          (await storage.listMetrics({ filters: { name: ['scope_metric'] } })).metrics.map(item => item.metricId),
        ).toEqual(['metric-org-b']);
        expect((await storage.listLogs({})).logs.map(item => item.logId)).toEqual(['log-org-b']);
        expect((await storage.listScores({})).scores.map(item => item.scoreId)).toEqual(['score-org-b']);
        expect((await storage.listFeedback({})).feedback.map(item => item.feedbackId)).toEqual(['feedback-org-b']);
      });
    });

    describe('listBranches (filters + delta) / getSpans', () => {
      it('listBranches applies scalar prefilter and tag post-filter correctly', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'br-scalar-root-a',
              spanId: 'root-a',
              spanType: SpanType.WORKFLOW_RUN,
              entityType: EntityType.WORKFLOW_RUN,
              entityId: 'wf-a',
              entityName: 'wfA',
              environment: 'production',
              startedAt: new Date('2026-04-02T23:59:00Z'),
            }),
            makeSpan({
              traceId: 'br-scalar-root-b',
              spanId: 'root-b',
              spanType: SpanType.WORKFLOW_RUN,
              entityType: EntityType.WORKFLOW_RUN,
              entityId: 'wf-b',
              entityName: 'wfB',
              environment: 'staging',
              startedAt: new Date('2026-04-02T23:59:00Z'),
            }),
            makeSpan({
              traceId: 'br-scalar-root-a',
              spanId: 'agent-a',
              parentSpanId: 'root-a',
              name: 'nested-agent',
              entityType: EntityType.AGENT,
              entityId: 'agent-a',
              entityName: 'agentA',
              environment: 'production',
              serviceName: 'svc-a',
              tags: ['keep'],
              startedAt: new Date('2026-04-03T00:00:00Z'),
              endedAt: new Date('2026-04-03T00:00:02Z'),
            }),
            makeSpan({
              traceId: 'br-scalar-root-b',
              spanId: 'agent-b',
              parentSpanId: 'root-b',
              name: 'nested-agent',
              entityType: EntityType.AGENT,
              entityId: 'agent-b',
              entityName: 'agentB',
              environment: 'staging',
              serviceName: 'svc-b',
              tags: ['skip'],
              startedAt: new Date('2026-04-03T00:00:05Z'),
              endedAt: new Date('2026-04-03T00:00:06Z'),
            }),
          ],
        });

        const byEnv = await storage.listBranches({
          filters: { environment: 'production', startedAt: { start: new Date('2026-04-03T00:00:00Z') } },
        });
        const envSpanIds = byEnv.branches.map(b => b.spanId);
        expect(envSpanIds).toContain('agent-a');
        expect(envSpanIds).not.toContain('agent-b');

        const byTag = await storage.listBranches({
          filters: { tags: ['keep'], startedAt: { start: new Date('2026-04-03T00:00:00Z') } },
        });
        const tagSpanIds = byTag.branches.map(b => b.spanId);
        expect(tagSpanIds).toContain('agent-a');
        expect(tagSpanIds).not.toContain('agent-b');
      });

      it('supports page deltaCursor and delta polling for branches', async () => {
        const hadFlag = coreFeatures.has('observability-delta-polling');
        coreFeatures.add('observability-delta-polling');
        try {
          await storage.batchCreateSpans({
            records: [
              makeSpan({
                traceId: 'branch-delta-trace',
                spanId: 'root',
                name: 'root',
                spanType: SpanType.WORKFLOW_RUN,
                entityType: EntityType.WORKFLOW_RUN,
                entityId: 'wf-branch-delta',
                entityName: 'Workflow Branch Delta',
                environment: 'production',
                startedAt: new Date('2026-04-06T00:00:00Z'),
                endedAt: new Date('2026-04-06T00:00:10Z'),
              }),
              makeSpan({
                traceId: 'branch-delta-trace',
                spanId: 'branch-existing',
                parentSpanId: 'root',
                name: 'existing-branch',
                spanType: SpanType.TOOL_CALL,
                entityType: EntityType.TOOL,
                entityId: 'tool-existing',
                entityName: 'Tool Existing',
                environment: 'production',
                startedAt: new Date('2026-04-06T00:00:01Z'),
                endedAt: new Date('2026-04-06T00:00:02Z'),
              }),
            ],
          });

          const page = await storage.listBranches({ filters: { environment: 'production' } });
          expect(page.deltaCursor).toBeTruthy();

          const bootstrap = await storage.listBranches({
            mode: 'delta',
            filters: { environment: 'production' },
          });
          expect(bootstrap.branches).toEqual([]);
          expect(bootstrap.delta).toEqual({ limit: 10, hasMore: false });
          expect(bootstrap.deltaCursor).toBeTruthy();

          await storage.createSpan({
            span: makeSpan({
              traceId: 'branch-delta-trace',
              spanId: 'leaf-existing',
              parentSpanId: 'branch-existing',
              name: 'leaf-existing',
              spanType: SpanType.MODEL_STEP,
              startedAt: new Date('2026-04-06T00:00:03Z'),
              endedAt: new Date('2026-04-06T00:00:04Z'),
            }),
          });

          const afterExistingUpdate = await storage.listBranches({
            mode: 'delta',
            filters: { environment: 'production' },
            after: bootstrap.deltaCursor!,
          });
          expect(afterExistingUpdate.branches).toEqual([]);

          await storage.createSpan({
            span: makeSpan({
              traceId: 'branch-delta-trace',
              spanId: 'branch-new',
              parentSpanId: 'root',
              name: 'branch-new',
              entityType: EntityType.AGENT,
              entityId: 'agent-new',
              entityName: 'Agent New',
              environment: 'production',
              startedAt: new Date('2026-04-06T00:00:05Z'),
              endedAt: new Date('2026-04-06T00:00:06Z'),
            }),
          });
          await storage.createSpan({
            span: makeSpan({
              traceId: 'branch-delta-ignore',
              spanId: 'branch-ignore',
              name: 'branch-ignore',
              spanType: SpanType.TOOL_CALL,
              entityType: EntityType.TOOL,
              entityId: 'tool-ignore',
              entityName: 'Tool Ignore',
              environment: 'staging',
              startedAt: new Date('2026-04-06T00:00:07Z'),
              endedAt: new Date('2026-04-06T00:00:08Z'),
            }),
          });

          const delta = await storage.listBranches({
            mode: 'delta',
            filters: { environment: 'production' },
            after: bootstrap.deltaCursor!,
          });
          expect(delta.branches.map(branch => branch.spanId)).toEqual(['branch-new']);

          const afterPageCursor = await storage.listBranches({
            mode: 'delta',
            filters: { environment: 'production' },
            after: page.deltaCursor!,
          });
          expect(afterPageCursor.branches.map(branch => branch.spanId)).toEqual(['branch-new']);
        } finally {
          if (!hadFlag) coreFeatures.delete('observability-delta-polling');
        }
      });

      it('getSpans batch-fetches a subset of spans within a trace', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'gs-1',
              spanId: 'a',
              name: 'a',
              input: { prompt: 'hi' },
              startedAt: new Date('2026-04-04T00:00:00Z'),
              endedAt: new Date('2026-04-04T00:00:01Z'),
            }),
            makeSpan({
              traceId: 'gs-1',
              spanId: 'b',
              parentSpanId: 'a',
              name: 'b',
              spanType: SpanType.TOOL_CALL,
              startedAt: new Date('2026-04-04T00:00:02Z'),
              endedAt: new Date('2026-04-04T00:00:03Z'),
            }),
            makeSpan({
              traceId: 'gs-1',
              spanId: 'c',
              parentSpanId: 'a',
              name: 'c',
              spanType: SpanType.TOOL_CALL,
              startedAt: new Date('2026-04-04T00:00:04Z'),
              endedAt: new Date('2026-04-04T00:00:05Z'),
            }),
          ],
        });

        const result = await storage.getSpans({ traceId: 'gs-1', spanIds: ['a', 'c'] });
        expect(result.traceId).toBe('gs-1');
        expect(result.spans.map(s => s.spanId).sort()).toEqual(['a', 'c']);
        const a = result.spans.find(s => s.spanId === 'a')!;
        expect(a.input).toEqual({ prompt: 'hi' });

        const empty = await storage.getSpans({ traceId: 'no-such', spanIds: ['x'] });
        expect(empty.spans).toEqual([]);
      });
    });

    describe('logs (create + list)', () => {
      it('creates and lists logs', async () => {
        await storage.batchCreateLogs({
          logs: [
            {
              logId: 'log-test-1',
              timestamp: new Date(),
              level: 'info',
              message: 'Test log message',
              data: { key: 'value' },
              traceId: 'trace-1',
              spanId: 'span-1',
              tags: ['test'],
              entityType: EntityType.AGENT,
              entityId: 'agent-1',
              entityName: 'myAgent',
              metadata: null,
            },
            {
              logId: 'log-test-2',
              timestamp: new Date(),
              level: 'error',
              message: 'Error occurred',
              data: null,
              traceId: 'trace-1',
              spanId: null,
              tags: null,
              metadata: null,
            },
          ],
        });

        const result = await storage.listLogs({});
        expect(result.logs).toHaveLength(2);

        const filtered = await storage.listLogs({
          filters: { level: 'error' },
        });
        expect(filtered.logs).toHaveLength(1);
        expect(filtered.logs[0]!.message).toBe('Error occurred');
      });
    });

    describe('logs (resumable cursor)', () => {
      it('returns a resumable page deltaCursor for empty filtered logs', async () => {
        const hadFlag = coreFeatures.has('observability-delta-polling');
        coreFeatures.add('observability-delta-polling');
        try {
          const page = await storage.listLogs({ filters: { environment: 'production' } });
          expect(page.logs).toEqual([]);
          expect(page.deltaCursor).toBeTruthy();

          await storage.batchCreateLogs({
            logs: [
              {
                logId: 'log-delta-empty-page',
                timestamp: new Date('2026-05-01T00:00:03Z'),
                level: 'info',
                message: 'new-log-after-empty-page',
                data: null,
                traceId: 'trace-log',
                spanId: null,
                tags: ['prod'],
                entityType: EntityType.AGENT,
                entityId: 'agent-log',
                entityName: 'Agent Log',
                environment: 'production',
                metadata: null,
              },
            ],
          });

          const delta = await storage.listLogs({
            mode: 'delta',
            filters: { environment: 'production' },
            after: page.deltaCursor!,
          });
          expect(delta.logs.map(log => log.logId)).toEqual(['log-delta-empty-page']);
        } finally {
          if (!hadFlag) coreFeatures.delete('observability-delta-polling');
        }
      });
    });

    describe('metrics (basic OLAP)', () => {
      beforeEach(async () => {
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-basic-1',
              timestamp: new Date('2026-01-01T00:00:00Z'),
              name: 'mastra_agent_duration_ms',
              value: 100,
              labels: { status: 'ok' },
              provider: 'openai',
              model: 'gpt-4o-mini',
              estimatedCost: 0.1,
              costUnit: 'usd',
              tags: ['prod'],
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
            },
            {
              metricId: 'metric-basic-2',
              timestamp: new Date('2026-01-01T00:00:05Z'),
              name: 'mastra_agent_duration_ms',
              value: 200,
              labels: { status: 'ok' },
              provider: 'openai',
              model: 'gpt-4o-mini',
              estimatedCost: 0.2,
              costUnit: 'usd',
              tags: ['prod'],
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
            },
            {
              metricId: 'metric-basic-3',
              timestamp: new Date('2026-01-01T00:00:10Z'),
              name: 'mastra_agent_duration_ms',
              value: 500,
              labels: { status: 'error' },
              provider: 'anthropic',
              model: 'claude-3-7-sonnet',
              estimatedCost: 0.5,
              costUnit: 'usd',
              tags: ['prod'],
              entityType: EntityType.AGENT,
              entityName: 'codeAgent',
            },
            {
              metricId: 'metric-basic-4',
              timestamp: new Date('2026-01-01T01:00:00Z'),
              name: 'mastra_tool_calls_started',
              value: 1,
              labels: {},
              tags: ['prod'],
              entityType: EntityType.TOOL,
              entityName: 'search',
            },
          ],
        });
      });

      it('getMetricAggregate returns sum', async () => {
        const result = await storage.getMetricAggregate({
          name: ['mastra_agent_duration_ms'],
          aggregation: 'sum',
        });
        expect(result.value).toBe(800);
        expect(result.estimatedCost).toBeCloseTo(0.8);
        expect(result.costUnit).toBe('usd');
      });

      it('getMetricAggregate returns count_distinct for the requested dimension', async () => {
        const result = await storage.getMetricAggregate({
          name: ['mastra_agent_duration_ms'],
          aggregation: 'count_distinct',
          distinctColumn: 'entityName',
        });

        expect(result.value).toBe(2);
      });

      it('count_distinct on userId counts active users per organization', async () => {
        const users = [
          { userId: 'user-a', organizationId: 'org-1' },
          { userId: 'user-a', organizationId: 'org-1' },
          { userId: 'user-b', organizationId: 'org-1' },
          { userId: 'user-c', organizationId: 'org-2' },
        ];
        await storage.batchCreateMetrics({
          metrics: users.map((user, i) => ({
            metricId: `metric-active-user-${i}`,
            timestamp: new Date('2026-01-01T00:00:00Z'),
            name: 'mastra_active_user_probe',
            value: 1,
            labels: {},
            ...user,
          })),
        });

        const scoped = await storage.getMetricAggregate({
          name: ['mastra_active_user_probe'],
          aggregation: 'count_distinct',
          distinctColumn: 'userId',
          filters: { organizationId: 'org-1' },
        });
        expect(scoped.value).toBe(2);

        const breakdown = await storage.getMetricBreakdown({
          name: ['mastra_active_user_probe'],
          groupBy: ['organizationId'],
          aggregation: 'count_distinct',
          distinctColumn: 'userId',
        });
        const byOrg = Object.fromEntries(breakdown.groups.map(g => [g.dimensions.organizationId, g.value]));
        expect(byOrg).toEqual({ 'org-1': 2, 'org-2': 1 });
      });

      it('count_distinct on organizationId and sessionId counts active organizations and sessions', async () => {
        const rows = [
          { organizationId: 'org-1', sessionId: 'session-a' },
          { organizationId: 'org-1', sessionId: 'session-a' },
          { organizationId: 'org-1', sessionId: 'session-b' },
          { organizationId: 'org-2', sessionId: 'session-c' },
        ];
        await storage.batchCreateMetrics({
          metrics: rows.map((row, i) => ({
            metricId: `metric-active-scope-${i}`,
            timestamp: new Date('2026-01-01T00:00:00Z'),
            name: 'mastra_active_scope_probe',
            value: 1,
            labels: {},
            ...row,
          })),
        });

        const organizations = await storage.getMetricAggregate({
          name: ['mastra_active_scope_probe'],
          aggregation: 'count_distinct',
          distinctColumn: 'organizationId',
        });
        expect(organizations.value).toBe(2);

        const sessions = await storage.getMetricAggregate({
          name: ['mastra_active_scope_probe'],
          aggregation: 'count_distinct',
          distinctColumn: 'sessionId',
        });
        expect(sessions.value).toBe(3);
      });

      it('count_distinct on userId is not capped at 1000 users', async () => {
        const userCount = 1500;
        await storage.batchCreateMetrics({
          metrics: Array.from({ length: userCount }, (_, i) => ({
            metricId: `metric-many-users-${i}`,
            timestamp: new Date('2026-01-01T00:00:00Z'),
            name: 'mastra_many_users_probe',
            value: 1,
            labels: {},
            userId: `user-${i}`,
            organizationId: 'org-large',
          })),
        });

        const result = await storage.getMetricAggregate({
          name: ['mastra_many_users_probe'],
          aggregation: 'count_distinct',
          distinctColumn: 'userId',
          filters: { organizationId: 'org-large' },
        });

        // Some backends count approximately, so allow a small margin around the true count.
        expect(result.value).toBeGreaterThan(userCount * 0.95);
        expect(result.value).toBeLessThan(userCount * 1.05);
      });

      it('listMetrics returns paginated metric records with shared filters', async () => {
        const result = await storage.listMetrics({
          filters: {
            provider: 'openai',
            model: 'gpt-4o-mini',
            tags: ['prod'],
          },
          pagination: { page: 0, perPage: 1 },
          orderBy: { field: 'timestamp', direction: 'ASC' },
        });

        expect(result.pagination!.total).toBe(2);
        expect(result.pagination!.hasMore).toBe(true);
        expect(result.metrics).toHaveLength(1);
        expect(result.metrics[0]!.provider).toBe('openai');
        expect(result.metrics[0]!.model).toBe('gpt-4o-mini');
        expect(result.metrics[0]!.estimatedCost).toBeCloseTo(0.1);
        expect(result.metrics[0]!.costUnit).toBe('usd');
        expect(result.metrics[0]!.tags).toEqual(['prod']);
        expect(result.metrics[0]!.labels).toEqual({ status: 'ok' });
      });

      it('getMetricBreakdown groups by entityName', async () => {
        const result = await storage.getMetricBreakdown({
          name: ['mastra_agent_duration_ms'],
          groupBy: ['entityName'],
          aggregation: 'avg',
        });
        expect(result.groups).toHaveLength(2);
        const weather = result.groups.find(g => g.dimensions.entityName === 'weatherAgent');
        const code = result.groups.find(g => g.dimensions.entityName === 'codeAgent');
        expect(weather).toBeDefined();
        expect(weather!.value).toBe(150);
        expect(weather!.estimatedCost).toBeCloseTo(0.3);
        expect(weather!.costUnit).toBe('usd');
        expect(code).toBeDefined();
        expect(code!.value).toBe(500);
        expect(code!.estimatedCost).toBeCloseTo(0.5);
        expect(code!.costUnit).toBe('usd');
      });

      describe('when a batch of trace IDs is filtered', () => {
        it('aggregates only metrics from the selected traces', async () => {
          await storage.batchCreateMetrics({
            metrics: [
              {
                metricId: 'metric-trace-a',
                timestamp: new Date('2026-01-01T02:00:00Z'),
                name: 'mastra_trace_filter_test',
                value: 10,
                traceId: 'trace-a',
                labels: {},
              },
              {
                metricId: 'metric-trace-b',
                timestamp: new Date('2026-01-01T02:00:01Z'),
                name: 'mastra_trace_filter_test',
                value: 20,
                traceId: 'trace-b',
                labels: {},
              },
              {
                metricId: 'metric-trace-c',
                timestamp: new Date('2026-01-01T02:00:02Z'),
                name: 'mastra_trace_filter_test',
                value: 30,
                traceId: 'trace-c',
                labels: {},
              },
            ],
          });

          const result = await storage.getMetricBreakdown({
            name: ['mastra_trace_filter_test'],
            groupBy: ['traceId'],
            aggregation: 'sum',
            filters: { traceIds: ['trace-a', 'trace-c'] },
          });

          expect(
            result.groups
              .map(group => [group.dimensions.traceId, group.value])
              .sort(([left], [right]) => String(left).localeCompare(String(right))),
          ).toEqual([
            ['trace-a', 10],
            ['trace-c', 30],
          ]);
        });
      });

      describe('when a batch of experiment IDs is filtered', () => {
        it('returns token totals and cost for each selected experiment', async () => {
          const tokenMetric = (
            metricId: string,
            experimentId: string,
            name: string,
            value: number,
            estimatedCost: number,
          ) => ({
            metricId,
            timestamp: new Date('2026-01-01T03:00:00Z'),
            name,
            value,
            experimentId,
            estimatedCost,
            costUnit: 'usd',
            labels: {},
          });
          await storage.batchCreateMetrics({
            metrics: [
              tokenMetric('exp-a-in', 'exp-a', 'mastra_model_total_input_tokens', 100, 0.25),
              tokenMetric('exp-a-out', 'exp-a', 'mastra_model_total_output_tokens', 40, 0.5),
              tokenMetric('exp-b-in', 'exp-b', 'mastra_model_total_input_tokens', 300, 0.75),
              tokenMetric('exp-c-in', 'exp-c', 'mastra_model_total_input_tokens', 700, 1.25),
            ],
          });

          const result = await storage.getMetricBreakdown({
            name: ['mastra_model_total_input_tokens', 'mastra_model_total_output_tokens'],
            groupBy: ['experimentId', 'name'],
            aggregation: 'sum',
            filters: { experimentIds: ['exp-a', 'exp-c'] },
          });

          expect(
            result.groups
              .map(group => [group.dimensions.experimentId, group.dimensions.name, group.value, group.estimatedCost])
              .sort((left, right) => `${left[0]}:${left[1]}`.localeCompare(`${right[0]}:${right[1]}`)),
          ).toEqual([
            ['exp-a', 'mastra_model_total_input_tokens', 100, 0.25],
            ['exp-a', 'mastra_model_total_output_tokens', 40, 0.5],
            ['exp-c', 'mastra_model_total_input_tokens', 700, 1.25],
          ]);
        });
      });

      it('getMetricBreakdown honors limit and ascending order direction', async () => {
        const result = await storage.getMetricBreakdown({
          name: ['mastra_agent_duration_ms'],
          groupBy: ['entityName'],
          aggregation: 'sum',
          orderDirection: 'ASC',
          limit: 1,
        });

        expect(result.groups).toHaveLength(1);
        expect(result.groups[0]!.dimensions.entityName).toBe('weatherAgent');
        expect(result.groups[0]!.value).toBe(300);
      });

      it('getMetricBreakdown groups by label keys', async () => {
        const result = await storage.getMetricBreakdown({
          name: ['mastra_agent_duration_ms'],
          groupBy: ['status'],
          aggregation: 'count',
        });

        expect(result.groups).toHaveLength(2);
        const ok = result.groups.find(g => g.dimensions.status === 'ok');
        const error = result.groups.find(g => g.dimensions.status === 'error');

        expect(ok?.value).toBe(2);
        expect(ok?.estimatedCost).toBeCloseTo(0.3);
        expect(error?.value).toBe(1);
        expect(error?.estimatedCost).toBeCloseTo(0.5);
      });

      it('getMetricTimeSeries returns bucketed data', async () => {
        const result = await storage.getMetricTimeSeries({
          name: ['mastra_agent_duration_ms'],
          interval: '1h',
          aggregation: 'sum',
        });
        expect(result.series.length).toBeGreaterThanOrEqual(1);
        const mainSeries = result.series[0]!;
        expect(mainSeries.points.length).toBeGreaterThanOrEqual(1);
        expect(mainSeries.costUnit).toBe('usd');
      });
    });

    describe('metrics (extended)', () => {
      it('getMetricBreakdown accepts discovered label keys with non-identifier characters', async () => {
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-test-1',
              timestamp: new Date('2026-01-01T00:00:00Z'),
              name: 'mastra_agent_duration_ms',
              value: 100,
              labels: { status: 'ok' },
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
            },
            {
              metricId: 'metric-test-2',
              timestamp: new Date('2026-01-01T00:00:05Z'),
              name: 'mastra_agent_duration_ms',
              value: 200,
              labels: { status: 'ok' },
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
            },
            {
              metricId: 'metric-test-3',
              timestamp: new Date('2026-01-01T00:00:10Z'),
              name: 'mastra_agent_duration_ms',
              value: 500,
              labels: { status: 'error' },
              entityType: EntityType.AGENT,
              entityName: 'codeAgent',
            },
            {
              metricId: 'metric-test-5',
              timestamp: new Date('2026-01-01T00:00:20Z'),
              name: 'mastra_agent_duration_ms',
              value: 300,
              labels: { 'foo-bar': 'alpha' },
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
            },
            {
              metricId: 'metric-test-6',
              timestamp: new Date('2026-01-01T00:00:25Z'),
              name: 'mastra_agent_duration_ms',
              value: 400,
              labels: { 'foo-bar': 'beta' },
              entityType: EntityType.AGENT,
              entityName: 'codeAgent',
            },
          ],
        });

        if (refreshDiscovery) {
          await refreshDiscovery(storage);
        }

        const keys = await storage.getMetricLabelKeys({ metricName: 'mastra_agent_duration_ms' });
        expect(keys.keys).toContain('foo-bar');

        const result = await storage.getMetricBreakdown({
          name: ['mastra_agent_duration_ms'],
          groupBy: ['foo-bar'],
          aggregation: 'count',
        });

        const alpha = result.groups.find(group => group.dimensions['foo-bar'] === 'alpha');
        const beta = result.groups.find(group => group.dimensions['foo-bar'] === 'beta');

        expect(alpha?.value).toBe(1);
        expect(beta?.value).toBe(1);
        // Note: rows missing the 'foo-bar' label key are surfaced differently per
        // adapter — InMemory/DuckDB include them with a null dimension, while
        // ClickHouse vNext excludes them by design. Those adapter-specific
        // expectations live in each adapter's bespoke suite.
      });

      it('getMetricTimeSeries keeps colliding display names as separate grouped series', async () => {
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-collide-1',
              timestamp: new Date('2026-01-01T02:00:00Z'),
              name: 'mastra_collision_metric',
              value: 10,
              labels: { segmentA: 'a', segmentB: 'b|c' },
              entityType: EntityType.TOOL,
              entityName: 'search',
            },
            {
              metricId: 'metric-collide-2',
              timestamp: new Date('2026-01-01T02:00:00Z'),
              name: 'mastra_collision_metric',
              value: 20,
              labels: { segmentA: 'a|b', segmentB: 'c' },
              entityType: EntityType.TOOL,
              entityName: 'search',
            },
          ],
        });

        const result = await storage.getMetricTimeSeries({
          name: ['mastra_collision_metric'],
          interval: '1h',
          aggregation: 'sum',
          groupBy: ['segmentA', 'segmentB'],
        });

        expect(result.series).toHaveLength(2);
        expect(result.series.every(series => series.name === 'a|b|c')).toBe(true);
        expect(result.series.map(series => series.points.length)).toEqual([1, 1]);
        expect(result.series.map(series => series.points[0]!.value).sort((left, right) => left - right)).toEqual([
          10, 20,
        ]);
      });

      it('filters metrics by canonical cost fields', async () => {
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-cost-1',
              timestamp: new Date('2026-01-01T00:00:00Z'),
              name: 'mastra_agent_duration_ms',
              value: 100,
              labels: {},
              provider: 'openai',
              model: 'gpt-4o-mini',
              estimatedCost: 0.1,
              costUnit: 'usd',
            },
            {
              metricId: 'metric-cost-2',
              timestamp: new Date('2026-01-01T00:00:05Z'),
              name: 'mastra_agent_duration_ms',
              value: 200,
              labels: {},
              provider: 'openai',
              model: 'gpt-4o-mini',
              estimatedCost: 0.2,
              costUnit: 'usd',
            },
            {
              metricId: 'metric-cost-3',
              timestamp: new Date('2026-01-01T00:00:10Z'),
              name: 'mastra_agent_duration_ms',
              value: 500,
              labels: {},
              provider: 'anthropic',
              model: 'claude-3-7-sonnet',
              estimatedCost: 0.5,
              costUnit: 'usd',
            },
          ],
        });

        const result = await storage.getMetricAggregate({
          name: ['mastra_agent_duration_ms'],
          aggregation: 'sum',
          filters: {
            provider: 'openai',
            model: 'gpt-4o-mini',
          },
        });

        expect(result.value).toBe(300);
        expect(result.estimatedCost).toBeCloseTo(0.3);
      });

      it('getMetricAggregate returns avg', async () => {
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-avg-1',
              timestamp: new Date('2026-01-01T00:00:00Z'),
              name: 'mastra_agent_duration_ms',
              value: 100,
              labels: {},
            },
            {
              metricId: 'metric-avg-2',
              timestamp: new Date('2026-01-01T00:00:05Z'),
              name: 'mastra_agent_duration_ms',
              value: 200,
              labels: {},
            },
            {
              metricId: 'metric-avg-3',
              timestamp: new Date('2026-01-01T00:00:10Z'),
              name: 'mastra_agent_duration_ms',
              value: 500,
              labels: {},
            },
          ],
        });

        const result = await storage.getMetricAggregate({
          name: ['mastra_agent_duration_ms'],
          aggregation: 'avg',
        });
        expect(result.value).toBeCloseTo(266.67, 0);
      });

      it('getMetricAggregate returns count', async () => {
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-count-1',
              timestamp: new Date('2026-01-01T00:00:00Z'),
              name: 'mastra_agent_duration_ms',
              value: 100,
              labels: {},
            },
            {
              metricId: 'metric-count-2',
              timestamp: new Date('2026-01-01T00:00:05Z'),
              name: 'mastra_agent_duration_ms',
              value: 200,
              labels: {},
            },
            {
              metricId: 'metric-count-3',
              timestamp: new Date('2026-01-01T00:00:10Z'),
              name: 'mastra_agent_duration_ms',
              value: 500,
              labels: {},
            },
          ],
        });

        const result = await storage.getMetricAggregate({
          name: ['mastra_agent_duration_ms'],
          aggregation: 'count',
        });
        expect(result.value).toBe(3);
      });
    });

    describe('default ORDER BY', () => {
      it('listLogs defaults to timestamp DESC', async () => {
        await storage.batchCreateLogs({
          logs: [
            {
              logId: 'log-order-1',
              timestamp: new Date('2026-01-01T00:00:01Z'),
              level: 'info',
              message: 'first',
              data: null,
              metadata: null,
            },
            {
              logId: 'log-order-2',
              timestamp: new Date('2026-01-01T00:00:03Z'),
              level: 'info',
              message: 'third',
              data: null,
              metadata: null,
            },
            {
              logId: 'log-order-3',
              timestamp: new Date('2026-01-01T00:00:02Z'),
              level: 'info',
              message: 'second',
              data: null,
              metadata: null,
            },
          ],
        });

        const result = await storage.listLogs({});
        expect(result.logs).toHaveLength(3);
        expect(result.logs[0]!.message).toBe('third');
        expect(result.logs[1]!.message).toBe('second');
        expect(result.logs[2]!.message).toBe('first');
      });

      it('listMetrics defaults to timestamp DESC', async () => {
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-order-1',
              timestamp: new Date('2026-01-01T00:00:01Z'),
              name: 'order_test',
              value: 1,
              labels: {},
            },
            {
              metricId: 'metric-order-2',
              timestamp: new Date('2026-01-01T00:00:03Z'),
              name: 'order_test',
              value: 3,
              labels: {},
            },
            {
              metricId: 'metric-order-3',
              timestamp: new Date('2026-01-01T00:00:02Z'),
              name: 'order_test',
              value: 2,
              labels: {},
            },
          ],
        });

        const result = await storage.listMetrics({ filters: { name: ['order_test'] } });
        expect(result.metrics).toHaveLength(3);
        expect(result.metrics[0]!.value).toBe(3);
        expect(result.metrics[1]!.value).toBe(2);
        expect(result.metrics[2]!.value).toBe(1);
      });

      it('listScores defaults to timestamp DESC', async () => {
        await storage.createScore({
          score: {
            scoreId: 'score-order-1',
            timestamp: new Date('2026-01-01T00:00:01Z'),
            traceId: 'ord-1',
            spanId: null,
            scorerId: 'q',
            score: 0.1,
            reason: null,
            experimentId: null,
            metadata: null,
          },
        });
        await storage.createScore({
          score: {
            scoreId: 'score-order-2',
            timestamp: new Date('2026-01-01T00:00:03Z'),
            traceId: 'ord-3',
            spanId: null,
            scorerId: 'q',
            score: 0.3,
            reason: null,
            experimentId: null,
            metadata: null,
          },
        });
        await storage.createScore({
          score: {
            scoreId: 'score-order-3',
            timestamp: new Date('2026-01-01T00:00:02Z'),
            traceId: 'ord-2',
            spanId: null,
            scorerId: 'q',
            score: 0.2,
            reason: null,
            experimentId: null,
            metadata: null,
          },
        });

        const result = await storage.listScores({});
        expect(result.scores).toHaveLength(3);
        expect(result.scores[0]!.traceId).toBe('ord-3');
        expect(result.scores[1]!.traceId).toBe('ord-2');
        expect(result.scores[2]!.traceId).toBe('ord-1');
      });

      it('listFeedback defaults to timestamp DESC', async () => {
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-order-1',
            timestamp: new Date('2026-01-01T00:00:01Z'),
            traceId: 'fb-ord-1',
            spanId: null,
            feedbackSource: 'user',
            feedbackType: 'thumbs',
            value: 1,
            comment: null,
            experimentId: null,
            feedbackUserId: null,
            sourceId: null,
            metadata: null,
          },
        });
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-order-2',
            timestamp: new Date('2026-01-01T00:00:03Z'),
            traceId: 'fb-ord-3',
            spanId: null,
            feedbackSource: 'user',
            feedbackType: 'thumbs',
            value: 3,
            comment: null,
            experimentId: null,
            feedbackUserId: null,
            sourceId: null,
            metadata: null,
          },
        });
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-order-3',
            timestamp: new Date('2026-01-01T00:00:02Z'),
            traceId: 'fb-ord-2',
            spanId: null,
            feedbackSource: 'user',
            feedbackType: 'thumbs',
            value: 2,
            comment: null,
            experimentId: null,
            feedbackUserId: null,
            sourceId: null,
            metadata: null,
          },
        });

        const result = await storage.listFeedback({});
        expect(result.feedback).toHaveLength(3);
        expect(result.feedback[0]!.traceId).toBe('fb-ord-3');
        expect(result.feedback[1]!.traceId).toBe('fb-ord-2');
        expect(result.feedback[2]!.traceId).toBe('fb-ord-1');
      });

      it('listTraces defaults to startedAt DESC', async () => {
        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'tr-ord-1',
              spanId: 'root-1',
              name: 'first',
              startedAt: new Date('2026-01-01T00:00:01Z'),
              endedAt: new Date('2026-01-01T00:00:02Z'),
            }),
            makeSpan({
              traceId: 'tr-ord-3',
              spanId: 'root-3',
              name: 'third',
              startedAt: new Date('2026-01-01T00:00:03Z'),
              endedAt: new Date('2026-01-01T00:00:04Z'),
            }),
            makeSpan({
              traceId: 'tr-ord-2',
              spanId: 'root-2',
              name: 'second',
              startedAt: new Date('2026-01-01T00:00:02Z'),
              endedAt: new Date('2026-01-01T00:00:03Z'),
            }),
          ],
        });

        const result = await storage.listTraces({});
        expect(result.spans).toHaveLength(3);
        expect(result.spans[0]!.traceId).toBe('tr-ord-3');
        expect(result.spans[1]!.traceId).toBe('tr-ord-2');
        expect(result.spans[2]!.traceId).toBe('tr-ord-1');
      });
    });

    describe('discovery', () => {
      beforeEach(async () => {
        await storage.batchCreateMetrics({
          metrics: [
            {
              metricId: 'metric-disc-1',
              timestamp: new Date(),
              name: 'mastra_agent_duration_ms',
              value: 100,
              labels: { agent: 'weatherAgent', status: 'ok' },
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
              serviceName: 'metric-service',
              environment: 'metric-env',
              tags: ['metric-tag'],
            },
            {
              metricId: 'metric-disc-2',
              timestamp: new Date(),
              name: 'mastra_tool_calls_started',
              value: 1,
              labels: { tool: 'search' },
              entityType: EntityType.TOOL,
              entityName: 'metricTool',
              serviceName: 'metric-service',
              environment: 'metric-env',
              tags: ['metric-tag'],
            },
          ],
        });

        await storage.batchCreateLogs({
          logs: [
            {
              logId: 'log-disc-1',
              timestamp: new Date(),
              level: 'info',
              message: 'discovery-log',
              data: null,
              entityType: EntityType.INPUT_PROCESSOR,
              entityName: 'logProcessor',
              serviceName: 'log-service',
              environment: 'log-env',
              tags: ['log-tag'],
              metadata: null,
            },
          ],
        });

        await storage.batchCreateSpans({
          records: [
            makeSpan({
              traceId: 'disc-trace',
              spanId: 'disc-span',
              name: 'test',
              entityType: EntityType.AGENT,
              entityId: 'a-1',
              entityName: 'weatherAgent',
              environment: 'production',
              serviceName: 'my-service',
              tags: ['v1', 'experiment'],
              startedAt: new Date(),
              endedAt: null,
            }),
          ],
        });

        if (refreshDiscovery) {
          await refreshDiscovery(storage);
        }
      });

      it('getMetricNames returns distinct names', async () => {
        const result = await storage.getMetricNames({});
        expect(result.names).toContain('mastra_agent_duration_ms');
        expect(result.names).toContain('mastra_tool_calls_started');
      });

      it('getMetricNames filters by prefix', async () => {
        const result = await storage.getMetricNames({ prefix: 'mastra_agent' });
        expect(result.names).toContain('mastra_agent_duration_ms');
        expect(result.names).not.toContain('mastra_tool_calls_started');
      });

      it('getMetricLabelKeys returns label keys', async () => {
        const result = await storage.getMetricLabelKeys({ metricName: 'mastra_agent_duration_ms' });
        expect(result.keys).toContain('agent');
        expect(result.keys).toContain('status');
      });

      it('getMetricLabelValues returns values for a label key', async () => {
        const result = await storage.getMetricLabelValues({
          metricName: 'mastra_agent_duration_ms',
          labelKey: 'status',
        });
        expect(result.values).toContain('ok');
      });

      it('getEntityTypes returns distinct entity types', async () => {
        const result = await storage.getEntityTypes({});
        expect(result.entityTypes).toContain('agent');
        expect(result.entityTypes).toContain('tool');
        expect(result.entityTypes).toContain('input_processor');
      });

      it('getEntityNames returns entity names', async () => {
        const result = await storage.getEntityNames({ entityType: EntityType.AGENT });
        expect(result.names).toContain('weatherAgent');

        const toolNames = await storage.getEntityNames({ entityType: EntityType.TOOL });
        expect(toolNames.names).toContain('metricTool');

        const processorNames = await storage.getEntityNames({ entityType: EntityType.INPUT_PROCESSOR });
        expect(processorNames.names).toContain('logProcessor');
      });

      it('getServiceNames returns service names', async () => {
        const result = await storage.getServiceNames({});
        expect(result.serviceNames).toContain('my-service');
        expect(result.serviceNames).toContain('metric-service');
        expect(result.serviceNames).toContain('log-service');
      });

      it('getEnvironments returns environments', async () => {
        const result = await storage.getEnvironments({});
        expect(result.environments).toContain('production');
        expect(result.environments).toContain('metric-env');
        expect(result.environments).toContain('log-env');
      });

      it('getTags returns distinct tags', async () => {
        const result = await storage.getTags({});
        expect(result.tags).toContain('v1');
        expect(result.tags).toContain('experiment');
        expect(result.tags).toContain('metric-tag');
        expect(result.tags).toContain('log-tag');
      });
    });

    describe('scores (create + list)', () => {
      it('creates and lists scores', async () => {
        await storage.createScore({
          score: {
            scoreId: 'score-basic-1',
            timestamp: new Date(),
            traceId: 'trace-1',
            spanId: null,
            scorerId: 'relevance',
            score: 0.85,
            reason: 'Good answer',
            experimentId: 'exp-1',
            metadata: { entityType: 'agent' },
          },
        });

        await storage.createScore({
          score: {
            scoreId: 'score-basic-2',
            timestamp: new Date(),
            traceId: 'trace-1',
            spanId: 'span-1',
            scorerId: 'factuality',
            score: 0.9,
            reason: null,
            experimentId: null,
            metadata: null,
          },
        });

        const result = await storage.listScores({});
        expect(result.scores).toHaveLength(2);

        const filtered = await storage.listScores({
          filters: { scorerId: 'relevance' },
        });
        expect(filtered.scores).toHaveLength(1);
        expect(filtered.scores[0]!.score).toBe(0.85);
      });

      it('gets a score by id', async () => {
        await storage.createScore({
          score: {
            scoreId: 'score-lookup-1',
            timestamp: new Date('2026-01-01T00:00:00Z'),
            traceId: 'trace-lookup-1',
            spanId: null,
            scorerId: 'relevance',
            score: 0.85,
            reason: 'Good answer',
            experimentId: 'exp-lookup',
            metadata: { entityType: 'agent' },
          },
        });
        await storage.createScore({
          score: {
            scoreId: 'score-lookup-2',
            timestamp: new Date('2026-01-01T00:01:00Z'),
            traceId: 'trace-lookup-2',
            spanId: 'span-lookup-2',
            scorerId: 'factuality',
            score: 0.9,
            reason: null,
            experimentId: null,
            metadata: null,
          },
        });

        const score = await storage.getScoreById('score-lookup-1');
        expect(score).toEqual(
          expect.objectContaining({
            scoreId: 'score-lookup-1',
            traceId: 'trace-lookup-1',
            scorerId: 'relevance',
            score: 0.85,
          }),
        );
        expect(await storage.getScoreById('missing-score')).toBeNull();
      });

      it('uses only the current score version for lookup, pages, filters, and OLAP reads', async () => {
        const timestamp = new Date('2026-01-01T00:10:00.000Z');
        const staleScore: CreateScoreRecord = {
          scoreId: 'score-current-a',
          timestamp,
          traceId: 'trace-current',
          spanId: 'span-current',
          scorerId: 'rewrite-quality',
          scorerVersion: 'stale',
          scoreSource: 'manual',
          score: 0.2,
          entityName: 'stale-agent',
          metadata: { revision: 'stale' },
        };
        const lowScore: CreateScoreRecord = {
          scoreId: 'score-current-b',
          timestamp: new Date('2026-01-01T00:20:00.000Z'),
          traceId: 'trace-current',
          spanId: 'span-current',
          scorerId: 'rewrite-quality',
          scorerVersion: 'current',
          scoreSource: 'automated',
          score: 0.1,
          entityName: 'low-agent',
          metadata: { revision: 'current' },
        };
        const currentScore: CreateScoreRecord = {
          ...staleScore,
          scorerVersion: 'current',
          scoreSource: 'automated',
          score: 0.8,
          entityName: 'current-agent',
          metadata: { revision: 'current' },
        };

        await storage.createScore({ score: staleScore });
        await storage.createScore({ score: lowScore });
        await storage.createScore({ score: currentScore });

        await expect(storage.getScoreById('score-current-a')).resolves.toEqual(
          expect.objectContaining({ score: 0.8, scorerVersion: 'current', entityName: 'current-agent' }),
        );

        const all = await storage.listScores({ orderBy: { field: 'score', direction: 'ASC' } });
        expect(all.scores.map(score => [score.scoreId, score.score])).toEqual([
          ['score-current-b', 0.1],
          ['score-current-a', 0.8],
        ]);
        expect(all.pagination?.total).toBe(2);

        const firstPage = await storage.listScores({
          pagination: { page: 0, perPage: 1 },
          orderBy: { field: 'score', direction: 'ASC' },
        });
        const secondPage = await storage.listScores({
          pagination: { page: 1, perPage: 1 },
          orderBy: { field: 'score', direction: 'ASC' },
        });
        expect(firstPage.scores.map(score => score.scoreId)).toEqual(['score-current-b']);
        expect(secondPage.scores.map(score => score.scoreId)).toEqual(['score-current-a']);
        expect(firstPage.pagination).toEqual({ total: 2, page: 0, perPage: 1, hasMore: true });
        expect(secondPage.pagination).toEqual({ total: 2, page: 1, perPage: 1, hasMore: false });

        await expect(storage.listScores({ filters: { scoreSource: 'manual' } })).resolves.toMatchObject({
          scores: [],
          pagination: { total: 0 },
        });
        await expect(storage.listScores({ filters: { metadata: { revision: 'stale' } } })).resolves.toMatchObject({
          scores: [],
          pagination: { total: 0 },
        });

        await expect(storage.getScoreAggregate({ scorerId: 'rewrite-quality', aggregation: 'count' })).resolves.toEqual(
          { value: 2 },
        );
        await expect(storage.getScoreAggregate({ scorerId: 'rewrite-quality', aggregation: 'avg' })).resolves.toEqual({
          value: 0.45,
        });

        const breakdown = await storage.getScoreBreakdown({
          scorerId: 'rewrite-quality',
          aggregation: 'avg',
          groupBy: ['entityName'],
        });
        expect(breakdown.groups).toEqual([
          { dimensions: { entityName: 'current-agent' }, value: 0.8 },
          { dimensions: { entityName: 'low-agent' }, value: 0.1 },
        ]);

        await expect(
          storage.getScoreTimeSeries({ scorerId: 'rewrite-quality', aggregation: 'avg', interval: '1h' }),
        ).resolves.toEqual({
          series: [
            {
              name: 'rewrite-quality',
              points: [{ timestamp: new Date('2026-01-01T00:00:00.000Z'), value: 0.45 }],
            },
          ],
        });
        const percentiles = await storage.getScorePercentiles({
          scorerId: 'rewrite-quality',
          percentiles: [0.5],
          interval: '1h',
        });
        expect(percentiles.series).toHaveLength(1);
        expect(percentiles.series[0]!.percentile).toBe(0.5);
        expect(percentiles.series[0]!.points).toHaveLength(1);
        expect(percentiles.series[0]!.points[0]!.timestamp).toEqual(new Date('2026-01-01T00:00:00.000Z'));
        expect(percentiles.series[0]!.points[0]!.value).toBeCloseTo(0.45);
      });

      it('uses the last repeated scoreId entry within one batch', async () => {
        const timestamp = new Date('2026-01-01T00:00:00.000Z');
        await storage.batchCreateScores({
          scores: [
            {
              scoreId: 'score-batch-rewrite',
              timestamp,
              traceId: 'trace-batch',
              scorerId: 'batch-quality',
              score: 0.2,
            },
            {
              scoreId: 'score-batch-other',
              timestamp,
              traceId: 'trace-batch',
              scorerId: 'batch-quality',
              score: 0.1,
            },
            {
              scoreId: 'score-batch-rewrite',
              timestamp,
              traceId: 'trace-batch',
              scorerId: 'batch-quality',
              score: 0.8,
            },
          ],
        });

        const result = await storage.listScores({ orderBy: { field: 'score', direction: 'ASC' } });
        expect(result.scores.map(score => [score.scoreId, score.score])).toEqual([
          ['score-batch-other', 0.1],
          ['score-batch-rewrite', 0.8],
        ]);
        expect(result.pagination?.total).toBe(2);
      });

      it('selects the current score before target and timestamp filters', async () => {
        await storage.createScore({
          score: {
            scoreId: 'score-moved-target',
            timestamp: new Date('2026-02-15T00:00:00.000Z'),
            traceId: 'trace-old',
            spanId: 'span-old',
            scorerId: 'old-scorer',
            score: 0.9,
            environment: 'stale',
            metadata: { revision: 'stale' },
          },
        });
        await storage.createScore({
          score: {
            scoreId: 'score-moved-target',
            timestamp: new Date('2026-01-15T00:00:00.000Z'),
            traceId: 'trace-current',
            spanId: 'span-current',
            scorerId: 'current-scorer',
            score: 0.4,
            environment: 'production',
            metadata: { revision: 'current' },
          },
        });

        const current = await storage.listScores({ filters: { traceId: 'trace-current', spanId: 'span-current' } });
        expect(current.scores).toEqual([
          expect.objectContaining({ scoreId: 'score-moved-target', scorerId: 'current-scorer', score: 0.4 }),
        ]);
        expect(current.pagination?.total).toBe(1);

        const staleFilters = [
          { traceId: 'trace-old' },
          { spanId: 'span-old' },
          { scorerId: 'old-scorer' },
          { environment: 'stale' },
          { metadata: { revision: 'stale' } },
          {
            timestamp: {
              start: new Date('2026-02-01T00:00:00.000Z'),
              end: new Date('2026-03-01T00:00:00.000Z'),
            },
          },
        ];
        for (const filters of staleFilters) {
          const result = await storage.listScores({ filters });
          expect.soft(result.scores, JSON.stringify(filters)).toEqual([]);
          expect.soft(result.pagination?.total, JSON.stringify(filters)).toBe(0);
        }
      });

      it('supports nullable traceId for scores at the storage boundary', async () => {
        await storage.createScore({
          score: {
            scoreId: 'score-null-trace-1',
            timestamp: new Date('2026-01-01T00:00:00Z'),
            traceId: null,
            spanId: null,
            scorerId: 'quality',
            scoreSource: 'automated',
            score: 0.9,
            reason: null,
            experimentId: null,
            metadata: null,
          } as any,
        });

        const result = await storage.listScores({});
        expect(result.scores).toHaveLength(1);
        expect(result.scores[0]!.traceId).toBeNull();
        expect(result.scores[0]!.scoreSource).toBe('automated');
      });

      it('accepts deprecated `source` alias on score input and writes it to scoreSource', async () => {
        await storage.createScore({
          score: {
            scoreId: 'score-legacy-1',
            timestamp: new Date('2026-01-01T00:00:00Z'),
            traceId: 'trace-legacy-score',
            spanId: null,
            scorerId: 'legacy',
            source: 'manual',
            score: 1,
            reason: null,
            experimentId: null,
            metadata: null,
          } as any,
        });

        const result = await storage.listScores({ filters: { scorerId: 'legacy' } });
        expect(result.scores).toHaveLength(1);
        expect(result.scores[0]!.traceId).toBe('trace-legacy-score');
        expect(result.scores[0]!.scoreSource).toBe('manual');
      });

      describe('metadata filtering', () => {
        const seedMetadataScores = async () => {
          const seeds: Array<{ scoreId: string; metadata: Record<string, unknown> | null }> = [
            { scoreId: 'score-meta-string', metadata: { env: 'prod', region: 'us' } },
            { scoreId: 'score-meta-typed', metadata: { count: 5, active: true, note: null } },
            { scoreId: 'score-meta-nested', metadata: { config: { retries: 2, mode: 'fast' } } },
            { scoreId: 'score-meta-none', metadata: null },
          ];
          for (const seed of seeds) {
            await storage.createScore({
              score: {
                scoreId: seed.scoreId,
                timestamp: new Date('2026-01-01T00:00:00Z'),
                traceId: 'trace-meta',
                spanId: null,
                scorerId: 'meta-scorer',
                score: 1,
                reason: null,
                experimentId: null,
                metadata: seed.metadata,
              },
            });
          }
        };

        it('filters scores by string metadata values with exact equality', async () => {
          await seedMetadataScores();

          const filtered = await storage.listScores({ filters: { metadata: { env: 'prod' } } });
          expect(filtered.scores.map(s => s.scoreId)).toEqual(['score-meta-string']);

          const multi = await storage.listScores({ filters: { metadata: { env: 'prod', region: 'us' } } });
          expect(multi.scores.map(s => s.scoreId)).toEqual(['score-meta-string']);

          const miss = await storage.listScores({ filters: { metadata: { env: 'staging' } } });
          expect(miss.scores).toHaveLength(0);
        });

        it('filters scores by typed scalar metadata values (number, boolean, null)', async () => {
          await seedMetadataScores();

          const byNumber = await storage.listScores({ filters: { metadata: { count: 5 } } });
          expect(byNumber.scores.map(s => s.scoreId)).toEqual(['score-meta-typed']);

          const byBoolean = await storage.listScores({ filters: { metadata: { active: true } } });
          expect(byBoolean.scores.map(s => s.scoreId)).toEqual(['score-meta-typed']);

          const byNull = await storage.listScores({ filters: { metadata: { note: null } } });
          expect(byNull.scores.map(s => s.scoreId)).toEqual(['score-meta-typed']);

          const wrongNumber = await storage.listScores({ filters: { metadata: { count: 6 } } });
          expect(wrongNumber.scores).toHaveLength(0);

          const wrongType = await storage.listScores({ filters: { metadata: { count: '5' } } });
          expect(wrongType.scores).toHaveLength(0);
        });

        it('matches nested metadata values with exact top-level equality (no partial matching)', async () => {
          await seedMetadataScores();

          const exact = await storage.listScores({
            filters: { metadata: { config: { retries: 2, mode: 'fast' } } },
          });
          expect(exact.scores.map(s => s.scoreId)).toEqual(['score-meta-nested']);

          const partial = await storage.listScores({
            filters: { metadata: { config: { retries: 2 } } },
          });
          expect(partial.scores).toHaveLength(0);
        });

        it('matches nested metadata values structurally regardless of key order', async () => {
          await seedMetadataScores();

          const reordered = await storage.listScores({
            filters: { metadata: { config: { mode: 'fast', retries: 2 } } },
          });
          expect(reordered.scores.map(s => s.scoreId)).toEqual(['score-meta-nested']);
        });

        it('treats an empty metadata filter as a no-op', async () => {
          await seedMetadataScores();

          const result = await storage.listScores({ filters: { metadata: {} } });
          expect(result.scores).toHaveLength(4);
        });

        it('excludes scores without metadata when a metadata filter is set', async () => {
          await seedMetadataScores();

          const filtered = await storage.listScores({ filters: { metadata: { env: 'prod' } } });
          expect(filtered.scores.map(s => s.scoreId)).not.toContain('score-meta-none');
        });
      });
    });

    describe('feedback (explicit replacement)', () => {
      const original = {
        feedbackId: 'replacement-feedback',
        traceId: 'replacement-trace',
        timestamp: new Date('2026-11-11T12:00:00.123Z'),
        feedbackType: 'thumbs',
        feedbackSource: 'user',
        value: 1,
        comment: 'old',
        feedbackUserId: 'author',
        organizationId: 'org',
        resourceId: 'resource',
      };

      it('keeps a replacement after delayed individual and batched creates', async () => {
        await storage.createFeedback({ feedback: original, onConflict: 'ignore' });
        await storage.replaceFeedback({
          feedback: { ...original, value: -1, comment: null, reviewStatus: 'reviewed' },
        });
        await storage.createFeedback({ feedback: original, onConflict: 'ignore' });
        await storage.batchCreateFeedback({ feedbacks: [original, original], onConflict: 'ignore' });
        const assertCurrent = async () => {
          expect(await storage.getFeedbackById(original.feedbackId)).toMatchObject({
            ...original,
            value: -1,
            comment: null,
            reviewStatus: 'reviewed',
          });
          const listed = await storage.listFeedback({});
          expect(listed.feedback).toHaveLength(1);
          expect(listed.pagination?.total).toBe(1);
          expect((await storage.getFeedbackAggregate({ feedbackType: 'thumbs', aggregation: 'count' })).value).toBe(1);
          expect((await storage.getFeedbackAggregate({ feedbackType: 'thumbs', aggregation: 'sum' })).value).toBe(-1);
        };
        await assertCurrent();
        if (flushPendingMerges) {
          await flushPendingMerges(storage);
          await assertCurrent();
        }
        // Legacy direct storage upserts remain available.
        await storage.createFeedback({ feedback: { ...original, value: 3 } });
        expect((await storage.getFeedbackById(original.feedbackId))?.value).toBe(3);
      });

      it('ignores duplicate IDs with different timestamps in individual and batch creates', async () => {
        await storage.createFeedback({ feedback: original, onConflict: 'ignore' });
        const retry = { ...original, timestamp: new Date('2026-11-12T12:00:00.123Z'), value: -1 };
        await storage.createFeedback({ feedback: retry, onConflict: 'ignore' });
        await storage.batchCreateFeedback({ feedbacks: [retry], onConflict: 'ignore' });
        expect((await storage.listFeedback({})).feedback).toEqual([expect.objectContaining(original)]);
        expect((await storage.getFeedbackAggregate({ feedbackType: 'thumbs', aggregation: 'count' })).value).toBe(1);
      });

      if (capabilities.concurrentFeedbackIdentity !== false) {
        it.each([
          { traceId: 'other-trace' },
          { timestamp: new Date('2026-11-12T12:00:00.123Z') },
          { organizationId: 'other-org' },
          { resourceId: 'other-resource' },
        ])('only accepts one identity for concurrent replacements of a missing record: %j', async change => {
          const attempts = await Promise.all(
            Array.from({ length: 20 }, async (_, attempt) => {
              const first = { ...original, feedbackId: `${original.feedbackId}-${attempt}` };
              const records = [first, { ...first, ...change, value: -1 }];
              const results = await Promise.allSettled(records.map(feedback => storage.replaceFeedback({ feedback })));
              return { records, results };
            }),
          );
          for (const { records, results } of attempts) {
            expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
            const winner = records[results.findIndex(result => result.status === 'fulfilled')];
            expect(await storage.getFeedbackById(records[0]!.feedbackId)).toMatchObject(winner!);
          }
          expect((await storage.listFeedback({ pagination: { perPage: 100 } })).feedback).toHaveLength(20);
        });
      }

      it('clears an omitted replacement author without using the trace user or metadata', async () => {
        await storage.createFeedback({ feedback: original });
        await storage.replaceFeedback({
          feedback: {
            ...original,
            feedbackUserId: undefined,
            userId: 'trace-user',
            metadata: { userId: 'metadata-user' },
          },
        });
        expect(await storage.getFeedbackById(original.feedbackId)).toMatchObject({
          feedbackUserId: null,
          userId: 'trace-user',
        });
      });

      it('accepts a full replacement before the create arrives', async () => {
        await storage.replaceFeedback({ feedback: { ...original, value: -1 } });
        await storage.createFeedback({ feedback: original, onConflict: 'ignore' });
        expect((await storage.getFeedbackById(original.feedbackId))?.value).toBe(-1);
      });

      it.each([
        { traceId: 'different-trace' },
        { timestamp: new Date('2026-11-12T12:00:00.123Z') },
        { organizationId: 'other-org' },
        { resourceId: 'other-resource' },
      ])('rejects a replacement that changes identity: %j', async change => {
        await storage.createFeedback({ feedback: original });
        await expect(storage.replaceFeedback({ feedback: { ...original, ...change } })).rejects.toThrow();
        expect((await storage.getFeedbackById(original.feedbackId))?.value).toBe(1);
      });
    });

    describe('feedback (create + list)', () => {
      it('creates and lists feedback', async () => {
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-basic-1',
            timestamp: new Date(),
            traceId: 'trace-1',
            spanId: null,
            feedbackSource: 'user',
            feedbackType: 'thumbs',
            value: 1,
            comment: 'Great!',
            experimentId: null,
            feedbackUserId: 'user-1',
            sourceId: 'source-1',
            metadata: null,
          },
        });

        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-basic-2',
            timestamp: new Date(),
            traceId: 'trace-2',
            spanId: null,
            feedbackSource: 'reviewer',
            feedbackType: 'rating',
            value: 4,
            comment: null,
            experimentId: 'exp-1',
            feedbackUserId: 'user-2',
            sourceId: 'source-2',
            metadata: null,
          },
        });

        const result = await storage.listFeedback({});
        expect(result.feedback).toHaveLength(2);

        const filtered = await storage.listFeedback({
          filters: { feedbackSource: 'user' },
        });
        expect(filtered.feedback).toHaveLength(1);
        expect(filtered.feedback[0]!.value).toBe(1);
        expect(filtered.feedback[0]!.sourceId).toBe('source-1');
      });

      it('supports nullable traceId for feedback at the storage boundary', async () => {
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-null-trace-1',
            timestamp: new Date('2026-01-01T00:00:00Z'),
            traceId: null,
            spanId: null,
            feedbackSource: 'manual',
            feedbackType: 'rating',
            value: 5,
            comment: null,
            experimentId: null,
            sourceId: null,
            metadata: null,
          } as any,
        });

        const result = await storage.listFeedback({});
        expect(result.feedback).toHaveLength(1);
        expect(result.feedback[0]!.traceId).toBeNull();
        expect(result.feedback[0]!.feedbackSource).toBe('manual');
      });

      it('accepts deprecated `source` alias on feedback input and writes it to feedbackSource', async () => {
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-legacy-1',
            timestamp: new Date('2026-01-01T00:00:00Z'),
            traceId: 'trace-legacy-feedback',
            spanId: null,
            source: 'manual',
            feedbackType: 'rating',
            value: 5,
            comment: null,
            experimentId: null,
            sourceId: null,
            metadata: null,
          } as any,
        });

        const result = await storage.listFeedback({ filters: { feedbackSource: 'manual' } });
        expect(result.feedback).toHaveLength(1);
        expect(result.feedback[0]!.traceId).toBe('trace-legacy-feedback');
        expect(result.feedback[0]!.feedbackSource).toBe('manual');
      });
    });

    describe('feedback (review status)', () => {
      const baseFeedback = {
        timestamp: new Date('2026-01-01T00:00:00Z'),
        spanId: null,
        feedbackSource: 'user',
        feedbackType: 'thumbs',
        value: 1,
        comment: null,
        experimentId: null,
        feedbackUserId: null,
        sourceId: null,
        metadata: null,
      };

      it('defaults reviewStatus to needs-review when omitted', async () => {
        await storage.createFeedback({
          feedback: { ...baseFeedback, feedbackId: 'feedback-review-default', traceId: 'trace-review-1' },
        });

        const result = await storage.listFeedback({ filters: { traceId: 'trace-review-1' } });
        expect(result.feedback).toHaveLength(1);
        expect(result.feedback[0]!.reviewStatus).toBe('needs-review');
      });

      it('persists a caller-supplied reviewStatus', async () => {
        await storage.createFeedback({
          feedback: {
            ...baseFeedback,
            feedbackId: 'feedback-review-explicit',
            traceId: 'trace-review-2',
            reviewStatus: 'reviewed',
          },
        });

        const result = await storage.listFeedback({ filters: { traceId: 'trace-review-2' } });
        expect(result.feedback[0]!.reviewStatus).toBe('reviewed');
      });

      it('persists reviewStatus on batch create', async () => {
        await storage.batchCreateFeedback({
          feedbacks: [
            { ...baseFeedback, feedbackId: 'feedback-review-batch-1', traceId: 'trace-review-batch' },
            {
              ...baseFeedback,
              feedbackId: 'feedback-review-batch-2',
              traceId: 'trace-review-batch',
              reviewStatus: 'reviewed',
            },
          ],
        });

        const result = await storage.listFeedback({ filters: { traceId: 'trace-review-batch' } });
        const byId = new Map(result.feedback.map(fb => [fb.feedbackId, fb.reviewStatus]));
        expect(byId.get('feedback-review-batch-1')).toBe('needs-review');
        expect(byId.get('feedback-review-batch-2')).toBe('reviewed');
      });

      it('filters by reviewStatus', async () => {
        await storage.batchCreateFeedback({
          feedbacks: [
            { ...baseFeedback, feedbackId: 'feedback-review-filter-1', traceId: 'trace-review-filter' },
            {
              ...baseFeedback,
              feedbackId: 'feedback-review-filter-2',
              traceId: 'trace-review-filter',
              reviewStatus: 'reviewed',
            },
          ],
        });

        const needsReview = await storage.listFeedback({
          filters: { traceId: 'trace-review-filter', reviewStatus: 'needs-review' },
        });
        expect(needsReview.feedback.map(fb => fb.feedbackId)).toEqual(['feedback-review-filter-1']);
        expect(needsReview.pagination?.total).toBe(1);

        const reviewed = await storage.listFeedback({
          filters: { traceId: 'trace-review-filter', reviewStatus: 'reviewed' },
        });
        expect(reviewed.feedback.map(fb => fb.feedbackId)).toEqual(['feedback-review-filter-2']);
      });

      it.each([0, 'Corrected answer'])(
        'preserves all feedback fields when updating reviewStatus (value: %j)',
        async value => {
          const feedback = {
            feedbackId: 'feedback-review-update',
            timestamp: new Date('2026-01-01T12:34:56.789Z'),
            traceId: 'trace-review-update',
            spanId: 'span-review-update',
            experimentId: 'experiment-review-update',
            entityType: EntityType.TOOL,
            entityId: 'tool-id',
            entityName: 'Tool',
            entityVersionId: 'tool-version',
            parentEntityType: EntityType.AGENT,
            parentEntityId: 'agent-id',
            parentEntityName: 'Agent',
            parentEntityVersionId: 'agent-version',
            rootEntityType: EntityType.WORKFLOW_RUN,
            rootEntityId: 'workflow-id',
            rootEntityName: 'Workflow',
            rootEntityVersionId: 'workflow-version',
            userId: 'reviewer-id',
            organizationId: 'organization-id',
            resourceId: 'resource-id',
            runId: 'run-id',
            sessionId: 'session-id',
            threadId: 'thread-id',
            requestId: 'request-id',
            environment: 'test',
            executionSource: 'api',
            serviceName: 'feedback-service',
            feedbackUserId: 'reviewer-id',
            sourceId: 'dataset-item-id',
            feedbackSource: 'reviewer',
            feedbackType: 'correction',
            value,
            comment: 'Preserve this comment when marking the feedback reviewed.',
            tags: ['quality', 'review'],
            metadata: { reviewer: { team: 'quality' }, confidence: 0, approved: false },
            scope: { tenant: 'tenant-id', groups: ['reviewers', 'editors'] },
            reviewStatus: 'needs-review',
          } satisfies Omit<Required<CreateFeedbackRecord>, 'source'>;

          await storage.createFeedback({
            feedback: structuredClone(feedback),
          });

          // Compare against the input so a lossy read mapper cannot hide missing fields.
          const before = await storage.listFeedback({ filters: { traceId: feedback.traceId } });
          expect(before.feedback).toMatchObject([feedback]);
          expect(await storage.getFeedbackById(feedback.feedbackId)).toMatchObject(feedback);

          const updated = await storage.updateFeedbackReviewStatus({
            feedbackId: feedback.feedbackId,
            reviewStatus: 'reviewed',
          });
          const expected = { ...feedback, reviewStatus: 'reviewed' };
          expect(updated).toMatchObject(expected);
          expect(await storage.getFeedbackById(feedback.feedbackId)).toMatchObject(expected);

          // Append-only stores (ClickHouse) implement the update as a replacement
          // row; the read side must still expose a single, latest version.
          const result = await storage.listFeedback({ filters: { traceId: feedback.traceId } });
          expect(result.feedback).toMatchObject([expected]);
          expect(result.pagination?.total).toBe(1);
        },
      );

      it('returns null when retrieving a missing feedback record', async () => {
        expect(await storage.getFeedbackById('feedback-does-not-exist')).toBeNull();
      });

      it('throws when updating reviewStatus of a missing feedback record', async () => {
        await expect(
          storage.updateFeedbackReviewStatus({ feedbackId: 'feedback-does-not-exist', reviewStatus: 'reviewed' }),
        ).rejects.toThrow();
      });
    });

    describe('feedback (batch)', () => {
      it('batch creates and lists feedback', async () => {
        await storage.batchCreateFeedback({
          feedbacks: [
            {
              feedbackId: 'feedback-test-1',
              timestamp: new Date('2026-01-01T00:00:00Z'),
              traceId: 'batch-trace-1',
              spanId: null,
              feedbackSource: 'user',
              feedbackType: 'thumbs',
              value: 1,
              comment: 'Helpful',
              experimentId: null,
              feedbackUserId: 'user-1',
              sourceId: 'source-1',
              metadata: null,
            },
            {
              feedbackId: 'feedback-test-2',
              timestamp: new Date('2026-01-01T00:00:01Z'),
              traceId: 'batch-trace-2',
              spanId: 'span-2',
              feedbackSource: 'reviewer',
              feedbackType: 'rating',
              value: 4,
              comment: null,
              experimentId: 'exp-1',
              feedbackUserId: 'user-2',
              sourceId: 'source-2',
              metadata: { category: 'quality' },
            },
            {
              feedbackId: 'feedback-test-3',
              timestamp: new Date('2026-01-01T00:00:02Z'),
              traceId: 'batch-trace-3',
              spanId: null,
              feedbackSource: 'system',
              feedbackType: 'flag',
              value: 'needs-review',
              comment: 'Escalated',
              experimentId: null,
              feedbackUserId: null,
              sourceId: 'source-3',
              metadata: { severity: 'high' },
            },
          ],
        });

        const result = await storage.listFeedback({
          orderBy: { field: 'timestamp', direction: 'ASC' },
        });

        expect(result.feedback).toHaveLength(3);
        expect(result.feedback).toEqual([
          expect.objectContaining({
            traceId: 'batch-trace-1',
            spanId: null,
            feedbackSource: 'user',
            feedbackType: 'thumbs',
            value: 1,
            comment: 'Helpful',
          }),
          expect.objectContaining({
            traceId: 'batch-trace-2',
            spanId: 'span-2',
            feedbackSource: 'reviewer',
            feedbackType: 'rating',
            value: 4,
            comment: null,
            metadata: { category: 'quality' },
          }),
          expect.objectContaining({
            traceId: 'batch-trace-3',
            spanId: null,
            feedbackSource: 'system',
            feedbackType: 'flag',
            value: 'needs-review',
            comment: 'Escalated',
            metadata: { severity: 'high' },
          }),
        ]);
      });
    });

    describe('scores (delete)', () => {
      const makeScore = (scoreId: string, extra: Record<string, unknown> = {}) => ({
        scoreId,
        timestamp: new Date('2026-01-01T00:00:00Z'),
        traceId: `trace-${scoreId}`,
        spanId: null,
        scorerId: 'relevance',
        score: 0.5,
        reason: null,
        experimentId: null,
        metadata: null,
        ...extra,
      });

      it('deletes scores by id and leaves others intact', async () => {
        await storage.batchCreateScores({
          scores: [makeScore('score-del-1'), makeScore('score-del-2'), makeScore('score-del-3')],
        });

        await storage.deleteScores({ scoreIds: ['score-del-1', 'score-del-2'] });

        const result = await waitFor(
          () => storage.listScores({}),
          value => value.scores.length === 1,
        );
        expect(result.scores).toHaveLength(1);
        expect(result.scores[0]!.scoreId).toBe('score-del-3');
        expect(await storage.getScoreById('score-del-1')).toBeNull();
      });

      it('is a no-op for an empty id list and for missing ids', async () => {
        await storage.createScore({ score: makeScore('score-del-keep') });

        await storage.deleteScores({ scoreIds: [] });
        await storage.deleteScores({ scoreIds: ['score-del-missing'] });

        const result = await storage.listScores({});
        expect(result.scores).toHaveLength(1);
      });

      it('honors tenant scope when deleting scores', async () => {
        await storage.batchCreateScores({
          scores: [
            makeScore('score-del-org-a', { organizationId: 'org-a', resourceId: 'res-a' }),
            makeScore('score-del-resource-b', { organizationId: 'org-a', resourceId: 'res-b' }),
            makeScore('score-del-org-b', { organizationId: 'org-b', resourceId: 'res-b' }),
            makeScore('score-del-org-only', { organizationId: 'org-a', resourceId: 'res-c' }),
            makeScore('score-del-resource-only', { organizationId: 'org-c', resourceId: 'res-a' }),
          ],
        });

        // Mismatched tenant scope must not delete another tenant's rows.
        await storage.deleteScores({ scoreIds: ['score-del-org-a'], organizationId: 'org-b' });
        expect((await storage.listScores({})).scores).toHaveLength(5);

        await storage.deleteScores({
          scoreIds: ['score-del-org-a'],
          organizationId: 'org-a',
          resourceId: 'res-b',
        });
        expect((await storage.listScores({})).scores).toHaveLength(5);

        await storage.deleteScores({ scoreIds: ['score-del-resource-only'], resourceId: 'res-b' });
        expect((await storage.listScores({})).scores.map(score => score.scoreId).sort()).toEqual([
          'score-del-org-a',
          'score-del-org-b',
          'score-del-org-only',
          'score-del-resource-b',
          'score-del-resource-only',
        ]);

        await storage.deleteScores({ scoreIds: ['score-del-org-only'], organizationId: 'org-a' });
        const afterOrganizationDelete = await waitFor(
          () => storage.listScores({}),
          value => value.scores.length === 4,
        );
        expect(afterOrganizationDelete.scores.map(score => score.scoreId).sort()).toEqual([
          'score-del-org-a',
          'score-del-org-b',
          'score-del-resource-b',
          'score-del-resource-only',
        ]);

        await storage.deleteScores({ scoreIds: ['score-del-resource-only'], resourceId: 'res-a' });
        const afterResourceDelete = await waitFor(
          () => storage.listScores({}),
          value => value.scores.length === 3,
        );
        expect(afterResourceDelete.scores.map(score => score.scoreId).sort()).toEqual([
          'score-del-org-a',
          'score-del-org-b',
          'score-del-resource-b',
        ]);

        await storage.deleteScores({ scoreIds: ['score-del-org-a'], organizationId: 'org-a', resourceId: 'res-a' });
        const result = await waitFor(
          () => storage.listScores({}),
          value => value.scores.length === 2,
        );
        expect(result.scores.map(score => score.scoreId).sort()).toEqual(['score-del-org-b', 'score-del-resource-b']);
      });
    });

    describe('feedback (delete)', () => {
      const makeFeedback = (feedbackId: string, extra: Record<string, unknown> = {}) => ({
        feedbackId,
        timestamp: new Date('2026-01-01T00:00:00Z'),
        traceId: `trace-${feedbackId}`,
        spanId: null,
        feedbackSource: 'user' as const,
        feedbackType: 'rating',
        value: 4,
        comment: 'PHI-bearing comment',
        experimentId: null,
        feedbackUserId: null,
        sourceId: null,
        metadata: null,
        ...extra,
      });

      it('deletes feedback by id and aggregates no longer include it', async () => {
        await storage.batchCreateFeedback({
          feedbacks: [makeFeedback('fb-del-1'), makeFeedback('fb-del-2'), makeFeedback('fb-del-3')],
        });

        await storage.deleteFeedback({ feedbackIds: ['fb-del-1', 'fb-del-2'] });

        const result = await waitFor(
          () => storage.listFeedback({}),
          value => value.feedback.length === 1,
        );
        expect(result.feedback).toHaveLength(1);
        expect(result.feedback[0]!.feedbackId).toBe('fb-del-3');

        const aggregate = await storage.getFeedbackAggregate({ feedbackType: 'rating', aggregation: 'count' });
        expect(aggregate.value).toBe(1);
      });

      it('is a no-op for an empty id list and for missing ids', async () => {
        await storage.createFeedback({ feedback: makeFeedback('fb-del-keep') });

        await storage.deleteFeedback({ feedbackIds: [] });
        await storage.deleteFeedback({ feedbackIds: ['fb-del-missing'] });

        const result = await storage.listFeedback({});
        expect(result.feedback).toHaveLength(1);
      });

      it('honors tenant scope when deleting feedback', async () => {
        await storage.batchCreateFeedback({
          feedbacks: [
            makeFeedback('fb-del-org-a', { organizationId: 'org-a', resourceId: 'res-a' }),
            makeFeedback('fb-del-resource-b', { organizationId: 'org-a', resourceId: 'res-b' }),
            makeFeedback('fb-del-org-b', { organizationId: 'org-b', resourceId: 'res-b' }),
            makeFeedback('fb-del-org-only', { organizationId: 'org-a', resourceId: 'res-c' }),
            makeFeedback('fb-del-resource-only', { organizationId: 'org-c', resourceId: 'res-a' }),
          ],
        });

        // Mismatched tenant scope must not delete another tenant's rows.
        await storage.deleteFeedback({ feedbackIds: ['fb-del-org-a'], organizationId: 'org-b' });
        expect((await storage.listFeedback({})).feedback).toHaveLength(5);

        await storage.deleteFeedback({
          feedbackIds: ['fb-del-org-a'],
          organizationId: 'org-a',
          resourceId: 'res-b',
        });
        expect((await storage.listFeedback({})).feedback).toHaveLength(5);

        await storage.deleteFeedback({ feedbackIds: ['fb-del-resource-only'], resourceId: 'res-b' });
        expect((await storage.listFeedback({})).feedback.map(feedback => feedback.feedbackId).sort()).toEqual([
          'fb-del-org-a',
          'fb-del-org-b',
          'fb-del-org-only',
          'fb-del-resource-b',
          'fb-del-resource-only',
        ]);

        await storage.deleteFeedback({ feedbackIds: ['fb-del-org-only'], organizationId: 'org-a' });
        const afterOrganizationDelete = await waitFor(
          () => storage.listFeedback({}),
          value => value.feedback.length === 4,
        );
        expect(afterOrganizationDelete.feedback.map(feedback => feedback.feedbackId).sort()).toEqual([
          'fb-del-org-a',
          'fb-del-org-b',
          'fb-del-resource-b',
          'fb-del-resource-only',
        ]);

        await storage.deleteFeedback({ feedbackIds: ['fb-del-resource-only'], resourceId: 'res-a' });
        const afterResourceDelete = await waitFor(
          () => storage.listFeedback({}),
          value => value.feedback.length === 3,
        );
        expect(afterResourceDelete.feedback.map(feedback => feedback.feedbackId).sort()).toEqual([
          'fb-del-org-a',
          'fb-del-org-b',
          'fb-del-resource-b',
        ]);

        await storage.deleteFeedback({ feedbackIds: ['fb-del-org-a'], organizationId: 'org-a', resourceId: 'res-a' });
        const result = await waitFor(
          () => storage.listFeedback({}),
          value => value.feedback.length === 2,
        );
        expect(result.feedback.map(feedback => feedback.feedbackId).sort()).toEqual([
          'fb-del-org-b',
          'fb-del-resource-b',
        ]);
      });
    });

    describe('retry idempotency', () => {
      it('re-inserting the same logId does not throw or duplicate', async () => {
        const log = {
          logId: 'log-retry-1',
          timestamp: new Date('2026-01-01T00:00:00Z'),
          level: 'info' as const,
          message: 'retry-test',
          data: null,
          traceId: 'trace-retry-log',
          spanId: 'span-1',
          tags: null,
          metadata: null,
        };
        await storage.batchCreateLogs({ logs: [log] });
        await storage.batchCreateLogs({ logs: [log] });
        if (flushPendingMerges) await flushPendingMerges(storage);
        const result = await storage.listLogs({ filters: { traceId: 'trace-retry-log' } });
        expect(result.logs).toHaveLength(1);
        expect(result.logs[0]!.logId).toBe('log-retry-1');
      });

      it('re-inserting the same metricId does not throw or duplicate', async () => {
        const metric = {
          metricId: 'metric-retry-1',
          timestamp: new Date('2026-01-01T00:00:00Z'),
          name: 'mastra_agent_duration_ms',
          value: 100,
          labels: {},
          tags: null,
        };
        await storage.batchCreateMetrics({ metrics: [metric] });
        await storage.batchCreateMetrics({ metrics: [metric] });
        if (flushPendingMerges) await flushPendingMerges(storage);
        const result = await storage.listMetrics({ filters: { name: ['mastra_agent_duration_ms'] } });
        expect(result.metrics).toHaveLength(1);
        expect(result.metrics[0]!.metricId).toBe('metric-retry-1');
      });

      it('re-inserting the same scoreId does not throw or duplicate', async () => {
        const score = {
          scoreId: 'score-retry-1',
          timestamp: new Date('2026-01-01T00:00:00Z'),
          traceId: 'trace-retry-score',
          spanId: null,
          scorerId: 'scorer-1',
          score: 0.9,
          reason: null,
          experimentId: null,
          metadata: null,
        };
        await storage.createScore({ score });
        await storage.createScore({ score });
        if (flushPendingMerges) await flushPendingMerges(storage);
        const result = await storage.listScores({ filters: { traceId: 'trace-retry-score' } });
        expect(result.scores).toHaveLength(1);
        expect(result.scores[0]!.scoreId).toBe('score-retry-1');
      });

      it.each(['single', 'batch'])('keeps span user separate from feedback author in %s writes', async method => {
        for (const feedbackUserId of ['reviewer', null]) {
          const feedback = {
            feedbackId: `identity-${feedbackUserId}`,
            traceId: 'identity-trace',
            timestamp: new Date('2026-01-01T00:00:00Z'),
            feedbackType: 'thumbs',
            value: 1,
            userId: 'span-user',
            feedbackUserId,
            metadata: { userId: 'metadata-user' },
          };
          if (method === 'single') await storage.createFeedback({ feedback });
          else await storage.batchCreateFeedback({ feedbacks: [feedback] });
        }
        const { feedback } = await storage.listFeedback({ filters: { traceId: 'identity-trace' } });
        expect(feedback).toHaveLength(2);
        expect(feedback).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              feedbackId: 'identity-reviewer',
              userId: 'span-user',
              feedbackUserId: 'reviewer',
            }),
            expect.objectContaining({ feedbackId: 'identity-null', userId: 'span-user', feedbackUserId: null }),
          ]),
        );
      });

      it('re-inserting the same feedbackId does not throw or duplicate', async () => {
        const feedback = {
          feedbackId: 'feedback-retry-1',
          timestamp: new Date('2026-01-01T00:00:00Z'),
          traceId: 'trace-retry-feedback',
          spanId: null,
          feedbackType: 'rating',
          feedbackSource: 'user',
          value: 5,
          comment: null,
          experimentId: null,
          feedbackUserId: null,
          sourceId: null,
          metadata: null,
        };
        await storage.createFeedback({ feedback });
        await storage.createFeedback({ feedback });
        if (flushPendingMerges) await flushPendingMerges(storage);
        const result = await storage.listFeedback({ filters: { traceId: 'trace-retry-feedback' } });
        expect(result.feedback).toHaveLength(1);
        expect(result.feedback[0]!.feedbackId).toBe('feedback-retry-1');
      });
    });

    // ========================================================================
    // Scores — OLAP expansions
    // ========================================================================

    describe('scores OLAP (expansions)', () => {
      beforeEach(async () => {
        await storage.batchCreateScores({
          scores: [
            {
              scoreId: 'score-olap-1',
              timestamp: new Date('2026-01-01T00:00:00Z'),
              traceId: 'olap-s-1',
              spanId: null,
              scorerId: 'quality',
              score: 0.8,
              reason: null,
              experimentId: null,
              scoreSource: 'automated',
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
              environment: 'production',
              metadata: null,
            },
            {
              scoreId: 'score-olap-2',
              timestamp: new Date('2026-01-01T00:00:05Z'),
              traceId: 'olap-s-2',
              spanId: null,
              scorerId: 'quality',
              score: 0.6,
              reason: null,
              experimentId: null,
              scoreSource: 'automated',
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
              environment: 'production',
              metadata: null,
            },
            {
              scoreId: 'score-olap-3',
              timestamp: new Date('2026-01-01T00:00:10Z'),
              traceId: 'olap-s-3',
              spanId: null,
              scorerId: 'quality',
              score: 0.9,
              reason: null,
              experimentId: null,
              scoreSource: 'automated',
              entityType: EntityType.AGENT,
              entityName: 'codeAgent',
              environment: 'staging',
              metadata: null,
            },
            {
              scoreId: 'score-olap-4',
              timestamp: new Date('2026-01-01T01:00:00Z'),
              traceId: 'olap-s-4',
              spanId: null,
              scorerId: 'factuality',
              score: 0.5,
              reason: null,
              experimentId: null,
              scoreSource: 'manual',
              metadata: null,
            },
          ],
        });
      });

      it('getScoreAggregate returns avg', async () => {
        const result = await storage.getScoreAggregate({
          scorerId: 'quality',
          aggregation: 'avg',
        });
        expect(result.value).toBeCloseTo(0.7667, 2);
      });

      it('getScoreAggregate returns sum', async () => {
        const result = await storage.getScoreAggregate({
          scorerId: 'quality',
          aggregation: 'sum',
        });
        expect(result.value).toBeCloseTo(2.3);
      });

      it('getScoreAggregate returns count', async () => {
        const result = await storage.getScoreAggregate({
          scorerId: 'quality',
          aggregation: 'count',
        });
        expect(result.value).toBe(3);
      });

      it('getScoreAggregate filters by scoreSource', async () => {
        const result = await storage.getScoreAggregate({
          scorerId: 'quality',
          scoreSource: 'automated',
          aggregation: 'count',
        });
        expect(result.value).toBe(3);

        const manualResult = await storage.getScoreAggregate({
          scorerId: 'factuality',
          scoreSource: 'manual',
          aggregation: 'count',
        });
        expect(manualResult.value).toBe(1);
      });

      it('getScoreAggregate supports signal filters', async () => {
        const result = await storage.getScoreAggregate({
          scorerId: 'quality',
          aggregation: 'count',
          filters: { environment: 'production' },
        });
        expect(result.value).toBe(2);
      });

      it('getScoreBreakdown groups by entityName', async () => {
        const result = await storage.getScoreBreakdown({
          scorerId: 'quality',
          groupBy: ['entityName'],
          aggregation: 'avg',
        });
        expect(result.groups).toHaveLength(2);
        const weather = result.groups.find(g => g.dimensions.entityName === 'weatherAgent');
        const code = result.groups.find(g => g.dimensions.entityName === 'codeAgent');
        expect(weather).toBeDefined();
        expect(weather!.value).toBeCloseTo(0.7);
        expect(code).toBeDefined();
        expect(code!.value).toBeCloseTo(0.9);
      });

      it('getScoreTimeSeries returns bucketed data', async () => {
        const result = await storage.getScoreTimeSeries({
          scorerId: 'quality',
          interval: '1h',
          aggregation: 'avg',
        });
        expect(result.series.length).toBeGreaterThanOrEqual(1);
        expect(result.series[0]!.points.length).toBeGreaterThanOrEqual(1);
      });

      it('getScoreTimeSeries with groupBy returns multi-series', async () => {
        const result = await storage.getScoreTimeSeries({
          scorerId: 'quality',
          interval: '1h',
          aggregation: 'avg',
          groupBy: ['entityName'],
        });
        expect(result.series.length).toBeGreaterThanOrEqual(2);
      });

      it('getScorePercentiles returns percentile series', async () => {
        const result = await storage.getScorePercentiles({
          scorerId: 'quality',
          percentiles: [0.5, 0.99],
          interval: '1h',
        });
        expect(result.series).toHaveLength(2);
        const p50 = result.series.find(s => s.percentile === 0.5);
        expect(p50).toBeDefined();
        expect(p50!.points.length).toBeGreaterThanOrEqual(1);
      });

      it('supports nullable traceId for scores at the storage boundary', async () => {
        await storage.createScore({
          score: {
            scoreId: 'score-nullable-trace',
            timestamp: new Date(),
            traceId: null,
            spanId: null,
            scorerId: 'quality-null',
            score: 0.9,
            reason: null,
            experimentId: null,
            scoreSource: 'automated',
            metadata: null,
          } as any,
        });

        const result = await storage.listScores({ filters: { scorerId: 'quality-null' } });
        expect(result.scores).toHaveLength(1);
        expect(result.scores[0]!.traceId).toBeNull();
        expect(result.scores[0]!.scoreSource).toBe('automated');
      });
    });

    // ========================================================================
    // Feedback — OLAP expansions
    // ========================================================================

    describe('feedback OLAP (expansions)', () => {
      beforeEach(async () => {
        await storage.batchCreateFeedback({
          feedbacks: [
            {
              feedbackId: 'feedback-olap-1',
              timestamp: new Date('2026-01-01T00:00:00Z'),
              traceId: 'olap-f-1',
              spanId: null,
              feedbackType: 'thumbs',
              feedbackSource: 'user',
              value: 1,
              comment: null,
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
              environment: 'production',
              metadata: null,
            },
            {
              feedbackId: 'feedback-olap-2',
              timestamp: new Date('2026-01-01T00:00:05Z'),
              traceId: 'olap-f-2',
              spanId: null,
              feedbackType: 'thumbs',
              feedbackSource: 'user',
              value: 0,
              comment: null,
              entityType: EntityType.AGENT,
              entityName: 'weatherAgent',
              environment: 'production',
              metadata: null,
            },
            {
              feedbackId: 'feedback-olap-3',
              timestamp: new Date('2026-01-01T00:00:10Z'),
              traceId: 'olap-f-3',
              spanId: null,
              feedbackType: 'thumbs',
              feedbackSource: 'user',
              value: 1,
              comment: null,
              entityType: EntityType.AGENT,
              entityName: 'codeAgent',
              environment: 'staging',
              metadata: null,
            },
            {
              feedbackId: 'feedback-olap-4',
              timestamp: new Date('2026-01-01T01:00:00Z'),
              traceId: 'olap-f-4',
              spanId: null,
              feedbackType: 'rating',
              feedbackSource: 'reviewer',
              value: 4,
              comment: null,
              metadata: null,
            },
            {
              feedbackId: 'feedback-olap-5',
              timestamp: new Date('2026-01-01T01:00:05Z'),
              traceId: 'olap-f-5',
              spanId: null,
              feedbackType: 'flag',
              feedbackSource: 'system',
              value: 'needs-review',
              comment: null,
              metadata: null,
            },
          ],
        });
      });

      it('getFeedbackAggregate returns sum of numeric values', async () => {
        const result = await storage.getFeedbackAggregate({
          feedbackType: 'thumbs',
          aggregation: 'sum',
        });
        expect(result.value).toBe(2);
      });

      it('getFeedbackAggregate returns count', async () => {
        const result = await storage.getFeedbackAggregate({
          feedbackType: 'thumbs',
          aggregation: 'count',
        });
        expect(result.value).toBe(3);
      });

      it('getFeedbackAggregate returns avg', async () => {
        const result = await storage.getFeedbackAggregate({
          feedbackType: 'thumbs',
          aggregation: 'avg',
        });
        expect(result.value).toBeCloseTo(0.6667, 2);
      });

      it('getFeedbackAggregate filters by feedbackSource', async () => {
        const result = await storage.getFeedbackAggregate({
          feedbackType: 'rating',
          feedbackSource: 'reviewer',
          aggregation: 'count',
        });
        expect(result.value).toBe(1);
      });

      it('getFeedbackAggregate supports signal filters', async () => {
        const result = await storage.getFeedbackAggregate({
          feedbackType: 'thumbs',
          aggregation: 'count',
          filters: { environment: 'production' },
        });
        expect(result.value).toBe(2);
      });

      it('getFeedbackBreakdown groups by entityName', async () => {
        const result = await storage.getFeedbackBreakdown({
          feedbackType: 'thumbs',
          groupBy: ['entityName'],
          aggregation: 'avg',
        });
        expect(result.groups.length).toBeGreaterThanOrEqual(2);
        const weather = result.groups.find(g => g.dimensions.entityName === 'weatherAgent');
        const code = result.groups.find(g => g.dimensions.entityName === 'codeAgent');
        expect(weather).toBeDefined();
        expect(weather!.value).toBeCloseTo(0.5);
        expect(code).toBeDefined();
        expect(code!.value).toBeCloseTo(1.0);
      });

      it('getFeedbackTimeSeries returns bucketed data', async () => {
        const result = await storage.getFeedbackTimeSeries({
          feedbackType: 'thumbs',
          interval: '1h',
          aggregation: 'sum',
        });
        expect(result.series.length).toBeGreaterThanOrEqual(1);
        expect(result.series[0]!.points.length).toBeGreaterThanOrEqual(1);
      });

      it('getFeedbackTimeSeries with groupBy returns multi-series', async () => {
        const result = await storage.getFeedbackTimeSeries({
          feedbackType: 'thumbs',
          interval: '1h',
          aggregation: 'avg',
          groupBy: ['entityName'],
        });
        expect(result.series.length).toBeGreaterThanOrEqual(2);
      });

      it('getFeedbackPercentiles returns percentile series', async () => {
        const result = await storage.getFeedbackPercentiles({
          feedbackType: 'thumbs',
          percentiles: [0.5, 0.99],
          interval: '1h',
        });
        expect(result.series).toHaveLength(2);
        const p50 = result.series.find(s => s.percentile === 0.5);
        expect(p50).toBeDefined();
        expect(p50!.points.length).toBeGreaterThanOrEqual(1);
      });

      it('supports nullable traceId for feedback at the storage boundary', async () => {
        await storage.createFeedback({
          feedback: {
            feedbackId: 'feedback-nullable-trace',
            timestamp: new Date(),
            traceId: null,
            spanId: null,
            feedbackSource: 'manual',
            feedbackType: 'nullable-rating',
            value: 5,
            comment: null,
            experimentId: null,
            feedbackUserId: null,
            sourceId: null,
            metadata: null,
          } as any,
        });

        const result = await storage.listFeedback({ filters: { feedbackType: 'nullable-rating' } });
        expect(result.feedback).toHaveLength(1);
        expect(result.feedback[0]!.traceId).toBeNull();
        expect(result.feedback[0]!.feedbackSource).toBe('manual');
      });
    });
  });
}

export { EntityType, SpanType, VNEXT_BASE_DATE, makeSpan };

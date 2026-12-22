import {
  evaluateTraceQuery,
  normalizeTraceQueryResponse,
  TRACE_QUERY_CONFORMANCE_CASES,
  TRACE_QUERY_FIXTURE_DATA,
} from '@internal/storage-test-utils';
import { Mastra } from '@mastra/core';
import { coreFeatures } from '@mastra/core/features';
import {
  InMemoryStore,
  encodeTraceQueryCursor,
  encodeTraceQueryDeltaCursor,
  TraceQueryCursorError,
  getTraceAggregateDimensionDescriptors,
  getTraceAggregateMeasureDescriptors,
  getTraceQueryFieldsArgsSchema,
  getTraceQueryFieldsResponseSchema,
  getTraceQueryValuesArgsSchema,
  TraceQueryUnsupportedError,
  TraceQueryExecutionError,
  TraceQueryResourceLimitError,
  parseTraceQueryRequest,
  planTraceQuery,
  traceQueryRequestSchema,
} from '@mastra/core/storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod/v4';

import { MASTRA_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import { generateOpenAPIDocument } from '../server-adapter/openapi-utils';
import { GET_TRACE_QUERY_FIELDS, GET_TRACE_QUERY_VALUES, QUERY_TRACES } from './observability-new-endpoints';
import { createTestServerContext } from './test-utils';

const TIME_RANGE = { from: '2026-08-01T00:00:00Z', to: '2026-09-01T00:00:00Z' };

function createHarness(features: string[] = ['trace-query', 'trace-query-tenant-scope']) {
  const observabilityStore = {
    getFeatures: vi.fn(() => features),
    queryTraces: vi.fn().mockResolvedValue({ traces: [], page: { next: null } }),
    getTraceQueryObservedFields: vi.fn().mockResolvedValue({ observedFields: [], observedFieldsTruncated: false }),
    getTraceQueryValues: vi.fn().mockResolvedValue({ values: [], valuesTruncated: false }),
  };
  const getStore = vi.fn().mockResolvedValue(observabilityStore);
  const mastra = {
    getStorage: vi.fn(() => ({ getStore })),
  } as unknown as Mastra;
  return { observabilityStore, getStore, mastra };
}

function params(mastra: Mastra, request: unknown) {
  return {
    ...createTestServerContext({ mastra }),
    ...traceQueryRequestSchema.parse(request),
  };
}

async function captureHttpException(call: Promise<unknown>) {
  try {
    await call;
    throw new Error('Expected request to fail');
  } catch (error) {
    expect(error).toBeInstanceOf(HTTPException);
    return error as HTTPException;
  }
}

function getDeclaredErrorSchema(status: 400 | 409 | 413 | 422 | 501 | 504): z.ZodTypeAny {
  const schema = QUERY_TRACES.openapi?.responses[status]?.content?.['application/json']?.schema;
  if (!schema) throw new Error(`Missing OpenAPI error schema for ${status}`);
  return schema as z.ZodTypeAny;
}

function getDeclaredDiscoveryErrorSchema(status: 501): z.ZodTypeAny {
  const schema = GET_TRACE_QUERY_FIELDS.openapi?.responses[status]?.content?.['application/json']?.schema;
  if (!schema) throw new Error(`Missing OpenAPI discovery error schema for ${status}`);
  return schema as z.ZodTypeAny;
}

const TIMING_FIELDS = [
  {
    field: 'timeToFirstChunkMs',
    name: 'Time to first chunk',
    feature: 'trace-query-time-to-first-chunk',
    sortFeature: 'trace-query-time-to-first-chunk-sort',
  },
  {
    field: 'timeToFirstTokenMs',
    name: 'Time to first token',
    feature: 'trace-query-time-to-first-token',
    sortFeature: 'trace-query-time-to-first-token-sort',
  },
] as const;
/** The storage features of every other timing field, so a test proves each field is gated on its own. */
const otherTimingFeatures = (field: string, key: 'feature' | 'sortFeature') =>
  TIMING_FIELDS.filter(timing => timing.field !== field).map(timing => timing[key]);

describe('QUERY_TRACES', () => {
  it('rejects aggregated roots rather than silently using an OSS reader', async () => {
    const mastra = new Mastra({ storage: new InMemoryStore() });
    const error = await captureHttpException(
      QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, rootSource: 'aggregated' })),
    );
    expect(error.status).toBe(501);
    await expect(error.getResponse().json()).resolves.toEqual({
      code: 'TRACE_QUERY_UNSUPPORTED',
      message: 'Aggregated trace roots are not supported by this server',
    });
  });

  beforeEach(() => vi.clearAllMocks());

  it('passes delta plans and preserves the numbered handoff across the same authorization scope', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'delta-polling']);
    observabilityStore.queryTraces.mockImplementation(async plan => ({
      traces: [],
      ...(plan.paginationMode === 'page'
        ? { pagination: { total: 0, page: plan.page, perPage: plan.perPage, hasMore: false } }
        : { delta: { limit: 5, hasMore: false } }),
      deltaCursor: encodeTraceQueryDeltaCursor(plan, 'pg', '100:0'),
    }));
    const first = params(mastra, { timeRange: TIME_RANGE, pagination: {} });
    first.requestContext.set(MASTRA_USER_KEY, { id: 'alice', token: 'first' });
    const page = await QUERY_TRACES.handler(first);
    if (!('deltaCursor' in page)) throw new Error('Expected cursor');
    const next = params(mastra, { timeRange: TIME_RANGE, mode: 'delta', after: page.deltaCursor, limit: 5 });
    next.requestContext.set(MASTRA_USER_KEY, { id: 'alice', token: 'rotated' });
    await QUERY_TRACES.handler(next);
    expect(observabilityStore.queryTraces).toHaveBeenLastCalledWith(
      expect.objectContaining({ paginationMode: 'delta', limit: 5 }),
    );
    next.requestContext.set('organizationId', 'other-tenant');
    expect((await captureHttpException(QUERY_TRACES.handler(next))).status).toBe(409);
    next.requestContext.delete('organizationId');
    next.requestContext.set(MASTRA_USER_KEY, { id: 'bob' });
    const error = await captureHttpException(QUERY_TRACES.handler(next));
    expect(error.status).toBe(409);
    expect(observabilityStore.queryTraces).toHaveBeenCalledTimes(2);
  });

  it('rejects unsupported delta and maps adapter watermark errors', async () => {
    const unsupported = createHarness();
    expect(
      (
        await captureHttpException(
          QUERY_TRACES.handler(params(unsupported.mastra, { timeRange: TIME_RANGE, mode: 'delta' })),
        )
      ).status,
    ).toBe(501);
    const { mastra, observabilityStore } = createHarness(['trace-query', 'delta-polling']);
    for (const [code, status] of [
      ['TRACE_QUERY_CURSOR_MALFORMED', 400],
      ['TRACE_QUERY_CURSOR_CONFLICT', 409],
    ] as const) {
      observabilityStore.queryTraces.mockRejectedValueOnce(new TraceQueryCursorError(code));
      expect(
        (await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, mode: 'delta' }))))
          .status,
      ).toBe(status);
    }
  });

  it('plans the complete request before using the request-available store', async () => {
    const { mastra, observabilityStore, getStore } = createHarness();
    observabilityStore.queryTraces.mockResolvedValue({
      traces: [
        {
          traceId: 'trace-a',
          rootSpanId: 'root-a',
          name: 'Agent run',
          entityId: null,
          parentSpanId: null,
          createdAt: '2026-08-20T10:00:00.000Z',
          metadata: null,
          inputPreview: null,
          outputPreview: null,
          errorPreview: null,
          threadId: 'thread-1',
          resourceId: 'resource-1',
          startedAt: '2026-08-20T10:00:00.000Z',
          endedAt: '2026-08-20T10:00:01.000Z',
          entityName: 'agent',
          entityType: 'agent',
          environment: 'production',
          status: 'success',
        },
      ],
      page: { next: null },
    });

    const response = await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: { op: 'eq', left: { path: 'resourceId' }, right: { literal: 'resource-1' } },
      }),
    );

    expect(response).toMatchObject({ traces: [{ traceId: 'trace-a' }] });
    if (!('traces' in response)) throw new Error('Expected trace results');
    expect(Object.keys(response.traces[0]!)).toHaveLength(18);
    expect(response.traces[0]).not.toHaveProperty('scores');
    expect(getStore).toHaveBeenCalledWith('observability');
    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'traces', limit: 100, binding: expect.any(String) }),
    );
  });

  it('passes list-compatible pagination plans and responses through unchanged', async () => {
    const { mastra, observabilityStore } = createHarness();
    observabilityStore.queryTraces.mockResolvedValue({
      traces: [],
      pagination: { total: 21, page: 1, perPage: 10, hasMore: true },
    });

    const response = await QUERY_TRACES.handler(
      params(mastra, { timeRange: TIME_RANGE, pagination: { page: 1, perPage: 10 } }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'traces', paginationMode: 'page', page: 1, perPage: 10 }),
    );
    expect(response).toEqual({ traces: [], pagination: { total: 21, page: 1, perPage: 10, hasMore: true } });
    expect(response).not.toHaveProperty('page');
  });

  it('rejects mixed and grouped compatibility pagination in the request schema', () => {
    const { mastra, observabilityStore, getStore } = createHarness();
    const requests = [
      { timeRange: TIME_RANGE, page: { limit: 10 }, pagination: { page: 0, perPage: 10 } },
      { timeRange: TIME_RANGE, group: { by: ['threadId'] }, pagination: { page: 0, perPage: 10 } },
    ];

    for (const request of requests) {
      expect(() => params(mastra, request)).toThrow();
    }
    expect(getStore).not.toHaveBeenCalled();
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it('passes richer span predicates through without adding matching evidence', async () => {
    const { mastra, observabilityStore } = createHarness();
    const response = await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: {
          spans: {
            some: {
              op: 'and',
              args: [
                { op: 'eq', left: { path: 'name' }, right: { literal: 'medication_lookup' } },
                { op: 'eq', left: { path: 'model' }, right: { literal: 'claude-sonnet-4-6' } },
                { op: 'eq', left: { path: 'provider' }, right: { literal: 'anthropic' } },
                { op: 'gt', left: { path: 'durationMs' }, right: { literal: 5000 } },
                { op: 'exists', path: 'error' },
              ],
            },
          },
        },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: 'relation',
          collection: 'spans',
          quantifier: 'some',
          predicate: expect.objectContaining({ type: 'boolean', operator: 'and' }),
        }),
      }),
    );
    expect(response).toEqual({ traces: [], page: { next: null } });
    expect(response).not.toHaveProperty('spans');
    expect(response).not.toHaveProperty('matches');
  });

  it('passes feedback predicates through without adding matching evidence', async () => {
    const { mastra, observabilityStore } = createHarness();
    const response = await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: {
          feedback: {
            some: {
              op: 'and',
              args: [
                { op: 'eq', left: { path: 'feedbackType' }, right: { literal: 'rating' } },
                { op: 'lt', left: { path: 'value' }, right: { literal: 0 } },
              ],
            },
          },
        },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          type: 'relation',
          collection: 'feedback',
          quantifier: 'some',
          predicate: expect.objectContaining({ type: 'boolean', operator: 'and' }),
        }),
      }),
    );
    expect(response).toEqual({ traces: [], page: { next: null } });
    expect(response).not.toHaveProperty('feedback');
    expect(response).not.toHaveProperty('matches');
  });

  it('rejects invalid feedback value types before touching storage', async () => {
    const { mastra, observabilityStore, getStore } = createHarness();
    const cases = [
      {
        predicate: { op: 'in', value: { path: 'value' }, set: [3, 'sensitive-3'] },
        issue: { code: 'invalid_literal', path: ['where', 'feedback', 'some', 'set'] },
      },
      {
        predicate: { op: 'lt', left: { path: 'value' }, right: { literal: 'sensitive-3' } },
        issue: { code: 'invalid_literal', path: ['where', 'feedback', 'some', 'right', 'literal'] },
      },
    ];

    for (const testCase of cases) {
      const error = await captureHttpException(
        QUERY_TRACES.handler(
          params(mastra, {
            timeRange: TIME_RANGE,
            where: { feedback: { some: testCase.predicate } },
          }),
        ),
      );
      expect(error.status).toBe(422);
      const body = await error.getResponse().json();
      expect(body).toMatchObject({ code: 'TRACE_QUERY_INVALID' });
      expect(body.issues).toContainEqual(expect.objectContaining(testCase.issue));
      expect(JSON.stringify(body)).not.toContain('sensitive');
    }

    expect(getStore).not.toHaveBeenCalled();
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it('preserves the shared canonical semantics and fixed response projections', async () => {
    const { mastra, observabilityStore } = createHarness([
      'trace-query',
      'trace-query-root-duration',
      'trace-query-tenant-scope',
      'trace-query-context-ids',
      'trace-query-context-fields',
      'trace-query-time-to-first-chunk',
      'trace-query-root-span-fields',
      'trace-query-root-entity-id',
    ]);
    observabilityStore.queryTraces.mockImplementation(plan => evaluateTraceQuery(TRACE_QUERY_FIXTURE_DATA, plan));

    for (const testCase of TRACE_QUERY_CONFORMANCE_CASES) {
      // The server resolves only `organizationId` from the request context; resource-level
      // scope is a storage-boundary concern covered by the shared store suite.
      if (testCase.scope?.resourceId !== undefined) continue;
      const context = createTestServerContext({ mastra });
      if (testCase.scope) context.requestContext.set('organizationId', testCase.scope.organizationId);
      const response = await QUERY_TRACES.handler({ ...context, ...traceQueryRequestSchema.parse(testCase.request) });
      expect(normalizeTraceQueryResponse(response), testCase.name).toEqual(testCase.expected);
    }
  });

  it('returns stable semantic issues without touching storage', async () => {
    const { mastra, observabilityStore, getStore } = createHarness();
    const error = await captureHttpException(
      QUERY_TRACES.handler(
        params(mastra, {
          timeRange: TIME_RANGE,
          where: { op: 'eq', left: { path: 'input' }, right: { literal: 'sensitive search' } },
        }),
      ),
    );

    expect(error.status).toBe(422);
    const body = getDeclaredErrorSchema(422).parse(await error.getResponse().json());
    expect(body).toMatchObject({
      code: 'TRACE_QUERY_INVALID',
      issues: [{ code: 'field_not_allowed', path: ['where', 'left', 'path'] }],
    });
    expect(JSON.stringify(body)).not.toContain('sensitive search');
    expect(getStore).not.toHaveBeenCalled();
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it('rejects invalid score operators and literals before touching storage', async () => {
    const { mastra, observabilityStore, getStore } = createHarness();
    const cases = [
      {
        predicate: { op: 'lt', left: { path: 'scoreSource' }, right: { literal: 'sensitive-source' } },
        issue: { code: 'operator_not_allowed', path: ['where', 'scores', 'some', 'op'] },
      },
      {
        predicate: { op: 'eq', left: { path: 'spanId' }, right: { literal: 'sensitive-span' } },
        issue: { code: 'operator_not_allowed', path: ['where', 'scores', 'some', 'op'] },
      },
      {
        predicate: { op: 'lt', left: { path: 'score' }, right: { literal: '0.6-sensitive' } },
        issue: { code: 'invalid_literal', path: ['where', 'scores', 'some', 'right', 'literal'] },
      },
      {
        predicate: { op: 'gte', left: { path: 'timestamp' }, right: { literal: 'sensitive-date' } },
        issue: { code: 'invalid_literal', path: ['where', 'scores', 'some', 'right', 'literal'] },
      },
    ];

    for (const testCase of cases) {
      const error = await captureHttpException(
        QUERY_TRACES.handler(
          params(mastra, {
            timeRange: TIME_RANGE,
            where: { scores: { some: testCase.predicate } },
          }),
        ),
      );
      expect(error.status).toBe(422);
      const body = await error.getResponse().json();
      expect(body).toMatchObject({ code: 'TRACE_QUERY_INVALID' });
      expect(body.issues).toContainEqual(expect.objectContaining(testCase.issue));
      expect(JSON.stringify(body)).not.toContain('sensitive');
    }

    expect(getStore).not.toHaveBeenCalled();
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it('rejects invalid richer span operators and literals before touching storage', async () => {
    const { mastra, observabilityStore, getStore } = createHarness();
    const cases = [
      {
        predicate: { op: 'lt', left: { path: 'model' }, right: { literal: 'sensitive-model' } },
        issue: { code: 'operator_not_allowed', path: ['where', 'spans', 'some', 'op'] },
      },
      {
        predicate: { op: 'eq', left: { path: 'error' }, right: { literal: 'sensitive-error' } },
        issue: { code: 'operator_not_allowed', path: ['where', 'spans', 'some', 'op'] },
      },
      {
        predicate: { op: 'gt', left: { path: 'durationMs' }, right: { literal: '5000-sensitive' } },
        issue: { code: 'invalid_literal', path: ['where', 'spans', 'some', 'right', 'literal'] },
      },
      {
        predicate: { op: 'gte', left: { path: 'startedAt' }, right: { literal: 'sensitive-date' } },
        issue: { code: 'invalid_literal', path: ['where', 'spans', 'some', 'right', 'literal'] },
      },
    ];

    for (const testCase of cases) {
      const error = await captureHttpException(
        QUERY_TRACES.handler(
          params(mastra, {
            timeRange: TIME_RANGE,
            where: { spans: { some: testCase.predicate } },
          }),
        ),
      );
      expect(error.status).toBe(422);
      const body = await error.getResponse().json();
      expect(body).toMatchObject({ code: 'TRACE_QUERY_INVALID' });
      expect(body.issues).toContainEqual(expect.objectContaining(testCase.issue));
      expect(JSON.stringify(body)).not.toContain('sensitive');
    }

    expect(getStore).not.toHaveBeenCalled();
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it('passes metadata keys through regardless of their names', async () => {
    const { mastra, observabilityStore } = createHarness();
    await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: { op: 'eq', left: { path: 'metadata.api-key' }, right: { literal: 'sensitive-value' } },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          type: 'comparison',
          field: 'metadata.api-key',
          operator: 'eq',
          value: 'sensitive-value',
        },
      }),
    );
  });

  it('distinguishes malformed cursors from changed-query conflicts', async () => {
    const malformedHarness = createHarness();
    const malformed = await captureHttpException(
      QUERY_TRACES.handler(params(malformedHarness.mastra, { timeRange: TIME_RANGE, page: { after: 'not-a-cursor' } })),
    );
    expect(malformed.status).toBe(400);
    expect(getDeclaredErrorSchema(400).parse(await malformed.getResponse().json())).toMatchObject({
      code: 'TRACE_QUERY_CURSOR_MALFORMED',
    });
    expect(malformedHarness.getStore).not.toHaveBeenCalled();

    const original = planTraceQuery(parseTraceQueryRequest({ timeRange: TIME_RANGE }));
    const after = encodeTraceQueryCursor(original, {
      result: 'traces',
      sortValue: '2026-08-20T10:00:00.000Z',
      traceId: 'trace-a',
    });
    const conflictHarness = createHarness();
    const conflict = await captureHttpException(
      QUERY_TRACES.handler(
        params(conflictHarness.mastra, {
          timeRange: TIME_RANGE,
          where: { op: 'eq', left: { path: 'threadId' }, right: { literal: 'thread-1' } },
          page: { after },
        }),
      ),
    );
    expect(conflict.status).toBe(409);
    expect(getDeclaredErrorSchema(409).parse(await conflict.getResponse().json())).toMatchObject({
      code: 'TRACE_QUERY_CURSOR_CONFLICT',
    });
    expect(conflictHarness.getStore).not.toHaveBeenCalled();
  });

  it('applies the trusted tenant scope from the request context and binds it into cursors', async () => {
    const { mastra, observabilityStore } = createHarness([
      'trace-query',
      'trace-query-discovery',
      'trace-query-tenant-scope',
    ]);
    const scoped = (organizationId: string | undefined, request: unknown) => {
      const context = createTestServerContext({ mastra });
      if (organizationId) context.requestContext.set('organizationId', organizationId);
      return { ...context, ...traceQueryRequestSchema.parse(request) };
    };

    await QUERY_TRACES.handler(scoped('org-a', { timeRange: TIME_RANGE }));
    expect(observabilityStore.queryTraces).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: { organizationId: 'org-a' } }),
    );

    await QUERY_TRACES.handler(scoped(undefined, { timeRange: TIME_RANGE }));
    expect(observabilityStore.queryTraces.mock.calls.at(-1)?.[0]?.scope).toBeUndefined();

    const fieldsContext = createTestServerContext({ mastra });
    fieldsContext.requestContext.set('organizationId', 'org-a');
    await GET_TRACE_QUERY_FIELDS.handler({
      ...fieldsContext,
      ...getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' }),
    });
    expect(observabilityStore.getTraceQueryObservedFields).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: { organizationId: 'org-a' } }),
    );
    await GET_TRACE_QUERY_VALUES.handler({
      ...fieldsContext,
      ...getTraceQueryValuesArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace', path: 'environment' }),
    });
    expect(observabilityStore.getTraceQueryValues).toHaveBeenLastCalledWith(
      expect.objectContaining({ scope: { organizationId: 'org-a' } }),
    );

    const orgAPlan = planTraceQuery(parseTraceQueryRequest({ timeRange: TIME_RANGE }), {
      scope: { organizationId: 'org-a' },
    });
    const after = encodeTraceQueryCursor(orgAPlan, {
      result: 'traces',
      sortValue: '2026-08-20T10:00:00.000Z',
      traceId: 'trace-a',
    });
    await QUERY_TRACES.handler(scoped('org-a', { timeRange: TIME_RANGE, page: { after } }));
    expect(observabilityStore.queryTraces).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scope: { organizationId: 'org-a' },
        cursor: { sortValue: '2026-08-20T10:00:00.000Z', traceId: 'trace-a' },
      }),
    );

    const conflictHarness = createHarness();
    const conflictContext = createTestServerContext({ mastra: conflictHarness.mastra });
    conflictContext.requestContext.set('organizationId', 'org-b');
    const conflict = await captureHttpException(
      QUERY_TRACES.handler({
        ...conflictContext,
        ...traceQueryRequestSchema.parse({ timeRange: TIME_RANGE, page: { after } }),
      }),
    );
    expect(conflict.status).toBe(409);
    expect(getDeclaredErrorSchema(409).parse(await conflict.getResponse().json())).toMatchObject({
      code: 'TRACE_QUERY_CURSOR_CONFLICT',
    });
    expect(conflictHarness.getStore).not.toHaveBeenCalled();
  });

  it('rejects scoped requests that the store or core cannot enforce, and leaves unscoped ones alone', async () => {
    const legacyStore = createHarness(['trace-query']);
    const scoped = createTestServerContext({ mastra: legacyStore.mastra });
    scoped.requestContext.set('organizationId', 'org-a');
    const storeError = await captureHttpException(
      QUERY_TRACES.handler({ ...scoped, ...traceQueryRequestSchema.parse({ timeRange: TIME_RANGE }) }),
    );
    expect(storeError.status).toBe(501);
    expect(getDeclaredErrorSchema(501).parse(await storeError.getResponse().json())).toMatchObject({
      code: 'TRACE_QUERY_UNSUPPORTED',
    });
    expect(legacyStore.observabilityStore.queryTraces).not.toHaveBeenCalled();

    await QUERY_TRACES.handler(params(legacyStore.mastra, { timeRange: TIME_RANGE }));
    expect(legacyStore.observabilityStore.queryTraces).toHaveBeenCalledTimes(1);

    coreFeatures.delete('observability-trace-query-tenant-scope');
    try {
      const legacyCore = createHarness(['trace-query', 'trace-query-discovery', 'trace-query-tenant-scope']);
      const context = createTestServerContext({ mastra: legacyCore.mastra });
      context.requestContext.set('organizationId', 'org-a');

      const coreError = await captureHttpException(
        QUERY_TRACES.handler({ ...context, ...traceQueryRequestSchema.parse({ timeRange: TIME_RANGE }) }),
      );
      expect(coreError.status).toBe(501);
      expect(getDeclaredErrorSchema(501).parse(await coreError.getResponse().json())).toMatchObject({
        code: 'TRACE_QUERY_UNSUPPORTED',
      });

      // Each discovery route must answer with its own declared code so Studio's
      // discovery fallback recognizes it instead of surfacing an unexpected error.
      const fieldsError = await captureHttpException(
        GET_TRACE_QUERY_FIELDS.handler({
          ...context,
          ...getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' }),
        }),
      );
      expect(fieldsError.status).toBe(501);
      expect(getDeclaredDiscoveryErrorSchema(501).parse(await fieldsError.getResponse().json())).toMatchObject({
        code: 'TRACE_QUERY_DISCOVERY_UNSUPPORTED',
      });

      const valuesError = await captureHttpException(
        GET_TRACE_QUERY_VALUES.handler({
          ...context,
          ...getTraceQueryValuesArgsSchema.parse({
            timeRange: TIME_RANGE,
            predicateScope: 'trace',
            path: 'environment',
          }),
        }),
      );
      expect(valuesError.status).toBe(501);
      expect(getDeclaredDiscoveryErrorSchema(501).parse(await valuesError.getResponse().json())).toMatchObject({
        code: 'TRACE_QUERY_DISCOVERY_UNSUPPORTED',
      });

      expect(legacyCore.getStore).not.toHaveBeenCalled();
    } finally {
      coreFeatures.add('observability-trace-query-tenant-scope');
    }
  });

  it('returns a structured 504 without exposing database errors', async () => {
    const { mastra, observabilityStore } = createHarness();
    observabilityStore.queryTraces.mockRejectedValue(new TraceQueryExecutionError());

    const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE })));

    expect(error.status).toBe(504);
    expect(getDeclaredErrorSchema(504).parse(await error.getResponse().json())).toEqual({
      code: 'TRACE_QUERY_EXECUTION_TIMEOUT',
      message: 'The query exceeded its execution timeout',
    });
  });

  it('returns 501 before calling an older store for root duration predicates', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query']);
    const error = await captureHttpException(
      QUERY_TRACES.handler(
        params(mastra, {
          timeRange: TIME_RANGE,
          where: {
            op: 'not',
            arg: {
              op: 'or',
              args: [
                {
                  op: 'and',
                  args: [
                    { op: 'gt', left: { path: 'durationMs' }, right: { literal: 5000 } },
                    { op: 'eq', left: { path: 'environment' }, right: { literal: 'production' } },
                  ],
                },
                { spans: { some: { op: 'gt', left: { path: 'durationMs' }, right: { literal: 5000 } } } },
              ],
            },
          },
        }),
      ),
    );

    expect(error.status).toBe(501);
    expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
      code: 'TRACE_QUERY_UNSUPPORTED',
      message: 'Root duration predicates are not supported by the configured observability store',
    });
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it('does not require the root duration capability for span duration predicates', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query']);

    await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: {
          spans: {
            some: { op: 'gt', left: { path: 'durationMs' }, right: { literal: 5000 } },
          },
        },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledOnce();
  });

  it('passes root duration predicates to stores that advertise support', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'trace-query-root-duration']);

    await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: { op: 'gt', left: { path: 'durationMs' }, right: { literal: 5000 } },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({ where: { type: 'comparison', field: 'durationMs', operator: 'gt', value: 5000 } }),
    );
  });

  it('returns 501 before calling an older store for context identifier predicates', async () => {
    const wheres = [
      { op: 'eq', left: { path: 'userId' }, right: { literal: 'user-1' } },
      { op: 'not', arg: { spans: { some: { op: 'exists', path: 'sessionId' } } } },
      { op: 'in', value: { path: 'organizationId' }, set: ['org-1'] },
    ];
    for (const where of wheres) {
      const { mastra, observabilityStore } = createHarness(['trace-query']);
      const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, where })));

      expect(error.status).toBe(501);
      expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
        code: 'TRACE_QUERY_UNSUPPORTED',
        message: 'Context field predicates are not supported by the configured observability store',
      });
      expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
    }
  });

  it('passes context identifier predicates to stores that advertise support', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'trace-query-context-ids']);

    await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: { spans: { some: { op: 'eq', left: { path: 'runId' }, right: { literal: 'run-42' } } } },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          type: 'relation',
          collection: 'spans',
          quantifier: 'some',
          predicate: { type: 'comparison', field: 'runId', operator: 'eq', value: 'run-42' },
        },
      }),
    );
  });

  it('returns 501 before calling a store that predates request, service and experiment predicates', async () => {
    const wheres = [
      { op: 'eq', left: { path: 'requestId' }, right: { literal: 'request-1' } },
      { spans: { some: { op: 'eq', left: { path: 'serviceName' }, right: { literal: 'checkout' } } } },
      { op: 'not', arg: { spans: { none: { op: 'in', value: { path: 'experimentId' }, set: ['exp-1'] } } } },
    ];
    for (const where of wheres) {
      const { mastra, observabilityStore } = createHarness(['trace-query', 'trace-query-context-ids']);
      const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, where })));

      expect(error.status).toBe(501);
      expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
        code: 'TRACE_QUERY_UNSUPPORTED',
        message: 'Context field predicates are not supported by the configured observability store',
      });
      expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
    }
  });

  it('passes request, service and experiment predicates to stores that advertise support', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'trace-query-context-fields']);

    await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: {
          op: 'and',
          args: [
            { op: 'eq', left: { path: 'requestId' }, right: { literal: 'request-1' } },
            { spans: { some: { op: 'eq', left: { path: 'serviceName' }, right: { literal: 'checkout' } } } },
          ],
        },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          type: 'boolean',
          operator: 'and',
          args: [
            { type: 'comparison', field: 'requestId', operator: 'eq', value: 'request-1' },
            {
              type: 'relation',
              collection: 'spans',
              quantifier: 'some',
              predicate: { type: 'comparison', field: 'serviceName', operator: 'eq', value: 'checkout' },
            },
          ],
        },
      }),
    );
  });

  it.each(TIMING_FIELDS)('returns 501 before calling an older store for $field predicates', async ({ field, name }) => {
    const wheres = [
      { op: 'gt', left: { path: field }, right: { literal: 500 } },
      {
        op: 'not',
        arg: { spans: { some: { op: 'lte', left: { path: field }, right: { literal: 0 } } } },
      },
      {
        op: 'or',
        args: [
          { op: 'eq', left: { path: 'environment' }, right: { literal: 'production' } },
          { op: 'notExists', path: field },
        ],
      },
    ];
    for (const where of wheres) {
      const { mastra, observabilityStore } = createHarness(['trace-query', ...otherTimingFeatures(field, 'feature')]);
      const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, where })));

      expect(error.status).toBe(501);
      expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
        code: 'TRACE_QUERY_UNSUPPORTED',
        message: `${name} predicates are not supported by the configured observability store`,
      });
      expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
    }
  });

  it.each(TIMING_FIELDS)('passes $field predicates to stores that advertise support', async ({ field, feature }) => {
    const { mastra, observabilityStore } = createHarness(['trace-query', feature]);

    await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: { op: 'gt', left: { path: field }, right: { literal: 500 } },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: 'comparison', field, operator: 'gt', value: 500 },
      }),
    );
  });

  it('returns 422 before calling an older store for root span name and type predicates', async () => {
    const wheres = [
      { op: 'eq', left: { path: 'name' }, right: { literal: 'root-a' } },
      { op: 'not', arg: { op: 'in', value: { path: 'spanType' }, set: ['workflow_run'] } },
    ];
    for (const where of wheres) {
      const { mastra, observabilityStore } = createHarness(['trace-query']);
      const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, where })));

      expect(error.status).toBe(422);
      expect(getDeclaredErrorSchema(422).parse(await error.getResponse().json())).toMatchObject({
        code: 'TRACE_QUERY_INVALID',
        issues: [{ code: 'field_not_allowed', path: ['where'] }],
      });
      expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
    }
  });

  it('passes root span predicates to stores that advertise support and span-scope ones to any store', async () => {
    const where = { op: 'eq', left: { path: 'spanType' }, right: { literal: 'workflow_run' } };
    const supported = createHarness(['trace-query', 'trace-query-root-span-fields']);
    await QUERY_TRACES.handler(params(supported.mastra, { timeRange: TIME_RANGE, where }));
    expect(supported.observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: 'comparison', field: 'spanType', operator: 'eq', value: 'workflow_run' },
      }),
    );

    const legacy = createHarness(['trace-query']);
    await QUERY_TRACES.handler(params(legacy.mastra, { timeRange: TIME_RANGE, where: { spans: { some: where } } }));
    expect(legacy.observabilityStore.queryTraces).toHaveBeenCalledOnce();
  });

  it('gates root span entityId predicates separately from root span name and type', async () => {
    const where = { op: 'eq', left: { path: 'entityId' }, right: { literal: 'nightly-scorer' } };
    const older = createHarness(['trace-query', 'trace-query-root-span-fields']);
    const error = await captureHttpException(
      QUERY_TRACES.handler(params(older.mastra, { timeRange: TIME_RANGE, where })),
    );
    expect(error.status).toBe(422);
    expect(getDeclaredErrorSchema(422).parse(await error.getResponse().json())).toMatchObject({
      code: 'TRACE_QUERY_INVALID',
      issues: [{ code: 'field_not_allowed', path: ['where'] }],
    });
    expect(older.observabilityStore.queryTraces).not.toHaveBeenCalled();

    const supported = createHarness(['trace-query', 'trace-query-root-entity-id']);
    await QUERY_TRACES.handler(params(supported.mastra, { timeRange: TIME_RANGE, where }));
    expect(supported.observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: 'comparison', field: 'entityId', operator: 'eq', value: 'nightly-scorer' },
      }),
    );

    const legacy = createHarness(['trace-query']);
    await QUERY_TRACES.handler(params(legacy.mastra, { timeRange: TIME_RANGE, where: { spans: { some: where } } }));
    expect(legacy.observabilityStore.queryTraces).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'root outcome', where: { op: 'eq', left: { path: 'outcome' }, right: { literal: 'limit' } } },
    { name: 'missing root stop reason', where: { op: 'notExists', path: 'stopReason' } },
    {
      name: 'any-span outcome',
      where: { spans: { some: { op: 'eq', left: { path: 'outcome' }, right: { literal: 'limit' } } } },
    },
    {
      name: 'no-span stop reason',
      where: { spans: { none: { op: 'in', value: { path: 'stopReason' }, set: ['max_steps'] } } },
    },
  ])('returns 501 before calling an older store for $name predicates', async ({ where }) => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'trace-query-root-span-fields']);
    const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, where })));

    expect(error.status).toBe(501);
    expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
      code: 'TRACE_QUERY_UNSUPPORTED',
      message: 'Outcome and stop reason trace fields are not supported by the configured observability store',
    });
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it('passes root and any-span outcome predicates to stores that advertise trace-query-outcome-fields', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'trace-query-outcome-fields']);
    await QUERY_TRACES.handler(
      params(mastra, {
        timeRange: TIME_RANGE,
        where: {
          op: 'and',
          args: [
            { op: 'eq', left: { path: 'outcome' }, right: { literal: 'success' } },
            { spans: { some: { op: 'eq', left: { path: 'stopReason' }, right: { literal: 'max_steps' } } } },
          ],
        },
      }),
    );

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          type: 'boolean',
          operator: 'and',
          args: [
            { type: 'comparison', field: 'outcome', operator: 'eq', value: 'success' },
            {
              type: 'relation',
              collection: 'spans',
              quantifier: 'some',
              predicate: { type: 'comparison', field: 'stopReason', operator: 'eq', value: 'max_steps' },
            },
          ],
        },
      }),
    );
  });

  it('does not let span-query-outcome-fields stand in for the trace capability', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'span-query-outcome-fields']);
    const error = await captureHttpException(
      QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, where: { op: 'exists', path: 'outcome' } })),
    );
    expect(error.status).toBe(501);
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it.each(TIMING_FIELDS)(
    'returns 501 before calling an older store for a $field sort',
    async ({ field, name, feature }) => {
      const { mastra, observabilityStore } = createHarness([
        'trace-query',
        feature,
        ...otherTimingFeatures(field, 'sortFeature'),
      ]);
      const error = await captureHttpException(
        QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, orderBy: [{ field, direction: 'asc' }] })),
      );

      expect(error.status).toBe(501);
      expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
        code: 'TRACE_QUERY_UNSUPPORTED',
        message: `Sorting by ${name.toLowerCase()} is not supported by the configured observability store`,
      });
      expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
    },
  );

  it.each(TIMING_FIELDS)('passes a $field sort to stores that advertise support', async ({ field, sortFeature }) => {
    const { mastra, observabilityStore } = createHarness(['trace-query', sortFeature]);

    await QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE, orderBy: [{ field, direction: 'desc' }] }));

    expect(observabilityStore.queryTraces).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { field, direction: 'desc' } }),
    );
  });

  it('returns 501 when the request-available store lacks trace-query support', async () => {
    const { mastra, observabilityStore } = createHarness([]);
    const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE })));

    expect(error.status).toBe(501);
    expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
      code: 'TRACE_QUERY_UNSUPPORTED',
      message: 'Advanced trace queries are not supported by the configured observability store',
    });
    expect(observabilityStore.queryTraces).not.toHaveBeenCalled();
  });

  it('returns the same structured 501 when observability storage is unavailable', async () => {
    const mastra = {
      getStorage: vi.fn(() => ({ getStore: vi.fn().mockResolvedValue(undefined) })),
    } as unknown as Mastra;
    const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE })));

    expect(error.status).toBe(501);
    expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
      code: 'TRACE_QUERY_UNSUPPORTED',
      message: 'Observability storage domain is not available',
    });
  });

  it('publishes strict runtime and OpenAPI schemas with the observability read permission', () => {
    expect(QUERY_TRACES.requiresAuth).toBe(true);
    expect(QUERY_TRACES.requiresPermission).toBe('observability:read');
    expect(QUERY_TRACES.method).toBe('POST');
    expect(QUERY_TRACES.path).toBe('/observability/traces/query');
    expect(QUERY_TRACES.openapi).toBeDefined();
    expect(QUERY_TRACES.maxBodySize).toBe(256 * 1024);
    expect(Object.keys(QUERY_TRACES.openapi?.responses ?? {})).toEqual([
      '200',
      '400',
      '409',
      '413',
      '422',
      '501',
      '504',
    ]);

    const parsed = traceQueryRequestSchema.safeParse({ timeRange: TIME_RANGE, authorization: { resourceId: 'x' } });
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error('Expected strict validation failure');
    const validation = QUERY_TRACES.onValidationError?.(parsed.error, 'body');
    expect(validation?.status).toBe(422);
    expect(getDeclaredErrorSchema(422).parse(validation?.body)).toMatchObject({
      code: 'TRACE_QUERY_INVALID',
      issues: [{ code: 'invalid_request' }],
    });

    const document = generateOpenAPIDocument([QUERY_TRACES], { title: 'Test', version: '1.0.0' });
    const operation = document.paths['/observability/traces/query'].post;
    const responses = operation.responses;
    const operationSchema = JSON.stringify(operation);
    expect(operationSchema).toContain('pagination');
    expect(operationSchema).toContain('perPage');
    expect(operationSchema).toContain('hasMore');
    for (const field of ['mode', 'after', 'limit', 'delta', 'deltaCursor']) expect(operationSchema).toContain(field);
    for (const status of ['400', '409', '413', '422', '501', '504']) {
      expect(responses[status].content['application/json'].schema).toBeDefined();
    }
    expect(responses['400'].content['application/json'].schema.anyOf).toHaveLength(2);
    expect(responses['409'].content['application/json'].schema.properties.code.const).toBe(
      'TRACE_QUERY_CURSOR_CONFLICT',
    );
    expect(responses['413'].content['application/json'].schema.properties.error.const).toBe('Request body too large');
    expect(responses['422'].content['application/json'].schema.properties.issues.type).toBe('array');
    expect(
      responses['501'].content['application/json'].schema.anyOf.map(
        (option: { properties: { code: { const: string } } }) => option.properties.code.const,
      ),
    ).toEqual(['TRACE_QUERY_UNSUPPORTED', 'OBSERVABILITY_READER_UNSUPPORTED']);
    expect(responses['504'].content['application/json'].schema.properties.code.const).toBe(
      'TRACE_QUERY_EXECUTION_TIMEOUT',
    );
  });
});

describe('trace-query discovery routes', () => {
  beforeEach(() => vi.clearAllMocks());

  it('combines canonical fields with observed metadata fields from the trusted plan', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'trace-query-discovery']);
    observabilityStore.getTraceQueryObservedFields.mockResolvedValue({
      observedFields: [
        {
          path: 'metadata.region',
          valueKind: 'string',
          operators: ['eq', 'ne', 'in', 'notIn', 'exists', 'notExists'],
          valueSuggestions: true,
          occurrences: 4,
        },
      ],
      observedFieldsTruncated: false,
    });
    const request = getTraceQueryFieldsArgsSchema.parse({
      timeRange: TIME_RANGE,
      predicateScope: 'trace',
    });

    const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

    expect(response.canonicalFields).toContainEqual(
      expect.objectContaining({ path: 'status', valueKind: 'string', valueSuggestions: true }),
    );
    expect(response.observedFields).toEqual([expect.objectContaining({ path: 'metadata.region', occurrences: 4 })]);
    expect(response.observedFieldsTruncated).toBe(false);
    expect(observabilityStore.getTraceQueryObservedFields).toHaveBeenCalledWith({
      timeRange: { from: '2026-08-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' },
      predicateScope: 'trace',
      search: undefined,
      limit: 25,
    });
  });

  it('describes aggregation for trace-scope discovery on stores that support it', async () => {
    const { mastra } = createHarness([
      'trace-query',
      'trace-query-discovery',
      'trace-aggregate',
      'trace-query-root-span-fields',
      'trace-query-root-entity-id',
      'trace-query-outcome-fields',
      'aggregate-time-to-first-measures',
    ]);
    const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' });

    const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

    expect(response.aggregate?.dimensions).toEqual(getTraceAggregateDimensionDescriptors());
    expect(response.aggregate?.measures).toEqual(getTraceAggregateMeasureDescriptors());
    // Groupable but not filterable, so absent from canonicalFields.
    expect(response.aggregate?.dimensions).toContainEqual({ path: 'serviceName', valueKind: 'string' });
    expect(response.canonicalFields).not.toContainEqual(expect.objectContaining({ path: 'serviceName' }));
    expect(getTraceQueryFieldsResponseSchema.parse(response)).toEqual(response);
  });

  it('omits time-to-first measures from discovery on stores that cannot compile them', async () => {
    const { mastra } = createHarness(['trace-query', 'trace-query-discovery', 'trace-aggregate']);
    const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' });

    const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

    const names = response.aggregate?.measures.map(measure => measure.name);
    expect(names).toContain('duration.p95');
    expect(names?.filter(name => name.startsWith('timeToFirst'))).toEqual([]);
    expect(
      getTraceAggregateMeasureDescriptors().filter(measure => measure.name.startsWith('timeToFirst')),
    ).toHaveLength(16);
  });

  it('omits aggregation from discovery for other scopes and for stores without aggregation', async () => {
    const cases = [
      { features: ['trace-query', 'trace-query-discovery', 'trace-aggregate'], predicateScope: 'spans' },
      { features: ['trace-query', 'trace-query-discovery'], predicateScope: 'trace' },
    ] as const;
    for (const { features, predicateScope } of cases) {
      const { mastra } = createHarness([...features]);
      const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope });

      const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

      expect(response).not.toHaveProperty('aggregate');
    }
  });

  it('hides root span name and type from trace-scope discovery on stores without the capability', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query', 'trace-query-discovery', 'trace-aggregate']);
    const response = await GET_TRACE_QUERY_FIELDS.handler({
      ...createTestServerContext({ mastra }),
      ...getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' }),
    });

    for (const path of ['name', 'spanType']) {
      expect(response.canonicalFields).not.toContainEqual(expect.objectContaining({ path }));
      expect(response.aggregate?.dimensions).not.toContainEqual(expect.objectContaining({ path }));
    }
    expect(response.aggregate?.dimensions).toContainEqual({ path: 'entityName', valueKind: 'string' });

    const spans = await GET_TRACE_QUERY_FIELDS.handler({
      ...createTestServerContext({ mastra }),
      ...getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'spans' }),
    });
    expect(spans.canonicalFields).toContainEqual(expect.objectContaining({ path: 'spanType' }));

    const error = await captureHttpException(
      GET_TRACE_QUERY_VALUES.handler({
        ...createTestServerContext({ mastra }),
        ...getTraceQueryValuesArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace', path: 'spanType' }),
      }),
    );
    expect(error.status).toBe(422);
    expect(await error.getResponse().json()).toMatchObject({
      code: 'TRACE_QUERY_INVALID',
      issues: [{ code: 'field_not_allowed', path: ['path'] }],
    });
    expect(observabilityStore.getTraceQueryValues).not.toHaveBeenCalled();
  });

  it('discovers root span name and type for stores that advertise the capability', async () => {
    const { mastra, observabilityStore } = createHarness([
      'trace-query',
      'trace-query-discovery',
      'trace-aggregate',
      'trace-query-root-span-fields',
    ]);
    const response = await GET_TRACE_QUERY_FIELDS.handler({
      ...createTestServerContext({ mastra }),
      ...getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' }),
    });

    for (const path of ['name', 'spanType']) {
      expect(response.canonicalFields).toContainEqual(expect.objectContaining({ path, valueSuggestions: true }));
      expect(response.aggregate?.dimensions).toContainEqual({ path, valueKind: 'string' });
    }

    await GET_TRACE_QUERY_VALUES.handler({
      ...createTestServerContext({ mastra }),
      ...getTraceQueryValuesArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace', path: 'name' }),
    });
    expect(observabilityStore.getTraceQueryValues).toHaveBeenCalledWith(
      expect.objectContaining({ predicateScope: 'trace', path: 'name' }),
    );
  });

  it('lists root span entityId in trace-scope discovery only for stores that advertise it', async () => {
    const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' });
    const older = createHarness([
      'trace-query',
      'trace-query-discovery',
      'trace-aggregate',
      'trace-query-root-span-fields',
    ]);
    const olderResponse = await GET_TRACE_QUERY_FIELDS.handler({
      ...createTestServerContext({ mastra: older.mastra }),
      ...request,
    });
    expect(olderResponse.canonicalFields).not.toContainEqual(expect.objectContaining({ path: 'entityId' }));
    expect(olderResponse.aggregate?.dimensions).not.toContainEqual(expect.objectContaining({ path: 'entityId' }));
    expect(olderResponse.aggregate?.dimensions).toContainEqual({ path: 'name', valueKind: 'string' });

    const olderSpans = await GET_TRACE_QUERY_FIELDS.handler({
      ...createTestServerContext({ mastra: older.mastra }),
      ...getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'spans' }),
    });
    expect(olderSpans.canonicalFields).toContainEqual(expect.objectContaining({ path: 'entityId' }));

    const supported = createHarness([
      'trace-query',
      'trace-query-discovery',
      'trace-aggregate',
      'trace-query-root-entity-id',
    ]);
    const response = await GET_TRACE_QUERY_FIELDS.handler({
      ...createTestServerContext({ mastra: supported.mastra }),
      ...request,
    });
    expect(response.canonicalFields).toContainEqual(
      expect.objectContaining({ path: 'entityId', valueSuggestions: false }),
    );
    expect(response.aggregate?.dimensions).toContainEqual({ path: 'entityId', valueKind: 'string' });
  });

  it('hides root duration discovery from stores without the capability', async () => {
    const { mastra } = createHarness(['trace-query', 'trace-query-discovery']);
    const request = getTraceQueryFieldsArgsSchema.parse({
      timeRange: TIME_RANGE,
      predicateScope: 'trace',
      search: 'duration',
    });

    const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

    expect(response.canonicalFields).not.toContainEqual(expect.objectContaining({ path: 'durationMs' }));
  });

  it('discovers root duration for stores that advertise the capability', async () => {
    const { mastra } = createHarness(['trace-query', 'trace-query-discovery', 'trace-query-root-duration']);
    const request = getTraceQueryFieldsArgsSchema.parse({
      timeRange: TIME_RANGE,
      predicateScope: 'trace',
      search: 'duration',
    });

    const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

    expect(response.canonicalFields).toContainEqual(
      expect.objectContaining({ path: 'durationMs', valueKind: 'number', valueSuggestions: false }),
    );
  });

  it('hides context identifier discovery from stores without the capability', async () => {
    for (const predicateScope of ['trace', 'spans'] as const) {
      const { mastra } = createHarness(['trace-query', 'trace-query-discovery']);
      const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope });

      const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

      for (const path of [
        'runId',
        'sessionId',
        'userId',
        'organizationId',
        'requestId',
        'serviceName',
        'experimentId',
      ]) {
        expect(response.canonicalFields).not.toContainEqual(expect.objectContaining({ path }));
      }
    }
  });

  it('discovers each context identifier only when the store advertises its feature', async () => {
    const discover = async (features: string[]) => {
      const { mastra } = createHarness(['trace-query', 'trace-query-discovery', ...features]);
      const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'spans' });
      const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });
      return response.canonicalFields;
    };
    const contextIds = ['runId', 'sessionId', 'userId', 'organizationId'];
    const contextFields = ['requestId', 'serviceName', 'experimentId'];

    const idsOnly = await discover(['trace-query-context-ids']);
    for (const path of contextIds) {
      expect(idsOnly).toContainEqual(expect.objectContaining({ path, valueKind: 'string', valueSuggestions: false }));
    }
    for (const path of contextFields) expect(idsOnly).not.toContainEqual(expect.objectContaining({ path }));

    const fieldsOnly = await discover(['trace-query-context-fields']);
    for (const path of contextFields) {
      expect(fieldsOnly).toContainEqual(
        expect.objectContaining({ path, valueKind: 'string', valueSuggestions: false }),
      );
    }
    for (const path of contextIds) expect(fieldsOnly).not.toContainEqual(expect.objectContaining({ path }));
  });

  it.each(TIMING_FIELDS)('hides $field discovery from stores without the capability', async ({ field }) => {
    for (const predicateScope of ['trace', 'spans'] as const) {
      const { mastra } = createHarness([
        'trace-query',
        'trace-query-discovery',
        ...otherTimingFeatures(field, 'feature'),
      ]);
      const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope });

      const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

      expect(response.canonicalFields).not.toContainEqual(expect.objectContaining({ path: field }));
    }
  });

  it.each(TIMING_FIELDS)('discovers $field for stores that advertise the capability', async ({ field, feature }) => {
    for (const predicateScope of ['trace', 'spans'] as const) {
      const { mastra } = createHarness(['trace-query', 'trace-query-discovery', feature]);
      const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope });

      const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

      expect(response.canonicalFields).toContainEqual(
        expect.objectContaining({ path: field, valueKind: 'number', valueSuggestions: false }),
      );
    }
  });

  it('hides outcome aggregate dimensions from stores without the capability', async () => {
    const { mastra } = createHarness(['trace-query', 'trace-query-discovery', 'trace-aggregate']);
    const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' });

    const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

    expect(response.aggregate?.dimensions).toContainEqual(expect.objectContaining({ path: 'status' }));
    for (const path of ['outcome', 'stopReason']) {
      expect(response.aggregate?.dimensions).not.toContainEqual(expect.objectContaining({ path }));
    }
  });

  it('hides outcome discovery from stores without the capability', async () => {
    for (const predicateScope of ['trace', 'spans'] as const) {
      const { mastra } = createHarness(['trace-query', 'trace-query-discovery', 'span-query-outcome-fields']);
      const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope });

      const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

      for (const path of ['outcome', 'stopReason', 'stopReasonContext']) {
        expect(response.canonicalFields).not.toContainEqual(expect.objectContaining({ path }));
      }
    }
  });

  it('discovers outcome fields with value suggestions for stores that advertise the capability', async () => {
    for (const predicateScope of ['trace', 'spans'] as const) {
      const { mastra } = createHarness(['trace-query', 'trace-query-discovery', 'trace-query-outcome-fields']);
      const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope });

      const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

      for (const path of ['outcome', 'stopReason']) {
        expect(response.canonicalFields).toContainEqual(
          expect.objectContaining({ path, valueKind: 'string', valueSuggestions: true }),
        );
      }
      expect(response.canonicalFields).not.toContainEqual(expect.objectContaining({ path: 'stopReasonContext' }));
    }
  });

  it('gates outcome value discovery on the trace capability', async () => {
    for (const predicateScope of ['trace', 'spans'] as const) {
      const request = getTraceQueryValuesArgsSchema.parse({
        timeRange: TIME_RANGE,
        predicateScope,
        path: 'outcome',
        search: '',
      });
      const older = createHarness(['trace-query-discovery']);
      const error = await captureHttpException(
        GET_TRACE_QUERY_VALUES.handler({ ...createTestServerContext({ mastra: older.mastra }), ...request }),
      );
      expect(error.status).toBe(501);
      expect(older.observabilityStore.getTraceQueryValues).not.toHaveBeenCalled();

      const supported = createHarness(['trace-query-discovery', 'trace-query-outcome-fields']);
      supported.observabilityStore.getTraceQueryValues.mockResolvedValue({
        values: [{ value: 'unknown', count: 2 }],
        valuesTruncated: false,
      });
      await expect(
        GET_TRACE_QUERY_VALUES.handler({ ...createTestServerContext({ mastra: supported.mastra }), ...request }),
      ).resolves.toEqual({ values: [{ value: 'unknown', count: 2 }], valuesTruncated: false });
    }
  });

  it('keeps span duration discovery independent of the root capability', async () => {
    const { mastra } = createHarness(['trace-query', 'trace-query-discovery']);
    const request = getTraceQueryFieldsArgsSchema.parse({
      timeRange: TIME_RANGE,
      predicateScope: 'spans',
      search: 'duration',
    });

    const response = await GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request });

    expect(response.canonicalFields).toContainEqual(
      expect.objectContaining({ path: 'durationMs', valueKind: 'number' }),
    );
  });

  it('returns empty discovery results successfully', async () => {
    const { mastra } = createHarness(['trace-query-discovery']);
    const request = getTraceQueryFieldsArgsSchema.parse({
      timeRange: TIME_RANGE,
      predicateScope: 'spans',
      search: 'missing',
    });

    await expect(
      GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request }),
    ).resolves.toEqual({ canonicalFields: [], observedFields: [], observedFieldsTruncated: false });
  });

  it('forwards eligible value discovery through a normalized trusted plan', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query-discovery']);
    observabilityStore.getTraceQueryValues.mockResolvedValue({
      values: [{ value: 'production', count: 3 }],
      valuesTruncated: false,
    });
    const request = getTraceQueryValuesArgsSchema.parse({
      timeRange: TIME_RANGE,
      predicateScope: 'trace',
      path: 'environment',
      search: '',
    });

    await expect(
      GET_TRACE_QUERY_VALUES.handler({ ...createTestServerContext({ mastra }), ...request }),
    ).resolves.toEqual({ values: [{ value: 'production', count: 3 }], valuesTruncated: false });
    expect(observabilityStore.getTraceQueryValues).toHaveBeenCalledWith({
      timeRange: { from: '2026-08-01T00:00:00.000Z', to: '2026-09-01T00:00:00.000Z' },
      predicateScope: 'trace',
      path: 'environment',
      search: '',
      limit: 25,
    });
  });

  it('publishes strict authenticated contracts with observability read permission', () => {
    for (const route of [GET_TRACE_QUERY_FIELDS, GET_TRACE_QUERY_VALUES]) {
      expect(route.requiresAuth).toBe(true);
      expect(route.requiresPermission).toBe('observability:read');
      expect(route.method).toBe('POST');
      expect(route.maxBodySize).toBe(256 * 1024);
      expect(Object.keys(route.openapi?.responses ?? {})).toEqual(['200', '413', '422', '501', '503', '504']);
    }
    expect(GET_TRACE_QUERY_FIELDS.path).toBe('/observability/traces/query/fields');
    expect(GET_TRACE_QUERY_VALUES.path).toBe('/observability/traces/query/values');

    const parsed = getTraceQueryValuesArgsSchema.safeParse({
      timeRange: TIME_RANGE,
      predicateScope: 'trace',
      path: 'traceId',
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) throw new Error('Expected value-ineligible path validation failure');
    expect(GET_TRACE_QUERY_VALUES.onValidationError?.(parsed.error, 'body')).toMatchObject({
      status: 422,
      body: { code: 'TRACE_QUERY_INVALID', issues: [{ code: 'invalid_request', path: ['path'] }] },
    });
  });

  it('returns a stable 501 for both endpoints when discovery is unsupported', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query']);
    const fieldsRequest = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' });
    const valuesRequest = getTraceQueryValuesArgsSchema.parse({
      timeRange: TIME_RANGE,
      predicateScope: 'trace',
      path: 'environment',
    });

    for (const call of [
      () => GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...fieldsRequest }),
      () => GET_TRACE_QUERY_VALUES.handler({ ...createTestServerContext({ mastra }), ...valuesRequest }),
    ]) {
      const error = await captureHttpException(call());
      expect(error.status).toBe(501);
      await expect(error.getResponse().json()).resolves.toEqual({
        code: 'TRACE_QUERY_DISCOVERY_UNSUPPORTED',
        message: 'Trace query discovery is not supported by the configured observability store',
      });
    }
    expect(observabilityStore.getTraceQueryObservedFields).not.toHaveBeenCalled();
    expect(observabilityStore.getTraceQueryValues).not.toHaveBeenCalled();
  });

  it('maps discovery resource exhaustion without returning partial suggestions', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query-discovery']);
    observabilityStore.getTraceQueryObservedFields.mockRejectedValue(new TraceQueryResourceLimitError());
    const request = getTraceQueryFieldsArgsSchema.parse({ timeRange: TIME_RANGE, predicateScope: 'trace' });

    const error = await captureHttpException(
      GET_TRACE_QUERY_FIELDS.handler({ ...createTestServerContext({ mastra }), ...request }),
    );

    expect(error.status).toBe(503);
    await expect(error.getResponse().json()).resolves.toEqual({
      code: 'TRACE_QUERY_RESOURCE_LIMIT',
      message: 'The query exceeded its resource limit',
    });
  });

  it('maps discovery execution timeouts without exposing database errors', async () => {
    const { mastra, observabilityStore } = createHarness(['trace-query-discovery']);
    observabilityStore.getTraceQueryValues.mockRejectedValue(new TraceQueryExecutionError());
    const request = getTraceQueryValuesArgsSchema.parse({
      timeRange: TIME_RANGE,
      predicateScope: 'trace',
      path: 'entityName',
    });

    const error = await captureHttpException(
      GET_TRACE_QUERY_VALUES.handler({ ...createTestServerContext({ mastra }), ...request }),
    );

    expect(error.status).toBe(504);
    await expect(error.getResponse().json()).resolves.toEqual({
      code: 'TRACE_QUERY_EXECUTION_TIMEOUT',
      message: 'The query exceeded its execution timeout',
    });
  });
});

it('maps a typed store unsupported error to the route-specific 501', async () => {
  const { mastra, observabilityStore } = createHarness();
  observabilityStore.queryTraces.mockRejectedValue(
    new TraceQueryUnsupportedError('Indexed token search is not supported by this store'),
  );
  const error = await captureHttpException(QUERY_TRACES.handler(params(mastra, { timeRange: TIME_RANGE })));
  expect(error.status).toBe(501);
  expect(getDeclaredErrorSchema(501).parse(await error.getResponse().json())).toEqual({
    code: 'TRACE_QUERY_UNSUPPORTED',
    message: 'Indexed token search is not supported by this store',
  });
});

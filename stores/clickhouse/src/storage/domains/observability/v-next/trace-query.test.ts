import type { ClickHouseClient } from '@clickhouse/client';
import { coreFeatures } from '@mastra/core/features';
import {
  encodeTraceQueryCursor,
  encodeTraceQueryDeltaCursor,
  parseGetTraceQueryFieldsArgs,
  parseGetTraceQueryValuesArgs,
  parseQueryThreadsInput,
  parseTraceQueryRequest,
  planThreadQuery,
  planTraceQuery,
  planTraceQueryObservedFields,
  planTraceQueryValues,
  TraceQueryResourceLimitError,
} from '@mastra/core/storage';
import type { TrustedThreadQueryPlan, TrustedTraceQueryPlan, TraceQueryExecutionError } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { SCORE_EVENTS_DDL, SPAN_EVENTS_DDL, TRACE_BRANCHES_DDL, TRACE_ROOTS_DDL } from './ddl';
import {
  compileClickHouseThreadQuery,
  compileClickHouseTraceQuery,
  compileClickHouseTraceQueryKeys,
  compileClickHouseTraceQueryObservedFields,
  compileClickHouseTraceQueryTotal,
  compileClickHouseTraceQueryValues,
  compileClickHouseTraceRootPayloads,
  compileClickHouseTraceRowsByKey,
  queryThreads,
  queryTraces,
  ROOT_VERSION_ORDER,
  runWithClickHouseTraceQueryTimeout,
} from './trace-query';
import { ObservabilityStorageClickhouseVNext } from './index';

const TIME_RANGE = { from: '2026-01-01T00:00:00.000Z', to: '2026-01-02T00:00:00.000Z' };

function plan(input: Record<string, unknown> = {}): TrustedTraceQueryPlan {
  return planTraceQuery(parseTraceQueryRequest({ timeRange: TIME_RANGE, ...input }));
}

function decodeCursorValues(cursor: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).values;
}

function threadPlan(input: Record<string, unknown> = {}): TrustedThreadQueryPlan {
  return planThreadQuery(parseQueryThreadsInput({ traces: { timeRange: TIME_RANGE }, ...input }));
}

describe('ClickHouse advanced trace query', () => {
  it('compiles root duration predicates from root timestamps', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({ where: { op: 'gt', left: { path: 'durationMs' }, right: { literal: 5000 } } }),
    );

    expect(compiled.query).toMatch(/dateDiff\('millisecond', r\.startedAt, r\.endedAt\) > \{trace_query_\d+:Float64\}/);
    expect(Object.values(compiled.query_params)).toContain(5000);
  });

  it.each(['timeToFirstChunkMs', 'timeToFirstTokenMs'] as const)(
    'compiles %s predicates on the root column and on spans',
    field => {
      const compiled = compileClickHouseTraceQueryKeys(
        plan({
          where: {
            op: 'and',
            args: [
              { op: 'gte', left: { path: field }, right: { literal: 0 } },
              { spans: { some: { op: 'exists', path: field } } },
            ],
          },
        }),
      );

      expect(compiled.query).toMatch(new RegExp(`r\\.${field} >= \\{trace_query_\\d+:Float64\\}`));
      expect(compiled.query).toContain(`isNotNull(s.${field})`);
    },
  );

  it('bootstraps delta polling and hands numbered pages a query-bound cursor', async () => {
    coreFeatures.add('observability-delta-polling');
    try {
      const query = vi.fn().mockResolvedValue({ json: async () => [{ cursorId: '7', traceId: 'trace-a' }] });
      const initial = await queryTraces(
        { query } as unknown as ClickHouseClient,
        plan({ mode: 'delta', limit: 2 }),
        15_000,
        'serial',
      );
      expect(initial).toEqual({ traces: [], delta: { limit: 2, hasMore: false }, deltaCursor: expect.any(String) });
      expect(query).toHaveBeenCalledTimes(1);
      query
        .mockResolvedValueOnce({ json: async () => [{ cursorId: '7', traceId: 'trace-a' }] })
        .mockResolvedValueOnce({ json: async () => [] });
      const numbered = await queryTraces(
        { query } as unknown as ClickHouseClient,
        plan({ pagination: { page: 0, perPage: 2 } }),
        15_000,
        'serial',
      );
      expect(numbered).toHaveProperty('deltaCursor', initial.deltaCursor);
    } finally {
      coreFeatures.delete('observability-delta-polling');
    }
  });

  it('orders delta candidates by watermark and trace ID after predicate evaluation and deduplication', () => {
    const first = plan({ mode: 'delta' });
    const after = encodeTraceQueryDeltaCursor(
      first,
      'clickhouse',
      JSON.stringify({ cursorId: '7', traceId: 'trace-a' }),
    );
    const compiled = compileClickHouseTraceQuery(plan({ mode: 'delta', after, limit: 2 }), {
      cursorId: '9',
      traceId: 'trace-z',
    });
    expect(compiled.query).toContain('GROUP BY traceId');
    expect(compiled.query).toContain('INNER JOIN delta_candidates');
    expect(compiled.query).toContain('ORDER BY d.latestCursorId ASC, c.traceId ASC');
    // The delta index has no tenant columns: it is limited to the tenant's window roots before grouping.
    const deltaCte = compiled.query.slice(
      compiled.query.indexOf('delta_candidates AS ('),
      compiled.query.indexOf('root_scope AS ('),
    );
    expect(deltaCte).toMatch(/FROM mastra_trace_roots_delta[\s\S]*AND traceId IN \([\s\S]*FROM mastra_trace_roots\s/);
    const scoped = compileClickHouseTraceQuery(
      planTraceQuery(parseTraceQueryRequest({ timeRange: TIME_RANGE, mode: 'delta' }), {
        scope: { organizationId: 'org-1' },
      }),
      { cursorId: '9', traceId: 'trace-z' },
    ).query;
    expect(scoped.slice(scoped.indexOf('delta_candidates AS ('), scoped.indexOf('root_scope AS ('))).toMatch(
      /AND organizationId = \{trace_query_\d+:String\}[\s\S]*GROUP BY traceId/,
    );
    expect(Object.values(compiled.query_params)).toContain(3);
    expect(Object.values(compiled.query_params)).toContain('trace-a');
    expect(compiled.sharedSnapshot).toBe(true);
  });

  it('continues delta batches and preserves an empty cursor when retention removes the head', async () => {
    coreFeatures.add('observability-delta-polling');
    try {
      const first = plan({ mode: 'delta' });
      const after = encodeTraceQueryDeltaCursor(
        first,
        'clickhouse',
        JSON.stringify({ cursorId: '7', traceId: 'trace-a' }),
      );
      const query = mockTraceStatements({
        traces: 0,
        deltaHead: { cursorId: '9', traceId: 'trace-z' },
        rows: [
          { ...traceRow('trace-b', TIME_RANGE.from), __delta_cursor: '8' },
          { ...traceRow('trace-c', TIME_RANGE.from), __delta_cursor: '8' },
        ],
      });
      const result = await queryTraces(
        { query } as unknown as ClickHouseClient,
        plan({ mode: 'delta', after, limit: 1 }),
        15_000,
        'serial',
      );
      expect(result).toMatchObject({ traces: [{ traceId: 'trace-b' }], delta: { limit: 1, hasMore: true } });
      expect(result).not.toHaveProperty('page');
      // The batch's payloads are fetched for the visible row only.
      expect(query).toHaveBeenCalledTimes(3);
      expect(query.mock.calls[2]![0].query).toContain('metadataRaw AS metadata');
      expect(Object.values(query.mock.calls[2]![0].query_params)).not.toContain('trace-c');
      query.mockResolvedValue({ json: async () => [] });
      const empty = await queryTraces(
        { query } as unknown as ClickHouseClient,
        plan({ mode: 'delta', after: result.deltaCursor, limit: 1 }),
        15_000,
        'serial',
      );
      expect(empty).toEqual({ traces: [], delta: { limit: 1, hasMore: false }, deltaCursor: result.deltaCursor });
    } finally {
      coreFeatures.delete('observability-delta-polling');
    }
  });

  it('rejects invalid native watermarks and cursors from other adapters', () => {
    const first = plan({ mode: 'delta' });
    for (const [adapter, watermark] of [
      ['clickhouse', '{}'],
      ['pg', '7'],
    ]) {
      const after = encodeTraceQueryDeltaCursor(first, adapter!, watermark!);
      expect(() => compileClickHouseTraceQuery(plan({ mode: 'delta', after }))).toThrow();
    }
  });

  it('rejects invalid trace-query timeout configuration at construction', () => {
    expect(
      () =>
        new ObservabilityStorageClickhouseVNext({
          client: {} as ClickHouseClient,
          traceQuery: { timeoutMs: 0 },
        }),
    ).toThrow('traceQueryTimeoutMs must be an integer between');
  });

  it('rejects invalid discovery execution budget configuration at construction', () => {
    expect(
      () =>
        new ObservabilityStorageClickhouseVNext({
          client: {} as ClickHouseClient,
          traceQuery: { discovery: { timeoutMs: 0 } },
        }),
    ).toThrow('traceQueryTimeoutMs must be an integer between');
    expect(
      () =>
        new ObservabilityStorageClickhouseVNext({
          client: {} as ClickHouseClient,
          traceQuery: { discovery: { memoryLimitBytes: 0 } },
        }),
    ).toThrow('traceQuery.discovery.memoryLimitBytes must be a positive safe integer');
  });

  it('uses conservative discovery defaults and supports nested and legacy configuration', async () => {
    const query = vi.fn().mockResolvedValue({ json: async () => [] });
    const client = { query } as unknown as ClickHouseClient;
    const discoveryPlan = planTraceQueryObservedFields(
      parseGetTraceQueryFieldsArgs({ timeRange: TIME_RANGE, predicateScope: 'trace' }),
    );

    const defaultStorage = new ObservabilityStorageClickhouseVNext({ client });
    await defaultStorage.getTraceQueryObservedFields(discoveryPlan);
    expect(query).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clickhouse_settings: expect.objectContaining({
          max_execution_time: 5,
          max_memory_usage: String(256 * 1024 * 1024),
        }),
      }),
    );

    const configuredStorage = new ObservabilityStorageClickhouseVNext({
      client,
      traceQuery: {
        timeoutMs: 3_000,
        discovery: { timeoutMs: 1_000, memoryLimitBytes: 128 * 1024 * 1024 },
      },
    });
    await configuredStorage.queryTraces(plan());
    expect(query).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clickhouse_settings: expect.objectContaining({ max_execution_time: 3 }),
      }),
    );
    await configuredStorage.getTraceQueryObservedFields(discoveryPlan);
    expect(query).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clickhouse_settings: expect.objectContaining({
          max_execution_time: 1,
          max_memory_usage: String(128 * 1024 * 1024),
        }),
      }),
    );

    const legacyStorage = new ObservabilityStorageClickhouseVNext({ client, traceQueryTimeoutMs: 2_500 });
    await legacyStorage.getTraceQueryObservedFields(discoveryPlan);
    expect(query).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clickhouse_settings: expect.objectContaining({
          max_execution_time: 2.5,
          max_memory_usage: String(256 * 1024 * 1024),
        }),
      }),
    );
  });

  it('applies discovery execution budgets and normalizes memory exhaustion', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => [] })
      .mockRejectedValueOnce({ code: '241', type: 'MEMORY_LIMIT_EXCEEDED' });
    const client = { query } as unknown as ClickHouseClient;
    const compiled = { query: 'SELECT 1', query_params: {} };

    await expect(
      runWithClickHouseTraceQueryTimeout(client, { timeoutMs: 5_000, memoryLimitBytes: 256 * 1024 * 1024 }, compiled),
    ).resolves.toEqual([]);
    expect(query).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clickhouse_settings: expect.objectContaining({
          max_execution_time: 5,
          max_memory_usage: String(256 * 1024 * 1024),
        }),
      }),
    );

    await expect(
      runWithClickHouseTraceQueryTimeout(client, { timeoutMs: 5_000, memoryLimitBytes: 1 }, compiled),
    ).rejects.toBeInstanceOf(TraceQueryResourceLimitError);
  });

  it('preserves resource-limit errors through public trace and thread queries', async () => {
    const query = vi.fn().mockRejectedValue({ code: '241', type: 'MEMORY_LIMIT_EXCEEDED' });
    const storage = new ObservabilityStorageClickhouseVNext({
      client: { query } as unknown as ClickHouseClient,
    });

    await expect(storage.queryTraces(plan())).rejects.toBeInstanceOf(TraceQueryResourceLimitError);
    await expect(storage.queryThreads(threadPlan())).rejects.toBeInstanceOf(TraceQueryResourceLimitError);
  });

  it('decodes each observed metadata value from the expanded JSON entry', () => {
    const compiled = compileClickHouseTraceQueryObservedFields(
      planTraceQueryObservedFields(
        parseGetTraceQueryFieldsArgs({
          timeRange: TIME_RANGE,
          predicateScope: 'trace',
        }),
      ),
    );

    expect(compiled.query).toContain('JSONExtractString(entry.2) AS value');
    expect(compiled.query).toContain("JSONType(rawValue) = 'String'");
    expect(compiled.query).toContain("trim(value) != ''");
    expect(compiled.query).toContain('length(value) <= 4096');
    expect(compiled.query).not.toContain('JSONExtractString(r.metadataRaw, entry.1)');
  });

  it('uses named parameters and one set-based membership check per collection clause', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({
        where: {
          scores: {
            some: {
              op: 'and',
              args: [
                { op: 'eq', left: { path: 'scorerId' }, right: { literal: "factuality' OR 1" } },
                { op: 'eq', left: { path: 'scorerVersion' }, right: { literal: 'v2' } },
                { op: 'in', value: { path: 'scoreSource' }, set: ['automated'] },
                {
                  op: 'gte',
                  left: { path: 'timestamp' },
                  right: { literal: '2026-01-01T06:00:00-06:00' },
                },
                { op: 'lt', left: { path: 'score' }, right: { literal: 0.6 } },
                { op: 'exists', path: 'spanId' },
                { op: 'eq', left: { path: 'entityVersionId' }, right: { literal: 'entity-v2' } },
                { op: 'exists', path: 'parentEntityVersionId' },
                { op: 'notIn', value: { path: 'rootEntityVersionId' }, set: ['root-v2'] },
              ],
            },
          },
        },
      }),
    );

    expect(compiled.query).not.toContain("factuality' OR 1");
    expect(Object.values(compiled.query_params)).toContain("factuality' OR 1");
    expect(compiled.query.match(/r\.traceId IN \(/g)).toHaveLength(1);
    expect(compiled.query).not.toContain('EXISTS (');
    expect(compiled.query).toContain('FROM mastra_score_events_current FINAL');
    expect(compiled.query).not.toContain('FROM mastra_score_events FINAL');
    expect(compiled.query).not.toContain('LIMIT 1 BY scoreId');
    expect(compiled.query.indexOf('FROM mastra_score_events_current FINAL')).toBeLessThan(
      compiled.query.indexOf('current.traceId IN (SELECT traceId FROM root_scope)'),
    );
    expect(compiled.query).toContain('scorerVersion,');
    expect(compiled.query).toContain('scoreSource,');
    expect(compiled.query).toContain('timestamp,');
    expect(compiled.query).toContain('spanId,');
    expect(compiled.query).toContain('entityVersionId,');
    expect(compiled.query).toContain('parentEntityVersionId,');
    expect(compiled.query).toContain('rootEntityVersionId');
    expect(compiled.query).toMatch(/s\.timestamp >= \{trace_query_6:DateTime64\(3, 'UTC'\)\}/);
    expect(compiled.query).toContain('isNotNull(s.spanId)');
    expect(Object.values(compiled.query_params)).toContain('2026-01-01 12:00:00.000');
  });

  it('projects canonical span values from columns or guarded JSON strings with typed parameters', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({
        where: {
          spans: {
            some: {
              op: 'and',
              args: [
                { op: 'eq', left: { path: 'name' }, right: { literal: 'medication_lookup' } },
                { op: 'eq', left: { path: 'model' }, right: { literal: 'claude-sonnet-4-6' } },
                { op: 'eq', left: { path: 'provider' }, right: { literal: 'anthropic' } },
                {
                  op: 'gte',
                  left: { path: 'startedAt' },
                  right: { literal: '2026-01-01T06:00:00-06:00' },
                },
                { op: 'gt', left: { path: 'durationMs' }, right: { literal: 5000 } },
                { op: 'eq', left: { path: 'status' }, right: { literal: 'success' } },
              ],
            },
          },
        },
      }),
    );

    expect(compiled.query.match(/FROM current_spans s/g)).toHaveLength(1);
    // Model and provider read the column, falling back to string attributes for older spans.
    expect(compiled.query).toContain(`coalesce(model, if(JSONType(attributes, 'model') = 'String'`);
    expect(compiled.query).toContain(`coalesce(provider, if(JSONType(attributes, 'provider') = 'String'`);
    expect(compiled.query).toMatch(/s\.model = \{trace_query_\d+:String\}/);
    expect(compiled.query).toMatch(/s\.provider = \{trace_query_\d+:String\}/);
    expect(compiled.query).toContain(`dateDiff('millisecond', startedAt, endedAt) AS durationMs`);
    expect(compiled.query).toMatch(/s\.startedAt >= \{trace_query_6:DateTime64\(3, 'UTC'\)\}/);
    expect(compiled.query).toMatch(/s\.durationMs > \{trace_query_7:Float64\}/);
    expect(Object.values(compiled.query_params)).toContain('2026-01-01 12:00:00.000');
    expect(Object.values(compiled.query_params)).toContain(5000);
  });

  it('parameterizes metadata keys and values with total missing semantics', () => {
    const key = ` message'id `;
    const value = `message' OR 1`;
    const compiled = compileClickHouseTraceQueryKeys(
      plan({
        where: {
          op: 'and',
          args: [
            { op: 'eq', left: { path: `metadata.${key}` }, right: { literal: value } },
            { op: 'notIn', value: { path: 'metadata.actorRole' }, set: ['assistant', 'tool'] },
            { op: 'notExists', path: 'metadata.parentMessageId' },
          ],
        },
      }),
    );

    expect(compiled.query).not.toContain(key);
    expect(compiled.query).not.toContain(value);
    expect(compiled.query).toContain(
      "coalesce(if(mapContains(r.metadataSearch, {trace_query_3:String}), r.metadataSearch[{trace_query_3:String}], NULL), nullIf(trim(JSONExtractString(r.metadataRaw, {trace_query_3:String})), ''))",
    );
    expect(compiled.query).toContain('ifNull(');
    expect(compiled.query_params).toMatchObject({
      trace_query_3: key,
      trace_query_4: value,
      trace_query_5: 'actorRole',
      trace_query_6: 'assistant',
      trace_query_7: 'tool',
      trace_query_8: 'parentMessageId',
      // `candidates` re-applies the same predicate after the window seed.
      trace_query_9: key,
      trace_query_14: 'parentMessageId',
      trace_query_15: 101,
    });
  });

  it('pushes root-row conjuncts into the window seed and keeps relation conjuncts after the dedupe', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({
        where: {
          op: 'and',
          args: [
            { op: 'eq', left: { path: 'entityName' }, right: { literal: 'triage' } },
            { spans: { some: { op: 'exists', path: 'error' } } },
          ],
        },
      }),
    );

    const seed = compiled.query.slice(
      compiled.query.indexOf('FROM mastra_trace_roots r'),
      compiled.query.indexOf('current_spans AS ('),
    );
    expect(seed).toContain('AND (ifNull(r.entityName = {trace_query_3:String}, 0))');
    expect(seed).not.toContain('current_spans');
    expect(compiled.query).toMatch(
      /candidates AS \(\s+SELECT [\s\S]+FROM root_scope r\s+WHERE \(ifNull\(r\.entityName = \{trace_query_\d+:String\}, 0\)\) AND \(r\.traceId IN \(/,
    );
  });

  it('does not push a disjunction that reads related spans into the window seed', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({
        where: {
          op: 'or',
          args: [
            { op: 'eq', left: { path: 'entityName' }, right: { literal: 'triage' } },
            { spans: { some: { op: 'exists', path: 'error' } } },
          ],
        },
      }),
    );

    expect(compiled.query).toMatch(
      /FROM mastra_trace_roots r\s+WHERE startedAt >= \{trace_query_1:[^}]+\}\s+AND startedAt < \{trace_query_2:[^}]+\}\s+ORDER BY startedAt, traceId, spanId,/,
    );
  });

  it('scopes root_scope and related CTEs to the tenant with named parameters', () => {
    const request = parseTraceQueryRequest({
      timeRange: TIME_RANGE,
      where: { scores: { some: { op: 'exists', path: 'score' } } },
    });
    const compiled = compileClickHouseTraceQueryKeys(
      planTraceQuery(request, { scope: { organizationId: 'org-1', resourceId: 'res-1' } }),
    );

    // The related-scores CTE wraps a FINAL subquery, so check the tenant condition once for
    // root_scope and once for current_scores by position rather than by CTE boundary.
    const rootStart = compiled.query.indexOf('root_scope AS (');
    const scoresStart = compiled.query.indexOf('current_scores AS (');
    expect(rootStart).toBeGreaterThan(-1);
    expect(scoresStart).toBeGreaterThan(rootStart);
    const rootScope = compiled.query.slice(rootStart, scoresStart);
    // root_scope reads the window's roots once, with the tenant conditions.
    expect(rootScope.match(/AND organizationId = \{trace_query_\d+:String\}/g)).toHaveLength(1);
    expect(rootScope.match(/AND resourceId = \{trace_query_\d+:String\}/g)).toHaveLength(1);
    const scores = compiled.query.slice(scoresStart);
    for (const cte of [rootScope, scores]) {
      expect(cte).toMatch(/AND organizationId = \{trace_query_\d+:String\}/);
      expect(cte).toMatch(/AND resourceId = \{trace_query_\d+:String\}/);
    }
    expect(compiled.query).not.toContain('org-1');
    expect(Object.values(compiled.query_params)).toEqual(expect.arrayContaining(['org-1', 'res-1']));
  });

  it('emits no tenant conditions for an unscoped plan', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({ where: { scores: { some: { op: 'exists', path: 'score' } } } }),
    );

    expect(compiled.query).not.toContain('organizationId =');
    expect(compiled.query).not.toContain('resourceId =');
  });

  it('reads one root per trace and tests span existence without relying on background merges', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({
        where: {
          spans: { some: { op: 'exists', path: 'error' } },
        },
      }),
    );

    expect(compiled.query).toContain('FROM mastra_trace_roots');
    expect(compiled.query).toContain('FROM mastra_span_events');
    expect(compiled.query).not.toContain('WHERE parentSpanId IS NULL');
    // One root per trace: root_scope is the window's root rows, with no current-root re-read.
    expect(compiled.query).not.toContain('current_roots');
    expect(compiled.query).not.toContain('OVER (PARTITION BY traceId)');
    // Unmerged versions of a root collapse to the current one, before any filter.
    expect(compiled.query).toContain(
      `ORDER BY startedAt, traceId, spanId, ${ROOT_VERSION_ORDER}\n    LIMIT 1 BY traceId`,
    );
    // Span relations are existence checks, which duplicate span copies cannot change.
    expect(compiled.query).not.toContain('LIMIT 1 BY dedupeKey');
    expect(compiled.query).toMatch(
      /root_scope AS \(\s+SELECT \*\s+FROM mastra_trace_roots r\s+WHERE startedAt >= \{trace_query_1:DateTime64\(3, 'UTC'\)\}/,
    );
    expect(compiled.query).not.toMatch(/\bingestionVersion\b|\bisPending\b|\bFINAL\b|\bOPTIMIZE\b/);
  });

  it('uses trace_roots and emits one reusable reconstruction per referenced collection', () => {
    const spanClause = {
      spans: { some: { op: 'eq', left: { path: 'spanType' }, right: { literal: 'tool_call' } } },
    };
    const scoreClause = {
      scores: { some: { op: 'lt', left: { path: 'score' }, right: { literal: 0.6 } } },
    };
    const traceOnly = compileClickHouseTraceQueryKeys(plan()).query;
    const spanOnly = compileClickHouseTraceQueryKeys(plan({ where: spanClause })).query;
    const scoreOnly = compileClickHouseTraceQueryKeys(plan({ where: scoreClause })).query;
    const repeated = compileClickHouseTraceQueryKeys(
      plan({ where: { op: 'and', args: [spanClause, spanClause, scoreClause, scoreClause] } }),
    ).query;

    for (const query of [traceOnly, scoreOnly]) {
      // One read of the window's roots.
      expect(query.match(/FROM mastra_trace_roots/g)).toHaveLength(1);
    }
    // Span existence checks are seeded with the window's traces rather than root_scope.
    for (const query of [spanOnly, repeated]) {
      expect(query.match(/FROM mastra_trace_roots/g)).toHaveLength(2);
      expect(query).toMatch(
        /FROM mastra_span_events\s+WHERE isNotNull\(traceId\)\s+AND traceId IN \(\s+SELECT traceId\s+FROM mastra_trace_roots w/,
      );
    }
    expect(traceOnly).not.toContain('mastra_span_events');
    expect(traceOnly).not.toContain('mastra_score_events');
    expect(spanOnly.match(/current_spans AS/g)).toHaveLength(1);
    expect(spanOnly.match(/FROM mastra_span_events/g)).toHaveLength(1);
    expect(spanOnly).not.toContain('current_scores AS');
    expect(spanOnly).not.toContain('mastra_score_events');
    expect(scoreOnly).not.toContain('score_ids_in_root_scope AS');
    expect(scoreOnly.match(/current_scores AS/g)).toHaveLength(1);
    expect(scoreOnly.match(/FROM mastra_score_events_current/g)).toHaveLength(1);
    expect(scoreOnly).not.toContain('FROM mastra_score_events FINAL');
    expect(scoreOnly).not.toContain('current_spans AS');
    expect(scoreOnly).not.toContain('mastra_span_events');
    expect(repeated.match(/current_spans AS/g)).toHaveLength(1);
    expect(repeated.match(/current_scores AS/g)).toHaveLength(1);
    expect(repeated.match(/FROM current_spans s/g)).toHaveLength(2);
    expect(repeated.match(/FROM current_scores s/g)).toHaveLength(2);
  });

  it('compiles typed feedback relations with one set-based membership check per clause', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({
        where: {
          op: 'and',
          args: [
            {
              feedback: {
                some: {
                  op: 'and',
                  args: [
                    { op: 'eq', left: { path: 'feedbackType' }, right: { literal: "rating' OR 1" } },
                    { op: 'lt', left: { path: 'value' }, right: { literal: 0 } },
                    { op: 'gte', left: { path: 'timestamp' }, right: { literal: '2026-01-01T14:00:00+02:00' } },
                    { op: 'exists', path: 'value' },
                    { op: 'exists', path: 'comment' },
                  ],
                },
              },
            },
            { feedback: { none: { op: 'in', value: { path: 'value' }, set: ['bad', 'worse'] } } },
          ],
        },
      }),
    );

    expect(compiled.query.match(/current_feedback AS/g)).toHaveLength(1);
    expect(compiled.query.match(/FROM current_feedback s/g)).toHaveLength(2);
    expect(compiled.query).toContain('isNotNull(s.traceId)');
    expect(compiled.query).toContain('SELECT s.traceId FROM current_feedback s');
    expect(compiled.query).toMatch(/s\.valueNumber < \{trace_query_\d+:Float64\}/);
    expect(compiled.query).toMatch(/s\.valueString IN \(\{trace_query_\d+:String\}/);
    expect(compiled.query).toContain('(isNotNull(s.valueString) OR isNotNull(s.valueNumber))');
    expect(compiled.query).toContain(`WHERE feedbackId IN (
        SELECT feedbackId
        FROM mastra_feedback_events
        WHERE traceId IN (SELECT traceId FROM root_scope)
      )
      ORDER BY feedbackId, writeVersion DESC, timestamp DESC
      LIMIT 1 BY feedbackId
    ) AS current
    WHERE isNotNull(traceId)
      AND traceId IN (SELECT traceId FROM root_scope)`);
    expect(compiled.query).not.toContain("rating' OR 1");
    expect(Object.values(compiled.query_params)).toContain("rating' OR 1");
    expect(Object.values(compiled.query_params)).toContain('2026-01-01 12:00:00.000');
  });

  it('emits feedback scope only when referenced', () => {
    const traceOnly = compileClickHouseTraceQueryKeys(plan()).query;
    const feedbackOnly = compileClickHouseTraceQueryKeys(
      plan({ where: { feedback: { some: { op: 'exists', path: 'value' } } } }),
    ).query;

    expect(traceOnly).not.toContain('current_feedback AS');
    expect(traceOnly).not.toContain('mastra_feedback_events');
    expect(feedbackOnly.match(/current_feedback AS/g)).toHaveLength(1);
  });

  it('uses total nullable semantics for negative predicates', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({ where: { op: 'ne', left: { path: 'threadId' }, right: { literal: 'excluded' } } }),
    );

    expect(compiled.query).toMatch(/ifNull\(r\.threadId != \{trace_query_3:String\}, 1\)/);
  });

  it('compiles tag predicates against the non-nullable root array', () => {
    const compiled = compileClickHouseTraceQueryKeys(
      plan({
        where: {
          op: 'and',
          args: [
            { op: 'includes', path: 'tags', value: 'alpha' },
            { op: 'notIncludes', path: 'tags', value: 'beta' },
            { op: 'exists', path: 'tags' },
            { op: 'notExists', path: 'tags' },
          ],
        },
      }),
    );

    expect(compiled.query).toContain('has(r.tags, {trace_query_3:String})');
    expect(compiled.query).toContain('notEmpty(r.tags) AND NOT has(r.tags, {trace_query_4:String})');
    expect(compiled.query).toContain('(notEmpty(r.tags))');
    expect(compiled.query).toContain('(empty(r.tags))');
    expect(compiled.query).not.toMatch(/is(Not)?Null\(r\.tags\)/);
    expect(compiled.query_params).toMatchObject({ trace_query_3: 'alpha', trace_query_4: 'beta' });
  });

  it('discovers tag values one row per distinct tag per root', () => {
    const compiled = compileClickHouseTraceQueryValues(
      planTraceQueryValues(
        parseGetTraceQueryValuesArgs({ timeRange: TIME_RANGE, predicateScope: 'trace', path: 'tags', search: 'al' }),
      ),
    );

    expect(compiled.query).toContain('SELECT toString(arrayJoin(arrayDistinct(r.tags))) AS value FROM root_scope r');
    expect(compiled.query).toContain('positionCaseInsensitiveUTF8(value, {trace_query_3:String}) > 0');
    expect(compiled.query).toContain('ORDER BY count DESC, value ASC');
    expect(compiled.query_params).toMatchObject({ trace_query_3: 'al' });
  });

  it('matches the requested keyset order and always ties on traceId ascending', () => {
    const first = plan({ orderBy: [{ field: 'endedAt', direction: 'desc' }], page: { limit: 2 } });
    const after = plan({
      orderBy: [{ field: 'endedAt', direction: 'desc' }],
      page: {
        limit: 2,
        after: encodeTraceQueryCursor(first, {
          result: 'traces',
          sortValue: '2026-01-01T12:00:00.000Z',
          traceId: 'trace-b',
        }),
      },
    });
    const keys = compileClickHouseTraceQueryKeys(after);

    expect(keys.query).toContain('endedAt AS sortValue');
    expect(keys.query).toContain('ORDER BY sortValue DESC NULLS LAST, traceId ASC');
    expect(keys.query).toContain('traceId > {trace_query_4:String}');
    expect(Object.values(keys.query_params).at(-1)).toBe(3);
    // Candidates hold one current root per trace, so the cursor applies to that root's sort value.
    expect(keys.query).toMatch(/FROM candidates\nWHERE \(sortValue < \{trace_query_\d+:DateTime64/);
    expect(keys.query).toMatch(/sortValue = \{trace_query_\d+:DateTime64\(3, 'UTC'\)\} AND traceId > \{/);
    expect(keys.query).not.toMatch(/WHERE \(endedAt </);
  });

  it('compiles keyset and page lists only as keys and rows-by-key statements', () => {
    expect(() => compileClickHouseTraceQuery(plan())).toThrow('compileClickHouseTraceQueryKeys');
    expect(() => compileClickHouseTraceQuery(plan({ pagination: { page: 0, perPage: 10 } }))).toThrow(
      'compileClickHouseTraceQueryKeys',
    );
  });

  it('lists a delta trace with several candidate rows under the same row on every poll', () => {
    const after = encodeTraceQueryDeltaCursor(
      plan({ mode: 'delta' }),
      'clickhouse',
      JSON.stringify({ cursorId: '0', traceId: '' }),
    );
    // Candidates already hold one current root per trace, so delta needs no per-trace pick.
    const compiled = compileClickHouseTraceQuery(plan({ mode: 'delta', after })).query;
    expect(compiled).toContain(`ORDER BY startedAt, traceId, spanId, ${ROOT_VERSION_ORDER}\n    LIMIT 1 BY traceId`);
    expect(compiled).toMatch(/ORDER BY d\.latestCursorId ASC, c\.traceId ASC\nLIMIT \{trace_query_\d+:UInt64\}$/);
  });

  it("looks up each listed row's payload by that row's own identity and tenant", () => {
    const compiled = compileClickHouseTraceRootPayloads(
      [
        {
          traceId: 'trace-a',
          dedupeKey: 'trace-a:root',
          startedAt: '2026-01-01T12:00:00.000Z',
          endedAt: '2026-01-01T12:00:01.000Z',
          organizationId: 'org-1',
          resourceId: null,
        },
      ],
      undefined,
      'previewPayloads',
    );
    expect(compiled.query).toContain(
      "WHERE (startedAt, traceId, dedupeKey, endedAt, ifNull(organizationId, ''), isNull(organizationId), ifNull(resourceId, ''), isNull(resourceId)) IN (",
    );
    expect(compiled.query).toContain('LIMIT 1 BY traceId, dedupeKey, organizationId, resourceId');
    expect(compiled.query).toContain(', 0, {trace_query_6:String}, 1)');
    expect(compiled.query_params).toMatchObject({
      trace_query_2: 'trace-a',
      trace_query_3: 'trace-a:root',
      trace_query_5: 'org-1',
      trace_query_6: '',
    });
  });

  it('compiles grouped queries as distinct non-null thread IDs', () => {
    const compiled = compileClickHouseTraceQuery(plan({ group: { by: ['threadId'] }, page: { limit: 4 } }));

    expect(compiled.query).toContain('WHERE isNotNull(threadId)');
    expect(compiled.query).toContain('GROUP BY threadId');
    expect(compiled.query).toContain('ORDER BY threadId ASC');
    expect(Object.values(compiled.query_params).at(-1)).toBe(5);
  });

  it('compiles numbered pages as a keys statement and a read of those roots by key', () => {
    const pagePlan = plan({
      orderBy: [{ field: 'endedAt', direction: 'asc' }],
      pagination: { page: 2, perPage: 25 },
      where: {
        op: 'and',
        args: [
          { op: 'eq', left: { path: 'entityName' }, right: { literal: 'triage' } },
          { spans: { some: { op: 'exists', path: 'error' } } },
        ],
      },
    });

    const keys = compileClickHouseTraceQueryKeys(pagePlan);
    // The key of each trace's current root, the page by offset, and the total on every row.
    expect(keys.query).toContain('endedAt AS sortValue');
    expect(keys.query).toContain('startedAt AS rootStartedAt, endedAt AS rootEndedAt');
    expect(keys.query).toContain('count() OVER () AS __total');
    expect(keys.query).toMatch(
      /ORDER BY sortValue ASC NULLS LAST, traceId ASC\nLIMIT \{trace_query_\d+:UInt64\} OFFSET \{trace_query_\d+:UInt64\}$/,
    );
    expect(Object.values(keys.query_params).slice(-2)).toEqual([25, 50]);
    // No blob columns are read to pick the page.
    expect(keys.query).not.toMatch(/\bmetadata|\binput\b/);
    expect(keys.sharedSnapshot).toBe(true);

    const rows = compileClickHouseTraceRowsByKey(pagePlan, [
      {
        traceId: 'trace-a',
        dedupeKey: 'trace-a:root-a',
        sortValue: '2026-01-01T12:00:00.000Z',
        rootStartedAt: '2026-01-01T11:00:00.000Z',
        rootEndedAt: '2026-01-01T12:00:00.000Z',
      },
    ]);
    // The keyed roots by full key, with their payloads; root conjuncts are re-applied, relations aren't.
    expect(rows.query).toMatch(
      /WHERE \(r\.startedAt, r\.traceId, r\.dedupeKey, r\.endedAt\) IN \(\(\{trace_query_1:DateTime64\(3, 'UTC'\)\}, \{trace_query_2:String\}, \{trace_query_3:String\}, \{trace_query_4:DateTime64\(3, 'UTC'\)\}\)\)/,
    );
    expect(rows.query).toContain('r.metadataRaw AS metadata');
    expect(rows.query).toContain('AND (ifNull(r.entityName =');
    expect(rows.query).not.toContain('mastra_span_events');
    expect(rows.query).toContain('LIMIT 1 BY traceId');
    expect(rows.query_params).toMatchObject({
      trace_query_1: '2026-01-01 11:00:00.000',
      trace_query_2: 'trace-a',
      trace_query_3: 'trace-a:root-a',
      trace_query_4: '2026-01-01 12:00:00.000',
    });

    const total = compileClickHouseTraceQueryTotal(pagePlan);
    expect(total.query).toContain('SELECT uniqExact(traceId) AS traces');
    expect(total.query).not.toMatch(/\bmetadata|\binput\b/);
  });

  it('compiles thread qualification over full eligible roots with dependencies from both scopes', () => {
    const metadataKey = ` actor'role `;
    const metadataValue = `clinician' OR TRUE`;
    const compiled = compileClickHouseThreadQuery(
      threadPlan({
        traces: {
          timeRange: TIME_RANGE,
          where: { spans: { some: { op: 'eq', left: { path: 'name' }, right: { literal: 'medication_lookup' } } } },
        },
        where: {
          op: 'and',
          args: [
            {
              traces: {
                some: {
                  op: 'and',
                  args: [
                    { op: 'eq', left: { path: `metadata.${metadataKey}` }, right: { literal: metadataValue } },
                    { scores: { some: { op: 'lt', left: { path: 'score' }, right: { literal: 0.6 } } } },
                  ],
                },
              },
            },
            {
              traces: {
                none: {
                  feedback: {
                    some: { op: 'eq', left: { path: 'feedbackType' }, right: { literal: 'clinical-review' } },
                  },
                },
              },
            },
          ],
        },
        page: { limit: 4 },
      }),
    );

    expect(compiled.query.match(/current_spans AS/g)).toHaveLength(1);
    expect(compiled.query.match(/current_scores AS/g)).toHaveLength(1);
    expect(compiled.query.match(/current_feedback AS/g)).toHaveLength(1);
    expect(compiled.query.match(/FROM mastra_trace_roots/g)).toHaveLength(2);
    expect(compiled.query).toContain('FROM mastra_feedback_events FINAL');
    expect(compiled.query).toContain('eligible_roots AS');
    expect(compiled.query).toContain('SELECT *\n    FROM root_scope r');
    expect(compiled.query).toContain('SELECT r.threadId FROM eligible_roots r');
    expect(compiled.query).toContain('t.threadId IN (');
    expect(compiled.query).not.toContain('EXISTS (');
    expect(compiled.query).not.toContain(metadataKey);
    expect(compiled.query).not.toContain(metadataValue);
    expect(Object.values(compiled.query_params)).toEqual([
      '2026-01-01 00:00:00.000',
      '2026-01-02 00:00:00.000',
      'medication_lookup',
      metadataKey,
      metadataValue,
      0.6,
      'clinical-review',
      5,
    ]);
  });

  it('applies the thread cursor after qualification and fetches one lookahead row', () => {
    const first = threadPlan({ page: { limit: 1 } });
    const after = threadPlan({
      page: {
        limit: 1,
        after: encodeTraceQueryCursor(first, { result: 'threads', threadId: 'thread-1' }),
      },
    });
    const compiled = compileClickHouseThreadQuery(after);

    expect(compiled.query).toContain('FROM qualified_threads\nWHERE threadId > {trace_query_3:String}');
    expect(compiled.query).toContain('ORDER BY threadId ASC');
    expect(Object.values(compiled.query_params)).toEqual([
      '2026-01-01 00:00:00.000',
      '2026-01-02 00:00:00.000',
      'thread-1',
      2,
    ]);
  });

  it('fails closed when a trusted plan contains an unmapped field', () => {
    const trusted = plan({ where: { op: 'eq', left: { path: 'traceId' }, right: { literal: 'trace-a' } } });
    const invalid = {
      ...trusted,
      where: { type: 'comparison', field: 'rawSql', operator: 'eq', value: 'x' },
    } as unknown as TrustedTraceQueryPlan;

    expect(() => compileClickHouseTraceQueryKeys(invalid)).toThrow('Unsupported trusted trace-query field');

    const thread = threadPlan({
      where: { traces: { some: { op: 'eq', left: { path: 'traceId' }, right: { literal: 'trace-a' } } } },
    });
    const invalidThread = {
      ...thread,
      where: {
        type: 'relation',
        collection: 'traces',
        quantifier: 'some',
        predicate: { type: 'comparison', field: 'rawSql', operator: 'eq', value: 'x' },
      },
    } as unknown as TrustedThreadQueryPlan;
    expect(() => compileClickHouseThreadQuery(invalidThread)).toThrow('Unsupported trusted trace-query field');
  });

  it('fails closed when a trusted plan contains an unmapped order field', () => {
    const trusted = plan();
    const invalid = {
      ...trusted,
      orderBy: { ...trusted.orderBy, field: 'endedAt DESC; DROP TABLE mastra_trace_roots' },
    } as unknown as TrustedTraceQueryPlan;

    expect(() => compileClickHouseTraceQueryKeys(invalid)).toThrow('Unsupported trusted trace-query field');
  });

  it('returns fixed records and computes the next cursor from the last visible row', async () => {
    const query = mockTraceStatements({
      traces: 2,
      rows: [traceRow('trace-a', '2026-01-01T12:00:00.000Z'), traceRow('trace-b', '2026-01-01T11:00:00.000Z')],
    });
    const response = await queryTraces({ query } as unknown as ClickHouseClient, plan({ page: { limit: 1 } }), 15_000);

    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        clickhouse_settings: expect.objectContaining({
          max_execution_time: 15,
          enable_shared_storage_snapshot_in_query: 1,
        }),
      }),
    );
    // The page's keys (with one look-ahead trace), then the rows of the visible trace only.
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]![0].query).toContain('r.metadataRaw AS metadata');
    expect(Object.values(query.mock.calls[1]![0].query_params)).toContain('trace-a');
    expect(Object.values(query.mock.calls[1]![0].query_params)).not.toContain('trace-b');
    expect(response).toMatchObject({
      traces: [{ traceId: 'trace-a', rootSpanId: 'root-trace-a', status: 'success' }],
      page: { next: expect.any(String) },
    });
    expect(Object.keys(response.traces[0]!)).toHaveLength(23);
    expect(response.traces[0]).toMatchObject({
      name: 'Agent run',
      timeToFirstChunkMs: 300,
      timeToFirstTokenMs: 200,
      outcome: null,
      stopReason: null,
      stopReasonContext: null,
      entityId: 'agent-1',
      parentSpanId: null,
      createdAt: '2026-01-01T12:00:00.000Z',
      metadata: { customer: { id: 'customer-1' }, count: 2 },
      inputPreview: 'Help with my order',
    });
    expect(response.traces[0]).not.toHaveProperty('input');
  });

  it('builds the keyset cursor from the keys when a merge leaves the rows short', async () => {
    const rows = [
      traceRow('trace-a', '2026-01-01T12:00:00.000Z'),
      traceRow('trace-b', '2026-01-01T11:00:00.000Z'),
      traceRow('trace-c', '2026-01-01T10:00:00.000Z'),
    ];
    const short = await queryTraces(
      { query: mockTraceStatements({ traces: 3, rows, merged: ['trace-b'] }) } as unknown as ClickHouseClient,
      plan({ page: { limit: 2 } }),
      15_000,
    );
    expect(short.traces.map(trace => trace.traceId)).toEqual(['trace-a']);
    // The page's last key, not the last returned row.
    expect(decodeCursorValues(short.page.next!)).toEqual({
      result: 'traces',
      sortValue: '2026-01-01T11:00:00.000Z',
      traceId: 'trace-b',
    });

    const empty = await queryTraces(
      {
        query: mockTraceStatements({ traces: 3, rows, merged: ['trace-a', 'trace-b'] }),
      } as unknown as ClickHouseClient,
      plan({ page: { limit: 2 } }),
      15_000,
    );
    expect(empty.traces).toEqual([]);
    expect(decodeCursorValues(empty.page.next!)).toMatchObject({ traceId: 'trace-b' });
  });

  it('returns null for absent optional root span details', async () => {
    const query = mockTraceStatements({
      traces: 1,
      rows: [
        {
          ...traceRow('trace-a', '2026-01-01T12:00:00.000Z'),
          entityId: null,
          metadata: null,
          input: null,
          inputPreview: '',
          outputPreview: '',
          errorPreview: '',
          timeToFirstChunkMs: null,
          timeToFirstTokenMs: null,
        },
      ],
    });
    const response = await queryTraces({ query } as unknown as ClickHouseClient, plan(), 15_000);

    expect(response.traces[0]).toMatchObject({
      name: 'Agent run',
      timeToFirstChunkMs: null,
      timeToFirstTokenMs: null,
      entityId: null,
      parentSpanId: null,
      metadata: null,
      inputPreview: null,
    });
    expect(response.page.next).toBeNull();
  });

  it('builds previews from the payloads only for rows stored without them', async () => {
    const query = mockTraceStatements({
      traces: 2,
      rows: [
        {
          ...traceRow('trace-a', '2026-01-01T12:00:00.000Z'),
          inputPreview: 'Stored preview',
          outputPreview: 'Stored output',
        },
        {
          ...traceRow('trace-b', '2026-01-01T11:00:00.000Z'),
          inputPreview: null,
          outputPreview: null,
          errorPreview: null,
          output: JSON.stringify({ text: 'Your order shipped' }),
          error: JSON.stringify({ message: 'Late delivery' }),
        },
      ],
    });
    const response = await queryTraces({ query } as unknown as ClickHouseClient, plan(), 15_000);

    // Keys, rows by key, then the payloads of the row without stored previews.
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[1]![0].query).toContain('r.inputPreview AS inputPreview');
    expect(query.mock.calls[1]![0].query).toContain('r.errorPreview AS errorPreview');
    expect(query.mock.calls[1]![0].query).not.toMatch(/\b(input|output)\b/);
    expect(query.mock.calls[2]![0].query).toMatch(
      /^SELECT traceId, spanId AS rootSpanId, dedupeKey, organizationId, resourceId, input, output, error\n/,
    );
    expect(Object.values(query.mock.calls[2]![0].query_params)).toContain('trace-b');
    expect(Object.values(query.mock.calls[2]![0].query_params)).not.toContain('trace-a');
    expect(
      response.traces.map(({ inputPreview, outputPreview, errorPreview }) => [
        inputPreview,
        outputPreview,
        errorPreview,
      ]),
    ).toEqual([
      ['Stored preview', 'Stored output', null],
      ['Help with my order', 'Your order shipped', 'Late delivery'],
    ]);
  });

  it('returns exact list-compatible pagination metadata and fetches payloads for the page only', async () => {
    const query = mockTraceStatements({ traces: 3, rows: [traceRow('trace-c', '2026-01-01T10:00:00.000Z')] });
    const response = await queryTraces(
      { query } as unknown as ClickHouseClient,
      plan({ pagination: { page: 1, perPage: 2 } }),
      15_000,
    );

    // The page's keys and total, then the page's rows (with payloads) by key.
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]![0].clickhouse_settings).toMatchObject({ max_execution_time: 15 });
    expect(query.mock.calls[1]![0].query).toContain('WHERE (r.startedAt, r.traceId, r.dedupeKey, r.endedAt) IN (');
    expect(Object.values(query.mock.calls[1]![0].query_params)).toEqual([
      '2026-01-01 10:00:00.000',
      'trace-c',
      'trace-c:root-trace-c',
      '2026-01-01 10:00:01.000',
    ]);
    expect(response).toMatchObject({
      traces: [{ traceId: 'trace-c', metadata: { customer: { id: 'customer-1' }, count: 2 } }],
      pagination: { total: 3, page: 1, perPage: 2, hasMore: false },
    });
    expect(response.traces?.[0]?.inputPreview).toBeTruthy();
    expect(response).not.toHaveProperty('page');
  });

  it.each([
    ['empty', 0, 0],
    ['out-of-range', 3, 6],
  ])('preserves totals for %s pages without trace rows', async (_case, page, total) => {
    const query = mockTraceStatements({ traces: total, rows: [] });

    const response = await queryTraces(
      { query } as unknown as ClickHouseClient,
      plan({ pagination: { page, perPage: 2 } }),
      15_000,
    );

    // No keys on the page: the first page's keys carry the (zero) total; a later page asks for the
    // total separately. No rows are read either way.
    expect(query).toHaveBeenCalledTimes(page === 0 ? 1 : 2);
    if (page > 0) expect(query.mock.calls[1]![0].query).toContain('uniqExact(traceId) AS traces');
    expect(response).toEqual({
      traces: [],
      pagination: { total, page, perPage: 2, hasMore: false },
    });
  });

  it('reuses the execution timeout and returns fixed thread identities with a next cursor', async () => {
    const json = vi.fn().mockResolvedValue([{ threadId: 'thread-1' }, { threadId: 'thread-2' }]);
    const query = vi.fn().mockResolvedValue({ json });

    const response = await queryThreads(
      { query } as unknown as ClickHouseClient,
      threadPlan({ page: { limit: 1 } }),
      15_000,
    );

    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ clickhouse_settings: expect.objectContaining({ max_execution_time: 15 }) }),
    );
    expect(response).toEqual({ threads: [{ threadId: 'thread-1' }], page: { next: expect.any(String) } });
    expect(Object.keys(response.threads[0]!)).toEqual(['threadId']);
  });

  it('normalizes ClickHouse execution timeouts without exposing driver details', async () => {
    const driverError = Object.assign(new Error('Timeout exceeded while reading secret query'), { code: '159' });
    const query = vi.fn().mockRejectedValue(driverError);

    await expect(queryTraces({ query } as unknown as ClickHouseClient, plan(), 1)).rejects.toEqual(
      expect.objectContaining<Partial<TraceQueryExecutionError>>({
        code: 'TRACE_QUERY_EXECUTION_TIMEOUT',
        message: 'The query exceeded its execution timeout',
      }),
    );
  });

  it('compiles against the existing completion-only schema', () => {
    for (const ddl of [SPAN_EVENTS_DDL, TRACE_ROOTS_DDL, TRACE_BRANCHES_DDL, SCORE_EVENTS_DDL]) {
      expect(ddl).not.toMatch(/\bingestionVersion\b|\bisPending\b|ReplacingMergeTree\s*\(/);
    }

    const compiled = compileClickHouseTraceQueryKeys(
      plan({ where: { spans: { some: { op: 'exists', path: 'error' } } } }),
    );
    expect(compiled.query).not.toMatch(/\bingestionVersion\b|\bisPending\b/);
  });
});

/**
 * Answers each `queryTraces()` statement by its SQL: the total-and-bound statement, the narrow
 * list, and the payload lookup for the listed rows.
 */
function mockTraceStatements({
  traces,
  rows,
  deltaHead,
  merged = [],
}: {
  traces: number;
  rows: Array<Record<string, unknown>>;
  deltaHead?: { cursorId: string; traceId: string };
  /** Traces whose rows a merge removed between the keys statement and the rows-by-key read. */
  merged?: string[];
}) {
  return vi.fn(async ({ query, query_params }: { query: string; query_params: Record<string, unknown> }) => ({
    json: async () => {
      if (query.includes('_delta ORDER BY cursorId DESC')) return deltaHead ? [deltaHead] : [];
      // Keyset / page: the page's root keys with the total, the total alone, then the keyed rows.
      if (query.includes(' AS __total')) {
        return rows.map(row => ({
          traceId: row.traceId,
          dedupeKey: row.dedupeKey,
          sortValue: row.startedAt,
          rootStartedAt: row.startedAt,
          rootEndedAt: row.endedAt,
          __total: String(traces),
        }));
      }
      if (query.includes('uniqExact(traceId) AS traces')) return [{ traces: String(traces) }];
      const requested = new Set(Object.values(query_params));
      // Rows written before the stored preview existed: `input` for those rows only.
      if (query.includes('resourceId, input, output, error\n')) {
        return rows
          .filter(row => requested.has(row.traceId))
          .map(({ traceId, rootSpanId, dedupeKey, organizationId, resourceId, input, output, error }) => ({
            traceId,
            rootSpanId,
            dedupeKey,
            organizationId,
            resourceId,
            input,
            output,
            error,
          }));
      }
      if (query.includes('r.metadataRaw AS metadata')) {
        return rows
          .filter(row => requested.has(row.traceId) && !merged.includes(row.traceId as string))
          .map(({ input: _input, output: _output, error: _error, ...row }) => row);
      }
      // Delta: the narrow list, then the payloads of its visible rows.
      if (query.includes('metadataRaw AS metadata')) {
        return rows.map(
          ({
            traceId,
            rootSpanId,
            dedupeKey,
            organizationId,
            resourceId,
            metadata,
            inputPreview,
            outputPreview,
            errorPreview,
          }) => ({
            traceId,
            rootSpanId,
            dedupeKey,
            organizationId,
            resourceId,
            metadata,
            inputPreview,
            outputPreview,
            errorPreview,
          }),
        );
      }
      return rows.map(
        ({
          metadata: _metadata,
          input: _input,
          output: _output,
          error: _error,
          inputPreview: _inputPreview,
          outputPreview: _outputPreview,
          errorPreview: _errorPreview,
          ...row
        }) => row,
      );
    },
  }));
}

function traceRow(traceId: string, startedAt: string) {
  return {
    traceId,
    rootSpanId: `root-${traceId}`,
    dedupeKey: `${traceId}:root-${traceId}`,
    organizationId: null as string | null,
    name: 'Agent run',
    entityId: 'agent-1',
    parentSpanId: null,
    metadata: JSON.stringify({ customer: { id: 'customer-1' }, count: 2 }),
    input: JSON.stringify({ messages: [{ role: 'user', content: 'Help with my order' }] }),
    inputPreview: 'Help with my order' as string | null,
    outputPreview: '' as string | null,
    output: null as string | null,
    error: null as string | null,
    errorPreview: '' as string | null,
    threadId: null,
    resourceId: null,
    startedAt,
    endedAt: new Date(new Date(startedAt).getTime() + 1_000).toISOString(),
    entityName: null,
    entityType: null,
    environment: null,
    status: 'success',
    timeToFirstChunkMs: 300 as number | null,
    timeToFirstTokenMs: 200 as number | null,
  };
}

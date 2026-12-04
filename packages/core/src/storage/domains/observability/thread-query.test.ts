import { describe, expect, it } from 'vitest';
import {
  encodeThreadQueryCursor,
  planThreadRowsQuery,
  threadQueryRequestSchema,
  threadQueryRowSchema,
} from './thread-query';
import { queryThreadsInputSchema } from './trace-query';
import { planThreadQuery } from './trace-query-plan';

const range = { from: '2026-10-01T00:00:00Z', to: '2026-10-02T00:00:00Z' };
const request = { timeRange: { traces: range } };
const scope = { organizationId: 'org', resourceId: 'resource' };

describe('thread row contract', () => {
  it('requires exactly one positive time selector and defaults to last activity', () => {
    expect(planThreadRowsQuery(request)).toMatchObject({
      result: 'threadRows',
      orderBy: { field: 'endedAt', direction: 'desc' },
      limit: 25,
    });
    for (const timeRange of [
      {},
      { traces: range, threads: { ...range, field: 'endedAt' } },
      { traces: { ...range, to: range.from } },
      { threads: range },
    ]) {
      expect(threadQueryRequestSchema.safeParse({ timeRange }).success).toBe(false);
    }
    expect(planThreadRowsQuery({ timeRange: { threads: { ...range, field: 'startedAt' } } }).timeRange).toMatchObject({
      mode: 'threads',
      field: 'startedAt',
    });
  });

  it('allows pages of at most 100 threads', () => {
    expect(planThreadRowsQuery({ ...request, page: { limit: 100 } }).limit).toBe(100);
    expect(() => planThreadRowsQuery({ ...request, page: { limit: 101 } })).toThrow();
  });

  it('drops fields a row no longer has, such as model and provider', () => {
    const row = {
      organizationId: 'org',
      threadId: 'thread',
      firstTraceId: 'first',
      lastTraceId: 'last',
      ...Object.fromEntries(
        [
          'resourceId',
          'userId',
          'entityType',
          'entityId',
          'entityName',
          'entityVersionId',
          'runId',
          'sessionId',
          'requestId',
          'serviceName',
          'experimentId',
          'environment',
          'executionSource',
          'timeToFirstChunkMs',
          'inputPreview',
          'outputPreview',
          'errorPreview',
        ].map(field => [field, null]),
      ),
      status: 'success',
      startedAt: range.from,
      endedAt: range.to,
      traceCount: 1,
    };
    expect(threadQueryRowSchema.parse({ ...row, model: 'gpt-4o', provider: 'openai' })).toEqual(row);
  });

  it('accepts time to first token as an optional row field and a numeric predicate', () => {
    const row = threadQueryRowSchema.parse({
      organizationId: 'org',
      threadId: 'thread',
      firstTraceId: 'first',
      lastTraceId: 'last',
      ...Object.fromEntries(
        [
          'resourceId',
          'userId',
          'entityType',
          'entityId',
          'entityName',
          'entityVersionId',
          'runId',
          'sessionId',
          'requestId',
          'serviceName',
          'experimentId',
          'environment',
          'executionSource',
          'timeToFirstChunkMs',
          'inputPreview',
          'outputPreview',
          'errorPreview',
        ].map(field => [field, null]),
      ),
      status: 'success',
      startedAt: range.from,
      endedAt: range.to,
      traceCount: 1,
    });
    expect(threadQueryRowSchema.parse({ ...row, timeToFirstTokenMs: 120 }).timeToFirstTokenMs).toBe(120);
    expect(threadQueryRowSchema.safeParse({ ...row, timeToFirstTokenMs: -1 }).success).toBe(false);
    expect(
      planThreadRowsQuery({
        ...request,
        where: { op: 'gte', left: { path: 'timeToFirstTokenMs' }, right: { literal: 500 } },
      }).where,
    ).toMatchObject({ field: 'timeToFirstTokenMs', operator: 'gte', value: 500 });
  });

  it('keeps legacy identity planning separate from full-history row requests', () => {
    expect(planThreadQuery(queryThreadsInputSchema.parse({ traces: { timeRange: range } }))).toMatchObject({
      result: 'threads',
    });
    expect(() => planThreadRowsQuery({ traces: { timeRange: range } })).toThrow();
    expect(() => planThreadRowsQuery({ ...request, where: { traces: { some: {} } } })).toThrow();
  });

  it('accepts direct context/count predicates but rejects JSON and related search', () => {
    for (const field of ['threadId', 'firstTraceId', 'lastTraceId', 'executionSource', 'requestId']) {
      expect(
        planThreadRowsQuery({ ...request, where: { op: 'eq', left: { path: field }, right: { literal: 'a' } } }).where,
      ).toMatchObject({ field, value: 'a' });
    }
    expect(
      planThreadRowsQuery({ ...request, where: { op: 'gte', left: { path: 'traceCount' }, right: { literal: 3 } } })
        .where,
    ).toMatchObject({ field: 'traceCount', value: 3 });
    for (const field of ['model', 'provider', 'metadata.x', 'inputPreview', 'durationMs']) {
      expect(() =>
        planThreadRowsQuery({ ...request, where: { op: 'eq', left: { path: field }, right: { literal: 'a' } } }),
      ).toThrow();
    }
  });

  it('accepts metadata predicates as top-level and clauses when the host opts in', () => {
    const metadata = { op: 'eq', left: { path: 'metadata.tier' }, right: { literal: 'gold' } };
    const where = {
      op: 'and',
      args: [
        metadata,
        { op: 'and', args: [{ op: 'exists', path: 'metadata.region' }] },
        { op: 'gte', left: { path: 'traceCount' }, right: { literal: 2 } },
      ],
    };
    expect(planThreadRowsQuery({ ...request, where }, { allowMetadataPredicates: true }).where).toMatchObject({
      type: 'boolean',
      operator: 'and',
      args: [
        { field: 'metadata.tier', value: 'gold' },
        { type: 'boolean', args: [{ type: 'presence', field: 'metadata.region' }] },
        { field: 'traceCount', value: 2 },
      ],
    });
    expect(planThreadRowsQuery({ ...request, where: metadata }, { allowMetadataPredicates: true }).where).toMatchObject(
      { field: 'metadata.tier' },
    );
  });

  it.each([
    [
      'or',
      { op: 'or', args: [{ op: 'eq', left: { path: 'metadata.tier' }, right: { literal: 'gold' } }] },
      ['where', 'args', 0, 'left', 'path'],
    ],
    [
      'not',
      { op: 'not', arg: { op: 'eq', left: { path: 'metadata.tier' }, right: { literal: 'gold' } } },
      ['where', 'arg', 'left', 'path'],
    ],
    [
      'and beneath or',
      { op: 'or', args: [{ op: 'and', args: [{ op: 'exists', path: 'metadata.tier' }] }] },
      ['where', 'args', 0, 'args', 0, 'path'],
    ],
  ])('rejects metadata beneath %s in thread predicates', (_label, where, path) => {
    expect(() => planThreadRowsQuery({ ...request, where }, { allowMetadataPredicates: true })).toThrowError(
      expect.objectContaining({ issues: [expect.objectContaining({ code: 'invalid_request', path })] }),
    );
  });

  it('rejects invalid metadata keys in thread predicates like trace queries', () => {
    expect(() =>
      planThreadRowsQuery(
        { ...request, where: { op: 'eq', left: { path: 'metadata.a.b' }, right: { literal: 'x' } } },
        { allowMetadataPredicates: true },
      ),
    ).toThrowError(expect.objectContaining({ issues: [expect.objectContaining({ code: 'invalid_metadata_key' })] }));
  });

  it('binds cursors to the mode, window, predicates, order and authorization', () => {
    const plan = planThreadRowsQuery(request, { scope, authorizationBinding: 'grant' });
    const after = encodeThreadQueryCursor(plan, { organizationId: 'org', threadId: 'thread', sortValue: range.from });
    expect(
      planThreadRowsQuery({ ...request, page: { after, limit: 10 } }, { scope, authorizationBinding: 'grant' }).cursor,
    ).toMatchObject({ threadId: 'thread' });
    for (const changed of [
      { timeRange: { threads: { ...range, field: 'endedAt' } } },
      { timeRange: { traces: { ...range, to: '2026-10-03T00:00:00Z' } } },
      { ...request, orderBy: [{ field: 'startedAt', direction: 'asc' }] },
      { ...request, where: { op: 'exists', path: 'userId' } },
    ])
      expect(() =>
        planThreadRowsQuery({ ...changed, page: { after } }, { scope, authorizationBinding: 'grant' }),
      ).toThrow();
    expect(() =>
      planThreadRowsQuery({ ...request, page: { after } }, { scope, authorizationBinding: 'different' }),
    ).toThrow();
    expect(() =>
      planThreadRowsQuery({ ...request, page: { after } }, { scope: { ...scope, resourceId: 'other' } }),
    ).toThrow();
  });
});

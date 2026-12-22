import { Mastra } from '@mastra/core';
import { createScorer } from '@mastra/core/evals';
import { SpanType } from '@mastra/core/observability';
import type { ObservabilityReader } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';
import type { ObservabilityStorage } from '@mastra/core/storage';
import { Observability, TestExporter } from '@mastra/observability';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { MASTRA_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import { dispatchRoute, normalizeQueryParams } from '../server-adapter';
import type { ServerRoute } from '../server-adapter/routes';
import { OBSERVABILITY_ROUTES } from '../server-adapter/routes/observability';
import { createRoute } from '../server-adapter/routes/route-builder';
import {
  DELETE_TRACES_ROUTE,
  GET_TRACE_ROUTE,
  LIST_SCORES_BY_SPAN_ROUTE,
  LIST_SCORES_BY_TRACE_ROUTE,
  LIST_TRACES_LIGHT_ROUTE,
  LIST_TRACES_ROUTE,
  SCORE_TRACES_ROUTE,
} from './observability';
import {
  AGGREGATE_SPANS,
  AGGREGATE_TRACES,
  CREATE_FEEDBACK,
  CREATE_SCORE,
  DELETE_FEEDBACK,
  DELETE_SCORES,
  GET_FEEDBACK,
  GET_TRACE_QUERY_FIELDS,
  GET_TRACE_QUERY_VALUES,
  LIST_FEEDBACK,
  LIST_LOGS,
  LIST_SCORES,
  QUERY_SPANS,
  QUERY_THREADS,
  QUERY_TRACES,
  REPLACE_FEEDBACK,
  UPDATE_FEEDBACK_REVIEW_STATUS,
} from './observability-new-endpoints';
import {
  isObservabilityReaderRoute,
  readerShapes,
  SERVER_CONTEXT_KEYS,
  withObservabilityReader,
} from './observability-reader';

type Mode = 'read' | 'skipped' | 'unsupported';

// Every observability route and what an app with a reader does with it. A new route has to be added
// here, so whether the reader answers it is a reviewed decision. `read` (`reader: true`): the reader
// answers. `skipped`: the route's own handler answers, and for writes the app's exporters carry them to
// the reader's source. `unsupported` (`refuseWithObservabilityReader`): 501, since the reader only reads
// and the route would change the app's own store, which isn't what the reader returns.
const ACCESS: Record<string, Mode> = {
  'GET /observability/traces': 'read',
  'GET /observability/traces/light': 'read',
  'GET /observability/branches': 'read',
  'GET /observability/traces/:traceId/branches/:spanId': 'read',
  'GET /observability/traces/:traceId': 'read',
  'GET /observability/traces/:traceId/light': 'read',
  'GET /observability/traces/:traceId/spans/:spanId': 'read',
  'GET /observability/traces/:traceId/trajectory': 'read',
  // Trace deletion and scoring: unsupported with a reader either way.
  'POST /observability/traces/delete': 'unsupported',
  'POST /observability/traces/score': 'unsupported',
  'GET /observability/traces/:traceId/:spanId/scores': 'read',
  'GET /observability/traces/:traceId/scores': 'read',
  'GET /observability/traces/:traceId/scores/:scoreId': 'read',
  'POST /observability/traces/query': 'read',
  'POST /observability/traces/aggregate': 'read',
  'POST /observability/spans/aggregate': 'read',
  'POST /observability/threads/query': 'read',
  'POST /observability/spans/query': 'read',
  'POST /observability/traces/query/fields': 'read',
  'POST /observability/traces/query/values': 'read',
  'GET /observability/metrics': 'read',
  'GET /observability/logs': 'read',
  'GET /observability/scores': 'read',
  'POST /observability/scores': 'skipped',
  // Signal edits: Mastra Platform accepts them, so a writer could take them later.
  'DELETE /observability/scores': 'unsupported',
  'GET /observability/scores/:scoreId': 'read',
  'POST /observability/scores/aggregate': 'read',
  'POST /observability/scores/breakdown': 'read',
  'POST /observability/scores/timeseries': 'read',
  'POST /observability/scores/percentiles': 'read',
  'GET /observability/feedback': 'read',
  'GET /observability/feedback/:feedbackId': 'read',
  'POST /observability/feedback': 'skipped',
  // Signal edits.
  'PUT /observability/feedback/:feedbackId': 'unsupported',
  'DELETE /observability/feedback': 'unsupported',
  'PATCH /observability/feedback/:feedbackId/review-status': 'unsupported',
  'POST /observability/feedback/aggregate': 'read',
  'POST /observability/feedback/breakdown': 'read',
  'POST /observability/feedback/timeseries': 'read',
  'POST /observability/feedback/percentiles': 'read',
  'POST /observability/metrics/aggregate': 'read',
  'POST /observability/metrics/breakdown': 'read',
  'POST /observability/metrics/timeseries': 'read',
  'POST /observability/metrics/percentiles': 'read',
  'GET /observability/discovery/metric-names': 'read',
  'GET /observability/discovery/metric-label-keys': 'read',
  'GET /observability/discovery/metric-label-values': 'read',
  'GET /observability/discovery/entity-types': 'read',
  'GET /observability/discovery/entity-names': 'read',
  'GET /observability/discovery/service-names': 'read',
  'GET /observability/discovery/environments': 'read',
  'GET /observability/discovery/tags': 'read',
  'GET /observability/capabilities': 'read',
};

const routeName = (route: ServerRoute<any, any, any>) => `${route.method} ${route.path}`;
const routesIn = (mode: Mode) =>
  OBSERVABILITY_ROUTES.filter(route => ACCESS[routeName(route)] === mode).map(
    route => [routeName(route), route] as const,
  );

interface ReaderCall {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
  signal: AbortSignal;
}

const TIMESTAMP = new Date('2026-12-01T10:00:00.000Z');

function setup({
  reader = true,
  respond = () => Response.json({ from: 'reader' }),
  auth,
  studioAuth,
}: {
  reader?: boolean;
  respond?: (request: Request) => Response;
  auth?: unknown;
  studioAuth?: unknown;
} = {}) {
  const calls: ReaderCall[] = [];
  const recordingReader: ObservabilityReader = {
    async handle(request) {
      calls.push({
        method: request.method,
        url: new URL(request.url),
        headers: request.headers,
        body: await request.text(),
        signal: request.signal,
      });
      return respond(request);
    },
  };
  const exporter = new TestExporter();
  const mastra = new Mastra({
    logger: false,
    scorers: { 'always-one': createScorer({ id: 'always-one', description: 'Always 1' }).generateScore(() => 1) },
    ...(auth ? { server: { auth: auth as never } } : {}),
    ...(studioAuth ? { studio: { auth: studioAuth as never } } : {}),
    observability: new Observability({
      configs: { default: { serviceName: 'reader-test', exporters: [exporter] } },
      ...(reader ? { reader: recordingReader } : {}),
    }),
  });
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_USER_KEY, { id: 'user-1' });
  const store = async () => (await mastra.getStorage()!.getStore('observability')) as ObservabilityStorage;
  return { calls, exporter, mastra, requestContext, store };
}

type Setup = ReturnType<typeof setup>;

/** Seeds a trace, a score and a feedback record in the app's own store. */
async function seed(s: Setup) {
  const store = await s.store();
  await store.batchCreateSpans({
    records: [
      {
        traceId: 't1',
        spanId: 's1',
        parentSpanId: null,
        name: 'agent run',
        spanType: SpanType.AGENT_RUN,
        isEvent: false,
        startedAt: TIMESTAMP,
        endedAt: TIMESTAMP,
      },
    ] as never,
  });
  await store.createScore({
    score: { scoreId: 'score-1', traceId: 't1', scorerId: 'accuracy', score: 1, timestamp: TIMESTAMP } as never,
  });
  await store.createFeedback({
    feedback: {
      feedbackId: 'feedback-1',
      traceId: 't1',
      feedbackType: 'thumbs',
      value: 1,
      timestamp: TIMESTAMP,
      reviewStatus: 'needs-review',
    } as never,
  });
  return store;
}

/**
 * Runs the route the way an adapter does for an HTTP request: the request's query, body and path
 * params validated by the route's schemas, then the handler with the server's context.
 */
function send(
  s: Setup,
  route: ServerRoute<any, any, any>,
  {
    path = {},
    query = {},
    body,
    headers,
    abortSignal,
  }: {
    path?: Record<string, string>;
    query?: Record<string, string | string[]>;
    body?: unknown;
    headers?: Record<string, string>;
    abortSignal?: AbortSignal;
  } = {},
) {
  const pathParams = {
    ...Object.fromEntries([...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map(([, name]) => [name, 'x'])),
    ...path,
  };
  const filled = route.path.replace(/:([A-Za-z0-9_]+)\??/g, (_match: string, name: string) =>
    encodeURIComponent(pathParams[name]!),
  );
  const search = new URLSearchParams(
    Object.entries(query).flatMap(([key, value]) => [value].flat().map(item => [key, item])),
  ).toString();
  const request = new Request(`http://localhost/api${filled}${search ? `?${search}` : ''}`, {
    method: route.method,
    headers,
  });
  return dispatchRoute(
    route,
    { pathParams, query, body },
    {
      mastra: s.mastra,
      requestContext: s.requestContext,
      abortSignal: abortSignal ?? new AbortController().signal,
      routePrefix: '/api',
      request,
      registeredTools: {},
      taskStore: undefined,
      waitUntil: () => {},
    },
  );
}

/** Calls the handler directly with `x` for every path param, skipping validation. */
function callHandler(route: ServerRoute<any, any, any>, s: Setup, pathValue = 'x') {
  const pathParams = Object.fromEntries(
    [...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map(([, name]) => [name, pathValue]),
  );
  const path = route.path.replace(/:([A-Za-z0-9_]+)\??/g, 'x');
  return route.handler({
    ...pathParams,
    mastra: s.mastra,
    requestContext: s.requestContext,
    request: new Request(`http://localhost/api${path}`, { method: route.method }),
    routePrefix: '/api',
    abortSignal: new AbortController().signal,
  } as never);
}

// How a Mastra server reads the reader's query: repeated keys as an array, then the route's query schema.
function parsedBack(route: ServerRoute<any, any, any>, call: ReaderCall) {
  const { searchParams } = call.url;
  return route.queryParamSchema!.parseAsync(
    normalizeQueryParams(
      Object.fromEntries([...new Set(searchParams.keys())].map(key => [key, searchParams.getAll(key)])),
    ),
  );
}

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(HTTPException);
  return error as HTTPException;
}

const GET_TRACE_QUERY_FIELDS_BODY_KEYS = ['timeRange', 'predicateScope', 'search', 'limit'];

const feedbackInput = { traceId: 't1', feedbackType: 'thumbs', value: 1 };

describe('observability reader', () => {
  describe('route classification', () => {
    // Without a query schema, the caller's raw query reaches the handler next to the body fields, and
    // could fill an omitted one.
    it.each(routesIn('read').filter(([, route]) => route.method !== 'GET'))(
      '%s ignores query params',
      async (_name, route) => {
        expect(route.queryParamSchema).toBeDefined();
        expect(await route.queryParamSchema!.parseAsync({ search: 'x', 'search[a]': 'b', apiKey: 'k' })).toEqual({});
      },
    );

    // What the route does with a reader set: answered by it, refused with its code, or left to the route.
    async function modeOf(route: ServerRoute<any, any, any>): Promise<Mode> {
      if (isObservabilityReaderRoute(route)) return 'read';
      const error = await callHandler(route, setup()).then(
        () => undefined,
        (e: unknown) => e,
      );
      const body =
        error instanceof HTTPException && error.status === 501 ? await error.getResponse().json() : undefined;
      return body?.code === 'OBSERVABILITY_READER_UNSUPPORTED' ? 'unsupported' : 'skipped';
    }

    // A new route has to be added to the table, so a read route that forgets `reader: true` (it would
    // answer from the app's own storage) or a delete that forgets `refuseWithObservabilityReader` (it would
    // delete only the app's copy) fails here.
    it('matches the reviewed table for every observability route', async () => {
      const actual: Record<string, Mode> = {};
      for (const route of OBSERVABILITY_ROUTES) actual[routeName(route)] = await modeOf(route);
      expect(actual).toEqual(ACCESS);
    });

    it('reads every GET through the reader and refuses every DELETE', async () => {
      for (const route of OBSERVABILITY_ROUTES) {
        if (route.method === 'GET') expect(isObservabilityReaderRoute(route), routeName(route)).toBe(true);
        if (route.method === 'DELETE') expect(await modeOf(route), routeName(route)).toBe('unsupported');
      }
    });

    // Nothing reads a route's schemas when the server is imported, so a schema the reader can't read (e.g. a
    // later `.transform()` on a body) would only show up as a 500 once a reader answers. This keeps CI failing on it.
    it('can read the schemas of every reader route', () => {
      for (const route of OBSERVABILITY_ROUTES.filter(isObservabilityReaderRoute)) {
        expect(() => readerShapes(route), routeName(route)).not.toThrow();
      }
    });
  });

  // The reader sends the route's parsed body (defaults filled in, preprocess steps resolved), and Mastra
  // Platform parses it again with the same `@mastra/core` schemas. So every POST read body has to survive a
  // second parse unchanged. This is the contract for matching versions; version skew is documented, not tested.
  describe('POST read bodies, parsed again by the reader', () => {
    const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
    const filters = { timestamp: { start: '2026-12-01T00:00:00.000Z', end: '2026-12-02T00:00:00.000Z' } };
    const READER_BODIES: Record<string, unknown> = {
      'POST /observability/traces/query': {
        timeRange,
        where: { op: 'in', value: { path: 'rootEntityName' }, set: ['support-agent'] },
      },
      'POST /observability/traces/aggregate': {
        timeRange,
        groupBy: ['rootEntityName'],
        measures: ['count', 'duration.p95'],
      },
      'POST /observability/spans/aggregate': { timeRange, groupBy: ['model'], measures: ['count'] },
      'POST /observability/threads/query': { timeRange: { traces: timeRange } },
      'POST /observability/spans/query': { timeRange },
      'POST /observability/traces/query/fields': { timeRange, predicateScope: 'trace' },
      'POST /observability/traces/query/values': { timeRange, predicateScope: 'trace', path: 'status' },
      'POST /observability/scores/aggregate': { scorerId: 'accuracy', aggregation: 'avg', filters },
      'POST /observability/scores/breakdown': {
        scorerId: 'accuracy',
        aggregation: 'avg',
        groupBy: ['entityName'],
        filters,
      },
      'POST /observability/scores/timeseries': { scorerId: 'accuracy', aggregation: 'avg', interval: '1h', filters },
      'POST /observability/scores/percentiles': {
        scorerId: 'accuracy',
        percentiles: [0.5, 0.95],
        interval: '1h',
        filters,
      },
      'POST /observability/feedback/aggregate': { feedbackType: 'thumbs', aggregation: 'avg', filters },
      'POST /observability/feedback/breakdown': {
        feedbackType: 'thumbs',
        aggregation: 'count',
        groupBy: ['entityName'],
        filters,
      },
      'POST /observability/feedback/timeseries': {
        feedbackType: 'thumbs',
        aggregation: 'avg',
        interval: '1h',
        filters,
      },
      'POST /observability/feedback/percentiles': {
        feedbackType: 'thumbs',
        percentiles: [0.5, 0.95],
        interval: '1h',
        filters,
      },
      'POST /observability/metrics/aggregate': {
        name: ['mastra_model_total_input_tokens'],
        aggregation: 'sum',
        filters,
      },
      'POST /observability/metrics/breakdown': {
        name: ['mastra_model_total_input_tokens'],
        aggregation: 'sum',
        groupBy: ['entityName'],
        filters,
      },
      'POST /observability/metrics/timeseries': {
        name: ['mastra_model_total_input_tokens'],
        aggregation: 'sum',
        interval: '1h',
        filters,
      },
      'POST /observability/metrics/percentiles': {
        name: 'mastra_agent_duration_ms',
        percentiles: [0.5, 0.95],
        interval: '1h',
        filters,
      },
    };

    it('covers every POST read route', () => {
      expect(Object.keys(READER_BODIES).sort()).toEqual(
        routesIn('read')
          .map(([name]) => name)
          .filter(name => name.startsWith('POST '))
          .sort(),
      );
    });

    it.each(routesIn('read').filter(([name]) => name.startsWith('POST ')))(
      '%s sends a body its schema parses again unchanged',
      async (name, route) => {
        const s = setup();
        const body = READER_BODIES[name];
        const result = await send(s, route, { body });

        expect(result).toEqual({ ok: true, result: { from: 'reader' } });
        expect(s.calls).toHaveLength(1);
        const first = await route.bodySchema!.safeParseAsync(body);
        const again = await route.bodySchema!.safeParseAsync(JSON.parse(s.calls[0]!.body));
        expect(first.success).toBe(true);
        expect(again.error?.issues).toBeUndefined();
        expect(again.data).toEqual(first.data);
      },
    );
  });

  describe('read routes', () => {
    it.each(routesIn('read'))('%s is answered by the reader', async (_name, route) => {
      const s = setup();
      const result = await callHandler(route, s);

      expect(result).toEqual({ from: 'reader' });
      expect(s.calls.map(call => `${call.method} ${call.url.pathname}`)).toEqual([
        `${route.method} /api${route.path.replace(/:([A-Za-z0-9_]+)\??/g, 'x')}`,
      ]);
    });
  });

  // Adding scores and feedback keeps the handler's rules (trusted scope, signed-in author) and reaches
  // the reader's source through the app's exporters.
  describe('write routes', () => {
    const writes: Record<string, (s: Setup) => Promise<void>> = {
      'POST /observability/scores': async s => {
        const result = await send(s, CREATE_SCORE, {
          body: { score: { scoreId: 'score-2', scorerId: 'accuracy', score: 0.5, traceId: 't1' } },
        });
        expect(result).toMatchObject({ ok: true, result: { success: true, data: { scoreId: 'score-2' } } });
        expect(await (await s.store()).getScoreById('score-2')).toMatchObject({ score: 0.5, traceId: 't1' });
      },
      'POST /observability/feedback': async s => {
        const result = await send(s, CREATE_FEEDBACK, { body: { feedback: { ...feedbackInput, feedbackId: 'f-2' } } });
        expect(result).toMatchObject({ ok: true, result: { success: true, data: { feedbackId: 'f-2' } } });
        expect(await (await s.store()).getFeedbackById('f-2')).toMatchObject({ traceId: 't1', value: 1 });
      },
    };

    it('covers every write route', () => {
      expect(Object.keys(writes).sort()).toEqual(
        routesIn('skipped')
          .map(([name]) => name)
          .sort(),
      );
    });

    it.each(Object.entries(writes))('%s is answered by the app, not the reader', async (_name, write) => {
      const s = setup();
      await seed(s);
      await write(s);
      expect(s.calls).toHaveLength(0);
    });

    it('records feedback as the signed-in user and hands it to the exporters', async () => {
      const s = setup();
      const result = await send(s, CREATE_FEEDBACK, {
        body: { feedback: { ...feedbackInput, feedbackId: 'f-3', feedbackUserId: 'someone-else' } },
      });

      expect(result).toMatchObject({ ok: true });
      expect(await (await s.store()).getFeedbackById('f-3')).toMatchObject({ feedbackUserId: 'user-1' });
      await s.mastra.observability.flush?.();
      expect(s.exporter.getFeedbackEvents().map(event => event.feedback)).toMatchObject([
        { feedbackId: 'f-3', feedbackUserId: 'user-1' },
      ]);
      expect(s.calls).toHaveLength(0);
    });
  });

  // Deleting, scoring or editing the app's copy would report success while the reader's data stays as it
  // was (or answer 404 for records only the reader has).
  describe('unsupported routes', () => {
    const unsupported: Record<
      string,
      {
        route: ServerRoute<any, any, any>;
        path?: Record<string, string>;
        body: unknown;
        unchanged: (store: ObservabilityStorage) => Promise<void>;
        changed: (store: ObservabilityStorage, result: unknown) => Promise<void>;
      }
    > = {
      'DELETE /observability/scores': {
        route: DELETE_SCORES,
        body: { scoreIds: ['score-1'] },
        unchanged: async store => expect(await store.getScoreById('score-1')).not.toBeNull(),
        changed: async store => expect(await store.getScoreById('score-1')).toBeNull(),
      },
      'DELETE /observability/feedback': {
        route: DELETE_FEEDBACK,
        body: { feedbackIds: ['feedback-1'] },
        unchanged: async store => expect(await store.getFeedbackById('feedback-1')).not.toBeNull(),
        changed: async store => expect(await store.getFeedbackById('feedback-1')).toBeNull(),
      },
      'PUT /observability/feedback/:feedbackId': {
        route: REPLACE_FEEDBACK,
        path: { feedbackId: 'feedback-1' },
        body: {
          feedback: { ...feedbackInput, feedbackId: 'feedback-1', timestamp: TIMESTAMP.toISOString(), value: 0 },
        },
        unchanged: async store => expect(await store.getFeedbackById('feedback-1')).toMatchObject({ value: 1 }),
        changed: async store => expect(await store.getFeedbackById('feedback-1')).toMatchObject({ value: 0 }),
      },
      'PATCH /observability/feedback/:feedbackId/review-status': {
        route: UPDATE_FEEDBACK_REVIEW_STATUS,
        path: { feedbackId: 'feedback-1' },
        body: { reviewStatus: 'reviewed' },
        unchanged: async store =>
          expect(await store.getFeedbackById('feedback-1')).toMatchObject({ reviewStatus: 'needs-review' }),
        changed: async store =>
          expect(await store.getFeedbackById('feedback-1')).toMatchObject({ reviewStatus: 'reviewed' }),
      },
      'POST /observability/traces/delete': {
        route: DELETE_TRACES_ROUTE,
        body: { traceIds: ['t1'] },
        unchanged: async store => expect(await store.getTrace({ traceId: 't1' })).not.toBeNull(),
        changed: async store => expect(await store.getTrace({ traceId: 't1' })).toBeNull(),
      },
      'POST /observability/traces/score': {
        route: SCORE_TRACES_ROUTE,
        body: { scorerName: 'always-one', targets: [{ traceId: 't1' }] },
        unchanged: async store => expect(await store.getTrace({ traceId: 't1' })).not.toBeNull(),
        changed: async (_store, result) => expect(result).toMatchObject({ status: 'success', traceCount: 1 }),
      },
    };

    it('covers every unsupported route', () => {
      expect(Object.keys(unsupported).sort()).toEqual(
        routesIn('unsupported')
          .map(([name]) => name)
          .sort(),
      );
    });

    it.each(Object.entries(unsupported))(
      '%s answers 501 with a reader, leaving the app data alone',
      async (name, { route, path, body, unchanged }) => {
        const s = setup();
        const store = await seed(s);

        const result = await send(s, route, { path, body });

        expect(result).toMatchObject({ ok: false, status: 501 });
        expect((result as { body: unknown }).body).toEqual({
          code: 'OBSERVABILITY_READER_UNSUPPORTED',
          message: `${name} isn't supported with an observability reader: the reader only reads, and changing the app's own store wouldn't change what it returns.`,
        });
        expect(s.calls).toHaveLength(0);
        await unchanged(store);
      },
    );

    it.each(Object.entries(unsupported))(
      '%s still runs without a reader',
      async (_name, { route, path, body, changed }) => {
        const s = setup({ reader: false });
        const store = await seed(s);

        const result = await send(s, route, { path, body });

        expect(result).toMatchObject({ ok: true });
        await changed(store, (result as { result: unknown }).result);
      },
    );

    // The trace itself is left alone either way, so watch the scoring run starting.
    it.each([
      [true, []],
      [false, ['__batch-scoring-traces']],
    ])('POST /observability/traces/score with a reader (%s) starts the scoring runs %j', async (reader, started) => {
      const s = setup({ reader });
      await seed(s);
      const getWorkflow = vi.spyOn(s.mastra, '__getInternalWorkflow');

      await send(s, SCORE_TRACES_ROUTE, { body: { scorerName: 'always-one', targets: [{ traceId: 't1' }] } });

      expect(getWorkflow.mock.calls.map(([id]) => id)).toEqual(started);
    });
  });

  // The reader's request carries only what the route validated: anything else the caller put in the
  // query string (an API key, say) stays in this app.
  describe("the reader's request", () => {
    it('drops query params a GET route does not declare', async () => {
      const s = setup();
      await send(s, LIST_TRACES_ROUTE, { query: { apiKey: 'secret', perPage: '5' } });

      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]!.url.searchParams.has('apiKey')).toBe(false);
      expect(s.calls[0]!.url.searchParams.get('perPage')).toBe('5');
    });

    it('sends no query string for a GET route without a query schema', async () => {
      const s = setup();
      await send(s, GET_TRACE_ROUTE, { path: { traceId: 't1' }, query: { apiKey: 'secret' } });

      expect(s.calls[0]!.url.pathname).toBe('/api/observability/traces/t1');
      expect(s.calls[0]!.url.search).toBe('');
    });

    it("sends a POST route's query string in neither the URL nor the body", async () => {
      const s = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
      await send(s, QUERY_SPANS, { query: { apiKey: 'secret' }, body: { timeRange } });

      expect(s.calls[0]!.url.search).toBe('');
      expect(JSON.parse(s.calls[0]!.body)).toEqual({
        timeRange,
        orderBy: [{ field: 'startedAt', direction: 'desc' }],
        page: { limit: 100 },
      });
    });

    // A route with every kind of param, read through the reader.
    const mixedRoute = (
      bodySchema: z.ZodType,
      queryParamSchema: z.ZodObject<any> | null = z.object({ q: z.string().optional() }),
    ) =>
      withObservabilityReader(
        createRoute({
          method: 'POST',
          path: '/observability/mixed/:id',
          responseType: 'json',
          pathParamSchema: z.object({ id: z.string() }),
          ...(queryParamSchema ? { queryParamSchema } : {}),
          bodySchema,
          summary: 'mixed',
          description: 'mixed',
          tags: ['Observability'],
          requiresAuth: false,
          handler: async () => ({ from: 'app' }),
        }),
      );

    it('sends path params in the path, declared query params in the URL and body fields in the body', async () => {
      const s = setup();
      await send(s, mixedRoute(z.object({ b: z.string() })), {
        path: { id: 'i/1' },
        query: { q: 'y', apiKey: 'secret' },
        body: { b: 'z' },
      });

      expect(s.calls[0]!.url.pathname).toBe('/api/observability/mixed/i%2F1');
      expect(Object.fromEntries(s.calls[0]!.url.searchParams)).toEqual({ q: 'y' });
      expect(JSON.parse(s.calls[0]!.body)).toEqual({ b: 'z' });
    });

    it("sends only the body schema's fields, whatever else is in the handler's params", async () => {
      const s = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
      await QUERY_SPANS.handler({
        mastra: s.mastra,
        requestContext: s.requestContext,
        request: new Request('http://localhost/api/observability/spans/query', { method: 'POST' }),
        routePrefix: '/api',
        abortSignal: new AbortController().signal,
        timeRange,
        stray: 'not in the body schema',
      } as never);

      expect(JSON.parse(s.calls[0]!.body)).toEqual({ timeRange });
    });

    it('sends the fields of every branch of a union body schema', async () => {
      const s = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
      await send(s, QUERY_THREADS, { query: { apiKey: 'secret' }, body: { timeRange: { traces: timeRange } } });

      expect(s.calls[0]!.url.search).toBe('');
      expect(JSON.parse(s.calls[0]!.body)).toMatchObject({ timeRange: { traces: timeRange } });
      expect(JSON.parse(s.calls[0]!.body)).not.toHaveProperty('apiKey');
    });

    it("sends a passthrough body's extra fields, but not query params the route doesn't declare", async () => {
      const s = setup();
      await send(s, mixedRoute(z.object({ b: z.string() }).passthrough(), z.object({})), {
        query: { apiKey: 'secret' },
        body: { b: 'z', extra: 1 },
      });

      expect(s.calls[0]!.url.search).toBe('');
      expect(JSON.parse(s.calls[0]!.body)).toEqual({ b: 'z', extra: 1 });
    });

    it("doesn't fill an omitted body field from the query string", async () => {
      const s = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
      await send(s, GET_TRACE_QUERY_FIELDS, {
        query: { search: 'from-query' },
        body: { timeRange, predicateScope: 'trace' },
      });

      expect(s.calls[0]!.url.search).toBe('');
      expect(JSON.parse(s.calls[0]!.body)).toEqual({ timeRange, predicateScope: 'trace', limit: 25 });
    });

    it('fills nothing from a bracket-notation query string', async () => {
      const s = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
      // What the adapters' `normalizeQueryParams` makes of `?search[a]=b`.
      await send(s, GET_TRACE_QUERY_FIELDS, {
        query: { search: JSON.stringify({ a: 'b' }) },
        body: { timeRange, predicateScope: 'trace' },
      });

      expect(JSON.parse(s.calls[0]!.body)).toEqual({ timeRange, predicateScope: 'trace', limit: 25 });
    });

    // A schema the reader can't read fails only its route, and only while a reader is configured.
    it.each([
      [
        'a body but no query schema',
        () => mixedRoute(z.object({ b: z.string() }), null),
        { b: 'x' },
        'POST /observability/mixed/:id: the reader needs a query schema on a POST route',
      ],
      [
        "a body that isn't an object",
        () => mixedRoute(z.string()),
        'x',
        'POST /observability/mixed/:id: the reader needs an object body schema',
      ],
      [
        'a body with a transform',
        () => mixedRoute(z.object({ b: z.string() }).transform(body => body)),
        { b: 'x' },
        'POST /observability/mixed/:id: the reader needs an object body schema',
      ],
      [
        'a query schema with no object shape',
        () => mixedRoute(z.object({ b: z.string() }), z.record(z.string(), z.string()) as never),
        { b: 'x' },
        'POST /observability/mixed/:id: the reader needs an object query schema',
      ],
    ])('answers 500 for %s with a reader, and its own handler without one', async (_name, build, body, message) => {
      const route = build();

      const withReader = setup();
      const error = vi.spyOn(withReader.mastra.getLogger()!, 'error');
      const first = await send(withReader, route, { path: { id: '1' }, body });
      const second = await send(withReader, route, { path: { id: '1' }, body });
      const withoutReader = await send(setup({ reader: false }), route, { path: { id: '1' }, body });

      expect(first).toMatchObject({ ok: false, status: 500 });
      expect(JSON.stringify(first)).toContain(message);
      expect(second).toMatchObject({ ok: false, status: 500 });
      expect(withReader.calls).toHaveLength(0);
      expect(error.mock.calls).toEqual([[message]]);
      expect(withoutReader).toMatchObject({ ok: true, result: { from: 'app' } });
    });

    it("sends only the caller's accept header", async () => {
      const s = setup();
      await send(s, LIST_TRACES_ROUTE, {
        headers: {
          authorization: 'Bearer app-token',
          cookie: 'session=1',
          'x-api-key': 'app-key',
          'api-key': 'app-key',
          'proxy-authorization': 'Basic x',
          'x-custom-auth': 'custom',
          accept: 'application/json',
        },
      });

      expect(Object.fromEntries(s.calls[0]!.headers)).toEqual({ accept: 'application/json' });
    });

    it('sends a POST body with its content type and no other header', async () => {
      const s = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
      await send(s, QUERY_SPANS, {
        headers: { 'x-api-key': 'app-key', 'content-type': 'application/json; charset=utf-8' },
        body: { timeRange },
      });

      expect(Object.fromEntries(s.calls[0]!.headers)).toEqual({ 'content-type': 'application/json' });
    });

    it("aborts the reader's request when the caller goes away", async () => {
      const s = setup();
      const controller = new AbortController();
      await send(s, LIST_SCORES, { abortSignal: controller.signal });

      expect(s.calls[0]!.signal.aborted).toBe(false);
      controller.abort();
      expect(s.calls[0]!.signal.aborted).toBe(true);
    });
  });

  // The reader's source parses the query with the same schemas, so what it reads must be what this
  // app's handler would have seen.
  describe('query params sent to the reader', () => {
    const forwarded = (call: ReaderCall) => Object.fromEntries(call.url.searchParams);

    it('round-trips dates, arrays and nested filters', async () => {
      const s = setup();
      const query = {
        startedAt: JSON.stringify({ start: '2026-12-01T00:00:00.000Z', end: '2026-12-02T00:00:00.000Z' }),
        tags: JSON.stringify(['a', 'b']),
        metadata: JSON.stringify({ customer: { tier: 'gold' } }),
        entityType: 'agent',
        status: 'error',
        page: '2',
        perPage: '5',
        field: 'endedAt',
        direction: 'ASC',
      };
      await send(s, LIST_TRACES_ROUTE, { query });

      const schema = LIST_TRACES_ROUTE.queryParamSchema!;
      const expected = await schema.parseAsync(query);
      expect(expected).toMatchObject({ startedAt: { start: expect.any(Date) }, tags: ['a', 'b'], page: 2 });
      expect(await parsedBack(LIST_TRACES_ROUTE, s.calls[0]!)).toEqual(expected);
    });

    it.each([
      ['scorerId', LIST_SCORES, { scorerId: ['a', 'b'] }],
      ['feedbackType', LIST_FEEDBACK, { feedbackType: ['thumbs', 'rating'] }],
      ['level', LIST_LOGS, { level: ['error', 'warn'] }],
      ['two tags', LIST_TRACES_ROUTE, { tags: ['a', 'b'] }],
      ['one tag', LIST_TRACES_ROUTE, { tags: JSON.stringify(['a']) }],
    ] as const)('round-trips a filter with several values (%s)', async (_name, route, query) => {
      const s = setup();
      await send(s, route, { query: query as Record<string, string | string[]> });

      const expected = await route.queryParamSchema!.parseAsync(query);
      expect(Object.values(expected).some(Array.isArray)).toBe(true);
      expect(await parsedBack(route, s.calls[0]!)).toEqual(expected);
    });

    it('sends the reader each value of a filter as its own query param', async () => {
      const s = setup();
      await send(s, LIST_SCORES, { query: { scorerId: ['a', 'b'] } });

      expect(s.calls[0]!.url.searchParams.getAll('scorerId')).toEqual(['a', 'b']);
    });

    it('sends only the delta cursor in delta mode', async () => {
      const s = setup();
      await send(s, LIST_TRACES_ROUTE, { query: { mode: 'delta', after: 'cursor-1', limit: '5' } });

      expect(forwarded(s.calls[0]!)).toEqual({ mode: 'delta', after: 'cursor-1', limit: '5' });
    });

    const getsWithQuerySchema = routesIn('read').filter(
      ([, route]) => route.method === 'GET' && route.queryParamSchema,
    );
    // The least each route accepts.
    const required: Record<string, Record<string, string>> = {
      'GET /observability/discovery/metric-label-keys': { metricName: 'm' },
      'GET /observability/discovery/metric-label-values': { metricName: 'm', labelKey: 'k' },
    };

    it.each(getsWithQuerySchema)('%s round-trips its defaults', async (name, route) => {
      const s = setup();
      const query = required[name] ?? {};
      await send(s, route, { query });

      const schema = route.queryParamSchema!;
      expect(await schema.parseAsync(forwarded(s.calls[0]!))).toEqual(await schema.parseAsync(query));
    });

    // The Platform applies the same pagination defaults to scores by span and by trace.
    it.each([
      ['by span', LIST_SCORES_BY_SPAN_ROUTE],
      ['by trace', LIST_SCORES_BY_TRACE_ROUTE],
    ] as const)('sends the scores %s pagination defaults or none', async (_name, route) => {
      const s = setup();
      await send(s, route);

      const query = forwarded(s.calls[0]!);
      expect([{}, { page: '0', perPage: '10' }]).toContainEqual(query);
    });
  });

  // The reader's source covers the whole project and can't filter by the app's tenants, so it would
  // answer a tenant-scoped request with every tenant's data.
  // The reader follows the app's auth: with auth it needs a signed-in user, even when the app's auth let the
  // request through without one; without auth it answers every caller, like the app's other routes.
  describe('who the reader answers', () => {
    const signedOut = (s: Setup) => s.requestContext.delete(MASTRA_USER_KEY);
    const auth = { authenticateToken: async () => null };
    const WARNING =
      'The observability reader answers anyone who can reach this server, because it has no auth (server.auth or studio.auth). Add server.auth before exposing it.';

    it('answers a caller without a user when the app has no auth, and warns once', async () => {
      const s = setup();
      signedOut(s);
      const warn = vi.spyOn(s.mastra.getLogger(), 'warn');

      expect(await callHandler(LIST_SCORES, s)).toEqual({ from: 'reader' });
      expect(await callHandler(LIST_FEEDBACK, s)).toEqual({ from: 'reader' });

      expect(s.calls).toHaveLength(2);
      expect(warn.mock.calls.filter(([message]) => message === WARNING)).toHaveLength(1);
    });

    it.each([
      ['server.auth', { auth }],
      ['studio.auth only', { studioAuth: auth }],
    ])(
      'answers 403 to a caller without a user when the app has %s, without calling the reader',
      async (_name, options) => {
        const s = setup(options);
        signedOut(s);
        const warn = vi.spyOn(s.mastra.getLogger(), 'warn');

        const error = await refusal(callHandler(LIST_SCORES, s));

        expect(error.status).toBe(403);
        expect(error.message).toBe('The observability reader only answers signed-in users');
        expect(s.calls).toHaveLength(0);
        expect(warn).not.toHaveBeenCalledWith(WARNING);
      },
    );

    it('answers a signed-in user when the app has auth', async () => {
      const s = setup({ auth });
      expect(await callHandler(LIST_SCORES, s)).toEqual({ from: 'reader' });
      expect(s.calls).toHaveLength(1);
    });
  });

  describe('legacy trace filters (dateRange, name)', () => {
    const traceLists = [
      ['GET /observability/traces', LIST_TRACES_ROUTE],
      ['GET /observability/traces/light', LIST_TRACES_LIGHT_ROUTE],
    ] as const;
    const dateRange = JSON.stringify({ start: '2026-12-01T00:00:00.000Z' });

    it.each(traceLists)('%s answers 501 for dateRange without calling the reader', async (_name, route) => {
      const s = setup();

      const result = await send(s, route, { query: { dateRange } });

      expect(result).toMatchObject({
        ok: false,
        status: 501,
        body: {
          code: 'OBSERVABILITY_READER_UNSUPPORTED',
          message: "The `dateRange` filter isn't supported with an observability reader: use `startedAt`.",
        },
      });
      expect(s.calls).toHaveLength(0);
    });

    it.each(traceLists)('%s answers 501 for name without calling the reader', async (_name, route) => {
      const s = setup();

      const result = await send(s, route, { query: { name: "agent run: 'x'" } });

      expect(result).toMatchObject({
        ok: false,
        status: 501,
        body: {
          code: 'OBSERVABILITY_READER_UNSUPPORTED',
          message: "The `name` filter isn't supported with an observability reader: use `entityId` and `entityType`.",
        },
      });
      expect(s.calls).toHaveLength(0);
    });

    it.each(traceLists)('%s reports dateRange first when both are sent', async (_name, route) => {
      const s = setup();

      const result = await send(s, route, { query: { dateRange, name: "agent run: 'x'" } });

      expect((result as { body: { message: string } }).body.message).toContain('`dateRange`');
      expect(s.calls).toHaveLength(0);
    });

    it.each(traceLists)('%s sends the current filters to the reader', async (_name, route) => {
      const s = setup();

      const result = await send(s, route, {
        query: { startedAt: dateRange, entityId: 'x', entityType: 'agent' },
      });

      expect(result).toMatchObject({ ok: true, result: { from: 'reader' } });
      expect(s.calls).toHaveLength(1);
      const sent = s.calls[0]!.url.searchParams;
      expect(JSON.parse(sent.get('startedAt')!)).toEqual({ start: '2026-12-01T00:00:00.000Z' });
      expect(sent.get('entityId')).toBe('x');
      expect(sent.get('entityType')).toBe('agent');
      expect(sent.has('dateRange')).toBe(false);
      expect(sent.has('name')).toBe(false);
    });

    it.each(traceLists)("%s still takes them through the app's own handler without a reader", async (_name, route) => {
      const s = setup({ reader: false });
      await seed(s);
      const after = JSON.stringify({ start: '2026-12-02T00:00:00.000Z' });

      const all = await send(s, route, { query: { dateRange } });
      const later = await send(s, route, { query: { dateRange: after } });
      const otherAgent = await send(s, route, { query: { name: "agent run: 'other'" } });

      expect(all).toMatchObject({ ok: true, result: { spans: [{ traceId: 't1' }] } });
      expect(later).toMatchObject({ ok: true, result: { spans: [] } });
      expect(otherAgent).toMatchObject({ ok: true, result: { spans: [] } });
    });
  });

  describe('for a request scoped to a tenant (organizationId)', () => {
    it.each(routesIn('read'))('%s answers 501 without calling the reader', async (_name, route) => {
      const s = setup();
      s.requestContext.set('organizationId', 'acme');

      const error = await refusal(callHandler(route, s));

      expect(error.status).toBe(501);
      expect(await error.getResponse().json()).toEqual({
        code: 'OBSERVABILITY_READER_UNSUPPORTED',
        message: "The observability reader can't apply this request's organizationId scope.",
      });
      expect(s.calls).toHaveLength(0);
    });

    // These routes publish a strict 501 schema, so the refusal has to be one of its codes, next to
    // the route's own code for a store or core that can't run the query.
    it.each([
      ['POST /observability/traces/query', QUERY_TRACES, 'TRACE_QUERY_UNSUPPORTED'],
      ['POST /observability/traces/aggregate', AGGREGATE_TRACES, 'TRACE_AGGREGATE_UNSUPPORTED'],
      ['POST /observability/spans/aggregate', AGGREGATE_SPANS, 'SPAN_AGGREGATE_UNSUPPORTED'],
      ['POST /observability/spans/query', QUERY_SPANS, 'SPAN_QUERY_UNSUPPORTED'],
      ['POST /observability/traces/query/fields', GET_TRACE_QUERY_FIELDS, 'TRACE_QUERY_DISCOVERY_UNSUPPORTED'],
      ['POST /observability/traces/query/values', GET_TRACE_QUERY_VALUES, 'TRACE_QUERY_DISCOVERY_UNSUPPORTED'],
      ['POST /observability/threads/query', QUERY_THREADS, 'TRACE_QUERY_UNSUPPORTED'],
    ] as const)('%s declares the refusal in its 501 schema, next to its own code', async (_name, route, ownCode) => {
      const declared = (route as ServerRoute<any, any, any>).openapi?.responses?.[501]?.content?.['application/json']
        ?.schema as z.ZodTypeAny;
      const s = setup();
      s.requestContext.set('organizationId', 'acme');

      const error = await refusal(callHandler(route, s));

      expect(error.status).toBe(501);
      expect(declared.safeParse(await error.getResponse().json()).success).toBe(true);
      expect(declared.safeParse({ code: ownCode, message: 'unsupported' }).success).toBe(true);
    });

    it('passes an empty organizationId to the reader', async () => {
      const s = setup();
      s.requestContext.set('organizationId', '');
      expect(await callHandler(LIST_SCORES, s)).toEqual({ from: 'reader' });
      expect(s.calls).toHaveLength(1);
    });

    it("reads the app's own storage without a reader", async () => {
      const s = setup({ reader: false });
      await seed(s);
      s.requestContext.set('organizationId', 'acme');

      const result = await send(s, LIST_SCORES);

      expect(result).toMatchObject({ ok: true, result: { scores: [{ scoreId: 'score-1' }] } });
    });

    it("writes with the app's handler, stamping the tenant", async () => {
      const s = setup();
      s.requestContext.set('organizationId', 'acme');

      const result = await send(s, CREATE_FEEDBACK, { body: { feedback: { ...feedbackInput, feedbackId: 'f-4' } } });

      expect(result).toMatchObject({ ok: true });
      expect(await (await s.store()).getFeedbackById('f-4')).toMatchObject({ organizationId: 'acme' });
      expect(s.calls).toHaveLength(0);
    });

    it("answers an unsupported route's own 501", async () => {
      const s = setup();
      await seed(s);
      s.requestContext.set('organizationId', 'acme');

      const result = await send(s, DELETE_SCORES, { body: { scoreIds: ['score-1'] } });

      expect((result as { body: unknown }).body).toEqual({
        code: 'OBSERVABILITY_READER_UNSUPPORTED',
        message:
          "DELETE /observability/scores isn't supported with an observability reader: the reader only reads, and changing the app's own store wouldn't change what it returns.",
      });
      expect(s.calls).toHaveLength(0);
    });
  });

  describe("the reader's response", () => {
    it('answers 502 when the reader succeeds without JSON', async () => {
      const s = setup({ respond: () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }) });

      const result = await send(s, LIST_SCORES);

      expect(result).toEqual({
        ok: false,
        status: 502,
        body: { error: 'The observability reader answered /scores with text/html, not JSON' },
      });
    });

    // Studio reads a 401 as an expired session, and a 403 as a missing permission of the signed-in user.
    it.each([401, 403])("answers 502 when the reader's credentials are refused (%i)", async status => {
      const s = setup({ respond: () => Response.json({ error: 'Invalid token' }, { status }) });

      const result = await send(s, LIST_SCORES);

      expect(result).toEqual({
        ok: false,
        status: 502,
        body: { error: `The observability reader was refused (${status}) for /scores: check its credentials` },
      });
    });

    // The app's answer doesn't depend on the reader's body, so a cancel that never settles or rejects
    // mustn't hold it up or replace it.
    it.each([
      ['refused (401)', 401, 'text/plain', 502],
      ['an HTML error', 503, 'text/html', 503],
      ['a success without JSON', 200, 'text/html', 502],
    ])(
      "answers %s without waiting for the reader's body to be cancelled",
      async (_name, status, contentType, expected) => {
        const cancels: string[] = [];
        const body = (cancel: () => Promise<void>) =>
          new ReadableStream({
            cancel: () => {
              cancels.push('called');
              return cancel();
            },
          });
        const never = setup({
          respond: () =>
            new Response(
              body(() => new Promise(() => {})),
              { status, headers: { 'content-type': contentType } },
            ),
        });
        const rejects = setup({
          respond: () =>
            new Response(
              body(() => Promise.reject(new Error('cancel failed'))),
              { status, headers: { 'content-type': contentType } },
            ),
        });

        expect(await send(never, LIST_SCORES)).toMatchObject({ ok: false, status: expected });
        expect(await send(rejects, LIST_SCORES)).toMatchObject({ ok: false, status: expected });
        expect(cancels).toEqual(['called', 'called']);
      },
    );

    // HTTP adapters decode `%2E%2E` to a `..` path param without `dispatchRoute`'s check, and the reader's URL
    // would resolve it: `/traces/../../scores` is `/scores`.
    it.each(['.', '..'])('answers 400 to a "%s" path param, without calling the reader', async value => {
      const s = setup();

      const error = await refusal(callHandler(LIST_SCORES_BY_SPAN_ROUTE, s, value));

      expect(error.status).toBe(400);
      expect(s.calls).toEqual([]);
    });

    it("passes an error response's status and body through, without the reader's other headers", async () => {
      const s = setup({
        respond: () =>
          Response.json(
            { error: 'Slow down' },
            { status: 429, headers: { 'retry-after': '30', 'set-cookie': 'platform=1', 'x-upstream': '1' } },
          ),
      });

      const error = await refusal(callHandler(LIST_SCORES, s));

      expect(error.status).toBe(429);
      expect(Object.fromEntries(error.getResponse().headers)).toEqual({
        'content-type': 'application/json',
        'retry-after': '30',
      });
      expect(await error.getResponse().json()).toEqual({ error: 'Slow down' });
    });

    // Any other body would be served from the app's origin, e.g. an HTML error page from a proxy.
    it("replaces an error body that isn't JSON with the app's own, keeping the status and retry-after", async () => {
      const s = setup({
        respond: () =>
          new Response('<script>alert(1)</script>', {
            status: 503,
            headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '30', 'set-cookie': 'platform=1' },
          }),
      });

      const error = await refusal(callHandler(LIST_SCORES, s));

      expect(error.status).toBe(503);
      expect(Object.fromEntries(error.getResponse().headers)).toEqual({
        'content-type': 'application/json',
        'retry-after': '30',
      });
      expect(await error.getResponse().json()).toEqual({
        error: 'The observability reader answered /scores with 503 (text/html; charset=utf-8)',
      });
    });

    it('replaces an error body without a content type', async () => {
      const s = setup({ respond: () => new Response(null, { status: 404 }) });

      const error = await refusal(callHandler(LIST_SCORES, s));

      expect(error.status).toBe(404);
      expect(error.getResponse().headers.get('content-type')).toBe('application/json');
      expect(await error.getResponse().json()).toEqual({
        error: 'The observability reader answered /scores with 404 (no content type)',
      });
    });

    it('passes a JSON-based error type such as problem+json through', async () => {
      const problem = { type: 'about:blank', title: 'Not Found', status: 404, detail: 'No such trace' };
      const s = setup({
        respond: () =>
          new Response(JSON.stringify(problem), {
            status: 404,
            headers: { 'content-type': 'application/problem+json; charset=utf-8' },
          }),
      });

      const error = await refusal(callHandler(LIST_SCORES, s));

      expect(error.status).toBe(404);
      expect(error.getResponse().headers.get('content-type')).toBe('application/problem+json; charset=utf-8');
      expect(await error.getResponse().json()).toEqual(problem);
    });
  });

  // Feedback is being deprecated: the app adds nothing to the feedback the reader answers with.
  it("returns the reader's feedback as it is, without the app's authors", async () => {
    const auth = {
      authenticateToken: async () => null,
      getCurrentUser: async () => null,
      getUser: async (id: string) => (id === 'u1' ? { id: 'u1', name: 'Ada', email: 'ada@example.com' } : null),
    };
    const listed = {
      feedback: [{ feedbackId: 'f1', traceId: 't1', feedbackType: 'thumbs', value: 1, feedbackUserId: 'u1' }],
      pagination: { total: 1, page: 0, perPage: 10, hasMore: false },
    };
    const s = setup({ auth, respond: () => Response.json(listed) });

    const result = await send(s, LIST_FEEDBACK);

    expect(result).toMatchObject({ ok: true });
    expect((result as { result: unknown }).result).toEqual(listed);
  });

  // Fields that aren't the server's own context keys are forwarded as the request's query or body.
  it('knows every key the server adds to handler params', async () => {
    let keys: string[] = [];
    const route = createRoute({
      method: 'POST',
      path: '/observability/context-keys/:id',
      responseType: 'json',
      pathParamSchema: z.object({ id: z.string() }),
      queryParamSchema: z.object({ q: z.string().optional() }),
      bodySchema: z.object({ b: z.string().optional() }),
      summary: 'context keys',
      description: 'context keys',
      tags: ['Observability'],
      requiresAuth: false,
      handler: async params => {
        keys = Object.keys(params);
        return {};
      },
    });
    const s = setup();

    await send(s, route, { path: { id: 'x' }, query: { q: 'y' }, body: { b: 'z' } });

    expect(keys.filter(key => !['id', 'q', 'b'].includes(key) && !SERVER_CONTEXT_KEYS.has(key))).toEqual([]);
  });

  it("doesn't hand a POST read route's handler the query string, without a reader", async () => {
    const s = setup({ reader: false });
    const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };
    let received: Record<string, unknown> | undefined;
    const route = {
      ...GET_TRACE_QUERY_FIELDS,
      handler: async (params: Record<string, unknown>) => {
        received = params;
        return {};
      },
    } as ServerRoute<any, any, any>;

    await send(s, route, { query: { search: 'from-query' }, body: { timeRange, predicateScope: 'trace' } });

    expect(received).toMatchObject({ timeRange, predicateScope: 'trace', limit: 25 });
    expect(received).not.toHaveProperty('search');
  });

  // The built-in MCP server runs these routes in-process, passing its own `/mcp` request.
  describe('called in-process by an MCP tool', () => {
    const mcpRequest = () =>
      new Request('http://localhost:4111/api/mcp?readonly=1', { headers: { authorization: 'Bearer t' } });

    it("sends a GET tool's params as the route's query string", async () => {
      const { calls, mastra, requestContext } = setup();
      const query = {
        page: '1',
        perPage: '3',
        startedAt: JSON.stringify({ start: '2026-12-01T00:00:00.000Z' }),
        tags: JSON.stringify(['a', 'b']),
      };

      const result = await dispatchRoute(
        LIST_TRACES_ROUTE,
        { query },
        {
          mastra,
          requestContext,
          abortSignal: new AbortController().signal,
          routePrefix: '/api',
          request: mcpRequest(),
        },
      );

      expect(result).toEqual({ ok: true, result: { from: 'reader' } });
      const [call] = calls;
      expect(call!.url.pathname).toBe('/api/observability/traces');
      expect(call!.url.searchParams.has('readonly')).toBe(false);
      expect(call!.headers.has('authorization')).toBe(false);
      expect(await parsedBack(LIST_TRACES_ROUTE, call!)).toEqual(
        await LIST_TRACES_ROUTE.queryParamSchema!.parseAsync(query),
      );
      expect(call!.body).toBe('');
    });

    // MCP's list tools take these filters as arrays, so one value is the usual way to ask for one scorer.
    it.each([
      ['scorerId', LIST_SCORES, { scorerId: ['a'] }],
      ['feedbackType', LIST_FEEDBACK, { feedbackType: ['thumbs'] }],
      ['level', LIST_LOGS, { level: ['error'] }],
      ['tags', LIST_TRACES_ROUTE, { tags: ['a'] }],
    ] as const)('round-trips a one-value filter (%s)', async (_name, route, query) => {
      const { calls, mastra, requestContext } = setup();

      const result = await dispatchRoute(
        route,
        { query },
        {
          mastra,
          requestContext,
          abortSignal: new AbortController().signal,
          routePrefix: '/api',
          request: mcpRequest(),
        },
      );

      expect(result).toEqual({ ok: true, result: { from: 'reader' } });
      // `?scorerId=a` reads back as 'a', the same filter as ['a'].
      const asLists = (q: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(q).map(([k, v]) => [k, [v].flat()]));
      expect(asLists(await parsedBack(route, calls[0]!))).toEqual(
        asLists(await route.queryParamSchema!.parseAsync(query)),
      );
    });

    it("sends an in-process POST's body fields, not its other params", async () => {
      const { calls, mastra, requestContext } = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };

      await dispatchRoute(
        GET_TRACE_QUERY_FIELDS,
        { body: { timeRange, predicateScope: 'trace' } },
        {
          mastra,
          requestContext,
          abortSignal: new AbortController().signal,
          routePrefix: '/api',
          request: mcpRequest(),
          registeredTools: {},
          taskStore: undefined,
        },
      );

      const [call] = calls;
      expect(call!.url.search).toBe('');
      expect(Object.keys(JSON.parse(call!.body)).every(key => GET_TRACE_QUERY_FIELDS_BODY_KEYS.includes(key))).toBe(
        true,
      );
      expect(JSON.parse(call!.body)).toMatchObject({ timeRange, predicateScope: 'trace' });
    });

    it.each([
      ['with the MCP request', true],
      ['without a request', false],
    ])("doesn't fill an omitted body field from an in-process query, %s", async (_name, withRequest) => {
      const { calls, mastra, requestContext } = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };

      await dispatchRoute(
        GET_TRACE_QUERY_FIELDS,
        { query: { search: 'from-query' }, body: { timeRange, predicateScope: 'trace' } },
        {
          mastra,
          requestContext,
          abortSignal: new AbortController().signal,
          routePrefix: '/api',
          ...(withRequest ? { request: mcpRequest() } : {}),
        },
      );

      expect(calls[0]!.url.search).toBe('');
      expect(JSON.parse(calls[0]!.body)).toEqual({ timeRange, predicateScope: 'trace', limit: 25 });
    });

    it("sends a POST tool's params as the body, without the MCP query", async () => {
      const { calls, mastra, requestContext } = setup();
      const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };

      await dispatchRoute(
        QUERY_SPANS,
        { body: { timeRange } },
        {
          mastra,
          requestContext,
          abortSignal: new AbortController().signal,
          routePrefix: '/api',
          request: mcpRequest(),
        },
      );

      const [call] = calls;
      expect(call!.method).toBe('POST');
      expect(call!.url.search).toBe('');
      expect(JSON.parse(call!.body)).toEqual({
        timeRange,
        orderBy: [{ field: 'startedAt', direction: 'desc' }],
        page: { limit: 100 },
      });
    });
  });
});

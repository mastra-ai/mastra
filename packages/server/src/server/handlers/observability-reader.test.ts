import { Mastra } from '@mastra/core';
import type { ObservabilityReader } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';
import { Observability, TestExporter } from '@mastra/observability';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import { dispatchRoute } from '../server-adapter';
import type { ServerRoute } from '../server-adapter/routes';
import { OBSERVABILITY_ROUTES } from '../server-adapter/routes/observability';
import { createRoute } from '../server-adapter/routes/route-builder';
import { LIST_TRACES_ROUTE } from './observability';
import {
  AGGREGATE_SPANS,
  AGGREGATE_TRACES,
  GET_TRACE_QUERY_FIELDS,
  GET_TRACE_QUERY_VALUES,
  LIST_SCORES,
  QUERY_SPANS,
  QUERY_THREADS,
  QUERY_TRACES,
  UPDATE_FEEDBACK_REVIEW_STATUS,
} from './observability-new-endpoints';
import { SERVER_CONTEXT_KEYS } from './observability-reader';

function setup() {
  const calls: { method: string; url: URL; body: string; signal: AbortSignal }[] = [];
  const reader: ObservabilityReader = {
    async handle(request) {
      calls.push({
        method: request.method,
        url: new URL(request.url),
        body: await request.text(),
        signal: request.signal,
      });
      return Response.json({ from: 'reader' });
    },
  };
  const mastra = new Mastra({
    logger: false,
    observability: new Observability({
      configs: { default: { serviceName: 'reader-test', exporters: [new TestExporter()] } },
      reader,
    }),
  });
  const requestContext = new RequestContext();
  requestContext.set(MASTRA_USER_KEY, { id: 'user' });
  return { calls, mastra, requestContext };
}

// A route that skips the reader would answer from the app's own storage, which apps that read
// from the Platform don't have, so Studio would show an empty or failing page.
describe('observability reader', () => {
  const routes = OBSERVABILITY_ROUTES.map(route => [`${route.method} ${route.path}`, route] as const);

  function call(route: ServerRoute<any, any, any>, setupResult: ReturnType<typeof setup>, abortSignal?: AbortSignal) {
    const pathParams = Object.fromEntries([...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map(([, name]) => [name, 'x']));
    const path = route.path.replace(/:([A-Za-z0-9_]+)\??/g, 'x');
    return route.handler({
      ...pathParams,
      mastra: setupResult.mastra,
      requestContext: setupResult.requestContext,
      request: new Request(`http://localhost/api${path}`, { method: route.method }),
      routePrefix: '/api',
      abortSignal: abortSignal ?? new AbortController().signal,
    } as never);
  }

  async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(HTTPException);
    return error as HTTPException;
  }

  it.each(routes)('answers %s', async (_name, route) => {
    const s = setup();
    const result = await call(route, s);

    const path = route.path.replace(/:([A-Za-z0-9_]+)\??/g, 'x');
    expect(result).toEqual({ from: 'reader' });
    expect(s.calls.map(c => c.url.pathname)).toEqual([`/api${path}`]);
  });

  // These routes filter by the request's tenant (`organizationId`) in the app's own storage. The
  // reader's source can't, so it would answer with every tenant's data.
  describe("on routes that filter by the request's organizationId", () => {
    const scoped = [
      [QUERY_TRACES, 'TRACE_QUERY_UNSUPPORTED'],
      [QUERY_SPANS, 'SPAN_QUERY_UNSUPPORTED'],
      [AGGREGATE_TRACES, 'TRACE_AGGREGATE_UNSUPPORTED'],
      [AGGREGATE_SPANS, 'SPAN_AGGREGATE_UNSUPPORTED'],
      [GET_TRACE_QUERY_FIELDS, 'TRACE_QUERY_DISCOVERY_UNSUPPORTED'],
      [GET_TRACE_QUERY_VALUES, 'TRACE_QUERY_DISCOVERY_UNSUPPORTED'],
      [QUERY_THREADS, 'TRACE_QUERY_UNSUPPORTED'],
    ] as const;

    it.each(scoped.map(([route, code]) => [`${route.method} ${route.path}`, route, code] as const))(
      '%s answers 501 for a tenant-scoped request without calling the reader',
      async (_name, route, code) => {
        const s = setup();
        s.requestContext.set('organizationId', 'acme');

        const error = await refusal(call(route, s));

        expect(error.status).toBe(501);
        expect(await error.getResponse().json()).toEqual({
          code,
          message: "The observability reader can't apply this request's organizationId scope.",
        });
        expect(s.calls).toHaveLength(0);
      },
    );

    it('leaves routes the app does not filter by tenant to the reader', async () => {
      const s = setup();
      s.requestContext.set('organizationId', 'acme');
      expect(await call(LIST_SCORES, s)).toEqual({ from: 'reader' });
      expect(s.calls).toHaveLength(1);
    });
  });

  // The app refuses to change review status on another resource's feedback; the reader can't check that.
  describe('feedback review status', () => {
    it('answers 501 for a resource-scoped caller without calling the reader', async () => {
      const s = setup();
      s.requestContext.set(MASTRA_RESOURCE_ID_KEY, 'resource-1');

      const error = await refusal(call(UPDATE_FEEDBACK_REVIEW_STATUS, s));

      expect(error.status).toBe(501);
      expect(error.message).toBe("The observability reader can't check this feedback's resource");
      expect(s.calls).toHaveLength(0);
    });

    it('passes to the reader without a resource scope', async () => {
      const s = setup();
      expect(await call(UPDATE_FEEDBACK_REVIEW_STATUS, s)).toEqual({ from: 'reader' });
    });
  });

  it("aborts the reader's request when the caller goes away", async () => {
    const s = setup();
    const controller = new AbortController();
    await call(LIST_SCORES, s, controller.signal);

    expect(s.calls[0]!.signal.aborted).toBe(false);
    controller.abort();
    expect(s.calls[0]!.signal.aborted).toBe(true);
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

    await dispatchRoute(
      route,
      { pathParams: { id: 'x' }, query: { q: 'y' }, body: { b: 'z' } },
      {
        mastra: s.mastra,
        requestContext: s.requestContext,
        abortSignal: new AbortController().signal,
        routePrefix: '/api',
        request: new Request('http://localhost/api/observability/context-keys/x?q=y', { method: 'POST' }),
        registeredTools: {},
        taskStore: undefined,
        waitUntil: () => {},
      },
    );

    expect(keys.filter(key => !['id', 'q', 'b'].includes(key) && !SERVER_CONTEXT_KEYS.has(key))).toEqual([]);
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
      const schema = LIST_TRACES_ROUTE.queryParamSchema!;
      expect(schema.parse(Object.fromEntries(call!.url.searchParams))).toEqual(schema.parse(query));
      expect(call!.body).toBe('');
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

import { Mastra } from '@mastra/core';
import type { ObservabilityReader } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';
import { Observability, TestExporter } from '@mastra/observability';
import { describe, expect, it } from 'vitest';
import { MASTRA_USER_KEY } from '../constants';
import { dispatchRoute } from '../server-adapter';
import { OBSERVABILITY_ROUTES } from '../server-adapter/routes/observability';
import { LIST_TRACES_ROUTE } from './observability';
import { QUERY_SPANS } from './observability-new-endpoints';

function setup() {
  const calls: { method: string; url: URL; body: string }[] = [];
  const reader: ObservabilityReader = {
    async handle(request) {
      calls.push({ method: request.method, url: new URL(request.url), body: await request.text() });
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

  it.each(routes)('answers %s', async (_name, route) => {
    const { calls, mastra, requestContext } = setup();
    const pathParams = Object.fromEntries([...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map(([, name]) => [name, 'x']));
    const path = route.path.replace(/:([A-Za-z0-9_]+)\??/g, 'x');

    const result = await route.handler({
      ...pathParams,
      mastra,
      requestContext,
      request: new Request(`http://localhost/api${path}`, { method: route.method }),
      routePrefix: '/api',
      abortSignal: new AbortController().signal,
    } as never);

    expect(result).toEqual({ from: 'reader' });
    expect(calls.map(call => call.url.pathname)).toEqual([`/api${path}`]);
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

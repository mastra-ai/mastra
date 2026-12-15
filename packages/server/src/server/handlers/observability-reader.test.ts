import { Mastra } from '@mastra/core';
import type { ObservabilityReader } from '@mastra/core/observability';
import { RequestContext } from '@mastra/core/request-context';
import { Observability, TestExporter } from '@mastra/observability';
import { describe, expect, it } from 'vitest';
import { MASTRA_USER_KEY } from '../constants';
import { OBSERVABILITY_ROUTES } from '../server-adapter/routes/observability';

// A route that skips the reader would answer from the app's own storage, which apps that read
// from the Platform don't have, so Studio would show an empty or failing page.
describe('observability reader', () => {
  const routes = OBSERVABILITY_ROUTES.map(route => [`${route.method} ${route.path}`, route] as const);

  it.each(routes)('answers %s', async (_name, route) => {
    const seen: string[] = [];
    const reader: ObservabilityReader = {
      async handle(_request, { path }) {
        seen.push(path);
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
    const pathParams = Object.fromEntries([...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map(([, name]) => [name, 'x']));
    const path = route.path.replace(/:([A-Za-z0-9_]+)\??/g, 'x');

    const result = await route.handler({
      mastra,
      requestContext,
      request: new Request(`http://localhost/api${path}`, { method: route.method }),
      routePrefix: '/api',
      routeInput: { pathParams, query: {}, body: route.method === 'GET' ? undefined : {} },
      abortSignal: new AbortController().signal,
    } as never);

    expect(result).toEqual({ from: 'reader' });
    expect(seen).toEqual([path.slice('/observability'.length)]);
  });
});

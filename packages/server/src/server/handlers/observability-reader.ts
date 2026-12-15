import type { Mastra } from '@mastra/core';
import type { RequestContext } from '@mastra/core/request-context';
import { MASTRA_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import type { ServerRoute } from '../server-adapter/routes';

const OBSERVABILITY_PREFIX = '/observability';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ROUTE_PATH_PARAM = /\/:([A-Za-z0-9_]+)(\?)?/g;
// Keys the server adds to handler params next to the request's path params, query params and body.
const CONTEXT_KEYS = new Set([
  'mastra',
  'requestContext',
  'registeredTools',
  'tools',
  'taskStore',
  'abortSignal',
  'routePrefix',
  'request',
  'waitUntil',
]);

interface ReaderParams {
  mastra: Mastra;
  requestContext: RequestContext;
  request?: Request;
  routePrefix?: string;
}

/**
 * Lets the app's observability reader (`new Observability({ reader })`) answer this route. Runs
 * inside the route handler, so only after the server's auth, RBAC and FGA checks have passed.
 * Without a reader, or when the reader returns `undefined`, the route's own handler answers.
 */
export function withObservabilityReader<TRoute extends ServerRoute<any, any, any>>(route: TRoute): TRoute {
  const handler = route.handler;
  return {
    ...route,
    handler: async (params: ReaderParams & Record<string, unknown>) => {
      const reader = params.mastra.observability?.getReader?.();
      if (!reader) return handler(params as never);

      // A reader answers with credentials the caller doesn't have. Without a signed-in user, only this
      // machine's Studio may use it: the same checks as Studio's Agent Learning dev proxy
      // (`packages/deployer/src/server/handlers/agent-learning.ts`).
      if (!params.requestContext?.get(MASTRA_USER_KEY)) refuseUnlessLocal(params.request);

      const path = fillPath(route.path.slice(OBSERVABILITY_PREFIX.length), params);
      const response = await reader.handle(toReaderRequest(route, path, params), {
        path,
        environment: params.mastra.getEnvironment?.(),
      });
      if (!response) return handler(params as never);

      if (response.ok && response.headers.get('content-type')?.includes('application/json')) {
        return response.json();
      }
      throw new HTTPException(response.status as never, { res: response });
    },
  } as TRoute;
}

function refuseUnlessLocal(request: Request | undefined) {
  const url = request ? new URL(request.url) : undefined;
  if (!url || !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new HTTPException(403, {
      message: 'The observability reader only answers signed-in users, or Studio on a loopback host',
    });
  }
  const origin = request!.headers.get('origin');
  if (origin && origin !== url.origin) {
    throw new HTTPException(403, { message: 'Cross-origin observability requests are not allowed' });
  }
}

function fillPath(path: string, params: Record<string, unknown>): string {
  return path.replace(ROUTE_PATH_PARAM, (_segment, name: string) => {
    const value = params[name];
    return value === undefined ? '' : `/${encodeURIComponent(String(value))}`;
  });
}

/**
 * The request for the reader: the route's path and the caller's query string and headers, with the validated body.
 * Handlers get path params, query params and body fields spread together, so the body is what's left after removing
 * the server's context keys, the path params and the query params.
 */
function toReaderRequest(
  route: ServerRoute<any, any, any>,
  path: string,
  params: ReaderParams & Record<string, unknown>,
): Request {
  const original = params.request ? new URL(params.request.url) : undefined;
  const url = new URL(
    `${(params.routePrefix ?? '').replace(/\/+$/, '')}${OBSERVABILITY_PREFIX}${path}`,
    original?.origin ?? 'http://localhost',
  );
  if (original) url.search = original.search;

  const pathParamNames = new Set([...route.path.matchAll(ROUTE_PATH_PARAM)].map(([, name]) => name));
  const fields = Object.entries(params).filter(
    ([key, value]) =>
      value !== undefined && !CONTEXT_KEYS.has(key) && !pathParamNames.has(key) && !url.searchParams.has(key),
  );

  const headers = new Headers(params.request?.headers);
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  const sendsBody = route.method !== 'GET' && route.method !== 'HEAD';
  if (!original && !sendsBody) {
    // In-process calls (e.g. MCP tools) have no URL, so a GET's params become its query string.
    for (const [key, value] of fields) {
      for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
    }
  }
  const body = sendsBody && fields.length > 0 ? JSON.stringify(Object.fromEntries(fields)) : undefined;
  if (body) headers.set('content-type', 'application/json');
  return new Request(url, { method: route.method, headers, body });
}

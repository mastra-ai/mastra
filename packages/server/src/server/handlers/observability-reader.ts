import type { Mastra } from '@mastra/core';
import type { RequestContext } from '@mastra/core/request-context';
import { MASTRA_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import type { RouteInput, ServerRoute } from '../server-adapter/routes';

const OBSERVABILITY_PREFIX = '/observability';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ROUTE_PATH_PARAM = /\/:([A-Za-z0-9_]+)(\?)?/g;

interface ReaderParams {
  mastra: Mastra;
  requestContext: RequestContext;
  request?: Request;
  routePrefix?: string;
  routeInput?: RouteInput;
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

      const input = params.routeInput ?? {};
      const path = fillPath(route.path.slice(OBSERVABILITY_PREFIX.length), input.pathParams ?? {});
      const response = await reader.handle(toReaderRequest(route.method, path, params), {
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

function fillPath(path: string, pathParams: Record<string, unknown>): string {
  return path.replace(ROUTE_PATH_PARAM, (_segment, name: string) => {
    const value = pathParams[name];
    return value === undefined ? '' : `/${encodeURIComponent(String(value))}`;
  });
}

/** The request as the client sent it, with the JSON body it sent (before schema validation filled defaults). */
function toReaderRequest(method: string, path: string, params: ReaderParams): Request {
  const original = params.request ? new URL(params.request.url) : undefined;
  const url = new URL(
    `${(params.routePrefix ?? '').replace(/\/+$/, '')}${OBSERVABILITY_PREFIX}${path}`,
    original?.origin ?? 'http://localhost',
  );
  if (original) {
    url.search = original.search;
  } else {
    for (const [key, value] of Object.entries(params.routeInput?.query ?? {})) {
      for (const item of Array.isArray(value) ? value : [value]) {
        if (item !== undefined) url.searchParams.append(key, String(item));
      }
    }
  }

  const headers = new Headers(params.request?.headers);
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  const body = params.routeInput?.body;
  const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
  if (hasBody) headers.set('content-type', 'application/json');
  return new Request(url, { method, headers, body: hasBody ? JSON.stringify(body) : undefined });
}

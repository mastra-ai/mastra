import type { Mastra } from '@mastra/core';
import type { RequestContext } from '@mastra/core/request-context';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import type { ServerContext, ServerRoute } from '../server-adapter/routes';

const OBSERVABILITY_PREFIX = '/observability';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ROUTE_PATH_PARAM = /\/:([A-Za-z0-9_]+)(\?)?/g;
// Keys the server adds to handler params next to the request's path params, query params and body. Typed against
// `ServerContext` so a new server-context key fails to compile until it's listed; Koa also passes `tools`.
const SERVER_CONTEXT: Record<keyof ServerContext, true> = {
  mastra: true,
  requestContext: true,
  registeredTools: true,
  taskStore: true,
  abortSignal: true,
  routePrefix: true,
  request: true,
  waitUntil: true,
};
export const SERVER_CONTEXT_KEYS: ReadonlySet<string> = new Set([...Object.keys(SERVER_CONTEXT), 'tools']);

/** The 501 codes the routes that filter by the request's `organizationId` declare. */
export type OrganizationScopeUnsupportedCode =
  | 'TRACE_QUERY_UNSUPPORTED'
  | 'TRACE_QUERY_DISCOVERY_UNSUPPORTED'
  | 'TRACE_AGGREGATE_UNSUPPORTED'
  | 'SPAN_QUERY_UNSUPPORTED'
  | 'SPAN_AGGREGATE_UNSUPPORTED';

/** What the route's own handler enforces that the reader has to enforce too. */
export interface ObservabilityReaderRules {
  /** The route filters by the request's `organizationId`; the reader can't, so it answers 501 with this code. */
  organizationScopeCode?: OrganizationScopeUnsupportedCode;
  /** The route refuses another resource's record (`MASTRA_RESOURCE_ID_KEY`); the reader can't check that. */
  resourceScoped?: boolean;
  /** The route records the signed-in user as `feedback.feedbackUserId`. */
  feedbackAuthor?: boolean;
}

interface ReaderParams {
  mastra: Mastra;
  requestContext: RequestContext;
  request?: Request;
  routePrefix?: string;
  abortSignal?: AbortSignal;
}

/**
 * Lets the app's observability reader (`new Observability({ reader })`) answer this route. Runs
 * inside the route handler, so only after the server's auth, RBAC and FGA checks have passed.
 * Without a reader, or when the reader returns `undefined`, the route's own handler answers.
 */
export function withObservabilityReader<TRoute extends ServerRoute<any, any, any>>(
  route: TRoute,
  rules: ObservabilityReaderRules = {},
): TRoute {
  const handler = route.handler;
  return {
    ...route,
    handler: async (params: ReaderParams & Record<string, unknown>) => {
      const reader = params.mastra.observability?.getReader?.();
      if (!reader) return handler(params as never);

      // A reader answers with credentials the caller doesn't have, so without a signed-in user it only
      // serves Studio under `mastra dev`, like Studio's Agent Learning proxy
      // (`packages/deployer/src/server/handlers/agent-learning.ts`). `mastra dev` already trusts anyone
      // who can reach its port (see `isDevPlaygroundRequest`); the host and origin checks only stop
      // other web pages, since a client off the browser can send any `Host`.
      const user = params.requestContext?.get(MASTRA_USER_KEY);
      if (!user) refuseUnlessDevStudio(params.request);
      refuseScopesTheReaderCantApply(rules, params.requestContext);

      const path = fillPath(route.path.slice(OBSERVABILITY_PREFIX.length), params);
      const authorId = rules.feedbackAuthor ? signedInUserId(user) : undefined;
      const response = await reader.handle(toReaderRequest(route, path, params, authorId), {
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

function refuseUnlessDevStudio(request: Request | undefined) {
  if (process.env.MASTRA_DEV !== 'true') {
    throw new HTTPException(403, {
      message: 'The observability reader only answers signed-in users, or Studio under mastra dev',
    });
  }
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

// Same fail-closed answers the routes give when their store can't apply the request's scope.
function refuseScopesTheReaderCantApply(rules: ObservabilityReaderRules, requestContext: RequestContext | undefined) {
  const organizationId = requestContext?.get('organizationId');
  if (rules.organizationScopeCode && typeof organizationId === 'string' && organizationId.length > 0) {
    const body = {
      code: rules.organizationScopeCode,
      message: "The observability reader can't apply this request's organizationId scope.",
    };
    throw new HTTPException(501, { message: body.message, res: Response.json(body, { status: 501 }) });
  }
  const resourceId = requestContext?.get(MASTRA_RESOURCE_ID_KEY);
  if (rules.resourceScoped && typeof resourceId === 'string' && resourceId.length > 0) {
    throw new HTTPException(501, { message: "The observability reader can't check this feedback's resource" });
  }
}

function signedInUserId(user: unknown): string | undefined {
  const id = user && typeof user === 'object' && 'id' in user ? user.id : undefined;
  return typeof id === 'string' && id.trim().length > 0 ? id : undefined;
}

function fillPath(path: string, params: Record<string, unknown>): string {
  return path.replace(ROUTE_PATH_PARAM, (_segment, name: string) => {
    const value = params[name];
    return value === undefined ? '' : `/${encodeURIComponent(String(value))}`;
  });
}

/**
 * The request for the reader: the route's path and the caller's headers without its credentials, with the validated
 * params. Handlers get path params, query params and body fields spread together, so the fields are what's left after
 * removing the server's context keys and the path params. On the route's own request the caller's query string is sent
 * as is and the body is the rest; in-process calls (e.g. MCP tools) carry another URL, so all fields go in the query or
 * the body. `authorId` replaces `feedback.feedbackUserId`, as the feedback routes do.
 */
function toReaderRequest(
  route: ServerRoute<any, any, any>,
  path: string,
  params: ReaderParams & Record<string, unknown>,
  authorId: string | undefined,
): Request {
  const original = params.request ? new URL(params.request.url) : undefined;
  const url = new URL(
    `${(params.routePrefix ?? '').replace(/\/+$/, '')}${OBSERVABILITY_PREFIX}${path}`,
    original?.origin ?? 'http://localhost',
  );
  const routeRequest = original !== undefined && isRouteRequest(original, path);
  if (routeRequest) url.search = original.search;

  const pathParamNames = new Set([...route.path.matchAll(ROUTE_PATH_PARAM)].map(([, name]) => name));
  const fields = Object.entries(params).filter(
    ([key, value]) =>
      value !== undefined && !SERVER_CONTEXT_KEYS.has(key) && !pathParamNames.has(key) && !url.searchParams.has(key),
  );
  if (authorId) {
    for (const field of fields) {
      if (field[0] === 'feedback' && typeof field[1] === 'object' && field[1] !== null) {
        field[1] = { ...field[1], feedbackUserId: authorId };
      }
    }
  }

  const headers = new Headers(params.request?.headers);
  // The caller's credentials are for this app, not for wherever the reader reads from.
  headers.delete('authorization');
  headers.delete('cookie');
  headers.delete('content-length');
  headers.delete('transfer-encoding');
  const sendsBody = route.method !== 'GET' && route.method !== 'HEAD';
  if (!routeRequest && !sendsBody) {
    for (const [key, value] of fields) url.searchParams.append(key, toQueryValue(value));
  }
  const body = sendsBody && fields.length > 0 ? JSON.stringify(Object.fromEntries(fields)) : undefined;
  if (body) headers.set('content-type', 'application/json');
  return new Request(url, { method: route.method, headers, body, signal: params.abortSignal });
}

function isRouteRequest(original: URL, path: string): boolean {
  try {
    return decodeURIComponent(original.pathname).endsWith(decodeURIComponent(`${OBSERVABILITY_PREFIX}${path}`));
  } catch {
    return false;
  }
}

// The form the routes' query schemas parse: complex values as JSON (`wrapSchemaForQueryParams`).
function toQueryValue(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value);
}

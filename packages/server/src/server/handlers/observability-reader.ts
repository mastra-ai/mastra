import type { Mastra } from '@mastra/core';
import type { RequestContext } from '@mastra/core/request-context';
import { MASTRA_USER_KEY } from '../constants';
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

/**
 * What an app with an observability reader does with an observability route. A route without one (adding
 * scores and feedback) is left alone: its own handler answers, and the app's exporters carry the write to
 * the reader's source.
 * - `read`: the reader answers, unless the request is scoped to a tenant (`organizationId`): the reader's
 *   source covers the whole project and can't filter by the app's tenants, so those answer 501.
 * - `unsupported`: 501, since the app can't change the data the reader reads (deletes, trace scoring,
 *   replacing feedback or updating its review status). Without a reader the handler answers.
 */
export type ObservabilityReaderAccess = 'read' | 'unsupported';

export interface ReaderParams {
  mastra: Mastra;
  requestContext: RequestContext;
  request?: Request;
  routePrefix?: string;
  abortSignal?: AbortSignal;
  [key: string]: unknown;
}

const ACCESS = new WeakMap<object, ObservabilityReaderAccess>();

/** The access `withObservabilityReader` recorded for the route, or `undefined` for a route built without it. */
export function getObservabilityReaderAccess(route: object): ObservabilityReaderAccess | undefined {
  return ACCESS.get(route);
}

/**
 * Applies `access` to the route when the app has an observability reader (`new Observability({ reader })`).
 * Runs inside the route handler, so only after the server's auth, RBAC and FGA checks have passed. Without
 * a reader, the route's own handler answers.
 */
export function withObservabilityReader<TRoute extends ServerRoute<any, any, any>>(
  route: TRoute,
  access: ObservabilityReaderAccess,
): TRoute {
  const wrapped = {
    ...route,
    handler: access === 'read' ? readHandler(route) : unsupportedHandler(route),
  } as TRoute;
  ACCESS.set(wrapped, access);
  return wrapped;
}

function unsupportedHandler(route: ServerRoute<any, any, any>) {
  const handler = route.handler;
  return async (params: ReaderParams) => {
    if (!params.mastra.observability?.getReader?.()) return handler(params as never);
    const body = {
      code: 'OBSERVABILITY_READER_UNSUPPORTED',
      message: `${route.method} ${route.path} isn't supported when observability is read through a reader: the app can't change the data the reader reads.`,
    };
    throw new HTTPException(501, { message: body.message, res: Response.json(body, { status: 501 }) });
  };
}

function readHandler(route: ServerRoute<any, any, any>) {
  const handler = route.handler;
  const queryFields = declaredQuery(route);
  const bodyShape = declaredBody(route);
  return async (params: ReaderParams) => {
    const reader = params.mastra.observability?.getReader?.();
    if (!reader) return handler(params as never);

    // A reader answers with credentials the caller doesn't have, so without a signed-in user it only
    // serves Studio under `mastra dev`, like Studio's Agent Learning proxy
    // (`packages/deployer/src/server/handlers/agent-learning.ts`). `mastra dev` already trusts anyone
    // who can reach its port (see `isDevPlaygroundRequest`); the host and origin checks only stop
    // other web pages, since a client off the browser can send any `Host`.
    if (!params.requestContext?.get(MASTRA_USER_KEY)) refuseUnlessDevStudio(params.request);
    refuseTenantScope(params.requestContext);

    const path = fillPath(route.path.slice(OBSERVABILITY_PREFIX.length), params);
    const response = await reader.handle(await toReaderRequest(route, path, params, queryFields, bodyShape), {
      path,
      environment: params.mastra.getEnvironment?.(),
    });
    // Studio reads a 401 as the caller's expired session and a 403 as their missing permission, but these
    // are about the reader's own credentials.
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new HTTPException(502, {
        message: `The observability reader was refused (${response.status}) for ${path}: check its credentials`,
      });
    }
    if (!response.ok) {
      // Status, body and the headers that describe them only: the reader's other headers (e.g. a
      // `set-cookie` from its source) aren't for this app's domain.
      const headers = new Headers();
      for (const name of ['content-type', 'retry-after']) {
        const value = response.headers.get(name);
        if (value) headers.set(name, value);
      }
      throw new HTTPException(response.status as never, {
        res: new Response(await response.arrayBuffer(), { status: response.status, headers }),
      });
    }

    const contentType = response.headers.get('content-type');
    if (!contentType?.includes('application/json')) {
      await response.body?.cancel();
      throw new HTTPException(502, {
        message: `The observability reader answered ${path} with ${contentType ?? 'no content type'}, not JSON`,
      });
    }
    return response.json();
  };
}

// The reader is sent only the query params the route declares, never the caller's raw query string.
interface DeclaredBody {
  keys: ReadonlySet<string>;
  /** The schema keeps keys it doesn't declare (a passthrough object), so the validated params can carry them. */
  open: boolean;
}

/**
 * The keys a route's body schema produces: an object's shape, through preprocess pipes, unions and
 * optional wrappers. Any other schema throws when the route is built, so it can't silently send the
 * reader whatever ended up in the handler's params.
 */
function declaredBody(route: ServerRoute<any, any, any>): DeclaredBody | undefined {
  if (!route.bodySchema) return undefined;
  const keys = new Set<string>();
  let open = false;
  const visit = (schema: any): void => {
    const def = schema?._zod?.def;
    switch (def?.type) {
      case 'object':
        for (const key of Object.keys(def.shape)) keys.add(key);
        if (def.catchall && def.catchall._zod.def.type !== 'never') open = true;
        return;
      case 'pipe':
        return visit(def.out);
      case 'union':
        return def.options.forEach(visit);
      case 'optional':
      case 'nullable':
      case 'default':
        return visit(def.innerType);
      default:
        throw new Error(`${route.method} ${route.path}: the reader needs an object body schema`);
    }
  };
  visit(route.bodySchema);
  return { keys, open };
}

type QueryField = { safeParseAsync(value: unknown): Promise<{ success: boolean; data?: unknown }> };

function declaredQuery(route: ServerRoute<any, any, any>): ReadonlyMap<string, QueryField> | undefined {
  const schema = route.queryParamSchema as { shape?: Record<string, QueryField> } | undefined;
  if (!schema) {
    // Without one, the handler's params hold the caller's raw query next to the body fields, and a
    // raw value could fill a body field the caller left out.
    if (route.method !== 'GET') {
      throw new Error(`${route.method} ${route.path}: the reader needs a query schema on a ${route.method} route`);
    }
    return undefined;
  }
  if (!schema.shape) throw new Error(`${route.method} ${route.path}: the reader needs an object query schema`);
  return new Map(Object.entries(schema.shape));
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

function refuseTenantScope(requestContext: RequestContext | undefined) {
  const organizationId = requestContext?.get('organizationId');
  if (typeof organizationId === 'string' && organizationId.length > 0) {
    const body = {
      code: 'OBSERVABILITY_READER_UNSUPPORTED',
      message: "The observability reader can't apply this request's organizationId scope.",
    };
    throw new HTTPException(501, { message: body.message, res: Response.json(body, { status: 501 }) });
  }
}

function fillPath(path: string, params: Record<string, unknown>): string {
  return path.replace(ROUTE_PATH_PARAM, (_segment, name: string) => {
    const value = params[name];
    if (value === undefined) return '';
    // `encodeURIComponent` keeps dots, and a URL resolves a `.` or `..` segment, so the reader would fetch a
    // path outside the route's (e.g. `/traces/../../scores` is `/scores`).
    if (value === '.' || value === '..') {
      throw new HTTPException(400, { message: `The path param ${name} can't be "${value}"` });
    }
    return `/${encodeURIComponent(String(value))}`;
  });
}

/**
 * The request for the reader, built from the validated params the same way for HTTP and in-process (e.g.
 * MCP) calls. Handlers get path params, query params and body fields spread together: the path is filled
 * from the path params, the query string carries the fields the route's query schema declares, and the
 * body (not on GET) the fields its body schema declares, plus any other non-context fields when that
 * schema is a passthrough object. A read route with a body must declare a query schema, so the params
 * never hold the caller's raw query. Of the caller's headers only `accept` is sent.
 */
async function toReaderRequest(
  route: ServerRoute<any, any, any>,
  path: string,
  params: ReaderParams,
  queryFields: ReadonlyMap<string, QueryField> | undefined,
  declaredBody: DeclaredBody | undefined,
): Promise<Request> {
  const url = new URL(
    `${(params.routePrefix ?? '').replace(/\/+$/, '')}${OBSERVABILITY_PREFIX}${path}`,
    params.request ? new URL(params.request.url).origin : 'http://localhost',
  );
  const pathParamNames = new Set([...route.path.matchAll(ROUTE_PATH_PARAM)].map(([, name]) => name));
  const fields = Object.entries(params).filter(
    ([key, value]) => value !== undefined && !SERVER_CONTEXT_KEYS.has(key) && !pathParamNames.has(key),
  );

  const bodyFields: [string, unknown][] = [];
  for (const [key, value] of fields) {
    const field = queryFields?.get(key);
    if (field) {
      for (const item of await queryValues(field, value)) url.searchParams.append(key, item);
    }
    // Every read route with a body has a query schema, so the params hold no raw query: a key that isn't
    // a declared query param is a validated body field (a passthrough body's extras included).
    else if (declaredBody?.keys.has(key) || declaredBody?.open) bodyFields.push([key, value]);
  }

  // Only headers chosen here: the caller's are for this app, and any of them (`x-api-key`, a custom
  // `authenticateToken`'s header) may be a credential the reader's source shouldn't see.
  const headers = new Headers();
  const accept = params.request?.headers.get('accept');
  if (accept) headers.set('accept', accept);
  const sendsBody = route.method !== 'GET' && route.method !== 'HEAD';
  const body = sendsBody && bodyFields.length > 0 ? JSON.stringify(Object.fromEntries(bodyFields)) : undefined;
  if (body) headers.set('content-type', 'application/json');
  return new Request(url, { method: route.method, headers, body, signal: params.abortSignal });
}

/**
 * A list of strings, numbers or booleans goes as JSON when the field's query schema reads JSON back to the
 * same list (array-only filters like `tags`, which need JSON for one value), otherwise as repeated keys:
 * a `string | string[]` filter like `scorerId` would read JSON as one literal string.
 */
async function queryValues(field: QueryField, value: unknown): Promise<string[]> {
  if (!Array.isArray(value) || !value.every(isPrimitive)) return [toQueryValue(value)];
  const json = JSON.stringify(value);
  const parsed = await field.safeParseAsync(json);
  if (parsed.success && JSON.stringify(parsed.data) === json) return [json];
  return value.map(String);
}

function isPrimitive(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

// The form the routes' query schemas parse: complex values as JSON (`wrapSchemaForQueryParams`).
function toQueryValue(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && value !== null) return JSON.stringify(value);
  return String(value);
}

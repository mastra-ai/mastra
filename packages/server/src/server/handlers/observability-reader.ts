import type { Mastra } from '@mastra/core';
import type { RequestContext } from '@mastra/core/request-context';
import { MASTRA_USER_KEY } from '../constants';
import { HTTPException } from '../http-exception';
import type { ServerContext, ServerRoute } from '../server-adapter/routes';

const OBSERVABILITY_PREFIX = '/observability';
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

export interface ReaderParams {
  mastra: Mastra;
  requestContext: RequestContext;
  request?: Request;
  routePrefix?: string;
  abortSignal?: AbortSignal;
  [key: string]: unknown;
}

const READER_ROUTES = new WeakSet<object>();

/** Whether `withObservabilityReader` built the route. */
export function isObservabilityReaderRoute(route: object): boolean {
  return READER_ROUTES.has(route);
}

/**
 * When the app has an observability reader (`new Observability({ reader })`), the reader answers the route,
 * unless the request is scoped to a tenant (`organizationId`): the reader's source covers the whole project
 * and can't filter by the app's tenants, so those answer 501. Runs inside the route handler, so only after
 * the server's auth, RBAC and FGA checks have passed; when the app has auth, it also needs a signed-in user.
 * Without a reader, the route's own handler answers. The route's schemas are read on the first request a
 * reader answers, so building the route never fails.
 *
 * Routes that can't run while a reader is set call `refuseWithObservabilityReader` first. The others (adding
 * scores and feedback) run their own handler, and the app's exporters carry the write to the reader's source.
 *
 * `unsupportedParams` lists params the route's own handler understands but the reader doesn't, each with the
 * params to use instead: a request carrying one answers 501 rather than an unfiltered result from the reader.
 */
export function withObservabilityReader<TRoute extends ServerRoute<any, any, any>>(
  route: TRoute,
  options: { unsupportedParams?: Readonly<Record<string, string>> } = {},
): TRoute {
  const wrapped = { ...route, handler: readHandler(route, options.unsupportedParams ?? {}) } as TRoute;
  READER_ROUTES.add(wrapped);
  return wrapped;
}

/**
 * 501 when the app has an observability reader: the route would change the app's own store, which isn't
 * what the reader returns. Two kinds of route call it:
 * - Signal edits (deleting scores or feedback, replacing feedback, updating its review status). Mastra
 *   Platform accepts them, so a writer could take them later.
 * - Trace deletion and trace scoring. Unsupported with a reader either way: Platform refuses trace deletes,
 *   and scoring runs the app's scorers on a trace the app doesn't hold.
 */
export function refuseWithObservabilityReader(mastra: Mastra, route: { method: string; path: string }): void {
  if (!mastra.observability?.getReader?.()) return;
  const body = {
    code: 'OBSERVABILITY_READER_UNSUPPORTED',
    message: `${route.method} ${route.path} isn't supported with an observability reader: the reader only reads, and changing the app's own store wouldn't change what it returns.`,
  };
  throw new HTTPException(501, { message: body.message, res: Response.json(body, { status: 501 }) });
}

function readHandler(route: ServerRoute<any, any, any>, unsupportedParams: Readonly<Record<string, string>>) {
  const handler = route.handler;
  // Worked out on the first request a reader answers, not when the route is built: a schema the reader can't
  // read then fails only this route, and only while a reader is configured, instead of the server's import.
  let shapes: ReaderShapes | { error: string } | undefined;
  return async (params: ReaderParams) => {
    const reader = params.mastra.observability?.getReader?.();
    if (!reader) return handler(params as never);

    // The reader follows the app's auth. With auth configured it only answers a signed-in user, even when the
    // app's auth let the request through without one (a public path, or the dev playground bypass). Without
    // auth it answers every caller, like every other route of the app.
    refuseWithoutUser(params.mastra, params.requestContext);
    refuseTenantScope(params.requestContext);
    refuseUnsupportedParams(unsupportedParams, params);

    if (!shapes) {
      try {
        shapes = readerShapes(route);
      } catch (error) {
        shapes = { error: error instanceof Error ? error.message : String(error) };
        params.mastra.getLogger()?.error(shapes.error);
      }
    }
    if ('error' in shapes) throw new HTTPException(500, { message: shapes.error });

    const path = fillPath(route.path.slice(OBSERVABILITY_PREFIX.length), params);
    const response = await reader.handle(
      await toReaderRequest(route, path, params, shapes.queryFields, shapes.bodyShape),
      {
        path,
        environment: params.mastra.getEnvironment?.(),
      },
    );
    // Studio reads a 401 as the caller's expired session and a 403 as their missing permission, but these
    // are about the reader's own credentials.
    if (response.status === 401 || response.status === 403) {
      discardBody(response);
      throw new HTTPException(502, {
        message: `The observability reader was refused (${response.status}) for ${path}: check its credentials`,
      });
    }
    if (!response.ok) {
      // Keep the status, a JSON body and the headers that describe them only: the reader's other headers
      // (e.g. a `set-cookie` from its source) aren't for this app's domain, and any other body (e.g. an HTML
      // error page from a proxy in front of it) would be served from this app's origin, so it's replaced.
      const headers = new Headers();
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) headers.set('retry-after', retryAfter);
      const contentType = response.headers.get('content-type');
      if (isJson(contentType)) {
        headers.set('content-type', contentType!);
        throw new HTTPException(response.status as never, {
          res: new Response(await response.arrayBuffer(), { status: response.status, headers }),
        });
      }
      discardBody(response);
      const error = `The observability reader answered ${path} with ${response.status} (${contentType ?? 'no content type'})`;
      throw new HTTPException(response.status as never, {
        message: error,
        res: Response.json({ error }, { status: response.status, headers }),
      });
    }

    const contentType = response.headers.get('content-type');
    if (!contentType?.includes('application/json')) {
      discardBody(response);
      throw new HTTPException(502, {
        message: `The observability reader answered ${path} with ${contentType ?? 'no content type'}, not JSON`,
      });
    }
    return response.json();
  };
}

/**
 * Tells the reader its body won't be read, without waiting: the app's answer doesn't depend on it, so a
 * body whose cancel rejects or never settles mustn't replace or hold up that answer.
 */
function discardBody(response: Response) {
  response.body?.cancel().catch(() => {});
}

// The reader is sent only the query params the route declares, never the caller's raw query string.
interface DeclaredBody {
  keys: ReadonlySet<string>;
  /** The schema keeps keys it doesn't declare (a passthrough object), so the validated params can carry them. */
  open: boolean;
}

interface ReaderShapes {
  queryFields: ReadonlyMap<string, QueryField> | undefined;
  bodyShape: DeclaredBody | undefined;
}

/**
 * The query params and body keys the reader is sent for a route. Throws for a schema the reader can't read;
 * the route then answers 500 while a reader is configured. Exported so tests can check every reader route.
 */
export function readerShapes(route: ServerRoute<any, any, any>): ReaderShapes {
  return { queryFields: declaredQuery(route), bodyShape: declaredBody(route) };
}

/**
 * The keys a route's body schema produces: an object's shape, through preprocess pipes, unions and
 * optional wrappers. Any other schema throws, and the route answers 500 while a reader is configured,
 * so it can't silently send the reader whatever ended up in the handler's params.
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

// `application/json`, or a JSON-based type such as `application/problem+json`, with or without parameters.
function isJson(contentType: string | null): boolean {
  const type = contentType?.split(';')[0]!.trim().toLowerCase();
  return type === 'application/json' || /^application\/[^/]+\+json$/.test(type ?? '');
}

const WARNED = new WeakSet<Mastra>();

function refuseWithoutUser(mastra: Mastra, requestContext: RequestContext | undefined) {
  if (mastra.getServer()?.auth || mastra.getStudio?.()?.auth) {
    if (!requestContext?.get(MASTRA_USER_KEY)) {
      throw new HTTPException(403, { message: 'The observability reader only answers signed-in users' });
    }
    return;
  }
  if (WARNED.has(mastra)) return;
  WARNED.add(mastra);
  mastra
    .getLogger()
    ?.warn(
      'The observability reader answers anyone who can reach this server, because it has no auth (server.auth or studio.auth). Add server.auth before exposing it.',
    );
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

function refuseUnsupportedParams(unsupportedParams: Readonly<Record<string, string>>, params: ReaderParams) {
  for (const [name, instead] of Object.entries(unsupportedParams)) {
    if (params[name] === undefined) continue;
    const body = {
      code: 'OBSERVABILITY_READER_UNSUPPORTED',
      message: `The \`${name}\` filter isn't supported with an observability reader: use ${instead}.`,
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

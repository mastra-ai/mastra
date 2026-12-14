/** Where the Platform serves Mastra's observability API. EU projects set `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT`. */
export const DEFAULT_OBSERVABILITY_URL = 'https://observability.mastra.ai';

const PLATFORM_PREFIX = '/api/observability';

// The routes below mirror what the Platform's edge router forwards to its observability query service for
// deployed apps (`services/observability-routes` in the platform repo). Keep them in step with it.

const EXACT_GETS = new Set([
  '/branches',
  '/capabilities',
  '/traces',
  '/logs',
  '/metrics',
  '/scores',
  '/feedback',
  '/annotation-fields',
  '/review-items',
  '/review-items/count',
]);

const GET_PREFIXES = ['/traces/', '/discovery/'];

const READ_POSTS = new Set([
  '/traces/query',
  '/traces/query/fields',
  '/traces/query/values',
  '/traces/aggregate',
  '/threads/query',
  '/spans/query',
  '/spans/aggregate',
  '/scores/aggregate',
  '/scores/breakdown',
  '/scores/timeseries',
  '/scores/percentiles',
  '/feedback/aggregate',
  '/feedback/breakdown',
  '/feedback/timeseries',
  '/feedback/percentiles',
  '/metrics/aggregate',
  '/metrics/breakdown',
  '/metrics/timeseries',
  '/metrics/percentiles',
  '/annotations/query',
  '/annotations/aggregate',
]);

const DELETE_PREFIXES = ['/scores/', '/feedback/', '/annotations/', '/annotation-fields/', '/review-items/'];

/** `path` is relative to the observability prefix, for example `/traces`. */
function isForwarded(method: string, path: string): boolean {
  switch (method) {
    case 'GET':
      return (
        EXACT_GETS.has(path) || /^\/(scores|feedback)\/[^/]+$/.test(path) || GET_PREFIXES.some(p => path.startsWith(p))
      );
    case 'POST':
      return (
        READ_POSTS.has(path) ||
        path === '/scores' ||
        path === '/feedback' ||
        path === '/annotation-fields' ||
        path === '/annotations/batch' ||
        path === '/review-items' ||
        path === '/review-items/bulk' ||
        /^\/traces\/[^/]+\/(page|annotations)$/.test(path)
      );
    case 'PUT':
      return /^\/feedback\/[^/]+$/.test(path);
    case 'PATCH':
      return (
        /^\/feedback\/[^/]+\/review-status$/.test(path) ||
        /^\/(annotations|annotation-fields|review-items)\/[^/]+$/.test(path)
      );
    case 'DELETE':
      return path === '/scores' || path === '/feedback' || DELETE_PREFIXES.some(p => path.startsWith(p));
    default:
      return false;
  }
}

function isTraceDelete(method: string, path: string): boolean {
  return (method === 'DELETE' && path.startsWith('/traces/')) || (method === 'POST' && path === '/traces/delete');
}

export interface ObservabilityProxyOptions {
  /** Origin of the Platform's observability API. */
  url: string;
  accessToken: string;
  projectId: string;
  organizationId?: string;
  /** The app's environment, the one its spans carry. Reads default to it, as they do for deployed apps. */
  environment?: string;
  /** The app's `server.apiPrefix`. */
  apiPrefix: string;
  fetch?: typeof fetch;
}

/**
 * Answers one of the app's observability API requests from the Platform project, or returns
 * `undefined` for a request it doesn't handle. Only the project's credentials are sent: the
 * caller's `authorization` and cookies are not.
 */
export async function forwardObservabilityRequest(
  request: Request,
  options: ObservabilityProxyOptions,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const prefix = `${options.apiPrefix.replace(/\/+$/, '')}/observability`;
  if (!url.pathname.startsWith(`${prefix}/`)) return undefined;
  const path = url.pathname.slice(prefix.length);

  if (isTraceDelete(request.method, path)) {
    return Response.json(
      { error: 'Traces stored on Mastra Platform cannot be deleted through this API.' },
      { status: 404 },
    );
  }
  if (!isForwarded(request.method, path)) return undefined;

  const headers = new Headers({
    authorization: `Bearer ${options.accessToken}`,
    'x-mastra-project-id': options.projectId,
  });
  if (options.organizationId) headers.set('x-mastra-organization-id', options.organizationId);
  if (options.environment) headers.set('x-mastra-environment', options.environment);
  for (const name of ['content-type', 'accept']) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }

  const target = `${options.url}${PLATFORM_PREFIX}${path}${url.search}`;
  let upstream: Response;
  try {
    upstream = await (options.fetch ?? fetch)(target, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.arrayBuffer(),
    });
  } catch (error) {
    return Response.json(
      {
        error: `Couldn't reach Mastra Platform observability at ${options.url}: ${error instanceof Error ? error.message : String(error)}`,
      },
      { status: 502 },
    );
  }

  // fetch has already decoded the body, so these no longer describe it.
  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.delete('content-encoding');
  responseHeaders.delete('content-length');
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

/** The observability origin the exporter sends to: `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT`, else the US region. */
export function observabilityUrl(): string {
  const configured = process.env.MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT;
  return configured ? new URL(configured).origin : DEFAULT_OBSERVABILITY_URL;
}

import { proxy } from 'hono/proxy';

/** Where the Platform serves Mastra's observability API. EU projects set `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT`. */
export const DEFAULT_OBSERVABILITY_URL = 'https://observability.mastra.ai';

// Same checks as Studio's Agent Learning dev proxy (`packages/deployer/src/server/handlers/agent-learning.ts`): the
// project token must only answer this machine's Studio, not other web pages or hosts that resolve to it.
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The path below `${apiPrefix}/observability`, or `undefined` for a request outside the observability API. */
export function observabilityPath(request: Request, apiPrefix: string): string | undefined {
  const { pathname } = new URL(request.url);
  const prefix = `${apiPrefix.replace(/\/+$/, '')}/observability`;
  return pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : undefined;
}

/** A 403 for a request that doesn't come from this machine's Studio, else `undefined`. */
export function refuseNonLocalRequest(request: Request): Response | undefined {
  const url = new URL(request.url);
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return Response.json(
      { error: 'The Platform observability proxy is only available on loopback hosts' },
      { status: 403 },
    );
  }
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) {
    return Response.json({ error: 'Cross-origin observability requests are not allowed' }, { status: 403 });
  }
  return undefined;
}

export interface ObservabilityProxyOptions {
  /** Origin of the Platform's observability API. */
  url: string;
  accessToken: string;
  projectId: string;
  organizationId?: string;
  /** The app's environment, the one its spans carry. Reads default to it, as they do for deployed apps. */
  environment?: string;
  fetch?: typeof fetch;
}

/**
 * Answers one of the app's observability API requests from the Platform project. `path` is the
 * part below `/observability` (see `observabilityPath`). Only the project's credentials are sent:
 * the caller's `authorization` and cookies are not. Routes the Platform doesn't serve get its own 404.
 */
export async function forwardObservabilityRequest(
  request: Request,
  path: string,
  options: ObservabilityProxyOptions,
): Promise<Response> {
  const { search } = new URL(request.url);

  if (
    (request.method === 'DELETE' && path.startsWith('/traces/')) ||
    (request.method === 'POST' && path === '/traces/delete')
  ) {
    return Response.json(
      { error: 'Traces stored on Mastra Platform cannot be deleted through this API.' },
      { status: 404 },
    );
  }

  // These replace the caller's headers rather than adding to them.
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

  try {
    return await proxy(`${options.url}/api/observability${path}${search}`, {
      raw: request,
      headers,
      customFetch: options.fetch,
    });
  } catch (error) {
    return Response.json(
      {
        error: `Couldn't reach Mastra Platform observability at ${options.url}: ${error instanceof Error ? error.message : String(error)}`,
      },
      { status: 502 },
    );
  }
}

/**
 * The observability origin `MastraPlatformExporter` sends to, resolved the same way
 * (`observability/mastra/src/exporters/mastra-platform.ts`): the legacy `MASTRA_CLOUD_TRACES_ENDPOINT`,
 * then `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT`, else the US region. `undefined` when the variable
 * isn't a valid URL.
 */
export function observabilityUrl(): string | undefined {
  const configured = process.env.MASTRA_CLOUD_TRACES_ENDPOINT || process.env.MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT;
  if (!configured) return DEFAULT_OBSERVABILITY_URL;
  return URL.canParse(configured) ? new URL(configured).origin : undefined;
}

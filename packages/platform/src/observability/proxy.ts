import { proxy } from 'hono/proxy';

/** Where the Platform serves Mastra's observability API. EU projects set `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT`. */
export const DEFAULT_OBSERVABILITY_URL = 'https://observability.mastra.ai';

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
 * `undefined` for a request outside the observability API. Only the project's credentials are
 * sent: the caller's `authorization` and cookies are not. Routes the Platform doesn't serve get
 * its own 404.
 */
export async function forwardObservabilityRequest(
  request: Request,
  options: ObservabilityProxyOptions,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const prefix = `${options.apiPrefix.replace(/\/+$/, '')}/observability`;
  if (!url.pathname.startsWith(`${prefix}/`)) return undefined;
  const path = url.pathname.slice(prefix.length);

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
    return await proxy(`${options.url}/api/observability${path}${url.search}`, {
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
 * then `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT`, else the US region.
 */
export function observabilityUrl(): string {
  const configured = process.env.MASTRA_CLOUD_TRACES_ENDPOINT || process.env.MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT;
  return configured ? new URL(configured).origin : DEFAULT_OBSERVABILITY_URL;
}

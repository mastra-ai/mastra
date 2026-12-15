import { proxy } from 'hono/proxy';

/** Where the Platform serves Mastra's observability API. EU projects set `MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT`. */
export const DEFAULT_OBSERVABILITY_URL = 'https://observability.mastra.ai';

/**
 * Answers the app's observability API from a Platform project. Matches `ObservabilityReader` from
 * `@mastra/core/observability`, so it can be passed as `new Observability({ reader })`.
 */
export interface PlatformObservabilityReader {
  handle(request: Request, context: { path: string; environment?: string }): Promise<Response | undefined>;
}

export interface ObservabilityReaderOptions {
  accessToken: string;
  /** Read when a request arrives, so a missing project ID only affects observability requests. */
  projectId: () => string | undefined;
  organizationId?: string;
  fetch?: typeof fetch;
}

export function createObservabilityReader(options: ObservabilityReaderOptions): PlatformObservabilityReader {
  return {
    async handle(request, { path, environment }) {
      // The app's scorers load the trace from local storage, which doesn't have the Platform's traces.
      // Temporary: once scoring loads traces through the reader and sends scores through the exporter,
      // drop this 501 and let the app score.
      if (request.method === 'POST' && path === '/traces/score') {
        return Response.json(
          {
            error:
              "Trace scoring isn't supported yet when observability is read from Mastra Platform: the app's scorers can't load traces stored there.",
          },
          { status: 501 },
        );
      }

      if (request.method === 'POST' && path === '/traces/delete') {
        return Response.json(
          { error: 'Traces stored on Mastra Platform cannot be deleted through this API.' },
          { status: 404 },
        );
      }

      const projectId = options.projectId();
      if (!projectId) {
        return Response.json(
          { error: 'MastraProject: projectId is required. Pass it or set MASTRA_PROJECT_ID' },
          { status: 503 },
        );
      }
      const url = observabilityUrl();
      if (!url) {
        return Response.json(
          { error: 'MASTRA_CLOUD_TRACES_ENDPOINT or MASTRA_PLATFORM_OBSERVABILITY_ENDPOINT must be a valid URL' },
          { status: 503 },
        );
      }

      // Only the project's credentials go to the Platform: these replace the caller's headers.
      const headers = new Headers({
        authorization: `Bearer ${options.accessToken}`,
        'x-mastra-project-id': projectId,
      });
      if (options.organizationId) headers.set('x-mastra-organization-id', options.organizationId);
      if (environment) headers.set('x-mastra-environment', environment);
      for (const name of ['content-type', 'accept']) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }

      try {
        return await proxy(`${url}/api/observability${path}${new URL(request.url).search}`, {
          raw: request,
          headers,
          customFetch: options.fetch,
        });
      } catch (error) {
        return Response.json(
          {
            error: `Couldn't reach Mastra Platform observability at ${url}: ${error instanceof Error ? error.message : String(error)}`,
          },
          { status: 502 },
        );
      }
    },
  };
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

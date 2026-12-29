import type { ToolsInput } from '@mastra/core/agent';
import { resolveWaitUntil } from '@mastra/core/channels';
import type { WaitUntilFn } from '@mastra/core/channels';
import type { Mastra } from '@mastra/core/mastra';
import type { RequestContext } from '@mastra/core/request-context';
import type { InMemoryTaskStore } from '@mastra/server/a2a/store';

import type { MCPHttpTransportResult, MCPSseTransportResult } from '@mastra/server/handlers/mcp';
import type { ParsedRequestParams, ServerRoute } from '@mastra/server/server-adapter';
import {
  MASTRA_FRAMEWORK_PUBLIC_KEY,
  MastraServer as MastraServerBase,
  applyMcpRequestAuth,
  checkRouteFGA,
  getFGAProvider,
  getCustomHTTPExceptionResponse,
  getHTTPErrorResponse,
  isSafeObjectKey,
  isZodError,
  normalizeQueryParams,
  propagateRequestAbort,
  redactStreamChunk,
  serializeStreamChunk,
} from '@mastra/server/server-adapter';
import { toReqRes, toFetchResponse } from 'fetch-to-node';
import type { Context, ExecutionContext, HonoRequest, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { stream } from 'hono/streaming';
import { propagateClientDisconnect } from './mcp-disconnect';
export { createAuthMiddleware } from './auth-middleware';
export type { HonoAuthMiddlewareOptions } from './auth-middleware';
// Browser stream setup (Hono-specific WebSocket implementation)
export { setupBrowserStream } from './browser-stream';
export type { HonoBrowserStreamConfig } from './browser-stream';

// Export type definitions for Hono app configuration
export type HonoVariables = {
  mastra: Mastra;
  requestContext: RequestContext;
  registeredTools: ToolsInput;
  abortSignal: AbortSignal;
  taskStore: InMemoryTaskStore;
  customRouteAuthConfig?: Map<string, boolean>;
  cachedBody?: unknown;
  /**
   * True when the current request targets a route the framework has declared
   * public (`requiresAuth: false`). Adapter authors MUST wrap user-registered
   * middleware with {@link skipIfFrameworkPublic} so that user middleware
   * cannot 401 these routes.
   */
  [MASTRA_FRAMEWORK_PUBLIC_KEY]?: boolean;
};

// Re-export the framework-public context key so users configuring Hono apps
// can reference it directly without importing from @mastra/server.
export { MASTRA_FRAMEWORK_PUBLIC_KEY } from '@mastra/server/server-adapter';

/**
 * Wrap a Hono middleware handler so it becomes a no-op for framework-public
 * routes (routes registered with `requiresAuth: false`).
 *
 * Adapters that expose user-provided middleware — for example `serverMiddleware`
 * on the Mastra instance or `server.middleware` in Mastra config — MUST wrap
 * those handlers with this before registering them, unless the entry sets
 * `runOnPublicRoutes: true`. This is the framework's
 * guarantee that user middleware cannot accidentally (or intentionally) 401
 * routes the framework needs to keep reachable (e.g. Studio sign-in endpoints).
 *
 * The framework-public flag is computed once per request by
 * {@link MastraServer.registerContextMiddleware} and stashed on the Hono
 * context under `MASTRA_FRAMEWORK_PUBLIC_KEY`.
 */
export const skipIfFrameworkPublic = (handler: MiddlewareHandler): MiddlewareHandler => {
  return async (c, next) => {
    if (c.get(MASTRA_FRAMEWORK_PUBLIC_KEY)) {
      return next();
    }
    return handler(c, next);
  };
};

/**
 * Context key holding a pristine clone of the incoming request, captured by
 * the context middleware before user middleware runs. The custom-route bridge
 * reads the body from this clone so user middleware that consumes the request
 * body (e.g. `await c.req.json()`) does not break custom API routes.
 */
const MASTRA_PRISTINE_REQUEST_KEY = '__mastraPristineRequest';

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Cancels a response body the runtime never started reading once the request aborts. @hono/node-server skips the body
 * of a request that closed while the route handler ran without cancelling it. A body the runtime already reads is
 * locked, and the runtime cancels that one itself on disconnect.
 *
 * `body` is only read after the abort: reading it earlier turns off @hono/node-server's fast path for string and byte
 * bodies, which is what sets `Content-Length` and the default content type.
 */
function cancelUnreadBodyOnAbort(response: Response, signal: AbortSignal): void {
  const cancel = () => {
    let body: ReadableStream | null;

    try {
      body = response.body;
    } catch {
      // @hono/node-server's Response throws on `body` once it is streaming the body, and it cancels that body itself.
      return;
    }

    if (body && !body.locked) {
      void body.cancel('request aborted').catch(() => {});
    }
  };

  if (signal.aborted) {
    cancel();
  } else {
    signal.addEventListener('abort', cancel, { once: true });
  }
}

/**
 * Releases an adapter-owned body branch that will not be forwarded. `Request.clone()` tees the body, so an unread
 * branch retains the whole body until GC. Cancelling the unused branch frees it while the forwarded branch streams.
 *
 * The cancel is intentionally fire-and-forget: fetch tee cancellation only settles once the sibling branch drains (or
 * is otherwise consumed), so awaiting it here would stall dispatch. Rejections are swallowed so cancellation failure
 * cannot turn into an unhandled rejection or replace the route response.
 */
function releaseUnreadBody(body: ReadableStream | null | undefined): void {
  if (!body || body.locked) return;
  void body.cancel('unused request body clone').catch(() => {});
}

export type HonoBindings = {};

/**
 * Generic handler function type compatible across Hono versions.
 * Uses a minimal signature that all Hono middleware handlers satisfy.
 */
type HonoRouteHandler = (...args: any[]) => any;

/**
 * Minimal interface representing what MastraServer needs from a Hono app.
 * This allows any Hono app instance to be passed without strict generic matching,
 * avoiding the version mismatch issues that occur with Hono's strict generic types.
 */
export interface HonoApp {
  use(path: string, ...handlers: HonoRouteHandler[]): unknown;
  get(path: string, ...handlers: HonoRouteHandler[]): unknown;
  post(path: string, ...handlers: HonoRouteHandler[]): unknown;
  put(path: string, ...handlers: HonoRouteHandler[]): unknown;
  delete(path: string, ...handlers: HonoRouteHandler[]): unknown;
  patch(path: string, ...handlers: HonoRouteHandler[]): unknown;
  all(path: string, ...handlers: HonoRouteHandler[]): unknown;
}

const requestClones = new WeakMap<Request, Request[]>();

/**
 * Clones a request and keeps the clone alive for as long as the request itself. Node 22 makes a request's body
 * unreadable once a clone of it is garbage collected, which loses the body for anything that reads the original
 * later, such as the MCP transport.
 */
function cloneRequest(request: Request): Request {
  const clone = request.clone();
  const clones = requestClones.get(request);
  if (clones) clones.push(clone);
  else requestClones.set(request, [clone]);
  return clone;
}

export class MastraServer extends MastraServerBase<HonoApp, HonoRequest, Context> {
  private readonly waitUntil?: WaitUntilFn;

  constructor({
    waitUntil,
    ...options
  }: ConstructorParameters<typeof MastraServerBase<HonoApp, HonoRequest, Context>>[0] & {
    /**
     * Platform `waitUntil` for runtimes that do not expose it on the request context (Vercel).
     * When omitted, it is resolved per request from Cloudflare's execution context or Netlify's context.
     */
    waitUntil?: WaitUntilFn;
  }) {
    super(options);
    this.waitUntil = waitUntil;
  }

  createContextMiddleware(): MiddlewareHandler {
    return async (c, next) => {
      // Preserve a pristine clone of the request before user middleware runs.
      // `Request.clone()` tees the body stream, so the clone stays readable
      // even after middleware consumes the original (json/text/formData/raw).
      // Only taken for requests that will actually reach a custom route — the
      // bridge is the sole consumer — so ordinary routes don't retain a tee
      // branch (see https://github.com/mastra-ai/mastra/issues/31191).
      if (
        this.hasCustomRouteHandler &&
        BODY_METHODS.has(c.req.method) &&
        c.req.raw.body &&
        this.matchCustomRoute(c.req.url, c.req.method)
      ) {
        c.set(MASTRA_PRISTINE_REQUEST_KEY, c.req.raw.clone());
      }

      // Patch req.json() to prevent "Body is unusable" errors when the body is read multiple times
      // e.g. by middleware and then by an agent.
      const originalJson = c.req.json.bind(c.req);
      let jsonPromise: Promise<any> | undefined;

      c.req.json = () => {
        if (!jsonPromise) {
          jsonPromise = originalJson().then(body => {
            // Cache in context if needed explicitly, though the promise memoization handles the reuse
            c.set('cachedBody', body);
            return body;
          });
        }
        return jsonPromise;
      };

      // Parse request context from request body and add to context

      let bodyRequestContext: Record<string, any> | undefined;
      let paramsRequestContext: Record<string, any> | undefined;

      // Parse request context from request body (POST/PUT)
      if (c.req.method === 'POST' || c.req.method === 'PUT') {
        const contentType = c.req.header('content-type');
        const contentLength = c.req.header('content-length');
        // Only parse if content-type is JSON and body is not empty
        if (contentType?.includes('application/json') && contentLength !== '0') {
          try {
            const body = (await cloneRequest(c.req.raw).json()) as { requestContext?: Record<string, any> };
            if (body.requestContext) {
              bodyRequestContext = body.requestContext;
            }
          } catch {
            // Body parsing failed, continue without body
          }
        }
      }

      // Parse request context from query params.
      if (c.req.method === 'GET' || c.req.method === 'POST') {
        try {
          const encodedRequestContext = c.req.query('requestContext');
          if (encodedRequestContext) {
            // Try JSON first
            try {
              paramsRequestContext = JSON.parse(encodedRequestContext);
            } catch {
              // Fallback to base64(JSON)
              try {
                const json = Buffer.from(encodedRequestContext, 'base64').toString('utf-8');
                paramsRequestContext = JSON.parse(json);
              } catch {
                // ignore if still invalid
              }
            }
          }
        } catch {
          // ignore query parsing errors
        }
      }

      const requestContext = this.mergeRequestContext({ paramsRequestContext, bodyRequestContext });
      this.applyRequestMetadataToContext({
        requestContext,
        getHeader: name => c.req.header(name),
      });

      // Add relevant contexts to hono context
      c.set('requestContext', requestContext);
      c.set('mastra', this.mastra);
      c.set('registeredTools', this.tools || {});
      c.set('taskStore', this.taskStore);
      c.set('abortSignal', c.req.raw.signal);
      c.set('customRouteAuthConfig', this.customRouteAuthConfig);

      return next();
    };
  }
  async stream(route: ServerRoute, res: Context, result: { fullStream: ReadableStream }): Promise<any> {
    const streamFormat = route.streamFormat || 'stream';

    if (streamFormat === 'sse') {
      res.header('Content-Type', 'text/event-stream');
      res.header('Cache-Control', 'no-cache');
      res.header('Connection', 'keep-alive');
      res.header('X-Accel-Buffering', 'no');
    } else {
      res.header('Content-Type', 'text/plain');
    }
    res.header('Transfer-Encoding', 'chunked');

    return stream(
      res,
      async stream => {
        const readableStream = result instanceof ReadableStream ? result : result.fullStream;
        const reader = readableStream.getReader();

        stream.onAbort(() => {
          void reader.cancel('request aborted').catch(() => {});
        });

        // Hono only aborts the stream when the runtime cancels the response body. @hono/node-server never reads or
        // cancels the body of a request that closed while the route handler ran, so follow the request signal too.
        const signal = res.req.raw.signal;
        const abortStream = () => stream.abort();
        if (signal.aborted) {
          abortStream();
        } else {
          signal.addEventListener('abort', abortStream, { once: true });
        }

        try {
          if (streamFormat === 'sse' && route.sseFlushOnConnect) {
            await stream.write(': connected\n\n');
          }

          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            if (value) {
              if (streamFormat === 'sse' && typeof value === 'string' && value.startsWith(':')) {
                await stream.write(value);
                continue;
              }

              // Optionally redact sensitive data (system prompts, tool definitions, API keys) before sending to the client
              const shouldRedact = this.streamOptions?.redact ?? true;
              const outputValue = shouldRedact ? redactStreamChunk(value) : value;
              // A chunk that can't be serialized must not kill the stream — skip it and keep streaming
              const serialized = serializeStreamChunk(outputValue);
              if (!serialized.ok) {
                this.mastra.getLogger()?.error('Failed to serialize stream chunk, skipping', {
                  path: route.path,
                  chunkType: (outputValue as { type?: string })?.type,
                  error: serialized.error.message,
                });
                continue;
              }
              if (streamFormat === 'sse') {
                await stream.write(`data: ${serialized.json}\n\n`);
              } else {
                await stream.write(serialized.json + '\x1E');
              }
            }
          }

          if (streamFormat === 'sse') {
            await stream.write('data: [DONE]\n\n');
          }
        } catch (error) {
          this.mastra.getLogger()?.error('Error in stream processing', {
            error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
          });
        } finally {
          signal.removeEventListener('abort', abortStream);
          await stream.close();
        }
      },
      async err => {
        this.mastra.getLogger()?.error('Stream error callback', {
          error: err instanceof Error ? { message: err.message, stack: err.stack } : err,
        });
      },
    );
  }

  async getParams(route: ServerRoute, request: HonoRequest): Promise<ParsedRequestParams> {
    const urlParams = request.param();
    // Use queries() to get all values for repeated params (e.g., ?tags=a&tags=b -> { tags: ['a', 'b'] })
    const queryParams = normalizeQueryParams(request.queries());
    let body: unknown;
    let bodyParseError: { message: string } | undefined;

    if (route.method === 'POST' || route.method === 'PUT' || route.method === 'PATCH' || route.method === 'DELETE') {
      const contentType = request.header('content-type') || '';

      if (contentType.includes('multipart/form-data')) {
        try {
          const formData = await request.formData();
          body = await this.parseFormData(formData);
        } catch (error) {
          this.mastra.getLogger()?.error('Failed to parse multipart form data', {
            error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
          });
          // Re-throw size limit errors, let others fall through to validation
          if (error instanceof Error && error.message.toLowerCase().includes('size')) {
            throw error;
          }
          bodyParseError = {
            message: error instanceof Error ? error.message : 'Failed to parse multipart form data',
          };
        }
      } else if (contentType.includes('application/json')) {
        // Clone the request to read the body text first
        // This allows us to check if there's actual content before parsing
        const clonedReq = cloneRequest(request.raw);
        const bodyText = await clonedReq.text();

        if (bodyText && bodyText.trim().length > 0) {
          // There's actual content - try to parse it as JSON
          try {
            body = JSON.parse(bodyText);
          } catch (error) {
            this.mastra.getLogger()?.error('Failed to parse JSON body', {
              error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
            });
            // Track JSON parse error to return 400 Bad Request
            bodyParseError = {
              message: error instanceof Error ? error.message : 'Invalid JSON in request body',
            };
          }
        }
        // Empty body is ok - body remains undefined
      }
    }
    return { urlParams, queryParams, body, bodyParseError };
  }

  /**
   * Parse FormData into a plain object, converting File objects to Buffers.
   */
  private async parseFormData(formData: FormData): Promise<Record<string, unknown>> {
    const result: Record<string, unknown> = {};

    for (const [key, value] of formData.entries()) {
      if (!isSafeObjectKey(key)) {
        continue;
      }
      if (value instanceof File) {
        const arrayBuffer = await value.arrayBuffer();
        result[key] = Buffer.from(arrayBuffer);
      } else if (typeof value === 'string') {
        // Try to parse JSON strings (like 'options')
        try {
          result[key] = JSON.parse(value);
        } catch {
          result[key] = value;
        }
      } else {
        result[key] = value;
      }
    }

    return result;
  }

  /** Adapter `mcpOptions` win; otherwise use `server.mcpOptions` from the Mastra config. */
  private resolveMcpOptions() {
    return this.mcpOptions ?? this.mastra.getServer()?.mcpOptions;
  }

  async sendResponse(route: ServerRoute, response: Context, result: unknown, prefix?: string): Promise<any> {
    const resolvedPrefix = prefix ?? this.prefix ?? '';

    // Apply refresh headers from transparent session refresh (e.g. Set-Cookie after token refresh)
    if (result && typeof result === 'object' && '__refreshHeaders' in result) {
      const refreshHeaders = (result as any).__refreshHeaders as Record<string, string>;
      for (const [key, value] of Object.entries(refreshHeaders)) {
        response.header(key, value);
      }
      delete (result as any).__refreshHeaders;
    }

    if (route.responseType === 'json') {
      // Hono 5's c.json() throws for undefined; keep Hono 4's empty JSON response.
      if (result === undefined) {
        return response.body(null, 200, { 'Content-Type': 'application/json' });
      }
      return response.json(result as any, 200);
    } else if (route.responseType === 'stream') {
      return this.stream(route, response, result as { fullStream: ReadableStream });
    } else if (route.responseType === 'datastream-response') {
      const fetchResponse = result as globalThis.Response;
      cancelUnreadBodyOnAbort(fetchResponse, response.req.raw.signal);
      return fetchResponse;
    } else if (route.responseType === 'mcp-http') {
      // MCP Streamable HTTP transport
      const { server, httpPath, mcpOptions: routeMcpOptions } = result as MCPHttpTransportResult;
      const { req, res } = toReqRes(response.req.raw);

      // Merge class-level mcpOptions with route-specific options (route takes precedence)
      const { setRequestAuth, ...options } = { ...this.resolveMcpOptions(), ...routeMcpOptions };

      // `toReqRes` builds a fresh IncomingMessage, so the principal resolved by
      // auth middleware never reaches the MCP transport unless we bridge it here.
      // This runs before startHTTP so every branch (stateless, existing session,
      // new session) sees the same `req.auth`.
      await applyMcpRequestAuth({ req, requestContext: response.get('requestContext'), setRequestAuth });

      // Do NOT await startHTTP — let it run in the background so SSE
      // notifications stream to the client as they are written.
      // toFetchResponse resolves when headers are sent, not when the body finishes.
      server
        .startHTTP({
          url: new URL(response.req.url),
          httpPath: `${resolvedPrefix}${httpPath}`,
          req,
          res,
          options: Object.keys(options).length > 0 ? options : undefined,
        })
        .catch((e: unknown) => {
          this.mastra.getLogger()?.error('[MCP HTTP] Error in background startHTTP:', {
            error: e instanceof Error ? { message: e.message, stack: e.stack } : e,
          });
          try {
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  jsonrpc: '2.0',
                  error: { code: -32603, message: 'Internal server error' },
                  id: null,
                }),
              );
            }
          } catch {
            // Response stream already closed or destroyed - nothing more to do
          }
        });

      // Client disconnect before any response bytes: abort the in-flight MCP request.
      propagateRequestAbort(response.req.raw.signal, res);

      return propagateClientDisconnect(await toFetchResponse(res), res);
    } else if (route.responseType === 'mcp-sse') {
      // MCP SSE transport
      const { server, ssePath, messagePath } = result as MCPSseTransportResult;

      try {
        // SSE has no Node request to hang `req.auth` on, so resolve the auth info
        // here and pass it explicitly. Reuse the same bridge as streamable HTTP so
        // a `setRequestAuth` hook sees a real request object.
        const { req } = toReqRes(response.req.raw);
        await applyMcpRequestAuth({
          req,
          requestContext: response.get('requestContext'),
          setRequestAuth: this.resolveMcpOptions()?.setRequestAuth,
        });

        return await server.startHonoSSE({
          url: new URL(response.req.url),
          ssePath: `${resolvedPrefix}${ssePath}`,
          messagePath: `${resolvedPrefix}${messagePath}`,
          context: response,
          authInfo: (req as typeof req & { auth?: unknown }).auth,
        });
      } catch {
        return response.json({ error: 'Error handling MCP SSE request' }, 500);
      }
    } else {
      return response.status(500);
    }
  }

  async registerRoute(
    app: HonoApp,
    route: ServerRoute,
    { prefix: prefixParam }: { prefix?: string } = {},
  ): Promise<void> {
    // Default prefix to this.prefix if not provided, or empty string
    const prefix = prefixParam ?? this.prefix ?? '';

    const maxSize = route.maxBodySize ?? this.bodyLimitOptions?.maxSize;
    const isBodyMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(route.method.toUpperCase());

    // Build middleware array
    const middlewares: MiddlewareHandler[] = [];

    if (isBodyMethod && maxSize !== undefined) {
      middlewares.push(
        bodyLimit({
          maxSize,
          onError: (c: Context) => {
            let errorResponse: unknown = { error: 'Request body too large' };
            if (route.maxBodySize === undefined && this.bodyLimitOptions) {
              try {
                errorResponse = this.bodyLimitOptions.onError(errorResponse);
              } catch {
                // Fall back to the default response.
              }
            }
            return c.json(errorResponse, 413);
          },
        }),
      );
    }

    app[route.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete' | 'patch' | 'all'](
      `${prefix}${route.path}`,
      ...middlewares,
      async (c: Context) => {
        // Check route-level authentication/authorization
        const authResult = await this.checkRouteAuth(route, {
          path: c.req.path,
          method: c.req.method,
          getHeader: name => c.req.header(name),
          getQuery: name => c.req.query(name),
          requestContext: c.get('requestContext'),
          request: c.req.raw,
          buildAuthorizeContext: () => c,
        });

        if (authResult) {
          // Apply any refresh headers (e.g. Set-Cookie from transparent session refresh)
          if (authResult.headers) {
            for (const [key, value] of Object.entries(authResult.headers)) {
              c.header(key, value as string);
            }
          }

          // If this is an auth error (not just a success-with-headers), return error response
          if (authResult.error) {
            return c.json({ error: authResult.error }, authResult.status as any);
          }
        }

        const params = await this.getParams(route, c.req);

        // Return 400 Bad Request if body parsing failed (e.g., malformed JSON)
        if (params.bodyParseError) {
          const { status, body } = this.resolveBodyParseError(route, params.bodyParseError);
          return c.json(body as any, status as any);
        }

        if (params.queryParams) {
          try {
            params.queryParams = await this.parseQueryParams(route, params.queryParams);
          } catch (error) {
            this.mastra.getLogger()?.error('Error parsing query params', {
              error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
            });
            if (isZodError(error)) {
              const { status, body } = this.resolveValidationError(route, error, 'query');
              return c.json(body as any, status as any);
            }
            return c.json(
              {
                error: 'Invalid query parameters',
                issues: [{ field: 'unknown', message: error instanceof Error ? error.message : 'Unknown error' }],
              },
              400,
            );
          }
        }

        if (params.body !== undefined || route.bodySchema) {
          try {
            params.body = await this.parseBody(route, params.body);
          } catch (error) {
            this.mastra.getLogger()?.error('Error parsing body', {
              error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
            });
            if (isZodError(error)) {
              const { status, body } = this.resolveValidationError(route, error, 'body', params.body);
              return c.json(body as any, status as any);
            }
            return c.json(
              {
                error: 'Invalid request body',
                issues: [{ field: 'unknown', message: error instanceof Error ? error.message : 'Unknown error' }],
              },
              400,
            );
          }
        }

        // Parse path params through pathParamSchema for type coercion (e.g., z.coerce.number())
        if (params.urlParams) {
          try {
            params.urlParams = await this.parsePathParams(route, params.urlParams);
          } catch (error) {
            this.mastra.getLogger()?.error('Error parsing path params', {
              error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
            });
            if (isZodError(error)) {
              const { status, body } = this.resolveValidationError(route, error, 'path');
              return c.json(body as any, status as any);
            }
            return c.json(
              {
                error: 'Invalid path parameters',
                issues: [{ field: 'unknown', message: error instanceof Error ? error.message : 'Unknown error' }],
              },
              400,
            );
          }
        }

        const handlerParams = {
          ...params.urlParams,
          ...params.queryParams,
          ...(typeof params.body === 'object' ? params.body : {}),
          requestContext: c.get('requestContext'),
          mastra: this.mastra,
          registeredTools: c.get('registeredTools'),
          taskStore: c.get('taskStore'),
          abortSignal: c.get('abortSignal'),
          waitUntil: this.waitUntil ?? resolveWaitUntil(c),
          routePrefix: prefix,
          request: c.req.raw, // Standard Request object with headers/cookies
        };

        // Check route permission (RBAC) and FGA authorization (EE features)
        const authzError = await this.authorizeRoute(
          route,
          {
            ...params.urlParams,
            ...params.queryParams,
            ...(typeof params.body === 'object' ? params.body : {}),
          },
          c.get('requestContext'),
        );
        if (authzError) {
          return c.json({ error: authzError.error, message: authzError.message }, authzError.status as any);
        }

        try {
          const result = await route.handler(handlerParams);
          return this.sendResponse(route, c, result, prefix);
        } catch (error) {
          // 4xx errors are client conditions (e.g. no session, expired token) and are
          // already returned as structured HTTP responses below. Logging them as errors
          // produces noise for callers — skip the logger call for those cases.
          const httpStatus =
            error && typeof error === 'object' ? ((error as any).status ?? (error as any).details?.status) : undefined;
          const isClientError = typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 500;
          if (!isClientError) {
            // 501 means an optional capability isn't provided by the configured storage or core: expected, not a server fault.
            const logLevel = httpStatus === 501 ? 'warn' : 'error';
            this.mastra.getLogger()?.[logLevel]('Error calling handler', {
              error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
              path: route.path,
              method: route.method,
            });
          }
          const customResponse = getCustomHTTPExceptionResponse(error);
          if (customResponse) {
            return customResponse;
          }

          const { status, body } = getHTTPErrorResponse(error);
          return c.json(body, status as any);
        }
      },
    );
  }

  async registerCustomApiRoutes(): Promise<void> {
    const routes = await this.registerSchemaApiRoutes();
    if (!(await this.buildCustomRouteHandler(routes))) return;

    for (const route of routes) {
      const routeHandler: MiddlewareHandler = async (c: Context) => {
        // The pristine clone is adapter-owned. It is either handed to the custom
        // handler or released, so an unused tee branch never retains the body
        // (see https://github.com/mastra-ai/mastra/issues/31191).
        const originalRequest = c.req.raw;
        const pristineRequest = (c.get(MASTRA_PRISTINE_REQUEST_KEY) as Request | undefined) ?? originalRequest;
        const hasPristine = pristineRequest !== originalRequest;
        let releasePristineBody = hasPristine;

        try {
          // This app's router may pick a different route than the custom-route app (the
          // app can use another router, and has more routes). Check auth against the
          // route the custom-route app will actually run for the forwarded URL.
          const { match, serverRoute, customRouteAuthConfig } = this.resolveCustomRouteAuth(
            c.req.url,
            c.req.method,
            c.req.path,
            route,
          );

          // Per-route auth check (same pattern as registerRoute)
          const authError = await this.checkRouteAuth(serverRoute, {
            path: c.req.path,
            method: c.req.method,
            getHeader: name => c.req.header(name),
            getQuery: name => c.req.query(name),
            requestContext: c.get('requestContext'),
            request: c.req.raw,
            buildAuthorizeContext: () => c,
            customRouteAuthConfig,
          });

          if (authError) {
            if (authError.headers) {
              for (const [key, value] of Object.entries(authError.headers)) {
                c.header(key, value as string);
              }
            }
            if (authError.error) {
              return c.json({ error: authError.error }, authError.status as any);
            }
          }

          const permissionError = this.checkRouteRBAC(serverRoute, c.get('requestContext'));
          if (permissionError) {
            return c.json(
              { error: permissionError.error, message: permissionError.message },
              permissionError.status as any,
            );
          }

          // Check FGA authorization (EE feature)
          let bodyParams: Record<string, unknown> = {};
          if (getFGAProvider(this.mastra, c.get('requestContext'))) {
            const contentType = c.req.header('content-type');
            if (contentType?.includes('application/json')) {
              try {
                const body = (await pristineRequest.clone().json()) as unknown;
                if (body && typeof body === 'object' && !Array.isArray(body)) {
                  bodyParams = body as Record<string, unknown>;
                }
              } catch {
                bodyParams = {};
              }
            } else if (
              contentType?.includes('application/x-www-form-urlencoded') ||
              contentType?.includes('multipart/form-data')
            ) {
              try {
                bodyParams = Object.fromEntries(await pristineRequest.clone().formData());
              } catch {
                bodyParams = {};
              }
            }
          }
          // Path params last: the custom handler reads them from the URL, so query/body
          // values must not be able to change which resource FGA checks.
          const fgaError = await checkRouteFGA(this.mastra, serverRoute, c.get('requestContext'), {
            ...Object.fromEntries(new URL(c.req.url).searchParams.entries()),
            ...bodyParams,
            // The dispatched route's params; this app's match may belong to another route.
            ...(match ? match.params : c.req.param()),
          });
          if (fgaError) {
            return c.json({ error: fgaError.error, message: fgaError.message }, fgaError.status as any);
          }

          const reqHeaders: Record<string, string | string[] | undefined> = {};
          c.req.raw.headers.forEach((v, k) => {
            reqHeaders[k] = v;
          });
          // Forward the platform execution context (e.g. Cloudflare Workers'
          // `waitUntil`) so custom route handlers can keep background work alive
          // after the response. Hono's `executionCtx` getter throws when no
          // ExecutionContext exists (e.g. Node), so guard the access.
          let executionCtx: ExecutionContext | undefined;
          try {
            executionCtx = c.executionCtx;
          } catch {
            executionCtx = undefined;
          }

          // Pick the body source once, immediately before dispatch. Forward the
          // original only while it is completely untouched: once middleware has
          // consumed or locked it, the pristine clone is the only readable copy.
          const originalUntouched =
            originalRequest.body !== null && !originalRequest.bodyUsed && !originalRequest.body.locked;
          let requestBody: ReadableStream | null;
          if (!hasPristine) {
            // No clone was taken (no custom route matched at middleware time).
            requestBody = originalRequest.body;
          } else if (originalUntouched) {
            // The handler owns the original; release the now-unused pristine branch
            // before dispatch so it stops buffering while the body streams.
            requestBody = originalRequest.body;
            releasePristineBody = false;
            releaseUnreadBody(pristineRequest.body);
          } else {
            // Middleware consumed or locked the original: replay from the clone.
            requestBody = pristineRequest.body;
            releasePristineBody = false;
          }

          const response = await this.handleCustomRouteRequest(
            c.req.url,
            c.req.method,
            reqHeaders,
            requestBody,
            c.get('requestContext'),
            c.req.raw.signal,
            executionCtx,
          );
          if (!response) {
            return c.json({ error: 'Not Found' }, 404);
          }
          return response;
        } finally {
          // Released on every path that did not transfer the clone: auth/RBAC/FGA
          // rejection, setup failure, or a throw before dispatch.
          if (releasePristineBody) releaseUnreadBody(pristineRequest.body);
        }
      };

      const method = route.method.toLowerCase() as 'get' | 'post' | 'put' | 'delete' | 'patch' | 'all';
      this.app[method](route.path, routeHandler);
    }
  }

  registerContextMiddleware(): void {
    // Precompute the framework-public matcher once at registration time.
    // Called per-request below; used by adapters (see `skipIfFrameworkPublic`)
    // to short-circuit user-registered middleware for framework-public routes
    // so users cannot 401 routes declared public via `requiresAuth: false`.
    const isFrameworkPublic = this.getFrameworkPublicMatcher();

    this.app.use('*', this.createContextMiddleware());
    this.app.use('*', async (c, next) => {
      c.set(MASTRA_FRAMEWORK_PUBLIC_KEY, isFrameworkPublic(c.req.path, c.req.method));
      return next();
    });
    this.app.use('*', async (c, next) => {
      await next();
      this.warnIfUnregisteredChannelWebhook(c.req.path, c.req.method, c.res.status);
    });
  }

  registerAuthMiddleware(): void {
    // Auth is handled per-route in registerRoute() and registerCustomApiRoutes()
    // No global middleware needed
  }

  registerUserMiddleware(): void {
    // Middleware added at runtime via `mastra.setServerMiddleware()` — already
    // normalized to `{ path, handler }` entries by core.
    for (const m of this.mastra.getServerMiddleware?.() ?? []) {
      this.app.use(m.path, m.runOnPublicRoutes ? m.handler : skipIfFrameworkPublic(m.handler));
    }

    const configMiddleware = this.mastra.getServer()?.middleware;
    if (!configMiddleware) {
      return;
    }

    const normalizedMiddlewares = Array.isArray(configMiddleware) ? configMiddleware : [configMiddleware];
    for (const middleware of normalizedMiddlewares) {
      const { path, handler, runOnPublicRoutes } =
        typeof middleware === 'function' ? { path: '*', handler: middleware, runOnPublicRoutes: false } : middleware;
      const honoHandler = handler as unknown as MiddlewareHandler;
      // Wrap with skipIfFrameworkPublic so user middleware cannot 401 routes
      // the framework declared public via `requiresAuth: false`
      // (e.g. Studio sign-in endpoints like /api/auth/capabilities),
      // unless the entry opts in with `runOnPublicRoutes`.
      this.app.use(path, runOnPublicRoutes ? honoHandler : skipIfFrameworkPublic(honoHandler));
    }
  }

  registerHttpLoggingMiddleware(): void {
    if (!this.httpLoggingConfig?.enabled) {
      return;
    }

    this.app.use('*', async (c, next) => {
      if (!this.shouldLogRequest(c.req.path)) {
        return next();
      }

      const start = Date.now();
      const method = c.req.method;
      const path = c.req.path;

      await next();

      const duration = Date.now() - start;
      const status = c.res.status;
      const level = this.httpLoggingConfig?.level || 'info';

      const logData: Record<string, any> = {
        method,
        path,
        status,
        duration: `${duration}ms`,
      };

      if (this.httpLoggingConfig?.includeQueryParams) {
        logData.query = c.req.query();
      }

      if (this.httpLoggingConfig?.includeHeaders) {
        const headers = Object.fromEntries(c.req.raw.headers.entries());
        const redactHeaders = this.httpLoggingConfig.redactHeaders || [];
        redactHeaders.forEach(h => {
          const key = h.toLowerCase();
          if (headers[key] !== undefined) {
            headers[key] = '[REDACTED]';
          }
        });
        logData.headers = headers;
      }

      this.logger[level](`${method} ${path} ${status} ${duration}ms`, logData);
    });
  }
}

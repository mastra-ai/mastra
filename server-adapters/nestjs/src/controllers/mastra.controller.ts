import type { Mastra } from '@mastra/core/mastra';
import type { ServerRoute } from '@mastra/server/server-adapter';
import {
  createMCPOAuthMetadataRoutes,
  isMCPOAuthDiscoveryEnabled,
  normalizeQueryParams,
} from '@mastra/server/server-adapter';
import {
  All,
  Controller,
  Inject,
  NotFoundException,
  PayloadTooLargeException,
  Req,
  Res,
  UseGuards,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { MASTRA, MASTRA_OPTIONS } from '../constants';
import { MastraExceptionFilter } from '../filters/mastra-exception.filter';
import { MastraRouteGuard } from '../guards/mastra-route.guard';
import { RequestTrackingInterceptor } from '../interceptors/request-tracking.interceptor';
import { StreamingInterceptor } from '../interceptors/streaming.interceptor';
import { TracingInterceptor } from '../interceptors/tracing.interceptor';
import type { MastraModuleOptions } from '../mastra.module';
import { AuthService } from '../services/auth.service';
import { CustomRouteService } from '../services/custom-route.service';
import type { CustomRouteAuthenticate } from '../services/custom-route.service';
import { RequestContextService } from '../services/request-context.service';
import { RouteHandlerService } from '../services/route-handler.service';
import { parseMultipartFormData } from '../utils/parse-multipart';
import { getMastraRoutePath } from '../utils/route-path';
import { toWebRequest } from '../utils/to-web-request';

/**
 * Main Mastra controller that handles all routes dynamically.
 * Routes are matched against SERVER_ROUTES from @mastra/server.
 *
 * Auth and rate limiting are handled via MastraRouteGuard so they only apply
 * to matched Mastra routes and do not affect the rest of the user's app.
 */
@Controller()
@UseInterceptors(RequestTrackingInterceptor, TracingInterceptor, StreamingInterceptor)
@UseFilters(MastraExceptionFilter)
@UseGuards(MastraRouteGuard)
export class MastraController {
  constructor(
    @Inject(MASTRA) private readonly mastra: Mastra,
    @Inject(MASTRA_OPTIONS) private readonly options: MastraModuleOptions,
    @Inject(RouteHandlerService) private readonly routeHandler: RouteHandlerService,
    @Inject(RequestContextService) private readonly requestContext: RequestContextService,
    @Inject(CustomRouteService) private readonly customRoutes: CustomRouteService,
    @Inject(AuthService) private readonly authService: AuthService,
  ) {}

  /**
   * Catch-all handler that matches incoming requests to Mastra routes.
   */
  @All('*')
  async handleRequest(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<unknown> {
    const path = req.path;
    const method = req.method.toUpperCase();

    const routePath = getMastraRoutePath(path, this.options.prefix);

    if (!routePath || !this.routeHandler.matchRoute(method, routePath)) {
      const requestContext = this.requestContext.requestContext;
      const authenticate: CustomRouteAuthenticate = async (customRoute, requiresAuth, pathParams) => {
        if (this.authService.isEnabled()) {
          const user = await this.authService.authenticate(req, {
            requestContext,
            response: res,
            requiresAuth,
            customRoute: true,
          });
          if (user !== undefined) this.requestContext.setUser(user);
        }

        // Same RBAC/FGA rules the other adapters apply to custom routes.
        const serverRoute = {
          method: customRoute.method,
          path: customRoute.path,
          responseType: 'json',
          handler: async () => {},
          requiresAuth,
          requiresPermission: customRoute.requiresPermission,
          fga: customRoute.fga,
        } as ServerRoute;
        if (requiresAuth) {
          await this.routeHandler.enforceRoutePermission(serverRoute, requestContext);
        }
        if (customRoute.fga) {
          // Path params last: the custom handler reads them from the URL, so query/body
          // values must not be able to change which resource FGA checks.
          await this.routeHandler.enforceRouteFGA(serverRoute, requestContext, {
            ...(typeof req.body === 'object' && req.body !== null ? req.body : {}),
            ...(req.query as Record<string, unknown>),
            ...pathParams,
          });
        }
      };
      if (await this.customRoutes.handle(req, res, requestContext, authenticate)) {
        return undefined;
      }
    }

    // OAuth discovery for the built-in MCP endpoint lives at the server root, outside the prefix.
    // Checked after custom routes so a user's own route at the same path wins, as on the other adapters.
    if (method === 'GET' && !(routePath && this.routeHandler.matchRoute(method, routePath))) {
      const metadataRoute = this.findMCPOAuthMetadataRoute(path);
      if (metadataRoute) {
        return this.routeHandler.executeHandler(metadataRoute, {
          pathParams: {},
          queryParams: {},
          body: undefined,
          requestContext: this.requestContext.requestContext,
          abortSignal: this.requestContext.abortSignal,
          request: toWebRequest(req),
        });
      }
    }

    if (!routePath) {
      throw new NotFoundException(`Route not found: ${method} ${path}`);
    }

    // Reject paths with double slashes (e.g., /api//agents)
    if (routePath.includes('//')) {
      throw new NotFoundException(`Route not found: ${method} ${path}`);
    }

    // Find matching route using RouteHandlerService's consolidated route matching
    const matchResult = this.routeHandler.matchRoute(method, routePath);

    if (!matchResult) {
      throw new NotFoundException(`Route not found: ${method} ${path}`);
    }

    const { route, pathParams } = matchResult;
    const queryParams = this.parseQueryParams(req.query as Record<string, unknown>);
    const body = await this.parseBody(req, route);

    return this.routeHandler.executeHandler(route, {
      pathParams,
      queryParams,
      body,
      bodyOmitted:
        (req as Request & { mastraRawBodySize?: number }).mastraRawBodySize === 0 ||
        (req.body === undefined && !req.headers['content-type']?.includes('multipart/form-data')),
      requestContext: this.requestContext.requestContext,
      abortSignal: this.requestContext.abortSignal,
      request: toWebRequest(req),
    });
  }

  private findMCPOAuthMetadataRoute(path: string): ServerRoute | undefined {
    if (!isMCPOAuthDiscoveryEnabled(this.mastra)) return undefined;
    return createMCPOAuthMetadataRoutes(this.mastra, this.options.prefix ?? '/api').find(route => route.path === path);
  }

  /**
   * Parse and normalize query parameters.
   *
   * Values are forwarded as the raw strings (or string arrays) the HTTP layer
   * delivered. The route's `queryParamSchema` decides whether and how to parse
   * or coerce each field — exactly as in `@mastra/hono`, `@mastra/express`,
   * `@mastra/fastify`, and `@mastra/koa`. Users who want booleans, numbers, or
   * parsed JSON should opt in via `z.coerce.boolean()`, `z.coerce.number()`,
   * or a JSON preprocessor on the field. See #16114.
   */
  private parseQueryParams(query: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    const dangerousKeys = new Set(['__proto__', 'prototype', 'constructor']);
    const normalizedQuery = normalizeQueryParams(query);

    for (const [key, value] of Object.entries(normalizedQuery)) {
      // Skip requestContext - it's handled separately
      if (key === 'requestContext') {
        continue;
      }
      if (dangerousKeys.has(key)) {
        continue;
      }

      result[key] = value;
    }

    return result;
  }

  /**
   * Parse request body, handling multipart/form-data and JSON.
   */
  private async parseBody(req: Request, route: ServerRoute): Promise<unknown> {
    // Only parse body for methods that support route body schemas
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      return undefined;
    }

    const contentType = req.headers['content-type'] || '';

    // Handle multipart/form-data
    if (contentType.includes('multipart/form-data')) {
      const maxFileSize = route.maxBodySize ?? this.options.bodyLimitOptions?.maxFileSize;
      const allowedMimeTypes = this.options.bodyLimitOptions?.allowedMimeTypes;

      return parseMultipartFormData(req, {
        maxFileSize,
        allowedMimeTypes,
      });
    }

    // JsonBodyMiddleware only applies the global limit, so enforce the route's own
    // (usually smaller) limit here. Prefer the raw byte count recorded during parsing so
    // chunked whitespace padding cannot shrink past the check after JSON.stringify.
    if (route.maxBodySize !== undefined) {
      const rawBodySize = (req as Request & { mastraRawBodySize?: number }).mastraRawBodySize;
      const contentLength = parseInt(req.headers['content-length'] ?? '', 10);
      const size =
        rawBodySize !== undefined
          ? rawBodySize
          : Number.isNaN(contentLength)
            ? req.body === undefined
              ? 0
              : Buffer.byteLength(JSON.stringify(req.body), 'utf8')
            : contentLength;
      if (size > route.maxBodySize) {
        throw new PayloadTooLargeException('Request body too large');
      }
    }

    // JSON body is already parsed by JsonBodyMiddleware
    return req.body === undefined ? {} : req.body;
  }
}

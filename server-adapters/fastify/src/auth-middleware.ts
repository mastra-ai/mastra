import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { coreAuthMiddleware, isCustomRoutePublic } from '@mastra/server/auth';
import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';

export interface FastifyAuthMiddlewareOptions {
  mastra: Mastra;
  requiresAuth?: boolean;
}

export function getAuthPath(request: FastifyRequest, router: 'fastify' | 'hono' = 'fastify'): string | undefined {
  const { routerOptions, useSemicolonDelimiter } = request.server.initialConfig;
  const semicolonDelimiter =
    routerOptions && 'useSemicolonDelimiter' in routerOptions
      ? routerOptions.useSemicolonDelimiter
      : useSemicolonDelimiter;
  const pathname = request.url.split(router === 'fastify' && semicolonDelimiter ? /[?#;]/ : /[?#]/, 1)[0] || '/';
  try {
    // Preserve encoded percent signs so distinct resource IDs stay distinct.
    return decodeURI(pathname.replaceAll('%25', '%2525'));
  } catch {
    return undefined;
  }
}

function toWebRequest(request: FastifyRequest): globalThis.Request {
  const protocol = request.protocol || 'http';
  const host = request.headers.host || 'localhost';
  const url = `${protocol}://${host}${request.url}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (!value) continue;
    if (Array.isArray(value)) {
      value.forEach(v => headers.append(key, v));
    } else {
      headers.set(key, value);
    }
  }

  return new globalThis.Request(url, {
    method: request.method,
    headers,
  });
}

export function createAuthMiddleware({
  mastra,
  requiresAuth = true,
}: FastifyAuthMiddlewareOptions): preHandlerHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!requiresAuth) {
      return;
    }

    const authConfig = mastra.getServer()?.auth;
    if (!authConfig) {
      return;
    }

    request.requestContext ??= new RequestContext();
    request.mastra ??= mastra;

    const path = getAuthPath(request);
    if (!path) return reply.code(400).send({ error: 'Invalid URL encoding' });
    const method = String(request.method || 'GET');
    const customRouteAuthConfig = new Map<string, boolean>(request.customRouteAuthConfig ?? []);
    // Don't reclassify a custom route the app declared public (requiresAuth: false).
    if (!isCustomRoutePublic(path, method, customRouteAuthConfig)) {
      customRouteAuthConfig.set(`${method}:${path}`, true);
    }

    const authHeader = request.headers.authorization;
    let token: string | null = authHeader ? authHeader.replace('Bearer ', '') : null;
    const query = request.query as Record<string, string>;
    if (!token && query.apiKey) {
      token = query.apiKey || null;
    }

    const result = await coreAuthMiddleware({
      path,
      method,
      getHeader: name => request.headers[name.toLowerCase()] as string | undefined,
      mastra,
      authConfig,
      customRouteAuthConfig,
      requestContext: request.requestContext,
      rawRequest: toWebRequest(request),
      token,
      buildAuthorizeContext: () => toWebRequest(request),
    });

    for (const [key, value] of Object.entries(result.headers ?? {})) {
      reply.header(key, value);
    }

    if (result.action === 'error') {
      return reply.status(result.status).send(result.body);
    }
  };
}

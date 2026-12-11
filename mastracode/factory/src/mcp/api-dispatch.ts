import type { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';

import type { FactoryAuthUser } from '../auth.js';
import { FACTORY_ROUTE_CONTRACTS } from '../routes/contracts.js';

/** Runs one Factory API request as `caller`. */
export type FactoryApiDispatch = (
  request: Request,
  call: { caller: FactoryAuthUser; mastra: Mastra },
) => Promise<Response>;

type Env = { Bindings: { caller: FactoryAuthUser; mastra: Mastra } };

export interface FactoryApiDispatchOptions {
  /** Admits the caller as the auth gate does, returning the refusal when their access doesn't allow the request. */
  admit: (c: Context, caller: FactoryAuthUser) => Promise<object | undefined>;
}

/**
 * Runs the Factory's API contract routes for callers the MCP endpoint already
 * signed in, on an app of their own that no server listens on: the caller is
 * passed in process, never on the request, and only the access check runs
 * ahead of the route, not the HTTP server's whole middleware chain.
 */
export function createFactoryApiDispatch(options: FactoryApiDispatchOptions): FactoryApiDispatch {
  let app: Promise<Hono<Env>> | undefined;
  return async (request, call) => {
    app ??= buildApp(options, call.mastra);
    return (await app).fetch(request, call);
  };
}

async function buildApp(options: FactoryApiDispatchOptions, mastra: Mastra): Promise<Hono<Env>> {
  const contracts = new Set(
    Object.values(FACTORY_ROUTE_CONTRACTS).map(contract => `${contract.method} ${contract.path}`),
  );
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('mastra' as never, c.env.mastra as never);
    c.set('requestContext' as never, new RequestContext() as never);
    // A copy: routes may settle things on the caller they get.
    const refusal = await options.admit(c as unknown as Context, structuredClone(c.env.caller));
    if (refusal) return c.json(refusal, 403);
    await next();
  });
  // The routes Mastra serves; the ones in the Factory's API contract are taken.
  for (const route of mastra.getServer()?.apiRoutes ?? []) {
    if (!contracts.has(`${route.method} ${route.path}`)) continue;
    if (!('handler' in route) && !('createHandler' in route)) continue;
    const handler = 'handler' in route ? route.handler : await route.createHandler({ mastra });
    const middleware = 'middleware' in route && route.middleware ? [route.middleware].flat() : [];
    const handlers = [...middleware, handler] as [MiddlewareHandler];
    app.on(route.method, route.path, ...handlers);
  }
  return app;
}

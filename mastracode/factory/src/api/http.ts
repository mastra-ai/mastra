import type { ApiRoute } from '@mastra/core/server';
import { registerApiRoute } from '@mastra/core/server';
import type { Context } from 'hono';

import { sendJson, sendRevalidated } from '../routes/board-snapshot.js';
import type { RouteAuth } from '../routes/route.js';
import { loose } from '../routes/route.js';
import { auditRequestOrigin } from '../storage/domains/audit/domain.js';
import type {
  FactoryOperation,
  OperationCaller,
  OperationContext,
  OperationInput,
  OperationResult,
} from './operation.js';
import { OperationError } from './operation.js';

const OPERATION = Symbol.for('mastra.factory.operation');

type OperationRoute = ApiRoute & { [OPERATION]?: FactoryOperation };

/** The operation an API route serves, if it serves one. */
export function operationOf(route: ApiRoute): FactoryOperation | undefined {
  return (route as OperationRoute)[OPERATION];
}

function requestInput(c: Context): OperationInput {
  return {
    param: name => c.req.param(name),
    query: name => c.req.query(name),
    queries: name => c.req.queries(name),
    json: () => c.req.json(),
    contentType: () => c.req.header('content-type'),
  };
}

async function send(c: Context, result: OperationResult): Promise<Response> {
  switch (result.kind) {
    case 'json':
      return c.json(result.body as object, result.status as never, result.headers);
    case 'empty':
      return c.body(null, result.status as never, result.headers);
    case 'revalidated':
      return sendRevalidated(c, result.answer);
    case 'text':
      return c.body(result.body, result.status as never, result.headers);
    case 'compressible':
      return sendJson(c, result.body, { ...result.headers });
  }
}

/**
 * Serves an operation as its API route. The auth gate has already held the
 * caller to the access the route needs; this signs them in as the routes always
 * did and hands the operation the request.
 */
/** Signs the caller in as the routes always did, and says who they are. */
export async function requestCaller(c: Context, auth: RouteAuth): Promise<OperationCaller> {
  await auth.ensureUser(c);
  return {
    tenant: auth.tenant(c),
    authEnabled: auth.enabled(),
    isAdmin: organizationId => auth.isOrganizationAdmin(c, organizationId),
  };
}

export function operationRoute(
  operation: FactoryOperation,
  deps: { auth: RouteAuth },
  /** Whether the host's own auth runs ahead of the route too, as it does for routes that never opted out. */
  options: { requiresAuth?: boolean } = {},
): ApiRoute {
  const route: OperationRoute = registerApiRoute(operation.contract.path, {
    method: operation.contract.method,
    requiresAuth: options.requiresAuth ?? false,
    handler: async raw => {
      const c = loose(raw);
      const { auth } = deps;
      const ctx: OperationContext = {
        ...(await requestCaller(c, auth)),
        surface: 'web',
        audit: (emitter, input) => emitter.emit({ context: c, input }),
        origin: () => auditRequestOrigin(c),
        requestContext: c.get('requestContext' as never),
        ifNoneMatch: c.req.header('if-none-match'),
      };
      try {
        return await send(c, await operation.handle(requestInput(c), ctx));
      } catch (error) {
        if (error instanceof OperationError) return c.json(error.body, error.status as never);
        throw error;
      }
    },
  });
  route[OPERATION] = operation;
  return route;
}

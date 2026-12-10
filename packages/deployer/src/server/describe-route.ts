import type { DescribeRouteOptions } from '@mastra/core/server';
import type { MiddlewareHandler } from 'hono';

// Same marker hono-openapi uses, so its spec generators still recognise these routes.
const openApiSpecSymbol = Symbol.for('hono-openapi');

/**
 * Pass-through middleware that tags a route with OpenAPI metadata, matching `describeRoute` from
 * hono-openapi without depending on it at runtime.
 */
export function describeRoute(spec: DescribeRouteOptions): MiddlewareHandler {
  const middleware: MiddlewareHandler = async (_c, next) => {
    await next();
  };
  Object.defineProperty(middleware, 'name', { value: 'describeRoute', configurable: true });
  return Object.assign(middleware, { [openApiSpecSymbol]: { spec } });
}

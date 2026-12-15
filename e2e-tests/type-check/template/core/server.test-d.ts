import { describe, expectTypeOf, it } from 'vitest';
import { registerApiRoute } from '@mastra/core/server';
import type { DescribeRouteOptions } from '@mastra/core/server';
import type { MiddlewareHandler } from 'hono';

declare const middleware: MiddlewareHandler;

describe('server types across the published package boundary', () => {
  it('accepts a consumer Hono middleware handler', () => {
    registerApiRoute('/test', {
      method: 'GET',
      middleware,
      createHandler: async () => async () => new Response(),
    });
  });

  // The template does not install hono-openapi, so this checks the OpenAPI types bundled into core.
  it('keeps DescribeRouteOptions a checked OpenAPI operation type', () => {
    expectTypeOf<DescribeRouteOptions>().not.toBeAny();
    expectTypeOf<DescribeRouteOptions['summary']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<DescribeRouteOptions['tags']>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<{ summary: string; tags: string[]; hide: true }>().toExtend<DescribeRouteOptions>();
    // @ts-expect-error summary must be a string
    const invalid: DescribeRouteOptions = { summary: 123 };
    void invalid;
  });
});

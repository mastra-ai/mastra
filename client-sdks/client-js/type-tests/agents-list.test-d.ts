import { expectTypeOf, test } from 'vitest';

import type { MastraClient } from '../src/client';
import type { RouteResponse } from '../src/index';
import type { GetAgentResponse } from '../src/types';

declare const client: MastraClient;

/**
 * The types the agent lists answer with, and the types a direct consumer of `RouteResponse` sees.
 * Every assertion here is a compile-time one, nothing sends a request, and this file is typechecked
 * because it is listed in `type-tests/tsconfig.thread-query.json` and in `vitest.config.ts`. The
 * same assertions under `src/*.test.ts` would never be checked: that tsconfig excludes them and the
 * runner only typechecks this folder.
 */

test('types the light list with the fields a list, a picker or a sidebar reads', () => {
  expectTypeOf(client.listAgentsLight()).toEqualTypeOf<Promise<RouteResponse<'GET /agents/list/light'>>>();
  expectTypeOf(client.listAgentsLight({ requestContext: 'x' })).toEqualTypeOf<
    Promise<RouteResponse<'GET /agents/list/light'>>
  >();
});

test('gives a light entry the list fields and nothing else', () => {
  const light = client.listAgentsLight();
  expectTypeOf<Awaited<typeof light>['any-agent']>().toHaveProperty('id');
  expectTypeOf<Awaited<typeof light>['any-agent']>().toHaveProperty('name');
  expectTypeOf<Awaited<typeof light>['any-agent']>().toHaveProperty('description');
  expectTypeOf<Awaited<typeof light>['any-agent']>().toHaveProperty('metadata');
  expectTypeOf<keyof Awaited<typeof light>['any-agent']>().toEqualTypeOf<'id' | 'name' | 'description' | 'metadata'>();
});

test('leaves listAgents typing the full agent entries, partial or not', () => {
  expectTypeOf(client.listAgents()).toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
  expectTypeOf(client.listAgents(undefined, true)).toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
  expectTypeOf(client.listAgents(undefined, false)).toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
});

// A consumer that reads the method's type off the client — the React `useAgents` hook and Studio
// both do — must get the full entries, or what it reads off a listed agent disappears.
test('types the method read through ReturnType as the full agent entries', () => {
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>>().toEqualTypeOf<Record<string, GetAgentResponse>>();
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>['any-agent']>().toHaveProperty('instructions');
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>['any-agent']>().toHaveProperty('tools');
});

/**
 * `RouteResponse<'GET /agents'>` is part of the package's public surface, so a consumer that
 * compiles against a released version has to keep compiling against this one. It answers with the
 * full agent entries, and `GET /agents/list/light` answers beside it instead of widening this route: were
 * this route's response a union of the two shapes, reading `tools` or `workflows` off a listed agent
 * would fail to compile.
 */
test('keeps RouteResponse for GET /agents a map of full agent entries', () => {
  function toolsAndWorkflows(list: RouteResponse<'GET /agents'>, agentId: string) {
    const agent = list[agentId]!;
    return { tools: agent.tools, workflows: agent.workflows };
  }
  expectTypeOf(toolsAndWorkflows).toBeFunction();
  expectTypeOf<RouteResponse<'GET /agents'>['any-agent']>().toHaveProperty('tools');
  expectTypeOf<RouteResponse<'GET /agents'>['any-agent']>().toHaveProperty('workflows');
});

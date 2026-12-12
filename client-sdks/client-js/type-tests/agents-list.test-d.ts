import { expectTypeOf, test } from 'vitest';
import type { MastraClient } from '../src/client';
import type { RouteResponse } from '../src/index';
import type { GetAgentsAgentId_Response } from '../src/route-types.generated';
import type { AgentSummaryItem, GetAgentResponse } from '../src/types';

declare const client: MastraClient;

/**
 * The types `listAgents` answers with: the full agent entries, or — when `fields: 'summary'` asks
 * for them — the fields a list, a picker or a sidebar reads. Every assertion here is a compile-time
 * one, nothing sends a request, and this file is typechecked because it is listed in
 * `type-tests/tsconfig.thread-query.json` and in `vitest.config.ts`. The same assertions under
 * `src/*.test.ts` would never be checked: that tsconfig excludes them and the runner only
 * typechecks this folder.
 */
test('types a summary list with the fields a list reads', () => {
  expectTypeOf(client.listAgents(undefined, undefined, 'summary')).toEqualTypeOf<
    Promise<Record<string, AgentSummaryItem>>
  >();
});

test('types the list without fields as the full agent entries, partial or not', () => {
  expectTypeOf(client.listAgents()).toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
  expectTypeOf(client.listAgents(undefined, true)).toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
  expectTypeOf(client.listAgents(undefined, false)).toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
});

test('gives a summary entry the fields a list reads and nothing else', () => {
  expectTypeOf<keyof AgentSummaryItem>().toEqualTypeOf<'id' | 'name' | 'description' | 'metadata'>();
});

// A consumer that reads the method's type off the client — the React `useAgents` hook and Studio
// both do — must get the full entries, or what it reads off a listed agent disappears.
test('types the method read through ReturnType as the full agent entries', () => {
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>>().toEqualTypeOf<Record<string, GetAgentResponse>>();
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>['any-agent']>().toHaveProperty('instructions');
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>['any-agent']>().toHaveProperty('tools');
});

// `RouteResponse<'GET /agents'>` is public (exported from the package root). It stays the full-agent
// map it was before `fields=summary` existed: the summary shape is additive (`AgentSummaryItem`, and
// the `'summary'` overload above), not an arm of this type.
test('keeps RouteResponse for GET /agents as the full-agent map', () => {
  type ListAgents = RouteResponse<'GET /agents'>;
  expectTypeOf<ListAgents>().toEqualTypeOf<{ [key: string]: GetAgentsAgentId_Response }>();

  // What a direct consumer already writes compiles unchanged.
  const response = {} as ListAgents;
  expectTypeOf(response['agent']!.tools).not.toBeUnknown();
  expectTypeOf(response['agent']!.workflows).not.toBeUnknown();
  const previous: { [key: string]: GetAgentsAgentId_Response } = response;
  void previous;
});

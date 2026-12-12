import { expectTypeOf, test } from 'vitest';
import type { MastraClient } from '../src/client';
import type { GetAgentResponse, GetAgentsListResponseItem } from '../src/types';

declare const client: MastraClient;

/**
 * The types `listAgents` answers with: the full agent entries, or the fields a list reads when
 * `partial` asks for them. Every assertion here is a compile-time one — nothing sends a request —
 * and this file is typechecked because it is listed in `type-tests/tsconfig.thread-query.json` and
 * in `vitest.config.ts`. The same assertions under `src/*.test.ts` would never be checked: that
 * tsconfig excludes them and the runner only typechecks this folder.
 */
test('types a partial list with the fields a list reads', () => {
  expectTypeOf(client.listAgents(undefined, true)).toEqualTypeOf<Promise<Record<string, GetAgentsListResponseItem>>>();
});

test('types the list without partial as the full agent entries', () => {
  expectTypeOf(client.listAgents()).toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
  expectTypeOf(client.listAgents(undefined, false)).toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
});

test('gives a partial entry the fields a list reads and nothing else', () => {
  expectTypeOf<keyof GetAgentsListResponseItem>().toEqualTypeOf<'id' | 'name' | 'description' | 'metadata'>();
});

// A consumer that reads the method's type off the client — the React `useAgents` hook and Studio
// both do — must get the full entries, or what it reads off a listed agent disappears.
test('types the method read through ReturnType as the full agent entries', () => {
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>>().toEqualTypeOf<Record<string, GetAgentResponse>>();
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>['any-agent']>().toHaveProperty('instructions');
  expectTypeOf<Awaited<ReturnType<MastraClient['listAgents']>>['any-agent']>().toHaveProperty('tools');
});

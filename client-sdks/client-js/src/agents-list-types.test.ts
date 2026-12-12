import { describe, expectTypeOf, it } from 'vitest';

import type { MastraClient } from './client';
import type { GetAgentResponse, GetAgentsListResponseItem } from './types';

/**
 * The types `listAgents` answers with: the full agent entries, or the fields a list reads when
 * `partial` asks for them. Every assertion here is a compile-time one — nothing sends a request.
 */
const partialList = (client: MastraClient) => client.listAgents(undefined, true);
const fullList = (client: MastraClient) => client.listAgents();

describe('listAgents types', () => {
  it('types a partial list with the fields a list reads', () => {
    expectTypeOf<ReturnType<typeof partialList>>().toEqualTypeOf<Promise<Record<string, GetAgentsListResponseItem>>>();
  });

  it('types the list without partial as the full agent entries', () => {
    expectTypeOf<ReturnType<typeof fullList>>().toEqualTypeOf<Promise<Record<string, GetAgentResponse>>>();
  });

  it('gives a partial entry the fields a list reads and nothing else', () => {
    expectTypeOf<keyof GetAgentsListResponseItem>().toEqualTypeOf<'id' | 'name' | 'description' | 'metadata'>();
  });
});

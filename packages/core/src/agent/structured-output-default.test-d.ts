import { describe, expectTypeOf, it } from 'vitest';
import { z as z3 } from 'zod/v3';
import { z } from 'zod/v4';
import { Agent } from './agent';

describe('structuredOutput result.object (#32981)', () => {
  const agent = new Agent({ id: 'a', name: 'a', instructions: 'x', model: 'openai/gpt-5' });

  it('types defaulted fields as present (zod v4, generate)', async () => {
    const r = await agent.generate('hi', {
      structuredOutput: { schema: z.object({ xs: z.array(z.string()).default([]) }) },
    });
    expectTypeOf(r.object.xs).toEqualTypeOf<string[]>();
  });

  it('types defaulted fields as present (zod v3, generate)', async () => {
    const r = await agent.generate('hi', {
      structuredOutput: { schema: z3.object({ xs: z3.array(z3.string()).default([]) }) },
    });
    expectTypeOf(r.object.xs).toEqualTypeOf<string[]>();
  });

  it('types defaulted fields as present (stream)', async () => {
    const s = await agent.stream('hi', {
      structuredOutput: { schema: z.object({ xs: z.array(z.string()).default([]) }) },
    });
    expectTypeOf((await s.object).xs).toEqualTypeOf<string[]>();
  });
});

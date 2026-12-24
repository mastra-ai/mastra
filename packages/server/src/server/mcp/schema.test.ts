import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { toJSONSchema } from './schema';

describe('toJSONSchema', () => {
  it('returns a fresh copy of a cached conversion, so callers can reshape it', () => {
    const schema = z.object({ name: z.string(), tags: z.array(z.string()).optional() });
    const first = toJSONSchema(schema)!;
    const expected = structuredClone(first);

    (first.properties as Record<string, unknown>).extra = { type: 'number' };
    delete (first.properties as Record<string, unknown>).name;
    first.required = [];

    const second = toJSONSchema(schema);
    expect(second).toEqual(expected);
    expect(second).not.toBe(first);
  });
});

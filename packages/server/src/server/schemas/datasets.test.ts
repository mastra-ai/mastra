import { describe, it, expect } from 'vitest';
import { listItemsQuerySchema, paginationQuerySchema, updateItemBodySchema } from './datasets';

describe('dataset list query schemas', () => {
  it.each([
    ['datasets and versions', paginationQuerySchema],
    ['items', listItemsQuerySchema],
  ])('%s rejects a fractional perPage and a negative page at the request boundary', (_label, schema) => {
    expect(schema.safeParse({ perPage: '2.5' }).success).toBe(false);
    expect(schema.safeParse({ page: '-1' }).success).toBe(false);
  });
});

describe('dataset item update body schema', () => {
  it.each([0, -1, 1.5, '2', null])('rejects expectedItemVersion %s', value => {
    expect(updateItemBodySchema.safeParse({ expectedItemVersion: value }).success).toBe(false);
  });

  it('accepts a positive integer expectedItemVersion and still allows omitting it', () => {
    expect(updateItemBodySchema.parse({ expectedItemVersion: 3 })).toEqual({ expectedItemVersion: 3 });
    expect(updateItemBodySchema.parse({ input: { q: 'x' } })).toEqual({ input: { q: 'x' } });
  });
});

import { describe, expect, it } from 'vitest';

import { buildFilterQuery, buildDeleteFilterQuery } from './sql-builder';

/**
 * Typed scalar equality predicate as emitted for `$eq`, a primitive shorthand
 * and a `$not`-nested `$eq`. Strings and booleans keep the text extraction (so a
 * B-tree metadataIndex on `metadata->>'k'` can still be used) behind a
 * `jsonb_typeof` guard; numbers compare as JSONB, so a stored `1.0` matches `1`.
 */
const typedEq = (type: string, jsonExpr: string, textExpr: string, param: string) =>
  type === 'string' || type === 'boolean'
    ? `(jsonb_typeof(${jsonExpr}) = '${type}' AND ${textExpr} = ${param}::text)`
    : `(jsonb_typeof(${jsonExpr}) = '${type}' AND ${jsonExpr} = ${param}::jsonb)`;

/** Typed scalar inequality predicate as emitted for `$ne` and `$nin` operands. */
const typedNe = (type: string, jsonExpr: string, textExpr: string, param: string) =>
  `(jsonb_typeof(${jsonExpr}) <> 'null' AND NOT (${typedEq(type, jsonExpr, textExpr, param)}))`;

/** `$in`/`$nin` string operands collapse into one type-guarded `text[]` parameter. */
const inStrings = (jsonExpr: string, textExpr: string, param: string) =>
  `(jsonb_typeof(${jsonExpr}) = 'string' AND ${textExpr} = ANY(${param}::text[]))`;

/**
 * `$in`/`$nin` boolean operands collapse into their own type-guarded `text[]`
 * parameter, so they stay index-usable through the same `metadata->>'k'`
 * expression a metadata index is built on.
 */
const inBooleans = (jsonExpr: string, textExpr: string, param: string) =>
  `(jsonb_typeof(${jsonExpr}) = 'boolean' AND ${textExpr} = ANY(${param}::text[]))`;

/** `$in`/`$nin` number, array and object operands collapse into one `jsonb[]` parameter. */
const inJson = (jsonExpr: string, param: string) => `(${jsonExpr} = ANY(${param}::jsonb[]))`;

describe('buildFilterQuery - top-level vs nested metadata field operators', () => {
  it('emits metadata->> for single top-level fields to match B-tree metadataIndexes', () => {
    const { sql, values } = buildFilterQuery({ resource_id: 'example-resource' }, 0, 10);
    expect(values).toEqual([0, 10, 'example-resource']);
    // The text extraction is preserved so a B-tree metadataIndex on
    // `metadata->>'resource_id'` can still be used; it is now type-guarded.
    expect(sql).toContain(typedEq('string', `metadata->'resource_id'`, `metadata->>'resource_id'`, '$3'));
  });

  it('emits metadata->> in buildDeleteFilterQuery for single top-level fields', () => {
    const { sql, values } = buildDeleteFilterQuery({ thread_id: 'thread-123' });
    expect(values).toEqual(['thread-123']);
    expect(sql).toContain(typedEq('string', `metadata->'thread_id'`, `metadata->>'thread_id'`, '$1'));
  });

  it('emits metadata#>> for nested dot-notation fields', () => {
    const { sql, values } = buildFilterQuery({ 'user.profile.id': 'user-1' }, 0, 10);
    expect(values).toEqual([0, 10, 'user-1']);
    expect(sql).toContain(typedEq('string', `metadata#>'{user,profile,id}'`, `metadata#>>'{user,profile,id}'`, '$3'));
  });

  it('emits a typed predicate for top-level basic comparison operators ($eq, $ne)', () => {
    const { sql: sqlEq } = buildFilterQuery({ status: { $eq: 'active' } }, 0, 10);
    expect(sqlEq).toContain(typedEq('string', `metadata->'status'`, `metadata->>'status'`, '$3'));

    const { sql: sqlNe } = buildFilterQuery({ status: { $ne: 'inactive' } }, 0, 10);
    expect(sqlNe).toContain(typedNe('string', `metadata->'status'`, `metadata->>'status'`, '$3'));
  });

  it('preserves $nor negation in search and delete filters', () => {
    const filter = { $nor: [{ status: 'active' }, { priority: 'high' }] };

    const { sql: searchSql } = buildFilterQuery(filter, 0, 10);
    expect(searchSql).toBe(
      `WHERE NOT (${typedEq('string', `metadata->'status'`, `metadata->>'status'`, '$3')} OR ${typedEq('string', `metadata->'priority'`, `metadata->>'priority'`, '$4')})`,
    );

    const { sql: deleteSql } = buildDeleteFilterQuery(filter);
    expect(deleteSql).toBe(
      `WHERE NOT (${typedEq('string', `metadata->'status'`, `metadata->>'status'`, '$1')} OR ${typedEq('string', `metadata->'priority'`, `metadata->>'priority'`, '$2')})`,
    );
  });
});

describe('buildFilterQuery - numeric range operators', () => {
  // JSONB metadata is schemaless: a single row with a non-numeric value at a
  // filtered path (e.g. { price: 'N/A' }) used to make Postgres cast the whole
  // column to ::numeric and raise 22P02, failing the entire query. The generated
  // SQL must guard the cast with jsonb_typeof so non-numeric rows simply don't match.
  const operators = [
    { op: '$gt', symbol: '>' },
    { op: '$gte', symbol: '>=' },
    { op: '$lt', symbol: '<' },
    { op: '$lte', symbol: '<=' },
  ] as const;

  for (const { op, symbol } of operators) {
    it(`${op} guards the numeric cast with jsonb_typeof so mixed-type metadata doesn't fail the query`, () => {
      const { sql, values } = buildFilterQuery({ price: { [op]: 50 } }, 0, 10);

      // The value is appended after [minScore, topK].
      expect(values).toEqual([0, 10, 50]);
      expect(sql).toContain(`jsonb_typeof(metadata->'price') = 'number'`);
      expect(sql).toContain(`(metadata->>'price')::numeric ${symbol} $3::numeric`);
      expect(sql).toContain('ELSE NULL');
      // The bare, unguarded cast must no longer appear on its own.
      expect(sql).not.toMatch(/(?<!THEN )\(metadata->>'price'\)::numeric/);
    });
  }

  it('combines guarded conditions with AND for a range on the same field', () => {
    const { sql, values } = buildFilterQuery({ price: { $gte: 20, $lte: 80 } }, 0, 10);

    expect(values).toEqual([0, 10, 20, 80]);
    expect(sql).toContain(`jsonb_typeof(metadata->'price') = 'number'`);
    expect(sql).toContain(`(metadata->>'price')::numeric >= $3::numeric`);
    expect(sql).toContain(`(metadata->>'price')::numeric <= $4::numeric`);
  });

  it('keeps text comparison (no cast, no guard) when the filter value is non-numeric', () => {
    // e.g. ISO date strings sort correctly as text and never hit the numeric cast.
    const { sql } = buildFilterQuery({ createdAt: { $gt: '2024-01-01' } }, 0, 10);

    expect(sql).toContain(`metadata->>'createdAt' > $3::text`);
    expect(sql).not.toContain('::numeric');
    expect(sql).not.toContain('jsonb_typeof');
  });

  it('rewrites the guard to the element alias inside $elemMatch', () => {
    const { sql } = buildFilterQuery({ items: { $elemMatch: { price: { $gt: 10 } } } }, 0, 10);

    // Both the jsonb_typeof guard and the cast must reference `elem`, not `metadata`.
    expect(sql).toContain(`jsonb_typeof(elem->'price') = 'number'`);
    expect(sql).toContain(`(elem->>'price')::numeric > `);
    expect(sql).not.toContain(`metadata->'price'`);
  });
});

describe('$elemMatch with multiple operators on one field', () => {
  const filter = { reviews: { $elemMatch: { score: { $gte: 4, $lte: 4 } } } };

  it('keeps both range bounds on the same array element when querying', () => {
    const { sql, values } = buildFilterQuery(filter, 0, 10);

    expect(values).toEqual([0, 10, 4, 4]);
    expect(sql).toContain(`(elem->>'score')::numeric >= $3::numeric`);
    expect(sql).toContain(`(elem->>'score')::numeric <= $4::numeric`);
    expect(sql).toMatch(/>= \$3::numeric.*AND.*<= \$4::numeric/s);
  });

  it('keeps both range bounds on the same array element when deleting', () => {
    const { sql, values } = buildDeleteFilterQuery(filter);

    expect(values).toEqual([4, 4]);
    expect(sql).toContain(`(elem->>'score')::numeric >= $1::numeric`);
    expect(sql).toContain(`(elem->>'score')::numeric <= $2::numeric`);
  });

  it('advances placeholders only for operators that bind values', () => {
    const { sql, values } = buildFilterQuery(
      { reviews: { $elemMatch: { score: { $exists: true, $gte: 4, $lte: 5 }, author: 'user4' } } },
      0,
      10,
    );

    expect(values).toEqual([0, 10, 4, 5, 'user4']);
    expect(sql).toContain(`elem ? 'score'`);
    expect(sql).toContain(`(elem->>'score')::numeric >= $3::numeric`);
    expect(sql).toContain(`(elem->>'score')::numeric <= $4::numeric`);
    expect(sql).toContain(`elem->>'author' = $5`);
  });

  it('rejects a nested field with no operators instead of matching every element', () => {
    expect(() => buildDeleteFilterQuery({ reviews: { $elemMatch: { score: {} } } })).toThrow(
      '$elemMatch field score requires at least one operator',
    );
  });

  it('compares scalar array elements directly in search and delete', () => {
    const filter = { scores: { $elemMatch: { $gte: 4, $lte: 5 } } };
    const search = buildFilterQuery(filter, 0, 10);
    const del = buildDeleteFilterQuery(filter);

    expect(search.values).toEqual([0, 10, 4, 5]);
    expect(search.sql).toContain("jsonb_typeof(elem) = 'number'");
    expect(search.sql).toContain(`(elem #>> '{}')::numeric >= $3::numeric`);
    expect(search.sql).toContain(`(elem #>> '{}')::numeric <= $4::numeric`);
    expect(del.values).toEqual([4, 5]);
    expect(del.sql).toContain(`(elem #>> '{}')::numeric >= $1::numeric`);
    expect(del.sql).toContain(`(elem #>> '{}')::numeric <= $2::numeric`);
  });

  it('negates a nested range while keeping subsequent placeholders', () => {
    const filter = { reviews: { $elemMatch: { score: { $gte: 4, $not: { $gt: 5 } }, author: 'user4' } } };
    const search = buildFilterQuery(filter, 0, 10);
    const del = buildDeleteFilterQuery(filter);

    expect(search.values).toEqual([0, 10, 4, 5, 'user4']);
    expect(search.sql).toContain(`NOT (`);
    expect(search.sql).toContain(`(elem->>'score')::numeric > $4::numeric`);
    expect(search.sql).toContain(`elem->>'author' = $5`);
    expect(del.values).toEqual([4, 5, 'user4']);
    expect(del.sql).toContain(`(elem->>'score')::numeric > $2::numeric`);
    expect(del.sql).toContain(`elem->>'author' = $3`);
  });

  it('negates missing and non-numeric nested fields as non-matches', () => {
    const filter = { reviews: { $elemMatch: { score: { $not: { $gt: 5 } } } } };
    const search = buildFilterQuery(filter, 0, 10);
    const del = buildDeleteFilterQuery(filter);

    // The numeric guard returns NULL for missing/non-numeric scores; negation must treat NULL as false.
    expect(search.sql).toContain(`NOT (COALESCE((CASE WHEN jsonb_typeof(elem->'score') = 'number'`);
    expect(search.sql).toContain(`> $3::numeric ELSE NULL END), FALSE))`);
    expect(search.values).toEqual([0, 10, 5]);
    expect(del.sql).toContain(`NOT (COALESCE((CASE WHEN jsonb_typeof(elem->'score') = 'number'`);
    expect(del.sql).toContain(`> $1::numeric ELSE NULL END), FALSE))`);
    expect(del.values).toEqual([5]);
  });

  it('escapes wildcard characters in nested contains values', () => {
    const filter = { reviews: { $elemMatch: { author: { $ne: 'blocked', $contains: 'user_' } } } };
    expect(buildFilterQuery(filter, 0, 10).values).toEqual([0, 10, 'blocked', 'user\\_']);
    expect(buildDeleteFilterQuery(filter).values).toEqual(['blocked', 'user\\_']);
  });

  it('binds every value from nested elemMatch before the following field', () => {
    const filter = {
      groups: { $elemMatch: { reviews: { $elemMatch: { score: { $gte: 4, $lte: 5 } } }, label: 'x' } },
    };
    const search = buildFilterQuery(filter, 0, 10);
    const del = buildDeleteFilterQuery(filter);

    expect(search.values).toEqual([0, 10, 4, 5, 'x']);
    expect(search.sql).toContain(`(elem->>'score')::numeric <= $4::numeric`);
    expect(search.sql).toContain(`elem->>'label' = $5`);
    expect(del.values).toEqual([4, 5, 'x']);
    expect(del.sql).toContain(`elem->>'label' = $3`);
  });
});

describe('buildFilterQuery - multi-key branches inside logical operators', () => {
  // Each object in an $or/$nor array is one branch, and the keys of a branch
  // are an implicit AND (same as at the top level of a filter).
  it('ANDs the keys of one $or branch', () => {
    const filter = { $or: [{ category: 'electronics', available: true }, { price: 5 }] };

    const search = buildFilterQuery(filter, 0, 10);
    expect(search.values).toEqual([0, 10, 'electronics', true, 5]);
    expect(search.sql).toBe(
      `WHERE ((${typedEq('string', `metadata->'category'`, `metadata->>'category'`, '$3')} AND ${typedEq('boolean', `metadata->'available'`, `metadata->>'available'`, '$4')}) OR ${typedEq('number', `metadata->'price'`, `metadata->>'price'`, '$5')})`,
    );

    const del = buildDeleteFilterQuery(filter);
    expect(del.values).toEqual(['electronics', true, 5]);
    expect(del.sql).toBe(
      `WHERE ((${typedEq('string', `metadata->'category'`, `metadata->>'category'`, '$1')} AND ${typedEq('boolean', `metadata->'available'`, `metadata->>'available'`, '$2')}) OR ${typedEq('number', `metadata->'price'`, `metadata->>'price'`, '$3')})`,
    );
  });

  it('negates the whole branch for $nor', () => {
    const filter = { $nor: [{ status: 'archived', pinned: false }] };

    expect(buildFilterQuery(filter, 0, 10).sql).toBe(
      `WHERE NOT ((${typedEq('string', `metadata->'status'`, `metadata->>'status'`, '$3')} AND ${typedEq('boolean', `metadata->'pinned'`, `metadata->>'pinned'`, '$4')}))`,
    );
    expect(buildDeleteFilterQuery(filter).sql).toBe(
      `WHERE NOT ((${typedEq('string', `metadata->'status'`, `metadata->>'status'`, '$1')} AND ${typedEq('boolean', `metadata->'pinned'`, `metadata->>'pinned'`, '$2')}))`,
    );
  });

  it('keeps field keys that sit next to a nested logical operator', () => {
    const filter = { $or: [{ $and: [{ a: 1 }], c: 2 }, { d: 3 }] };

    const search = buildFilterQuery(filter, 0, 10);
    expect(search.values).toEqual([0, 10, 1, 2, 3]);
    expect(search.sql).toBe(
      `WHERE (((${typedEq('number', `metadata->'a'`, `metadata->>'a'`, '$3')}) AND ${typedEq('number', `metadata->'c'`, `metadata->>'c'`, '$4')}) OR ${typedEq('number', `metadata->'d'`, `metadata->>'d'`, '$5')})`,
    );

    const del = buildDeleteFilterQuery(filter);
    expect(del.values).toEqual([1, 2, 3]);
    expect(del.sql).toBe(
      `WHERE (((${typedEq('number', `metadata->'a'`, `metadata->>'a'`, '$1')}) AND ${typedEq('number', `metadata->'c'`, `metadata->>'c'`, '$2')}) OR ${typedEq('number', `metadata->'d'`, `metadata->>'d'`, '$3')})`,
    );
  });
});

describe('buildFilterQuery - $exists on nested metadata keys', () => {
  it('checks the nested path with #> instead of a literal top-level key', () => {
    const { sql } = buildFilterQuery({ 'doc.lang': { $exists: true } }, 0, 10);
    expect(sql).toContain(`WHERE metadata#>'{doc,lang}' IS NOT NULL`);
    expect(sql).not.toContain('?');
  });

  it('negates the nested path check for $exists: false in delete filters', () => {
    const { sql, values } = buildDeleteFilterQuery({ 'doc.lang': { $exists: false } });
    expect(values).toEqual([]);
    expect(sql).toBe(`WHERE NOT (metadata#>'{doc,lang}' IS NOT NULL)`);
  });

  it('handles deeply nested keys', () => {
    const { sql } = buildDeleteFilterQuery({ 'a.b.c': { $exists: true } });
    expect(sql).toBe(`WHERE metadata#>'{a,b,c}' IS NOT NULL`);
  });

  it('keeps the ? operator for top-level keys', () => {
    expect(buildDeleteFilterQuery({ tags: { $exists: true } }).sql).toBe(`WHERE metadata ? 'tags'`);
    expect(buildDeleteFilterQuery({ tags: { $exists: false } }).sql).toBe(`WHERE NOT (metadata ? 'tags')`);
  });

  it('rewrites nested $exists to the element alias inside $elemMatch', () => {
    const { sql } = buildFilterQuery({ items: { $elemMatch: { 'meta.lang': { $exists: true } } } }, 0, 10);
    expect(sql).toContain(`elem#>'{meta,lang}' IS NOT NULL`);
    expect(sql).not.toContain(`metadata#>'{meta,lang}'`);
  });
});

describe('buildFilterQuery - typed JSONB operands', () => {
  it.each([
    ['boolean false', false, 'boolean'],
    ['boolean true', true, 'boolean'],
    ['number 0', 0, 'number'],
    ['number 1', 1, 'number'],
    ['string "false"', 'false', 'string'],
    ['string "0"', '0', 'string'],
  ])('type-guards the %s shorthand and $eq form', (_label, value, type) => {
    const shorthand = buildFilterQuery({ flag: value }, 0, 10);
    expect(shorthand.sql).toContain(typedEq(type, `metadata->'flag'`, `metadata->>'flag'`, '$3'));
    expect(shorthand.values).toEqual([0, 10, value]);

    const explicit = buildFilterQuery({ flag: { $eq: value } }, 0, 10);
    expect(explicit.sql).toContain(typedEq(type, `metadata->'flag'`, `metadata->>'flag'`, '$3'));
    expect(explicit.values).toEqual([0, 10, value]);
  });

  it('type-guards nested dot-notation keys as well', () => {
    const { sql, values } = buildFilterQuery({ 'a.b': 1 }, 0, 10);
    expect(sql).toContain(typedEq('number', `metadata#>'{a,b}'`, `metadata#>>'{a,b}'`, '$3'));
    expect(values).toEqual([0, 10, 1]);
  });

  it('matches explicit null only, keeping it distinct from a missing key', () => {
    const { sql, values } = buildFilterQuery({ flag: null }, 0, 10);
    expect(sql).toContain(`jsonb_typeof(metadata->'flag') = 'null'`);
    expect(sql).not.toContain(`metadata->>'flag'`);
    expect(values).toEqual([0, 10]);
  });

  it('compares arrays and empty objects as whole JSONB values', () => {
    const arr = buildFilterQuery({ tags: { $eq: ['a', 'b'] } }, 0, 10);
    expect(arr.sql).toContain(`metadata->'tags' = $3::jsonb`);
    expect(arr.values).toEqual([0, 10, '["a","b"]']);

    // Only the empty object is a legal `$eq` operand at the type level
    // (`EmptyObject`); it is still compared as a whole JSONB value at runtime.
    const obj = buildFilterQuery({ meta: { $eq: {} } }, 0, 10);
    expect(obj.sql).toContain(`metadata->'meta' = $3::jsonb`);
    expect(obj.values).toEqual([0, 10, '{}']);
  });

  it('guards $ne with a present/non-null outer check, including $ne: null', () => {
    const { sql, values } = buildFilterQuery({ flag: { $ne: false } }, 0, 10);
    expect(sql).toContain(typedNe('boolean', `metadata->'flag'`, `metadata->>'flag'`, '$3'));
    expect(values).toEqual([0, 10, false]);

    const nullNe = buildFilterQuery({ flag: { $ne: null } }, 0, 10);
    expect(nullNe.sql).toContain(
      `(jsonb_typeof(metadata->'flag') <> 'null' AND NOT (jsonb_typeof(metadata->'flag') = 'null'))`,
    );
    expect(nullNe.values).toEqual([0, 10]);
  });

  it('groups $in operands into one bounded parameter per JSON type for scalars and array elements', () => {
    const { sql, values } = buildFilterQuery({ flag: { $in: ['false', true, 1] } }, 0, 10);
    expect(sql).toContain(`jsonb_array_elements(metadata->'flag') as arr_elem`);
    expect(sql).toContain(inStrings(`arr_elem`, `arr_elem #>> '{}'`, '$3'));
    expect(sql).toContain(inBooleans(`arr_elem`, `arr_elem #>> '{}'`, '$4'));
    expect(sql).toContain(inJson('arr_elem', '$5'));
    expect(sql).toContain(inStrings(`metadata->'flag'`, `metadata->>'flag'`, '$3'));
    expect(sql).toContain(inBooleans(`metadata->'flag'`, `metadata->>'flag'`, '$4'));
    expect(sql).toContain(inJson(`metadata->'flag'`, '$5'));
    expect(values).toEqual([0, 10, ['false'], ['true'], [1]]);
  });

  it('keeps a boolean-only $in on the index-comparable text membership', () => {
    // Booleans must bind as one type-guarded `text[]` parameter — the expression a
    // metadata index on `metadata->>'k'` is built on — with no `jsonb[]` parameter at
    // all, so `$in: [false, true]` stays index-usable.
    const { sql, values } = buildFilterQuery({ flag: { $in: [false, true] } }, 0, 10);

    expect(sql).not.toContain('::jsonb[]');
    expect(sql).toContain(inBooleans(`metadata->'flag'`, `metadata->>'flag'`, '$3'));
    expect(sql).toContain(inBooleans(`arr_elem`, `arr_elem #>> '{}'`, '$3'));
    expect(values).toEqual([0, 10, ['false', 'true']]);
  });

  it('keeps a large $in list to a bounded number of parameters', () => {
    // One parameter per operand used to exceed Postgres' 65535 bind-parameter
    // limit for big $in lists; the whole list must now bind as one array parameter
    // per JSON type in the list.
    const operands = Array.from({ length: 70_000 }, (_, i) => (i % 2 === 0 ? `s${i}` : i));
    const { sql, values } = buildFilterQuery({ flag: { $in: operands } }, 0, 10);

    expect(new Set(sql.match(/\$\d+/g)).size).toBe(2);
    expect(values).toEqual([
      0,
      10,
      operands.filter(v => typeof v === 'string'),
      operands.filter(v => typeof v === 'number'),
    ]);
  });

  it('matches nothing for an empty $in and any present non-null value for an empty $nin', () => {
    const emptyIn = buildFilterQuery({ flag: { $in: [] } }, 0, 10);
    expect(emptyIn.sql).toContain('FALSE');
    expect(emptyIn.values).toEqual([0, 10]);

    const emptyNin = buildFilterQuery({ flag: { $nin: [] } }, 0, 10);
    expect(emptyNin.sql).toContain(`jsonb_typeof(metadata->'flag') <> 'null'`);
    expect(emptyNin.values).toEqual([0, 10]);
  });

  it('negates $nin with the present/non-null guard for scalars and array elements', () => {
    const { sql, values } = buildFilterQuery({ flag: { $nin: [false, 'false'] } }, 0, 10);
    expect(sql).toContain(
      `jsonb_typeof(metadata->'flag') <> 'null' AND NOT ((${inStrings(`metadata->'flag'`, `metadata->>'flag'`, '$3')} OR ${inBooleans(`metadata->'flag'`, `metadata->>'flag'`, '$4')}))`,
    );
    expect(sql).toContain('NOT EXISTS (');
    expect(values).toEqual([0, 10, ['false'], ['false']]);
  });

  it('type-guards scalar $in / $nin operands inside $elemMatch', () => {
    const inSql = buildFilterQuery({ tags: { $elemMatch: { $in: ['a', 1] } } }, 0, 10);
    expect(inSql.sql).toContain(inStrings('elem', `elem #>> '{}'`, '$3'));
    expect(inSql.sql).toContain(inJson('elem', '$4'));
    expect(inSql.values).toEqual([0, 10, ['a'], [1]]);

    const ninSql = buildFilterQuery({ tags: { $elemMatch: { $nin: [false] } } }, 0, 10);
    expect(ninSql.sql).toContain(
      `jsonb_typeof(elem) <> 'null' AND NOT ((${inBooleans('elem', `elem #>> '{}'`, '$3')}))`,
    );
    expect(ninSql.sql).toContain('NOT EXISTS');
    expect(ninSql.values).toEqual([0, 10, ['false']]);
  });

  it('type-guards $eq / $ne on nested object arrays inside $elemMatch', () => {
    const eq = buildFilterQuery({ items: { $elemMatch: { price: 0 } } }, 0, 10);
    expect(eq.sql).toContain(typedEq('number', `elem->'price'`, `elem->>'price'`, '$3'));
    expect(eq.values).toEqual([0, 10, 0]);

    const ne = buildFilterQuery({ items: { $elemMatch: { price: { $ne: 1 } } } }, 0, 10);
    expect(ne.sql).toContain(typedNe('number', `elem->'price'`, `elem->>'price'`, '$3'));
    expect(ne.values).toEqual([0, 10, 1]);
  });
});

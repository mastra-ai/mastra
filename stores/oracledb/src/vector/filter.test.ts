import { describe, expect, it } from 'vitest';

import { buildMetadataWhereClause } from './filter';

// Filter tests assert SQL shape and bind behavior without depending on a live Oracle connection.
describe('buildMetadataWhereClause', () => {
  it('returns an empty clause for missing or empty filters', () => {
    expect(buildMetadataWhereClause()).toEqual({ sql: '', binds: {} });
    expect(buildMetadataWhereClause({})).toEqual({ sql: '', binds: {} });
  });

  it('builds equality filters over Oracle JSON metadata', () => {
    const filter = buildMetadataWhereClause({ resource_id: 'resource-1', thread_id: 'thread-1' });

    expect(filter.sql).toContain("JSON_VALUE(metadata, '$.resource_id' RETURNING VARCHAR2(4000) NULL ON ERROR)");
    expect(filter.sql).toContain("JSON_VALUE(metadata, '$.thread_id' RETURNING VARCHAR2(4000) NULL ON ERROR)");
    expect(filter.binds).toEqual({ b0: 'resource-1', b1: 'thread-1' });
  });

  it('builds logical filters and numeric comparisons', () => {
    const filter = buildMetadataWhereClause({
      $or: [{ priority: { $gte: 3 } }, { kind: { $in: ['memory', 'doc'] } }],
    });

    expect(filter.sql).toContain(' OR ');
    expect(filter.sql).toContain('RETURNING NUMBER NULL ON ERROR) >= :b0');
    expect(filter.sql).toContain('RETURNING VARCHAR2(4000) NULL ON ERROR) = :b1');
    expect(filter.sql).toContain('RETURNING VARCHAR2(4000) NULL ON ERROR) = :b2');
    expect(filter.sql).toContain(
      'JSON_EXISTS(metadata, \'$.kind[*]?(@.type() == "string" && @ == $b3)\' PASSING :b3 AS "b3")',
    );
  });

  it('supports direct array values, single-object logical filters, nested paths, dates, and RegExp values', () => {
    const filter = buildMetadataWhereClause({
      $and: { category: ['database', 'vector'] },
      profile: { tier: { name: 'gold' } },
      createdAt: { $eq: new Date('2026-01-01T00:00:00.000Z') },
      source: /oracle/i,
    });

    expect(filter.sql).toContain("$.category' RETURNING VARCHAR2(4000) NULL ON ERROR) = :b0");
    expect(filter.sql).toContain("$.category' RETURNING VARCHAR2(4000) NULL ON ERROR) = :b1");
    expect(filter.sql).toContain('$.profile.tier.name');
    expect(filter.sql).toContain('REGEXP_LIKE');
    expect(filter.sql).toContain(", 'i'");
    expect(Object.values(filter.binds)).toEqual(
      expect.arrayContaining(['database', 'vector', 'gold', '2026-01-01T00:00:00.000Z', 'oracle']),
    );
  });

  it('handles empty logical arrays with deterministic truth values', () => {
    expect(buildMetadataWhereClause({ $or: [] }).sql).toContain('1 = 0');
    expect(buildMetadataWhereClause({ $and: [] }).sql).toContain('1 = 1');
    expect(buildMetadataWhereClause({ $nor: [] }).sql).toContain('1 = 1');
  });

  it('uses JSON_EXISTS for existence checks', () => {
    const filter = buildMetadataWhereClause({ source_id: { $exists: true } });

    expect(filter.sql).toContain("JSON_EXISTS(metadata, '$.source_id')");
    expect(filter.binds).toEqual({});
  });

  it('uses NOT JSON_EXISTS for negative existence checks', () => {
    const filter = buildMetadataWhereClause({ source_id: { $exists: false } });

    expect(filter.sql).toContain("NOT JSON_EXISTS(metadata, '$.source_id')");
    expect(filter.binds).toEqual({});
  });

  it('supports not and nor filters', () => {
    const filter = buildMetadataWhereClause({
      $and: [{ project: 'oracle-mastra' }, { source_id: { $not: { $eq: 'draft' } } }],
      $nor: [{ archived: true }, { source_id: 'legacy' }],
    });

    expect(filter.sql).toContain('NOT (');
    expect(filter.sql).toContain(' OR ');
    expect(filter.binds).toMatchObject({ b0: 'oracle-mastra', b1: 'draft', b2: 'true', b3: 'legacy' });
  });

  it('supports array-oriented filters', () => {
    const filter = buildMetadataWhereClause({
      tags: { $all: ['oracle', 'mastra'], $size: 2 },
      chunks: { $elemMatch: { score: { $gte: 0.9 } } },
    });

    expect(filter.sql).toContain(
      'JSON_EXISTS(metadata, \'$.tags[*]?(@.type() == "string" && @ == $b0)\' PASSING :b0 AS "b0")',
    );
    expect(filter.sql).toContain('JSON_EXISTS(metadata, \'$.tags?(@.size() == $b2)\' PASSING :b2 AS "b2")');
    expect(filter.sql).toContain('JSON_EXISTS(metadata, \'$.chunks[*]?(@.score >= $b3)\' PASSING :b3 AS "b3")');
  });

  it('supports regex and contains filters', () => {
    const filter = buildMetadataWhereClause({
      source: { $regex: 'oracle.*database' },
      text: { $contains: 'Vector_Search' },
    });

    expect(filter.sql).toContain('REGEXP_LIKE');
    expect(filter.sql).toContain('LIKE');
    expect(filter.sql).toContain('JSON_EXISTS(metadata, \'$.text[*]?(@ == $b2)\' PASSING :b2 AS "b2")');
    expect(filter.binds).toEqual({ b0: 'oracle.*database', b1: 'vector\\_search', b2: 'Vector_Search' });
  });

  it('supports string contains against scalar and array metadata', () => {
    const filter = buildMetadataWhereClause({
      tags: { $contains: 'premium' },
    });

    expect(filter.sql).toContain(
      "LOWER(JSON_VALUE(metadata, '$.tags' RETURNING VARCHAR2(4000) NULL ON ERROR)) LIKE '%' || :b0 || '%'",
    );
    expect(filter.sql).toContain('JSON_EXISTS(metadata, \'$.tags[*]?(@ == $b1)\' PASSING :b1 AS "b1")');
    expect(filter.binds).toEqual({ b0: 'premium', b1: 'premium' });
  });

  it('supports contains over arrays and structured values', () => {
    const arrayFilter = buildMetadataWhereClause({ tags: { $contains: ['oracle', 'vector'] } });
    const objectFilter = buildMetadataWhereClause({ profile: { $contains: { tier: 'gold' } } });

    expect(arrayFilter.sql).toContain(`JSON_EXISTS(metadata, '$.tags[*]?(@.type() == "string" && @ == $b0)'`);
    expect(arrayFilter.sql).toContain(`JSON_EXISTS(metadata, '$.tags[*]?(@.type() == "string" && @ == $b1)'`);
    expect(objectFilter.sql).toContain("JSON_SERIALIZE(JSON_QUERY(metadata, '$.profile'");
    expect(objectFilter.binds).toEqual({ b0: '{"tier":"gold"}' });
  });

  it('supports negative set filters and nested not filters', () => {
    const filter = buildMetadataWhereClause({
      kind: { $nin: [] },
      profile: { $not: { tier: 'free' } },
      chunks: { $elemMatch: { score: { $nin: [] } } },
    });

    expect(filter.sql).toContain('1 = 1');
    expect(filter.sql).toContain('NOT (');
    expect(filter.sql).toContain('true');
  });

  it('supports null comparisons, empty sets, and elemMatch comparison variants', () => {
    const filter = buildMetadataWhereClause({
      deletedAt: { $eq: null },
      archivedAt: { $ne: null },
      kind: { $in: [] },
      tags: { $all: [] },
      values: { $elemMatch: { $ne: 'draft', $gt: 1, $lt: 10, $in: ['a', 'b'] } },
    });

    expect(filter.sql).toContain("$.deletedAt.type()' RETURNING VARCHAR2(64) NULL ON ERROR) = 'null'");
    expect(filter.sql).toContain("$.archivedAt.type()' RETURNING VARCHAR2(64) NULL ON ERROR) <> 'null'");
    expect(filter.sql).not.toContain('IS NULL');
    expect(filter.sql).toContain('1 = 0');
    expect(filter.sql).toContain('1 = 1');
    expect(filter.sql).toContain('@ != $');
    expect(filter.sql).toContain('@ > $');
    expect(filter.sql).toContain('@ < $');
    expect(filter.sql).toContain(' || ');
  });

  it('supports case-insensitive regex prefixes and elemMatch set edge cases', () => {
    const filter = buildMetadataWhereClause({
      source: { $regex: '(?i)oracle.*database' },
      values: {
        $elemMatch: {
          $in: [],
          category: { $lte: 10, $nin: ['archived', 'draft'] },
        },
      },
    });

    expect(filter.sql).toContain(
      "REGEXP_LIKE(JSON_VALUE(metadata, '$.source' RETURNING VARCHAR2(4000) NULL ON ERROR), :b0, 'i')",
    );
    expect(filter.sql).toContain('false');
    expect(filter.sql).toContain('@.category <= $');
    expect(filter.sql).toContain('@.category != $');
    expect(filter.binds.b0).toBe('oracle.*database');
  });

  describe('stored JSON type (#32652)', () => {
    const typeOf = (path: string) => `JSON_VALUE(metadata, '${path}.type()' RETURNING VARCHAR2(64) NULL ON ERROR)`;
    const text = (path: string) => `JSON_VALUE(metadata, '${path}' RETURNING VARCHAR2(4000) NULL ON ERROR)`;
    const num = (path: string) => `JSON_VALUE(metadata, '${path}' RETURNING NUMBER NULL ON ERROR)`;

    it('matches a boolean only against stored JSON booleans, not the string "false"', () => {
      const filter = buildMetadataWhereClause({ flag: false });

      expect(filter.sql).toBe(`WHERE ((${typeOf('$.flag')} = 'boolean' AND ${text('$.flag')} = :b0))`);
      expect(filter.binds).toEqual({ b0: 'false' });
    });

    it('matches numbers and strings only against stored values of the same JSON type', () => {
      expect(buildMetadataWhereClause({ n: 1 }).sql).toBe(
        `WHERE ((${typeOf('$.n')} IN ('number', 'double', 'float') AND ${num('$.n')} = :b0))`,
      );
      expect(buildMetadataWhereClause({ n: '1' }).sql).toBe(
        `WHERE ((${typeOf('$.n')} = 'string' AND ${text('$.n')} = :b0))`,
      );
      expect(buildMetadataWhereClause({ createdAt: { $gte: new Date('2026-01-01T00:00:00.000Z') } })).toEqual({
        sql: `WHERE (((${typeOf('$.createdAt')} = 'string' AND ${text('$.createdAt')} >= :b0)))`,
        binds: { b0: '2026-01-01T00:00:00.000Z' },
      });
    });

    it('guards range comparisons with the operand JSON type', () => {
      expect(buildMetadataWhereClause({ priority: { $gt: 3 } }).sql).toBe(
        `WHERE (((${typeOf('$.priority')} IN ('number', 'double', 'float') AND ${num('$.priority')} > :b0)))`,
      );
      expect(buildMetadataWhereClause({ name: { $lt: 'm' } }).sql).toBe(
        `WHERE (((${typeOf('$.name')} = 'string' AND ${text('$.name')} < :b0)))`,
      );
    });

    it('matches explicit null only against a stored JSON null', () => {
      expect(buildMetadataWhereClause({ k: null }).sql).toBe(`WHERE (${typeOf('$.k')} = 'null')`);
      expect(buildMetadataWhereClause({ k: { $eq: null } }).sql).toBe(`WHERE ((${typeOf('$.k')} = 'null'))`);
    });

    it('$ne null keeps every present non-null value, including arrays and objects', () => {
      expect(buildMetadataWhereClause({ k: { $ne: null } }).sql).toBe(`WHERE ((${typeOf('$.k')} <> 'null'))`);
    });

    it('$ne keeps present values of a different JSON type and drops missing or null keys', () => {
      const filter = buildMetadataWhereClause({ flag: { $ne: false } });

      expect(filter.sql).toBe(
        `WHERE ((${typeOf('$.flag')} <> 'null' AND NOT ((${typeOf('$.flag')} = 'boolean' AND ${text('$.flag')} = :b0))))`,
      );
      expect(filter.binds).toEqual({ b0: 'false' });
    });

    it('types every $in operand on its own and checks array elements by JSON type', () => {
      const filter = buildMetadataWhereClause({ n: { $in: [1, '01', false, null] } });

      expect(filter.sql).toBe(
        `WHERE (((${[
          `(${typeOf('$.n')} IN ('number', 'double', 'float') AND ${num('$.n')} = :b0)`,
          `(${typeOf('$.n')} = 'string' AND ${text('$.n')} = :b1)`,
          `(${typeOf('$.n')} = 'boolean' AND ${text('$.n')} = :b2)`,
          `${typeOf('$.n')} = 'null'`,
          `JSON_EXISTS(metadata, '$.n[*]?((@.type() == "number" || @.type() == "double" || @.type() == "float") && @ == $b3)' PASSING :b3 AS "b3")`,
          `JSON_EXISTS(metadata, '$.n[*]?(@.type() == "string" && @ == $b4)' PASSING :b4 AS "b4")`,
          `JSON_EXISTS(metadata, '$.n[*]?(@.type() == "boolean" && @ == false)')`,
          `JSON_EXISTS(metadata, '$.n[*]?(@.type() == "null")')`,
        ].join(' OR ')})))`,
      );
      expect(filter.binds).toEqual({ b0: 1, b1: '01', b2: 'false', b3: 1, b4: '01' });
    });

    it('$nin drops missing and null keys and keeps values of a different JSON type', () => {
      const filter = buildMetadataWhereClause({ flag: { $nin: [true] } });

      expect(filter.sql).toBe(
        `WHERE (((${typeOf('$.flag')} <> 'null' AND NOT ((${typeOf('$.flag')} = 'boolean' AND ${text('$.flag')} = :b0)) AND NOT (JSON_EXISTS(metadata, '$.flag[*]?(@.type() == "boolean" && @ == true)')))))`,
      );
      expect(filter.binds).toEqual({ b0: 'true' });
    });

    it('checks $all elements by JSON type', () => {
      const filter = buildMetadataWhereClause({ tags: { $all: ['oracle', 2] } });

      expect(filter.sql).toBe(
        `WHERE ((JSON_EXISTS(metadata, '$.tags[*]?(@.type() == "string" && @ == $b0)' PASSING :b0 AS "b0") AND JSON_EXISTS(metadata, '$.tags[*]?((@.type() == "number" || @.type() == "double" || @.type() == "float") && @ == $b1)' PASSING :b1 AS "b1")))`,
      );
      expect(filter.binds).toEqual({ b0: 'oracle', b1: 2 });
    });
  });

  it('quotes non-identifier metadata paths instead of interpolating raw SQL', () => {
    const filter = buildMetadataWhereClause({ "source-id') or 1=1 --": 'safe' });

    expect(filter.sql).toContain('$."source-id\'\') or 1=1 --"');
    expect(filter.binds).toEqual({ b0: 'safe' });
  });

  it('rejects invalid filter operators and operands', () => {
    expect(() => buildMetadataWhereClause('bad' as any)).toThrow(/must be an object/i);
    expect(() => buildMetadataWhereClause({ $bad: {} } as any)).toThrow(/Unsupported root/i);
    expect(() => buildMetadataWhereClause({ $not: {} })).toThrow(/\$not requires/i);
    expect(() => buildMetadataWhereClause({ source_id: { $not: {} } })).toThrow(/\$not requires/i);
    expect(() => buildMetadataWhereClause({ tags: { $size: -1 } })).toThrow(/\$size requires/i);
    expect(() => buildMetadataWhereClause({ chunks: { $elemMatch: 'bad' } })).toThrow(/\$elemMatch requires/i);
    expect(() => buildMetadataWhereClause({ chunks: { $elemMatch: { $bad: true } } })).toThrow(
      /Unsupported \$elemMatch operator/i,
    );
  });

  it('treats a bare Date value as direct equality instead of an empty nested object', () => {
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const filter = buildMetadataWhereClause({ createdAt });

    expect(filter.sql).toContain("JSON_VALUE(metadata, '$.createdAt' RETURNING VARCHAR2(4000) NULL ON ERROR) = :b0");
    expect(filter.binds).toEqual({ b0: '2026-01-01T00:00:00.000Z' });
  });

  it('rejects a genuinely empty nested object instead of emitting an empty predicate', () => {
    expect(() => buildMetadataWhereClause({ profile: {} })).toThrow(/cannot be an empty object/i);
  });

  it('rejects an object that mixes operator keys with plain nested fields', () => {
    expect(() => buildMetadataWhereClause({ profile: { $exists: true, tier: 'gold' } as any })).toThrow(
      /mixed operator\/nested-field/i,
    );
  });
});

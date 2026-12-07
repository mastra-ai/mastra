import { describe, expect, it } from 'vitest';

import { MemoryDSQL } from './domains/memory';
import { ObservabilityDSQL } from './domains/observability';
import { ScoresDSQL } from './domains/scores';

// A long but valid schemaName used to push default index names past the
// 63-byte identifier limit. createIndex rejected those names before sending any
// SQL, and createDefaultIndexes only logged a warning, so the indexes were
// silently missing. The client is stubbed at the SQL boundary because the
// rejection happens before any query reaches DSQL.
const createDomains = (schemaName: string) => {
  const createdIndexes: string[] = [];
  const client = {
    oneOrNone: async (sql: string) => {
      const name = sql.match(/CREATE (?:UNIQUE )?INDEX ASYNC "([^"]+)"/)?.[1];
      if (name) createdIndexes.push(name);
      return null;
    },
    none: async () => {},
    any: async () => [],
    manyOrNone: async () => [],
  };
  const domains = [MemoryDSQL, ScoresDSQL, ObservabilityDSQL].map(
    Domain => new Domain({ client: client as any, schemaName }),
  );
  return { domains, createdIndexes };
};

describe('DSQL default indexes with a long schemaName', () => {
  it('creates every default index with a unique name that fits in 63 bytes', async () => {
    const { domains, createdIndexes } = createDomains('tenant_production_eu_west');

    for (const domain of domains) await domain.createDefaultIndexes();

    const expected = domains.flatMap(domain => domain.getDefaultIndexDefinitions().map(def => def.name));
    expect(expected).toHaveLength(11);
    expect(createdIndexes).toEqual(expected);
    expect(new Set(createdIndexes).size).toBe(createdIndexes.length);
    for (const name of createdIndexes) expect(Buffer.byteLength(name, 'utf-8')).toBeLessThanOrEqual(63);
  });

  it('keeps names that already fit unchanged, so existing indexes are reused', async () => {
    const { domains, createdIndexes } = createDomains('short_schema');

    for (const domain of domains) await domain.createDefaultIndexes();

    expect(createdIndexes).toContain('short_schema_mastra_threads_resourceid_createdat_idx');
    expect(createdIndexes).toContain('short_schema_mastra_scores_trace_id_span_id_created_at_idx');
    expect(createdIndexes).toContain('short_schema_mastra_ai_spans_startedatz_idx');
    expect(createdIndexes).toHaveLength(11);
  });
});

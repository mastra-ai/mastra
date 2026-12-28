import { Knowledge, knowledgeMemoryScopes } from '@mastra/core/knowledge';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { PgVector } from '../../../vector';
import { PostgresStore } from '../../index';
import { connectionString as defaultConnectionString } from '../../test-utils';

it('switches Knowledge to halfvec and refuses oversized models before embedding any pages', async () => {
  const connectionString = process.env.KNOWLEDGE_PG_URL ?? defaultConnectionString;
  const pool = new Pool({ connectionString });
  const schemaName = `knowledge_dimensions_${process.pid}`;
  await pool.query(`CREATE SCHEMA "${schemaName}"`);
  const vector = new PgVector({ connectionString, schemaName, id: 'dimensions' });
  try {
    const storage = new PostgresStore({ id: 'dimensions', pool, schemaName, disableInit: true });
    await (await storage.getStore('knowledge'))!.init();
    const inputs: string[] = [];
    const model = (dimension: number) =>
      new Knowledge({
        storage,
        scopes: knowledgeMemoryScopes(),
        vector,
        embedder: {
          specificationVersion: 'v2',
          provider: 'test',
          modelId: `model-${dimension}`,
          maxEmbeddingsPerCall: 1,
          supportsParallelCalls: true,
          doEmbed: async ({ values }: { values: string[] }) => {
            inputs.push(...values);
            return { embeddings: values.map(() => Array.from({ length: dimension }, () => 0.5)) };
          },
        },
      });
    await model(2000).upsertPage({ scope: 'org:acme', path: 'returns', name: 'Returns', body: 'refund' });
    const names = () => vector.listIndexes();
    const [first] = await names();
    expect((await vector.describeIndex({ indexName: first! })).vectorType).toBe('vector');
    for (const dimension of [2001, 3072, 4000]) {
      const before = await names();
      const result = await model(dimension).reembed();
      expect(result.failed).toEqual([]);
      const indexName = (await names()).find(name => !before.includes(name))!;
      expect((await vector.describeIndex({ indexName })).vectorType).toBe('halfvec');
    }
    const before = await names();
    inputs.length = 0;
    await expect(model(4001).reembed()).rejects.toThrow(/4001.*4000/);
    expect(inputs.join(' ')).not.toContain('refund');
    expect(await names()).toEqual(before);
  } finally {
    await vector.disconnect();
    await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await pool.end();
  }
}, 60000);

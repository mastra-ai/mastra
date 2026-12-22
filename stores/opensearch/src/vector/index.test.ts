// To setup a Opensearch server, run the docker compose file in the opensearch directory
import { createVectorTestSuite } from '@internal/storage-test-utils';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { OpenSearchVector } from './index';

describe('OpenSearchVector', () => {
  let vectorDB: OpenSearchVector;
  const node = 'http://localhost:9200';

  beforeAll(async () => {
    // Initialize OpenSearchVector
    vectorDB = new OpenSearchVector({ node, id: 'opensearch-test' });
  });

  afterAll(async () => {
    // Clean up any remaining test indexes
    try {
      await vectorDB.deleteIndex({ indexName: 'duplicate-test' });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('Error Handling', () => {
    it('should handle duplicate index creation gracefully', async () => {
      const infoSpy = vi.spyOn(vectorDB['logger'], 'info');
      const warnSpy = vi.spyOn(vectorDB['logger'], 'warn');

      const duplicateIndexName = `duplicate-test`;
      const dimension = 768;

      try {
        // Create index first time
        await vectorDB.createIndex({
          indexName: duplicateIndexName,
          dimension,
          metric: 'cosine',
        });

        // Try to create with same dimensions - should not throw
        await expect(
          vectorDB.createIndex({
            indexName: duplicateIndexName,
            dimension,
            metric: 'cosine',
          }),
        ).resolves.not.toThrow();

        expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('already exists with'));

        // Try to create with same dimensions and different metric - should not throw
        await expect(
          vectorDB.createIndex({
            indexName: duplicateIndexName,
            dimension,
            metric: 'euclidean',
          }),
        ).resolves.not.toThrow();

        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Attempted to create index with metric'));

        // Try to create with different dimensions - should throw
        await expect(
          vectorDB.createIndex({
            indexName: duplicateIndexName,
            dimension: dimension + 1,
            metric: 'cosine',
          }),
        ).rejects.toThrow(
          `Index "${duplicateIndexName}" already exists with ${dimension} dimensions, but ${dimension + 1} dimensions were requested`,
        );
      } finally {
        infoSpy.mockRestore();
        warnSpy.mockRestore();
        // Cleanup
        await vectorDB.deleteIndex({ indexName: duplicateIndexName });
      }
    });
  });
});

// Shared vector store test suite
const opensearchVector = new OpenSearchVector({ node: 'http://localhost:9200', id: 'opensearch-shared-test' });

createVectorTestSuite({
  vector: opensearchVector,
  createIndex: async (indexName, options) => {
    await opensearchVector.createIndex({ indexName, dimension: 1536, metric: options?.metric });
  },
  deleteIndex: async (indexName: string) => {
    await opensearchVector.deleteIndex({ indexName });
  },
  waitForIndexing: async () => {
    // OpenSearch indexes immediately with refresh: true
    await new Promise(resolve => setTimeout(resolve, 100));
  },
  supportsRegex: false,
  supportsContains: false,
  supportsNorOperator: false,
  supportsElemMatch: false,
  supportsSize: false,
  supportsEmptyLogicalOperators: false,
  // OpenSearch doesn't support advanced $not patterns like field-level $not
  supportsAdvancedNotSyntax: false,
});

describe('Date metadata filters', () => {
  const indexName = `date_filters_${Date.now()}`;
  const jan = new Date('2024-01-01T00:00:00.000Z');
  const feb = new Date('2024-02-01T00:00:00.000Z');

  const remaining = async (filter?: any) => {
    const results = await opensearchVector.query({ indexName, queryVector: [1, 1, 1], topK: 10, filter });
    return results.map(r => r.metadata?.name).sort();
  };

  beforeEach(async () => {
    await opensearchVector.createIndex({ indexName, dimension: 3 });
    await opensearchVector.upsert({
      indexName,
      vectors: [
        [1, 0, 0],
        [0, 1, 0],
      ],
      metadata: [
        { name: 'jan', createdAt: jan, nested: { at: jan } },
        { name: 'feb', createdAt: feb, nested: { at: feb } },
      ],
    });
  });

  afterEach(async () => {
    await opensearchVector.deleteIndex({ indexName });
  });

  it.each([
    ['plain date', { createdAt: jan }, ['jan']],
    ['nested date', { nested: { at: jan } }, ['jan']],
    ['$eq', { createdAt: { $eq: jan } }, ['jan']],
    ['$ne', { createdAt: { $ne: jan } }, ['feb']],
    ['$in', { createdAt: { $in: [jan] } }, ['jan']],
    ['$or', { $or: [{ createdAt: jan }, { createdAt: feb }] }, ['feb', 'jan']],
  ])('matches by %s', async (_name, filter, expected) => {
    expect(await remaining(filter)).toEqual(expected);
  });

  it('deletes only the vectors with that date', async () => {
    await opensearchVector.deleteVectors({ indexName, filter: { createdAt: jan } as any });
    expect(await remaining()).toEqual(['feb']);
  });

  it('updates only the vectors with that date', async () => {
    await opensearchVector.updateVector({
      indexName,
      filter: { createdAt: jan } as any,
      update: { metadata: { name: 'updated' } },
    });
    expect(await remaining()).toEqual(['feb', 'updated']);
  });

  it.each([{ $and: [] }, { $and: [{}] }, { $or: [{ createdAt: jan }, {}] }])(
    'refuses to delete or update with %j',
    async filter => {
      await expect(opensearchVector.deleteVectors({ indexName, filter: filter as any })).rejects.toThrow();
      await expect(
        opensearchVector.updateVector({ indexName, filter: filter as any, update: { metadata: { name: 'x' } } }),
      ).rejects.toThrow();
      expect(await remaining()).toEqual(['feb', 'jan']);
    },
  );
});

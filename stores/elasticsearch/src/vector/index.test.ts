// To setup an ElasticSearch server, run the docker compose file in the elasticsearch directory
import { Client } from '@elastic/elasticsearch';
import { createVectorTestSuite } from '@internal/storage-test-utils';
import dotenv from 'dotenv';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ElasticSearchVector } from './index';

dotenv.config();

describe('ElasticSearchVector', () => {
  let vectorDB: ElasticSearchVector;
  const url = process.env.ELASTICSEARCH_URL || 'http://localhost:9200';
  const api_key = process.env.ELASTICSEARCH_API_KEY || '';

  beforeAll(async () => {
    // Initialize ElasticSearchVector
    console.log(`🚀 Running tests against Elasticsearch: ${url}`);
    console.log(`Using API Key: ${api_key ? '****' + api_key.slice(-4) : 'None'}`);

    vectorDB = new ElasticSearchVector({
      url,
      id: 'elasticsearch-test',
      ...(api_key ? { auth: { apiKey: api_key } } : {}),
    });
  });

  describe('Error Handling', () => {
    it('should handle duplicate index creation gracefully', async () => {
      const infoSpy = vi.spyOn(vectorDB['logger'], 'info');
      const warnSpy = vi.spyOn(vectorDB['logger'], 'warn');

      const duplicateIndexName = `duplicate-test-${Date.now()}`;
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

  describe('Constructor', () => {
    it('should throw error if neither client nor url is passed', async () => {
      expect(() => {
        // @ts-expect-error - testing runtime validation for JS callers
        new ElasticSearchVector({
          id: 'elasticsearch-shared-test',
          auth: { apiKey: process.env.ELASTICSEARCH_API_KEY ?? '' },
        });
      }).toThrowError('Invalid config: provide either { client } or { url }.');
    });

    it('should initialize with url', async () => {
      expect(() => {
        new ElasticSearchVector({
          url: process.env.ELASTICSEARCH_URL || 'http://localhost:9200',
          id: 'elasticsearch-shared-test',
        });
      }).not.toThrowError();
    });

    it('should initialize with client', async () => {
      expect(() => {
        const client = new Client({
          node: process.env.ELASTICSEARCH_URL || 'http://localhost:9200',
        });
        new ElasticSearchVector({
          id: 'elasticsearch-shared-test',
          client: client,
        });
      }).not.toThrowError();
    });
  });
});

// Shared vector store test suite
const elasticSearchApiKey = process.env.ELASTICSEARCH_API_KEY;
const elasticSearchVector = new ElasticSearchVector({
  url: process.env.ELASTICSEARCH_URL || 'http://localhost:9200',
  id: 'elasticsearch-shared-test',
  ...(elasticSearchApiKey ? { auth: { apiKey: elasticSearchApiKey } } : {}),
});

createVectorTestSuite({
  vector: elasticSearchVector,
  createIndex: async (indexName, options) => {
    await elasticSearchVector.createIndex({ indexName, dimension: 1536, metric: options?.metric });
  },
  deleteIndex: async (indexName: string) => {
    await elasticSearchVector.deleteIndex({ indexName });
  },
  waitForIndexing: async () => {
    // ElasticSearch uses refresh: true for immediate visibility, but add small
    // buffer for test environment stability and potential replica sync
    await new Promise(resolve => setTimeout(resolve, 100));
  },
  supportsRegex: false,
  supportsContains: false,
  supportsNorOperator: true,
  supportsElemMatch: false,
  supportsSize: false,
  supportsEmptyLogicalOperators: true,
  // Elasticsearch doesn't support advanced $not patterns like field-level $not
  supportsAdvancedNotSyntax: false,
  // Cosine similarity doesn't support zero magnitude vectors (division by zero)
  supportsZeroVectors: false,
});

describe('Date metadata filters', () => {
  const indexName = `date_filters_${Date.now()}`;
  const jan = new Date('2024-01-01T00:00:00.000Z');
  const feb = new Date('2024-02-01T00:00:00.000Z');

  const remaining = async (filter?: any) => {
    const results = await elasticSearchVector.query({ indexName, queryVector: [1, 1, 1], topK: 10, filter });
    return results.map(r => r.metadata?.name).sort();
  };

  beforeEach(async () => {
    await elasticSearchVector.createIndex({ indexName, dimension: 3 });
    await elasticSearchVector.upsert({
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
    await elasticSearchVector.deleteIndex({ indexName });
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
    await elasticSearchVector.deleteVectors({ indexName, filter: { createdAt: jan } as any });
    expect(await remaining()).toEqual(['feb']);
  });

  it('updates only the vectors with that date', async () => {
    await elasticSearchVector.updateVector({
      indexName,
      filter: { createdAt: jan } as any,
      update: { metadata: { name: 'updated' } },
    });
    expect(await remaining()).toEqual(['feb', 'updated']);
  });

  it.each([{ $and: [] }, { $and: [{}] }, { $or: [{ createdAt: jan }, {}] }])(
    'refuses to delete or update with %j',
    async filter => {
      await expect(elasticSearchVector.deleteVectors({ indexName, filter: filter as any })).rejects.toThrow();
      await expect(
        elasticSearchVector.updateVector({ indexName, filter: filter as any, update: { metadata: { name: 'x' } } }),
      ).rejects.toThrow();
      expect(await remaining()).toEqual(['feb', 'jan']);
    },
  );
});

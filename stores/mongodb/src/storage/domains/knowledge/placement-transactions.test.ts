import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { MongoClient, ObjectId } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MongoDBConnector } from '../../connectors/MongoDBConnector';
import { MongoKnowledgePages } from './pages';

describe('scope placement without transactions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps ordinary existing-scope placement available without transactions', async () => {
    const client = new MongoClient('mongodb://localhost:27017');
    const collection = client.db('placement-test').collection('pages');
    vi.spyOn(collection, 'findOne').mockResolvedValue({
      _id: new ObjectId(),
      id: 'project-id',
      scopeId: 'project-id',
      address: 'project:p1',
      declaration: 'project:$projectId',
      name: 'Project',
      isScope: true,
      parentId: null,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const connector = MongoDBConnector.fromConnectionHandler({
      async getCollection() {
        return collection;
      },
      async close() {
        await client.close();
      },
    });
    vi.spyOn(connector, 'withTransaction').mockImplementation(fn => fn(undefined));
    const pages = new MongoKnowledgePages({
      connector,
      bounds: async () => ({
        assertKnowledgePageDescriptionWithinBound() {},
        assertKnowledgeNoteTextWithinBound() {},
      }),
    });
    try {
      const result = await pages.materializeScope({
        address: 'project:p1',
        declaration: 'project:$projectId',
        name: 'Project',
        provenance: { author: 'test' },
      });
      expect(result.scope.id).toBe('project-id');
      expect(result.created).toBe(false);
      expect(result.parentConflict).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it('refuses an expected-parent placement before accessing collections', async () => {
    const connector = MongoDBConnector.fromConnectionHandler({
      async getCollection() {
        throw new Error('unexpected database access');
      },
      async close() {},
    });
    vi.spyOn(connector, 'withTransaction').mockImplementation(fn => fn(undefined));
    const collections = vi.spyOn(connector, 'getCollection');
    const pages = new MongoKnowledgePages({
      connector,
      bounds: async () => ({
        assertKnowledgePageDescriptionWithinBound() {},
        assertKnowledgeNoteTextWithinBound() {},
      }),
    });

    await expect(
      pages.materializeScope({
        address: 'project:p1',
        declaration: 'project:$projectId',
        name: 'Project',
        provenance: { author: 'test' },
        expectedParentId: null,
      }),
    ).rejects.toThrow(KnowledgeUnsupportedCapabilityError);
    expect(collections).not.toHaveBeenCalled();
  });
});

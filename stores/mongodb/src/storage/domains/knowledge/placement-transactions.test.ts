import { KnowledgeUnsupportedCapabilityError } from '@mastra/core/storage';
import { Collection, MongoClient, ObjectId } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MongoDBConnector } from '../../connectors/MongoDBConnector';
import { MongoKnowledgePages, MONGO_KNOWLEDGE_PAGES_COLLECTIONS } from './pages';
import { KnowledgeMongoDB } from './index';

describe('scope placement without transactions', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([false, true])('advertises expected-parent support only after the deployment probe: %s', async supported => {
    const connector = MongoDBConnector.fromConnectionHandler({
      async getCollection() {
        throw new Error('unexpected database access');
      },
      async close() {},
    });
    vi.spyOn(MongoKnowledgePages.prototype, 'init').mockResolvedValue();
    const probe = vi.spyOn(connector, 'probeTransactions').mockResolvedValue(supported);
    const storage = new KnowledgeMongoDB({ connector });
    expect(storage.getCapabilities().supportsExpectedParent).toBe(false);
    await storage.init();
    expect(probe).toHaveBeenCalledOnce();
    expect(storage.getCapabilities().supportsExpectedParent).toBe(supported);
  });

  it('rejects a failed deployment probe and recovers on a later initialization', async () => {
    const connector = MongoDBConnector.fromConnectionHandler({
      async getCollection() {
        throw new Error('unexpected database access');
      },
      async close() {},
    });
    vi.spyOn(MongoKnowledgePages.prototype, 'init').mockResolvedValue();
    vi.spyOn(connector, 'probeTransactions')
      .mockRejectedValueOnce(new Error('temporary hello failure'))
      .mockResolvedValue(true);
    const storage = new KnowledgeMongoDB({ connector });
    await expect(storage.init()).rejects.toThrow('temporary hello failure');
    expect(storage.getCapabilities().supportsExpectedParent).toBe(false);
    await storage.init();
    expect(storage.getCapabilities().supportsExpectedParent).toBe(true);
  });

  it('clears address-bearing placement locks without removing the schema marker', async () => {
    const client = new MongoClient('mongodb://localhost:27017');
    const state = client.db('placement-test').collection(MONGO_KNOWLEDGE_PAGES_COLLECTIONS.state);
    const other = client.db('placement-test').collection('other');
    const deleteState = vi
      .spyOn(Collection.prototype, 'deleteMany')
      .mockResolvedValue({ acknowledged: true, deletedCount: 1 });
    const connector = MongoDBConnector.fromConnectionHandler({
      async getCollection(name) {
        return name === state.collectionName ? state : other;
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
      await pages.clearAll();
      expect(deleteState).toHaveBeenCalledWith({ _id: /^scope-lock:/ }, { session: undefined });
      const selector = deleteState.mock.calls[0]![0] as { _id: RegExp };
      expect(selector._id.test('scope-lock:project:p1')).toBe(true);
      expect(selector._id.test('schema')).toBe(false);
    } finally {
      await client.close();
    }
  });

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

  async function placementHarness({ transaction = true } = {}) {
    const client = new MongoClient('mongodb://localhost:27017');
    const state = client.db('placement-test').collection(MONGO_KNOWLEDGE_PAGES_COLLECTIONS.state);
    const pagesCollection = client.db('placement-test').collection('pages');
    vi.spyOn(pagesCollection, 'findOne').mockResolvedValue({
      _id: new ObjectId(),
      id: 'project-id',
      scopeId: 'project-id',
      address: 'project:p1',
      declaration: 'project:$projectId',
      name: 'Project',
      isScope: true,
      parentId: 'parent-id',
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    const updateState = vi
      .spyOn(Collection.prototype, 'updateOne')
      .mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 } as never);
    const deleteState = vi
      .spyOn(Collection.prototype, 'deleteOne')
      .mockResolvedValue({ acknowledged: true, deletedCount: 1 });
    const connector = MongoDBConnector.fromConnectionHandler({
      async getCollection(name) {
        return name === state.collectionName ? state : pagesCollection;
      },
      async close() {
        await client.close();
      },
    });
    vi.spyOn(connector, 'withTransaction').mockImplementation(fn => fn((transaction ? {} : undefined) as never));
    const pages = new MongoKnowledgePages({
      connector,
      bounds: async () => ({
        assertKnowledgePageDescriptionWithinBound() {},
        assertKnowledgeNoteTextWithinBound() {},
      }),
    });
    return { pages, updateState, deleteState, close: () => client.close() };
  }

  const placement = {
    address: 'project:p1',
    declaration: 'project:$projectId',
    name: 'Project',
    provenance: { author: 'test' },
  };

  it('removes the placement lock it takes before returning', async () => {
    const { pages, updateState, deleteState, close } = await placementHarness();
    try {
      const result = await pages.materializeScope({ ...placement, expectedParentId: 'parent-id' });
      expect(result.parentConflict).toBeUndefined();
      expect(updateState).toHaveBeenCalledTimes(1);
      expect(deleteState).toHaveBeenCalledTimes(1);
      const [selector] = updateState.mock.calls[0]!;
      expect(selector).toEqual({ _id: 'scope-lock:project:p1' });
      expect(deleteState.mock.calls[0]![0]).toEqual(selector);
      expect(updateState.mock.invocationCallOrder[0]).toBeLessThan(deleteState.mock.invocationCallOrder[0]!);
    } finally {
      await close();
    }
  });

  it('takes and removes the placement lock for a late link without a parent check', async () => {
    const { pages, updateState, deleteState, close } = await placementHarness();
    try {
      const result = await pages.materializeScope({ ...placement, parentId: 'parent-id' });
      expect(result.parentConflict).toBeUndefined();
      expect(updateState).toHaveBeenCalledTimes(1);
      expect(deleteState).toHaveBeenCalledTimes(1);
      expect(deleteState.mock.calls[0]![0]).toEqual(updateState.mock.calls[0]![0]);
    } finally {
      await close();
    }
  });

  it('takes no placement lock outside a transaction', async () => {
    const { pages, updateState, deleteState, close } = await placementHarness({ transaction: false });
    try {
      const result = await pages.materializeScope(placement);
      expect(result.parentConflict).toBeUndefined();
      expect(updateState).not.toHaveBeenCalled();
      expect(deleteState).not.toHaveBeenCalled();
    } finally {
      await close();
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

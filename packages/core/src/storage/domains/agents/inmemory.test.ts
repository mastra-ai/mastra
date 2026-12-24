import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryDB } from '../inmemory-db';
import { InMemoryAgentsStorage } from './inmemory';

describe('InMemoryAgentsStorage - Stored Agents Feature', () => {
  let db: InMemoryDB;
  let storage: InMemoryAgentsStorage;

  beforeEach(() => {
    db = new InMemoryDB();
    storage = new InMemoryAgentsStorage({ db });
  });

  describe.each([false, true])('pagination (populated: %s)', populated => {
    beforeEach(async () => {
      if (!populated) return;
      for (const id of ['a', 'b', 'c']) {
        await storage.create({
          agent: { id, name: id, instructions: 'Test', model: { provider: 'openai', name: 'gpt-4' } },
        });
      }
      for (const versionNumber of [2, 3]) {
        await storage.createVersion({
          id: `a-v${versionNumber}`,
          agentId: 'a',
          versionNumber,
          name: 'a',
          instructions: 'Test',
          model: { provider: 'openai', name: 'gpt-4' },
        });
      }
    });

    it.each([NaN, Infinity, -Infinity, 1.5, -0.5, -1])('rejects invalid pagination %s', async value => {
      await expect(storage.list({ perPage: value })).rejects.toThrow('perPage must be >= 0');
      await expect(storage.listVersions({ agentId: 'a', perPage: value })).rejects.toThrow('perPage must be >= 0');
      for (const perPage of [10, 0, false] as const) {
        await expect(storage.list({ page: value, perPage })).rejects.toThrow();
        await expect(storage.listVersions({ agentId: 'a', page: value, perPage })).rejects.toThrow();
      }
    });

    it.each([NaN, 0.5])('rejects invalid page %s with an empty ID filter', async page => {
      await expect(storage.list({ page, entityIds: [] })).rejects.toThrow('page must be >= 0');
    });

    it('preserves defaults, zero, fetch-all, and page slicing', async () => {
      const total = populated ? 3 : 0;
      expect(await storage.list()).toMatchObject({ total, page: 0, perPage: 100, hasMore: false });
      expect(await storage.listVersions({ agentId: 'a' })).toMatchObject({ total, perPage: 20, hasMore: false });
      expect(await storage.list({ perPage: 0 })).toMatchObject({ agents: [], total, perPage: 0, hasMore: populated });
      expect(await storage.listVersions({ agentId: 'a', perPage: 0 })).toMatchObject({
        versions: [],
        total,
        perPage: 0,
        hasMore: populated,
      });
      const all = await storage.list({ perPage: false, orderBy: { field: 'createdAt', direction: 'ASC' } });
      expect(all).toMatchObject({ total, perPage: false, hasMore: false });
      expect(all.agents).toHaveLength(total);
      const versions = await storage.listVersions({ agentId: 'a', perPage: false });
      expect(versions).toMatchObject({ total, perPage: false, hasMore: false });
      expect(versions.versions).toHaveLength(total);
      const page = await storage.list({ page: 1, perPage: 1, orderBy: { field: 'createdAt', direction: 'ASC' } });
      expect(page).toMatchObject({ total, page: 1, perPage: 1, hasMore: populated });
      expect(page.agents.map(agent => agent.id)).toEqual(populated ? ['b'] : []);
      const versionPage = await storage.listVersions({ agentId: 'a', page: 1, perPage: 1 });
      expect(versionPage).toMatchObject({ total, page: 1, perPage: 1, hasMore: populated });
      expect(versionPage.versions.map(version => version.versionNumber)).toEqual(populated ? [2] : []);
    });
  });

  describe('create', () => {
    it('should create agent with status=draft and activeVersionId=undefined', async () => {
      const agentId = 'test-agent-1';
      const result = await storage.create({
        agent: {
          id: agentId,
          authorId: 'user-123',
          metadata: { category: 'test' },
          name: 'Test Agent',
          instructions: 'You are a helpful assistant',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });

      // Thin record returned
      expect(result.id).toBe(agentId);
      expect(result.status).toBe('draft');
      expect(result.activeVersionId).toBeUndefined();
      expect(result.authorId).toBe('user-123');
      expect(result.metadata).toEqual({ category: 'test' });

      // Verify version 1 was created
      const versionCount = await storage.countVersions(agentId);
      expect(versionCount).toBe(1);

      // Verify config is accessible via resolved method
      const resolved = await storage.getByIdResolved(agentId);
      expect(resolved?.name).toBe('Test Agent');
      expect(resolved?.instructions).toBe('You are a helpful assistant');
    });
  });

  describe('update', () => {
    let agentId: string;

    beforeEach(async () => {
      agentId = 'test-agent-update';
      await storage.create({
        agent: {
          id: agentId,
          authorId: 'user-123',
          metadata: { key1: 'value1', key2: 'value2' },
          name: 'Original Name',
          instructions: 'Original instructions',
          model: { provider: 'openai', name: 'gpt-3.5' },
        },
      });
    });

    it('should update metadata without creating new version', async () => {
      const versionCountBefore = await storage.countVersions(agentId);
      expect(versionCountBefore).toBe(1);

      const result = await storage.update({
        id: agentId,
        metadata: { key2: 'updated', key3: 'value3' },
      });

      // Metadata should be MERGED for InMemory adapter
      expect(result.metadata).toEqual({
        key1: 'value1',
        key2: 'updated',
        key3: 'value3',
      });

      // No new version created
      const versionCountAfter = await storage.countVersions(agentId);
      expect(versionCountAfter).toBe(1);
    });

    it('should not create version when updating config fields (handler responsibility)', async () => {
      const versionCountBefore = await storage.countVersions(agentId);
      expect(versionCountBefore).toBe(1);

      const result = await storage.update({
        id: agentId,
        name: 'Updated Name',
        instructions: 'Updated instructions',
      });

      // Status and activeVersionId unchanged
      expect(result.status).toBe('draft');
      expect(result.activeVersionId).toBeUndefined();

      // No new version created — update() only handles metadata fields
      const versionCountAfter = await storage.countVersions(agentId);
      expect(versionCountAfter).toBe(1);

      // Config still shows original values since no version was created
      const resolved = await storage.getByIdResolved(agentId);
      expect(resolved?.name).toBe('Original Name');
      expect(resolved?.instructions).toBe('Original instructions');
    });

    it('should handle mixed metadata and config updates (config fields ignored)', async () => {
      const versionCountBefore = await storage.countVersions(agentId);
      expect(versionCountBefore).toBe(1);

      await storage.update({
        id: agentId,
        metadata: { key3: 'value3' }, // metadata update
        name: 'Mixed Update Name', // config update — ignored by update()
        model: { provider: 'anthropic', name: 'claude-3' }, // config update — ignored by update()
      });

      // No new version created — config fields are ignored by update()
      const versionCountAfter = await storage.countVersions(agentId);
      expect(versionCountAfter).toBe(1);

      // Metadata should still be merged
      const agent = await storage.getById(agentId);
      expect(agent?.metadata).toEqual({
        key1: 'value1',
        key2: 'value2',
        key3: 'value3',
      });
    });

    it('should not auto-publish when activeVersionId is updated', async () => {
      // Create a second version
      const versionId = 'version-2';
      await storage.createVersion({
        id: versionId,
        agentId,
        versionNumber: 2,
        name: 'Version 2',
        instructions: 'Version 2 instructions',
        model: { provider: 'openai', name: 'gpt-4' },
        changedFields: ['name', 'instructions'],
        changeMessage: 'Updated to v2',
      });

      const result = await storage.update({
        id: agentId,
        activeVersionId: versionId,
      });

      // Auto-publish was removed — status stays as 'draft'
      expect(result.status).toBe('draft');
      expect(result.activeVersionId).toBe(versionId);
    });
  });

  describe('getByIdResolved', () => {
    it('should fall back to latest version when activeVersionId is undefined', async () => {
      const agentId = 'test-fallback';
      await storage.create({
        agent: {
          id: agentId,
          authorId: 'user-123',
          name: 'Version 1 Name',
          instructions: 'Version 1 instructions',
          model: { provider: 'openai', name: 'gpt-3.5' },
        },
      });

      // Create more versions
      await storage.createVersion({
        id: 'v2',
        agentId,
        versionNumber: 2,
        name: 'Version 2 Name',
        instructions: 'Version 2 instructions',
        model: { provider: 'openai', name: 'gpt-3.5' },
        changedFields: ['name', 'instructions'],
        changeMessage: 'v2',
      });

      await storage.createVersion({
        id: 'v3',
        agentId,
        versionNumber: 3,
        name: 'Latest Version Name',
        instructions: 'Latest instructions',
        model: { provider: 'openai', name: 'gpt-4' },
        changedFields: ['name', 'instructions', 'model'],
        changeMessage: 'v3',
      });

      const resolved = await storage.getByIdResolved(agentId);
      expect(resolved?.name).toBe('Latest Version Name');
      expect(resolved?.model.name).toBe('gpt-4');
    });

    it('should use active version when set', async () => {
      const agentId = 'test-active';
      await storage.create({
        agent: {
          id: agentId,
          authorId: 'user-123',
          name: 'Version 1',
          instructions: 'V1 instructions',
          model: { provider: 'openai', name: 'gpt-3.5' },
        },
      });

      // Create and set active version
      const activeVersionId = 'active-version';
      await storage.createVersion({
        id: activeVersionId,
        agentId,
        versionNumber: 2,
        name: 'Active Version',
        instructions: 'Active instructions',
        model: { provider: 'openai', name: 'gpt-4' },
        changedFields: ['name', 'instructions', 'model'],
        changeMessage: 'Active version',
      });

      await storage.update({
        id: agentId,
        activeVersionId,
      });

      const resolved = await storage.getByIdResolved(agentId);
      expect(resolved?.name).toBe('Active Version');
      expect(resolved?.instructions).toBe('Active instructions');
    });
  });

  describe('getLatestVersions and listResolved({ resolveLatest })', () => {
    async function seedAgent(id: string, name: string) {
      await storage.create({
        agent: { id, name, instructions: `${name} instructions`, model: { provider: 'openai', name: 'gpt-4' } },
      });
      return id;
    }

    async function addVersion(agentId: string, versionNumber: number, name: string) {
      const id = `${agentId}-v${versionNumber}`;
      await storage.createVersion({
        id,
        agentId,
        versionNumber,
        name,
        instructions: `${name} instructions`,
        model: { provider: 'openai', name: 'gpt-4' },
      });
      return id;
    }

    /** A published agent whose newest version was never published. */
    async function publishedThenEdited(agentId: string) {
      await seedAgent(agentId, `${agentId} published name`);
      const publishedVersionId = await addVersion(agentId, 2, `${agentId} published name`);
      await addVersion(agentId, 3, `${agentId} draft name`);
      await storage.update({ id: agentId, status: 'published', activeVersionId: publishedVersionId });
      return publishedVersionId;
    }

    it('returns the latest version of each agent in one map, and nothing for an agent with no version', async () => {
      await publishedThenEdited('kit');
      await seedAgent('drafty', 'drafty v1 name');
      await addVersion('drafty', 2, 'drafty v2 name');

      const latest = await storage.getLatestVersions(['kit', 'drafty', 'missing', 'kit']);

      expect([...latest.keys()].sort()).toEqual(['drafty', 'kit']);
      expect(latest.get('kit')?.versionNumber).toBe(3);
      expect(latest.get('kit')?.name).toBe('kit draft name');
      expect(latest.get('drafty')?.versionNumber).toBe(2);
      expect(latest.get('missing')).toBeUndefined();
    });

    it('resolves a listed agent with its latest version even when it is published from an older one', async () => {
      await publishedThenEdited('kit');

      // The version it resolves with by default is the one it was published from.
      const byActive = await storage.getByIdResolved('kit');
      expect(byActive?.name).toBe('kit published name');

      const resolved = await storage.listResolved({ perPage: false, resolveLatest: true });
      expect(resolved.agents.map(agent => [agent.id, agent.name])).toEqual([['kit', 'kit draft name']]);
    });

    it('leaves status filtering the rows alone, resolving each row it keeps with its latest version', async () => {
      await publishedThenEdited('kit');
      await seedAgent('drafty', 'drafty v1 name');

      const published = await storage.listResolved({ perPage: false, resolveLatest: true, status: 'published' });
      expect(published.agents.map(agent => [agent.id, agent.name])).toEqual([['kit', 'kit draft name']]);
    });

    it('keeps resolving the active version when resolveLatest is not asked for', async () => {
      await publishedThenEdited('kit');

      const resolved = await storage.listResolved({ perPage: false });
      expect(resolved.agents.map(agent => [agent.id, agent.name])).toEqual([['kit', 'kit published name']]);
    });
  });

  describe('requestContextSchema persistence', () => {
    it('should persist requestContextSchema through create and resolve', async () => {
      const agentId = 'test-rcs-create';
      const schema = {
        type: 'object',
        properties: {
          tenantId: { type: 'string' },
          role: { type: 'string', enum: ['admin', 'user'] },
        },
        required: ['tenantId'],
      };

      await storage.create({
        agent: {
          id: agentId,
          name: 'RCS Agent',
          instructions: 'You are a helpful assistant',
          model: { provider: 'openai', name: 'gpt-4' },
          requestContextSchema: schema,
        },
      });

      const resolved = await storage.getByIdResolved(agentId);
      expect(resolved?.requestContextSchema).toEqual(schema);
    });

    it('should persist requestContextSchema through createVersion and getVersion', async () => {
      const agentId = 'test-rcs-version';
      await storage.create({
        agent: {
          id: agentId,
          name: 'RCS Agent',
          instructions: 'You are a helpful assistant',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });

      const schema = {
        type: 'object',
        properties: { userId: { type: 'string' } },
      };

      const versionId = 'rcs-version-2';
      await storage.createVersion({
        id: versionId,
        agentId,
        versionNumber: 2,
        name: 'RCS Agent',
        instructions: 'Updated instructions',
        model: { provider: 'openai', name: 'gpt-4' },
        requestContextSchema: schema,
        changedFields: ['instructions', 'requestContextSchema'],
        changeMessage: 'Added requestContextSchema',
      });

      const version = await storage.getVersion(versionId);
      expect(version?.requestContextSchema).toEqual(schema);
    });

    it('should not create version for requestContextSchema in update (handler responsibility)', async () => {
      const agentId = 'test-rcs-update';
      await storage.create({
        agent: {
          id: agentId,
          name: 'RCS Agent',
          instructions: 'You are a helpful assistant',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });

      const versionCountBefore = await storage.countVersions(agentId);
      expect(versionCountBefore).toBe(1);

      const schema = {
        type: 'object',
        properties: { tenantId: { type: 'string' } },
      };

      await storage.update({
        id: agentId,
        requestContextSchema: schema,
      });

      // No new version created — update() only handles metadata fields
      const versionCountAfter = await storage.countVersions(agentId);
      expect(versionCountAfter).toBe(1);

      // requestContextSchema is a config field, so it's not reflected without a new version
      const resolved = await storage.getByIdResolved(agentId);
      expect(resolved?.requestContextSchema).toBeUndefined();
    });
  });

  describe('delete', () => {
    it('should cascade delete all versions', async () => {
      const agentId = 'test-delete';
      await storage.create({
        agent: {
          id: agentId,
          authorId: 'user-123',
          name: 'To Delete',
          instructions: 'Delete me',
          model: { provider: 'openai', name: 'gpt-3.5' },
        },
      });

      // Create additional versions
      for (let i = 2; i <= 3; i++) {
        await storage.createVersion({
          id: `v${i}`,
          agentId,
          versionNumber: i,
          name: `Version ${i}`,
          instructions: `Version ${i} instructions`,
          model: { provider: 'openai', name: 'gpt-3.5' },
          changedFields: ['name', 'instructions'],
          changeMessage: `v${i}`,
        });
      }

      // Verify agent and versions exist
      const beforeDelete = await storage.getById(agentId);
      expect(beforeDelete).toBeDefined();
      const versionsBefore = await storage.countVersions(agentId);
      expect(versionsBefore).toBe(3);

      // Delete
      await storage.delete(agentId);

      // Verify all deleted
      const afterDelete = await storage.getById(agentId);
      expect(afterDelete).toBeNull();
      const versionsAfter = await storage.countVersions(agentId);
      expect(versionsAfter).toBe(0);
    });
  });

  describe('visibility', () => {
    it("defaults visibility to 'private' when authorId is set", async () => {
      const result = await storage.create({
        agent: {
          id: 'vis-1',
          authorId: 'user-a',
          name: 'Vis Agent',
          instructions: 'hi',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });

      expect(result.visibility).toBe('private');
    });

    it('leaves visibility undefined when no authorId is provided', async () => {
      const result = await storage.create({
        agent: {
          id: 'vis-unowned',
          name: 'Unowned Agent',
          instructions: 'hi',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });

      expect(result.visibility).toBeUndefined();
    });

    it('persists explicit visibility on create', async () => {
      const result = await storage.create({
        agent: {
          id: 'vis-public',
          authorId: 'user-a',
          visibility: 'public',
          name: 'Public Agent',
          instructions: 'hi',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });

      expect(result.visibility).toBe('public');
    });

    it('updates visibility', async () => {
      await storage.create({
        agent: {
          id: 'vis-upd',
          authorId: 'user-a',
          name: 'Vis Agent',
          instructions: 'hi',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });

      const updated = await storage.update({ id: 'vis-upd', visibility: 'public' });
      expect(updated.visibility).toBe('public');

      const reverted = await storage.update({ id: 'vis-upd', visibility: 'private' });
      expect(reverted.visibility).toBe('private');
    });

    it('filters by visibility in list()', async () => {
      await storage.create({
        agent: {
          id: 'priv-1',
          authorId: 'user-a',
          name: 'Priv',
          instructions: 'hi',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });
      await storage.create({
        agent: {
          id: 'pub-1',
          authorId: 'user-a',
          visibility: 'public',
          name: 'Pub',
          instructions: 'hi',
          model: { provider: 'openai', name: 'gpt-4' },
        },
      });

      const priv = await storage.list({ visibility: 'private', status: 'draft' });
      expect(priv.agents.map(a => a.id).sort()).toEqual(['priv-1']);

      const pub = await storage.list({ visibility: 'public', status: 'draft' });
      expect(pub.agents.map(a => a.id).sort()).toEqual(['pub-1']);
    });
  });
});

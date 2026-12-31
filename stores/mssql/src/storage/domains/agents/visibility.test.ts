import type { AgentsStorage } from '@mastra/core/storage';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { MSSQLStore } from '../../index';
import { createTestDatabase } from '../../test-database';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('AgentsMSSQL visibility', () => {
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let store: MSSQLStore;
  let agents: AgentsStorage;

  beforeAll(async () => {
    db = await createTestDatabase('agent_visibility');
    store = db.openStore();
    await store.init();
    agents = (await store.getStore('agents'))!;
  });

  afterAll(async () => {
    await db?.drop();
  });

  const agent = (id: string, extra: { authorId?: string; visibility?: 'private' | 'public' } = {}) => ({
    id,
    name: id,
    instructions: 'Help.',
    model: { provider: 'openai', name: 'gpt-5' },
    ...extra,
  });

  it.each([
    ['public', { authorId: 'user', visibility: 'public' as const }, 'public'],
    ['private by default for an owned agent', { authorId: 'user' }, 'private'],
    ['unset for an agent nobody owns', {}, undefined],
  ])('creates an agent: %s', async (name, extra, expected) => {
    const id = `create ${name}`;
    const created = await agents.create({ agent: agent(id, extra) });

    expect(created.visibility).toBe(expected);
    expect(created.favoriteCount).toBe(0);
    expect((await agents.getById(id))?.visibility).toBe(expected);
  });

  it('does not list visibility as a changed field of the first version', async () => {
    await agents.create({ agent: agent('version', { authorId: 'user', visibility: 'public' }) });

    const { versions } = await agents.listVersions({ agentId: 'version' });
    expect(versions[0]?.changedFields).not.toContain('visibility');
  });

  it('updates visibility and leaves it alone when the update does not mention it', async () => {
    await agents.create({ agent: agent('update', { authorId: 'user' }) });

    expect((await agents.update({ id: 'update', visibility: 'public' })).visibility).toBe('public');
    expect((await agents.update({ id: 'update', metadata: { team: 'a' } })).visibility).toBe('public');
  });
});

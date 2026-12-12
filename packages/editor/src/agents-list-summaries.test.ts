import { Mastra } from '@mastra/core';
import type { StorageCreateAgentInput } from '@mastra/core/storage';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { MastraEditor } from './index';

/**
 * What `GET /agents?partial=true` reports for stored agents: the id, name, description and metadata
 * a list reads, taken from the stored rows and the version the full list shows for each of them.
 * Nothing here resolves prompt blocks or skills, and no agent is built.
 */
const MODEL = { provider: 'mastra', name: 'openai/gpt-5-mini' };

async function setup() {
  const storage = new InMemoryStore();
  const editor = new MastraEditor();
  const mastra = new Mastra({ storage, editor, logger: false });
  return { storage, editor, mastra };
}

async function seedAgent(storage: InMemoryStore, agent: StorageCreateAgentInput) {
  const store = await storage.getStore('agents');
  await store!.create({ agent: { model: MODEL, ...agent } });
  return store!;
}

/** A published agent: created, then activated, so a row resolves with the version it is running. */
async function publishAgent(storage: InMemoryStore, id: string) {
  const store = await storage.getStore('agents');
  const latest = await store!.getLatestVersion(id);
  await store!.update({ id, activeVersionId: latest!.id, status: 'published' });
  return store!;
}

function byId(summaries: Array<{ id: string }>) {
  return [...summaries].sort((a, b) => a.id.localeCompare(b.id));
}

describe('listSummaries', () => {
  it('reports the fields a list reads, without resolving prompt blocks or skills', async () => {
    const { storage, editor } = await setup();
    const skillStore = await storage.getStore('skills');
    await skillStore!.create({
      skill: { id: 'skill-1', name: 'release-notes', description: 'Write release notes', instructions: 'Write.' },
    });
    const blockStore = await storage.getStore('promptBlocks');
    await blockStore!.create({ promptBlock: { id: 'block-1', name: 'Editor rules', content: 'Always be brief.' } });

    const agentStore = await seedAgent(storage, {
      id: 'kit',
      name: 'Kit',
      description: 'Writes release notes',
      metadata: { avatarUrl: 'https://example.com/kit.png' },
      instructions: [{ type: 'prompt_block_ref', id: 'block-1' }],
      skills: { 'skill-1': { strategy: 'latest' } },
    });
    await seedAgent(storage, { id: 'writer', name: 'Writer', instructions: 'Write plainly.' });

    const rows = vi.spyOn(agentStore, 'list');
    const latestVersions = vi.spyOn(agentStore, 'getLatestVersions');
    const perRow = vi.spyOn(agentStore, 'getByIdResolved');
    const perRowVersion = vi.spyOn(agentStore, 'getVersions');
    const skillReads = vi.spyOn(skillStore!, 'listResolved');
    const blockReads = vi.spyOn(blockStore!, 'listResolved');
    const built = vi.spyOn(editor.agent, 'getById');

    const summaries = await editor.agent.listSummaries({ perPage: false });

    expect(byId(summaries)).toEqual([
      {
        id: 'kit',
        name: 'Kit',
        description: 'Writes release notes',
        metadata: { avatarUrl: 'https://example.com/kit.png' },
        authorId: null,
      },
      { id: 'writer', name: 'Writer', authorId: null },
    ]);

    // One read of the rows and one call of the store's latest-version read, and nothing else: the
    // instructions and skills these rows point at are not resolved, because a list does not read them.
    expect(rows).toHaveBeenCalledTimes(1);
    expect(latestVersions).toHaveBeenCalledTimes(1);
    expect([...latestVersions.mock.calls[0]![0]!].sort()).toEqual(['kit', 'writer']);
    expect(perRow).not.toHaveBeenCalled();
    expect(perRowVersion).not.toHaveBeenCalled();
    expect(skillReads).not.toHaveBeenCalled();
    expect(blockReads).not.toHaveBeenCalled();
    expect(built).not.toHaveBeenCalled();
  });

  it('reports every row whatever its status', async () => {
    const { storage, editor } = await setup();
    await seedAgent(storage, { id: 'draft-one', name: 'Draft one' });
    const published = await seedAgent(storage, { id: 'published-one', name: 'Published one' });
    const latest = await published.getLatestVersion('published-one');
    await published.update({ id: 'published-one', activeVersionId: latest!.id, status: 'published' });
    await seedAgent(storage, { id: 'archived-one', name: 'Archived one' });
    const store = await storage.getStore('agents');
    await store!.update({ id: 'archived-one', status: 'archived' });

    const summaries = await editor.agent.listSummaries({ perPage: false });

    // A row a caller just published, a row that only ever had a draft, and an archived row are all
    // reported: which of them a caller shows is the caller's filter, not the list's.
    expect(byId(summaries).map(summary => summary.id)).toEqual(['archived-one', 'draft-one', 'published-one']);
  });

  it("reports the version the existing list builds: the row's latest, a draft when one exists", async () => {
    const { storage, editor } = await setup();
    const store = await seedAgent(storage, {
      id: 'kit',
      name: 'Kit',
      description: 'First description',
      instructions: 'Write plainly.',
    });
    const first = await store.getLatestVersion('kit');
    await store.update({ id: 'kit', activeVersionId: first!.id, status: 'published' });
    await store.createVersion({
      id: 'kit-v2',
      agentId: 'kit',
      versionNumber: 2,
      name: 'Kit (draft)',
      description: 'Second description',
      instructions: 'Write briefly.',
      model: MODEL,
    });

    const summaries = await editor.agent.listSummaries({ perPage: false });

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      id: 'kit',
      name: 'Kit (draft)',
      description: 'Second description',
    });

    // The same version the full list builds, so a list and its detail view do not disagree about an
    // author's unpublished edit.
    const built = await editor.agent.getById('kit', { status: 'draft' });
    expect(built!.name).toBe(summaries[0]!.name);
    expect(built!.getDescription()).toBe(summaries[0]!.description);
  });

  it('returns the owner fields a caller filters on without putting them in the list fields', async () => {
    const { storage, editor } = await setup();
    await seedAgent(storage, {
      id: 'shared',
      name: 'Shared',
      authorId: 'author-1',
      visibility: 'public',
    });

    const summaries = await editor.agent.listSummaries({ perPage: false });

    // `authorId` and `visibility` are for the caller's visibility rules; a list response does not
    // carry them.
    expect(summaries).toEqual([{ id: 'shared', name: 'Shared', authorId: 'author-1', visibility: 'public' }]);
  });

  it('reads the agent rows and their latest versions in one call each, however many the list holds', async () => {
    const { storage, editor } = await setup();
    const store = await seedAgent(storage, { id: 'one', name: 'One' });
    await seedAgent(storage, { id: 'two', name: 'Two' });
    await seedAgent(storage, { id: 'three', name: 'Three' });
    await seedAgent(storage, { id: 'unpublished', name: 'Unpublished' });
    await publishAgent(storage, 'one');
    await publishAgent(storage, 'two');
    await publishAgent(storage, 'three');

    const rows = vi.spyOn(store, 'list');
    const latestVersions = vi.spyOn(store, 'getLatestVersions');
    const perRow = vi.spyOn(store, 'getByIdResolved');
    const byIdList = vi.spyOn(store, 'getVersions');

    const summaries = await editor.agent.listSummaries({ perPage: false });

    expect(byId(summaries).map(summary => summary.id)).toEqual(['one', 'three', 'two', 'unpublished']);

    // One call of the rows and one call of the store's latest-version read, whatever the list holds:
    // a row that was never published costs no version read of its own. Whether the store answers that
    // call with one query is the adapter's — the PostgreSQL agent store does, this in-memory store
    // reads the versions it holds — and the read counts above are what this test pins.
    expect(rows).toHaveBeenCalledTimes(1);
    expect(latestVersions).toHaveBeenCalledTimes(1);
    expect([...latestVersions.mock.calls[0]![0]!].sort()).toEqual(['one', 'three', 'two', 'unpublished']);
    expect(perRow).not.toHaveBeenCalled();
    expect(byIdList).not.toHaveBeenCalled();
  });
});

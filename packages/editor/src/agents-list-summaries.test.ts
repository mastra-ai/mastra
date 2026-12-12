import { Mastra } from '@mastra/core';
import { RequestContext } from '@mastra/core/request-context';
import type { AgentInstructionBlock, StorageCreateAgentInput, StorageCreateSkillInput } from '@mastra/core/storage';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { MastraEditor } from './index';

/**
 * What `GET /agents?partial=true` reports for stored agents: each agent's stored config, resolved
 * without building the agent, with the skills and prompt blocks a list shares read once between all
 * of its agents.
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

/** A skill as a project has it: created, then published, so a list sees it. */
async function seedSkill(storage: InMemoryStore, skill: StorageCreateSkillInput) {
  const store = await storage.getStore('skills');
  await store!.create({ skill });
  const latest = await store!.getLatestVersion(skill.id);
  await store!.update({ id: skill.id, activeVersionId: latest!.id });
  return store!;
}

async function seedBlock(storage: InMemoryStore, id: string, name: string, content: string) {
  const store = await storage.getStore('promptBlocks');
  await store!.create({ promptBlock: { id, name, content } });
  const latest = await store!.getLatestVersion(id);
  // Activating a version is what publishes a block (see ACTIVATE_PROMPT_BLOCK_VERSION_ROUTE).
  await store!.update({ id, activeVersionId: latest!.id, status: 'published' });
  return store!;
}

function byId(summaries: Array<{ id: string }>) {
  return [...summaries].sort((a, b) => a.id.localeCompare(b.id));
}

describe('listSummaries', () => {
  it('reports each stored agent from its stored config, reading the shared skills and blocks once', async () => {
    const { storage, editor } = await setup();
    const skillStore = await seedSkill(storage, {
      id: 'skill-1',
      name: 'release-notes',
      description: 'Write release notes',
      instructions: 'Write the notes.',
    });
    const blockStore = await seedBlock(storage, 'block-1', 'Editor rules', 'Always be brief.');
    const agentStore = await seedAgent(storage, {
      id: 'kit',
      name: 'Kit',
      description: 'Writes release notes',
      instructions: [{ type: 'prompt_block_ref', id: 'block-1' }],
      skills: { 'skill-1': { strategy: 'latest' } },
    });
    await seedAgent(storage, { id: 'writer', name: 'Writer', instructions: 'Write plainly.' });

    const rows = vi.spyOn(agentStore, 'list');
    const latest = vi.spyOn(agentStore, 'getLatestVersions');
    const perRowVersion = vi.spyOn(agentStore, 'getLatestVersion');
    const perRow = vi.spyOn(agentStore, 'getByIdResolved');
    const shared = {
      skills: vi.spyOn(skillStore, 'listResolved'),
      skillVersions: vi.spyOn(skillStore, 'getVersions'),
      blocks: vi.spyOn(blockStore, 'listResolved'),
      blockVersions: vi.spyOn(blockStore, 'getVersions'),
    };
    const built = vi.spyOn(editor.agent, 'getById');

    const summaries = await editor.agent.listSummaries({ perPage: false }, { requestContext: new RequestContext() });

    expect(byId(summaries)).toEqual([
      {
        id: 'kit',
        name: 'Kit',
        description: 'Writes release notes',
        instructions: 'Prompt block: "Editor rules" (ID: "block-1")\nAlways be brief.',
        skills: [{ name: 'release-notes', description: 'Write release notes' }],
        status: 'draft',
        hasDraft: false,
        authorId: null,
      },
      {
        id: 'writer',
        name: 'Writer',
        instructions: 'Write plainly.',
        skills: [],
        status: 'draft',
        hasDraft: false,
        authorId: null,
      },
    ]);

    // One read of the rows and one call of the store's latest-version read — neither agent was ever
    // published, and neither costs a version read of its own on this store — one read each of the
    // skills and blocks the list shares, and nothing that resolves a row by id.
    expect(rows).toHaveBeenCalledTimes(1);
    expect(latest).toHaveBeenCalledTimes(1);
    expect([...latest.mock.calls[0]![0]!].sort()).toEqual(['kit', 'writer']);
    expect(perRowVersion).not.toHaveBeenCalled();
    expect(perRow).not.toHaveBeenCalled();
    expect(shared.skills).toHaveBeenCalledTimes(1);
    expect(shared.blocks).toHaveBeenCalledTimes(1);
    // The versions behind those two reads are the stores' own batched call: one query on the
    // PostgreSQL and LibSQL skill store, one read per block for prompt blocks, which no store
    // batches.
    expect(shared.skillVersions).toHaveBeenCalledTimes(1);
    expect(shared.blockVersions).toHaveBeenCalledTimes(1);
    expect(built).not.toHaveBeenCalled();
  });

  it('reads the agent rows and their latest versions in one call each, however many the list holds', async () => {
    const { storage, editor } = await setup();
    const agentStore = await storage.getStore('agents');

    for (const id of ['one', 'two', 'three']) {
      await seedAgent(storage, { id, name: id, instructions: 'Say hi.' });
      const version = await agentStore!.getLatestVersion(id);
      await agentStore!.update({ id, activeVersionId: version!.id, status: 'published' });
    }
    // An agent nobody has published yet: its row has no active version, and it still resolves from
    // the same batched read of the versions as the published rows.
    await seedAgent(storage, { id: 'unpublished', name: 'Unpublished', instructions: 'Not yet.' });

    const rows = vi.spyOn(agentStore!, 'list');
    const latestVersions = vi.spyOn(agentStore!, 'getLatestVersions');
    const perRowVersion = vi.spyOn(agentStore!, 'getLatestVersion');
    const perRowResolved = vi.spyOn(agentStore!, 'getByIdResolved');
    const perRow = vi.spyOn(agentStore!, 'getById');
    const perId = vi.spyOn(agentStore!, 'getVersion');
    const byIdList = vi.spyOn(agentStore!, 'getVersions');

    const summaries = await editor.agent.listSummaries(undefined, { requestContext: new RequestContext() });

    expect(byId(summaries).map(summary => summary.id)).toEqual(['one', 'three', 'two', 'unpublished']);
    // Four agents, and still one read of the rows and one call of the store's latest-version read:
    // the published rows and the never-published row alike come back from it, and no row costs a
    // version read of its own that this list makes. Nothing resolves a row by id, which is the read
    // per agent this list used to make. Whether the store answers that call with one query is the
    // adapter's, and the count of the agent-domain reads is what this test pins.
    expect(rows).toHaveBeenCalledTimes(1);
    expect(latestVersions).toHaveBeenCalledTimes(1);
    expect([...latestVersions.mock.calls[0]![0]!].sort()).toEqual(['one', 'three', 'two', 'unpublished']);
    expect(perRowVersion).not.toHaveBeenCalled();
    expect(perRowResolved).not.toHaveBeenCalled();
    expect(perRow).not.toHaveBeenCalled();
    // Nothing inside the batched read fans out either: the in-memory store answers it from the
    // versions it holds, and the PostgreSQL and LibSQL stores with one query each. A store with
    // neither override still reads one version per entity, which is the default this method is the
    // batching point for.
    expect(perId).not.toHaveBeenCalled();
    expect(byIdList).not.toHaveBeenCalled();
  });

  it('reports every row a list is asked for, whatever its status', async () => {
    const { storage, editor } = await setup();
    const agentStore = await seedAgent(storage, {
      id: 'published-one',
      name: 'Published one',
      instructions: 'Say hi.',
    });
    await seedAgent(storage, { id: 'draft-one', name: 'Draft one', instructions: 'Not yet.' });
    await seedAgent(storage, { id: 'archived-one', name: 'Archived one', instructions: 'Retired.' });

    // What publishing leaves behind: the agent has an active version and its row carries a status.
    // The stores filter rows by that status, so a list that asks for one hides the others.
    const published = await agentStore.getLatestVersion('published-one');
    await agentStore.update({ id: 'published-one', activeVersionId: published!.id, status: 'published' });
    const archived = await agentStore.getLatestVersion('archived-one');
    await agentStore.update({ id: 'archived-one', activeVersionId: archived!.id, status: 'archived' });

    const summaries = await editor.agent.listSummaries({ perPage: false }, { requestContext: new RequestContext() });

    expect(byId(summaries).map(summary => summary.id)).toEqual(['archived-one', 'draft-one', 'published-one']);
    expect(summaries.find(summary => summary.id === 'published-one')).toMatchObject({
      name: 'Published one',
      instructions: 'Say hi.',
      status: 'published',
      activeVersionId: published!.id,
    });
  });

  it('reads the prompt blocks once, however many agents reference them', async () => {
    const { storage, editor } = await setup();
    const blockStore = await seedBlock(storage, 'block-1', 'House style', 'Prefer short sentences.');
    for (const id of ['one', 'two', 'three']) {
      await seedAgent(storage, {
        id,
        name: id,
        instructions: [{ type: 'prompt_block_ref', id: 'block-1' }],
      });
    }

    const listResolved = vi.spyOn(blockStore, 'listResolved');
    const readOne = vi.spyOn(blockStore, 'getByIdResolved');

    const summaries = await editor.agent.listSummaries(undefined, { requestContext: new RequestContext() });

    expect(summaries).toHaveLength(3);
    for (const summary of summaries) {
      expect(summary.instructions).toBe('Prompt block: "House style" (ID: "block-1")\nPrefer short sentences.');
    }
    expect(listResolved).toHaveBeenCalledTimes(1);
    expect(readOne).not.toHaveBeenCalled();
  });

  it('reads no prompt blocks when no agent references one, and no skills when no agent uses one', async () => {
    const { storage, editor } = await setup();
    const blockStore = await seedBlock(storage, 'block-1', 'Editor rules', 'Always be brief.');
    const skillStore = await seedSkill(storage, {
      id: 'skill-1',
      name: 'release-notes',
      description: 'Write release notes',
      instructions: 'Write the notes.',
    });
    await seedAgent(storage, { id: 'writer', name: 'Writer', instructions: 'Write plainly.' });

    const blocks = vi.spyOn(blockStore, 'listResolved');
    const skills = vi.spyOn(skillStore, 'listResolved');

    const summaries = await editor.agent.listSummaries(undefined, { requestContext: new RequestContext() });

    expect(summaries).toHaveLength(1);
    expect(blocks).not.toHaveBeenCalled();
    expect(skills).not.toHaveBeenCalled();
  });

  it('leaves out a block the project no longer has, and still reports the agent', async () => {
    const { storage, editor } = await setup();
    await seedBlock(storage, 'block-1', 'Editor rules', 'Always be brief.');
    await seedAgent(storage, {
      id: 'kit',
      name: 'Kit',
      instructions: [
        { type: 'prompt_block_ref', id: 'block-1' },
        { type: 'prompt_block_ref', id: 'block-deleted' },
      ] as AgentInstructionBlock[],
    });

    const summaries = await editor.agent.listSummaries(undefined, { requestContext: new RequestContext() });

    expect(summaries[0]?.instructions).toBe('Prompt block: "Editor rules" (ID: "block-1")\nAlways be brief.');
  });

  it('keeps a skill the request context asks for, and drops one it does not', async () => {
    const { storage, editor } = await setup();
    await seedSkill(storage, {
      id: 'skill-1',
      name: 'release-notes',
      description: 'Write release notes',
      instructions: 'Write the notes.',
    });
    await seedAgent(storage, {
      id: 'kit',
      name: 'Kit',
      instructions: 'Write plainly.',
      skills: [
        {
          value: { 'skill-1': { strategy: 'latest' } },
          rules: { operator: 'AND', conditions: [{ field: 'tier', operator: 'equals', value: 'pro' }] },
        },
      ],
    });

    const withoutTier = await editor.agent.listSummaries(undefined, { requestContext: new RequestContext() });

    const pro = new RequestContext();
    pro.set('tier', 'pro');
    const withTier = await editor.agent.listSummaries(undefined, { requestContext: pro });

    expect(withoutTier[0]?.skills).toEqual([]);
    expect(withTier[0]?.skills).toEqual([{ name: 'release-notes', description: 'Write release notes' }]);
  });

  it("reports the version the existing list builds — the row's latest, a draft when one exists", async () => {
    const { storage, editor } = await setup();
    const agentStore = await seedAgent(storage, {
      id: 'kit',
      name: 'Kit',
      description: 'First description',
      instructions: 'Write plainly.',
    });
    const first = await agentStore.getLatestVersion('kit');
    await agentStore.update({ id: 'kit', activeVersionId: first!.id });
    await agentStore.createVersion({
      id: 'kit-v2',
      agentId: 'kit',
      versionNumber: 2,
      name: 'Kit',
      description: 'Second description',
      instructions: 'Write briefly.',
      model: MODEL,
      changedFields: ['description', 'instructions'],
    });

    const summaries = await editor.agent.listSummaries(undefined, { requestContext: new RequestContext() });
    // The agent the route's own stored-agent path builds for the same row: `getById(id, { status: 'draft' })`.
    const built = await editor.agent.getById('kit', { status: 'draft' });

    // The unpublished edit the list reports, next to the version it was published from.
    expect(summaries[0]).toMatchObject({
      id: 'kit',
      name: 'Kit',
      description: 'Second description',
      instructions: 'Write briefly.',
      status: 'draft',
      activeVersionId: first!.id,
      hasDraft: true,
    });

    // And the agent the existing list builds carries the same edit, so both modes report one version.
    expect(built!.getDescription()).toBe(summaries[0]!.description);
    expect(JSON.stringify(await built!.getInstructions())).toContain('Write briefly.');
  });
});

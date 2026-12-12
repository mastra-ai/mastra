import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { agentSummariesResponseSchema, listAgentsResponseSchema } from '../schemas/agents';
import { LIST_AGENTS_ROUTE } from './agents';

/**
 * What `GET /agents?fields=summary` answers: the fields a list, a picker or a sidebar reads — id,
 * name, description and metadata — taken from the stored rows with no agent built, and the same
 * owner view the full list applies. `partial` and the full list are unchanged.
 */
function editorStub(agent: Record<string, unknown> = {}) {
  return {
    agent: {
      list: vi.fn(async () => ({ agents: [] as Array<{ id: string }> })),
      listResolved: vi.fn(async () => ({ agents: [] as Array<Record<string, unknown>> })),
      getById: vi.fn(async () => null),
      applyStoredOverrides: vi.fn(async (codeAgent: unknown) => codeAgent),
      ...agent,
    },
  };
}

function mastraOver(editor: unknown, agents: Record<string, Agent> = {}, storage = new InMemoryStore()) {
  return new Mastra({ storage, editor: editor as any, agents, logger: false });
}

/**
 * An editor over a real store, reading it the way `MastraEditor` does: `list` reads the rows, and
 * `getById(id, { status: 'draft' })` resolves a row with its latest version and builds the agent
 * the full list serializes. (`@mastra/editor` itself cannot be imported here: it depends on this
 * package.)
 */
async function editorOverStore(storage: InMemoryStore) {
  const agents = await storage.getStore('agents');
  if (!agents) throw new Error('agents store missing');
  return editorStub({
    list: vi.fn(async (args?: Record<string, unknown>) => agents.list(args as any)),
    listResolved: vi.fn(async (args?: Record<string, unknown>) => agents.listResolved(args as any)),
    getById: vi.fn(async (id: string, options?: { status?: 'draft' | 'published' }) => {
      const resolved = await agents.getByIdResolved(id, options);
      if (!resolved) return null;
      return new Agent({
        id: resolved.id,
        name: resolved.name,
        description: resolved.description,
        instructions: 'Answer briefly.',
        model: {} as any,
        metadata: resolved.metadata,
      });
    }),
  });
}

/** A stored agent with published v1 and a newer, unpublished draft v2 carrying different fields. */
async function storeWithDraftOverPublished() {
  const storage = new InMemoryStore();
  const agents = (await storage.getStore('agents'))!;
  await agents.create({
    agent: {
      id: 'kit',
      name: 'Published name',
      description: 'Published description',
      instructions: 'v1',
      model: { provider: 'openai', name: 'gpt-4o' },
      metadata: { avatarUrl: 'https://example.com/v1.png' },
    },
  });
  const v1 = (await agents.getLatestVersion('kit'))!;
  await agents.update({ id: 'kit', activeVersionId: v1.id, status: 'published' });
  await agents.createVersion({
    id: 'kit-v2',
    agentId: 'kit',
    versionNumber: 2,
    name: 'Draft name',
    description: 'Draft description',
    instructions: 'v2',
    model: { provider: 'openai', name: 'gpt-4o' },
    changedFields: ['name', 'description', 'instructions'],
    changeMessage: 'Draft',
  });
  await agents.update({ id: 'kit', metadata: { avatarUrl: 'https://example.com/v2.png' } });
  return storage;
}

const summaryCall = { fields: 'summary' } as const;

describe('agent list in summary mode', () => {
  it('reports a stored agent with the fields a list reads, and nothing else', async () => {
    const storage = await storeWithDraftOverPublished();
    const editor = await editorOverStore(storage);
    const mastra = mastraOver(editor, {}, storage);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);

    expect(Object.keys(list['kit']!).sort()).toEqual(['description', 'id', 'metadata', 'name']);
    expect(editor.agent.list).toHaveBeenCalledTimes(1);
    // No agent is built and no resolved list is read to answer it.
    expect(editor.agent.getById).not.toHaveBeenCalled();
    expect(editor.agent.listResolved).not.toHaveBeenCalled();
  });

  it('reports a published agent with a newer draft from the same version the full list shows', async () => {
    const storage = await storeWithDraftOverPublished();
    const editor = await editorOverStore(storage);
    const mastra = mastraOver(editor, {}, storage);

    const summary = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);
    const full = await LIST_AGENTS_ROUTE.handler({ mastra, requestContext: new RequestContext() } as any);

    expect(summary['kit']).toEqual({
      id: 'kit',
      name: 'Draft name',
      description: 'Draft description',
      metadata: { avatarUrl: 'https://example.com/v2.png' },
    });
    // One coherent version per agent: every field matches the full list's entry.
    expect(summary['kit']).toEqual({
      id: full['kit']!.id,
      name: full['kit']!.name,
      description: full['kit']!.description,
      metadata: full['kit']!.metadata,
    });
  });

  it('reports a draft-only agent from its latest version, as the full list does', async () => {
    const storage = new InMemoryStore();
    const agents = (await storage.getStore('agents'))!;
    await agents.create({
      agent: {
        id: 'fresh',
        name: 'Fresh v1',
        instructions: 'v1',
        model: { provider: 'openai', name: 'gpt-4o' },
      },
    });
    await agents.createVersion({
      id: 'fresh-v2',
      agentId: 'fresh',
      versionNumber: 2,
      name: 'Fresh v2',
      description: 'Second draft',
      instructions: 'v2',
      model: { provider: 'openai', name: 'gpt-4o' },
      changedFields: ['name', 'description', 'instructions'],
      changeMessage: 'Second draft',
    });
    const editor = await editorOverStore(storage);
    const mastra = mastraOver(editor, {}, storage);

    const summary = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);
    const full = await LIST_AGENTS_ROUTE.handler({ mastra, requestContext: new RequestContext() } as any);

    expect(summary['fresh']).toEqual({ id: 'fresh', name: 'Fresh v2', description: 'Second draft' });
    expect(summary['fresh']).toMatchObject({ name: full['fresh']!.name, description: full['fresh']!.description });
  });

  it('skips a stored agent whose version cannot be read and reports the rest', async () => {
    const storage = await storeWithDraftOverPublished();
    const agents = (await storage.getStore('agents'))!;
    await agents.create({
      agent: { id: 'broken', name: 'Broken', instructions: 'x', model: { provider: 'openai', name: 'gpt-4o' } },
    });
    const readLatest = agents.getLatestVersion.bind(agents);
    vi.spyOn(agents, 'getLatestVersion').mockImplementation(async id => {
      if (id === 'broken') throw new Error('version table unavailable');
      return readLatest(id);
    });
    const editor = await editorOverStore(storage);
    const mastra = mastraOver(editor, {}, storage);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);

    expect(Object.keys(list)).toEqual(['kit']);
  });

  it('answers the summary shape, while the route keeps declaring the full list', async () => {
    const storage = await storeWithDraftOverPublished();
    const editor = await editorOverStore(storage);
    const codeAgent = new Agent({ id: 'code-1', name: 'Code One', instructions: 'Answer briefly.', model: {} as any });
    const mastra = mastraOver(editor, { 'code-1': codeAgent }, storage);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);

    expect(agentSummariesResponseSchema.safeParse(list).success).toBe(true);
    // The declared response stays the full list, so the generated `RouteResponse<'GET /agents'>`
    // existing consumers read does not change; the summary is typed on its own.
    expect(LIST_AGENTS_ROUTE.responseSchema).toBe(listAgentsResponseSchema);
  });

  it('reports a code agent with the same fields, without building its surface either', async () => {
    const codeAgent = new Agent({
      id: 'code-1',
      name: 'Code One',
      description: 'Answers briefly.',
      instructions: 'Answer briefly.',
      model: {} as any,
    });
    const mastra = mastraOver(editorStub(), { 'code-1': codeAgent });

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);

    expect(list['code-1']).toMatchObject({
      id: 'code-1',
      name: 'Code One',
      description: 'Answers briefly.',
    });
    expect(Object.keys(list['code-1']!).sort()).toEqual(['description', 'id', 'name']);
  });

  it('keeps the owner and visibility view the list has always applied', async () => {
    const storage = new InMemoryStore();
    const agents = (await storage.getStore('agents'))!;
    const model = { provider: 'openai', name: 'gpt-4o' };
    await agents.create({
      agent: { id: 'mine', name: 'Mine', authorId: 'me', visibility: 'private', instructions: 'x', model },
    });
    await agents.create({
      agent: {
        id: 'theirs',
        name: 'Theirs',
        authorId: 'someone-else',
        visibility: 'private',
        instructions: 'x',
        model,
      },
    });
    await agents.create({
      agent: { id: 'shared', name: 'Shared', authorId: 'someone-else', visibility: 'public', instructions: 'x', model },
    });
    await agents.create({ agent: { id: 'legacy', name: 'Legacy', instructions: 'x', model } });
    const editor = await editorOverStore(storage);
    const mastra = mastraOver(editor, {}, storage);
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'me');

    const list = await LIST_AGENTS_ROUTE.handler({ mastra, requestContext, ...summaryCall } as any);

    expect(Object.keys(list).sort()).toEqual(['legacy', 'mine', 'shared']);
  });

  it('leaves the partial list as it was: it builds the entries and reads no summaries', async () => {
    const storedAgent = new Agent({
      id: 'stored-1',
      name: 'Stored One',
      instructions: 'Answer briefly.',
      model: {} as any,
    });
    const editor = editorStub({
      list: vi.fn(async () => ({ agents: [{ id: 'stored-1' }] })),
      getById: vi.fn(async () => storedAgent),
    });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      partial: 'true',
    } as any);

    expect(editor.agent.listResolved).not.toHaveBeenCalled();
    expect(editor.agent.list).toHaveBeenCalledTimes(1);
    expect(editor.agent.getById).toHaveBeenCalledWith('stored-1', { status: 'draft' });
    // A partial entry is a full entry with the tool schemas left out, which is what it has always
    // been; see `agent.test.ts` for the pinned shape.
    expect(list['stored-1']).toMatchObject({ id: 'stored-1', name: 'Stored One' });
    expect(list['stored-1']).toHaveProperty('tools');
    expect(list['stored-1']).toHaveProperty('workflows');
  });

  // A stored read that fails is logged and the list answers with the agents it could report. That is
  // the route's long-standing behaviour and stays until its callers can show an error instead:
  // https://github.com/mastra-ai/mastra/issues/33153.
  it('keeps the summary list answering with the code agents when the stored agents cannot be read', async () => {
    const codeAgent = new Agent({ id: 'code-1', name: 'Code One', instructions: 'Answer briefly.', model: {} as any });
    const editor = editorStub({
      list: vi.fn(async () => {
        throw new Error('agents database is not set up');
      }),
    });
    const mastra = mastraOver(editor, { 'code-1': codeAgent });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const list = await LIST_AGENTS_ROUTE.handler({
        mastra,
        requestContext: new RequestContext(),
        ...summaryCall,
      } as any);

      expect(Object.keys(list)).toEqual(['code-1']);
      expect(logged).toHaveBeenCalledWith('Error listing stored agents:', expect.any(Error));
    } finally {
      logged.mockRestore();
    }
  });

  it('keeps the full list answering with the code agents when the stored agents cannot be listed', async () => {
    const codeAgent = new Agent({ id: 'code-1', name: 'Code One', instructions: 'Answer briefly.', model: {} as any });
    const editor = editorStub({
      list: vi.fn(async () => {
        throw new Error('agents database is not set up');
      }),
    });
    const mastra = mastraOver(editor, { 'code-1': codeAgent });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const list = await LIST_AGENTS_ROUTE.handler({ mastra, requestContext: new RequestContext() } as any);

      expect(Object.keys(list)).toEqual(['code-1']);
      expect(logged).toHaveBeenCalledWith('Error listing stored agents:', expect.any(Error));
    } finally {
      logged.mockRestore();
    }
  });
});

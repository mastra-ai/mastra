import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore, VersionedStorageDomain } from '@mastra/core/storage';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { listAgentsLightResponseSchema, listAgentsResponseSchema } from '../schemas/agents';
import { SERVER_ROUTES } from '../server-adapter/routes';
import { LIST_AGENTS_LIGHT_ROUTE, LIST_AGENTS_ROUTE } from './agents';

/**
 * What `GET /agents/list/light` answers: the fields a list, a picker or a sidebar reads — id, name,
 * description and metadata — taken from the stored rows with no agent built, and the same owner
 * view the full list applies. `GET /agents` and `partial=true` are unchanged.
 */
const storedRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'kit',
  name: 'Kit',
  description: 'Writes release notes',
  metadata: { avatarUrl: 'https://example.com/kit.png' },
  status: 'published',
  authorId: null,
  ...overrides,
});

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

function mastraOver(editor: unknown, agents: Record<string, Agent> = {}) {
  return new Mastra({ storage: new InMemoryStore(), editor: editor as any, agents, logger: false });
}

function lightCall(mastra: unknown, requestContext: RequestContext = new RequestContext()) {
  return { mastra, requestContext } as any;
}

describe('agent light list', () => {
  it('reports a stored agent with the fields a list reads, and nothing else', async () => {
    const editor = editorStub({ listResolved: vi.fn(async () => ({ agents: [storedRow()] })) });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

    expect(list['kit']).toEqual({
      id: 'kit',
      name: 'Kit',
      description: 'Writes release notes',
      metadata: { avatarUrl: 'https://example.com/kit.png' },
    });
    // Neither the agent's built surface nor the row's own fields: the author filter has applied them.
    expect(Object.keys(list['kit']!).sort()).toEqual(['description', 'id', 'metadata', 'name']);
    expect(editor.agent.listResolved).toHaveBeenCalledTimes(1);
    expect(editor.agent.getById).not.toHaveBeenCalled();
    expect(editor.agent.list).not.toHaveBeenCalled();
  });

  it('reads the stored agents with the latest version of every row resolved in that one list', async () => {
    const editor = editorStub({ listResolved: vi.fn(async () => ({ agents: [storedRow()] })) });
    const mastra = mastraOver(editor);

    await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

    // One pass over the stored agents, each resolved with its latest version — the one `GET /agents`
    // shows — rather than one agent read per row.
    expect(editor.agent.listResolved).toHaveBeenCalledWith({ perPage: false, resolveLatest: true });
  });

  it('skips a stored row with no name, as the full list skips one it cannot resolve', async () => {
    const editor = editorStub({
      listResolved: vi.fn(async () => ({ agents: [storedRow(), storedRow({ id: 'empty', name: undefined })] })),
    });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

    expect(Object.keys(list)).toEqual(['kit']);
  });

  it('answers a list whose shape the route declares', async () => {
    const editor = editorStub({ listResolved: vi.fn(async () => ({ agents: [storedRow()] })) });
    const codeAgent = new Agent({ id: 'code-1', name: 'Code One', instructions: 'Answer briefly.', model: {} as any });
    const mastra = mastraOver(editor, { 'code-1': codeAgent });

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

    // The route contract, the OpenAPI output and the generated route types are built from this
    // schema, so a response that does not validate against it is a shape the route never declares.
    expect(LIST_AGENTS_LIGHT_ROUTE.responseSchema.safeParse(list).success).toBe(true);
    expect(listAgentsLightResponseSchema.safeParse(list).success).toBe(true);
    // A light entry is not a full entry: `GET /agents` still answers the full record.
    expect(listAgentsResponseSchema.safeParse(list).success).toBe(false);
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

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

    expect(list['code-1']).toMatchObject({
      id: 'code-1',
      name: 'Code One',
      description: 'Answers briefly.',
    });
    expect(Object.keys(list['code-1']!).sort()).toEqual(['description', 'id', 'name']);
  });

  it('keeps the owner and visibility view the list has always applied', async () => {
    const editor = editorStub({
      listResolved: vi.fn(async () => ({
        agents: [
          storedRow({ id: 'mine', name: 'Mine', authorId: 'me', visibility: 'private' }),
          storedRow({ id: 'theirs', name: 'Theirs', authorId: 'someone-else', visibility: 'private' }),
          storedRow({ id: 'shared', name: 'Shared', authorId: 'someone-else', visibility: 'public' }),
          storedRow({ id: 'legacy', name: 'Legacy' }),
        ],
      })),
    });
    const mastra = mastraOver(editor);
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'me');

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra, requestContext));

    expect(Object.keys(list).sort()).toEqual(['legacy', 'mine', 'shared']);
  });

  it('answers an empty list when the caller may not see the only stored agent', async () => {
    const editor = editorStub({
      listResolved: vi.fn(async () => ({
        agents: [storedRow({ id: 'private-me', authorId: 'me', visibility: 'private' })],
      })),
    });
    const mastra = mastraOver(editor);
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'someone-else');

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra, requestContext));

    expect(list).toEqual({});
  });

  // A stored read that fails is logged and the list answers with the agents it could report. That is
  // the list's long-standing behaviour and stays until its callers can show an error instead:
  // https://github.com/mastra-ai/mastra/issues/33153.
  it('keeps the light list answering with the code agents when the stored agents cannot be read', async () => {
    const codeAgent = new Agent({ id: 'code-1', name: 'Code One', instructions: 'Answer briefly.', model: {} as any });
    const editor = editorStub({
      listResolved: vi.fn(async () => {
        throw new Error('agents database is not set up');
      }),
    });
    const mastra = mastraOver(editor, { 'code-1': codeAgent });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

      expect(Object.keys(list)).toEqual(['code-1']);
      expect(logged).toHaveBeenCalledWith('Error listing stored agents:', expect.any(Error));
    } finally {
      logged.mockRestore();
    }
  });

  /**
   * Dispatches a request through every server route in registration order, the way the server
   * adapters register them, and reports which route answered it.
   */
  async function dispatchedRoute(path: string): Promise<string | null> {
    const app = new Hono();
    for (const route of SERVER_ROUTES) {
      if (route.method !== 'GET') continue;
      app.get(route.path, c => c.text('', 200, { 'x-route': route.path }));
    }
    const response = await app.fetch(new Request(`http://localhost${path}`));
    return response.headers.get('x-route');
  }

  it('answers GET /agents/list/light', async () => {
    expect(await dispatchedRoute('/agents/list/light')).toBe('/agents/list/light');
  });

  // `getAgent('light').details()` requests /agents/light and `getAgent('list').details()` requests
  // /agents/list (client-js asserts those URLs); both must still reach the details route.
  it("keeps an agent with the id 'light' on its details route", async () => {
    expect(await dispatchedRoute('/agents/light')).toBe('/agents/:agentId');
  });

  it("keeps an agent with the id 'list' on its details route", async () => {
    expect(await dispatchedRoute('/agents/list')).toBe('/agents/:agentId');
  });
});

/**
 * The full list this route sits beside is unchanged: it still has no summary mode, and `partial`
 * still leaves the tool schemas out.
 */
describe('the full agent list', () => {
  it('leaves the partial list as it was: it builds the entries and reads no light list', async () => {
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

  it('answers the full record, not a light entry', async () => {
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

    const list = await LIST_AGENTS_ROUTE.handler({ mastra, requestContext: new RequestContext() } as any);

    expect(list['stored-1']).toHaveProperty('instructions');
    expect(listAgentsResponseSchema.safeParse(list).success).toBe(true);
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

/**
 * The same list read through real in-memory storage: what `fields=summary` got wrong was the
 * version its name and description came from, which only shows once the rows and their versions
 * are real. The editor here only forwards to the store, so the version resolution the route
 * depends on is the storage's own.
 */
describe('agent light list over stored agents and their versions', () => {
  const model = { provider: 'openai', name: 'gpt-4' } as never;

  async function storedAgents() {
    const storage = new InMemoryStore();
    const store = (await storage.getStore('agents'))!;
    const editor = {
      agent: {
        list: (args?: unknown) => store.list(args as never),
        listResolved: (args?: unknown) => store.listResolved(args as never),
        getById: (id: string) => store.getById(id),
        applyStoredOverrides: async (codeAgent: unknown) => codeAgent,
      },
    };
    const mastra = new Mastra({ storage, editor: editor as any, logger: false });
    return { storage, store, mastra };
  }

  it('reports a published agent edited but not republished from its latest version, never the version it was published from', async () => {
    const { store, mastra } = await storedAgents();
    await store.create({
      agent: {
        id: 'kit',
        name: 'Kit (published)',
        description: 'The published description',
        instructions: 'Answer briefly.',
        model,
        metadata: { avatarUrl: 'https://example.com/published.png' },
      },
    });
    const published = (await store.getLatestVersion('kit'))!;
    await store.update({ id: 'kit', activeVersionId: published.id, status: 'published' });

    // Edited without republishing: a newer version and the row's metadata move on, the active
    // version stays the published one.
    await store.createVersion({
      id: randomUUID(),
      agentId: 'kit',
      versionNumber: published.versionNumber + 1,
      name: 'Kit (draft)',
      description: 'The draft description',
      model,
      changedFields: ['name', 'description'],
    });
    await store.update({ id: 'kit', metadata: { avatarUrl: 'https://example.com/draft.png' } });

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

    // The full list resolves each stored agent with its latest version, so the light list must too:
    // an entry that reports the published name beside the draft metadata is the mix this route
    // exists to avoid.
    const resolved = (await store.getByIdResolved('kit', { status: 'draft' }))!;
    expect(list['kit']).toEqual({
      id: 'kit',
      name: resolved.name,
      description: resolved.description,
      metadata: { avatarUrl: 'https://example.com/draft.png' },
    });
    expect(list['kit']!.name).toBe('Kit (draft)');
    expect(list['kit']!.name).not.toBe('Kit (published)');
  });

  it('reports an agent that was never published from its latest version', async () => {
    const { store, mastra } = await storedAgents();
    await store.create({
      agent: {
        id: 'drafty',
        name: 'Drafty',
        description: 'Never published',
        instructions: 'Answer briefly.',
        model,
      },
    });

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

    expect(list['drafty']).toMatchObject({ id: 'drafty', name: 'Drafty', description: 'Never published' });
  });

  it('reads the stored agents once, without a per-agent read for each of them', async () => {
    const { store, mastra } = await storedAgents();
    for (const id of ['one', 'two', 'three']) {
      await store.create({ agent: { id, name: id, instructions: 'Answer briefly.', model } });
    }
    const listResolved = vi.spyOn(store, 'listResolved');
    const getById = vi.spyOn(store, 'getById');
    const getLatestVersion = vi.spyOn(store, 'getLatestVersion');

    const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

    expect(Object.keys(list).sort()).toEqual(['one', 'three', 'two']);
    expect(listResolved).toHaveBeenCalledTimes(1);
    expect(getById).not.toHaveBeenCalled();
    // The batched read is the storage's: the in-memory store answers it with one `getLatestVersion`
    // per agent, and a database adapter answers the whole map in one query.
    expect(getLatestVersion).toHaveBeenCalledTimes(3);
  });

  /**
   * `@mastra/server` peers on a `@mastra/core` range that includes releases from before
   * `resolveLatest` existed. Such a core has no `getLatestVersions` and its `listResolved` ignores
   * `resolveLatest`, resolving each row with its active version. The light list must still report the
   * latest version there, not the published name beside the row's newer metadata.
   */
  it('reports the latest version on an older core whose listResolved ignores resolveLatest', async () => {
    const { store, mastra } = await storedAgents();
    await store.create({
      agent: {
        id: 'kit',
        name: 'Kit (published)',
        description: 'The published description',
        instructions: 'Answer briefly.',
        model,
        metadata: { avatarUrl: 'https://example.com/published.png' },
      },
    });
    const published = (await store.getLatestVersion('kit'))!;
    await store.update({ id: 'kit', activeVersionId: published.id, status: 'published' });
    await store.createVersion({
      id: randomUUID(),
      agentId: 'kit',
      versionNumber: published.versionNumber + 1,
      name: 'Kit (draft)',
      description: 'The draft description',
      model,
      changedFields: ['name', 'description'],
    });
    await store.update({ id: 'kit', metadata: { avatarUrl: 'https://example.com/draft.png' } });
    await store.create({ agent: { id: 'drafty', name: 'Drafty', instructions: 'Answer briefly.', model } });

    // An older core: no getLatestVersions on the versioned base, and a listResolved that drops
    // resolveLatest and resolves with the active version.
    const prototype = VersionedStorageDomain.prototype as unknown as Record<string, unknown>;
    const getLatestVersions = prototype.getLatestVersions;
    const listResolved = store.listResolved.bind(store);
    const olderListResolved = vi
      .spyOn(store, 'listResolved')
      .mockImplementation(async args => listResolved({ ...(args ?? {}), resolveLatest: undefined }));
    delete prototype.getLatestVersions;

    try {
      const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

      expect(list['kit']).toEqual({
        id: 'kit',
        name: 'Kit (draft)',
        description: 'The draft description',
        metadata: { avatarUrl: 'https://example.com/draft.png' },
      });
      expect(list['drafty']).toMatchObject({ id: 'drafty', name: 'Drafty' });
    } finally {
      prototype.getLatestVersions = getLatestVersions;
      olderListResolved.mockRestore();
    }
  });

  it('skips a stored agent whose latest version cannot be read on an older core, and reports the others', async () => {
    const { store, mastra } = await storedAgents();
    await store.create({ agent: { id: 'kit', name: 'Kit', instructions: 'Answer briefly.', model } });
    await store.create({ agent: { id: 'broken', name: 'Broken', instructions: 'Answer briefly.', model } });

    const prototype = VersionedStorageDomain.prototype as unknown as Record<string, unknown>;
    const getLatestVersions = prototype.getLatestVersions;
    delete prototype.getLatestVersions;
    const getByIdResolved = store.getByIdResolved.bind(store);
    const failingRead = vi.spyOn(store, 'getByIdResolved').mockImplementation(async (id, options) => {
      if (id === 'broken') throw new Error('version read failed');
      return getByIdResolved(id, options);
    });
    const warn = vi.spyOn(mastra.getLogger(), 'warn');

    try {
      const list = await LIST_AGENTS_LIGHT_ROUTE.handler(lightCall(mastra));

      expect(Object.keys(list)).toEqual(['kit']);
      expect(list['kit']).toMatchObject({ id: 'kit', name: 'Kit' });
      expect(warn).toHaveBeenCalledWith(
        'Failed to read stored agent',
        expect.objectContaining({ agentId: 'broken', error: expect.any(Error) }),
      );
    } finally {
      prototype.getLatestVersions = getLatestVersions;
      failingRead.mockRestore();
      warn.mockRestore();
    }
  });
});

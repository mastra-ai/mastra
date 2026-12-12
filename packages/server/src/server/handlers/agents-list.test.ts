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

const summaryCall = { fields: 'summary' } as const;

describe('agent list in summary mode', () => {
  it('reports a stored agent with the fields a list reads, and nothing else', async () => {
    const editor = editorStub({ listResolved: vi.fn(async () => ({ agents: [storedRow()] })) });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);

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

  it('reports the name and description the stored row resolved with', async () => {
    const editor = editorStub({
      listResolved: vi.fn(async () => ({
        agents: [storedRow({ name: 'Kit (published)', description: 'The published description' })],
      })),
    });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);

    // `listResolved` resolves each row with the version a stored-agent list shows — its active one,
    // its latest when it has none — and the summary reports what it resolved.
    expect(list['kit']).toMatchObject({ name: 'Kit (published)', description: 'The published description' });
  });

  it('skips a stored row with no name, as the full list skips one it cannot resolve', async () => {
    const editor = editorStub({
      listResolved: vi.fn(async () => ({ agents: [storedRow(), storedRow({ id: 'empty', name: undefined })] })),
    });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);

    expect(Object.keys(list)).toEqual(['kit']);
  });

  it('answers a list whose shape the route declares', async () => {
    const editor = editorStub({ listResolved: vi.fn(async () => ({ agents: [storedRow()] })) });
    const codeAgent = new Agent({ id: 'code-1', name: 'Code One', instructions: 'Answer briefly.', model: {} as any });
    const mastra = mastraOver(editor, { 'code-1': codeAgent });

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      ...summaryCall,
    } as any);

    // The route contract, the OpenAPI output and the generated route types are built from this
    // schema, so a response that does not validate against it is a shape the route never declares.
    expect(LIST_AGENTS_ROUTE.responseSchema.safeParse(list).success).toBe(true);
    expect(agentSummariesResponseSchema.safeParse(list).success).toBe(true);
    // A summary entry is one arm of that union and not a full entry.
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
      listResolved: vi.fn(async () => {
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

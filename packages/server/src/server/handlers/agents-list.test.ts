import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { MASTRA_RESOURCE_ID_KEY, RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { listAgentsResponseSchema, partialAgentsResponseSchema } from '../schemas/agents';
import { AGENT_LIST_CONCURRENCY, LIST_AGENTS_ROUTE } from './agents';

/**
 * What `GET /agents?partial=true` answers: the fields a list, a picker or a sidebar reads — id, name,
 * description and metadata — with no agent built to report it, and the same owner view the full list
 * applies.
 */
const summary = (overrides: Record<string, unknown> = {}) => ({
  id: 'kit',
  name: 'Kit',
  description: 'Writes release notes',
  metadata: { avatarUrl: 'https://example.com/kit.png' },
  // The editor's summary carries these for its own caller visibility rules; they are not part of
  // what a list returns.
  authorId: null,
  ...overrides,
});

function editorStub(agent: Record<string, unknown> = {}) {
  return {
    agent: {
      list: vi.fn(async () => ({ agents: [] as Array<{ id: string }> })),
      listSummaries: vi.fn(async () => [] as unknown[]),
      getById: vi.fn(async () => null),
      applyStoredOverrides: vi.fn(async (codeAgent: unknown) => codeAgent),
      ...agent,
    },
  };
}

function mastraOver(editor: unknown, agents: Record<string, Agent> = {}) {
  return new Mastra({ storage: new InMemoryStore(), editor: editor as any, agents, logger: false });
}

describe('agent list in partial mode', () => {
  it('reports a stored agent with the fields a list reads, and nothing else', async () => {
    const editor = editorStub({ listSummaries: vi.fn(async () => [summary()]) });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      partial: 'true',
    } as any);

    expect(list['kit']).toEqual({
      id: 'kit',
      name: 'Kit',
      description: 'Writes release notes',
      metadata: { avatarUrl: 'https://example.com/kit.png' },
    });
    // Neither the agent's built surface nor its owner fields, which the author filter has applied.
    expect(list['kit']).not.toHaveProperty('tools');
    expect(list['kit']).not.toHaveProperty('workflows');
    expect(list['kit']).not.toHaveProperty('modelList');
    expect(list['kit']).not.toHaveProperty('instructions');
    expect(list['kit']).not.toHaveProperty('skills');
    expect(list['kit']).not.toHaveProperty('authorId');
    expect(editor.agent.listSummaries).toHaveBeenCalledTimes(1);
    expect(editor.agent.getById).not.toHaveBeenCalled();
    expect(editor.agent.list).not.toHaveBeenCalled();
  });

  it("reports the name and description the stored row's version carries", async () => {
    const editor = editorStub({
      listSummaries: vi.fn(async () => [summary({ name: 'Kit (draft)', description: 'Second description' })]),
    });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      partial: 'true',
    } as any);

    // The editor resolves each row with the version the full list shows — the row's latest, a draft
    // when one exists; see `packages/editor/src/agents-list-summaries.test.ts`. The list reports it.
    expect(list['kit']).toMatchObject({ name: 'Kit (draft)', description: 'Second description' });
  });

  it('answers a list whose shape the route declares', async () => {
    const editor = editorStub({ listSummaries: vi.fn(async () => [summary()]) });
    const codeAgent = new Agent({ id: 'code-1', name: 'Code One', instructions: 'Answer briefly.', model: {} as any });
    const mastra = mastraOver(editor, { 'code-1': codeAgent });

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      partial: 'true',
    } as any);

    // The route contract, the OpenAPI output and the generated route types are built from this
    // schema, so a response that does not validate against it is a shape the route never declares.
    expect(LIST_AGENTS_ROUTE.responseSchema.safeParse(list).success).toBe(true);
    // The light entries are one arm of that union: they are not full entries.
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
      partial: 'true',
    } as any);

    expect(list['code-1']).toMatchObject({
      id: 'code-1',
      name: 'Code One',
      description: 'Answers briefly.',
    });
    expect(list['code-1']).not.toHaveProperty('tools');
    expect(list['code-1']).not.toHaveProperty('instructions');
  });

  // An editor released before `listSummaries` has to build a stored agent to report it. What the
  // list answers with does not change: the same fields as every other light entry, never the built
  // agent's own surface.
  it('reports only the fields a list reads for a stored agent it had to build', async () => {
    const built = new Agent({
      id: 'kit',
      name: 'Kit',
      description: 'Writes release notes',
      instructions: 'Write the release notes.',
      model: {} as any,
    });
    const editor = editorStub({
      listSummaries: undefined,
      list: vi.fn(async () => ({ agents: [{ id: 'kit' }] })),
      getById: vi.fn(async () => built),
    });
    const mastra = mastraOver(editor);

    const list = await LIST_AGENTS_ROUTE.handler({
      mastra,
      requestContext: new RequestContext(),
      partial: 'true',
    } as any);

    expect(list['kit']).toMatchObject({ id: 'kit', name: 'Kit', description: 'Writes release notes' });
    expect(list['kit']).not.toHaveProperty('instructions');
    expect(list['kit']).not.toHaveProperty('tools');
    expect(list['kit']).not.toHaveProperty('workflows');
    // The built path reports the same shape as the summary path: one arm of the route's union, and
    // not a full entry.
    expect(partialAgentsResponseSchema.safeParse(list).success).toBe(true);
    expect(listAgentsResponseSchema.safeParse(list).success).toBe(false);
    expect(editor.agent.getById).toHaveBeenCalledTimes(1);
  });

  it('keeps the owner and visibility view the list has always applied', async () => {
    const editor = editorStub({
      listSummaries: vi.fn(async () => [
        summary({ id: 'mine', name: 'Mine', authorId: 'me', visibility: 'private' }),
        summary({ id: 'theirs', name: 'Theirs', authorId: 'someone-else', visibility: 'private' }),
        summary({ id: 'shared', name: 'Shared', authorId: 'someone-else', visibility: 'public' }),
        summary({ id: 'legacy', name: 'Legacy' }),
      ]),
    });
    const mastra = mastraOver(editor);
    const requestContext = new RequestContext();
    requestContext.set(MASTRA_RESOURCE_ID_KEY, 'me');

    const list = await LIST_AGENTS_ROUTE.handler({ mastra, requestContext, partial: 'true' } as any);

    expect(Object.keys(list).sort()).toEqual(['legacy', 'mine', 'shared']);
  });

  // A stored read that fails is logged and the list answers with the agents it could report. That is
  // the route's long-standing behaviour and stays until its callers can show an error instead:
  // https://github.com/mastra-ai/mastra/issues/33153.
  it('keeps the light list answering with the code agents when the stored agents cannot be read', async () => {
    const codeAgent = new Agent({ id: 'code-1', name: 'Code One', instructions: 'Answer briefly.', model: {} as any });
    const editor = editorStub({
      listSummaries: vi.fn(async () => {
        throw new Error('agents database is not set up');
      }),
    });
    const mastra = mastraOver(editor, { 'code-1': codeAgent });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const list = await LIST_AGENTS_ROUTE.handler({
        mastra,
        requestContext: new RequestContext(),
        partial: 'true',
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

  it('builds stored agents a bounded number at a time', async () => {
    const configs = Array.from({ length: 40 }, (_, index) => ({ id: `stored-${index}` }));
    let inFlight = 0;
    let peak = 0;
    const getById = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(resolve => setTimeout(resolve, 2));
      inFlight -= 1;
      return null;
    });
    const editor = editorStub({ list: vi.fn(async () => ({ agents: configs })), getById });
    const mastra = mastraOver(editor);

    await LIST_AGENTS_ROUTE.handler({ mastra, requestContext: new RequestContext() } as any);

    expect(getById).toHaveBeenCalledTimes(40);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(AGENT_LIST_CONCURRENCY);
  });
});

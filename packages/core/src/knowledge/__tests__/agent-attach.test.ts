import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent';
import { MockMemory } from '../../memory/mock';
import { ProcessorStepSchema } from '../../processors/index';
import { InMemoryStore } from '../../storage';
import { createWorkflow } from '../../workflows/create';
import { createStep } from '../../workflows/workflow';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge, knowledgePersonaScopes } from '../index';
import { KNOWLEDGE_READ_INSTRUCTIONS, KNOWLEDGE_WRITE_INSTRUCTIONS } from '../instructions';

type Call = { toolName: string; input: unknown } | { text: string };

function scriptedModel(calls: Call[], prompts: unknown[][]) {
  let step = 0;
  return new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => {
      prompts.push(prompt as unknown[]);
      const call = calls[step++] ?? { text: 'Done.' };
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      if ('text' in call) {
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          finishReason: 'stop' as const,
          usage,
          content: [{ type: 'text' as const, text: call.text }],
          warnings: [],
        };
      }
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        finishReason: 'tool-calls' as const,
        usage,
        content: [
          {
            type: 'tool-call' as const,
            toolCallId: `call-${step}`,
            toolName: call.toolName,
            input: JSON.stringify(call.input),
          },
        ],
        warnings: [],
      };
    },
  });
}

function systemText(prompt: unknown[]): string {
  return prompt
    .filter((message: any) => message.role === 'system')
    .map((message: any) => message.content)
    .join('\n');
}

function toolErrors(result: Awaited<ReturnType<Agent['generate']>>): string[] {
  return result.steps.flatMap(step =>
    step.content.flatMap((part: any) =>
      part.type === 'tool-result' && part.output?.type === 'error-text' ? [String(part.output.value)] : [],
    ),
  );
}

function toolResults(result: Awaited<ReturnType<Agent['generate']>>) {
  return result.steps.flatMap(step => step.toolResults.map(toolResult => toolResult.payload ?? toolResult));
}

const scopes = {
  ...knowledgeMemoryScopes(),
  'team:$orgId:$teamId': { access: [{ principal: 'self' as const, role: 'editor' as const }] },
};

// Agent scopes still carry an access flag; Knowledge refuses read-only entries, so these are written out.

describe('Knowledge attached to an Agent without Memory', () => {
  const runOptions = () => ({ memory: { thread: 'thread-1', resource: 'user-1' } });

  it.each(['none', 'identity', 'persona'] as const)(
    'keeps Knowledge tools working with rejecting metadata and %s mint declarations',
    async mint => {
      const metadata = vi.fn(async () => {
        throw new Error('metadata unavailable');
      });
      const knowledge = new Knowledge({
        storage: new InMemoryStore(),
        scopes: {
          ...scopes,
          ...(mint === 'identity' ? { 'agent:$agentId': { mint: 'run-identity' as const, access: [] } } : {}),
          ...(mint === 'persona' ? knowledgePersonaScopes() : {}),
        },
        tools: true,
      });
      const agent = new Agent({
        id: 'writer',
        name: 'writer',
        instructions: 'Keep notes.',
        model: scriptedModel(
          [
            {
              toolName: 'knowledge_page',
              input: { op: 'write', scope: 'org:acme', name: 'Still works', key: 'still-works' },
            },
            { text: 'Done.' },
          ],
          [],
        ),
        knowledge,
        metadata,
        scopes: ['org:acme'],
      });
      const result = await agent.generate('Write a page.', { maxSteps: 2, ...runOptions() });
      expect(toolErrors(result)).toEqual([]);
      expect((toolResults(result)[0] as any).result.page.name).toBe('Still works');
      if (mint === 'persona') expect(metadata).toHaveBeenCalled();
      else expect(metadata).not.toHaveBeenCalled();
    },
  );

  it('gives the agent read and write tools and its usage instructions', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore({ id: 'attach' }), scopes, tools: true });
    const prompts: unknown[][] = [];
    const agent = new Agent({
      id: 'writer',
      name: 'writer',
      instructions: 'You keep notes.',
      model: scriptedModel(
        [
          {
            toolName: 'knowledge_page',
            input: { op: 'write', scope: 'org:acme', name: 'Deploy policy', key: 'deploy-policy' },
          },
          {
            toolName: 'knowledge_note',
            input: { op: 'add', page: 'Deploy policy', scope: ['org:acme'], text: 'Deploys freeze on Fridays.' },
          },
          { toolName: 'knowledge_search', input: { query: 'Fridays' } },
          { text: 'Noted.' },
        ],
        prompts,
      ),
      knowledge,
      scopes: ['org:acme'],
    });

    expect(agent.hasOwnMemory()).toBe(false);
    const result = await agent.generate('Remember the Friday deploy freeze.', { maxSteps: 5, ...runOptions() });
    expect(toolErrors(result)).toEqual([]);

    const [created, , searched] = toolResults(result) as any[];
    expect(created.result.page.name).toBe('Deploy policy');
    expect(created.result.page.scope).toBe('org:acme');
    expect(JSON.stringify(searched.result.results)).toContain('Deploys freeze on Fridays.');

    const store = await knowledge.getStorage();
    const read = await knowledge.readScopeFor(['org:acme']);
    const page = await store.getPage({ id: created.result.page.id, read });
    expect(page?.name).toBe('Deploy policy');

    const system = systemText(prompts[0]!);
    expect(system).toContain(KNOWLEDGE_READ_INSTRUCTIONS);
    expect(system).toContain(KNOWLEDGE_WRITE_INSTRUCTIONS);
  });

  it('uses Knowledge attached to an already-loaded agent on its next run', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore({ id: 'late-attach' }), scopes, tools: true });
    const prompts: unknown[][] = [];
    const agent = new Agent({
      id: 'late-attach',
      name: 'late-attach',
      instructions: 'You keep notes.',
      model: scriptedModel(
        [
          { text: 'Ready.' },
          {
            toolName: 'knowledge_page',
            input: { op: 'write', scope: 'org:acme', name: 'Release', key: 'release', body: 'Ship Monday.' },
          },
          { toolName: 'knowledge_search', input: { query: 'Monday' } },
          { text: 'Found it.' },
        ],
        prompts,
      ),
      scopes: ['org:acme'],
    });

    await agent.generate('Ready?', { maxSteps: 1, ...runOptions() });
    expect(systemText(prompts[0]!)).not.toContain(KNOWLEDGE_WRITE_INSTRUCTIONS);

    agent.__setKnowledge(knowledge);
    const result = await agent.generate('Remember and find the release date.', { maxSteps: 4, ...runOptions() });
    expect(toolErrors(result)).toEqual([]);
    expect((toolResults(result)[0] as any).result.page.name).toBe('Release');
    expect((toolResults(result)[1] as any).result.results[0].page.name).toBe('Release');
    expect(systemText(prompts[1]!)).toContain(KNOWLEDGE_READ_INSTRUCTIONS);
    expect(systemText(prompts[1]!)).toContain(KNOWLEDGE_WRITE_INSTRUCTIONS);
  });

  it('attaches no tools by default, and no instruction block when instructions is false', async () => {
    const prompts: unknown[][] = [];
    const agent = new Agent({
      id: 'reader',
      name: 'reader',
      instructions: 'You answer questions.',
      model: scriptedModel([{ toolName: 'knowledge_search', input: { query: 'x' } }], prompts),
      knowledge: new Knowledge({ storage: new InMemoryStore({ id: 'reader' }), scopes, instructions: false }),
    });

    const result = await agent.generate('Hi', { maxSteps: 2, ...runOptions() });
    const tools = await agent.listTools();
    expect(Object.keys(tools)).toEqual([]);
    expect(toolResults(result)).toHaveLength(0);
    expect(systemText(prompts[0]!)).not.toContain(KNOWLEDGE_READ_INSTRUCTIONS);
  });

  it('gives no tools by default; { read: true } the four read tools; true all seven; pinnedContext adds knowledge_pin', () => {
    const names = (config: Omit<ConstructorParameters<typeof Knowledge>[0], 'scopes'>) =>
      Object.keys(new Knowledge({ ...config, scopes }).createTools()).sort();
    expect(names({})).toEqual([]);
    expect(new Knowledge({ scopes }).getInstructions()).not.toContain(KNOWLEDGE_READ_INSTRUCTIONS);
    expect(names({ tools: { read: true } })).toEqual([
      'knowledge_activity',
      'knowledge_list',
      'knowledge_read',
      'knowledge_search',
    ]);
    expect(names({ tools: { write: true } })).toEqual(['knowledge_note', 'knowledge_page', 'knowledge_sequence']);
    expect(names({ tools: true })).toEqual([
      'knowledge_activity',
      'knowledge_list',
      'knowledge_note',
      'knowledge_page',
      'knowledge_read',
      'knowledge_search',
      'knowledge_sequence',
    ]);
    expect(names({ tools: true, pinnedContext: true })).toEqual([
      'knowledge_activity',
      'knowledge_list',
      'knowledge_note',
      'knowledge_page',
      'knowledge_pin',
      'knowledge_read',
      'knowledge_search',
      'knowledge_sequence',
    ]);
  });

  it('requires scopes, pointing at knowledgeMemoryScopes', () => {
    expect(() => new Knowledge({} as never)).toThrow(/knowledgeMemoryScopes/);
    expect(() => new Knowledge({ scopes: {} })).not.toThrow();
  });

  it('resolves Knowledge registered on Mastra by key', async () => {
    const { Mastra } = await import('../../mastra');
    const knowledge = new Knowledge({ storage: new InMemoryStore({ id: 'registered' }), scopes });
    const agent = new Agent({
      id: 'keyed',
      name: 'keyed',
      instructions: 'x',
      model: scriptedModel([], []),
      knowledge: 'company',
    });
    new Mastra({ agents: { keyed: agent }, knowledge: { company: knowledge }, logger: false });
    expect(agent.getKnowledge()).toBe(knowledge);
  });

  it('scopes tools by the run scopes: a run on another team sees nothing and cannot write there', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore({ id: 'teams' }), scopes, tools: true });
    const agentFor = (team: string, calls: Call[]) =>
      new Agent({
        id: team,
        name: team,
        instructions: 'x',
        model: scriptedModel(calls, []),
        knowledge,
        scopes: ['org:acme', `team:acme:${team}`],
      });

    const wrote = await agentFor('support', [
      {
        toolName: 'knowledge_page',
        input: { op: 'write', scope: 'team:acme:support', name: 'Plan', key: 'plan', body: 'Ship Friday.' },
      },
    ]).generate('write', { maxSteps: 2, ...runOptions() });
    expect(toolErrors(wrote)).toEqual([]);

    const search = async (team: string) => {
      const result = await agentFor(team, [{ toolName: 'knowledge_search', input: { query: 'Plan' } }]).generate('q', {
        maxSteps: 2,
        ...runOptions(),
      });
      return (toolResults(result)[0] as any).result.results.map((hit: any) => hit.page.name);
    };
    expect(await search('support')).toEqual(['Plan']);
    expect(await search('sales')).toEqual([]);

    const refused = await agentFor('sales', [
      { toolName: 'knowledge_page', input: { op: 'write', scope: 'team:acme:support', name: 'Sneaky', key: 'sneaky' } },
    ]).generate('write', { maxSteps: 2, ...runOptions() });
    expect(toolErrors(refused).join('\n')).toMatch(/not found/);
  });

  it('refuses the removed { scope, access } scope entry before any tool runs', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore({ id: 'ro' }), scopes, tools: true });
    const agent = new Agent({
      id: 'ro',
      name: 'ro',
      instructions: 'x',
      model: scriptedModel([{ toolName: 'knowledge_search', input: { query: 'x' } }], []),
      knowledge,
      scopes: [{ scope: 'org:acme', access: 'read' }] as any,
    });
    await expect(agent.generate('q', { maxSteps: 2, ...runOptions() })).rejects.toThrow(
      'must be an array of "<type>:<value>" strings',
    );
  });

  it('delivers pinned pages to an agent with Memory, on the next call after pinning', async () => {
    const knowledge = new Knowledge({
      storage: new InMemoryStore({ id: 'pins' }),
      scopes,
      tools: true,
      pinnedContext: true,
    });
    const prompts: unknown[][] = [];
    const agent = (calls: Call[]) =>
      new Agent({
        id: 'pinner',
        name: 'pinner',
        instructions: 'x',
        model: scriptedModel(calls, prompts),
        knowledge,
        memory: new MockMemory(),
        scopes: ['org:acme'],
      });
    const pinned = await agent([
      {
        toolName: 'knowledge_page',
        input: { op: 'write', scope: 'org:acme', name: 'Tone', key: 'tone', body: 'Answer in French.' },
      },
      { toolName: 'knowledge_pin', input: { op: 'pin', page: 'Tone', audience: ['org:acme'] } },
    ]).generate('pin', { maxSteps: 3, ...runOptions() });
    expect(toolErrors(pinned)).toEqual([]);
    expect(JSON.stringify(prompts[0])).not.toContain('Answer in French.');

    prompts.length = 0;
    await agent([]).generate('hello', { maxSteps: 1, memory: { thread: 'thread-2', resource: 'user-1' } });
    expect(JSON.stringify(prompts[0])).toContain('<pinned-knowledge count=');
    expect(JSON.stringify(prompts[0])).toContain('Answer in French.');
  });

  // r479: the agent learns which scopes it holds, and what it can do there, before it calls any tool.
  it('tells an agent with Memory and Knowledge tools every scope it holds on its first turn', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore({ id: 'held' }), scopes, tools: true });
    const prompts: unknown[][] = [];
    const agent = new Agent({
      id: 'held',
      name: 'held',
      instructions: 'x',
      model: scriptedModel([], prompts),
      knowledge,
      memory: new MockMemory(),
      scopes: ['org:acme'],
    });
    await agent.generate('hello', { maxSteps: 1, memory: { thread: 'thread-9', resource: 'user-1' } });
    const prompt = JSON.stringify(prompts[0]);
    expect(prompt).toContain('<knowledge-scopes>');
    expect(prompt).toContain('Your session has access to:');
    expect(prompt).toContain('- thread:thread-9 (owner)');
    expect(prompt).toContain('- resource:user-1 (owner)');
  });

  // A scope type only the store declares loads when the runtime first resolves; a cold instance must
  // still list it on the first turn, before any tool call or write has warmed the runtime.
  async function storeDeclaredAgent(getScopeDeclarations: () => Promise<unknown>) {
    const storage = new InMemoryStore({ id: 'held-store-declared' });
    const knowledge = new Knowledge({ storage, scopes: knowledgeMemoryScopes(), tools: true });
    vi.spyOn((await storage.getStore('knowledge'))!, 'getScopeDeclarations').mockImplementation(
      getScopeDeclarations as never,
    );
    const prompts: unknown[][] = [];
    const agent = new Agent({
      id: 'held-store-declared',
      name: 'held-store-declared',
      instructions: 'x',
      model: scriptedModel([], prompts),
      knowledge,
      memory: new MockMemory(),
      scopes: ['partner:acme'],
    });
    return { agent, prompts };
  }

  it('lists a scope only the store declares on a cold instance, from the first turn', async () => {
    const { agent, prompts } = await storeDeclaredAgent(async () => ({
      'partner:$orgId': { access: [{ principal: 'self', role: 'owner' }] },
    }));
    await agent.generate('hello', { maxSteps: 1, memory: { thread: 'thread-9', resource: 'user-1' } });
    expect(JSON.stringify(prompts[0])).toContain('- partner:acme (owner)');
  });

  it('fails the turn when the store declarations cannot be read, rather than sending no list', async () => {
    const { agent } = await storeDeclaredAgent(async () => {
      throw new Error('store down');
    });
    await expect(
      agent.generate('hello', { maxSteps: 1, memory: { thread: 'thread-9', resource: 'user-1' } }),
    ).rejects.toThrow('store down');
  });

  it('sends no held-scopes list when the knowledge option turns on no tools', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore({ id: 'held-none' }), scopes, tools: false });
    const prompts: unknown[][] = [];
    const agent = new Agent({
      id: 'held-none',
      name: 'held-none',
      instructions: 'x',
      model: scriptedModel([], prompts),
      knowledge,
      memory: new MockMemory(),
      scopes: ['org:acme'],
      tools: { ...knowledge.createTools() },
    });
    await agent.generate('hello', { maxSteps: 1, memory: { thread: 'thread-9', resource: 'user-1' } });
    expect(JSON.stringify(prompts[0])).not.toContain('<knowledge-scopes>');
  });

  it('lets a knowledge-scopes processor inside a processor workflow replace the built-in one', async () => {
    const knowledge = new Knowledge({ storage: new InMemoryStore({ id: 'held-wf' }), scopes, tools: true });
    const replacement = {
      id: 'knowledge-scopes',
      processInput: ({ messages }: { messages: unknown[] }) => messages,
    };
    const workflow = createWorkflow({
      id: 'scopes-workflow',
      inputSchema: ProcessorStepSchema,
      outputSchema: ProcessorStepSchema,
      type: 'processor',
      options: { validateInputs: false },
    })
      .then(createStep(replacement as never))
      .commit();
    const prompts: unknown[][] = [];
    const agent = new Agent({
      id: 'held-wf',
      name: 'held-wf',
      instructions: 'x',
      model: scriptedModel([], prompts),
      knowledge,
      memory: new MockMemory(),
      scopes: ['org:acme'],
      inputProcessors: [workflow],
    });
    await agent.generate('hello', { maxSteps: 1, memory: { thread: 'thread-9', resource: 'user-1' } });
    const prompt = JSON.stringify(prompts[0]);
    expect(prompt).not.toContain('<knowledge-scopes>');
    expect(prompt).not.toContain('Your session has access to:');
  });

  it('warns and delivers no pins to an agent without Memory', async () => {
    const knowledge = new Knowledge({
      storage: new InMemoryStore({ id: 'no-mem' }),
      scopes,
      tools: true,
      pinnedContext: true,
    });
    const prompts: unknown[][] = [];
    const writer = new Agent({
      id: 'no-mem',
      name: 'no-mem',
      instructions: 'x',
      model: scriptedModel(
        [
          {
            toolName: 'knowledge_page',
            input: { op: 'write', scope: 'org:acme', name: 'Tone', key: 'tone', body: 'Answer in French.' },
          },
          { toolName: 'knowledge_pin', input: { op: 'pin', page: 'Tone', audience: ['org:acme'] } },
        ],
        prompts,
      ),
      knowledge,
      scopes: ['org:acme'],
    });
    const warn = vi.spyOn((writer as unknown as { logger: { warn: (message: string) => void } }).logger, 'warn');
    const result = await writer.generate('pin', { maxSteps: 4, ...runOptions() });
    expect(toolErrors(result)).toEqual([]);
    await writer.generate('again', { maxSteps: 1, ...runOptions() });
    expect(JSON.stringify(prompts.at(-1))).not.toContain('<pinned-knowledge count=');
    expect(warn.mock.calls.filter(([message]) => String(message).includes('pinnedContext needs Memory'))).toHaveLength(
      1,
    );
  });
});

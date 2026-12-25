import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent';
import { withThreadMetadataScopes } from '../../agent/scopes';
import { MockMemory } from '../../memory/mock';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '../../request-context';
import { InMemoryStore } from '../../storage';
import { knowledgeMemoryScopes } from '../declarations';
import { Knowledge } from '../index';

type Call = { toolName: string; input: unknown } | { text: string };

function scriptedModel(calls: Call[]) {
  let step = 0;
  return new MockLanguageModelV2({
    doGenerate: async () => {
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

type RunResult = Awaited<ReturnType<Agent['generate']>>;

function toolOutputs(result: RunResult): Array<{ error?: string; result?: any }> {
  return result.steps.flatMap(step =>
    step.content.flatMap((part: any) => {
      if (part.type !== 'tool-result') return [];
      if (part.output?.type === 'error-text') return [{ error: String(part.output.value) }];
      return [{ result: part.output?.value ?? part.output }];
    }),
  );
}

function heldAddresses(result: RunResult): string[] {
  const read = toolOutputs(result)[0]!;
  if (read.error) throw new Error(read.error);
  return (read.result.scopes as Array<{ address: string }>).map(scope => scope.address).sort();
}

function setup(metadata: Record<string, unknown> | undefined, owner = 'slack:U123') {
  const storage = new InMemoryStore({ id: 'thread-scopes' });
  const memory = new MockMemory({ storage });
  const knowledge = new Knowledge({
    storage,
    tools: true,
    scopes: {
      ...knowledgeMemoryScopes(),
      'kb:$kbId': { children: [{ name: 'internal' }] },
      'org:$orgId': { access: [] },
    },
  });
  const ready = memory.createThread({ threadId: 'thread-1', resourceId: owner, ...(metadata ? { metadata } : {}) });
  return { storage, memory, knowledge, ready };
}

async function runWithThreadMetadata(
  metadata: Record<string, unknown> | undefined,
  warn: (message: string, meta?: Record<string, unknown>) => void = () => {},
  thread: string | { id: string; metadata?: Record<string, unknown> } = 'thread-1',
  existing?: ReturnType<typeof setup>,
) {
  const { memory, knowledge, ready } = existing ?? setup(metadata);
  await ready;
  const agent = new Agent({
    id: 'a1b2',
    name: 'a1b2',
    instructions: 'x',
    model: scriptedModel([{ toolName: 'knowledge_read', input: {} }]),
    knowledge,
    memory,
    scopes: ['org:org_2x9'],
  });
  vi.spyOn(agent.logger, 'warn').mockImplementation(warn);
  return heldAddresses(await agent.generate('who am I', { maxSteps: 2, memory: { resource: 'slack:U123', thread } }));
}

describe('thread metadata Knowledge scopes', () => {
  it('holds a declared scope the host stored on the thread', async () => {
    const held = await runWithThreadMetadata({ mastra__knowledgeScopes: ['kb:docs'] });
    expect(held).toContain('kb:docs');
  });

  it('holds nothing extra without the metadata key', async () => {
    const held = await runWithThreadMetadata(undefined);
    expect(held).not.toContain('kb:docs');
  });

  it('drops undeclared, identity and malformed values without failing the run', async () => {
    const held = await runWithThreadMetadata({
      mastra__knowledgeScopes: [
        'nope:x',
        'org:other',
        'resource:slack%3AU999',
        'thread:t9',
        'agent:evil',
        'kb:docs',
        7,
        'no-colon',
      ],
    });
    expect(held).toContain('kb:docs');
    expect(held).not.toContain('nope:x');
    expect(held).not.toContain('org:other');
    expect(held).not.toContain('resource:slack%3AU999');
    expect(held).not.toContain('thread:t9');
    expect(held).not.toContain('agent:evil');
  });

  it('logs dropped reasons without rejected metadata values', async () => {
    const warnings: Array<Record<string, unknown> | undefined> = [];
    await runWithThreadMetadata({ mastra__knowledgeScopes: ['kb:docs', 'nope:x', 'thread:t9', 7] }, (_message, meta) =>
      warnings.push(meta),
    );
    expect(warnings).toEqual([
      { threadId: 'thread-1', reason: 'undeclared' },
      { threadId: 'thread-1', reason: 'identity' },
      { threadId: 'thread-1', reason: 'not-string' },
    ]);
  });

  it('bounds diagnostics by reason without serializing rejected values', async () => {
    const { knowledge, ready } = setup(undefined);
    await ready;
    const warnings: Array<{ message: string; meta?: Record<string, unknown> }> = [];
    const incoming = ['resource:slack:U123', 'thread:thread-1'];
    const held = await withThreadMetadataScopes({
      incoming,
      knowledge,
      getMemory: async () => ({
        getThreadById: async () => ({
          resourceId: 'slack:U123',
          metadata: { mastra__knowledgeScopes: ['kb:docs', 1n, 2n, 'missing:a', 'missing:b'] },
        }),
      }),
      requestContext: new RequestContext(),
      mastra: undefined,
      logger: {
        warn(message, meta) {
          JSON.stringify(meta);
          warnings.push({ message, meta });
        },
      },
    });
    expect(held).toContain('kb:docs');
    expect(warnings).toEqual([
      {
        message: 'Ignored invalid Knowledge scopes stored on the thread',
        meta: { threadId: 'thread-1', reason: 'not-string' },
      },
      {
        message: 'Ignored invalid Knowledge scopes stored on the thread',
        meta: { threadId: 'thread-1', reason: 'undeclared' },
      },
    ]);
  });

  it('drops a declared child scope without losing the valid scopes beside it', async () => {
    const warnings: Array<Record<string, unknown> | undefined> = [];
    const held = await runWithThreadMetadata(
      { mastra__knowledgeScopes: ['kb:docs/internal', 'kb:docs'] },
      (_message, meta) => warnings.push(meta),
    );
    expect(held).toContain('kb:docs');
    expect(held).not.toContain('kb:docs/internal');
    expect(warnings).toEqual([{ threadId: 'thread-1', reason: 'undeclared' }]);
  });

  it('keeps run callers from setting the scopes through thread metadata', async () => {
    const world = setup(undefined);
    const first = await runWithThreadMetadata(
      undefined,
      undefined,
      { id: 'thread-1', metadata: { mastra__knowledgeScopes: ['kb:docs'], topic: 'billing' } },
      world,
    );
    expect(first).not.toContain('kb:docs');
    const stored = await world.memory.getThreadById({ threadId: 'thread-1' });
    expect(stored?.metadata).toMatchObject({ topic: 'billing' });
    expect(stored?.metadata).not.toHaveProperty('mastra__knowledgeScopes');
    expect(await runWithThreadMetadata(undefined, undefined, 'thread-1', world)).not.toContain('kb:docs');
  });

  it('reads scopes only from the run thread, and only when the run resource owns it', async () => {
    const owned = setup({ mastra__knowledgeScopes: ['kb:docs'] }, 'slack:U999');
    await owned.ready;
    const read = (memory: { resource?: string; thread?: string }, requestContext = new RequestContext()) =>
      withThreadMetadataScopes({
        incoming: ['org:org_2x9'],
        knowledge: owned.knowledge,
        getMemory: async () => owned.memory,
        memory,
        requestContext,
        mastra: undefined,
      });
    expect(await read({ resource: 'slack:U123', thread: 'thread-1' })).toEqual(['org:org_2x9']);
    expect(await read({ resource: 'slack:U999', thread: 'thread-1' })).toEqual(['org:org_2x9', 'kb:docs']);
    const reserved = new RequestContext();
    reserved.set(MASTRA_RESOURCE_ID_KEY, 'slack:U999');
    reserved.set(MASTRA_THREAD_ID_KEY, 'thread-2');
    expect(await read({ resource: 'slack:U999', thread: 'thread-1' }, reserved)).toEqual(['org:org_2x9']);
  });

  it('ignores stored scopes behind a server that lets clients write the key', async () => {
    const world = setup({ mastra__knowledgeScopes: ['kb:docs'] });
    await world.ready;
    const read = (server: object) =>
      withThreadMetadataScopes({
        incoming: ['org:org_2x9'],
        knowledge: world.knowledge,
        getMemory: async () => world.memory,
        memory: { resource: 'slack:U123', thread: 'thread-1' },
        requestContext: new RequestContext(),
        mastra: { getMastraServer: () => server } as never,
      });
    expect(await read({ reservesAgentScopes: true })).toEqual(['org:org_2x9']);
    expect(await read({ reservesAgentScopes: true, reservesThreadKnowledgeScopes: true })).toEqual([
      'org:org_2x9',
      'kb:docs',
    ]);
  });
});

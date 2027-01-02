import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent, MessageList } from '@mastra/core/agent';
import { setThreadOMMetadata } from '@mastra/core/memory';
import { ProcessorStepSchema } from '@mastra/core/processors';
import type { ProcessorWorkflow } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { describe, expect, it } from 'vitest';

import { Memory } from '../../../index';
import { loadMemoryContextMessages } from '../observation-turn/load-memory-context';
import { ObservationalMemory, isObservationalMemoryStateSnapshot } from '../observational-memory';
import { ObservationalMemoryProcessor } from '../processor';
import { ObservationalMemoryStateProcessor } from '../state-processor';

type PromptMessage = { role: string; content: unknown };

const threadId = 'thread-state-signals';
const resourceId = 'resource-state-signals';
const observations =
  '- 🔴 User prefers concise answers' +
  ObservationalMemory.createMessageBoundary(new Date('2026-11-16T09:05:00Z')) +
  '- 🟡 Assistant found the build cache was stale';

function createCapturingModel(prompts: PromptMessage[][]) {
  return new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      prompts.push(prompt as PromptMessage[]);
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          { type: 'response-metadata' as const, id: 'r1', modelId: 'mock', timestamp: new Date() },
          { type: 'text-start' as const, id: 't1' },
          { type: 'text-delta' as const, id: 't1', delta: 'ok' },
          { type: 'text-end' as const, id: 't1' },
          {
            type: 'finish' as const,
            finishReason: 'stop' as const,
            usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 },
          },
        ]),
      };
    },
  });
}

async function setup({
  stateSignals,
  storage = new InMemoryStore(),
  scope,
  configureOM = false,
}: {
  stateSignals?: boolean;
  storage?: InMemoryStore;
  scope?: 'thread' | 'resource';
  /** Configure the OM processor on the agent explicitly, as discovered from `memory.getInputProcessors()`. */
  configureOM?: boolean | 'manual';
}) {
  const prompts: PromptMessage[][] = [];
  const memory = new Memory({
    storage,
    options: {
      observationalMemory: {
        enabled: true,
        ...(scope ? { scope } : {}),
        // Keep every run below the thresholds so it only reads the seeded log and hints.
        observation: { model: createCapturingModel([]) as any, messageTokens: 100_000, bufferTokens: false },
        reflection: { model: createCapturingModel([]) as any, observationTokens: 100_000 },
        ...(stateSignals === undefined ? {} : { stateSignals }),
      },
    },
  });
  await memory.createThread({ threadId, resourceId });

  const engine = (await memory.omEngine)!;
  const record = await engine.getOrCreateRecord(threadId, resourceId);
  const store = (await memory.storage.getStore('memory'))!;
  await store.updateActiveObservations({
    id: record.id,
    observations,
    tokenCount: 20,
    lastObservedAt: new Date('2026-11-16T09:10:00.000Z'),
  });

  async function setHints(hints: { currentTask: string; suggestedResponse: string }) {
    const thread = (await memory.getThreadById({ threadId }))!;
    await store.saveThread({ thread: { ...thread, metadata: setThreadOMMetadata(thread.metadata ?? {}, hints) } });
  }
  await setHints({ currentTask: 'Ship the report', suggestedResponse: 'Ask about the deadline' });

  const omProcessor =
    configureOM === 'manual'
      ? new ObservationalMemoryProcessor(engine, memory)
      : configureOM
        ? (await memory.getInputProcessors()).find(p => p.id === 'observational-memory')!
        : undefined;
  const model = createCapturingModel(prompts);
  const agent = new Agent({
    id: 'state-agent',
    name: 'state-agent',
    instructions: 'Static instructions',
    model: model as any,
    memory,
    ...(omProcessor ? { inputProcessors: [omProcessor], outputProcessors: [omProcessor as any] } : {}),
  });

  async function run(
    text = 'hello',
    { readOnly = false, thread = threadId }: { readOnly?: boolean; thread?: string } = {},
  ) {
    const before = prompts.length;
    const stream = await agent.stream(text, {
      memory: { thread, resource: resourceId, ...(readOnly ? { options: { readOnly: true } } : {}) },
    });
    await stream.consumeStream();
    if (stream.error) throw stream.error;
    expect(prompts.length).toBeGreaterThan(before);
    return prompts.at(-1)!;
  }

  return { run, setHints, memory, model };
}

function text(message: PromptMessage) {
  if (typeof message.content === 'string') return message.content;
  return (message.content as Array<{ type: string; text?: string }>)
    .map(part => (part.type === 'text' ? part.text : JSON.stringify(part)))
    .join('\n');
}

const system = (prompt: PromptMessage[]) => prompt.filter(m => m.role === 'system').map(text);
const conversation = (prompt: PromptMessage[]) => prompt.filter(m => m.role !== 'system').map(text);

describe('observationalMemory.stateSignals', () => {
  it('pairs Memory’s OM processor with a user-configured state processor exactly once', async () => {
    const { memory } = await setup({ stateSignals: true });
    const state = new ObservationalMemoryStateProcessor((await memory.omEngine)!);
    const processors = await memory.getInputProcessors([state]);
    expect(processors.some(p => p.id === state.id)).toBe(false);
    const prompts: PromptMessage[][] = [];
    const agent = new Agent({
      id: 'paired',
      name: 'paired',
      instructions: 'Answer',
      memory,
      model: createCapturingModel(prompts),
      inputProcessors: [state],
    });
    const stream = await agent.stream('hello', { memory: { thread: threadId, resource: resourceId } });
    await stream.consumeStream();
    if (stream.error) throw stream.error;
    expect(system(prompts[0]!).join('')).not.toContain('Ship the report');
    expect(
      conversation(prompts[0]!)
        .join('')
        .match(/Ship the report/g),
    ).toHaveLength(1);
  });

  it.each([false, true])('keeps hints in standalone turns without delivery (provider: %s)', async provider => {
    const { memory } = await setup({ stateSignals: true });
    const engine = (await memory.omEngine)!;
    const turn = engine.beginTurn({ threadId, resourceId, messageList: new MessageList({ threadId, resourceId }) });
    await turn.start(provider ? memory : undefined);
    const context = await turn.step(0).prepare();
    expect(JSON.stringify(context.systemMessage)).toContain('Ship the report');
    expect(JSON.stringify(context.systemMessage)).toContain('Ask about the deadline');
  });

  it('rejects a failed stream instead of returning the previous prompt', async () => {
    const { run, model } = await setup({ stateSignals: true });
    await run();
    model.doStream = async () => {
      throw new Error('failed second request');
    };
    await expect(run('again')).rejects.toThrow('failed second request');
  });

  it('keeps the extracted sections in the system prompt by default', async () => {
    const { run } = await setup({});
    const prompt = await run();

    expect(system(prompt).join('\n')).toContain('<current-task>\nShip the report\n</current-task>');
    expect(system(prompt).join('\n')).toContain('<suggested-response>\nAsk about the deadline\n</suggested-response>');
    expect(conversation(prompt).join('\n')).not.toContain('Ship the report');
  });

  it('moves the extracted sections into a state signal and out of the system prompt', async () => {
    const { run } = await setup({ stateSignals: true });
    const prompt = await run();

    const systemPrompt = system(prompt).join('\n');
    expect(systemPrompt).toContain('stale');
    expect(systemPrompt).not.toContain('Ship the report');
    expect(systemPrompt).not.toContain('Ask about the deadline');

    const signal = conversation(prompt).find(m => m.includes('Ship the report'));
    expect(signal).toMatch(/^<observational-memory>/);
    expect(signal).toContain('<current-task>\nShip the report\n</current-task>');
    expect(signal).toContain('<suggested-response>\nAsk about the deadline\n</suggested-response>');
  });

  it('delivers the state signal when the OM processor is configured explicitly', async () => {
    const { run } = await setup({ stateSignals: true, configureOM: true });
    const prompt = await run();

    expect(system(prompt).join('\n')).not.toContain('Ship the report');
    const signal = conversation(prompt).find(m => m.includes('Ship the report'));
    expect(signal).toMatch(/^<observational-memory>/);
    expect(signal).toContain('<suggested-response>\nAsk about the deadline\n</suggested-response>');
  });

  it('keeps one unchanged snapshot in place with a manually constructed processor', async () => {
    const { run, memory } = await setup({ stateSignals: true, configureOM: 'manual' });
    const positions: number[] = [];
    for (let i = 0; i < 5; i++) {
      const messages = conversation(await run(`turn ${i}`));
      expect(messages.filter(m => m.includes('Ship the report'))).toHaveLength(1);
      positions.push(messages.findIndex(m => m.includes('Ship the report')));
    }
    expect(new Set(positions).size).toBe(1);
    const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
    expect(messages.filter(isObservationalMemoryStateSnapshot)).toHaveLength(1);
  });

  it("adds a state processor for a configured OM processor's own engine", async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage });
    const engine = new ObservationalMemory({
      storage: (await storage.getStore('memory'))!,
      memory,
      model: createCapturingModel([]) as any,
      stateSignals: true,
    });
    const omProcessor = new ObservationalMemoryProcessor(engine, memory);

    const processors = await memory.getInputProcessors([omProcessor]);
    const stateProcessor = processors.find(p => p.id === 'observational-memory-state') as any;
    expect(stateProcessor).toBeDefined();
    expect(stateProcessor.engine).toBe(engine);

    // Memory adds none when the user configured a state processor.
    const configured = new ObservationalMemoryStateProcessor(engine);
    const withOwn = await memory.getInputProcessors([omProcessor, configured]);
    expect(withOwn.some(p => p.id === 'observational-memory-state')).toBe(false);
  });

  it('refuses stateSignals for an OM processor inside a processor workflow instead of dropping the hints', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage });
    await memory.createThread({ threadId, resourceId });
    const engine = new ObservationalMemory({
      storage: (await storage.getStore('memory'))!,
      memory,
      model: createCapturingModel([]) as any,
      stateSignals: true,
    });
    const workflow = createWorkflow({
      id: 'om-workflow',
      type: 'processor',
      inputSchema: ProcessorStepSchema,
      outputSchema: ProcessorStepSchema,
      options: { validateInputs: false },
    })
      .then(createStep(new ObservationalMemoryProcessor(engine, memory)))
      .commit() as ProcessorWorkflow;

    // Memory cannot read the workflow's engine, so it must not guess one for a state processor.
    const processors = await memory.getInputProcessors([workflow]);
    expect(processors.some(p => p.id === 'observational-memory-state')).toBe(false);

    const prompts: PromptMessage[][] = [];
    const agent = new Agent({
      id: 'workflow-agent',
      name: 'workflow-agent',
      instructions: 'Static instructions',
      model: createCapturingModel(prompts) as any,
      memory,
      inputProcessors: [workflow],
    });
    const runOnce = async () => {
      const stream = await agent.stream('hello', { memory: { thread: threadId, resource: resourceId } });
      await stream.consumeStream();
      if (stream.error) throw stream.error;
    };
    await expect(runOnce()).rejects.toThrow('`stateSignals` needs Memory to deliver the extracted values');
    expect(prompts).toHaveLength(0);
  });

  it('refuses a workflow-wrapped OM processor even after the same instance ran with delivery in another chain', async () => {
    const storage = new InMemoryStore();
    const memory = new Memory({ storage });
    await memory.createThread({ threadId, resourceId });
    const engine = new ObservationalMemory({
      storage: (await storage.getStore('memory'))!,
      memory,
      model: createCapturingModel([]) as any,
      stateSignals: true,
    });
    const omProcessor = new ObservationalMemoryProcessor(engine, memory);

    // A direct run delivers this instance's values through a state processor in that run's chain.
    const directPrompts: PromptMessage[][] = [];
    const direct = new Agent({
      id: 'direct-agent',
      name: 'direct-agent',
      instructions: 'Static instructions',
      model: createCapturingModel(directPrompts) as any,
      memory,
      inputProcessors: [omProcessor],
    });
    await (await direct.stream('hello', { memory: { thread: threadId, resource: resourceId } })).consumeStream();
    expect(directPrompts).toHaveLength(1);
    await memory.getInputProcessors([omProcessor]);
    await memory.getInputProcessors([omProcessor], new RequestContext());

    const workflow = createWorkflow({
      id: 'om-workflow-reuse',
      type: 'processor',
      inputSchema: ProcessorStepSchema,
      outputSchema: ProcessorStepSchema,
      options: { validateInputs: false },
    })
      .then(createStep(omProcessor))
      .commit() as ProcessorWorkflow;
    const prompts: PromptMessage[][] = [];
    const wrapped = new Agent({
      id: 'workflow-agent',
      name: 'workflow-agent',
      instructions: 'Static instructions',
      model: createCapturingModel(prompts) as any,
      memory,
      inputProcessors: [workflow],
    });
    const runOnce = async () => {
      const stream = await wrapped.stream('hello', { memory: { thread: threadId, resource: resourceId } });
      await stream.consumeStream();
      if (stream.error) throw stream.error;
    };
    await expect(runOnce()).rejects.toThrow('`stateSignals` needs Memory to deliver the extracted values');
    expect(prompts).toHaveLength(0);

    // A request context reused from the direct run must not authorize the workflow chain either.
    const shared = new RequestContext();
    await (
      await direct.stream('again', { memory: { thread: threadId, resource: resourceId }, requestContext: shared })
    ).consumeStream();
    expect(directPrompts).toHaveLength(2);
    // Another chain's discovery on the same context, between the workflow chain's discovery and its run.
    const originalGetInputs = memory.getInputProcessors.bind(memory);
    memory.getInputProcessors = async (...args) => {
      const result = await originalGetInputs(...args);
      if (args[0]?.includes(workflow)) await originalGetInputs([omProcessor], args[1]);
      return result;
    };
    const runShared = async () => {
      const stream = await wrapped.stream('hello', {
        memory: { thread: threadId, resource: resourceId },
        requestContext: shared,
      });
      await stream.consumeStream();
      if (stream.error) throw stream.error;
    };
    await expect(runShared()).rejects.toThrow('`stateSignals` needs Memory to deliver the extracted values');
    expect(prompts).toHaveLength(0);
  });

  it('leaves the system prompt unchanged when only the extracted values change', async () => {
    const { run, setHints } = await setup({ stateSignals: true });
    const before = system(await run('first'));

    await setHints({ currentTask: 'Fix the flaky test', suggestedResponse: 'Ask which test' });
    const prompt = await run('second');

    expect(system(prompt)).toEqual(before);
    expect(conversation(prompt).join('\n')).toContain('Fix the flaky test');
  });

  // State signals are saved to the thread, which a read-only call must not write.
  it('keeps the sections in the system prompt on read-only calls and writes nothing to the thread', async () => {
    const { run, memory } = await setup({ stateSignals: true });
    const before = await memory.getThreadById({ threadId });
    const prompt = await run('hello', { readOnly: true });
    const after = await memory.getThreadById({ threadId });

    expect(system(prompt).join('\n')).toContain('<current-task>\nShip the report\n</current-task>');
    expect(conversation(prompt).join('\n')).not.toContain('<observational-memory>');
    expect(after!.metadata).toEqual(before!.metadata);
    expect(after!.updatedAt).toEqual(before!.updatedAt);
  });

  // A read-only call puts the sections in the system prompt, so a stored snapshot from an
  // earlier writable call would show the model a second, possibly stale, copy.
  it('leaves stored state snapshots out of a read-only call after a writable one', async () => {
    const { run, setHints } = await setup({ stateSignals: true });
    expect(conversation(await run('first')).join('\n')).toContain('<observational-memory>');

    await setHints({ currentTask: 'Fix the flaky test', suggestedResponse: 'Ask which test' });
    const prompt = await run('second', { readOnly: true });

    expect(system(prompt).join('\n')).toContain('<current-task>\nFix the flaky test\n</current-task>');
    const turns = conversation(prompt).join('\n');
    expect(turns).not.toContain('<observational-memory>');
    expect(turns).not.toContain('Ship the report');
    expect(turns).toContain('first');
  });

  // The stored snapshot stays in the agent's history, so an unchanged one is not sent and saved again.
  it('sends the snapshot once while the extracted values stay the same', async () => {
    const { run, memory } = await setup({ stateSignals: true });
    await run('first');
    await run('second');
    const prompt = await run('third');

    const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
    expect(messages.filter(m => m.role === 'signal')).toHaveLength(1);
    expect(conversation(prompt).filter(m => m.includes('<observational-memory>'))).toHaveLength(1);
  });

  // Context loads keep the snapshot, so the turn's messages hold it; the Observer must still not see it.
  it('keeps the stored snapshot out of what the Observer reads', async () => {
    const { run, memory } = await setup({ stateSignals: true });
    await run('first');

    const engine = (await memory.omEngine)!;
    const record = (await engine.getRecord(threadId, resourceId))!;
    const context = await engine.loadUnobservedMessages({ threadId, resourceId, keepStateSnapshot: true });
    expect(context.map(m => m.role)).toEqual(['user', 'signal', 'assistant']);

    expect(engine.getUnobservedMessages(context, record).map(m => m.role)).toEqual(['user', 'assistant']);
    expect((await engine.loadUnobservedMessages({ threadId, resourceId })).map(m => m.role)).toEqual([
      'user',
      'assistant',
    ]);
  });

  // Nothing removes stored snapshots when the option is turned off, so the next prompt must not carry them.
  it('leaves stored state snapshots out once stateSignals is turned off', async () => {
    const storage = new InMemoryStore();
    const on = await setup({ stateSignals: true, storage });
    expect(conversation(await on.run('first')).join('\n')).toContain('<observational-memory>');

    const off = await setup({ stateSignals: false, storage });
    await off.setHints({ currentTask: 'Fix the flaky test', suggestedResponse: 'Ask which test' });
    const prompt = await off.run('second');

    expect(system(prompt).join('\n')).toContain('<current-task>\nFix the flaky test\n</current-task>');
    const turns = conversation(prompt).join('\n');
    expect(turns).not.toContain('<observational-memory>');
    expect(turns).not.toContain('Ship the report');
    expect(turns).toContain('first');
  });

  it('sends an empty state once the values are cleared, so the old ones stop applying', async () => {
    const { run, setHints } = await setup({ stateSignals: true });
    await run('first');

    await setHints({ currentTask: '', suggestedResponse: '' });
    const prompt = await run('second');

    const signals = conversation(prompt).filter(m => m.startsWith('<observational-memory'));
    expect(signals.at(-1)).toBe('<observational-memory />');
    expect(system(prompt).join('\n')).not.toContain('Ship the report');
  });

  it('sends no state when the thread never had values', async () => {
    const { run, setHints } = await setup({ stateSignals: true });
    await setHints({ currentTask: '', suggestedResponse: '' });
    const prompt = await run();

    expect(conversation(prompt).join('\n')).not.toContain('<observational-memory>');
  });

  it('returns current sections without a stale stored snapshot from Memory.getContext()', async () => {
    const { run, memory, setHints } = await setup({ stateSignals: true });
    await run('first');
    await setHints({ currentTask: 'Fix the flaky test', suggestedResponse: 'Ask which test' });
    const before = await memory.recall({ threadId, resourceId, perPage: false });
    const context = await memory.getContext({ threadId, resourceId });
    const after = await memory.recall({ threadId, resourceId, perPage: false });

    expect(context.systemMessage).toContain('<current-task>\nFix the flaky test\n</current-task>');
    expect(JSON.stringify(context.messages)).not.toContain('Ship the report');
    expect(JSON.stringify(context.messages)).not.toContain('<observational-memory>');
    expect(context.messages.some(m => m.role === 'user')).toBe(true);
    expect(after.messages).toEqual(before.messages);
  });

  // With resource scope the context load reads every thread of the resource; another thread's snapshot
  // holds that thread's task and must not reach this thread's prompt.
  it("keeps another thread's snapshot out of the prompt with resource scope", async () => {
    const { run, memory } = await setup({ stateSignals: true, scope: 'resource' });
    expect(conversation(await run('first')).join('\n')).toContain('Ship the report');

    await memory.createThread({ threadId: 'thread-other', resourceId });
    const prompt = await run('elsewhere', { thread: 'thread-other' });

    expect(conversation(prompt).join('\n')).not.toContain('Ship the report');
  });

  // Semantic recall runs before OM and can add a stored snapshot as a neighbour of a matching message.
  it('removes a snapshot already in the message list on a read-only load', async () => {
    const { run, memory } = await setup({ stateSignals: true });
    await run('first');
    const { messages } = await memory.recall({ threadId, resourceId, perPage: false });
    const snapshot = messages.find(isObservationalMemoryStateSnapshot)!;
    expect(snapshot).toBeDefined();

    const messageList = new MessageList({ threadId, resourceId });
    messageList.add(snapshot, 'memory');
    await loadMemoryContextMessages({ memory, messageList, threadId, resourceId, omitStateSnapshot: true });

    expect(messageList.get.all.db().filter(isObservationalMemoryStateSnapshot)).toEqual([]);
    expect(messageList.get.all.db().some(m => m.role === 'user')).toBe(true);
  });
});

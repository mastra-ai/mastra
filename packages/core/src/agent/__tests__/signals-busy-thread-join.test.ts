import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent, createEventedAgent } from '../durable';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { waitForCondition } from './signals-test-utils';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const thread = { resourceId: 'busy-user', threadId: 'busy-thread' };

function scriptedStream(parts: any[]) {
  return {
    stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] });
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    }),
  };
}

/**
 * An agent whose first step calls a tool and whose second step blocks until released, so a test can send a
 * signal while the turn is still running. Records every prompt the model receives.
 */
function createBusyAgent(engine: 'regular' | 'durable' | 'evented') {
  const prompts: string[] = [];
  let releaseSecondStep!: () => void;
  const secondStepGate = new Promise<void>(resolve => (releaseSecondStep = resolve));

  const nextStep = async (prompt: unknown) => {
    const call = prompts.push(JSON.stringify(prompt));
    if (call === 1) return { toolCall: true, call };
    if (call === 2) await secondStepGate;
    return { toolCall: false, call };
  };

  const model = new MockLanguageModelV2({
    doGenerate: async ({ prompt }) => {
      const step = await nextStep(prompt);
      return {
        content: step.toolCall
          ? [{ type: 'tool-call' as const, toolCallId: 'c1', toolName: 'work', input: '{}' }]
          : [{ type: 'text' as const, text: `reply ${step.call}` }],
        finishReason: step.toolCall ? ('tool-calls' as const) : ('stop' as const),
        usage,
        warnings: [],
      };
    },
    doStream: async ({ prompt }) => {
      const step = await nextStep(prompt);
      if (step.toolCall) {
        return scriptedStream([
          { type: 'tool-call', toolCallId: 'c1', toolName: 'work', input: '{}' },
          { type: 'finish', finishReason: 'tool-calls', usage },
        ]);
      }
      return scriptedStream([
        { type: 'text-start', id: `t${step.call}` },
        { type: 'text-delta', id: `t${step.call}`, delta: `reply ${step.call}` },
        { type: 'text-end', id: `t${step.call}` },
        { type: 'finish', finishReason: 'stop', usage },
      ]);
    },
  });

  const work = createTool({
    id: 'work',
    description: 'work',
    inputSchema: z.object({}),
    execute: async () => ({ done: true }),
  });
  const storage = new InMemoryStore();
  const base = new Agent({
    id: 'busy-thread-agent',
    name: 'Busy Thread Agent',
    instructions: 'Test',
    model,
    memory: new MockMemory({ storage }),
    tools: { work },
  });
  const wrap = { regular: () => base, durable: createDurableAgent, evented: createEventedAgent }[engine];
  const mastra = new Mastra({ agents: { busyThreadAgent: wrap({ agent: base }) as any }, storage, logger: false });

  return { agent: mastra.getAgent('busyThreadAgent') as any, prompts, releaseSecondStep };
}

describe('Agent signals: a signal sent to a thread whose turn is running', () => {
  beforeEach(() => {
    agentThreadStreamRuntime.resetForTests();
  });

  for (const [engine, method] of [
    ['regular', 'generate'],
    ['regular', 'stream'],
    ['durable', 'generate'],
    ['durable', 'stream'],
    ['evented', 'generate'],
    ['evented', 'stream'],
  ] as const) {
    it(`joins a running ${engine} ${method}() turn instead of starting a second run that cannot see it`, async () => {
      const { agent, prompts, releaseSecondStep } = createBusyAgent(engine);
      const memory = { resource: thread.resourceId, thread: thread.threadId };

      let turn: Promise<unknown>;
      if (method === 'generate') {
        turn = agent.generate('MARKER-USER order 123', { memory, maxSteps: 3 });
      } else {
        const result = await agent.stream('MARKER-USER order 123', { memory, maxSteps: 3 });
        // A durable stream() returns its output wrapped.
        turn = (result.output ?? result).consumeStream();
      }

      // The first step has finished and the second one is in flight.
      await waitForCondition(() => prompts.length >= 2, 2000);

      const result = agent.sendSignal(
        { type: 'user-message', contents: 'MARKER-SIGNAL' },
        { ...thread, ifActive: { behavior: 'deliver' }, ifIdle: { behavior: 'wake' } },
      );
      const accepted = await result.accepted;

      // The signal was handed to the running turn, not woken into a new run.
      expect(accepted.action).toBe('deliver');

      releaseSecondStep();
      await turn;
      await new Promise(resolve => setTimeout(resolve, 100));

      // Every model call sees the original user turn, so no second run started without it,
      // and the signal reached the model.
      expect(prompts.filter(prompt => !prompt.includes('MARKER-USER'))).toEqual([]);
      expect(prompts.some(prompt => prompt.includes('MARKER-SIGNAL'))).toBe(true);
    });
  }
});

const memory = { resource: thread.resourceId, thread: thread.threadId };

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  return { open, opened };
}

/** A model that answers `reply 1`, `reply 2`, ... and records its prompts. `beforeReply` can hold a call. */
function replyingModel(
  beforeReply?: (call: number) => Promise<void> | undefined,
  reply = (call: number) => `reply ${call}`,
) {
  const prompts: string[] = [];
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const call = prompts.push(JSON.stringify(prompt));
      await beforeReply?.(call);
      return scriptedStream([
        { type: 'text-start', id: `t${call}` },
        { type: 'text-delta', id: `t${call}`, delta: reply(call) },
        { type: 'text-end', id: `t${call}` },
        { type: 'finish', finishReason: 'stop', usage },
      ]);
    },
  });
  return { model, prompts };
}

function supportAgent({
  model,
  engine = 'regular',
}: {
  model: MockLanguageModelV2;
  engine?: 'regular' | 'default' | 'evented';
}) {
  const storage = new InMemoryStore();
  const store = storage.stores.memory!;
  const support = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Help the customer.',
    model,
    memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
    ...(engine === 'regular' ? {} : { durable: { executionEngine: engine } }),
  });
  const mastra = new Mastra({ agents: { support }, storage, logger: false });
  const savedMessages = async () => {
    const { messages } = await store.listMessages({ threadId: thread.threadId, perPage: false });
    return JSON.stringify(messages);
  };
  return { agent: mastra.getAgent('support') as Agent, savedMessages };
}

describe('a message that arrives while a read-only run works beside the reply', () => {
  beforeEach(() => {
    agentThreadStreamRuntime.resetForTests();
  });

  it.each(['regular', 'default', 'evented'] as const)(
    'goes to the reply while its structured output is made (%s)',
    async engine => {
      const structuring = gate();
      const main = replyingModel();
      const structured = replyingModel(
        () => structuring.opened,
        () => '{"city":"Lisbon"}',
      );
      const { agent, savedMessages } = supportAgent({ model: main.model, engine });
      // A client that follows the thread hears of both runs.
      const client = await agent.subscribeToThread(thread);

      const started: any = await agent.stream('first question', {
        memory,
        structuredOutput: { schema: z.object({ city: z.string() }), model: structured.model, useAgent: true },
      });
      const reply = started.output ?? started;
      const done = reply.consumeStream();
      await waitForCondition(() => structured.prompts.length === 1, 5000);

      const accepted = await agent.sendMessage('second question', thread).accepted;
      expect(accepted).toMatchObject({ action: 'deliver', runId: reply.runId });
      structuring.open();
      await done;

      await waitForCondition(() => main.prompts.some(prompt => prompt.includes('second question')), 5000);
      await waitForCondition(() => agent.getActiveThreadRunId(thread) === undefined, 5000);
      const saved = await savedMessages();
      expect(saved).toContain('second question');
      expect(saved).toContain('reply 2');
      client.unsubscribe();
    },
  );

  it('starts its own turn once the reply has ended before the read-only run', async () => {
    const held = { reply: gate(), readOnly: gate() };
    const { model, prompts } = replyingModel(call => [held.reply, held.readOnly][call - 1]?.opened);
    const { agent } = supportAgent({ model });
    const reply = await agent.stream('first question', { memory });
    await waitForCondition(() => prompts.length === 1, 2000);
    const readOnly = await agent.stream('summarize', { memory: { ...memory, options: { readOnly: true } } });
    await waitForCondition(() => prompts.length === 2, 2000);

    held.reply.open();
    await reply.consumeStream();
    await waitForCondition(() => agent.getActiveThreadRunId(thread) === undefined, 2000);
    const accepted = await agent.sendMessage('second question', thread).accepted;

    expect(accepted.action).toBe('wake');
    await waitForCondition(() => prompts.length === 3, 2000);
    expect(prompts[2]).toContain('second question');
    held.readOnly.open();
    await readOnly.consumeStream();
  });

  it('still goes to a read-only run that is alone on its thread', async () => {
    const held = gate();
    const { model, prompts } = replyingModel(call => (call === 1 ? held.opened : undefined));
    const { agent } = supportAgent({ model });
    const readOnly = await agent.stream('summarize', { memory: { ...memory, options: { readOnly: true } } });
    await waitForCondition(() => prompts.length === 1, 2000);
    expect(agent.getActiveThreadRunId(thread)).toBe(readOnly.runId);

    const accepted = await agent.sendMessage('and in French', thread).accepted;
    held.open();
    await readOnly.consumeStream();

    expect(accepted).toMatchObject({ action: 'deliver', runId: readOnly.runId });
    expect(prompts.at(-1)).toContain('and in French');
  });
});

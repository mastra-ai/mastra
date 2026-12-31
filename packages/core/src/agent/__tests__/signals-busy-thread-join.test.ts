import { MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { EventEmitterPubSub } from '../../events/event-emitter';
import type { PubSub } from '../../events/pubsub';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import type { Processor } from '../../processors';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent, createEventedAgent } from '../durable';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { agentThreadStreamKey } from '../thread-stream-topic';
import { AsyncCallbackPubSub, waitForCondition, withTimeout } from './signals-test-utils';
import { LeasePubSub, nextTicks } from './thread-stream-test-utils';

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

/** Saves of an assistant reply go through `saveReply` first. */
function supportAgent({
  model,
  engine = 'regular',
  outputProcessors,
  saveReply,
  pubsub,
}: {
  model: MockLanguageModelV2;
  engine?: 'regular' | 'default' | 'evented';
  outputProcessors?: Processor[];
  saveReply?: () => Promise<void> | undefined;
  pubsub?: PubSub;
}) {
  const storage = new InMemoryStore();
  const store = storage.stores.memory!;
  const saveMessages = store.saveMessages.bind(store);
  store.saveMessages = async args => {
    if (args.messages.some(message => message.role === 'assistant')) await saveReply?.();
    return saveMessages(args);
  };
  const agentNamed = (id: string, options: object = {}) =>
    new Agent({
      id,
      name: id,
      instructions: 'Help the customer.',
      model,
      memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
      outputProcessors: outputProcessors as any,
      ...options,
    });
  const support = agentNamed('support', engine === 'regular' ? {} : { durable: { executionEngine: engine } });
  const plainHelper = agentNamed('plainHelper');
  const mastra = new Mastra({
    agents: { support, plainHelper },
    storage,
    logger: false,
    ...(pubsub ? { pubsub } : {}),
  });
  const savedMessages = async () => {
    const { messages } = await store.listMessages({ threadId: thread.threadId, perPage: false });
    return JSON.stringify(messages);
  };
  return { agent: mastra.getAgent('support') as Agent, plainHelper: mastra.getAgent('plainHelper'), savedMessages };
}

describe('a message that arrives while a reply is being saved', () => {
  beforeEach(() => {
    agentThreadStreamRuntime.resetForTests();
  });

  it.each(['stream', 'sendMessage'] as const)('%s() waits for the save, so its turn knows the reply', async method => {
    const save = gate();
    let saving = false;
    const { model, prompts } = replyingModel();
    const { agent } = supportAgent({
      model,
      saveReply: () => {
        saving = true;
        return save.opened;
      },
      // Has no thread leases, so nothing but the running reply holds the message back.
      pubsub: new AsyncCallbackPubSub(),
    });

    // Nobody reads this reply.
    const first = await agent.stream('first question', { memory });
    await waitForCondition(() => saving, 2000);
    expect(agent.getActiveThreadRunId(thread)).toBe(first.runId);

    const second =
      method === 'stream'
        ? agent.stream('second question', { memory })
        : agent.sendMessage('second question', thread).accepted;
    // Time for a turn that doesn't wait to read the history.
    await new Promise(resolve => setTimeout(resolve, 50));
    save.open();
    await second;

    await waitForCondition(() => prompts.length === 2, 2000);
    expect(prompts[1]).toContain('reply 1');
    expect(prompts[1]).toContain('second question');
    await waitForCondition(() => agent.getActiveThreadRunId(thread) === undefined, 2000);
  });

  it.each([
    ['the thread', () => thread],
    ['the thread and the reply', (runId: string) => ({ ...thread, runId })],
    ['the reply', (runId: string) => ({ runId })],
  ])('a signal to %s that must not wake it is saved and starts no turn', async (_to, target) => {
    const save = gate();
    let saving = false;
    const { model, prompts } = replyingModel();
    const { agent, savedMessages } = supportAgent({
      model,
      saveReply: () => {
        saving = true;
        return save.opened;
      },
    });
    const client = await agent.subscribeToThread(thread);
    const first = await agent.stream('first question', { memory });
    await waitForCondition(() => saving, 2000);

    const sent = agent.sendSignal(
      { type: 'user-message', contents: 'note for later' },
      { ...target(first.runId), ifIdle: { behavior: 'persist' } },
    );
    expect(await sent.accepted).toEqual({ action: 'persist' });
    await sent.persisted;
    expect(agent.getActiveThreadRunId(thread)).toBe(first.runId);
    save.open();
    await first.consumeStream();

    await waitForCondition(() => agent.getActiveThreadRunId(thread) === undefined, 2000);
    expect(await savedMessages()).toContain('note for later');
    expect(prompts).toHaveLength(1);
    client.unsubscribe();
  });

  it.each(['output processor', 'onFinish'] as const)(
    'a turn that %s of the reply starts does not wait for it',
    async caller => {
      let followUp: string | undefined;
      const startFollowUp = async () => {
        // The follow-up has the same output processor.
        if (followUp !== undefined) return;
        followUp = '';
        const output = await agent.stream('follow-up', { memory });
        followUp = await output.text;
      };
      const processor: Processor = {
        id: 'follow-up',
        processOutputResult: async ({ messages }) => {
          await startFollowUp();
          return messages;
        },
      };
      const { agent } = supportAgent({
        model: replyingModel().model,
        outputProcessors: caller === 'output processor' ? [processor] : [],
      });

      const first = await agent.stream('first question', {
        memory,
        ...(caller === 'onFinish' ? { onFinish: startFollowUp } : {}),
      });
      await withTimeout(first.consumeStream(), 'The reply waits for a turn that waits for the reply');

      expect(followUp).toBe('reply 2');
      await waitForCondition(() => agent.getActiveThreadRunId(thread) === undefined, 2000);
    },
  );

  it.each(['fails', 'hangs until the user stops the reply'] as const)('is answered when the save %s', async outcome => {
    const save = gate();
    let saves = 0;
    const { model, prompts } = replyingModel();
    const { agent } = supportAgent({
      model,
      saveReply: async () => {
        if (++saves > 1) return;
        await save.opened;
        throw new Error('database is down');
      },
    });

    await agent.stream('first question', { memory });
    await waitForCondition(() => saves === 1, 2000);
    const second = agent.stream('second question', { memory });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(prompts).toHaveLength(1);

    if (outcome === 'fails') save.open();
    else expect(agent.abortThreadStream(thread)).toBe(true);

    const output = await withTimeout(second, 'The thread is still taken');
    expect(await output.text).toBe('reply 2');
    save.open();
  });
});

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
    // Replays the read-only run to a client that joins late, as Redis does.
    const pubsub = new LeasePubSub();
    pubsub.retain = true;
    const { agent } = supportAgent({ model, pubsub });
    const reply = await agent.stream('first question', { memory });
    await waitForCondition(() => prompts.length === 1, 2000);
    const readOnly = await agent.stream('summarize', { memory: { ...memory, options: { readOnly: true } } });
    await waitForCondition(() => prompts.length === 2, 2000);

    held.reply.open();
    await reply.consumeStream();
    await waitForCondition(() => agent.getActiveThreadRunId(thread) === undefined, 2000);
    const client = await agent.subscribeToThread(thread);
    await nextTicks(20);
    const accepted = await agent.sendMessage('second question', thread).accepted;

    expect(accepted.action).toBe('wake');
    await waitForCondition(() => prompts.length === 3, 2000);
    expect(prompts[2]).toContain('second question');
    held.readOnly.open();
    await readOnly.consumeStream();
    client.unsubscribe();
  });

  // A durable reply holds its thread through storage, so the thread's lease is free for the plain agent's run.
  it.each(['read-only run', 'reply'] as const)(
    'is answered once after the reply when the %s ends first and only the read-only run could take a lease',
    async endsFirst => {
      const held = { reply: gate(), readOnly: gate() };
      const { model, prompts } = replyingModel(call => [held.reply, held.readOnly][call - 1]?.opened);
      const pubsub = new EventEmitterPubSub();
      const leaseKey = agentThreadStreamKey(thread.resourceId, thread.threadId);
      const { agent, plainHelper } = supportAgent({ model, engine: 'default', pubsub });
      const reply = await agent.stream('first question', { memory });
      const replyDone = reply.consumeStream();
      await waitForCondition(() => prompts.length === 1, 2000);
      const readOnly = await plainHelper.stream('summarize', { memory: { ...memory, options: { readOnly: true } } });
      await waitForCondition(() => prompts.length === 2, 2000);
      await plainHelper.queueMessage('second question', thread).accepted;

      if (endsFirst === 'read-only run') {
        held.readOnly.open();
        await readOnly.consumeStream();
        await nextTicks(20);
        expect(prompts).toHaveLength(2);
        expect(await pubsub.getLeaseOwner(leaseKey)).toBeUndefined();
      }
      held.reply.open();
      await replyDone;

      await waitForCondition(() => prompts.length === 3, 2000);
      expect(prompts[2]).toContain('second question');
      expect(prompts[2]).toContain('reply 1');
      held.readOnly.open();
      await readOnly.consumeStream();
      await waitForCondition(() => agent.getActiveThreadRunId(thread) === undefined, 2000);
      await nextTicks(20);
      expect(prompts).toHaveLength(3);
      expect(await pubsub.getLeaseOwner(leaseKey)).toBeUndefined();
    },
  );

  it('is discarded when it is only for the read-only run', async () => {
    const held = gate();
    const { model, prompts } = replyingModel(() => held.opened);
    const { agent } = supportAgent({ model });
    const reply = await agent.stream('first question', { memory });
    await waitForCondition(() => prompts.length === 1, 2000);
    const readOnly = await agent.stream('summarize', { memory: { ...memory, options: { readOnly: true } } });
    await waitForCondition(() => prompts.length === 2, 2000);

    const sent = agent.sendMessage('for the summary', { runId: readOnly.runId });
    expect(await sent.accepted).toEqual({ action: 'discard' });
    held.open();
    await Promise.all([reply.consumeStream(), readOnly.consumeStream()]);

    await waitForCondition(() => agent.getActiveThreadRunId(thread) === undefined, 2000);
    expect(prompts).toHaveLength(2);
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

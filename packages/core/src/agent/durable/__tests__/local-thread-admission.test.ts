/**
 * Thread admission on the in-memory store (COR-1713). A durable agent whose memory and Mastra's workflows live in
 * one InMemoryStore, with every bus inside the process, is admitted to its thread by that store
 * (`tryAdmitSignalRun`). Two Mastra instances on one InMemoryStore each have their own in-process pubsub, so their
 * thread leases never meet: without admission a turn sent through one runs beside a turn the other is answering, and
 * its model call misses that turn's answer.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSub } from '../../../events/pubsub';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import type { InputProcessor } from '../../../processors';
import { InMemoryStore } from '../../../storage/mock';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '../../../test-utils/llm-mock';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import { clearRunLeaseFence, setRunLeaseFence, verifyRunLease } from '../../run-lease-fence';
import { agentThreadStreamKey, agentThreadStreamTopicForKey } from '../../thread-stream-topic';
import type { ToolsInput } from '../../types';
import { DurableStepIds } from '../constants';
import { globalRunRegistry } from '../run-registry';
import type { SignalRunAdmissionStore } from '../thread-hold/thread-store-lookup';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
type Prompt = Array<{ role: string; content: unknown }>;
const ENGINES = ['default', 'default-auto', 'evented'] as const;
type Engine = (typeof ENGINES)[number];
const executionEngineOf = (engine: Engine) => (engine === 'evented' ? 'evented' : 'default');
/** `default-auto` recovers crashed runs, as `recovery.durableAgents: 'auto'`. */
const recoveryOf = (engine: Engine) =>
  engine === 'default-auto' ? { recovery: { durableAgents: 'auto' as const } } : {};

/** An in-process bus that says it reaches other processes, as a broker does. */
class BrokerBus extends EventEmitterPubSub {
  override get deliversAcrossProcesses() {
    return true;
  }
}

/** Counts who listens to a topic. */
class CountingBus extends EventEmitterPubSub {
  readonly #listeners = new Map<string, number>();

  listeners(topic: string) {
    return this.#listeners.get(topic) ?? 0;
  }

  override async subscribe(...args: Parameters<EventEmitterPubSub['subscribe']>) {
    this.#listeners.set(args[0], this.listeners(args[0]) + 1);
    return super.subscribe(...args);
  }

  override async unsubscribe(...args: Parameters<EventEmitterPubSub['unsubscribe']>) {
    this.#listeners.set(args[0], this.listeners(args[0]) - 1);
    return super.unsubscribe(...args);
  }
}

const instances: Mastra[] = [];
afterEach(async () => {
  for (const mastra of instances.splice(0)) await mastra.shutdown().catch(() => {});
});

interface ModelCall {
  prompt: Prompt;
  abortSignal?: AbortSignal;
}
/** What a model call returns: a text, or a call of a tool. */
type Reply = string | { toolCallId: string; toolName: string; input: object };

function modelReplying(reply: (call: ModelCall) => Promise<Reply>) {
  return new MastraLanguageModelV2Mock({
    doStream: async (call: ModelCall) => {
      const answer = await reply(call);
      const chunks =
        typeof answer === 'string'
          ? [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: answer },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ]
          : [
              { type: 'tool-call', ...answer, input: JSON.stringify(answer.input) },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ];
      return {
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
        stream: simulateReadableStream({ chunks: [{ type: 'stream-start', warnings: [] }, ...chunks] }),
      };
    },
  } as never);
}

/** The text of the last user message, or "tool result" when the model is called with one. */
function askedIn(prompt: Prompt) {
  if (prompt.at(-1)?.role === 'tool') return 'tool result';
  const parts = prompt.filter(message => message.role === 'user').at(-1)?.content as Array<{ text?: string }>;
  return parts.map(part => part.text ?? '').join('');
}

/** Answers each turn with "answer to: <question>"; a question in `holds` waits for its promise first. */
function makeModel(prompts: Prompt[], holds: Map<string, Promise<void>>) {
  return modelReplying(async ({ prompt }) => {
    prompts.push(prompt);
    const question = askedIn(prompt).match(/[a-z]+ question/)?.[0] ?? 'unknown';
    await holds.get(question);
    return `answer to: ${question}`;
  });
}

function startMastra(
  engine: Engine,
  storage: InMemoryStore,
  prompts: Prompt[],
  holds: Map<string, Promise<void>>,
  pubsub: PubSub = new EventEmitterPubSub(),
  /** The agent's run stream bus (`durable.pubsub`), when it has its own. */
  streamsBus?: PubSub,
  /** The agent's memory, when it is a function. */
  agentMemory?: () => MockMemory,
  inputProcessors: InputProcessor[] = [],
) {
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Help the customer.',
    model: makeModel(prompts, holds),
    memory: agentMemory ?? new MockMemory({ storage, options: { lastMessages: 20 } }),
    inputProcessors,
    durable: { executionEngine: executionEngineOf(engine), ...(streamsBus ? { pubsub: streamsBus } : {}) },
  });
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage, pubsub, ...recoveryOf(engine) });
  instances.push(mastra);
  return mastra.getAgent('support');
}

/** Asked for a refund, calls the refund tool and then answers "refunded". Asked anything else, answers "noted". */
function replyToRefund(asked: string): Reply {
  if (asked === 'tool result') return 'refunded';
  if (!asked.includes('Refund')) return 'noted';
  return { toolCallId: 'call-refund', toolName: 'refund', input: { order: 'A-1' } };
}

/** Waits for approval. `refunds` gets each order it refunds. */
function refundTool(refunds: string[]) {
  return createTool({
    id: 'refund',
    description: 'Refund the order.',
    inputSchema: z.object({ order: z.string() }),
    requireApproval: true,
    execute: async ({ order }) => {
      refunds.push(order);
      return { refunded: order };
    },
  });
}

/**
 * A support agent whose refund tool waits for approval, then answers "refunded". Other turns answer "noted", after
 * `otherTurns` settled.
 */
function startRefundMastra(
  engine: Engine,
  storage: InMemoryStore,
  refunds: string[],
  { otherTurns, pubsub = new EventEmitterPubSub() }: { otherTurns?: Promise<void>; pubsub?: PubSub } = {},
) {
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Help the customer.',
    model: modelReplying(async ({ prompt }) => {
      const reply = replyToRefund(askedIn(prompt));
      if (reply === 'noted') await otherTurns;
      return reply;
    }),
    tools: { refund: refundTool(refunds) },
    memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
    durable: { executionEngine: executionEngineOf(engine) },
  });
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage, pubsub, ...recoveryOf(engine) });
  instances.push(mastra);
  return mastra.getAgent('support');
}

/**
 * One Mastra with a support and a billing agent, whose model calls `reply` answers. `calls` lists each call as it
 * starts and ends, so an entry between the two belongs to an overlapping call.
 */
function startTwoAgents(
  engine: Engine,
  reply: (asked: string, call: ModelCall) => Promise<Reply>,
  tools: ToolsInput = {},
) {
  const storage = new InMemoryStore();
  const calls: string[] = [];
  const agentNamed = (id: string) =>
    new Agent({
      id,
      name: id,
      instructions: 'Help the customer.',
      model: modelReplying(async call => {
        const asked = askedIn(call.prompt);
        calls.push(`${id} asked: ${asked}`);
        try {
          return await reply(asked, call);
        } finally {
          calls.push(`${id} done: ${asked}`);
        }
      }),
      tools,
      memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
      durable: { executionEngine: executionEngineOf(engine) },
    });
  const agents = { support: agentNamed('support'), billing: agentNamed('billing') };
  const mastra = new Mastra({
    logger: false,
    agents,
    storage,
    pubsub: new EventEmitterPubSub(),
    ...recoveryOf(engine),
  });
  instances.push(mastra);
  return { storage, calls, support: mastra.getAgent('support'), billing: mastra.getAgent('billing') };
}

/** Starts a refund turn and waits until it is parked on the tool's approval. */
async function parkOnRefund(agent: ReturnType<typeof startRefundMastra>, storage: InMemoryStore) {
  const output = await agent.stream('Refund order A-1', { memory });
  void textOf(output).catch(() => {});
  await untilSuspended(output.runId!, storage);
  return output.runId!;
}

async function untilSuspended(runId: string, storage: InMemoryStore) {
  const workflows = (await storage.getStore('workflows'))!;
  await expect
    .poll(
      async () => (await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId }))?.status,
      { timeout: 10_000 },
    )
    .toBe('suspended');
}

/** Reads a turn until its approval prompt arrives. The turn may not have finished parking then. */
async function untilApprovalPrompt(output: { fullStream: AsyncIterable<any> }) {
  for await (const chunk of output.fullStream) if (chunk.type === 'tool-call-approval') return;
  throw new Error('the turn ended without asking for approval');
}

/** The thread's saved messages that contain `text`. */
async function savedWith(storage: InMemoryStore, text: string) {
  const store = (await storage.getStore('memory'))!;
  const { messages } = await store.listMessages({ threadId: memory.thread, perPage: false });
  return messages.filter(message => JSON.stringify(message.content).includes(text));
}

async function textOf(output: { fullStream: AsyncIterable<any> }) {
  let text = '';
  for await (const chunk of output.fullStream) if (chunk.type === 'text-delta') text += chunk.payload.text;
  return text;
}

/** Observes the store's admissions, changing none. */
async function watchAdmissions(storage: InMemoryStore) {
  const store = (await storage.getStore('memory')) as SignalRunAdmissionStore;
  return { store, admit: vi.spyOn(store, 'tryAdmitSignalRun') };
}

/** Whether `prompt` shows `question`, then its answer, then `next`. */
function seesInOrder(prompt: Prompt, question: string, next: string) {
  const seen = JSON.stringify(prompt);
  const answer = seen.indexOf(`answer to: ${question}`);
  return answer > seen.indexOf(question) && seen.indexOf(next) > answer;
}

const memory = { thread: 'support-thread', resource: 'customer' };

describe.each(ENGINES)('thread admission on one InMemoryStore (%s engine)', engine => {
  // The follow-up of a message stored for the next turn takes the message's row as it gets the thread. When its start
  // then fails, the row must not stay with it.
  it('a message whose follow-up failed to start is answered by the next turn', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    const agent = startMastra(engine, storage, prompts, new Map());
    const { store, admit } = await watchAdmissions(storage);
    let sent: Promise<unknown> | undefined;
    const close = store.closeSignalRun.bind(store);
    vi.spyOn(store, 'closeSignalRun').mockImplementation(async args => {
      sent ??= agent.sendSignal(
        { type: 'user', contents: 'second question' },
        { resourceId: memory.resource, threadId: memory.thread },
      ).accepted;
      await sent;
      return close(args);
    });
    const list = store.listMessages.bind(store);
    let failed = false;
    vi.spyOn(store, 'listMessages').mockImplementation(async args => {
      if (admit.mock.calls.length > 1 && !failed) {
        failed = true;
        throw new Error('could not read the history');
      }
      return list(args);
    });

    await textOf(await agent.stream('first question', { memory }));
    await expect.poll(() => failed, { timeout: 10_000 }).toBe(true);
    expect(admit.mock.calls[1]![0].inputIds).toHaveLength(1);
    await textOf(await agent.stream('third question', { memory }));

    expect(prompts).toHaveLength(2);
    expect(JSON.stringify(prompts[1]).split('second question')).toHaveLength(2);
    expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
    expect(await store.getSignalRun({ threadId: memory.thread })).toBeNull();
  });

  // A moderation or redaction processor takes a message out of the turn it started. The message's stored row must not
  // bring the original back at the turn's first model request.
  it.each(['drops', 'replaces'])('a stored message an input processor %s never reaches the model', async how => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    const processed: string[] = [];
    const filter: InputProcessor = {
      id: 'filter',
      processInput: ({ messages }) => {
        const isSecret = (message: unknown) => JSON.stringify(message).includes('secret question');
        const secret = messages.find(isSecret);
        if (!secret) return messages;
        processed.push(secret.id);
        const kept = messages.filter(message => !isSecret(message));
        if (how === 'drops') return kept;
        const parts = [{ type: 'text' as const, text: 'redacted question' }];
        return [...kept, { ...secret, id: 'redacted', role: 'user' as const, content: { format: 2 as const, parts } }];
      },
    };
    const agent = startMastra(engine, storage, prompts, new Map(), undefined, undefined, undefined, [filter]);
    const { store } = await watchAdmissions(storage);
    const target = { resourceId: memory.resource, threadId: memory.thread };
    let sent: Promise<unknown> | undefined;
    const close = store.closeSignalRun.bind(store);
    vi.spyOn(store, 'closeSignalRun').mockImplementation(async args => {
      sent ??= agent.sendSignal({ type: 'user', contents: 'secret question' }, target).accepted;
      await sent;
      return close(args);
    });

    await textOf(await agent.stream('first question', { memory }));
    await expect.poll(() => processed.length, { timeout: 10_000 }).toBe(1);
    await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    await textOf(await agent.stream('third question', { memory }));

    expect(processed).toHaveLength(1);
    expect(JSON.stringify(prompts)).not.toContain('secret question');
    const asked = prompts.at(-1)!.filter(message => message.role === 'user');
    expect(JSON.stringify(asked).split('redacted question')).toHaveLength(how === 'drops' ? 1 : 2);
    expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
    expect(await store.listMessagesById({ messageIds: processed })).toMatchObject({ messages: [] });
  });

  // A signal sent while a turn waits or prepares joins that turn and is told `deliver`. When the turn never starts, the
  // signal still gets an answer, in a turn of its own.
  it.each(['a queued turn fails to start', 'the caller of a waiting turn aborts'])(
    'a signal that joined is answered when %s',
    async how => {
      const storage = new InMemoryStore();
      const prompts: Prompt[] = [];
      let release!: () => void;
      const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
      const bus = new EventEmitterPubSub();
      const other = startMastra(engine, storage, prompts, holds, bus);
      const agent = startMastra(engine, storage, prompts, holds, bus);
      const { store, admit } = await watchAdmissions(storage);
      const target = { resourceId: memory.resource, threadId: memory.thread };
      const join = () => agent.sendSignal({ type: 'user', contents: 'joined question' }, target).accepted;
      let joined: ReturnType<typeof join> | undefined;

      if (how === 'the caller of a waiting turn aborts') {
        const firstText = textOf(await other.stream('first question', { memory }));
        await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
        const caller = new AbortController();
        const waiting = agent.stream('second question', { memory, abortSignal: caller.signal });
        void waiting.catch(() => {});
        await expect.poll(async () => (await admit.mock.results[1]?.value)?.acquired, { timeout: 10_000 }).toBe(false);
        joined = join();
        caller.abort(new Error('the caller left'));
        await expect(waiting).rejects.toThrow('the caller left');
        release();
        await firstText;
      } else {
        const list = store.listMessages.bind(store);
        const firstText = textOf(await agent.stream('first question', { memory }));
        await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
        agent.queueMessage('second question', target);
        vi.spyOn(store, 'listMessages').mockImplementation(async args => {
          if (joined || admit.mock.calls.length < 2) return list(args);
          joined = join();
          await joined;
          throw new Error('could not read the history');
        });
        release();
        await firstText;
        await expect.poll(() => joined, { timeout: 10_000 }).toBeDefined();
      }

      expect(await joined).toMatchObject({ action: 'deliver' });
      await expect
        .poll(() => prompts.filter(prompt => JSON.stringify(prompt.at(-1)).includes('joined question')).length, {
          timeout: 10_000,
        })
        .toBe(1);
      await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
      expect(prompts.filter(prompt => JSON.stringify(prompt.at(-1)).includes('joined question'))).toHaveLength(1);
      expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
    },
    30_000,
  );

  // Their senders were told `deliver`, and both the turn they joined and the turn started for them fail, as in a short
  // database outage.
  it.each([
    ['a turn that fails to start', 'waits', ['joined question', 'later question']],
    ['a read-only turn that ends unread', 'waits', ['joined question', 'later question']],
    ['a turn that fails to start', 'is cleared by a stop', null],
  ])(
    'a message that joined %s %s when the turn started for it cannot start either',
    async (joinedTurn, _, answered) => {
      const storage = new InMemoryStore();
      const prompts: Prompt[] = [];
      let failModel!: () => void;
      const failing = new Promise<void>((_, reject) => (failModel = () => reject(new Error('model down'))));
      failing.catch(() => {});
      const agent = startMastra(engine, storage, prompts, new Map([['first question', failing]]));
      const { store } = await watchAdmissions(storage);
      const target = { resourceId: memory.resource, threadId: memory.thread };
      const send = (contents: string) => agent.sendSignal({ type: 'user', contents }, target).accepted;

      let isDown = false;
      let failedStarts = 0;
      const list = store.listMessages.bind(store);
      vi.spyOn(store, 'listMessages').mockImplementation(async args => {
        if (!isDown) return list(args);
        failedStarts++;
        if (joinedTurn === 'a turn that fails to start' && failedStarts === 1) {
          expect(await send('joined question')).toMatchObject({ action: 'deliver' });
          expect(await send('later question')).toMatchObject({ action: 'deliver' });
        } else if (!answered) {
          agent.abortThreadStream({ ...target, clearPendingSignals: true });
        }
        throw new Error('database unavailable');
      });

      if (joinedTurn === 'a read-only turn that ends unread') {
        const caller = new AbortController();
        const turn = await agent.stream('first question', {
          memory: { ...memory, options: { readOnly: true } },
          abortSignal: caller.signal,
        });
        const drained = turn.consumeStream();
        await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
        expect(await send('joined question')).toMatchObject({ action: 'deliver' });
        expect(await send('later question')).toMatchObject({ action: 'deliver' });
        isDown = true;
        caller.abort(new Error('the caller left'));
        failModel();
        await drained;
        await expect.poll(() => failedStarts, { timeout: 10_000 }).toBe(1);
      } else {
        isDown = true;
        await expect(agent.stream('failed question', { memory })).rejects.toThrow();
        await expect.poll(() => failedStarts, { timeout: 10_000 }).toBe(2);
      }
      const startsBefore = prompts.length;
      isDown = false;

      await textOf(await agent.stream('next question', { memory }));
      await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
      const asked = prompts.slice(startsBefore).map(prompt => JSON.stringify(prompt).match(/(joined|later) question/g));
      expect(asked).toEqual([answered]);
      expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
    },
    30_000,
  );

  // A closed tab must not leave a subscription and a timer behind for as long as the running turn takes.
  it('a waiting turn whose caller aborts stops listening while the other turn still runs', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const bus = new CountingBus();
    const first = startMastra(engine, storage, prompts, holds);
    const second = startMastra(engine, storage, prompts, holds, bus);
    const { admit } = await watchAdmissions(storage);
    const topic = agentThreadStreamTopicForKey(agentThreadStreamKey(memory.resource, memory.thread));

    const firstText = textOf(await first.stream('first question', { memory }));
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
    const caller = new AbortController();
    const waiting = second.stream('second question', { memory, abortSignal: caller.signal });
    void waiting.catch(() => {});
    await expect.poll(async () => (await admit.mock.results[1]?.value)?.acquired, { timeout: 10_000 }).toBe(false);
    await expect.poll(() => bus.listeners(topic), { timeout: 10_000 }).toBeGreaterThan(1);
    caller.abort(new Error('the caller left'));
    await expect(waiting).rejects.toThrow('the caller left');

    await expect.poll(() => bus.listeners(topic), { timeout: 5_000 }).toBe(0);
    release();
    await firstText;
  }, 30_000);

  // The thread's run is read from the store after its history: a client gone by then must not wait for a slow store.
  it('a client that disconnects while the thread run is read ends its subscription at once', async () => {
    const storage = new InMemoryStore();
    const agent = startMastra(engine, storage, [], new Map());
    const { store } = await watchAdmissions(storage);
    await textOf(await agent.stream('first question', { memory }));
    const client = new AbortController();
    let reading!: () => void;
    const read = new Promise<void>(resolve => (reading = resolve));
    vi.spyOn(store, 'getSignalRun').mockImplementation(() => {
      reading();
      return new Promise(() => {});
    });
    const subscribing = agent.subscribeToThread({
      resourceId: memory.resource,
      threadId: memory.thread,
      withInitialHistory: true,
      abortSignal: client.signal,
    });
    void subscribing.catch(() => {});
    await read;
    const goneAt = Date.now();
    client.abort(new Error('the client left'));
    await expect(subscribing).rejects.toThrow('the client left');
    expect(Date.now() - goneAt).toBeLessThan(1_000);
  }, 30_000);

  // Two approvals with a message, answered while a turn runs, each start a turn after it. The first one fails to start.
  it('queued continuations never touch the thread lease, also after one failed to start', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const bus = new EventEmitterPubSub();
    const leaseCalls = (['acquireLease', 'transferLease', 'renewLease', 'releaseLease'] as const).map(method =>
      vi.spyOn(bus, method),
    );
    const agent = startMastra(engine, storage, prompts, holds, bus);
    const { store, admit } = await watchAdmissions(storage);
    const target = { resourceId: memory.resource, threadId: memory.thread };
    const firstText = textOf(await agent.stream('first question', { memory }));
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
    await agent.sendToolApproval({ ...target, approved: true, messages: 'second question' });
    await agent.sendToolApproval({ ...target, approved: true, messages: 'third question' });
    const list = store.listMessages.bind(store);
    let failed = false;
    vi.spyOn(store, 'listMessages').mockImplementation(async args => {
      if (failed || admit.mock.calls.length < 2) return list(args);
      failed = true;
      throw new Error('could not read the history');
    });
    release();
    await firstText;

    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(2);
    expect(failed).toBe(true);
    expect(JSON.stringify(prompts[1]!.at(-1))).toContain('third question');
    await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    const key = agentThreadStreamKey(memory.resource, memory.thread);
    expect(leaseCalls.flatMap(spy => spy.mock.calls.filter(([leaseKey]) => leaseKey === key))).toEqual([]);
  }, 30_000);

  // The queued message's start asks the memory function which store holds the thread. The next message finds that start
  // already on the thread.
  it('a message sent while a queued message is still asking for the thread is answered in the same turn', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const ownMemory = new MockMemory({ storage, options: { lastMessages: 20 } });
    let open!: () => void;
    const opened = new Promise<void>(resolve => (open = resolve));
    let asked = false;
    let isHeld = false;
    const agentMemory = async () => {
      if (isHeld) {
        asked = true;
        await opened;
      }
      return ownMemory;
    };
    const bus = new EventEmitterPubSub();
    const published = vi.spyOn(bus, 'publish');
    const agent = startMastra(engine, storage, prompts, holds, bus, undefined, agentMemory as never);
    const { store, admit } = await watchAdmissions(storage);
    /** How often followers were told of the third question before a run took it. */
    const timesShown = () =>
      published.mock.calls.filter(([, event]) => {
        const chunk = event.data?.chunk;
        return chunk?.type === 'data-user-message-pending' && JSON.stringify(chunk).includes('third question');
      }).length;
    const target = { resourceId: memory.resource, threadId: memory.thread };
    const firstTurn = await agent.stream('first question', { memory });
    const firstText = textOf(firstTurn);
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
    const queued = await agent.queueMessage('second question', target).accepted;

    isHeld = true;
    release();
    await firstText;
    await expect.poll(() => asked, { timeout: 10_000 }).toBe(true);
    let isAnswered = false;
    const joined = agent.sendSignal({ type: 'user', contents: 'third question' }, target).accepted.finally(() => {
      isAnswered = true;
    });
    // Nothing has stored the message yet, so its sender must not be told that it was delivered.
    await new Promise(resolve => setImmediate(resolve));
    expect(isAnswered).toBe(false);
    expect(timesShown()).toBe(1);
    open();

    expect(await joined).toMatchObject({ action: 'deliver', runId: queued.runId });
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(2);
    await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    expect(admit).toHaveBeenCalledTimes(2);
    expect(prompts).toHaveLength(2);
    const asks = JSON.stringify(prompts[1]).match(/(second|third) question/g);
    expect(asks).toEqual(['second question', 'third question']);
    expect(timesShown()).toBe(1);
    expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
  }, 30_000);

  // The wake asks the agent's memory function whether its run is admitted; when that one call fails, it takes the
  // thread lease, but the run it starts asks again and is admitted.
  it('a woken run that is admitted after its wake took the thread lease gives the lease back', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const bus = new EventEmitterPubSub();
    const acquire = vi.spyOn(bus, 'acquireLease');
    const own = new MockMemory({ storage, options: { lastMessages: 20 } });
    let failed = false;
    const agent = startMastra(engine, storage, prompts, holds, bus, undefined, () => {
      if (failed) return own;
      failed = true;
      throw new Error('could not reach the tenant database');
    });
    const { store } = await watchAdmissions(storage);
    const key = agentThreadStreamKey(memory.resource, memory.thread);

    const sent = agent.sendMessage('first question', { resourceId: memory.resource, threadId: memory.thread });
    const accepted = await sent.accepted;
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
    expect(acquire.mock.calls.filter(([leaseKey]) => leaseKey === key)).toHaveLength(1);
    expect(await store.getSignalRun({ threadId: memory.thread })).toBe((accepted as { runId: string }).runId);
    expect(await bus.getLeaseOwner(key)).toBeUndefined();
    release();
    await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    expect(await bus.getLeaseOwner(key)).toBeUndefined();
  }, 30_000);

  it('a message sent through another Mastra on the same store waits for the turn the thread is answering', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const first = startMastra(engine, storage, prompts, holds);
    const second = startMastra(engine, storage, prompts, holds);

    const firstText = textOf(await first.stream('first question', { memory }));
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);

    // Observed only, to know the second message was refused while the first turn ran.
    const { admit } = await watchAdmissions(storage);
    const secondTurn = second.stream('second question', { memory });
    await expect.poll(async () => (await admit.mock.results[0]?.value)?.acquired, { timeout: 10_000 }).toBe(false);
    expect(prompts).toHaveLength(1);

    release();
    expect(await firstText).toBe('answer to: first question');
    expect(await textOf(await secondTurn)).toBe('answer to: second question');
    expect(prompts).toHaveLength(2);
    expect(seesInOrder(prompts[1]!, 'first question', 'second question')).toBe(true);
  }, 30_000);

  // An in-process bus replays nothing. Here the first turn ends after the second read it as running and before the
  // second listens for its end; the second must still run at once, not at the 15 s recheck of the first one's claim.
  it('a message runs at once when the turn it found running ends before it starts to wait', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const bus = new EventEmitterPubSub();
    const first = startMastra(engine, storage, prompts, holds, bus);
    const second = startMastra(engine, storage, prompts, holds, bus);
    const firstTurn = await first.stream('first question', { memory });
    const firstText = textOf(firstTurn);
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);

    const { store, admit } = await watchAdmissions(storage);
    const workflows = (await storage.getStore('workflows'))!;
    const readClaim = workflows.getRunOwnership.bind(workflows);
    let ended = false;
    vi.spyOn(workflows, 'getRunOwnership').mockImplementation(async args => {
      const claim = await readClaim(args);
      if (args.runId !== firstTurn.runId || ended || !admit.mock.calls.length) return claim;
      ended = true;
      release();
      await firstText;
      await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
      await expect.poll(async () => (await readClaim(args))?.live ?? false, { timeout: 10_000 }).toBe(false);
      return claim;
    });

    const startedAt = Date.now();
    expect(await textOf(await second.stream('second question', { memory }))).toBe('answer to: second question');
    expect(ended).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(seesInOrder(prompts[1]!, 'first question', 'second question')).toBe(true);
  }, 30_000);

  // A turn gives its thread back before its end is announced, however slow the store: the message waiting for it hears
  // the end once and finds the thread free, instead of waiting for the 15 s recheck of the turn's claim.
  it.each(['finishes', 'is stopped'])(
    'a message waiting for a turn that %s runs once it ends',
    async how => {
      const storage = new InMemoryStore();
      const prompts: Prompt[] = [];
      let release!: () => void;
      const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
      const bus = new EventEmitterPubSub();
      const first = startMastra(engine, storage, prompts, holds, bus);
      const second = startMastra(engine, storage, prompts, holds, bus);
      const { store, admit } = await watchAdmissions(storage);
      const close = store.closeSignalRun.bind(store);
      vi.spyOn(store, 'closeSignalRun').mockImplementation(async args => {
        await new Promise(resolve => setTimeout(resolve, 500));
        return close(args);
      });
      const firstText = textOf(await first.stream('first question', { memory }));
      await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
      const secondTurn = second.stream('second question', { memory });
      await expect.poll(async () => (await admit.mock.results[1]?.value)?.acquired, { timeout: 10_000 }).toBe(false);

      const endedAt = Date.now();
      if (how === 'is stopped') {
        await first.__abortThreadStreamAcrossProcesses({ resourceId: memory.resource, threadId: memory.thread });
      }
      release();
      await firstText;
      expect(await textOf(await secondTurn)).toBe('answer to: second question');
      expect(Date.now() - endedAt).toBeLessThan(5_000);
    },
    30_000,
  );

  // #28843: the message must not go to the stopped reply, which closes only after the store answers.
  it.each([
    { method: 'sendMessage', clearPendingSignals: false, stoppedBy: 'its own server' },
    { method: 'sendMessage', clearPendingSignals: true, stoppedBy: 'its own server' },
    { method: 'sendSignal', clearPendingSignals: false, stoppedBy: 'its own server' },
    { method: 'sendSignal', clearPendingSignals: true, stoppedBy: 'its own server' },
    { method: 'sendMessage', clearPendingSignals: false, stoppedBy: 'another server' },
  ] as const)(
    '$method right after a stop of the running reply by $stoppedBy (clears: $clearPendingSignals) is answered once by a new turn',
    async ({ method, clearPendingSignals, stoppedBy }) => {
      const storage = new InMemoryStore();
      const prompts: Prompt[] = [];
      let release!: () => void;
      const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
      const bus = new EventEmitterPubSub();
      const agent = startMastra(engine, storage, prompts, holds, bus);
      const other = startMastra(engine, storage, prompts, holds, bus);
      const { store, admit } = await watchAdmissions(storage);
      const close = store.closeSignalRun.bind(store);
      vi.spyOn(store, 'closeSignalRun').mockImplementation(async args => {
        await new Promise(resolve => setTimeout(resolve, 50));
        return close(args);
      });
      const first = await agent.stream('first question', { memory });
      const firstText = textOf(first);
      await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);

      const target = { resourceId: memory.resource, threadId: memory.thread };
      const stopping = stoppedBy === 'another server' ? other : agent;
      stopping.abortThreadStream({ ...target, clearPendingSignals });
      if (method === 'sendMessage') agent.sendMessage('second question', target);
      else agent.sendSignal({ type: 'user', contents: 'second question' }, target);
      await new Promise(resolve => setTimeout(resolve, 100));
      release();

      expect(await firstText).toBe('');
      await expect.poll(() => savedWith(storage, 'answer to: second question'), { timeout: 10_000 }).toHaveLength(1);
      await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
      expect(prompts.filter(prompt => JSON.stringify(prompt).includes('second question'))).toHaveLength(1);
      expect(new Set(admit.mock.calls.map(([{ fence }]) => fence.runId)).size).toBe(2);
      expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
    },
    30_000,
  );

  // An abort reaches the turn through the bus it runs on: the other Mastra stops it when they share one bus object,
  // and on its own local bus finds nothing to stop and says so, as with the lease.
  it.each([
    ['one shared bus', true],
    ['separate local buses', false],
  ] as const)(
    'an abort from the other Mastra on %s stops the turn: %s',
    async (buses, stops) => {
      const storage = new InMemoryStore();
      const prompts: Prompt[] = [];
      let release!: () => void;
      const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
      const shared = new EventEmitterPubSub();
      const bus = () => (buses === 'one shared bus' ? shared : new EventEmitterPubSub());
      const first = startMastra(engine, storage, prompts, holds, bus());
      const second = startMastra(engine, storage, prompts, holds, bus());

      const output = await first.stream('first question', { memory });
      const types: string[] = [];
      let text = '';
      const done = (async () => {
        for await (const chunk of output.fullStream as AsyncIterable<any>) {
          types.push(chunk.type);
          if (chunk.type === 'text-delta') text += chunk.payload.text;
        }
      })();
      await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);

      expect(
        await second.__abortThreadStreamAcrossProcesses({ resourceId: memory.resource, threadId: memory.thread }),
      ).toBe(stops);
      release();
      await done;
      expect(types.includes('abort')).toBe(stops);
      expect(text).toBe(stops ? '' : 'answer to: first question');
      const memoryStore = (await storage.getStore('memory'))!;
      await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    },
    30_000,
  );

  // One Mastra with its default buses: a message to the thread's running turn joins that turn.
  it.each(['sendSignal', 'sendMessage'] as const)(
    'one Mastra: %s to a thread whose turn is running joins that turn',
    async method => {
      const storage = new InMemoryStore();
      const prompts: Prompt[] = [];
      let release!: () => void;
      const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
      const agent = startMastra(engine, storage, prompts, holds);
      const { store: memoryStore, admit } = await watchAdmissions(storage);

      const firstTurn = await agent.stream('first question', { memory });
      const firstText = textOf(firstTurn);
      await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
      const target = { resourceId: memory.resource, threadId: memory.thread, ifIdle: { behavior: 'wake' as const } };
      const sent =
        method === 'sendSignal'
          ? agent.sendSignal({ type: 'user-message', contents: 'second question' }, target)
          : agent.sendMessage('second question', target);
      expect(await sent.accepted).toMatchObject({ action: 'deliver', runId: firstTurn.runId });
      release();

      // The running turn answers it: no other run was admitted, and one model request of that turn saw it.
      expect(await firstText).toContain('answer to: second question');
      expect(admit).toHaveBeenCalledTimes(1);
      expect(prompts.filter(prompt => JSON.stringify(prompt).includes('second question'))).toHaveLength(1);
      expect(await memoryStore.listPendingSignals({ threadId: memory.thread })).toEqual([]);
      await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    },
    30_000,
  );

  // A bus that reaches other processes means a run elsewhere may hold the thread, which a store kept in this process
  // can't see, so the turns stay on the thread lease. Evented run frames use Mastra's bus, never the agent's own
  // run stream bus, so only the default engine has one to check.
  it.each(engine === 'evented' ? (['Mastra'] as const) : (['Mastra', 'agent run streams'] as const))(
    'Mastra instances with a broker bus on %s are not admitted by the in-memory store',
    async where => {
      const storage = new InMemoryStore();
      const bus = new BrokerBus();
      const prompts: Prompt[] = [];
      let release!: () => void;
      const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
      const start = () =>
        where === 'Mastra'
          ? startMastra(engine, storage, prompts, holds, bus)
          : startMastra(engine, storage, prompts, holds, undefined, bus);
      const first = start();
      const second = start();
      const { admit } = await watchAdmissions(storage);

      const firstText = textOf(await first.stream('first question', { memory }));
      await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
      const secondTurn = second.stream('second question', { memory });
      release();
      expect(await firstText).toBe('answer to: first question');
      expect(await textOf(await secondTurn)).toBe('answer to: second question');
      expect(prompts).toHaveLength(2);
      expect(admit).not.toHaveBeenCalled();
    },
    30_000,
  );

  // The agent's bus decides eligibility for the turns that start after a change. A turn admitted on a local bus that
  // ends after the agent was moved to a broker bus still settles with the store that admitted it, so it doesn't stay
  // the thread's run; the thread answers on both sides of the change.
  it('the thread keeps answering when the agent moves between a local and a broker bus during a turn', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['held question', new Promise<void>(resolve => (release = resolve))]]);
    const agent = startMastra(engine, storage, prompts, holds);
    const local = agent.getPubSub()!;
    const { store: memoryStore, admit } = await watchAdmissions(storage);

    const held = textOf(await agent.stream('held question', { memory }));
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
    expect(admit).toHaveBeenCalledTimes(1);
    agent.__setPubSub(new BrokerBus());
    release();
    expect(await held).toBe('answer to: held question');
    await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();

    expect(await textOf(await agent.stream('broker question', { memory }))).toBe('answer to: broker question');
    expect(admit).toHaveBeenCalledTimes(1);
    agent.__setPubSub(local);
    expect(await textOf(await agent.stream('local question', { memory }))).toBe('answer to: local question');

    expect(prompts).toHaveLength(3);
    expect(seesInOrder(prompts[1]!, 'held question', 'broker question')).toBe(true);
    expect(seesInOrder(prompts[2]!, 'broker question', 'local question')).toBe(true);
    await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
  }, 60_000);

  // The parked turn is the same agent's, so another instance's turn takes the thread over from it, and the approval
  // still runs afterwards, once.
  it('an approval answered after another Mastra took a turn on the thread refunds once and frees the thread', async () => {
    const storage = new InMemoryStore();
    const refunds: string[] = [];
    const first = startRefundMastra(engine, storage, refunds);
    const second = startRefundMastra(engine, storage, refunds);
    const { store: memoryStore } = await watchAdmissions(storage);
    const runId = await parkOnRefund(first, storage);
    expect(await memoryStore.getSignalRun({ threadId: memory.thread })).toBe(runId);

    expect(await textOf(await second.stream('Thanks, anything else?', { memory }))).toBe('noted');
    expect(refunds).toEqual([]);

    const resumed = await first.approveToolCall({ runId, toolCallId: 'call-refund', memory });
    expect(await textOf(resumed)).toBe('refunded');
    expect(refunds).toEqual(['A-1']);
    await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    expect(await memoryStore.listPendingSignals({ threadId: memory.thread })).toEqual([]);
  }, 30_000);

  // A turn parked on an approval was admitted on a local bus. Approved after the agent moved to a broker bus, it still
  // resumes, refunds once, and leaves the thread when it ends.
  it('an approval answered after the agent moved to a broker bus refunds once and frees the thread', async () => {
    const storage = new InMemoryStore();
    const refunds: string[] = [];
    const agent = startRefundMastra(engine, storage, refunds);
    const { store: memoryStore } = await watchAdmissions(storage);
    const runId = await parkOnRefund(agent, storage);
    expect(await memoryStore.getSignalRun({ threadId: memory.thread })).toBe(runId);

    agent.__setPubSub(new BrokerBus());
    const resumed = await agent.approveToolCall({ runId, toolCallId: 'call-refund', memory });
    expect(await textOf(resumed)).toBe('refunded');
    expect(refunds).toEqual(['A-1']);
    await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
  }, 30_000);

  // A stop asks the store who holds the thread before it cancels a parked approval. What the caller does right after the
  // stop must not become its target: here the store answers only once the caller's next turn has the thread.
  describe.each(['abortThreadStream', 'subscription'] as const)('a stop of a parked approval through %s', via => {
    const target = { resourceId: memory.resource, threadId: memory.thread };
    const parkedAndFollowed = async () => {
      const storage = new InMemoryStore();
      const refunds: string[] = [];
      let finishOtherTurns!: () => void;
      const otherTurns = new Promise<void>(resolve => (finishOtherTurns = resolve));
      const agent = startRefundMastra(engine, storage, refunds, { otherTurns });
      const { store, admit } = await watchAdmissions(storage);
      const runId = await parkOnRefund(agent, storage);
      const subscription = await agent.subscribeToThread(target);
      let answer!: () => void;
      const held = new Promise<void>(resolve => (answer = resolve));
      const read = store.getSignalRun.bind(store);
      const holdersSeenByStop: (string | null)[] = [];
      const stop = (options: { clearPendingSignals?: boolean } = {}) => {
        // Only the stop's own read waits.
        vi.spyOn(store, 'getSignalRun').mockImplementationOnce(async args => {
          await held;
          const holder = await read(args);
          holdersSeenByStop.push(holder);
          return holder;
        });
        return via === 'subscription'
          ? subscription.abort(options)
          : agent.abortThreadStream({ ...target, ...options });
      };
      const approvalIsGone = async () => {
        await expect(
          agent.approveToolCall({ runId, toolCallId: 'call-refund', memory }).then(output => textOf(output)),
        ).rejects.toThrow();
        expect(refunds).toEqual([]);
        await expect.poll(() => read({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
        expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
        subscription.unsubscribe();
      };
      /** The stop is done: the parked run is no longer saved. */
      const stopIsDone = async () => {
        const workflows = (await storage.getStore('workflows'))!;
        const parked = { workflowName: DurableStepIds.AGENTIC_LOOP, runId };
        await expect
          .poll(async () => (await workflows.loadWorkflowSnapshot(parked))?.status, { timeout: 10_000 })
          .not.toBe('suspended');
      };
      return {
        agent,
        admit,
        stop,
        answer,
        approvalIsGone,
        stopIsDone,
        holdersSeenByStop,
        finishOtherTurns,
        store,
        runId,
      };
    };

    it('followed at once by a new turn cancels the approval and not that turn', async () => {
      const scenario = await parkedAndFollowed();
      const { agent, admit, stop, answer, approvalIsGone } = scenario;
      const admissions = admit.mock.results.length;
      expect(stop()).toBe(true);
      const starting = agent.stream('Hello', { memory });
      await expect
        .poll(async () => (await admit.mock.results.slice(admissions).at(-1)?.value)?.acquired, { timeout: 10_000 })
        .toBe(true);
      const next = await starting;
      answer();
      // The turn still has the thread when the stop looks, and is not stopped in place of the approval.
      await scenario.stopIsDone();
      expect(scenario.holdersSeenByStop).toEqual([next.runId]);
      scenario.finishOtherTurns();
      expect(await textOf(next)).toBe('noted');
      await approvalIsGone();
    }, 30_000);

    it('followed at once by the approval refunds nothing', async () => {
      const { stop, answer, approvalIsGone } = await parkedAndFollowed();
      expect(stop()).toBe(true);
      // Asked before the store answered the stop, and again once the stop is done.
      const approving = approvalIsGone();
      await new Promise(resolve => setTimeout(resolve, 100));
      answer();
      await approving;
    }, 30_000);

    it('followed at once by a message cancels the approval, and the message is answered', async () => {
      const scenario = await parkedAndFollowed();
      const { agent, store, stop, answer, approvalIsGone } = scenario;
      expect(stop({ clearPendingSignals: true })).toBe(true);
      const sent = agent.sendMessage('Hello', target);
      void sent.accepted.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 100));
      answer();
      await scenario.stopIsDone();
      // The message waits for the approval, so no other turn could have the thread yet.
      expect(scenario.holdersSeenByStop).toEqual([scenario.runId]);
      scenario.finishOtherTurns();
      await expect
        .poll(async () => JSON.stringify((await store.listMessages({ ...target, perPage: false })).messages), {
          timeout: 10_000,
        })
        .toContain('noted');
      await approvalIsGone();
    }, 30_000);
  });

  // The approval is given while the stop still asks who has the thread. The other Mastra took it over meanwhile, which
  // this one has not seen.
  it.each(['another run', 'the parked run'])(
    'an approval given while a stop finds out that it is for %s waits for that answer',
    async stopped => {
      const storage = new InMemoryStore();
      const refunds: string[] = [];
      const pubsub = new EventEmitterPubSub();
      let finishOtherTurn!: () => void;
      const otherTurns = new Promise<void>(resolve => (finishOtherTurn = resolve));
      const agent = startRefundMastra(engine, storage, refunds, { pubsub });
      const { store, admit } = await watchAdmissions(storage);
      const runId = await parkOnRefund(agent, storage);
      const workflows = (await storage.getStore('workflows'))!;
      const isSaved = async () =>
        (await workflows.loadWorkflowSnapshot({ workflowName: DurableStepIds.AGENTIC_LOOP, runId })) !== null;

      let otherTypes: Promise<string[]> | undefined;
      if (stopped === 'another run') {
        const other = startRefundMastra(engine, storage, refunds, { otherTurns, pubsub });
        const admissions = admit.mock.results.length;
        const output = await other.stream('Hello', { memory });
        expect((await admit.mock.results.slice(admissions).at(-1)?.value)?.acquired).toBe(true);
        otherTypes = (async () => {
          const types: string[] = [];
          for await (const chunk of output.fullStream as AsyncIterable<any>) types.push(chunk.type);
          return types;
        })();
      }

      let answer!: () => void;
      const held = new Promise<void>(resolve => (answer = resolve));
      const read = store.getSignalRun.bind(store);
      vi.spyOn(store, 'getSignalRun').mockImplementationOnce(async args => {
        await held;
        return read(args);
      });
      expect(agent.abortThreadStream({ resourceId: memory.resource, threadId: memory.thread })).toBe(true);
      const approving = agent.approveToolCall({ runId, toolCallId: 'call-refund', memory }).then(textOf);
      void approving.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(await isSaved()).toBe(true);
      answer();

      if (otherTypes) {
        await new Promise(resolve => setTimeout(resolve, 100));
        finishOtherTurn();
        expect(await otherTypes).toContain('abort');
        expect(await approving).toBe('refunded');
        expect(refunds).toEqual(['A-1']);
      } else {
        await expect(approving).rejects.toMatchObject({ id: 'AGENT_RESUME_ABORTED_RUN' });
        await expect.poll(isSaved, { timeout: 10_000 }).toBe(false);
        expect(refunds).toEqual([]);
      }
      await expect.poll(() => read({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
    },
    30_000,
  );

  // Without an answer from the store, another server's reply may have the thread, so the approval must stay.
  it.each(['the abort route', 'abortThreadStream', 'subscription'])(
    'a stop through %s that cannot read who holds the thread fails and leaves the approval answerable',
    async via => {
      const storage = new InMemoryStore();
      const refunds: string[] = [];
      const agent = startRefundMastra(engine, storage, refunds);
      const { store } = await watchAdmissions(storage);
      const runId = await parkOnRefund(agent, storage);
      const target = { resourceId: memory.resource, threadId: memory.thread };
      const subscription = await agent.subscribeToThread(target);
      const warn = vi.spyOn(agent.getMastraInstance()!.getLogger()!, 'warn');
      const read = vi.spyOn(store, 'getSignalRun').mockRejectedValueOnce(new Error('storage unavailable'));

      if (via === 'the abort route') {
        await expect(agent.__abortThreadStreamAcrossProcesses(target)).rejects.toThrow('storage unavailable');
      } else {
        expect(via === 'subscription' ? subscription.abort() : agent.abortThreadStream(target)).toBe(true);
        await expect.poll(() => JSON.stringify(warn.mock.calls)).toContain('storage unavailable');
      }
      expect(read).toHaveBeenCalled();
      subscription.unsubscribe();
      warn.mockRestore();

      const resumed = await agent.approveToolCall({ runId, toolCallId: 'call-refund', memory });
      expect(await textOf(resumed)).toBe('refunded');
      expect(refunds).toEqual(['A-1']);
    },
    30_000,
  );

  // A run parked long enough loses its registry entry here, and the approval rebuilds it from the stored run.
  it('an approval whose run lost its registry entry refunds once and frees the thread', async () => {
    const storage = new InMemoryStore();
    const refunds: string[] = [];
    const agent = startRefundMastra(engine, storage, refunds);
    const { store: memoryStore } = await watchAdmissions(storage);
    const runId = await parkOnRefund(agent, storage);

    globalRunRegistry.delete(runId);
    const resumed = await agent.approveToolCall({ runId, toolCallId: 'call-refund', memory });
    expect(await textOf(resumed)).toBe('refunded');
    expect(refunds).toEqual(['A-1']);
    await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
  }, 30_000);

  // Both at once: the resume is no longer admitted, but the run stores its signals, so its ending frees the thread.
  it('an approval whose run lost its registry entry after the agent moved to a broker bus refunds once and frees the thread', async () => {
    const storage = new InMemoryStore();
    const refunds: string[] = [];
    const agent = startRefundMastra(engine, storage, refunds);
    const { store: memoryStore } = await watchAdmissions(storage);
    const runId = await parkOnRefund(agent, storage);

    agent.__setPubSub(new BrokerBus());
    globalRunRegistry.delete(runId);
    const resumed = await agent.approveToolCall({ runId, toolCallId: 'call-refund', memory });
    expect(await textOf(resumed)).toBe('refunded');
    expect(refunds).toEqual(['A-1']);
    await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
  }, 30_000);

  // A run shows its prompt before it gives up its claim, so the turn sent then is refused first. The claim is held here
  // until that refusal; the turn must then run at once, not at the 15 s recheck.
  it('a turn sent as the approval prompt arrives runs once, and an approval given meanwhile runs once after it', async () => {
    const refunds: string[] = [];
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const { support, storage, calls } = startTwoAgents(
      engine,
      async asked => {
        if (asked === 'Anything else?') await held;
        return replyToRefund(asked);
      },
      { refund: refundTool(refunds) },
    );
    const { admit } = await watchAdmissions(storage);
    const workflows = (await storage.getStore('workflows'))!;
    const releaseClaim = workflows.releaseRunOwnership.bind(workflows);
    let finishParking!: () => void;
    const parked = new Promise<void>(resolve => (finishParking = resolve));
    vi.spyOn(workflows, 'releaseRunOwnership').mockImplementationOnce(async claim => {
      await parked;
      return releaseClaim(claim);
    });

    const asking = await support.stream('Refund order A-1', { memory });
    await untilApprovalPrompt(asking);
    const next = support.stream('Anything else?', { memory }).then(textOf);
    await expect.poll(async () => (await admit.mock.results.at(-1)?.value)?.acquired, { timeout: 10_000 }).toBe(false);
    finishParking();
    await expect.poll(() => calls.at(-1), { timeout: 5_000 }).toBe('support asked: Anything else?');
    const approved = support.approveToolCall({ runId: asking.runId!, toolCallId: 'call-refund', memory }).then(textOf);
    await expect.poll(async () => (await admit.mock.results.at(-1)?.value)?.acquired, { timeout: 10_000 }).toBe(false);
    release();

    expect(await next).toBe('noted');
    expect(await approved).toBe('refunded');
    expect(refunds).toEqual(['A-1']);
    expect(calls).toEqual([
      'support asked: Refund order A-1',
      'support done: Refund order A-1',
      'support asked: Anything else?',
      'support done: Anything else?',
      'support asked: tool result',
      'support done: tool result',
    ]);
  }, 30_000);

  it("another agent's turn runs at once while an approval is pending, and the approval refunds once after it", async () => {
    const refunds: string[] = [];
    const { support, billing, storage, calls } = startTwoAgents(engine, async asked => replyToRefund(asked), {
      refund: refundTool(refunds),
    });
    const { store } = await watchAdmissions(storage);
    const runId = await parkOnRefund(support, storage);

    const invoice = billing.stream('Send me the invoice', { memory }).then(textOf);
    await expect.poll(() => calls.at(-1), { timeout: 5_000 }).toBe('billing done: Send me the invoice');
    expect(await invoice).toBe('noted');
    expect(refunds).toEqual([]);

    const approved = await support.approveToolCall({ runId, toolCallId: 'call-refund', memory });
    expect(await textOf(approved)).toBe('refunded');
    expect(refunds).toEqual(['A-1']);
    await expect.poll(() => store.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
  }, 30_000);

  // Asking for approval ends no run, so without a wake-up the waiting turn would sit until the 15 s recheck.
  it.each(['support', 'billing'] as const)(
    'a turn of the %s agent that waits for the thread runs as soon as the turn before it asks for approval',
    async waitingAgent => {
      const refunds: string[] = [];
      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      const agents = startTwoAgents(
        engine,
        async asked => {
          if (asked.includes('Refund')) await held;
          return replyToRefund(asked);
        },
        { refund: refundTool(refunds) },
      );
      const asking = await agents.support.stream('Refund order A-1', { memory });
      await expect.poll(() => agents.calls.length, { timeout: 10_000 }).toBe(1);
      const waiting = agents[waitingAgent].stream('Anything else?', { memory }).then(textOf);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(agents.calls).toEqual(['support asked: Refund order A-1']);

      release();
      await untilApprovalPrompt(asking);
      await expect.poll(() => agents.calls.at(-1), { timeout: 5_000 }).toBe(`${waitingAgent} done: Anything else?`);
      expect(await waiting).toBe('noted');
      expect(refunds).toEqual([]);

      const approved = await agents.support.approveToolCall({
        runId: asking.runId!,
        toolCallId: 'call-refund',
        memory,
      });
      expect(await textOf(approved)).toBe('refunded');
      expect(refunds).toEqual(['A-1']);
    },
    30_000,
  );

  it('a message queued during a turn is answered once after it, and its prompt has that reply', async () => {
    const storage = new InMemoryStore();
    const prompts: Prompt[] = [];
    let release!: () => void;
    const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
    const agent = startMastra(engine, storage, prompts, holds);
    const { store } = await watchAdmissions(storage);

    const firstText = textOf(await agent.stream('first question', { memory }));
    await expect.poll(() => prompts.length, { timeout: 10_000 }).toBe(1);
    await agent.queueMessage('second question', { resourceId: memory.resource, threadId: memory.thread }).accepted;
    release();
    expect(await firstText).toBe('answer to: first question');

    await expect.poll(() => savedWith(storage, 'answer to: second question'), { timeout: 10_000 }).toHaveLength(1);
    expect(seesInOrder(prompts[1]!, 'first question', 'second question')).toBe(true);
    // By the end of a later turn, a second answer would have been asked for too.
    await textOf(await agent.stream('third question', { memory }));
    expect(prompts).toHaveLength(3);
    expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
  }, 30_000);

  it('a message queued during a read-only turn is answered once after it', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const { support, storage, calls } = startTwoAgents(engine, async asked => {
      if (asked === 'Summarize this') await held;
      return `answer to: ${asked}`;
    });

    const readOnly = { ...memory, options: { readOnly: true } };
    const summary = textOf(await support.stream('Summarize this', { memory: readOnly }));
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    await support.queueMessage('And then?', { resourceId: memory.resource, threadId: memory.thread }).accepted;
    release();
    expect(await summary).toBe('answer to: Summarize this');

    await expect.poll(() => calls.at(-1), { timeout: 10_000 }).toBe('support done: And then?');
    // By the end of a later turn, a second answer would have been asked for too.
    await textOf(await support.stream('Thanks', { memory }));
    expect(calls).toEqual([
      'support asked: Summarize this',
      'support done: Summarize this',
      'support asked: And then?',
      'support done: And then?',
      'support asked: Thanks',
      'support done: Thanks',
    ]);
  }, 30_000);

  it('a read-only turn that a tool starts on the thread of its own turn is answered inside that turn', async () => {
    const summarize = createTool({
      id: 'summarize',
      description: 'Summarize the conversation.',
      inputSchema: z.object({}),
      execute: async () => {
        const readOnly = { ...memory, options: { readOnly: true } };
        return { summary: await textOf(await support.stream('Summarize this', { memory: readOnly })) };
      },
    });
    const { support, calls } = startTwoAgents(
      engine,
      async (asked, { prompt }) => {
        if (asked === 'Summarize this') return 'a short summary';
        if (asked === 'tool result') return `summary: ${JSON.stringify(prompt.at(-1)).includes('a short summary')}`;
        return { toolCallId: 'call-summarize', toolName: 'summarize', input: {} };
      },
      { summarize },
    );

    expect(await textOf(await support.stream('What did we say?', { memory }))).toBe('summary: true');
    expect(calls.filter(call => call.includes('asked'))).toEqual([
      'support asked: What did we say?',
      'support asked: Summarize this',
      'support asked: tool result',
    ]);
  }, 30_000);

  // Shutdown refuses more tool calls to a run whose tool ignores its abort. Without 'auto', the default engine saves
  // nothing to recover from.
  describe.skipIf(engine === 'default').each(['recovered', 'sent again under its run id'])(
    'a run stopped by a shutdown, %s in the same process',
    how => {
      async function restartDuringLookup(whileRegistering?: (runId: string) => Promise<void>) {
        const storage = new InMemoryStore();
        const calls: string[] = [];
        let returnOldLookup!: () => void;
        const oldLookup = new Promise<void>(resolve => (returnOldLookup = resolve));
        const startApp = (app: string, lookupDone?: Promise<void>, pubsub?: PubSub) => {
          const tool = (id: string, done?: Promise<void>) =>
            createTool({
              id,
              description: id,
              inputSchema: z.object({}),
              execute: async () => {
                calls.push(`${app} ${id}`);
                await done;
                return 'ok';
              },
            });
          const agent = new Agent({
            id: 'support',
            name: 'support',
            instructions: 'Help the customer.',
            model: modelReplying(async ({ prompt }) => {
              const toolName = ['lookup', 'refund'][prompt.filter(message => message.role === 'tool').length];
              return toolName ? { toolCallId: `call-${toolName}`, toolName, input: {} } : 'refunded';
            }),
            tools: { lookup: tool('lookup', lookupDone), refund: tool('refund') },
            memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
            durable: { executionEngine: executionEngineOf(engine) },
          });
          const mastra = new Mastra({
            logger: false,
            agents: { support: agent },
            storage,
            ...(pubsub ? { pubsub } : {}),
            ...recoveryOf(engine),
          });
          instances.push(mastra);
          return { mastra, agent: mastra.getAgent('support') };
        };

        const memory = { thread: 'thread-1', resource: 'user-1' };
        const first = startApp('first', oldLookup);
        const stopped = await first.agent.stream('Refund me', { memory });
        const { runId } = stopped;
        void stopped.consumeStream().catch(() => {});
        await vi.waitFor(() => expect(calls).toEqual(['first lookup']));
        await first.mastra.shutdown({ drainTimeout: 0 });

        const bus = new EventEmitterPubSub();
        const publish = bus.publish.bind(bus);
        bus.publish = async (topic, event, options) => {
          if (event.data?.type === 'run-registered') await whileRegistering?.(runId);
          return publish(topic, event, options);
        };
        const second = startApp('second', undefined, bus);
        const output =
          how === 'recovered'
            ? (await second.agent.recover(runId)).output
            : await second.agent.stream('Refund me', { memory, runId });
        return { calls, runId, output, returnOldLookup };
      }

      it('can call its tools once it is registered', async () => {
        let refusedBefore = false;
        const { calls, output, returnOldLookup } = await restartDuringLookup(async runId => {
          await expect(verifyRunLease(runId)).rejects.toThrow('lost its lease');
          refusedBefore = true;
        });
        expect(await output.text).toBe('refunded');
        expect(refusedBefore).toBe(true);
        expect(calls).toEqual(['first lookup', 'second lookup', 'second refund']);

        // The stopped execution still calls nothing once its tool returns.
        returnOldLookup();
        await new Promise(resolve => setTimeout(resolve, 100));
        expect(calls).toHaveLength(3);
      });

      it('calls no tool when another shutdown stops it while it registers', async () => {
        // What a shutdown sets for a run whose tool doesn't stop.
        const refuse = async () => {
          throw new Error('stopped again');
        };
        const { calls, runId, output, returnOldLookup } = await restartDuringLookup(async id =>
          setRunLeaseFence(id, refuse),
        );
        await output.consumeStream();
        expect(calls).toEqual(['first lookup']);

        clearRunLeaseFence(runId, refuse);
        returnOldLookup();
      });
    },
  );

  it('stopping the thread stops the running reply and not the turn waiting behind it', async () => {
    const aborted: Record<string, boolean | undefined> = {};
    const { support, calls } = startTwoAgents(engine, async (asked, { abortSignal }) => {
      if (asked === 'Tell me a long story') {
        await new Promise<void>(resolve => abortSignal!.addEventListener('abort', () => resolve(), { once: true }));
      }
      aborted[asked] = abortSignal?.aborted;
      return `answer to: ${asked}`;
    });

    const story = textOf(await support.stream('Tell me a long story', { memory }));
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    const waiting = support.stream('What time is it?', { memory }).then(textOf);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(support.abortThreadStream({ resourceId: memory.resource, threadId: memory.thread })).toBe(true);

    expect(await story).toBe('');
    expect(await waiting).toBe('answer to: What time is it?');
    expect(aborted).toEqual({ 'Tell me a long story': true, 'What time is it?': false });
  }, 30_000);

  it("a message for another agent, to be saved only, is saved once and never shown to this agent's running turn", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const prompts: Prompt[] = [];
    const { support, billing, storage, calls } = startTwoAgents(engine, async (asked, { prompt }) => {
      prompts.push(prompt);
      await held;
      return `answer to: ${asked}`;
    });
    const { store } = await watchAdmissions(storage);

    const turn = textOf(await support.stream('Hello', { memory }));
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    const sent = billing.sendSignal(
      { type: 'user-message', contents: 'The invoice is paid' },
      { resourceId: memory.resource, threadId: memory.thread, ifIdle: { behavior: 'persist' } },
    );
    expect(await sent.accepted).toMatchObject({ action: 'persist' });
    await sent.persisted;
    release();

    expect(await turn).toBe('answer to: Hello');
    expect(calls).toEqual(['support asked: Hello', 'support done: Hello']);
    expect(JSON.stringify(prompts)).not.toContain('The invoice is paid');
    expect(await savedWith(storage, 'The invoice is paid')).toHaveLength(1);
    expect(await store.listPendingSignals({ threadId: memory.thread })).toEqual([]);
  }, 30_000);

  // With `autoResumeSuspendedTools`, the next message on the thread is the answer to the tool's question.
  it.each(['sendMessage', 'queueMessage'] as const)(
    'a tool that asked the user a question gets the answer once from the next message (%s)',
    async method => {
      const booked: string[] = [];
      const book = createTool({
        id: 'book',
        description: 'Book a table.',
        inputSchema: z.object({}),
        suspendSchema: z.object({ question: z.string() }),
        resumeSchema: z.object({ city: z.string() }),
        execute: async (_input, context) => {
          const answer = context?.agent?.resumeData as { city: string } | undefined;
          if (!answer) return context?.agent?.suspend({ question: 'In which city?' });
          booked.push(answer.city);
          return { booked: answer.city };
        },
      });
      const { support, storage, calls } = startTwoAgents(
        engine,
        async asked => {
          if (asked === 'Book a table') return { toolCallId: 'call-ask', toolName: 'book', input: {} };
          if (asked === 'tool result') return 'Your table is booked';
          if (asked !== 'Paris') return 'noted';
          const input = { suspendedToolCallId: 'call-ask', resumeData: { city: 'Paris' } };
          return { toolCallId: 'call-answer', toolName: 'book', input };
        },
        { book },
      );
      const asking = await support.stream('Book a table', { memory, autoResumeSuspendedTools: true });
      void textOf(asking).catch(() => {});
      await untilSuspended(asking.runId!, storage);

      await support[method]('Paris', {
        resourceId: memory.resource,
        threadId: memory.thread,
        ifIdle: { streamOptions: { autoResumeSuspendedTools: true } },
      }).accepted;
      await expect.poll(() => savedWith(storage, 'Your table is booked'), { timeout: 10_000 }).toHaveLength(1);
      // By the end of a later turn, a second answer would have been asked for too.
      await textOf(await support.stream('Thanks', { memory }));

      expect(booked).toEqual(['Paris']);
      expect(calls.filter(call => call.includes('asked'))).toEqual([
        'support asked: Book a table',
        'support asked: Paris',
        'support asked: tool result',
        'support asked: Thanks',
      ]);
      expect(await savedWith(storage, 'Your table is booked')).toHaveLength(1);
    },
    30_000,
  );
});

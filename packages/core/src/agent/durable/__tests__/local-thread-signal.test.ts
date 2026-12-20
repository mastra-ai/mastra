/**
 * A message sent with `sendSignal` (`ifIdle: wake`) through one Mastra while another Mastra on the same
 * InMemoryStore answers the thread (COR-1713). The in-memory store admits both instances' runs to the thread, so
 * turns stay one at a time: each message is handled once, and no stored signal row is left behind.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSub } from '../../../events/pubsub';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage/mock';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '../../../test-utils/llm-mock';
import { Agent } from '../../agent';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
type Prompt = Array<{ role: string; content: unknown }>;
type Engine = 'default' | 'evented';

const instances: Mastra[] = [];
afterEach(async () => {
  for (const mastra of instances.splice(0)) await mastra.shutdown().catch(() => {});
});

/**
 * Answers each model request with "answer to: <question>" for the last question it sees; a question in `holds`
 * waits for its promise first. Records each request's prompt and whether another request was in flight.
 */
function makeModel(
  calls: { prompts: Prompt[]; inFlight: number; overlapped: boolean },
  holds: Map<string, Promise<void>>,
) {
  return new MastraLanguageModelV2Mock({
    doStream: async ({ prompt }: { prompt: Prompt }) => {
      calls.prompts.push(prompt);
      if (++calls.inFlight > 1) calls.overlapped = true;
      try {
        const users = prompt.filter(m => m.role === 'user');
        const last = JSON.stringify(users[users.length - 1]?.content ?? '');
        const text = last.match(/[a-z]+ question/)?.[0] ?? 'unknown';
        await holds.get(text);
        return {
          rawCall: { rawPrompt: null, rawSettings: {} },
          warnings: [],
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: `answer to: ${text}` },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ],
          }),
        };
      } finally {
        calls.inFlight--;
      }
    },
  } as never);
}

function startMastra(
  engine: Engine,
  storage: InMemoryStore,
  calls: { prompts: Prompt[]; inFlight: number; overlapped: boolean },
  holds: Map<string, Promise<void>>,
  pubsub: PubSub,
) {
  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'Help the customer.',
    model: makeModel(calls, holds),
    memory: new MockMemory({ storage, options: { lastMessages: 20 } }),
    durable: { executionEngine: engine },
  });
  const mastra = new Mastra({ logger: false, agents: { support: agent }, storage, pubsub });
  instances.push(mastra);
  return mastra.getAgent('support');
}

async function textOf(output: { fullStream: AsyncIterable<any> }) {
  let text = '';
  for await (const chunk of output.fullStream) if (chunk.type === 'text-delta') text += chunk.payload.text;
  return text;
}

const memory = { thread: 'support-thread', resource: 'customer' };

/** The thread's saved messages, as `role: text`. */
async function threadHistory(storage: InMemoryStore) {
  const store = await storage.getStore('memory');
  const { messages } = await store!.listMessages({ threadId: memory.thread, perPage: false });
  return messages.map(m => `${m.role}: ${JSON.stringify(m.content)}`);
}

/**
 * The first Mastra answers "first question", held until released. The second sends "second question" with
 * `sendSignal` and `ifIdle: wake`, on its own bus or on the bus the first uses.
 */
async function sendWhileAnswering(engine: Engine, buses: 'separate buses' | 'one bus') {
  const storage = new InMemoryStore();
  const calls = { prompts: [] as Prompt[], inFlight: 0, overlapped: false };
  let release!: () => void;
  const holds = new Map([['first question', new Promise<void>(resolve => (release = resolve))]]);
  const shared = new EventEmitterPubSub();
  const bus = () => (buses === 'one bus' ? shared : new EventEmitterPubSub());
  const first = startMastra(engine, storage, calls, holds, bus());
  const second = startMastra(engine, storage, calls, holds, bus());

  const firstTurn = await first.stream('first question', { memory });
  const firstText = textOf(firstTurn);
  await expect.poll(() => calls.prompts.length, { timeout: 10_000 }).toBe(1);

  const sent = second.sendSignal(
    { type: 'user-message', contents: 'second question' },
    { resourceId: memory.resource, threadId: memory.thread, ifIdle: { behavior: 'wake' } },
  );
  const accepted = sent.accepted.then(
    answer => ({ answer }),
    error => ({ error: error as Error }),
  );
  // Let the send act while the first turn is held, then let the first turn end.
  await new Promise(resolve => setTimeout(resolve, 500));
  const promptsWhileHeld = calls.prompts.length;
  release();
  const firstAnswer = await firstText;
  const outcome = await accepted;
  if ('error' in outcome) throw outcome.error;
  return { storage, calls, accepted: outcome.answer, firstRunId: firstTurn.runId, firstAnswer, promptsWhileHeld };
}

/**
 * The second message was saved once and answered once, in a turn after the first, no two model requests
 * overlapped, and no row is left.
 */
async function expectHandledOnce({ storage, calls }: Awaited<ReturnType<typeof sendWhileAnswering>>) {
  const saved = async () =>
    (await threadHistory(storage)).filter(m => /^(user|signal):/.test(m) && m.includes('second question'));
  await expect.poll(async () => (await saved()).length, { timeout: 30_000 }).toBe(1);
  await expect
    .poll(
      async () =>
        (await threadHistory(storage)).filter(
          m => m.startsWith('assistant') && m.includes('answer to: second question'),
        ).length,
      { timeout: 30_000 },
    )
    .toBe(1);
  const seenBy = calls.prompts.filter(prompt => JSON.stringify(prompt).includes('second question'));
  expect(seenBy).toHaveLength(1);
  // A turn that started after the first one ended: it sees the first question, then its answer, then the message.
  const seen = JSON.stringify(seenBy[0]);
  expect(seen.indexOf('answer to: first question')).toBeGreaterThan(seen.indexOf('first question'));
  expect(seen.indexOf('second question')).toBeGreaterThan(seen.indexOf('answer to: first question'));
  expect(calls.overlapped).toBe(false);
  const memoryStore = (await storage.getStore('memory'))!;
  expect(await memoryStore.listPendingSignals({ threadId: memory.thread })).toEqual([]);
  await expect.poll(() => memoryStore.getSignalRun({ threadId: memory.thread }), { timeout: 10_000 }).toBeNull();
  expect(await saved()).toHaveLength(1);
}

describe.each<Engine>(['default', 'evented'])('sendSignal across Mastras on one InMemoryStore (%s engine)', engine => {
  // The woken run waits for the answering run to end and answers the message as the next turn.
  it('a message sent through a Mastra on its own bus runs as the next turn, once', async () => {
    const result = await sendWhileAnswering(engine, 'separate buses');
    expect(result.promptsWhileHeld).toBe(1);
    expect(result.firstAnswer).toBe('answer to: first question');
    expect(result.accepted.runId).not.toBe(result.firstRunId);
    await expectHandledOnce(result);
  }, 60_000);

  // One bus is one thread runtime, which wakes a run for the message once the answering run ended.
  it('a message sent through a Mastra on the same bus runs as the next turn, once', async () => {
    const result = await sendWhileAnswering(engine, 'one bus');
    expect(result.promptsWhileHeld).toBe(1);
    expect(result.firstAnswer).toBe('answer to: first question');
    expect(result.accepted).toMatchObject({ action: 'wake' });
    expect(result.accepted.runId).not.toBe(result.firstRunId);
    await expectHandledOnce(result);
  }, 60_000);
});

describe('the setup warning for signals of an evented run', () => {
  class BrokerBus extends EventEmitterPubSub {
    override get deliversAcrossProcesses() {
      return true;
    }
  }

  // In-memory admission needs buses that stay in the process, and the warning is only for a bus that reaches other
  // processes, so an admitted in-memory run never logs it.
  it.each([
    ['an admitted run on the default bus', () => new EventEmitterPubSub(), false],
    ['a run on a bus that reaches other processes, which takes the thread lease', () => new BrokerBus(), true],
  ] as const)(
    '%s warns: %s',
    async (_name, bus, warns) => {
      const storage = new InMemoryStore();
      const calls = { prompts: [] as Prompt[], inFlight: 0, overlapped: false };
      const agent = startMastra('evented', storage, calls, new Map(), bus());
      const warn = vi.spyOn(agent.getMastraInstance()!.getLogger(), 'warn');
      expect(await textOf(await agent.stream('first question', { memory }))).toBe('answer to: first question');
      const unshared = warn.mock.calls.filter(([message]) =>
        String(message).includes('keeps pending signals in this process only'),
      );
      expect(unshared).toHaveLength(warns ? 1 : 0);
    },
    30_000,
  );
});

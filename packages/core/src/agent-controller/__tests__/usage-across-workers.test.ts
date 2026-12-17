/**
 * COR-1727: a durable run's later steps can run on a process that did not start it. The controller
 * keeps the thread's token total with run hooks, which fire in whichever process runs a step, so the
 * total counts every step once, wherever it ran, even when the process that started the run is gone.
 *
 * Two controller hosts share one storage and one pubsub. A starts the run and reads its stream; to
 * hand the rest of the run to B, A stops its workers while its first model step is still running.
 * Workflow events cross the pubsub as JSON, as they do between processes.
 */
import type { LanguageModelV2, LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { Agent } from '../../agent';
import type { RunStepFinishEvent } from '../../agent';
import { EventEmitterPubSub } from '../../events';
import type { PubSub } from '../../events';
import type { EventCallback } from '../../events/types';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';

const STEP_USAGE = [
  { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
  { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
];

type Gate = { entered?: () => void; hold?: Promise<void> };

/** The first step calls `note`; the second answers. Each step can be held open by its gate. */
function model(gates: Gate[] = []) {
  let call = 0;
  const llm = new MockLanguageModelV2({
    doStream: async () => {
      call++;
      const usage = STEP_USAGE[call - 1]!;
      const parts: LanguageModelV2StreamPart[] =
        call === 1
          ? [
              { type: 'tool-call', toolCallId: 'call-1', toolName: 'note', input: JSON.stringify({ text: 'hi' }) },
              { type: 'finish', finishReason: 'tool-calls', usage },
            ]
          : [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'Done.' },
              { type: 'text-end', id: 't' },
              { type: 'finish', finishReason: 'stop', usage },
            ];
      const gate = gates[call - 1];
      gate?.entered?.();
      await gate?.hold;
      return {
        stream: convertArrayToReadableStream<LanguageModelV2StreamPart>([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `r-${call}`, modelId: 'mock', timestamp: new Date(0) },
          ...parts,
        ]),
        rawCall: { rawPrompt: null, rawSettings: {} },
      };
    },
  });
  return llm as unknown as LanguageModelV2;
}

class JsonPubSub extends EventEmitterPubSub {
  override publish(...[topic, event, options]: Parameters<EventEmitterPubSub['publish']>) {
    return super.publish(topic, topic === 'workflows' ? JSON.parse(JSON.stringify(event)) : event, options);
  }
}

/** A process's connection to the shared pubsub. `drop()` takes the process off it, as when it dies. */
function connection(bus: PubSub) {
  let dropped = false;
  const subscriptions: Array<{ topic: string; cb: EventCallback; listener: EventCallback }> = [];
  const pubsub = new Proxy(bus, {
    get(target, prop) {
      if (prop === 'publish') {
        return (...args: Parameters<PubSub['publish']>) => (dropped ? Promise.resolve() : target.publish(...args));
      }
      if (prop === 'subscribe') {
        return (topic: string, cb: EventCallback, options?: Parameters<PubSub['subscribe']>[2]) => {
          if (dropped) return Promise.resolve();
          const listener: EventCallback = (...args) => cb(...args);
          subscriptions.push({ topic, cb, listener });
          return target.subscribe(topic, listener, options);
        };
      }
      if (prop === 'unsubscribe') {
        return async (topic: string, cb: EventCallback) => {
          const index = subscriptions.findIndex(entry => entry.topic === topic && entry.cb === cb);
          if (index === -1) return target.unsubscribe(topic, cb);
          const [entry] = subscriptions.splice(index, 1);
          return target.unsubscribe(topic, entry!.listener);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    pubsub,
    drop: async () => {
      dropped = true;
      for (const { topic, listener } of subscriptions.splice(0)) await bus.unsubscribe(topic, listener);
    },
  };
}

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});

function hosts(gates: Gate[] = []) {
  const storage = new InMemoryStore();
  const bus = new JsonPubSub();
  const llm = model(gates);
  const host = (pubsub: PubSub) => {
    const agent = new Agent({
      id: 'usage-agent',
      name: 'Usage agent',
      instructions: 'Take a note.',
      model: llm,
      memory: new MockMemory({ storage }),
      tools: {
        note: createTool({
          id: 'note',
          description: 'Take a note',
          inputSchema: z.object({ text: z.string() }),
          execute: async ({ text }) => ({ noted: text }),
        }),
      },
      durable: { executionEngine: 'evented' },
    });
    const controller = new AgentController({
      id: 'usage-controller',
      workspace: createMockWorkspace(),
      initialState: { yolo: true } as any,
      modes: [{ id: 'build', name: 'Build', default: true, agent }],
    });
    const mastra = new Mastra({
      agents: { 'usage-agent': agent },
      agentControllers: { controller },
      storage,
      pubsub,
      logger: false,
    });
    cleanup.push(() => mastra.shutdown());
    return { agent, controller, mastra };
  };
  const toA = connection(bus);
  const a = { ...host(toA.pubsub), drop: toA.drop };
  const b = host(bus);
  const threadTokens = async (threadId: string) =>
    (await (await storage.getStore('memory'))!.getThreadById({ threadId }))?.metadata?.tokenUsage;
  return { bus, a, b, threadTokens };
}

const EXPECTED = { promptTokens: 8, completionTokens: 3, totalTokens: 11 };

it("counts every step of a durable run in the thread's token total after the process that started it is gone", async () => {
  let entered!: () => void;
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  const modelStarted = new Promise<void>(resolve => (entered = resolve));
  const { bus, a, b, threadTokens } = hosts([
    { entered, hold: new Promise<void>(resolve => (releaseFirst = resolve)) },
    { hold: new Promise<void>(resolve => (releaseSecond = resolve)) },
  ]);
  await a.controller.init();
  await b.controller.init();
  const session = await a.controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  const threadId = session.thread.requireId();
  await a.mastra.startWorkers();
  await b.mastra.startWorkers();

  // A never sees the run end: its stream stops when A leaves the pubsub.
  void session.sendMessage({ content: 'Take a note.' }).catch(() => undefined);
  await modelStarted;
  // A stops consuming workflow events before its model step publishes the tool step.
  const unsubscribe = vi.spyOn(bus, 'unsubscribe');
  const stopped = a.mastra.stopWorkers({ drainTimeout: 10_000 });
  await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
  releaseFirst();
  await stopped;
  // A is gone before B's model step runs.
  await a.drop();
  releaseSecond();

  await vi.waitFor(async () => expect(await threadTokens(threadId)).toMatchObject(EXPECTED), { timeout: 10_000 });
}, 30_000);

it('counts a durable step once when its event is delivered again, on the same process or another', async () => {
  const { a, b, threadTokens } = hosts();
  await a.controller.init();
  await b.controller.init();
  const delivered = vi.spyOn(a.controller.__getRunHooks(), 'onStepFinish');
  const session = await a.controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  const threadId = session.thread.requireId();
  await a.mastra.startWorkers();

  await session.sendMessage({ content: 'Take a note.' });
  await vi.waitFor(async () => expect(await threadTokens(threadId)).toMatchObject(EXPECTED));
  const [first, second] = delivered.mock.calls.map(([event]) => event as RunStepFinishEvent);
  expect(new Set([first!.eventId, second!.eventId]).size).toBe(2);

  // A process that takes over a step delivers its event again; a hook that timed out is retried.
  await b.controller.__getRunHooks().onStepFinish!(first!);
  await a.controller.__getRunHooks().onStepFinish!(second!);
  await a.controller.__getRunHooks().onStepFinish!(second!);

  expect(await threadTokens(threadId)).toMatchObject(EXPECTED);
  expect(session.getTokenUsage()).toMatchObject(EXPECTED);
}, 30_000);

it("doesn't warn that the controller's own step callback stops with the process that started the run", async () => {
  const { a, threadTokens } = hosts();
  await a.controller.init();
  const warn = vi.spyOn(a.agent.__getLogger(), 'warn');
  const session = await a.controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  await a.mastra.startWorkers();

  await session.sendMessage({ content: 'Take a note.' });
  await vi.waitFor(async () => expect(await threadTokens(session.thread.requireId())).toMatchObject(EXPECTED));
  expect(warn.mock.calls.flat().join('\n')).not.toContain('fires only in this process');
}, 30_000);

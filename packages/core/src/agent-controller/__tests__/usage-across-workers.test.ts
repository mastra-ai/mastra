/**
 * COR-1727: a durable run's later steps can run on a process that did not start it. The controller
 * keeps the thread's token total with run hooks, which fire in whichever process runs a step, so the
 * total counts every step once, wherever it ran.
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
import { EventEmitterPubSub } from '../../events';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage/mock';
import { createTool } from '../../tools';
import { AgentController } from '../agent-controller';
import { createMockWorkspace } from '../test-utils';
import type { AgentControllerEvent } from '../types';

const STEP_USAGE = [
  { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
  { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
];

/** The first step calls `note` and is held open until `hold` resolves; the second answers. */
function model(gate: { entered: () => void; hold: Promise<void> }) {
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
      if (call === 1) {
        gate.entered();
        await gate.hold;
      }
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

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
});

it("counts every step of a durable run in the thread's token total when another process runs its later steps", async () => {
  const storage = new InMemoryStore();
  const pubsub = new JsonPubSub();
  let release!: () => void;
  let entered!: () => void;
  const modelStarted = new Promise<void>(resolve => (entered = resolve));
  const llm = model({ entered, hold: new Promise<void>(resolve => (release = resolve)) });
  const host = () => {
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
    return { controller, mastra };
  };

  const a = host();
  const b = host();
  await a.controller.init();
  await b.controller.init();
  const recordedOnB = vi.spyOn(b.controller.__getRunHooks(), 'onStepFinish');
  const session = await a.controller.createSession({ id: 'session', ownerId: 'owner', resourceId: 'resource' });
  await session.thread.create();
  const threadId = session.thread.requireId();
  const events: AgentControllerEvent[] = [];
  session.subscribe(event => {
    events.push(event);
  });
  await a.mastra.startWorkers();
  await b.mastra.startWorkers();

  const sent = session.sendMessage({ content: 'Take a note.' });
  await modelStarted;
  // A stops consuming workflow events before its model step publishes the tool step.
  const unsubscribe = vi.spyOn(pubsub, 'unsubscribe');
  const stopped = a.mastra.stopWorkers({ drainTimeout: 10_000 });
  await vi.waitFor(() => expect(unsubscribe.mock.calls.some(([topic]) => topic === 'workflows')).toBe(true));
  release();
  await stopped;
  await sent;

  expect(events.filter(event => event.type === 'error')).toEqual([]);
  expect(events).toContainEqual(expect.objectContaining({ type: 'agent_end', reason: 'complete' }));
  expect(recordedOnB).toHaveBeenCalled();
  const expected = { promptTokens: 8, completionTokens: 3, totalTokens: 11 };
  const memory = (await storage.getStore('memory'))!;
  await vi.waitFor(async () =>
    expect((await memory.getThreadById({ threadId }))?.metadata?.tokenUsage).toMatchObject(expected),
  );
  expect(session.getTokenUsage()).toMatchObject(expected);
}, 30_000);

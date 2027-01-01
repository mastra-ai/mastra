/**
 * A thread run's end that can't be published is logged, not dropped (#32977).
 *
 * Followers of a thread learn that a run ended only from its terminal event on the thread topic. When that publish
 * fails for good (say, a Redis failover that outlasts the pubsub's publish retries), the followers keep waiting for a
 * run that is over. The runtime published those events fire-and-forget and discarded the rejection, so nothing said
 * why the run looked stuck. Each case here fails the terminal publish and checks that the agent's logger reports it.
 */
import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { EventEmitterPubSub } from '../../events/event-emitter';
import { ConsoleLogger } from '../../logger';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { AgentThreadStreamRuntime } from '../thread-stream-runtime';

const RESOURCE = 'terminal-publish-user';
const FAILOVER = 'READONLY You cannot write against a read only replica.';

/** Rejects every publish of the given thread event types, as Redis does once its publish retries run out. */
class FailingTerminalPubSub extends EventEmitterPubSub {
  constructor(private failing: string[]) {
    super();
  }
  override async publish(...args: Parameters<EventEmitterPubSub['publish']>) {
    const [topic, event] = args;
    const type = (event as { data?: { type?: string } }).data?.type;
    if (topic.startsWith('agent.thread-stream.') && type && this.failing.includes(type)) throw new Error(FAILOVER);
    return super.publish(...args);
  }
}

describe('a thread run whose end cannot be published (#32977)', () => {
  let llm: LLMock;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
  });

  afterAll(async () => {
    await llm.stop();
  });

  beforeEach(() => {
    llm.clearFixtures();
  });

  function setup(failing: string[]) {
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const agent = new Agent({
      id: 'terminal-publish',
      name: 'terminal-publish',
      instructions: 'Answer briefly.',
      model: openai('gpt-4o-mini'),
      memory: new MockMemory(),
      tools: {
        refund: createTool({
          id: 'refund',
          description: 'Refunds an order',
          inputSchema: z.object({}),
          requireApproval: true,
          execute: async () => ({ refunded: true }),
        }),
      },
    });
    const mastra = new Mastra({
      agents: { agent },
      pubsub: new FailingTerminalPubSub(failing),
      logger: new ConsoleLogger({ level: 'error' }),
    });
    const registered = mastra.getAgent('agent');
    return { agent: registered, warn: vi.spyOn(registered.__getLogger(), 'warn') };
  }

  const endWarnings = (warn: ReturnType<typeof vi.spyOn>, runId: string) =>
    warn.mock.calls.filter(
      ([message, context]) =>
        String(message).includes('Could not publish the end of a run') && (context as any)?.runId === runId,
    );

  it('logs a finished run whose run-completed the pubsub refused', async () => {
    llm.on({ userMessage: 'hello' }, { content: 'hi there' });
    const { agent, warn } = setup(['run-completed']);

    const output = await agent.stream('hello', { memory: { thread: 'finished-thread', resource: RESOURCE } });
    expect(await output.text).toBe('hi there');

    await vi.waitFor(() => expect(endWarnings(warn, output.runId)).toHaveLength(1));
    const [, context] = endWarnings(warn, output.runId)[0]!;
    expect(context).toMatchObject({ event: 'run-completed', runId: output.runId });
    expect(String((context as any).error)).toContain('READONLY');
  });

  it('logs an aborted parked run whose run-aborted the pubsub refused', async () => {
    llm.on(
      { userMessage: 'refund my order', sequenceIndex: 0 },
      { toolCalls: [{ id: 'call_1', name: 'refund', arguments: {} }] },
    );
    const { agent, warn } = setup(['run-aborted']);

    const output = await agent.stream('refund my order', {
      memory: { thread: 'parked-thread', resource: RESOURCE },
    });
    for await (const chunk of output.fullStream) {
      if (chunk.type === 'tool-call-approval') break;
    }
    await vi.waitFor(() => expect(output.status).toBe('suspended'));

    expect(agent.abortRunStream(output.runId)).toBe(true);

    await vi.waitFor(() => expect(endWarnings(warn, output.runId)).toHaveLength(1));
    expect(endWarnings(warn, output.runId)[0]![1]).toMatchObject({ event: 'run-aborted', runId: output.runId });
  });

  // Driven through the runtime: the window between reserving the thread and registering the run is too short to abort
  // in through `agent.stream`. These are the calls `agent.stream` makes in it.
  it('logs a run aborted while it was prepared, before it registered, whose run-aborted the pubsub refused', async () => {
    const { agent, warn } = setup(['run-aborted']);
    const runtime = new AgentThreadStreamRuntime();
    const pubsub = agent.getPubSub();
    const options = { runId: 'prepared-run', memory: { thread: 'prepared-thread', resource: RESOURCE } };

    expect(await runtime.waitForCrossAgentThreadRun(agent, options, pubsub)).toBe('reserved');
    runtime.prepareRunOptions(options, pubsub, undefined, agent);
    expect(runtime.abortRun(options.runId, pubsub)).toBe(true);

    await vi.waitFor(() => expect(endWarnings(warn, options.runId)).toHaveLength(1));
    expect(endWarnings(warn, options.runId)[0]![1]).toMatchObject({ event: 'run-aborted', runId: options.runId });
  });

  // Strict registration is what durable recovery uses to re-attach a run to its thread. When it fails after
  // `run-registered` may have gone out, it rolls back and ends the stream with `run-discarded`.
  it('logs a recovered run that could not register whose run-discarded the pubsub refused', async () => {
    const { agent, warn } = setup(['run-registered', 'run-discarded']);
    const runtime = new AgentThreadStreamRuntime();
    const runId = 'unregistered-run';

    const registering = runtime.registerRun(
      agent,
      {
        runId,
        status: 'running',
        fullStream: new ReadableStream(),
        _waitUntilFinished: () => new Promise<void>(() => {}),
      } as any,
      { memory: { thread: 'unregistered-thread', resource: RESOURCE } } as any,
      agent.getPubSub(),
      { strict: true },
    )!;

    await expect(registering).rejects.toThrow('READONLY');
    await vi.waitFor(() => expect(endWarnings(warn, runId)).toHaveLength(1));
    expect(endWarnings(warn, runId)[0]![1]).toMatchObject({ event: 'run-discarded', runId });
  });

  it('logs a parked run whose run-suspended the pubsub refused', async () => {
    llm.on(
      { userMessage: 'refund my order now', sequenceIndex: 0 },
      { toolCalls: [{ id: 'call_2', name: 'refund', arguments: {} }] },
    );
    const { agent, warn } = setup(['run-suspended']);

    const output = await agent.stream('refund my order now', {
      memory: { thread: 'suspended-thread', resource: RESOURCE },
    });
    for await (const chunk of output.fullStream) {
      if (chunk.type === 'tool-call-approval') break;
    }

    await vi.waitFor(() => expect(endWarnings(warn, output.runId)).toHaveLength(1));
    expect(endWarnings(warn, output.runId)[0]![1]).toMatchObject({ event: 'run-suspended', runId: output.runId });
  });

  it('does not log a run whose end was published', async () => {
    llm.on({ userMessage: 'hello again' }, { content: 'hi again' });
    const { agent, warn } = setup([]);

    const output = await agent.stream('hello again', { memory: { thread: 'published-thread', resource: RESOURCE } });
    expect(await output.text).toBe('hi again');
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(endWarnings(warn, output.runId)).toHaveLength(0);
  });
});

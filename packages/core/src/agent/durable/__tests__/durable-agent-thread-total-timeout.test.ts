/**
 * A thread run that exhausts `modelSettings.timeout.totalMs` must settle the thread (#30632).
 *
 * The deadline marks the run's execution fence lost but keeps it as the run's owner: no other execution took the
 * run over. The thread runtime used to read that loss as a takeover, so it suppressed the run's terminal
 * `thread-run-status`, kept the thread lease and delivered the next message into the dead run.
 */

import type { LanguageModelV2 } from '@ai-sdk/provider-v5';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage';
import { Agent } from '../../agent';
import { createDurableAgent } from '../create-durable-agent';

const THREAD = 'total-timeout-thread';
const RESOURCE = 'total-timeout-resource';

/** Hangs on the first call, answers every later one. */
function hangThenAnswerModel() {
  let calls = 0;
  const answer = async () => ({
    rawCall: { rawPrompt: null, rawSettings: {} },
    warnings: [],
    stream: convertArrayToReadableStream<any>([
      { type: 'stream-start', warnings: [] },
      { type: 'response-metadata', id: 'resp', modelId: 'mock', timestamp: new Date(0) },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'answered' },
      { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
    ]),
  });
  return new MockLanguageModelV2({
    doStream: () => (++calls === 1 ? new Promise(() => {}) : answer()),
  });
}

describe('DurableAgent thread run with an exhausted totalMs (#30632)', () => {
  let pubsub: EventEmitterPubSub;

  afterEach(async () => {
    await pubsub?.close();
  });

  it('publishes a failed run status and starts a new run for the next message', async () => {
    pubsub = new EventEmitterPubSub();
    const agent = createDurableAgent({
      agent: new Agent({
        id: 'thread-timeout-agent',
        name: 'Thread Timeout Agent',
        instructions: 'You are a helpful agent.',
        model: hangThenAnswerModel() as LanguageModelV2,
        memory: new MockMemory(),
      }),
      pubsub,
    });
    new Mastra({
      agents: { 'thread-timeout-agent': agent as any },
      storage: new InMemoryStore(),
      pubsub,
      logger: false,
    });

    const subscription = await agent.subscribeToThread({ threadId: THREAD, resourceId: RESOURCE, withRunStatus: true });
    const statuses: Array<{ runId: string; status: string }> = [];
    void (async () => {
      for await (const part of subscription.stream as AsyncIterable<any>) {
        if (part.type === 'thread-run-status') statuses.push({ runId: part.runId, status: part.payload.status });
      }
    })();

    const timedOut = await agent.sendMessage('hello', {
      threadId: THREAD,
      resourceId: RESOURCE,
      ifIdle: { streamOptions: { modelSettings: { timeout: { totalMs: 150 } } } },
    }).accepted;
    if (timedOut.action !== 'wake') throw new Error(`Expected a wake, got ${timedOut.action}`);
    await timedOut.output.consumeStream();

    await expect.poll(() => statuses, { timeout: 5_000 }).toContainEqual({ runId: timedOut.runId, status: 'failed' });
    await expect
      .poll(() => agent.getActiveThreadRunId({ threadId: THREAD, resourceId: RESOURCE }), { timeout: 5_000 })
      .toBeUndefined();

    const next = await agent.sendMessage('again', {
      threadId: THREAD,
      resourceId: RESOURCE,
      ifActive: { behavior: 'deliver' },
      ifIdle: { behavior: 'wake' },
    }).accepted;
    expect(next.action).toBe('wake');
    if (next.action !== 'wake') return;
    expect(next.runId).not.toBe(timedOut.runId);
    expect(await next.output.text).toBe('answered');
    await expect.poll(() => statuses, { timeout: 5_000 }).toContainEqual({ runId: next.runId, status: 'success' });

    subscription.unsubscribe();
  });
});

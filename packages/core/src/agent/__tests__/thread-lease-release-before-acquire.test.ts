import { convertArrayToReadableStream, MockLanguageModelV2 } from '@internal/ai-sdk-v5/test';
import { expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { askUserTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent } from '../durable';

/** Releases land late, or never, as on a lease backend across the network. */
class SlowReleasePubSub extends EventEmitterPubSub {
  constructor(private readonly delay: number) {
    super();
  }

  override async releaseLease(key: string, owner: string) {
    if (this.delay === Infinity) return new Promise<never>(() => {});
    await new Promise(resolve => setTimeout(resolve, this.delay));
    return super.releaseLease(key, owner);
  }
}

async function stopThenSend(delay: number) {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const doStream = vi
    .fn()
    .mockImplementationOnce(async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'tool-call', toolCallId: 'q1', toolName: 'ask_user', input: JSON.stringify({ question: 'Which?' }) },
        { type: 'finish', finishReason: 'tool-calls', usage },
      ]),
    }))
    .mockImplementation(async () => ({
      stream: convertArrayToReadableStream([
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: 'answer' },
        { type: 'text-end', id: 't' },
        { type: 'finish', finishReason: 'stop', usage },
      ]),
    }));
  const pubsub = new SlowReleasePubSub(delay);
  const storage = new InMemoryStore();
  const agent = createDurableAgent({
    agent: new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Ask first.',
      model: new MockLanguageModelV2({ doStream }),
      memory: new MockMemory({ storage }),
      tools: { ask_user: askUserTool },
    }),
    pubsub,
  });
  new Mastra({ agents: { agent: agent as any }, storage, pubsub, logger: false });
  const target = { resourceId: 'resource', threadId: 'thread' };

  const parked: any = await agent.sendMessage('first', target).accepted;
  await expect
    .poll(async () => (await agent.listSuspendedRuns(target)).runs.map(run => run.runId), { timeout: 5000 })
    .toContain(parked.runId);

  expect(agent.abortThreadStream({ ...target, expectedRunId: parked.runId })).toBe(true);
  const next: any = await agent.sendMessage('second', target).accepted;
  return { agent, target, parked, next, doStream };
}

it('starts a new run for a message sent before the stopped run released the thread lease', async () => {
  const { parked, next, doStream } = await stopThenSend(50);

  expect(next.action).toBe('wake');
  expect(next.runId).not.toBe(parked.runId);
  await expect.poll(() => doStream.mock.calls.length, { timeout: 5000 }).toBe(2);
});

it('waits only once for a lease release that never answers', async () => {
  const { agent, target, next } = await stopThenSend(Infinity);
  expect(next.action).toBeDefined();

  const sentAt = Date.now();
  await agent.sendMessage('third', target).accepted;
  expect(Date.now() - sentAt).toBeLessThan(2000);
}, 30_000);

/**
 * A client can disconnect while `subscribeToThread` is still loading history (#32304).
 * Its listeners must go away without waiting for storage, and nobody else's may.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { Agent } from '../agent';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { MockLanguageModelV2 } from './mock-model';
import { LeasePubSub, nextTicks } from './thread-stream-test-utils';

const thread = { threadId: 'abort-setup-thread', resourceId: 'abort-setup-user' };

class CountingPubSub extends LeasePubSub {
  listeners = 0;
  override async subscribe(...args: Parameters<LeasePubSub['subscribe']>) {
    this.listeners++;
    return super.subscribe(...args);
  }
  override async unsubscribe(...args: Parameters<LeasePubSub['unsubscribe']>) {
    this.listeners--;
    return super.unsubscribe(...args);
  }
}

class GatedMemory extends MockMemory {
  gate?: Promise<void>;
  onRecall?: () => void;
  override async recall(...args: Parameters<MockMemory['recall']>) {
    this.onRecall?.();
    await this.gate;
    return super.recall(...args);
  }
}

async function setup() {
  const pubsub = new CountingPubSub();
  const memory = new GatedMemory();
  const mastra = new Mastra({
    agents: {
      agent: new Agent({
        id: 'abort-setup',
        name: 'Abort Setup',
        instructions: 'test',
        model: new MockLanguageModelV2({}),
        memory,
      }),
    },
    storage: new InMemoryStore(),
    logger: false,
    pubsub,
  });
  await memory.createThread(thread);
  return { agent: mastra.getAgent('agent'), memory, pubsub };
}

afterEach(() => {
  agentThreadStreamRuntime.resetForTests();
});

describe('subscribeToThread abortSignal (#32304)', () => {
  it('detaches while history is still loading, and leaves other subscribers attached', async () => {
    const { agent, memory, pubsub } = await setup();
    const other = await agent.subscribeToThread(thread);
    const before = pubsub.listeners;

    let release!: () => void;
    memory.gate = new Promise<void>(resolve => (release = resolve));
    const recalling = new Promise<void>(resolve => (memory.onRecall = resolve));
    const client = new AbortController();
    const outcome = agent.subscribeToThread({ ...thread, withInitialHistory: true, abortSignal: client.signal }).then(
      () => 'subscribed',
      error => error.name,
    );
    await recalling;
    expect(pubsub.listeners).toBeGreaterThan(before);

    client.abort();
    await nextTicks(5);
    const listenersAfterAbort = pubsub.listeners;
    const settled = await Promise.race([outcome, nextTicks(5).then(() => 'pending')]);
    release();
    await outcome;
    await nextTicks(5);

    expect(settled).toBe('AbortError');
    expect(listenersAfterAbort).toBe(before);
    expect(pubsub.listeners).toBe(before);
    other.unsubscribe();
    await nextTicks(5);
    expect(pubsub.listeners).toBe(0);
  });

  it('attaches nothing when the client is already gone', async () => {
    const { agent, pubsub } = await setup();
    await expect(
      agent.subscribeToThread({ ...thread, withInitialHistory: true, abortSignal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(pubsub.listeners).toBe(0);
  });

  it('ends an open subscription', async () => {
    const { agent, pubsub } = await setup();
    const client = new AbortController();
    const subscription = await agent.subscribeToThread({ ...thread, abortSignal: client.signal });
    const consumed = (async () => {
      for await (const _ of subscription.stream);
      return 'ended';
    })();
    client.abort();
    expect(await Promise.race([consumed, nextTicks(10).then(() => 'open')])).toBe('ended');
    expect(pubsub.listeners).toBe(0);
  });
});

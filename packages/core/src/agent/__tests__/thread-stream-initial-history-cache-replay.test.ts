/**
 * `subscribeToThread({ withInitialHistory })` on a `CachingPubSub` over a
 * live-only transport (#33167). A client reconnecting to another process while
 * a run is mid-step must get the step's unsaved start from the shared event
 * cache: storage doesn't have it yet, and the transport won't replay it.
 */
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { InMemoryServerCache } from '../../cache/inmemory';
import { CachingPubSub } from '../../events/caching-pubsub';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { Agent } from '../agent';
import { AgentThreadStreamRuntime } from '../thread-stream-runtime';
import { MockLanguageModelV2 } from './mock-model';
import { itOnLease } from './on-thread-lease';
import { LeasePubSub } from './thread-stream-test-utils';

const thread = { threadId: 'cache-replay-thread', resourceId: 'cache-replay-user' };
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function setup() {
  // LeasePubSub without `retain` delivers live events only, like a plain broker.
  const pubsub = new CachingPubSub(new LeasePubSub(), new InMemoryServerCache());
  let release!: () => void;
  const continueModel = new Promise<void>(resolve => (release = resolve));
  onTestFinished(() => release());
  const model = new MockLanguageModelV2({
    doStream: async () => ({
      stream: new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: 'text-start', id: 'text' });
          controller.enqueue({ type: 'text-delta', id: 'text', delta: 'before ' });
          await continueModel;
          controller.enqueue({ type: 'text-delta', id: 'text', delta: 'after' });
          controller.enqueue({ type: 'text-end', id: 'text' });
          controller.enqueue({ type: 'finish', finishReason: 'stop', usage });
          controller.close();
        },
      }),
      rawCall: { rawPrompt: null, rawSettings: {} },
      warnings: [],
    }),
  });
  const storage = new InMemoryStore();
  const agent = new Agent({
    id: 'cache-replay-agent',
    name: 'cache-replay-agent',
    instructions: 'Answer.',
    model,
    memory: new MockMemory({ storage }),
  });
  const mastra = new Mastra({ agents: { agent }, storage, pubsub, logger: false });
  onTestFinished(() => mastra.shutdown());
  // A separate runtime stands in for the process the client reconnects to.
  const remote = new AgentThreadStreamRuntime();
  onTestFinished(() => remote.resetForTests());

  const subscribe = async (withInitialHistory: boolean) => {
    const subscription = await remote.subscribeToThread(
      agent,
      withInitialHistory ? { ...thread, withInitialHistory, withRunStatus: true } : thread,
      pubsub,
    );
    onTestFinished(() => subscription.unsubscribe());
    const parts: any[] = [];
    let text = '';
    const consumed = (async () => {
      for await (const part of subscription.stream) {
        parts.push(part);
        if (part.type === 'text-delta') text += part.payload.text;
      }
    })();
    return {
      parts,
      get text() {
        return text;
      },
      close: async () => {
        subscription.unsubscribe();
        await consumed;
      },
    };
  };

  const startRun = async () => {
    const output = await agent.stream('hello', { memory: { thread: thread.threadId, resource: thread.resourceId } });
    const drained = (async () => {
      for await (const _part of output.fullStream) {
        // Drain the producer.
      }
    })();
    return { drained };
  };

  return { release, subscribe, startRun };
}

describe('subscribeToThread withInitialHistory on CachingPubSub (#33167)', () => {
  itOnLease('shows a reconnecting client the text a remote run streamed before it subscribed, once', async () => {
    const { release, subscribe, startRun } = setup();
    const live = await subscribe(false);
    const { drained: producerDone } = await startRun();
    await vi.waitFor(() => expect(live.text).toBe('before '));

    const reconnect = await subscribe(true);
    await vi.waitFor(() => expect(reconnect.text).toBe('before '));
    release();
    await producerDone;
    await vi.waitFor(() => expect(reconnect.text).toBe('before after'));
    await vi.waitFor(() => expect(live.text).toBe('before after'));
    await reconnect.close();
    await live.close();

    const history = reconnect.parts.filter(part => part.type === 'thread-history');
    expect(history).toHaveLength(1);
    expect(history[0].payload.messages).toEqual([]);
    expect(reconnect.parts.filter(part => part.type === 'text-delta').map(part => part.payload.text)).toEqual([
      'before ',
      'after',
    ]);
    expect(reconnect.parts.findIndex(part => part.type === 'thread-history')).toBeLessThan(
      reconnect.parts.findIndex(part => part.type === 'text-delta'),
    );
  });

  it('does not replay a finished run that history already holds', async () => {
    const { release, subscribe, startRun } = setup();
    const { drained: producerDone } = await startRun();
    release();
    await producerDone;

    const reconnect = await subscribe(true);
    await vi.waitFor(() => expect(reconnect.parts.some(part => part.type === 'thread-history')).toBe(true));
    // Let any replayed cached events drain.
    await new Promise(resolve => setTimeout(resolve, 50));
    await reconnect.close();

    const history = reconnect.parts.find(part => part.type === 'thread-history');
    expect(JSON.stringify(history.payload.messages)).toContain('before after');
    expect(reconnect.parts.filter(part => part.type === 'text-delta')).toEqual([]);
  });

  itOnLease('keeps a subscription without history live-only', async () => {
    const { release, subscribe, startRun } = setup();
    const control = await subscribe(false);
    const { drained: producerDone } = await startRun();
    await vi.waitFor(() => expect(control.text).toBe('before '));

    const late = await subscribe(false);
    release();
    await producerDone;
    await vi.waitFor(() => expect(control.text).toBe('before after'));
    await vi.waitFor(() => expect(late.text).toBe('after'));
    await late.close();
    await control.close();

    expect(late.parts.some(part => part.type === 'thread-history')).toBe(false);
  });
});

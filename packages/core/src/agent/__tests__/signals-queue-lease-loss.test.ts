/**
 * `queueSignal` starts a new run once the thread's active run ends. When another process holds the
 * thread's lease, the signal is forwarded to that run's holder marked as queued, and the holder runs it
 * after its run instead of joining it (#29521).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Agent } from '../agent';
import { createSignal } from '../signals';
import { AgentThreadStreamRuntime, agentThreadStreamRuntime } from '../thread-stream-runtime';
import { ControlledLeasePubSub, createFakeThreadRun, nextTick, waitForCondition } from './signals-test-utils';

const resourceId = 'queue-lease-resource';
const threadId = 'queue-lease-thread';
const key = `${resourceId}\u0000${threadId}`;
const topic = `agent.thread-stream.${encodeURIComponent(key)}`;

describe('Agent signals: queueSignal across processes', () => {
  beforeEach(() => {
    agentThreadStreamRuntime.resetForTests();
  });

  it('marks a queued signal it forwards to another process’s run', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = { id: 'queue-lease-agent', stream: vi.fn() } as unknown as Agent<any, any, any, any>;
    pubsub.owners.set(key, 'winner-run');

    const queued = runtime.queueSignal(
      agent,
      { type: 'user-message', contents: 'later' },
      { resourceId, threadId, ifIdle: { streamOptions: {} } },
      pubsub,
    );
    await queued.accepted;

    expect(pubsub.publishedData).toContainEqual(
      expect.objectContaining({
        type: 'signal-enqueued',
        runId: 'winner-run',
        queued: true,
        signal: expect.objectContaining({ id: queued.signal.id }),
      }),
    );
    expect(agent.stream).not.toHaveBeenCalled();
  });

  it('runs a queued forward after its run in flight instead of joining it', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const stream = vi.fn().mockRejectedValue(new Error('next turn started'));
    const agent = { id: 'queue-owner-agent', stream } as unknown as Agent<any, any, any, any>;
    let finish!: () => void;
    const finished = new Promise<void>(resolve => (finish = resolve));
    pubsub.owners.set(key, 'owner-run');
    runtime.registerRun(
      agent,
      createFakeThreadRun('owner-run', finished),
      { memory: { resource: resourceId, thread: threadId } } as any,
      pubsub,
    );
    await pubsub.flush();

    const signal = createSignal({ type: 'user-message', contents: 'queued elsewhere' });
    await pubsub.publish(topic, {
      type: 'signal-enqueued',
      data: { type: 'signal-enqueued', runId: 'owner-run', signal, sourceId: 'other-process', queued: true },
    });
    await pubsub.flush();
    await nextTick();

    // The run in flight never sees it, and the sender is told it was taken.
    expect(runtime.drainPendingSignals('owner-run', pubsub)).toEqual([]);
    expect(pubsub.publishedData).toContainEqual(
      expect.objectContaining({ type: 'user-message-admitted', signalId: signal.id }),
    );
    expect(stream).not.toHaveBeenCalled();

    // It starts the thread's next turn once that run ends.
    finish();
    await waitForCondition(() => stream.mock.calls.length > 0);
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it('still lets an unmarked forward join the run in flight', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = { id: 'queue-join-agent', stream: vi.fn() } as unknown as Agent<any, any, any, any>;
    runtime.registerRun(
      agent,
      createFakeThreadRun('owner-run', new Promise<void>(() => {})),
      { memory: { resource: resourceId, thread: threadId } } as any,
      pubsub,
    );
    await pubsub.flush();

    const signal = createSignal({ type: 'user-message', contents: 'send now' });
    await pubsub.publish(topic, {
      type: 'signal-enqueued',
      data: { type: 'signal-enqueued', runId: 'owner-run', signal, sourceId: 'other-process' },
    });
    await pubsub.flush();
    await nextTick();

    expect(runtime.drainPendingSignals('owner-run', pubsub)).toMatchObject([{ contents: 'send now' }]);
  });
});

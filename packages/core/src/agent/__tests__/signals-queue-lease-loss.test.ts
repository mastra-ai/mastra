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

  it('marks a queued signal a local claimed owner forwards to another process’s run', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = { id: 'queue-claimed-owner', stream: vi.fn() } as unknown as Agent<any, any, any, any>;
    const claim = await runtime.claimThreadOwnership(agent, { resourceId, threadId }, pubsub);
    pubsub.owners.set(key, 'remote-run');
    pubsub.denyLeaseAcquisition = true;

    const queued = runtime.queueSignal(
      agent,
      { type: 'user-message', contents: 'after the remote run' },
      { resourceId, threadId, ifIdle: { streamOptions: {} } },
      pubsub,
    );
    await queued.accepted;
    await waitForCondition(() =>
      pubsub.publishedData.some(data => data?.type === 'signal-enqueued' && data.signal?.id === queued.signal.id),
    );

    expect(pubsub.publishedData).toContainEqual(
      expect.objectContaining({ type: 'signal-enqueued', runId: 'remote-run', queued: true }),
    );
    expect(agent.stream).not.toHaveBeenCalled();
    claim.unsubscribe();
  });

  it('rejects a queued signal whose forward to another process’s run fails to publish', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = { id: 'queue-publish-agent', stream: vi.fn() } as unknown as Agent<any, any, any, any>;
    pubsub.owners.set(key, 'winner-run');
    pubsub.rejectPublishedTypes.add('signal-enqueued');

    const queued = runtime.queueSignal(
      agent,
      { type: 'user-message', contents: 'lost on the broker' },
      { resourceId, threadId, ifIdle: { streamOptions: {} } },
      pubsub,
    );

    await expect(queued.accepted).rejects.toThrow('signal-enqueued');
  });

  it('forwards a queued signal as a marked event, not a stored row, to a storage-backed run elsewhere', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = {
      id: 'queue-stored-agent',
      stream: vi.fn(),
      __usesSharedRunLog: () => true,
      hasOwnMemory: () => true,
      __hasFixedMemory: () => true,
    } as unknown as Agent<any, any, any, any>;
    const subscription = await runtime.subscribeToThread(agent, { resourceId, threadId }, pubsub);
    pubsub.owners.set(key, 'stored-winner');
    await pubsub.publish(topic, {
      type: 'run-registered',
      runId: 'stored-winner',
      data: {
        type: 'run-registered',
        runId: 'stored-winner',
        streamId: 'stored-winner-stream',
        agentId: agent.id,
        signalsStored: true,
        sourceId: 'other-process',
      },
    });
    await pubsub.flush();

    const queued = runtime.queueSignal(
      agent,
      { type: 'user-message', contents: 'after the stored run' },
      { resourceId, threadId, ifIdle: { streamOptions: {} } },
      pubsub,
    );
    await queued.accepted;
    await waitForCondition(() =>
      pubsub.publishedData.some(data => data?.type === 'signal-enqueued' && data.signal?.id === queued.signal.id),
    );

    const forward = pubsub.publishedData.find(
      data => data?.type === 'signal-enqueued' && data.signal?.id === queued.signal.id,
    );
    expect(forward).toMatchObject({ runId: 'stored-winner', queued: true });
    expect(forward.stored).toBeUndefined();
    subscription.unsubscribe();
  });

  it('keeps a marked forward that arrives after its run ended out of the successor run in flight', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const stream = vi.fn().mockRejectedValue(new Error('next turn started'));
    const agent = { id: 'queue-successor-agent', stream } as unknown as Agent<any, any, any, any>;
    const memory = { memory: { resource: resourceId, thread: threadId } } as any;
    let finishOld!: () => void;
    const oldFinished = new Promise<void>(resolve => (finishOld = resolve));
    pubsub.owners.set(key, 'old-run');
    runtime.registerRun(agent, createFakeThreadRun('old-run', oldFinished), memory, pubsub);
    await pubsub.flush();
    finishOld();
    await waitForCondition(() => runtime.getActiveThreadRunId({ resourceId, threadId }, pubsub) === undefined);
    let finishNew!: () => void;
    const newFinished = new Promise<void>(resolve => (finishNew = resolve));
    pubsub.owners.set(key, 'new-run');
    runtime.registerRun(agent, createFakeThreadRun('new-run', newFinished), memory, pubsub);
    await pubsub.flush();

    const signal = createSignal({ type: 'user-message', contents: 'queued for the old run' });
    await pubsub.publish(topic, {
      type: 'signal-enqueued',
      data: { type: 'signal-enqueued', runId: 'old-run', signal, sourceId: 'other-process', queued: true },
    });
    await pubsub.flush();
    await nextTick();

    expect(runtime.drainPendingSignals('new-run', pubsub)).toEqual([]);
    expect(stream).not.toHaveBeenCalled();
    finishNew();
  });

  it('rejects a queued signal a local claimed owner fails to forward to another process’s run', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const agent = { id: 'queue-claimed-publish', stream: vi.fn() } as unknown as Agent<any, any, any, any>;
    const claim = await runtime.claimThreadOwnership(agent, { resourceId, threadId }, pubsub);
    pubsub.owners.set(key, 'remote-run');
    pubsub.denyLeaseAcquisition = true;
    pubsub.rejectPublishedTypes.add('signal-enqueued');

    const queued = runtime.queueSignal(
      agent,
      { type: 'user-message', contents: 'lost on the broker' },
      { resourceId, threadId, ifIdle: { streamOptions: {} } },
      pubsub,
    );

    await expect(queued.accepted).rejects.toThrow('signal-enqueued');
    expect(agent.stream).not.toHaveBeenCalled();
    claim.unsubscribe();
  });
});

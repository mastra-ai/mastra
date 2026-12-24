/**
 * `queueSignal` starts a new run once the thread's active run ends. When another process holds the
 * thread's lease, the signal is forwarded to that run's holder marked as queued, and the holder runs it
 * after its run instead of joining it (#29521).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RequestContext } from '../../request-context';
import { InMemoryDB } from '../../storage/domains/inmemory-db';
import { InMemoryMemory } from '../../storage/domains/memory/inmemory';
import type { Agent } from '../agent';
import { createSignal } from '../signals';
import type { ThreadSignalsStore } from '../stored-signals';
import { AgentThreadStreamRuntime, agentThreadStreamRuntime } from '../thread-stream-runtime';
import { ControlledLeasePubSub, createFakeThreadRun, nextTick, waitForCondition } from './signals-test-utils';

const resourceId = 'queue-lease-resource';
const threadId = 'queue-lease-thread';
const key = `${resourceId}\u0000${threadId}`;
const topic = `agent.thread-stream.${encodeURIComponent(key)}`;

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => (release = resolve));
  return { promise, release };
}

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

  // The holder's own run options would give the sender's turn the request context of whoever started that run. (#32782)
  it('runs a queued forward as its sender, not as the run it waited for', async () => {
    const pubsub = new ControlledLeasePubSub();
    const stream = vi.fn().mockRejectedValue(new Error('next turn started'));
    const agent = { id: 'queue-sender-agent', stream } as unknown as Agent<any, any, any, any>;
    const contextOf = (user: string) => new RequestContext([['user', user]]);
    let finish!: () => void;
    const finished = new Promise<void>(resolve => (finish = resolve));
    pubsub.owners.set(key, 'owner-run');
    new AgentThreadStreamRuntime().registerRun(
      agent,
      createFakeThreadRun('owner-run', finished),
      { memory: { resource: resourceId, thread: threadId }, requestContext: contextOf('alice') } as any,
      pubsub,
    );
    await pubsub.flush();

    const queued = new AgentThreadStreamRuntime().queueSignal(
      agent,
      { type: 'user-message', contents: 'from bob' },
      { resourceId, threadId, ifIdle: { streamOptions: { requestContext: contextOf('bob') } } },
      pubsub,
    );
    await queued.accepted;
    await pubsub.flush();
    await nextTick();
    expect(stream).not.toHaveBeenCalled();

    finish();
    await waitForCondition(() => stream.mock.calls.length > 0);
    expect(stream.mock.calls[0]![1].requestContext.get('user')).toBe('bob');
  });

  it('leaves a queued forward the sender stored to the store instead of queueing it again', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const stream = vi.fn().mockRejectedValue(new Error('next turn started'));
    const agent = { id: 'queue-stored-owner-agent', stream } as unknown as Agent<any, any, any, any>;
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

    const signal = createSignal({ type: 'user-message', contents: 'stored as queued row' });
    await pubsub.publish(topic, {
      type: 'signal-enqueued',
      data: {
        type: 'signal-enqueued',
        runId: 'owner-run',
        signal,
        sourceId: 'other-process',
        queued: true,
        stored: true,
      },
    });
    await pubsub.flush();
    await nextTick();

    expect(runtime.drainPendingSignals('owner-run', pubsub)).toEqual([]);
    expect(pubsub.publishedData).toContainEqual(
      expect.objectContaining({ type: 'user-message-admitted', signalId: signal.id }),
    );

    // The row is the store's to hand to the next run; this process must not start a second copy.
    finish();
    await pubsub.flush();
    await nextTick();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(stream).not.toHaveBeenCalled();
  });

  it('keeps a marked forward for its storage-backed run in flight as a queued row', async () => {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const stream = vi.fn().mockRejectedValue(new Error('next turn started'));
    const agent = { id: 'queue-row-owner', stream } as unknown as Agent<any, any, any, any>;
    const enqueuePendingSignal = vi.fn().mockResolvedValue('accepted');
    const store = {
      store: { supportsPendingSignals: true, enqueuePendingSignal },
      threadId,
      resourceId,
    } as any;
    pubsub.owners.set(key, 'owner-run');
    runtime.registerRun(
      agent,
      createFakeThreadRun('owner-run', new Promise<void>(() => {})),
      { memory: { resource: resourceId, thread: threadId } } as any,
      pubsub,
      { signalsStore: store } as any,
    );
    await pubsub.flush();

    const signal = createSignal({ type: 'user-message', contents: 'durable while queued' });
    await pubsub.publish(topic, {
      type: 'signal-enqueued',
      data: { type: 'signal-enqueued', runId: 'owner-run', signal, sourceId: 'other-process', queued: true },
    });
    await pubsub.flush();
    await waitForCondition(() =>
      pubsub.publishedData.some(d => d?.type === 'user-message-admitted' && d.signalId === signal.id),
    );

    expect(runtime.drainPendingSignals('owner-run', pubsub)).toEqual([]);
    expect(enqueuePendingSignal).toHaveBeenCalledTimes(1);
    expect(enqueuePendingSignal.mock.calls[0]![0]).toMatchObject({ toRunId: 'owner-run', queued: true });
    expect(stream).not.toHaveBeenCalled();
  });

  /** A run in flight here that keeps its signals in an in-memory store, and a delivery of a marked forward to it. */
  async function storedRunInFlight(agentId: string) {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const stream = vi.fn().mockRejectedValue(new Error('next turn started'));
    const agent = { id: agentId, stream } as unknown as Agent<any, any, any, any>;
    const memory = new InMemoryMemory({ db: new InMemoryDB() });
    await memory.saveThread({ thread: { id: threadId, resourceId, createdAt: new Date(), updatedAt: new Date() } });
    await memory.setSignalRun({ threadId, runId: 'owner-run' });
    let finish!: () => void;
    const finished = new Promise<void>(resolve => (finish = resolve));
    pubsub.owners.set(key, 'owner-run');
    runtime.registerRun(
      agent,
      createFakeThreadRun('owner-run', finished),
      { memory: { resource: resourceId, thread: threadId } } as any,
      pubsub,
      { signalsStore: { store: memory, threadId, resourceId } } as any,
    );
    await pubsub.flush();
    const deliver = async (signal: ReturnType<typeof createSignal>) => {
      await pubsub.publish(topic, {
        type: 'signal-enqueued',
        data: { type: 'signal-enqueued', runId: 'owner-run', signal, sourceId: 'other-process', queued: true },
      });
      await pubsub.flush();
    };
    const storedIds = async () => (await memory.listPendingSignals({ threadId })).map(row => row.id);
    return { pubsub, stream, memory, finish, deliver, storedIds };
  }

  it('stores a marked forward for its storage-backed run in flight when the event is delivered again after a failed write', async () => {
    const { pubsub, stream, memory, finish, deliver, storedIds } = await storedRunInFlight('queue-row-redelivered');
    vi.spyOn(memory, 'enqueuePendingSignal').mockRejectedValueOnce(new Error('memory storage unavailable'));
    const signal = createSignal({ type: 'user-message', contents: 'stored on redelivery' });

    await deliver(signal);
    await waitForCondition(() => pubsub.subscriptionFailures.length > 0);
    // A broker delivers a failed event again.
    await deliver(signal);

    await vi.waitFor(async () => expect(await storedIds()).toEqual([signal.id]));
    expect(await memory.claimPendingSignals({ threadId, runId: 'owner-run', consumedIds: [] })).toEqual([]);
    expect(stream).not.toHaveBeenCalled();

    finish();
    await waitForCondition(() => stream.mock.calls.length > 0);
    await pubsub.flush();
    expect(stream).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(stream.mock.calls[0]![0])).toContain('stored on redelivery');
  });

  it("keeps a marked forward as a pending row for the thread's next turn when its run closed before the write", async () => {
    const { pubsub, stream, memory, finish, deliver, storedIds } = await storedRunInFlight('queue-row-run-closed');
    // The executing process closed the run before the forwarded signal was stored, as finalize does before FINISH.
    await memory.closeSignalRun({ threadId, runId: 'owner-run', consumedIds: [] });
    const signal = createSignal({ type: 'user-message', contents: 'left for the next turn' });

    await deliver(signal);

    await vi.waitFor(async () => expect(await storedIds()).toEqual([signal.id]));
    expect(stream).not.toHaveBeenCalled();

    finish();
    await waitForCondition(() => stream.mock.calls.length > 0);
    await pubsub.flush();
    expect(stream).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(stream.mock.calls[0]![0])).toContain('left for the next turn');
  });

  /**
   * A run in flight here registered before its store resolved: the first resolution waits for the test, later ones
   * find the in-memory store. `checkEnded` opens when the run's end-of-run check released the thread's lease or
   * started a turn; `failed` when a forwarded signal could not be stored.
   */
  async function runResolvingItsStore(agentId: string) {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const checkEnded = gate();
    const failed = gate();
    const stream = vi.fn(async () => {
      checkEnded.release();
      throw new Error('next turn started');
    });
    const logger = {
      warn: (message: string) => {
        if (message.startsWith('Could not store')) failed.release();
      },
    };
    const agent = { id: agentId, stream, __getLogger: () => logger } as unknown as Agent<any, any, any, any>;
    const memory = new InMemoryMemory({ db: new InMemoryDB() });
    await memory.saveThread({ thread: { id: threadId, resourceId, createdAt: new Date(), updatedAt: new Date() } });
    await memory.setSignalRun({ threadId, runId: 'owner-run' });
    const threadStore: ThreadSignalsStore = { store: memory, threadId, resourceId };
    let resolveStore!: (store: ThreadSignalsStore | undefined) => void;
    const firstResolution = new Promise<ThreadSignalsStore | undefined>(resolve => (resolveStore = resolve));
    let resolutions = 0;
    let finish!: () => void;
    const finished = new Promise<void>(resolve => (finish = resolve));
    pubsub.owners.set(key, 'owner-run');
    runtime.registerRun(
      agent,
      createFakeThreadRun('owner-run', finished),
      { memory: { resource: resourceId, thread: threadId } } as any,
      pubsub,
      {
        resolveSignalsStore: () => (resolutions++ === 0 ? firstResolution : Promise.resolve(threadStore)),
      } as any,
    );
    await pubsub.flush();
    vi.spyOn(pubsub, 'releaseLease').mockImplementation(async (leaseKey, owner) => {
      await ControlledLeasePubSub.prototype.releaseLease.call(pubsub, leaseKey, owner);
      checkEnded.release();
    });
    const deliver = (signal: ReturnType<typeof createSignal>, queued: boolean) =>
      pubsub.publish(topic, {
        type: 'signal-enqueued',
        data: {
          type: 'signal-enqueued',
          runId: 'owner-run',
          signal,
          sourceId: 'other-process',
          ...(queued ? { queued } : {}),
        },
      });
    const cancel = (signalIds: string[]) =>
      pubsub.publish(topic, { type: 'signals-cancelled', data: { type: 'signals-cancelled', signalIds } });
    /** Resolves once a published event's data matches. */
    const published = (match: (data: any) => boolean) => {
      const seen = gate();
      vi.spyOn(pubsub, 'publish').mockImplementation(async (publishTopic, event) => {
        if (match(event.data)) seen.release();
        return ControlledLeasePubSub.prototype.publish.call(pubsub, publishTopic, event);
      });
      return seen.promise;
    };
    return {
      pubsub,
      stream,
      memory,
      threadStore,
      resolveStore,
      finish,
      checkEnded,
      failed,
      deliver,
      cancel,
      published,
    };
  }

  /**
   * Spies on a store call, running the in-memory store's own method. `reached(match)` resolves with the answer of the
   * first call whose arguments match, once that call settled.
   */
  function observe<M extends 'enqueuePendingSignal' | 'cancelPendingSignals' | 'listPendingSignals'>(
    memory: InMemoryMemory,
    method: M,
  ) {
    const calls: Array<{ args: any; answer: Promise<any> }> = [];
    const waiters: Array<{ match: (args: any) => boolean; reached: (answer: Promise<any>) => void }> = [];
    vi.spyOn(memory, method).mockImplementation(((args: any) => {
      const answer = (InMemoryMemory.prototype[method] as (args: any) => Promise<any>).call(memory, args);
      calls.push({ args, answer });
      for (const waiter of [...waiters]) {
        if (!waiter.match(args)) continue;
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.reached(answer);
      }
      return answer;
    }) as any);
    return {
      reached: (match: (args: any) => boolean = () => true): Promise<any> =>
        new Promise(resolve => {
          const call = calls.find(entry => match(entry.args));
          if (call) resolve(call.answer);
          else waiters.push({ match, reached: resolve });
        }),
    };
  }

  // A run registered before its store resolved: the cancel must not overtake the forward's insert while it resolves.
  it('drops a marked forward cancelled while its storage-backed run in flight resolves its store', async () => {
    const run = await runResolvingItsStore('queue-row-cancelled');
    const enqueued = observe(run.memory, 'enqueuePendingSignal');
    const cancelled = observe(run.memory, 'cancelPendingSignals');
    const signal = createSignal({ type: 'user-message', contents: 'cancelled while queued' });
    const announced = run.published(
      data =>
        data?.type === 'user-message-presentation' &&
        data.chunk?.type === 'data-user-message-cancelled' &&
        data.chunk.data?.id === signal.id,
    );

    await run.deliver(signal, true);
    await run.cancel([signal.id]);
    await run.pubsub.flush();
    run.resolveStore(run.threadStore);
    await Promise.all([enqueued.reached(), cancelled.reached()]);

    expect((await run.memory.listPendingSignals({ threadId })).map(row => row.id)).toEqual([]);
    await announced;

    // The end-of-run check reads the thread's rows and starts a turn with what it finds.
    const listed = observe(run.memory, 'listPendingSignals');
    run.finish();
    const rows: Array<{ id: string }> = await listed.reached();
    expect(rows.map(row => row.id)).not.toContain(signal.id);
    // Nor does a copy queued in this process start a turn once the rows are read.
    await run.checkEnded.promise;
    expect(run.stream).not.toHaveBeenCalled();
  });

  // The cancel is handled while the insert waits for the store, so it deletes nothing; the failed insert must not
  // reopen the cancelled input to a broker's redelivery of the enqueue.
  it.each([
    ['marked', 'its store resolves to nothing'],
    ['marked', 'its insert fails'],
    ['unmarked', 'its store resolves to nothing'],
    ['unmarked', 'its insert fails'],
  ] as const)(
    'keeps a cancelled %s forward cancelled when %s and the enqueue is delivered again',
    async (marked, failure) => {
      const queued = marked === 'marked';
      const run = await runResolvingItsStore(`queue-row-cancel-redelivered-${queued}`);
      if (failure === 'its insert fails') {
        vi.spyOn(run.memory, 'enqueuePendingSignal').mockRejectedValueOnce(new Error('memory storage unavailable'));
      }
      const cancelled = observe(run.memory, 'cancelPendingSignals');
      const signal = createSignal({ type: 'user-message', contents: 'cancelled, then delivered again' });

      await run.deliver(signal, queued);
      await run.cancel([signal.id]);
      await run.pubsub.flush();
      run.resolveStore(failure === 'its insert fails' ? run.threadStore : undefined);
      await run.failed.promise;
      await run.deliver(signal, queued);
      // Handled after the redelivery, so its store call follows any insert the redelivery made.
      await run.cancel(['later-cancel']);
      await run.pubsub.flush();
      await cancelled.reached(args => args.ids.includes('later-cancel'));

      expect((await run.memory.listPendingSignals({ threadId })).map(row => row.id)).toEqual([]);
      run.finish();
      await run.checkEnded.promise;
      expect(run.stream).not.toHaveBeenCalled();
    },
  );

  // A sender that forwards from its drain after losing the lease never showed the message to the thread's subscribers.
  it.each(['the owner stores the queued row', 'the sender stored the queued row'] as const)(
    'shows a marked forward to its storage-backed run in flight as queued once, and tells no run it committed (%s)',
    async storedBy => {
      const pubsub = new ControlledLeasePubSub();
      // Where the run's control events go, among them the hint that a row it can claim committed.
      const runPubsub = new ControlledLeasePubSub();
      const runtime = new AgentThreadStreamRuntime();
      const agent = {
        id: 'queue-row-presented',
        stream: vi.fn(),
        __usesSharedRunLog: () => true,
        __getStreamBus: () => ({ forRun: () => ({ pubsub: runPubsub }) }),
      } as unknown as Agent<any, any, any, any>;
      const memory = new InMemoryMemory({ db: new InMemoryDB() });
      await memory.saveThread({ thread: { id: threadId, resourceId, createdAt: new Date(), updatedAt: new Date() } });
      await memory.setSignalRun({ threadId, runId: 'owner-run' });
      pubsub.owners.set(key, 'owner-run');
      runtime.registerRun(
        agent,
        createFakeThreadRun('owner-run', new Promise<void>(() => {})),
        { memory: { resource: resourceId, thread: threadId } } as any,
        pubsub,
        { signalsStore: { store: memory, threadId, resourceId } } as any,
      );
      await pubsub.flush();
      const signal = createSignal({ type: 'user-message', contents: 'shown as queued' });
      const stored = storedBy === 'the sender stored the queued row';
      if (stored) {
        await memory.enqueuePendingSignal({
          message: signal.toDBMessage({ threadId, resourceId }),
          toRunId: 'owner-run',
          queued: true,
        });
      }
      const admitted = gate();
      vi.spyOn(pubsub, 'publish').mockImplementation(async (publishTopic, event) => {
        await ControlledLeasePubSub.prototype.publish.call(pubsub, publishTopic, event);
        if (event.data?.type === 'user-message-admitted' && event.data.signalId === signal.id) admitted.release();
      });

      await pubsub.publish(topic, {
        type: 'signal-enqueued',
        data: {
          type: 'signal-enqueued',
          runId: 'owner-run',
          signal,
          sourceId: 'other-process',
          queued: true,
          ...(stored ? { stored } : {}),
        },
      });
      await admitted.promise;

      const presentations = pubsub.publishedData.filter(
        data => data?.type === 'user-message-presentation' && data.chunk?.data?.id === signal.id,
      );
      expect(presentations).toEqual([
        expect.objectContaining({
          runId: 'owner-run',
          chunk: expect.objectContaining({
            type: 'data-user-message-pending',
            data: expect.objectContaining({ metadata: expect.objectContaining({ status: 'queued' }) }),
          }),
        }),
      ]);
      expect(runPubsub.publishedData).toEqual([]);
      expect((await memory.listPendingSignals({ threadId })).map(row => row.id)).toEqual([signal.id]);
      expect(await memory.claimPendingSignals({ threadId, runId: 'owner-run', consumedIds: [] })).toEqual([]);
    },
  );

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

  async function queueToStoredRunElsewhere(send: 'queueSignal' | 'sendSignal' = 'queueSignal') {
    const pubsub = new ControlledLeasePubSub();
    // Where the run's control events go, among them the hint that a row for the run committed.
    const runPubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const enqueuePendingSignal = vi.fn().mockResolvedValue('accepted');
    const store = {
      supportsPendingSignals: true,
      pendingSignalsSharedAcrossProcesses: true,
      enqueuePendingSignal,
    };
    const memory = { storage: { getStore: async () => store } };
    const agent = {
      id: 'queue-stored-agent',
      stream: vi.fn(),
      __usesSharedRunLog: () => true,
      __getStreamBus: () => ({ forRun: () => ({ pubsub: runPubsub }) }),
      hasOwnMemory: () => true,
      __hasFixedMemory: () => true,
      getMemory: async () => memory,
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

    const queued = runtime[send](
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
    subscription.unsubscribe();
    return { agent, forward, enqueuePendingSignal, signalId: queued.signal.id, hints: runPubsub.publishedData };
  }

  it('stores a queued signal for a storage-backed run elsewhere as a queued row the run never claims', async () => {
    const { agent, forward, enqueuePendingSignal } = await queueToStoredRunElsewhere();
    expect(enqueuePendingSignal).toHaveBeenCalledTimes(1);
    expect(enqueuePendingSignal.mock.calls[0]![0]).toMatchObject({ toRunId: 'stored-winner', queued: true });
    expect(forward).toMatchObject({ runId: 'stored-winner', queued: true, stored: true });
    expect(agent.stream).not.toHaveBeenCalled();
  });

  // The hint makes the run's model request step cut a reasoning-only request short for a row its claim returns.
  it('announces a row it stores for a storage-backed run elsewhere only when the run can claim it', async () => {
    const queued = await queueToStoredRunElsewhere('queueSignal');
    expect(queued.hints).toEqual([]);

    const sent = await queueToStoredRunElsewhere('sendSignal');
    expect(sent.enqueuePendingSignal.mock.calls[0]![0]).toMatchObject({ toRunId: 'stored-winner' });
    expect(sent.enqueuePendingSignal.mock.calls[0]![0].queued).toBeUndefined();
    expect(sent.hints).toEqual([{ signalId: sent.signalId }]);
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

describe('Agent signals: queued input drained to another process after lease loss', () => {
  const resourceId = 'drain-queued-resource';
  const threadId = 'drain-queued-thread';
  const key = `${resourceId}\u0000${threadId}`;
  const topic = `agent.thread.${encodeURIComponent(resourceId)}.${encodeURIComponent(threadId)}`;

  async function drainQueuedToRemote(
    owner: 'plain' | 'stored',
    options: { failPublish?: boolean; signal?: { type: string; contents: string; tagName?: string } } = {},
  ) {
    const pubsub = new ControlledLeasePubSub();
    const runtime = new AgentThreadStreamRuntime();
    const enqueuePendingSignal = vi.fn().mockResolvedValue('accepted');
    const store = {
      supportsPendingSignals: true,
      pendingSignalsSharedAcrossProcesses: true,
      enqueuePendingSignal,
    };
    const stream = vi.fn().mockRejectedValue(new Error('ran here'));
    const agent = {
      id: `drain-queued-${owner}`,
      stream,
      ...(owner === 'plain'
        ? {}
        : {
            __usesSharedRunLog: () => true,
            hasOwnMemory: () => true,
            __hasFixedMemory: () => true,
            getMemory: async () => ({ storage: { getStore: async () => store } }),
          }),
    } as unknown as Agent<any, any, any, any>;
    let finishLocal!: () => void;
    const localFinished = new Promise<void>(resolve => (finishLocal = resolve));
    pubsub.owners.set(key, 'local-run');
    runtime.registerRun(
      agent,
      createFakeThreadRun('local-run', localFinished),
      { memory: { resource: resourceId, thread: threadId } } as any,
      pubsub,
    );
    await pubsub.flush();
    const subscription = await runtime.subscribeToThread(agent, { resourceId, threadId }, pubsub);
    const registerWinner = () =>
      pubsub.publish(topic, {
        type: 'run-registered',
        runId: 'remote-winner',
        data: {
          type: 'run-registered',
          runId: 'remote-winner',
          streamId: 'remote-winner-stream',
          agentId: agent.id,
          signalsStored: true,
          sourceId: 'other-process',
        },
      });
    const queued = runtime.queueSignal(
      agent,
      (options.signal ?? { type: 'user-message', contents: 'queued behind local run' }) as any,
      { resourceId, threadId, ifIdle: { streamOptions: {} } },
      pubsub,
    );
    await queued.accepted;

    pubsub.transferLeaseWait = new Promise<void>(resolve => {
      pubsub.onTransferLease = () => {
        pubsub.owners.set(key, 'remote-winner');
        // The winner registers as it takes the thread, after the local run ended.
        void (owner === 'plain' ? Promise.resolve() : registerWinner().then(() => pubsub.flush())).then(resolve);
      };
    });
    pubsub.denyLeaseAcquisition = true;
    let rejectedOnce = false;
    if (options.failPublish) {
      const publish = pubsub.publish.bind(pubsub);
      pubsub.publish = (async (t: string, event: any) => {
        if (!rejectedOnce && event?.data?.type === 'signal-enqueued' && event.data.signal?.id === queued.signal.id) {
          rejectedOnce = true;
          throw new Error('signal-enqueued publish failed');
        }
        return publish(t, event);
      }) as typeof pubsub.publish;
    }
    finishLocal();
    await waitForCondition(
      () =>
        enqueuePendingSignal.mock.calls.length > 0 ||
        pubsub.publishedData.some(d => d?.type === 'signal-enqueued' && d.signal?.id === queued.signal.id),
    );
    const forward = pubsub.publishedData.find(d => d?.type === 'signal-enqueued' && d.signal?.id === queued.signal.id);
    subscription.unsubscribe();
    return { runtime, pubsub, queued, forward, enqueuePendingSignal, stream, rejectedOnce: () => rejectedOnce };
  }

  it('marks queued input it drains to a plain run elsewhere', async () => {
    const { forward, enqueuePendingSignal, stream } = await drainQueuedToRemote('plain');
    expect(forward).toMatchObject({ runId: 'remote-winner', queued: true });
    expect(enqueuePendingSignal).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
  });

  it('marks queued input it drains to a run elsewhere it has not seen register, leaving the row to the owner', async () => {
    const { forward, enqueuePendingSignal } = await drainQueuedToRemote('stored');
    expect(forward).toMatchObject({ runId: 'remote-winner', queued: true });
    expect(enqueuePendingSignal).not.toHaveBeenCalled();
  });

  it('puts a queued signal back at the front of the queue when its drained forward fails to publish', async () => {
    const { pubsub, queued, stream, rejectedOnce } = await drainQueuedToRemote('plain', {
      failPublish: true,
      signal: { type: 'notification', tagName: 'background-task', contents: 'task finished' },
    });
    await waitForCondition(() => rejectedOnce());
    // The kept signal is handed to the owner again instead of being dropped.
    const forwards = () =>
      pubsub.publishedData.filter(d => d?.type === 'signal-enqueued' && d.signal?.id === queued.signal.id).length;
    await waitForCondition(() => forwards() === 1);
    expect(pubsub.publishedData.find(d => d?.type === 'signal-enqueued')).toMatchObject({ queued: true });
    expect(stream).not.toHaveBeenCalled();
    expect(queued.signal.id).toBeDefined();
  });
});

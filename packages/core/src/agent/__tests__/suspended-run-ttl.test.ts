/**
 * Bounded in-memory retention for suspended agent runs.
 *
 * A run that suspends (tool approval, `ask_user`, any `suspend()`) keeps its
 * `AgentThreadStreamRuntime` record warm: the record blocks the thread and backs
 * subscriber replay, and a same-instance resume reattaches to it. Nothing used to
 * bound that record's lifetime, so an abandoned suspend — or a resume that landed on
 * another instance — retained the full in-memory transcript until the process exited.
 *
 * These tests cover the lifetime bound: the lazy sweep on registration evicts records
 * parked longer than `MASTRA_SUSPENDED_RUN_TTL_MS`, frees the local state that record
 * held (active slot, resumable marker, lease renewal), and leaves everything else
 * alone — fresh suspensions, long-running runs, the newer stream of a run that was
 * already resumed, and the cross-process lease itself, which another instance may
 * have taken over by resuming the same run.
 *
 * The runtime reads its TTL once at module load, so the knob is set in a hoisted block
 * (before the module graph is imported) — a short TTL lets these tests pin the sweep's
 * boundary exactly. Virtual time is advanced around the sweeping registration the same
 * way `runscope-leak.test.ts` advances past the internal-workflow TTL.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitterPubSub } from '../../events/event-emitter';
import type { PubSub } from '../../events/pubsub';
import type { Event } from '../../events/types';
import { UnixSocketPubSub } from '../../events/unix-socket-pubsub';
import type { MastraModelOutput } from '../../stream/base/output';
import { Agent } from '../agent';
import { AgentThreadStreamRuntime, agentThreadStreamRuntime } from '../thread-stream-runtime';
import { itOnLease } from './on-thread-lease';
import { createTextStreamModel, readNextRunWithParts, withTimeout } from './signals-test-utils';

const { SUSPENDED_RUN_TTL_MS, LEASE_RENEW_INTERVAL_MS } = vi.hoisted(() => {
  const ttlMs = 60_000;
  process.env.MASTRA_SUSPENDED_RUN_TTL_MS = String(ttlMs);
  // Renewal is what keeps an abandoned lease alive; shrink the interval so a test
  // can watch it tick without waiting the production five seconds for each one.
  const renewIntervalMs = 20;
  process.env.MASTRA_AGENT_THREAD_LEASE_RENEW_INTERVAL_MS = String(renewIntervalMs);
  return { SUSPENDED_RUN_TTL_MS: ttlMs, LEASE_RENEW_INTERVAL_MS: renewIntervalMs };
});
// Vitest reuses a worker process across test files, so leave the default TTL in place
// for whichever file this worker picks up next.
afterAll(() => {
  delete process.env.MASTRA_SUSPENDED_RUN_TTL_MS;
  delete process.env.MASTRA_AGENT_THREAD_LEASE_RENEW_INTERVAL_MS;
});

// Mirrors the runtime's thread key + topic encoding: how a subscriber on another
// instance finds a given thread's events.
const AGENT_THREAD_KEY_SEPARATOR = '\u0000';
const threadKey = (resourceId: string, threadId: string) => [resourceId, threadId].join(AGENT_THREAD_KEY_SEPARATOR);
const threadTopic = (resourceId: string, threadId: string) =>
  `agent.thread-stream.${encodeURIComponent(threadKey(resourceId, threadId))}`;

const RESOURCE_ID = 'resource-1';
const fakeAgent = { id: 'ttl-test-agent', abortRunStream: () => true } as unknown as Agent<any, any, any, any>;

/**
 * Minimal stand-in for the run output `registerRun` consumes: a run id, a live
 * `status`, a `fullStream` the runtime's broadcast tee pumps, and a completion
 * promise. Suspension is driven part-by-part so the runtime marks the run
 * suspending from the stream (as a real approval/suspend tool call does) rather
 * than from test-only state.
 */
function createFakeRun(runId: string) {
  let status: 'running' | 'suspended' | 'success' = 'running';
  let streamController!: ReadableStreamDefaultController<unknown>;
  let finish!: () => void;
  const finished = new Promise<void>(resolve => {
    finish = resolve;
  });

  const output = {
    runId,
    get status() {
      return status;
    },
    fullStream: new ReadableStream<unknown>({
      start(controller) {
        streamController = controller;
      },
    }),
    _waitUntilFinished: () => finished,
  } as unknown as MastraModelOutput<unknown>;

  return {
    output,
    emitSuspendPart(toolCallId = `${runId}-call`) {
      streamController.enqueue({
        type: 'tool-call-suspended',
        payload: { toolCallId, toolName: 'askUser' },
      });
    },
    emitFinishPart() {
      streamController.enqueue({ type: 'finish', finishReason: 'stop' });
    },
    /** Park the way a durable run does: suspended, with its stream left open. */
    parkWithStreamOpen() {
      status = 'suspended';
      finish();
    },
    settle(finalStatus: 'suspended' | 'success') {
      status = finalStatus;
      streamController.close();
      finish();
    },
  };
}

type FakeRun = ReturnType<typeof createFakeRun>;

/** Records everything the runtime publishes for one thread, for event assertions. */
async function watchThread(pubsub: PubSub, threadId: string) {
  const events: Event[] = [];
  await pubsub.subscribe(threadTopic(RESOURCE_ID, threadId), event => {
    events.push(event);
  });
  return {
    has: (type: string, runId: string) => events.some(event => event.type === type && event.runId === runId),
    find: (type: string, runId: string) => events.find(event => event.type === type && event.runId === runId),
    waitFor: (type: string, runId: string) =>
      vi.waitFor(() => expect(events.some(event => event.type === type && event.runId === runId)).toBe(true)),
  };
}

type ThreadWatcher = Awaited<ReturnType<typeof watchThread>>;

/** Let anything the sweep publishes reach its subscribers before asserting it did not. */
const flushPublishes = () => new Promise(resolve => setTimeout(resolve, 0));

describe('suspended run in-memory TTL', () => {
  let runtime: AgentThreadStreamRuntime;
  let pubsub: EventEmitterPubSub;
  let releaseLease: ReturnType<typeof vi.spyOn>;
  let renewLease: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    runtime = new AgentThreadStreamRuntime();
    pubsub = new EventEmitterPubSub();
    releaseLease = vi.spyOn(pubsub, 'releaseLease');
    renewLease = vi.spyOn(pubsub, 'renewLease');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await pubsub.close();
  });

  /** Start a run on `threadId` and drive it to a suspended, thread-blocking record. */
  async function registerSuspendedRun(
    runId: string,
    threadId: string,
    watcher: ThreadWatcher,
    target: PubSub = pubsub,
  ) {
    const run = createFakeRun(runId);
    await runtime.registerRun(fakeAgent, run.output, { memory: { thread: threadId, resource: RESOURCE_ID } }, target, {
      continuation: 'across-suspension',
    });

    // Let the broadcast tee publish the suspend part before the run settles, so the
    // runtime sees the suspension the same way it does in production: marked from
    // the stream first, parked when the stream finishes.
    run.emitSuspendPart();
    await watcher.waitFor('stream-part', runId);
    run.settle('suspended');
    await watcher.waitFor('run-suspended', runId);

    expect(runtime.getResumableThreadRun({ threadId, resourceId: RESOURCE_ID, runId }, target)).toEqual({
      runId,
      toolCallId: `${runId}-call`,
    });
    return run;
  }

  /**
   * Age every parked record by `elapsedMs`, then fire the registration that sweeps —
   * a run on an unrelated thread will do, since the registry is per-process. Real
   * timers are restored before the assertions so the runtime's own async plumbing
   * (and `vi.waitFor`) runs unfaked.
   */
  async function sweepAfter(
    elapsedMs: number,
    threadId = 'sweep-trigger-thread',
    target: PubSub = pubsub,
  ): Promise<FakeRun> {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.now() });
    vi.setSystemTime(Date.now() + elapsedMs);
    try {
      const run = createFakeRun(`sweeper-${threadId}`);
      await runtime.registerRun(fakeAgent, run.output, { memory: { thread: threadId, resource: RESOURCE_ID } }, target);
      return run;
    } finally {
      vi.useRealTimers();
    }
  }

  it('evicts a suspended run once it has been parked past the TTL', async () => {
    const watcher = await watchThread(pubsub, 'thread-1');
    await registerSuspendedRun('run-1', 'thread-1', watcher);
    const didPublishTerminal = runtime.captureThreadRunTerminalPublish('run-1', pubsub);

    await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);

    expect(didPublishTerminal?.()).toBe(false);
    expect(
      runtime.getResumableThreadRun({ threadId: 'thread-1', resourceId: RESOURCE_ID, runId: 'run-1' }, pubsub),
    ).toBeUndefined();
    expect(runtime.getActiveThreadRunId({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBeUndefined();
    // The thread must read idle again, otherwise the abandoned suspend keeps
    // blocking every follow-up turn on it.
    expect(runtime.getThreadState({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('idle');
  });

  it('keeps a suspended run warm for same-instance resume within the TTL', async () => {
    const watcher = await watchThread(pubsub, 'thread-1');
    await registerSuspendedRun('run-1', 'thread-1', watcher);

    await sweepAfter(SUSPENDED_RUN_TTL_MS - 1_000);

    expect(
      runtime.getResumableThreadRun({ threadId: 'thread-1', resourceId: RESOURCE_ID, runId: 'run-1' }, pubsub),
    ).toEqual({
      runId: 'run-1',
      toolCallId: 'run-1-call',
    });
    expect(runtime.getActiveThreadRunId({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('run-1');
    expect(runtime.getThreadState({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('active');
    expect(releaseLease).not.toHaveBeenCalledWith(threadKey(RESOURCE_ID, 'thread-1'), 'run-1');
    expect(watcher.has('run-completed', 'run-1')).toBe(false);
  });

  it('evicts without releasing the lease or announcing the run finished', async () => {
    const watcher = await watchThread(pubsub, 'thread-1');
    await registerSuspendedRun('run-1', 'thread-1', watcher);

    await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
    await flushPublishes();

    // An expiring record only proves this instance dropped its warm state. Another
    // instance may have resumed the same run and taken the lease, so releasing it
    // here — or telling subscribers the run completed — would cut that resume off
    // mid-flight. An abandoned lease expires on its own once renewal stops.
    expect(releaseLease).not.toHaveBeenCalledWith(threadKey(RESOURCE_ID, 'thread-1'), 'run-1');
    expect(watcher.has('run-completed', 'run-1')).toBe(false);
  });

  it('stops renewing the evicted run’s lease, so an abandoned one expires on its own', async () => {
    const watcher = await watchThread(pubsub, 'thread-1');
    await registerSuspendedRun('run-1', 'thread-1', watcher);

    // While the record is warm, the runtime keeps the thread owned: that renewal is
    // the only reason an abandoned lease could outlive its 15s TTL.
    await vi.waitFor(() =>
      expect(renewLease).toHaveBeenCalledWith(threadKey(RESOURCE_ID, 'thread-1'), 'run-1', 15_000),
    );

    await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);

    renewLease.mockClear();
    await new Promise(resolve => setTimeout(resolve, LEASE_RENEW_INTERVAL_MS * 4));
    expect(renewLease).not.toHaveBeenCalled();
  });

  describe('sending to the thread while the evicted run still holds its lease', () => {
    const sendToThread = (agent: Agent<any, any, any, any>, threadId = 'thread-1') =>
      runtime.sendSignal(
        agent,
        { type: 'user-message', contents: 'hello again' },
        { resourceId: RESOURCE_ID, threadId, ifIdle: { behavior: 'wake' } },
        pubsub,
      ).accepted;

    function createWakeableAgent(runId: string) {
      const run = createFakeRun(runId);
      const stream = vi.fn(async () => run.output);
      return { agent: { id: 'ttl-test-agent', stream } as unknown as Agent<any, any, any, any>, stream, run };
    }

    it('reports the thread blocked instead of acknowledging a delivery nothing consumes', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const { agent, stream } = createWakeableAgent('run-2');

      // The sweep kept run-1's lease (see above), so this send loses it to run-1. No
      // run here or elsewhere consumes a signal forwarded to it, so `deliver` would
      // silently drop the message.
      await expect(sendToThread(agent)).resolves.toEqual({
        action: 'blocked',
        reason: 'thread-blocked',
        runId: 'run-1',
      });
      await flushPublishes();
      expect(watcher.has('signal-enqueued', 'run-1')).toBe(false);
      expect(stream).not.toHaveBeenCalled();
    });

    it('reports blocked when this instance claimed the thread and the claimed owner loses the lease', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const owner = createWakeableAgent('run-2');
      const claim = await runtime.claimThreadOwnership(
        owner.agent,
        { resourceId: RESOURCE_ID, threadId: 'thread-1' },
        pubsub,
      );
      expect(claim.claimed).toBe(true);

      // The claimed owner runs the wake itself, then loses the thread lease to the
      // swept run-1. Forwarding to run-1 would drop the message just like the
      // unclaimed path.
      try {
        await expect(sendToThread(createWakeableAgent('run-3').agent)).resolves.toEqual({
          action: 'blocked',
          reason: 'thread-blocked',
          runId: 'run-1',
        });
        await flushPublishes();
        expect(watcher.has('signal-enqueued', 'run-1')).toBe(false);
        expect(owner.stream).not.toHaveBeenCalled();
      } finally {
        claim.unsubscribe();
      }
    });

    // The sender is a separate runtime on its own `UnixSocketPubSub` client, so the
    // claimed owner's verdict reaches it only as an `idle-signal-rejected` reply
    // encoded over the socket, and both instances read the thread lease from the
    // socket's shared lease files.
    describe.runIf(process.platform !== 'win32')('from a sender on another instance over UnixSocketPubSub', () => {
      let tempDir: string;
      let ownerPubSub: UnixSocketPubSub;
      let senderPubSub: UnixSocketPubSub;
      let senderRuntime: AgentThreadStreamRuntime;

      beforeEach(async () => {
        tempDir = await mkdtemp(join(tmpdir(), 'mastra-swept-run-send-'));
        const socketPath = join(tempDir, 'signals.sock');
        ownerPubSub = new UnixSocketPubSub(socketPath);
        senderPubSub = new UnixSocketPubSub(socketPath);
        senderRuntime = new AgentThreadStreamRuntime();
      });

      afterEach(async () => {
        await Promise.allSettled([ownerPubSub.close(), senderPubSub.close()]);
        await rm(tempDir, { recursive: true, force: true });
      });

      const sendFromSender = (agent: Agent<any, any, any, any>, attributes?: Record<string, string>) =>
        senderRuntime.sendSignal(
          agent,
          { type: 'user-message', contents: 'hello from another instance', attributes },
          { resourceId: RESOURCE_ID, threadId: 'thread-1', ifIdle: { behavior: 'wake', requireClaimedOwner: true } },
          senderPubSub,
        ).accepted;

      it('reports blocked when the claimed owner loses the lease to the swept run', async () => {
        const watcher = await watchThread(ownerPubSub, 'thread-1');
        await registerSuspendedRun('run-1', 'thread-1', watcher, ownerPubSub);
        const sweeper = await sweepAfter(SUSPENDED_RUN_TTL_MS + 1, undefined, ownerPubSub);
        const owner = createWakeableAgent('run-2');
        const claim = await runtime.claimThreadOwnership(
          owner.agent,
          { resourceId: RESOURCE_ID, threadId: 'thread-1' },
          ownerPubSub,
        );
        expect(claim.claimed).toBe(true);
        const sender = createWakeableAgent('run-3');

        try {
          await expect(sendFromSender(sender.agent)).resolves.toEqual({
            action: 'blocked',
            reason: 'thread-blocked',
            runId: 'run-1',
          });
          await flushPublishes();
          expect(watcher.has('signal-enqueued', 'run-1')).toBe(false);
          expect(owner.stream).not.toHaveBeenCalled();
          expect(sender.stream).not.toHaveBeenCalled();
        } finally {
          claim.unsubscribe();
          sweeper.settle('success');
        }
      });

      it('reports blocked to a duplicate that waits on the first attempt', async () => {
        const watcher = await watchThread(ownerPubSub, 'thread-1');
        await registerSuspendedRun('run-1', 'thread-1', watcher, ownerPubSub);
        const sweeper = await sweepAfter(SUSPENDED_RUN_TTL_MS + 1, undefined, ownerPubSub);
        const owner = createWakeableAgent('run-2');
        const claim = await runtime.claimThreadOwnership(
          owner.agent,
          { resourceId: RESOURCE_ID, threadId: 'thread-1' },
          ownerPubSub,
        );
        expect(claim.claimed).toBe(true);
        const sender = createWakeableAgent('run-3');
        const attributes = { messageId: 'message-1', sourcePeerId: 'peer-1' };
        const blocked = { action: 'blocked', reason: 'thread-blocked', runId: 'run-1' };

        // Hold the first attempt's lease check until the duplicate has reached the owner.
        const acquireLease = ownerPubSub.acquireLease.bind(ownerPubSub);
        let releaseLease!: () => void;
        const leaseHeld = new Promise<void>(resolve => (releaseLease = resolve));
        const lease = vi.spyOn(ownerPubSub, 'acquireLease').mockImplementation(async (...args) => {
          await leaseHeld;
          return acquireLease(...args);
        });

        try {
          const first = sendFromSender(sender.agent, attributes);
          await vi.waitFor(() => expect(lease).toHaveBeenCalled());
          const duplicate = sendFromSender(sender.agent, attributes);
          await new Promise(resolve => setTimeout(resolve, 200));
          releaseLease();
          await expect(Promise.all([first, duplicate])).resolves.toEqual([blocked, blocked]);
          expect(owner.stream).not.toHaveBeenCalled();
        } finally {
          releaseLease();
          claim.unsubscribe();
          sweeper.settle('success');
        }
      });

      it('still delivers through the claimed owner when no swept run holds the lease', async () => {
        const owner = createWakeableAgent('run-2');
        const claim = await runtime.claimThreadOwnership(
          owner.agent,
          { resourceId: RESOURCE_ID, threadId: 'thread-1' },
          ownerPubSub,
        );
        expect(claim.claimed).toBe(true);
        const sender = createWakeableAgent('run-3');

        try {
          await expect(sendFromSender(sender.agent)).resolves.toMatchObject({ action: 'deliver' });
          expect(owner.stream).toHaveBeenCalledTimes(1);
          expect(sender.stream).not.toHaveBeenCalled();
        } finally {
          claim.unsubscribe();
          owner.run.settle('success');
        }
      });
    });

    it('wakes a new run once the abandoned lease is gone', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const { agent, stream, run } = createWakeableAgent('run-2');

      // Stand-in for the abandoned lease expiring on its own.
      await pubsub.releaseLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1');

      const accepted = await sendToThread(agent);
      expect(accepted).toMatchObject({ action: 'wake' });
      expect(stream).toHaveBeenCalledTimes(1);
      run.settle('success');
    });

    itOnLease('reports a finished background task once the swept lease clears, instead of dropping it', async () => {
      // The finish report is the one sender that can't ask again: nothing retries it later.
      // While the swept run still holds the lease, both the wake and the queued fallback come
      // back blocked; the report has to wait for the lease to clear and then wake the thread.
      runtime = agentThreadStreamRuntime;
      runtime.resetForTests();
      try {
        const watcher = await watchThread(pubsub, 'thread-1');
        await registerSuspendedRun('run-1', 'thread-1', watcher);
        await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
        const agent = new Agent({
          id: 'ttl-report-agent',
          name: 'TTL Report Agent',
          instructions: 'Test',
          model: createTextStreamModel('the task finished'),
          pubsub,
        });
        const subscription = await agent.subscribeToThread({ resourceId: RESOURCE_ID, threadId: 'thread-1' });
        const nextRun = readNextRunWithParts(subscription.stream[Symbol.asyncIterator]());
        const acquireLease = vi.spyOn(pubsub, 'acquireLease');
        try {
          const report = agent.__notifyBackgroundTaskFinished({
            resourceId: RESOURCE_ID,
            threadId: 'thread-1',
            taskId: 'task-1',
            toolCallId: 'call-1',
            toolName: 'research',
            status: 'completed',
          });
          // The wake and at least one queued attempt lost the lease to the swept run.
          await vi.waitFor(() => expect(acquireLease.mock.calls.length).toBeGreaterThanOrEqual(2));
          // Stand-in for the abandoned lease expiring on its own.
          await pubsub.releaseLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1');
          await report;

          const woken = await withTimeout(nextRun, 'Timed out waiting for the background-task report run');
          expect(woken.value.text).toBe('the task finished');
          const notice = woken.value.parts.find((part: any) => part.type === 'data-signal');
          expect(notice?.data).toMatchObject({ attributes: { taskId: 'task-1', status: 'completed' } });
        } finally {
          subscription.unsubscribe();
        }
      } finally {
        runtime.resetForTests();
      }
    });

    it('reports blocked when the swept run’s registration is redelivered to a thread subscriber', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const { agent, stream } = createWakeableAgent('run-2');
      const registration = watcher.find('run-registered', 'run-1')!;

      const subscription = await runtime.subscribeToThread(
        agent,
        { resourceId: RESOURCE_ID, threadId: 'thread-1' },
        pubsub,
      );
      try {
        // A broker that redelivers backlog to a new subscriber hands it run-1's
        // registration while run-1 still holds the lease. That must not restore the
        // evicted run as active, or the send takes the active-run path and
        // acknowledges a delivery nothing consumes.
        await pubsub.publish(threadTopic(RESOURCE_ID, 'thread-1'), {
          type: registration.type,
          runId: registration.runId,
          data: registration.data,
        });
        await flushPublishes();
        await flushPublishes();
        expect(runtime.getActiveThreadRunId({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBeUndefined();
        await expect(sendToThread(agent)).resolves.toEqual({
          action: 'blocked',
          reason: 'thread-blocked',
          runId: 'run-1',
        });
        await flushPublishes();
        expect(watcher.has('signal-enqueued', 'run-1')).toBe(false);
        expect(stream).not.toHaveBeenCalled();
      } finally {
        subscription.unsubscribe();
      }
    });

    it('reports blocked when a queued message targets a swept run a stream part restored as active', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const { agent, stream } = createWakeableAgent('run-2');
      const part = watcher.find('stream-part', 'run-1')!;

      const subscription = await runtime.subscribeToThread(
        agent,
        { resourceId: RESOURCE_ID, threadId: 'thread-1' },
        pubsub,
      );
      try {
        // A retained stream part for run-1 restores it as active while it still holds
        // the lease. A queued message must not wait on a run that never finishes here.
        await pubsub.publish(threadTopic(RESOURCE_ID, 'thread-1'), {
          type: part.type,
          runId: part.runId,
          data: { ...part.data, sourceId: 'other-instance' },
        });
        await flushPublishes();
        await flushPublishes();
        expect(runtime.getActiveThreadRunId({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('run-1');

        const queued = runtime.queueSignal(
          agent,
          { type: 'user-message', contents: 'queued while swept' },
          { resourceId: RESOURCE_ID, threadId: 'thread-1' },
          pubsub,
        );
        await expect(queued.accepted).resolves.toEqual({
          action: 'blocked',
          reason: 'thread-blocked',
          runId: 'run-1',
        });
        await flushPublishes();
        expect(watcher.has('signal-enqueued', 'run-1')).toBe(false);
        expect(stream).not.toHaveBeenCalled();
      } finally {
        subscription.unsubscribe();
      }
    });

    it('forwards to the swept run once another instance registers its resume', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      const sweptAt = Date.now() + SUSPENDED_RUN_TTL_MS + 1;
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const { agent, stream } = createWakeableAgent('run-2');
      const registration = watcher.find('run-registered', 'run-1')!;

      const subscription = await runtime.subscribeToThread(
        agent,
        { resourceId: RESOURCE_ID, threadId: 'thread-1' },
        pubsub,
      );
      try {
        // Another instance resumed run-1 under the kept lease after the sweep and announced it.
        vi.useFakeTimers({ shouldAdvanceTime: true, now: sweptAt + 1_000 });
        await pubsub.acquireLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1', 15_000);
        await pubsub.publish(threadTopic(RESOURCE_ID, 'thread-1'), {
          type: registration.type,
          runId: registration.runId,
          data: { ...registration.data, sourceId: 'other-instance', streamId: 'run-1-resumed' },
        });
        await vi.waitFor(() =>
          expect(runtime.getActiveThreadRunId({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('run-1'),
        );
        await expect(sendToThread(agent)).resolves.toEqual({ action: 'deliver', runId: 'run-1' });
        await watcher.waitFor('signal-enqueued', 'run-1');
        expect(stream).not.toHaveBeenCalled();
      } finally {
        subscription.unsubscribe();
      }
    });

    it('keeps a subscriber reading another instance’s resume of the run the sweep drops', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      const { agent } = createWakeableAgent('run-2');
      const registration = watcher.find('run-registered', 'run-1')!;

      const subscription = await runtime.subscribeToThread(
        agent,
        { resourceId: RESOURCE_ID, threadId: 'thread-1' },
        pubsub,
      );
      const texts: string[] = [];
      let finished = false;
      const reading = (async () => {
        for await (const part of subscription.stream as AsyncIterable<any>) {
          if (part?.runId !== 'run-1') continue;
          if (part.type === 'text-delta') texts.push(part.payload.text);
          if (part.type === 'finish') {
            finished = true;
            return;
          }
        }
      })();
      const publishResumedPart = (part: unknown) =>
        pubsub.publish(threadTopic(RESOURCE_ID, 'thread-1'), {
          type: 'stream-part',
          runId: 'run-1',
          data: { type: 'stream-part', runId: 'run-1', streamId: 'run-1-resumed', part, sourceId: 'other-instance' },
        });
      try {
        // Another instance resumed run-1 while this instance still holds its parked record.
        await pubsub.acquireLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1', 15_000);
        await pubsub.publish(threadTopic(RESOURCE_ID, 'thread-1'), {
          type: registration.type,
          runId: registration.runId,
          data: { ...registration.data, sourceId: 'other-instance', streamId: 'run-1-resumed' },
        });
        await publishResumedPart({ type: 'text-delta', payload: { text: 'before-sweep' } });
        await vi.waitFor(() => expect(texts).toEqual(['before-sweep']));

        await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
        await publishResumedPart({ type: 'text-delta', payload: { text: 'after-sweep' } });
        await publishResumedPart({ type: 'finish', finishReason: 'stop' });

        await vi.waitFor(() => expect(finished).toBe(true));
        expect(texts).toEqual(['before-sweep', 'after-sweep']);
      } finally {
        subscription.unsubscribe();
        await reading;
      }
    });

    it('moves a subscriber that queued the dropped run before reading it on to the next run', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      const run1 = createFakeRun('run-1');
      await runtime.registerRun(
        fakeAgent,
        run1.output,
        { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
        pubsub,
        { continuation: 'across-suspension' },
      );
      run1.emitSuspendPart();
      await watcher.waitFor('stream-part', 'run-1');
      run1.parkWithStreamOpen();
      await watcher.waitFor('run-suspended', 'run-1');
      const { agent } = createWakeableAgent('run-2');

      // The subscriber queues the parked run but does not start reading until after the sweep.
      const subscription = await runtime.subscribeToThread(
        agent,
        { resourceId: RESOURCE_ID, threadId: 'thread-1' },
        pubsub,
      );
      let finished = false;
      try {
        await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
        await pubsub.releaseLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1');
        const reading = (async () => {
          for await (const part of subscription.stream as AsyncIterable<any>) {
            if (part?.runId === 'run-2' && part.type === 'finish') {
              finished = true;
              return;
            }
          }
        })();
        const run2 = createFakeRun('run-2');
        await runtime.registerRun(
          fakeAgent,
          run2.output,
          { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
          pubsub,
        );
        run2.emitFinishPart();
        run2.settle('success');

        await vi.waitFor(() => expect(finished).toBe(true));
        subscription.unsubscribe();
        await reading;
      } finally {
        subscription.unsubscribe();
      }
    });

    describe('a subscriber that queued the parked run before reading it', () => {
      /** Park run-1 with its stream open and subscribe to its thread without reading. */
      async function parkAndSubscribeLazily(watcher: ThreadWatcher) {
        const run1 = createFakeRun('run-1');
        await runtime.registerRun(
          fakeAgent,
          run1.output,
          { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
          pubsub,
          { continuation: 'across-suspension' },
        );
        run1.emitSuspendPart();
        await watcher.waitFor('stream-part', 'run-1');
        run1.parkWithStreamOpen();
        await watcher.waitFor('run-suspended', 'run-1');
        const { agent } = createWakeableAgent('run-2');
        return runtime.subscribeToThread(agent, { resourceId: RESOURCE_ID, threadId: 'thread-1' }, pubsub);
      }

      /** Start reading the subscription; `finished()` turns true at run-2's finish. */
      const startReading = (subscription: Awaited<ReturnType<typeof parkAndSubscribeLazily>>) => {
        let finished = false;
        const reading = (async () => {
          for await (const part of subscription.stream as AsyncIterable<any>) {
            if (part?.runId === 'run-2' && part.type === 'finish') {
              finished = true;
              return;
            }
          }
        })();
        return {
          reading,
          finished: () => finished,
        };
      };

      it('ends it with an abort once it is aborted while parked', async () => {
        const watcher = await watchThread(pubsub, 'thread-1');
        const subscription = await parkAndSubscribeLazily(watcher);
        try {
          expect(runtime.abortRun('run-1', pubsub)).toBe(true);
          await watcher.waitFor('run-aborted', 'run-1');
          const run2 = createFakeRun('run-2');
          await runtime.registerRun(
            fakeAgent,
            run2.output,
            { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
            pubsub,
          );
          const seen: string[] = [];
          let finished = false;
          const reading = (async () => {
            for await (const part of subscription.stream as AsyncIterable<any>) {
              if (part?.type === 'abort' || part?.type === 'finish') seen.push(`${part.type}:${part.runId}`);
              if (part?.runId === 'run-2' && part.type === 'finish') {
                finished = true;
                return;
              }
            }
          })();
          run2.emitFinishPart();
          run2.settle('success');

          await vi.waitFor(() => expect(finished).toBe(true));
          expect(seen).toEqual(['abort:run-1', 'finish:run-2']);
          subscription.unsubscribe();
          await reading;
        } finally {
          subscription.unsubscribe();
        }
      });

      it('skips it once a later local run takes the thread over', async () => {
        const watcher = await watchThread(pubsub, 'thread-1');
        const subscription = await parkAndSubscribeLazily(watcher);
        try {
          const run2 = createFakeRun('run-2');
          await runtime.registerRun(
            fakeAgent,
            run2.output,
            { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
            pubsub,
          );
          const { reading, finished } = startReading(subscription);
          run2.emitFinishPart();
          run2.settle('success');

          await vi.waitFor(() => expect(finished()).toBe(true));
          subscription.unsubscribe();
          await reading;
        } finally {
          subscription.unsubscribe();
        }
      });

      it('skips it once another runtime runs the thread to an end', async () => {
        const watcher = await watchThread(pubsub, 'thread-1');
        const subscription = await parkAndSubscribeLazily(watcher);
        const otherRuntime = new AgentThreadStreamRuntime();
        try {
          const run2 = createFakeRun('run-2');
          await otherRuntime.registerRun(
            fakeAgent,
            run2.output,
            { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
            pubsub,
          );
          run2.emitFinishPart();
          run2.settle('success');
          await watcher.waitFor('run-completed', 'run-2');
          await vi.waitFor(() =>
            expect(runtime.getActiveThreadRunId({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).not.toBe(
              'run-1',
            ),
          );
          const { reading, finished } = startReading(subscription);

          await vi.waitFor(() => expect(finished()).toBe(true));
          subscription.unsubscribe();
          await reading;
        } finally {
          subscription.unsubscribe();
        }
      });
    });

    it('still forwards to a lease owner the sweep did not evict', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      // Another instance owns the thread under a run this one never swept.
      await pubsub.releaseLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1');
      await pubsub.acquireLease(threadKey(RESOURCE_ID, 'thread-1'), 'remote-run', 15_000);
      const { agent, stream } = createWakeableAgent('run-2');

      await expect(sendToThread(agent)).resolves.toEqual({ action: 'deliver', runId: 'remote-run' });
      await watcher.waitFor('signal-enqueued', 'remote-run');
      expect(stream).not.toHaveBeenCalled();
    });

    it('forwards to the swept run again once its lease TTL has passed since the sweep', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const sweptAt = Date.now() + SUSPENDED_RUN_TTL_MS + 1;
      const { agent, stream } = createWakeableAgent('run-2');

      // Still owned by run-1 a full lease TTL after the sweep: some instance (not this
      // one) resumed it and keeps renewing, so it is live and forwarding is right.
      vi.useFakeTimers({ shouldAdvanceTime: true, now: sweptAt + 15_001 });
      await pubsub.acquireLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1', 15_000);

      await expect(sendToThread(agent)).resolves.toEqual({ action: 'deliver', runId: 'run-1' });
      expect(stream).not.toHaveBeenCalled();
    });

    it('keeps reporting blocked while a renewal that was in flight at sweep time holds the lease', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);

      // Hold the next renewal open across the sweep, as a slow lease backend would.
      let landRenewal!: (renewed: boolean) => void;
      renewLease.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            landRenewal = resolve;
          }),
      );
      await vi.waitFor(() => expect(landRenewal).toBeTypeOf('function'));

      const sweptAt = Date.now() + SUSPENDED_RUN_TTL_MS + 1;
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const { agent, stream } = createWakeableAgent('run-2');

      // The renewal lands 10s after the sweep and extends the lease from then.
      vi.useFakeTimers({ shouldAdvanceTime: true, now: sweptAt + 10_000 });
      await pubsub.acquireLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1', 15_000);
      landRenewal(true);
      await Promise.resolve();
      await Promise.resolve();

      // Past one lease TTL from the sweep, but the abandoned lease is still held.
      vi.setSystemTime(sweptAt + 20_000);
      await expect(sendToThread(agent)).resolves.toEqual({
        action: 'blocked',
        reason: 'thread-blocked',
        runId: 'run-1',
      });
      expect(stream).not.toHaveBeenCalled();
    });
    it('keeps reporting blocked while a renewal from before the sweep is still pending a lease TTL later', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);

      // The lease backend applied this renewal but its response has not arrived yet.
      let landRenewal!: (renewed: boolean) => void;
      renewLease.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            landRenewal = resolve;
          }),
      );
      await vi.waitFor(() => expect(landRenewal).toBeTypeOf('function'));

      const sweptAt = Date.now() + SUSPENDED_RUN_TTL_MS + 1;
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const { agent, stream } = createWakeableAgent('run-2');

      vi.useFakeTimers({ shouldAdvanceTime: true, now: sweptAt + 20_000 });
      await pubsub.acquireLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1', 15_000);
      // A later sweep must not prune the marker while that renewal is outstanding.
      await registerSuspendedRun('run-3', 'thread-3', await watchThread(pubsub, 'thread-3'));

      await expect(sendToThread(agent)).resolves.toEqual({
        action: 'blocked',
        reason: 'thread-blocked',
        runId: 'run-1',
      });
      expect(stream).not.toHaveBeenCalled();
      landRenewal(true);
    });

    it('keeps reporting blocked when another instance registration predates the sweep', async () => {
      const watcher = await watchThread(pubsub, 'thread-1');
      await registerSuspendedRun('run-1', 'thread-1', watcher);
      const sweptAt = Date.now() + SUSPENDED_RUN_TTL_MS + 1;
      await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);
      const { agent, stream } = createWakeableAgent('run-2');
      const registration = watcher.find('run-registered', 'run-1')!;

      const subscription = await runtime.subscribeToThread(
        agent,
        { resourceId: RESOURCE_ID, threadId: 'thread-1' },
        pubsub,
      );
      try {
        // A retained registration from another instance, published before this sweep.
        vi.useFakeTimers({ shouldAdvanceTime: true, now: sweptAt - 1_000 });
        await pubsub.publish(threadTopic(RESOURCE_ID, 'thread-1'), {
          type: registration.type,
          runId: registration.runId,
          data: { ...registration.data, sourceId: 'other-instance', streamId: 'run-1-old' },
        });
        vi.setSystemTime(sweptAt + 1_000);
        await pubsub.acquireLease(threadKey(RESOURCE_ID, 'thread-1'), 'run-1', 15_000);
        await vi.advanceTimersByTimeAsync(10);

        await expect(sendToThread(agent)).resolves.toEqual({
          action: 'blocked',
          reason: 'thread-blocked',
          runId: 'run-1',
        });
        expect(watcher.find('signal-enqueued', 'run-1')).toBeUndefined();
        expect(stream).not.toHaveBeenCalled();
      } finally {
        subscription.unsubscribe();
      }
    });
  });

  describe('a run whose lease renewal is refused', () => {
    // The abort runs in a detached renewal callback, so a throw there is an unhandled rejection that
    // fails the whole test process, not just the run.
    it.each([
      ['has no abortRunStream', {}],
      [
        'throws from abortRunStream',
        {
          abortRunStream: () => {
            throw new Error('abort failed');
          },
        },
      ],
    ])('stays quiet when the agent %s', async (_name, abilities) => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        renewLease.mockResolvedValue(false);
        const agent = { id: 'lease-lost-agent', ...abilities } as unknown as Agent<any, any, any, any>;
        const run = createFakeRun('run-1');
        await runtime.registerRun(agent, run.output, { memory: { thread: 'thread-1', resource: RESOURCE_ID } }, pubsub);

        await vi.waitFor(() => expect(renewLease).toHaveBeenCalled());
        await new Promise(resolve => setTimeout(resolve, LEASE_RENEW_INTERVAL_MS * 5));

        expect(unhandled).toEqual([]);
        run.settle('success');
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  });

  it('does not evict anything until a registration triggers the sweep', async () => {
    const watcher = await watchThread(pubsub, 'thread-1');
    await registerSuspendedRun('run-1', 'thread-1', watcher);

    vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.now() });
    vi.setSystemTime(Date.now() + SUSPENDED_RUN_TTL_MS * 10);

    // The sweep is lazy by design — zero cost while the process is idle.
    expect(
      runtime.getResumableThreadRun({ threadId: 'thread-1', resourceId: RESOURCE_ID, runId: 'run-1' }, pubsub),
    ).toEqual({
      runId: 'run-1',
      toolCallId: 'run-1-call',
    });
  });

  it('never evicts a still-running run, however long it runs', async () => {
    const watcher = await watchThread(pubsub, 'thread-1');
    const longRun = createFakeRun('run-1');
    await runtime.registerRun(
      fakeAgent,
      longRun.output,
      { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
      pubsub,
      { continuation: 'across-suspension' },
    );
    const didPublishTerminal = runtime.captureThreadRunTerminalPublish('run-1', pubsub);

    await sweepAfter(SUSPENDED_RUN_TTL_MS * 10);

    // The TTL bounds *parked* state only. A long-lived run (a big tool loop, a
    // stream nobody is draining fast) must keep its record and its thread slot.
    expect(runtime.getActiveThreadRunId({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('run-1');
    expect(runtime.getThreadState({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('active');
    expect(releaseLease).not.toHaveBeenCalledWith(threadKey(RESOURCE_ID, 'thread-1'), 'run-1');
    expect(watcher.has('run-completed', 'run-1')).toBe(false);
    expect(didPublishTerminal?.()).toBe(false);

    longRun.emitFinishPart();
    await watcher.waitFor('stream-part', 'run-1');
    expect(didPublishTerminal?.()).toBe(true);
    longRun.settle('success');
    await watcher.waitFor('run-completed', 'run-1');
  });

  it('evicts every stale suspended run in one sweep', async () => {
    const watchers = await Promise.all([
      watchThread(pubsub, 'thread-a'),
      watchThread(pubsub, 'thread-b'),
      watchThread(pubsub, 'thread-c'),
    ]);
    await registerSuspendedRun('run-a', 'thread-a', watchers[0]);
    await registerSuspendedRun('run-b', 'thread-b', watchers[1]);
    await registerSuspendedRun('run-c', 'thread-c', watchers[2]);

    await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);

    await flushPublishes();

    for (const [index, threadId] of ['thread-a', 'thread-b', 'thread-c'].entries()) {
      const runId = `run-${threadId.slice(-1)}`;
      expect(runtime.getResumableThreadRun({ threadId, resourceId: RESOURCE_ID, runId }, pubsub)).toBeUndefined();
      expect(runtime.getThreadState({ threadId, resourceId: RESOURCE_ID }, pubsub)).toBe('idle');
      expect(watchers[index]!.has('run-completed', runId)).toBe(false);
    }
  });

  it('leaves a resumed run alone when its superseded older stream expires', async () => {
    const watcher = await watchThread(pubsub, 'thread-1');
    await registerSuspendedRun('run-1', 'thread-1', watcher);

    // Same-instance resume: the run re-registers under a new streamId while its
    // suspended stream record stays behind, already stamped as parked.
    const resumed = createFakeRun('run-1');
    await runtime.registerRun(
      fakeAgent,
      resumed.output,
      { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
      pubsub,
    );

    await sweepAfter(SUSPENDED_RUN_TTL_MS + 1);

    // Only the superseded stream entry may be dropped. Tearing the run down here
    // would strand the live resumed stream: its thread slot and lease would be
    // released underneath it and subscribers told the run had completed.
    expect(runtime.getActiveThreadRunId({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('run-1');
    expect(runtime.getThreadState({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('active');
    expect(releaseLease).not.toHaveBeenCalledWith(threadKey(RESOURCE_ID, 'thread-1'), 'run-1');
    expect(watcher.has('run-completed', 'run-1')).toBe(false);

    // The resumed run still owns its own teardown when it finishes for real.
    resumed.settle('success');
    await watcher.waitFor('run-completed', 'run-1');
    expect(runtime.getThreadState({ threadId: 'thread-1', resourceId: RESOURCE_ID }, pubsub)).toBe('idle');
  });

  it('does not replay the suspended half of a run that resumed and finished', async () => {
    const watcher = await watchThread(pubsub, 'thread-1');
    await registerSuspendedRun('run-1', 'thread-1', watcher);
    const suspendedRegistration = watcher.find('run-registered', 'run-1')!;

    const resumed = createFakeRun('run-1');
    await runtime.registerRun(
      fakeAgent,
      resumed.output,
      { memory: { thread: 'thread-1', resource: RESOURCE_ID } },
      pubsub,
    );
    resumed.emitFinishPart();
    resumed.settle('success');
    await watcher.waitFor('run-completed', 'run-1');

    const subscription = await runtime.subscribeToThread(
      fakeAgent,
      { resourceId: RESOURCE_ID, threadId: 'thread-1' },
      pubsub,
    );
    try {
      // A retained backend redelivers the suspended half's registration to a new
      // subscriber. Its messages are saved, so it must not be streamed again.
      await pubsub.publish(threadTopic(RESOURCE_ID, 'thread-1'), {
        type: suspendedRegistration.type,
        runId: suspendedRegistration.runId,
        data: suspendedRegistration.data,
      });
      const iterator = subscription.stream[Symbol.asyncIterator]();
      const next = await Promise.race([
        iterator.next(),
        new Promise(resolve => setTimeout(() => resolve('nothing'), 100)),
      ]);
      expect(next).toBe('nothing');
    } finally {
      subscription.unsubscribe();
    }
  });
});

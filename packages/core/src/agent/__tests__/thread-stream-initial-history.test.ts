/**
 * `subscribeToThread({ withInitialHistory })` (#21231): the subscription emits
 * one `thread-history` chunk from storage, then only the retained parts that
 * history does not already cover, then live parts.
 */
import { describe, expect, it, vi } from 'vitest';

import type { Agent } from '../agent';
import type { MastraDBMessage } from '../message-list/types';
import { AGENT_LEASE_RENEW_INTERVAL_MS, AGENT_LEASE_TTL_MS } from '../run-ownership';
import { AgentThreadStreamRuntime } from '../thread-stream-runtime';
import { AsyncCallbackPubSub } from './signals-test-utils';
import { createHarness, nextTicks, setupRuntime } from './thread-stream-test-utils';

const harness = createHarness('history');
const { runId, streamId, threadId, resourceId, topic } = harness;

function assistantMessage(id: string, createdAt: Date, metadata?: Record<string, unknown>): MastraDBMessage {
  return {
    id,
    role: 'assistant',
    threadId,
    resourceId,
    createdAt,
    content: { format: 2, parts: [{ type: 'text', text: 'saved answer' }], ...(metadata ? { metadata } : {}) },
  } as MastraDBMessage;
}

function setup(stored: () => MastraDBMessage[]) {
  const ctx = setupRuntime(harness);
  ctx.pubsub.retain = true;
  const recalls: unknown[] = [];
  const agent = {
    id: harness.agent.id,
    getMemory: async () => ({
      getThreadById: async ({ threadId }: { threadId: string }) => ({ id: threadId }),
      recall: async (args: unknown) => {
        recalls.push(args);
        // Like Memory.recall(): newest page, returned oldest first.
        return { messages: stored(), hasMore: false };
      },
    }),
  } as unknown as Agent<any, any, any, any>;
  const emitRun = (id: string, stream: string) => ({
    part: (part: unknown) => ctx.emit({ type: 'stream-part', runId: id, streamId: stream, sourceId: 'origin', part }),
    registered: () => ctx.emit({ type: 'run-registered', runId: id, streamId: stream, streamSeq: 1 }),
    completed: () => ctx.emit({ type: 'run-completed', runId: id, streamId: stream, persisted: true }),
  });
  const subscribe = async (
    withInitialHistory: boolean | { perPage?: number } = true,
    runtime: AgentThreadStreamRuntime = ctx.runtime,
  ) => {
    const subscription = await runtime.subscribeToThread(
      agent,
      { threadId, resourceId, withInitialHistory, withRunStatus: true },
      ctx.pubsub,
    );
    const collected: any[] = [];
    const consumed = (async () => {
      for await (const part of subscription.stream) collected.push(part);
    })();
    return { subscription, collected, consumed };
  };
  return { ...ctx, agent, recalls, emitRun, subscribe };
}

describe('subscribeToThread withInitialHistory', () => {
  it('reports the lease owner even when a fresh runtime has no registration', async () => {
    const { pubsub, subscribe } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const { subscription, collected, consumed } = await subscribe();
    await nextTicks(10);
    expect(collected[0]).toMatchObject({ type: 'thread-history', payload: { activeRunId: runId } });
    subscription.unsubscribe();
    await consumed;
  });

  it('reports a lease-shaped run ID verbatim without a lease backend', async () => {
    const { runtime, agent } = setup(() => []);
    const pubsub = new AsyncCallbackPubSub();
    const leaseShapedRunId = `mastra:thread-lease:${JSON.stringify(['other', 'retake', 'claim-token'])}`;
    let finish!: () => void;
    const output = {
      runId: leaseShapedRunId,
      status: 'running',
      fullStream: new ReadableStream({ start() {} }),
      _waitUntilFinished: () => new Promise<void>(resolve => (finish = resolve)),
    } as any;
    await runtime.registerRun(agent, output, { memory: { thread: threadId, resource: resourceId } } as any, pubsub);
    const subscription = await runtime.subscribeToThread(
      agent,
      { threadId, resourceId, withInitialHistory: true },
      pubsub,
    );
    const collected: any[] = [];
    const consumed = (async () => {
      for await (const part of subscription.stream) collected.push(part);
    })();
    try {
      await vi.waitFor(() => expect(collected[0]?.type).toBe('thread-history'));
      expect(collected[0].payload.activeRunId).toBe(leaseShapedRunId);
    } finally {
      finish?.();
      subscription.unsubscribe();
      await consumed;
    }
  });

  it.each([false, true])('normalizes a retake lease owner with settled=%s', async settled => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    pubsub.owners.set(
      [resourceId, threadId].join('\u0000'),
      `mastra:thread-lease:${JSON.stringify([runId, 'retake', 'claim-token'])}`,
    );
    if (settled) {
      await emitRun(runId, streamId).registered();
      await emitRun(runId, streamId).completed();
    }
    const { subscription, collected, consumed } = await subscribe();
    try {
      await nextTicks(10);
      expect(collected[0]).toMatchObject({
        type: 'thread-history',
        payload: { activeRunId: settled ? null : runId },
      });
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  it.each([false, true])('preserves a legacy-shaped run ID verbatim with settled=%s', async settled => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    const legacyShapedRunId = `${runId}\u0000retake\u0000claim-token`;
    pubsub.owners.set([resourceId, threadId].join('\u0000'), legacyShapedRunId);
    if (settled) {
      await emitRun(runId, streamId).registered();
      await emitRun(runId, streamId).completed();
    }
    const { subscription, collected, consumed } = await subscribe();
    try {
      await nextTicks(10);
      expect(collected[0]).toMatchObject({
        type: 'thread-history',
        payload: { activeRunId: legacyShapedRunId },
      });
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  it('rechecks ownership when a follow-up run acquires the lease during hydration', async () => {
    const { pubsub, subscribe } = setup(() => []);
    vi.spyOn(pubsub, 'getLeaseOwner').mockResolvedValueOnce('old-run').mockResolvedValue('next-run');
    const { subscription, collected, consumed } = await subscribe();
    await nextTicks(10);
    expect(collected[0]).toMatchObject({ type: 'thread-history', payload: { activeRunId: 'next-run' } });
    subscription.unsubscribe();
    await consumed;
  });

  // #28750: only activeRunId depends on the lease read, so the subscription opens whatever the backend does and
  // reports what this process knows.
  it.each([false, true])('opens on a failing lease read with a local run=%s', async withLocalRun => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    // A live subscription records the run this process saw take the lease.
    const watcher = await subscribe(false);
    if (withLocalRun) {
      pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
      await emitRun(runId, streamId).registered();
      await nextTicks(10);
    }
    vi.spyOn(pubsub, 'getLeaseOwner').mockRejectedValue(new Error('Lease unavailable'));
    const { subscription, collected, consumed } = await subscribe();
    try {
      await nextTicks(10);
      expect(collected[0]).toMatchObject({
        type: 'thread-history',
        payload: { activeRunId: withLocalRun ? runId : null },
      });
    } finally {
      subscription.unsubscribe();
      watcher.subscription.unsubscribe();
      await Promise.all([consumed, watcher.consumed]);
    }
  });

  it('reports a local lease-shaped run ID verbatim when the lease read fails', async () => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    const leaseShapedRunId = `mastra:thread-lease:${JSON.stringify(['other', 'retake', 'claim-token'])}`;
    const watcher = await subscribe(false);
    // The backend holds the run ID the way this release writes a prefixed one.
    pubsub.owners.set(
      [resourceId, threadId].join('\u0000'),
      `mastra:thread-lease:${JSON.stringify([leaseShapedRunId, 'run', null])}`,
    );
    await emitRun(leaseShapedRunId, streamId).registered();
    await nextTicks(10);
    vi.spyOn(pubsub, 'getLeaseOwner').mockRejectedValue(new Error('Lease unavailable'));
    const { subscription, collected, consumed } = await subscribe();
    try {
      await nextTicks(10);
      expect(collected[0]).toMatchObject({ type: 'thread-history', payload: { activeRunId: leaseShapedRunId } });
    } finally {
      subscription.unsubscribe();
      watcher.subscription.unsubscribe();
      await Promise.all([consumed, watcher.consumed]);
    }
  });

  it('opens on a stalled lease read once one renewal interval passes', async () => {
    const { pubsub, subscribe } = setup(() => []);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.spyOn(pubsub, 'getLeaseOwner').mockReturnValue(new Promise(() => {}));
      let opened = false;
      const subscribing = subscribe().then(result => {
        opened = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS - 1);
      expect(opened).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(opened).toBe(true);
      vi.useRealTimers();
      const { subscription, collected, consumed } = await subscribing;
      await nextTicks(10);
      expect(collected[0]).toMatchObject({ type: 'thread-history', payload: { activeRunId: null } });
      subscription.unsubscribe();
      await consumed;
    } finally {
      vi.useRealTimers();
    }
  });

  // A remote run-registered event in the retained backlog checks the lease too, and history waits for events
  // already delivered, so that read must not hold the subscription open either.
  it('opens on a stalled lease read with a remote run registration in the backlog', async () => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    await emitRun(runId, streamId).registered();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.spyOn(pubsub, 'getLeaseOwner').mockReturnValue(new Promise(() => {}));
      let opened = false;
      const subscribing = subscribe().then(result => {
        opened = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS * 2);
      expect(opened).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      const { subscription, collected, consumed } = await subscribing;
      await nextTicks(10);
      expect(collected[0]).toMatchObject({ type: 'thread-history', payload: { activeRunId: null } });
      subscription.unsubscribe();
      await consumed;
    } finally {
      vi.useRealTimers();
    }
  });

  // A read that answers in the same timer batch as the deadline, or a re-read that runs out of time after the
  // backend already answered, must not throw the answer away for local state.
  it.each(['answered as the deadline fired', 'stability re-read timed out'] as const)(
    'keeps a lease owner the backend answered when the %s',
    async race => {
      const { pubsub, subscribe } = setup(() => []);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let calls = 0;
        vi.spyOn(pubsub, 'getLeaseOwner').mockImplementation(() => {
          calls++;
          if (race === 'answered as the deadline fired') {
            return new Promise(resolve => setTimeout(() => resolve(runId), AGENT_LEASE_RENEW_INTERVAL_MS));
          }
          return calls === 1 ? Promise.resolve(runId) : new Promise(() => {});
        });
        const subscribing = subscribe();
        const reads = race === 'answered as the deadline fired' ? 1 : 2;
        for (let i = 0; i < 500 && calls < reads; i++) await new Promise(resolve => setImmediate(resolve));
        expect(calls).toBe(reads);
        // Fire the deadline and the read's answer in one synchronous batch, as vi.advanceTimersByTime does.
        vi.advanceTimersByTime(AGENT_LEASE_RENEW_INTERVAL_MS);
        const { subscription, collected, consumed } = await subscribing;
        expect(vi.getTimerCount()).toBe(0);
        vi.useRealTimers();
        await nextTicks(10);
        expect(collected[0]).toMatchObject({ type: 'thread-history', payload: { activeRunId: runId } });
        subscription.unsubscribe();
        await consumed;
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // Events delivered during the first read can take the stability check past the shared deadline. A healthy
  // backend already answered, so the snapshot keeps that answer instead of falling back to local state.
  it('keeps an answered lease owner when events outlast the deadline before the stability read', async () => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const slowRead = (AGENT_LEASE_RENEW_INTERVAL_MS * 3) / 5;
      vi.spyOn(pubsub, 'getLeaseOwner').mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve(runId), slowRead)),
      );
      const subscribing = subscribe();
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS / 10);
      void emitRun('other-1', 'other-stream-1').registered();
      void emitRun('other-2', 'other-stream-2').registered();
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS * 2);
      vi.useRealTimers();
      const { subscription, collected, consumed } = await subscribing;
      await nextTicks(10);
      expect(collected[0]).toMatchObject({ type: 'thread-history', payload: { activeRunId: runId } });
      subscription.unsubscribe();
      await consumed;
    } finally {
      vi.useRealTimers();
    }
  });

  // Every later backlog part checks the lease too. While one read is stalled, the next ones can't answer
  // sooner, so they must not each wait out another interval.
  it('opens within one renewal interval when several backlog parts check a stalled lease', async () => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    const run = emitRun(runId, streamId);
    await run.registered();
    for (const text of ['a', 'b', 'c']) await run.part({ type: 'text-delta', payload: { text } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      vi.spyOn(pubsub, 'getLeaseOwner').mockReturnValue(new Promise(() => {}));
      let opened = false;
      const subscribing = subscribe().then(result => {
        opened = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS * 1.5);
      expect(opened).toBe(true);
      vi.useRealTimers();
      const { subscription, consumed } = await subscribing;
      subscription.unsubscribe();
      await consumed;
    } finally {
      vi.useRealTimers();
    }
  });

  // A run deferred because its lease read failed is live after all: once a later part confirms the lease, it
  // streams instead of buffering until its terminal event.
  it('streams a live remote run whose first lease read failed', async () => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'text-delta', payload: { text: 'before' } });
    vi.spyOn(pubsub, 'getLeaseOwner').mockRejectedValueOnce(new Error('Lease unavailable'));
    const { subscription, collected, consumed } = await subscribe();
    try {
      await run.part({ type: 'text-delta', payload: { text: ' live' } });
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'text-delta').map(p => p.payload.text)).toEqual(['before', ' live']);
      await run.part({ type: 'finish', payload: {} });
      await run.completed();
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'text-delta')).toHaveLength(2);
      expect(collected.filter(p => p.type === 'finish')).toHaveLength(1);
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  // Deferral is per subscriber: a healthy subscriber marking the run active must not stop a second
  // subscriber in the same process, whose lease read failed, from promoting its deferred run.
  it('streams a live remote run to a second subscriber whose first lease read failed', async () => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'text-delta', payload: { text: 'before' } });
    const first = await subscribe();
    await nextTicks(10);
    vi.spyOn(pubsub, 'getLeaseOwner').mockRejectedValueOnce(new Error('Lease unavailable'));
    const second = await subscribe();
    try {
      await run.part({ type: 'text-delta', payload: { text: ' live' } });
      await nextTicks(10);
      const texts = (collected: any[]) => collected.filter(p => p.type === 'text-delta').map(p => p.payload.text);
      expect(texts(first.collected)).toEqual(['before', ' live']);
      expect(texts(second.collected)).toEqual(['before', ' live']);
      await run.part({ type: 'finish', payload: {} });
      await run.completed();
      await nextTicks(10);
      expect(second.collected.filter(p => p.type === 'text-delta')).toHaveLength(2);
      expect(second.collected.filter(p => p.type === 'finish')).toHaveLength(1);
    } finally {
      first.subscription.unsubscribe();
      second.subscription.unsubscribe();
      await Promise.all([first.consumed, second.consumed]);
    }
  });

  // A read that never settles (say, a command lost on a dropped connection) must not make later checks skip
  // the backend for good: after one lease TTL they ask again, and a live run streams.
  it('asks the backend again once a never-settling lease read is a lease TTL old', async () => {
    const { pubsub, emitRun, subscribe } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const run = emitRun(runId, streamId);
    await run.registered();
    const getLeaseOwner = pubsub.getLeaseOwner.bind(pubsub);
    vi.spyOn(pubsub, 'getLeaseOwner')
      .mockReturnValueOnce(new Promise(() => {}))
      .mockImplementation(getLeaseOwner);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let opening: ReturnType<typeof subscribe>;
    try {
      opening = subscribe();
      await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS * 1.5);
    } finally {
      vi.useRealTimers();
    }
    const { subscription, collected, consumed } = await opening;
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + AGENT_LEASE_TTL_MS);
    try {
      await run.part({ type: 'text-delta', payload: { text: 'live' } });
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'text-delta').map(p => p.payload.text)).toEqual(['live']);
    } finally {
      now.mockRestore();
      subscription.unsubscribe();
      await consumed;
    }
  });

  // A read that never settles never clears its own stalled mark, so noting a new stall drops marks that are a
  // lease TTL old and keeps younger ones. The marks are private, so the test finds their map through Map#set.
  it('drops stalled lease-read marks a lease TTL old when a new stall is noted, and keeps younger ones', async () => {
    const { pubsub, runtime, subscribe } = setup(() => []);
    const leaseKeys: string[] = [];
    vi.spyOn(pubsub, 'getLeaseOwner').mockImplementation(key => {
      leaseKeys.push(key);
      return new Promise(() => {});
    });
    const marks = new Set<Map<unknown, unknown>>();
    const set = Map.prototype.set;
    const setSpy = vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, k, v) {
      if (typeof v === 'number' && leaseKeys.includes(k as string)) marks.add(this);
      return set.call(this, k, v);
    });
    const start = Date.now();
    const now = vi.spyOn(Date, 'now');
    const stallOn = async (thread: string, at: number) => {
      now.mockReturnValue(at);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const opening =
          thread === threadId
            ? subscribe().then(r => r.subscription)
            : runtime.subscribeToThread(
                {
                  id: harness.agent.id,
                  getMemory: async () => ({
                    getThreadById: async ({ threadId }: { threadId: string }) => ({ id: threadId }),
                    recall: async () => ({ messages: [], hasMore: false }),
                  }),
                } as unknown as Agent<any, any, any, any>,
                { threadId: thread, resourceId, withInitialHistory: true },
                pubsub,
              );
        await vi.advanceTimersByTimeAsync(AGENT_LEASE_RENEW_INTERVAL_MS * 1.5);
        (await opening).unsubscribe();
      } finally {
        vi.useRealTimers();
      }
      return leaseKeys.at(-1)!;
    };
    try {
      const oldest = await stallOn(threadId, start);
      const younger = await stallOn(`${threadId}-b`, start + 1);
      const newest = await stallOn(`${threadId}-c`, start + AGENT_LEASE_TTL_MS);
      expect(new Set([oldest, younger, newest]).size).toBe(3);
      expect(marks.size).toBe(1);
      const [stalled] = [...marks];
      expect([...stalled.keys()].sort()).toEqual([younger, newest].sort());
    } finally {
      now.mockRestore();
      setSpy.mockRestore();
    }
  });

  it('delivers deferred output before its outcome and keeps serving later runs', async () => {
    const { emit, subscribe } = setup(() => []);
    const { subscription, collected, consumed } = await subscribe(false);
    try {
      for (const id of ['first', 'second']) {
        await emit({ type: 'run-registered', runId: id, streamId: id, streamSeq: 1 });
        await emit({
          type: 'stream-part',
          runId: id,
          streamId: id,
          part: { type: 'text-delta', payload: { text: id } },
        });
        await emit({ type: 'run-completed', runId: id, streamId: id, persisted: true, status: 'success' });
        await nextTicks(10);
      }
      expect(collected.map(p => [p.type, p.runId])).toEqual([
        ['text-delta', 'first'],
        ['thread-run-status', 'first'],
        ['text-delta', 'second'],
        ['thread-run-status', 'second'],
      ]);
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  it('recovers the authoritative outcome after a restart and trim of superseded executions (COR-1500)', async () => {
    const { emit, pubsub, subscribe } = setup(() => []);
    await emit({ type: 'run-registered', runId, streamId: 'old', streamSeq: 1, generation: 1 });
    await emit({ type: 'run-registered', runId, streamId: 'new', streamSeq: 2, generation: 2, supersedes: true });
    await emit({ type: 'run-completed', runId, streamId: 'old', status: 'failed', persisted: false });
    await emit({ type: 'run-completed', runId, streamId: 'new', status: 'success', persisted: true });
    await pubsub.trimTopic(topic, { runId, retainTerminalEvents: true });
    const { subscription, collected, consumed } = await subscribe(true, new AgentThreadStreamRuntime());
    await nextTicks(10);
    expect(collected.filter(p => p.type === 'thread-run-status')).toEqual([
      expect.objectContaining({ runId, payload: { status: 'success' } }),
    ]);
    subscription.unsubscribe();
    await consumed;
  });

  it('does not let a superseded execution suppress the recovered run outcome', async () => {
    const { emit, pubsub, subscribe } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const { subscription, collected, consumed } = await subscribe();
    try {
      await emit({ type: 'run-registered', runId, streamId: 'old', streamSeq: 1, generation: 1 });
      await emit({ type: 'run-registered', runId, streamId: 'new', streamSeq: 2, generation: 2, supersedes: true });
      await emit({ type: 'run-completed', runId, streamId: 'old', status: 'failed', persisted: false });
      await emit({
        type: 'stream-part',
        runId,
        streamId: 'new',
        part: { type: 'text-delta', payload: { text: 'recovered' } },
      });
      await emit({ type: 'run-completed', runId, streamId: 'new', status: 'success', persisted: true });
      await emit({ type: 'run-completed', runId, streamId: 'new', status: 'success', persisted: true });
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'thread-run-status')).toEqual([
        expect.objectContaining({ runId, payload: { status: 'success' } }),
      ]);
      expect(collected.findIndex(p => p.type === 'text-delta')).toBeLessThan(
        collected.findIndex(p => p.type === 'thread-run-status'),
      );
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  // The same per-process counters, without a takeover: a run that suspends twice on one process
  // reaches streamSeq 2 there, and a plain resume on another process starts at 1. (#32529)
  for (const fenced of [true, false]) {
    it(`reports the outcome of a resume by a process with a lower stream sequence (${fenced ? 'fenced' : 'unfenced'}, #32529)`, async () => {
      const { emit, pubsub, subscribe } = setup(() => []);
      pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
      const { subscription, collected, consumed } = await subscribe();
      const generation = (value: number) => (fenced ? { generation: value } : {});
      try {
        // Process A: the run suspends, resumes there, and suspends again.
        await emit({ type: 'run-registered', runId, streamId: 'a-1', streamSeq: 1, sourceId: 'a', ...generation(1) });
        await emit({ type: 'run-suspended', runId, streamId: 'a-1' });
        await emit({ type: 'run-registered', runId, streamId: 'a-2', streamSeq: 2, sourceId: 'a', ...generation(2) });
        await emit({ type: 'run-suspended', runId, streamId: 'a-2' });
        // Process B resumes it and finishes it.
        await emit({ type: 'run-registered', runId, streamId: 'b-1', streamSeq: 1, sourceId: 'b', ...generation(3) });
        await emit({
          type: 'stream-part',
          runId,
          streamId: 'b-1',
          sourceId: 'b',
          part: { type: 'text-delta', payload: { text: 'answer from B' } },
        });
        await emit({ type: 'run-completed', runId, streamId: 'b-1', status: 'success', persisted: true });
        await nextTicks(10);
        expect(collected.filter(p => p.type === 'text-delta').map(p => p.payload.text)).toEqual(['answer from B']);
        expect(collected.filter(p => p.type === 'thread-run-status').map(p => p.payload.status)).toEqual([
          'suspended',
          'suspended',
          'success',
        ]);
      } finally {
        subscription.unsubscribe();
        await consumed;
      }
    });
  }

  // A follower can see a resumed stream's parts before its registration and track it under a
  // placeholder sequence. The registration's real sequence must replace it. (#32529)
  it('orders a resumed stream by its registered sequence when its parts arrive first (#32529)', async () => {
    const { emit, pubsub, subscribe } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const { subscription, collected, consumed } = await subscribe();
    try {
      await emit({ type: 'run-registered', runId, streamId: 'a-1', streamSeq: 1, sourceId: 'a' });
      await emit({ type: 'run-suspended', runId, streamId: 'a-1' });
      await emit({ type: 'run-registered', runId, streamId: 'a-2', streamSeq: 2, sourceId: 'a' });
      await emit({ type: 'run-suspended', runId, streamId: 'a-2' });
      await emit({
        type: 'stream-part',
        runId,
        streamId: 'a-3',
        sourceId: 'a',
        part: { type: 'text-delta', payload: { text: 'resumed answer' } },
      });
      await nextTicks(10);
      await emit({ type: 'run-registered', runId, streamId: 'a-3', streamSeq: 3, sourceId: 'a' });
      await emit({ type: 'run-completed', runId, streamId: 'a-3', status: 'success', persisted: true });
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'text-delta').map(p => p.payload.text)).toEqual(['resumed answer']);
      expect(collected.filter(p => p.type === 'thread-run-status').map(p => p.payload.status)).toEqual([
        'suspended',
        'suspended',
        'success',
      ]);
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  // A resume can register in another process and then fail to start: it publishes `run-discarded`
  // and runs nothing. A follower that read the parked half after that registration withheld its
  // prompt and suspension as answered, and must show them once the discard arrives. (#32529)
  const parkedPromptCase = async (fenced: boolean, resumeOutcome: Record<string, unknown>) => {
    const { emit, pubsub, runtime, agent } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const subscription = await runtime.subscribeToThread(agent, { threadId, resourceId, withRunStatus: true }, pubsub);
    const generation = (value: number) => (fenced ? { generation: value } : {});
    const approval = { type: 'tool-call-approval', payload: { toolCallId: 'call-1', toolName: 'deploy', args: {} } };
    const collected: any[] = [];
    let consumed: Promise<void> | undefined;
    try {
      await emit({ type: 'run-registered', runId, streamId: 'a-2', streamSeq: 2, sourceId: 'a', ...generation(2) });
      await emit({ type: 'stream-part', runId, streamId: 'a-2', sourceId: 'a', part: approval });
      await emit({ type: 'run-suspended', runId, streamId: 'a-2' });
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'b-1',
        streamSeq: 1,
        sourceId: 'b',
        ...generation(3),
        discardable: true,
      });
      // A resume that runs starts its stream as soon as its registration is published.
      if (resumeOutcome.type !== 'run-discarded') {
        await emit({
          type: 'stream-part',
          runId,
          streamId: 'b-1',
          sourceId: 'b',
          part: { type: 'start', payload: {} },
        });
      }
      // The follower reads only now, after B registered but before B's outcome.
      consumed = (async () => {
        for await (const part of subscription.stream) collected.push(part);
      })();
      await nextTicks(10);
      await emit({ runId, streamId: 'b-1', ...resumeOutcome });
      await nextTicks(10);
      return {
        prompts: collected.filter(p => p.type === 'tool-call-approval'),
        statuses: collected.filter(p => p.type === 'thread-run-status').map(p => p.payload.status),
        approval,
      };
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  };

  for (const fenced of [true, false]) {
    it(`restores a parked prompt when another process discards its resume (${fenced ? 'fenced' : 'unfenced'}, #32529)`, async () => {
      const { prompts, statuses, approval } = await parkedPromptCase(fenced, { type: 'run-discarded' });
      expect(prompts).toEqual([expect.objectContaining({ runId, payload: approval.payload })]);
      expect(statuses).toEqual(['suspended']);
    });
  }

  // A resume's registration can reach a follower before the parked half's `run-suspended`, and the follower can start
  // reading the resume's stream meanwhile. Reading it is not evidence that it ran, so the half's suspension still counts
  // when the resume is discarded. (#32529)
  it('keeps a parked prompt when a discardable resume is read before the suspension arrives (#32529)', async () => {
    const { emit, pubsub, runtime, agent } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const subscription = await runtime.subscribeToThread(agent, { threadId, resourceId, withRunStatus: true }, pubsub);
    const approval = { type: 'tool-call-approval', payload: { toolCallId: 'call-1', toolName: 'deploy', args: {} } };
    const collected: any[] = [];
    const consumed = (async () => {
      for await (const part of subscription.stream) collected.push(part);
    })();
    try {
      await emit({ type: 'run-registered', runId, streamId: 'a-2', streamSeq: 2, sourceId: 'a', generation: 2 });
      await emit({ type: 'stream-part', runId, streamId: 'a-2', sourceId: 'a', part: approval });
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'b-1',
        streamSeq: 1,
        sourceId: 'b',
        generation: 3,
        discardable: true,
      });
      await nextTicks(10);
      await emit({ type: 'run-suspended', runId, streamId: 'a-2' });
      await nextTicks(10);
      await emit({ type: 'run-discarded', runId, streamId: 'b-1' });
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'tool-call-approval')).toHaveLength(1);
      expect(collected.filter(p => p.type === 'thread-run-status').map(p => p.payload.status)).toEqual(['suspended']);
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  it('keeps the parked status when the follower reads a discardable resume first (#32529)', async () => {
    const { emit, pubsub, runtime, agent } = setup(() => []);
    const subscription = await runtime.subscribeToThread(agent, { threadId, resourceId, withRunStatus: true }, pubsub);
    const collected: any[] = [];
    const consumed = (async () => {
      for await (const part of subscription.stream) collected.push(part);
    })();
    try {
      await emit({ type: 'run-registered', runId, streamId: 'a-2', streamSeq: 2, sourceId: 'a', generation: 2 });
      // The parked half isn't live here, so the follower reads the resume's stream first.
      pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'b-1',
        streamSeq: 1,
        sourceId: 'b',
        generation: 3,
        discardable: true,
      });
      await nextTicks(10);
      await emit({ type: 'run-suspended', runId, streamId: 'a-2' });
      await nextTicks(10);
      await emit({ type: 'run-discarded', runId, streamId: 'b-1' });
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'thread-run-status').map(p => p.payload.status)).toEqual(['suspended']);
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  // The parked half's `run-suspended` may never reach this follower. Once the resume shows it ran, the half it answered
  // must not keep the follower from reading the resume's output. (#32529)
  it('reads a resume once it runs even if the parked half never ended here (#32529)', async () => {
    const { emit, pubsub, runtime, agent } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const subscription = await runtime.subscribeToThread(agent, { threadId, resourceId, withRunStatus: true }, pubsub);
    const approval = { type: 'tool-call-approval', payload: { toolCallId: 'call-1', toolName: 'deploy', args: {} } };
    const collected: any[] = [];
    const consumed = (async () => {
      for await (const part of subscription.stream) collected.push(part);
    })();
    try {
      await emit({ type: 'run-registered', runId, streamId: 'a-2', streamSeq: 2, sourceId: 'a', generation: 2 });
      await emit({ type: 'stream-part', runId, streamId: 'a-2', sourceId: 'a', part: approval });
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'b-1',
        streamSeq: 1,
        sourceId: 'b',
        generation: 3,
        discardable: true,
      });
      await emit({
        type: 'stream-part',
        runId,
        streamId: 'b-1',
        sourceId: 'b',
        part: { type: 'text-delta', payload: { id: 't', text: 'deployed' } },
      });
      await vi.waitFor(() => expect(collected.some(p => p.type === 'text-delta')).toBe(true));
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  // A resume's first part can arrive after a later resume registered. It retires only the segments it follows, so the
  // later resume's output and outcome still reach the subscriber. (#32529)
  it('keeps a later resume when an earlier one shows it ran late (#32529)', async () => {
    const { emit, pubsub, runtime, agent } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const subscription = await runtime.subscribeToThread(agent, { threadId, resourceId, withRunStatus: true }, pubsub);
    const text = (id: string) => ({ type: 'text-delta', payload: { id, text: id } });
    const collected: any[] = [];
    const consumed = (async () => {
      for await (const part of subscription.stream) collected.push(part);
    })();
    try {
      await emit({ type: 'run-registered', runId, streamId: 'a-2', streamSeq: 2, sourceId: 'a', generation: 2 });
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'b-1',
        streamSeq: 1,
        sourceId: 'b',
        generation: 3,
        discardable: true,
      });
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'c-1',
        streamSeq: 1,
        sourceId: 'c',
        generation: 4,
        discardable: true,
      });
      await emit({ type: 'stream-part', runId, streamId: 'b-1', sourceId: 'b', part: text('b') });
      await emit({ type: 'run-suspended', runId, streamId: 'b-1' });
      await emit({ type: 'stream-part', runId, streamId: 'c-1', sourceId: 'c', part: text('c') });
      await emit({ type: 'run-completed', runId, streamId: 'c-1', status: 'success' });
      await vi.waitFor(() =>
        expect(collected.filter(p => p.type === 'thread-run-status').map(p => p.payload.status)).toContain('success'),
      );
      expect(collected.some(p => p.type === 'text-delta' && p.payload.id === 'c')).toBe(true);
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  // A restored prompt is a shown prompt: if its run is then aborted, a subscriber without run statuses still gets the
  // abort that closes it. (#32529)
  it('closes a restored prompt when its run is aborted (#32529)', async () => {
    const { emit, pubsub, runtime, agent } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const subscription = await runtime.subscribeToThread(agent, { threadId, resourceId }, pubsub);
    const approval = { type: 'tool-call-approval', payload: { toolCallId: 'call-1', toolName: 'deploy', args: {} } };
    const collected: any[] = [];
    let consumed: Promise<void> | undefined;
    try {
      await emit({ type: 'run-registered', runId, streamId: 'a-2', streamSeq: 2, sourceId: 'a', generation: 2 });
      await emit({ type: 'stream-part', runId, streamId: 'a-2', sourceId: 'a', part: approval });
      await emit({ type: 'run-suspended', runId, streamId: 'a-2' });
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'b-1',
        streamSeq: 1,
        sourceId: 'b',
        generation: 3,
        discardable: true,
      });
      consumed = (async () => {
        for await (const part of subscription.stream) collected.push(part);
      })();
      await nextTicks(10);
      await emit({ type: 'run-discarded', runId, streamId: 'b-1' });
      await nextTicks(10);
      expect(collected.map(p => p.type)).toEqual(['tool-call-approval']);
      await emit({ type: 'run-aborted', runId, streamId: 'a-2' });
      await vi.waitFor(() => expect(collected.map(p => p.type)).toEqual(['tool-call-approval', 'abort']));
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  // A resume that does run answers the prompt: it stays hidden. (#32529)
  it('keeps a parked prompt hidden when another process resumes the run (#32529)', async () => {
    const { prompts, statuses } = await parkedPromptCase(true, {
      type: 'run-completed',
      status: 'success',
      persisted: true,
    });
    expect(prompts).toEqual([]);
    expect(statuses).toEqual(['success']);
  });

  // streamSeq is a per-process counter, so a process taking the run over can register a lower
  // streamSeq than a stream it superseded. That stale sequence must not mark the recovered stream
  // as an already-answered half and drop its outcome. (#32529)
  it('reports the outcome of a forced takeover by a process with a lower stream sequence (#32529)', async () => {
    const { emit, pubsub, subscribe } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const { subscription, collected, consumed } = await subscribe();
    try {
      // Process A: the run suspends in a tool.
      await emit({ type: 'run-registered', runId, streamId: 'a-1', streamSeq: 1, generation: 1, sourceId: 'a' });
      await emit({ type: 'run-suspended', runId, streamId: 'a-1' });
      // Process B resumes it, then dies mid-run.
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'b-1',
        streamSeq: 1,
        generation: 2,
        sourceId: 'b',
        discardable: true,
      });
      // Process A force-recovers it: its second stream for the run.
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'a-2',
        streamSeq: 2,
        generation: 3,
        supersedes: true,
        sourceId: 'a',
      });
      // Process C force-recovers it: its first stream for the run, and the one that finishes it.
      await emit({
        type: 'run-registered',
        runId,
        streamId: 'c-1',
        streamSeq: 1,
        generation: 4,
        supersedes: true,
        sourceId: 'c',
      });
      await emit({
        type: 'stream-part',
        runId,
        streamId: 'c-1',
        sourceId: 'c',
        part: { type: 'text-delta', payload: { text: 'answer from C' } },
      });
      await emit({ type: 'run-completed', runId, streamId: 'a-2', status: 'success', persisted: false });
      await emit({ type: 'run-completed', runId, streamId: 'c-1', status: 'success', persisted: true });
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'text-delta').map(p => p.payload.text)).toEqual(['answer from C']);
      expect(collected.filter(p => p.type === 'thread-run-status').map(p => p.payload.status)).toEqual([
        'suspended',
        'success',
      ]);
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  it('reports a run handed back at shutdown as interrupted, then its recovered outcome (#30480)', async () => {
    const { emit, pubsub, subscribe } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const { subscription, collected, consumed } = await subscribe();
    try {
      await emit({ type: 'run-registered', runId, streamId: 'old', streamSeq: 1, generation: 1 });
      await emit({ type: 'run-completed', runId, streamId: 'old', status: 'interrupted', persisted: false });
      await emit({ type: 'run-completed', runId, streamId: 'old', status: 'interrupted', persisted: false });
      await emit({ type: 'run-registered', runId, streamId: 'new', streamSeq: 2, generation: 2 });
      await emit({ type: 'run-completed', runId, streamId: 'new', status: 'success', persisted: true });
      await nextTicks(10);
      expect(collected.filter(p => p.type === 'thread-run-status').map(p => p.payload)).toEqual([
        { status: 'interrupted' },
        { status: 'success' },
      ]);
    } finally {
      subscription.unsubscribe();
      await consumed;
    }
  });

  it('a retained superseded hand-back does not hide the recovered outcome from a late subscriber', async () => {
    const { emit, subscribe } = setup(() => []);
    await emit({ type: 'run-registered', runId, streamId: 'old', streamSeq: 1, generation: 1 });
    await emit({ type: 'run-completed', runId, streamId: 'old', status: 'interrupted', persisted: false });
    await emit({ type: 'run-registered', runId, streamId: 'new', streamSeq: 2, generation: 2, supersedes: true });
    await emit({ type: 'run-completed', runId, streamId: 'new', status: 'success', persisted: true });
    const { subscription, collected, consumed } = await subscribe(true);
    await nextTicks(10);
    const statuses = collected.filter(p => p.type === 'thread-run-status').map(p => p.payload.status);
    expect(statuses.at(-1)).toBe('success');
    expect(statuses).not.toContain('failed');
    subscription.unsubscribe();
    await consumed;
  });

  it.each(['failed', 'canceled'] as const)(
    'reports a retained %s outcome without replaying unsaved output',
    async status => {
      const { emit, subscribe } = setup(() => []);
      await emit({ type: 'run-completed', runId, streamId, status, persisted: false });
      const { subscription, collected, consumed } = await subscribe();
      await nextTicks(10);
      expect(collected.map(p => p.type)).toEqual(['thread-history', 'thread-run-status']);
      expect(collected[1]).toMatchObject({ runId, payload: { status: status === 'canceled' ? 'aborted' : 'failed' } });
      subscription.unsubscribe();
      await consumed;
    },
  );

  it('emits history and drops every part of completed runs already stored', async () => {
    let stored: MastraDBMessage[] = [];
    const { emitRun, subscribe } = setup(() => stored);
    for (const [i, message] of ['m1', 'm2'].entries()) {
      const run = emitRun(`run-${i}`, `stream-${i}`);
      await run.registered();
      await run.part({ type: 'start', payload: { messageId: message } });
      await run.part({ type: 'text-delta', payload: { text: 'saved answer' } });
      await run.part({ type: 'tool-call-approval', payload: { toolCallId: `tc-${i}`, toolName: 't', args: {} } });
      await run.part({ type: 'finish', payload: {} });
      await run.completed();
    }
    const now = Date.now();
    stored = [assistantMessage('m1', new Date(now)), assistantMessage('m2', new Date(now + 1))];

    const { subscription, collected, consumed } = await subscribe();
    await nextTicks(10);

    expect(collected.map(p => p.type)).toEqual(['thread-history', 'thread-run-status', 'thread-run-status']);
    expect(collected.slice(1)).toMatchObject([
      { runId: 'run-0', payload: { status: 'success' } },
      { runId: 'run-1', payload: { status: 'success' } },
    ]);
    expect(collected[0].payload.activeRunId).toBeNull();
    expect(collected[0].payload.messages.map((m: MastraDBMessage) => m.id)).toEqual(['m1', 'm2']);
    subscription.unsubscribe();
    await consumed;
  });

  it('keeps the pending approval of a suspended run', async () => {
    let stored: MastraDBMessage[] = [];
    const { emitRun, subscribe } = setup(() => stored);
    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'start', payload: { messageId: 'm1' } });
    await run.part({ type: 'tool-call-approval', payload: { toolCallId: 'tc-1', toolName: 't', args: {} } });
    await run.part({ type: 'finish', payload: {} });
    await run.completed();
    stored = [
      assistantMessage('m1', new Date(), {
        pendingToolApprovals: { 'tc-1': { toolCallId: 'tc-1', toolName: 't', args: {} } },
      }),
    ];

    const { subscription, collected, consumed } = await subscribe();
    await nextTicks(10);

    expect(collected.map(p => p.type)).toEqual(['thread-history', 'tool-call-approval', 'thread-run-status']);
    subscription.unsubscribe();
    await consumed;
  });

  it('drops a suspension left on an older message once a newer assistant message exists', async () => {
    let stored: MastraDBMessage[] = [];
    const { emitRun, subscribe } = setup(() => stored);
    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'start', payload: { messageId: 'm1' } });
    await run.part({ type: 'tool-call-suspended', payload: { toolCallId: 'tc-1', toolName: 't', suspendPayload: {} } });
    await run.part({ type: 'finish', payload: {} });
    await run.completed();
    const now = Date.now();
    stored = [
      assistantMessage('m1', new Date(now), {
        suspendedTools: { t: { toolCallId: 'tc-1', toolName: 't', args: {} } },
      }),
      assistantMessage('m2', new Date(now + 1)),
    ];

    const { subscription, collected, consumed } = await subscribe();
    await nextTicks(10);

    expect(collected.map(p => p.type)).toEqual(['thread-history', 'thread-run-status']);
    subscription.unsubscribe();
    await consumed;
  });

  it('joins mid-run: drops saved parts, streams unsaved and live parts once', async () => {
    let stored: MastraDBMessage[] = [];
    const { emitRun, subscribe, pubsub } = setup(() => stored);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'start', payload: { messageId: 'm1' } });
    await run.part({ type: 'text-delta', payload: { text: 'saved' } });
    await new Promise(resolve => setTimeout(resolve, 5));
    stored = [assistantMessage('m1', new Date())];
    await new Promise(resolve => setTimeout(resolve, 5));
    await run.part({ type: 'text-delta', payload: { text: ' unsaved' } });

    const { subscription, collected, consumed } = await subscribe();
    await run.part({ type: 'text-delta', payload: { text: ' live' } });
    await run.part({ type: 'finish', payload: {} });
    await run.completed();
    await nextTicks(10);

    const texts = collected.filter(p => p.type === 'text-delta').map(p => p.payload.text);
    expect(collected[0].type).toBe('thread-history');
    expect(texts).toEqual([' unsaved', ' live']);
    expect(collected.filter(p => p.type === 'finish')).toHaveLength(1);
    subscription.unsubscribe();
    await consumed;
  });

  // A failed attempt's message is saved with its error before the error chunk is stamped, so the chunk can land a
  // millisecond after the saved message while the `start` history covers is held back.
  it('reports a failure stamped after its saved message without the start history covers', async () => {
    const savedAt = Date.now();
    const stored = [assistantMessage('m1', new Date(savedAt))];
    const { emit, subscribe, pubsub } = setup(() => stored);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const part = (part: unknown, producedAt: number) =>
      emit({ type: 'stream-part', runId, streamId, sourceId: 'origin', part, producedAt });
    await emit({ type: 'run-registered', runId, streamId, streamSeq: 1 });
    await part({ type: 'start', payload: { messageId: 'm1' } }, savedAt - 10);
    await part({ type: 'step-start', payload: { messageId: 'm1' } }, savedAt - 5);

    const { subscription, collected, consumed } = await subscribe();
    await part({ type: 'error', payload: { error: new Error('OVERLOADED') } }, savedAt + 1);
    await emit({ type: 'run-completed', runId, streamId, status: 'failed', persisted: true });
    await nextTicks(10);

    expect(collected.map(p => p.type)).toEqual(['thread-history', 'error', 'thread-run-status']);
    expect(collected[2]).toMatchObject({ payload: { status: 'failed' } });
    subscription.unsubscribe();
    await consumed;
  });

  it('drops a tool result already stored but keeps a newer state change', async () => {
    let stored: MastraDBMessage[] = [];
    const { emitRun, subscribe, pubsub } = setup(() => stored);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'start', payload: { messageId: 'm1' } });
    await run.part({ type: 'tool-call', payload: { toolCallId: 'tc-1', toolName: 't', args: {} } });
    stored = [assistantMessage('m1', new Date(Date.now() + 1_000))];

    const { subscription, collected, consumed } = await subscribe();
    await run.part({
      type: 'tool-result',
      payload: { toolCallId: 'tc-1', toolName: 't', result: 1, updatedAt: Date.now() + 2_000 },
    });
    await nextTicks(10);

    // The run is still going, so the joiner also gets its `start`.
    expect(collected.map(p => p.type)).toEqual(['thread-history', 'start', 'tool-result']);
    subscription.unsubscribe();
    await consumed;
  });

  it('passes perPage through and leaves subscribers without the option unchanged', async () => {
    const { emitRun, subscribe, recalls, pubsub } = setup(() => []);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const withHistory = await subscribe({ perPage: 5 });
    expect(recalls).toEqual([expect.objectContaining({ perPage: 5 })]);

    const plain = await subscribe(false);
    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'start', payload: { messageId: 'm1' } });
    await nextTicks(10);

    expect(recalls).toHaveLength(1);
    expect(plain.collected.map(p => p.type)).toEqual(['start']);
    expect(withHistory.collected.map(p => p.type)).toEqual(['thread-history', 'start']);
    expect(topic).toContain(threadId);
    for (const s of [withHistory, plain]) {
      s.subscription.unsubscribe();
      await s.consumed;
    }
  });

  it('reconnect gap: a new subscription gets parts published while disconnected, once', async () => {
    let stored: MastraDBMessage[] = [];
    const { emitRun, subscribe, pubsub } = setup(() => stored);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'start', payload: { messageId: 'm1' } });

    const first = await subscribe();
    await run.part({ type: 'text-delta', payload: { text: 'a' } });
    await nextTicks(10);
    first.subscription.unsubscribe();
    await first.consumed;

    await new Promise(resolve => setTimeout(resolve, 5));
    stored = [assistantMessage('m1', new Date())];
    await new Promise(resolve => setTimeout(resolve, 5));
    await run.part({ type: 'text-delta', payload: { text: 'b' } });

    const second = await subscribe();
    await run.part({ type: 'text-delta', payload: { text: 'c' } });
    await run.part({ type: 'finish', payload: {} });
    await run.completed();
    await nextTicks(10);

    const texts = second.collected.filter(p => p.type === 'text-delta').map(p => p.payload.text);
    expect(second.collected[0].type).toBe('thread-history');
    expect(texts).toEqual(['b', 'c']);
    expect(second.collected.filter(p => p.type === 'finish')).toHaveLength(1);
    second.subscription.unsubscribe();
    await second.consumed;
  });

  it('multi-instance: runtimes sharing one retained pubsub see the same history-filtered stream', async () => {
    let stored: MastraDBMessage[] = [];
    const { emitRun, subscribe, pubsub } = setup(() => stored);
    pubsub.owners.set([resourceId, threadId].join('\u0000'), runId);
    const done = emitRun('run-done', 'stream-done');
    await done.registered();
    await done.part({ type: 'start', payload: { messageId: 'm0' } });
    await done.part({ type: 'text-delta', payload: { text: 'old' } });
    await done.part({ type: 'finish', payload: {} });
    await done.completed();
    stored = [assistantMessage('m0', new Date())];

    const run = emitRun(runId, streamId);
    await run.registered();
    await run.part({ type: 'start', payload: { messageId: 'm1' } });
    const a = await subscribe(true);
    const b = await subscribe(true, new AgentThreadStreamRuntime());
    await run.part({ type: 'text-delta', payload: { text: 'live' } });
    await run.part({ type: 'finish', payload: {} });
    await run.completed();
    await nextTicks(10);

    for (const { collected } of [a, b]) {
      expect(collected[0].type).toBe('thread-history');
      expect(collected.filter(p => p.type === 'text-delta').map(p => p.payload.text)).toEqual(['live']);
      expect(collected.filter(p => p.type === 'finish')).toHaveLength(1);
    }
    expect(a.collected.map(p => p.type)).toEqual(b.collected.map(p => p.type));
    for (const s of [a, b]) {
      s.subscription.unsubscribe();
      await s.consumed;
    }
  });
});

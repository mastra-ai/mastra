/**
 * Shutting a replica down hands its thread runs back (#27364, case 5).
 *
 * Two Mastra instances stand in for two replicas: they share thread events,
 * as two processes share Redis, and one lease backend. One replica runs on a
 * thread while the other follows it. When the running replica shuts down for
 * a deploy, its process is about to die: it must say how each of its runs
 * ended and free the thread then, while it still can, rather than leave the
 * follower to wait out the lease and fail the run as having lost its lease.
 *
 * - case 5: a run parked on an approval.
 * - case 5b: a run still streaming. Shutdown aborts it and gives it a moment
 *   to wind down, then ends the run for everyone else.
 * - a pubsub without leases: the run still ends for everyone else.
 * - a partial resume: one of two suspended tool calls is resumed, so the run
 *   is still parked on the other while its resumed segment runs. Shutdown stops that
 *   segment too.
 * - an in-flight idle wake: a signal admitted the thread and is still starting its
 *   run, with no run record yet. Shutdown waits for that admission, so the run it
 *   starts is ended and its thread handed back like any other.
 * - case 5d: a claimed-owner wake still resolving the options it was claimed
 *   with, before it reserves anything. Shutdown waits for that start too.
 * - case 5e: the same hold, held until shutdown's grace runs out. The abandoned
 *   start must not take the thread or run at all once it is released.
 * - case 5f: a run held at registration until shutdown's grace ran out and
 *   returned. When its registration lands it must give the thread back rather
 *   than renew a lease for a process that has shut down.
 *
 * Either way, the replica stops renewing the lease once it has shut down.
 */
import { EventEmitter } from 'node:events';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '300';
});

import { EventEmitterPubSub } from '../../events/event-emitter';
import { describeForAllEngines } from '../../loop/test-utils/aimock/aimock-scenario';
import { isDurableEngineVariant, nativeExecutionEngine } from '../../loop/test-utils/aimock/types';
import type { EngineVariant } from '../../loop/test-utils/aimock/types';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { createTool } from '../../tools';
import type { ToolAction } from '../../tools';
import { waitMs } from '../../utils/test-waits';
import { Agent } from '../agent';
import { createDurableAgent, createEventedAgent } from '../durable';
import { assembleAgentFromFsEntry } from '../fs-routing';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { waitForCondition } from './signals-test-utils';

const RESOURCE = 'shutdown-user';
const LEASE_LOST = 'lost its lease before publishing a terminal event';
/** Shutdown's execution wait in this file; short so the grace expiry a test drives is cheap to reach. */
const DRAIN_TIMEOUT_MS = waitMs(200, 25);

/** One lease table shared by every replica, with real expiry, like Redis. */
class SharedLeases {
  leases = new Map<string, { owner: string; expiresAt: number }>();

  owner(key: string) {
    const lease = this.leases.get(key);
    return lease && lease.expiresAt > Date.now() ? lease.owner : undefined;
  }
}

class ReplicaPubSub extends EventEmitterPubSub {
  /** Set once the replica's process is gone: it reaches neither the lease backend nor anyone else. */
  dead = false;
  /** Lease renewals this replica sent. */
  renewals = 0;

  constructor(
    private shared: SharedLeases,
    events: EventEmitter,
  ) {
    super(events);
  }
  override async publish(...args: Parameters<EventEmitterPubSub['publish']>) {
    if (this.dead) return;
    return super.publish(...args);
  }
  override async acquireLease(key: string, owner: string, ttlMs: number) {
    if (this.dead) throw new Error('process exited');
    const current = this.shared.owner(key);
    if (current && current !== owner) return { acquired: false, owner: current };
    this.shared.leases.set(key, { owner, expiresAt: Date.now() + ttlMs });
    return { acquired: true, owner };
  }
  override async getLeaseOwner(key: string) {
    return this.shared.owner(key);
  }
  override async releaseLease(key: string, owner: string) {
    if (this.dead) throw new Error('process exited');
    if (this.shared.leases.get(key)?.owner === owner) this.shared.leases.delete(key);
  }
  override async renewLease(key: string, owner: string, ttlMs: number) {
    if (this.dead) throw new Error('process exited');
    this.renewals++;
    if (this.shared.owner(key) !== owner) return false;
    this.shared.leases.set(key, { owner, expiresAt: Date.now() + ttlMs });
    return true;
  }
  override async transferLease(key: string, fromOwner: string, toOwner: string) {
    if (this.dead) throw new Error('process exited');
    const lease = this.shared.leases.get(key);
    if (!lease || this.shared.owner(key) !== fromOwner) return false;
    this.shared.leases.set(key, { ...lease, owner: toOwner });
    return true;
  }
  /**
   * The emitter stands in for the shared backend, so closing it would cut the
   * other replica off too. A process closing its Redis connection doesn't.
   */
  override async close() {}
}

/** A shared pubsub without a lease backend, so the thread runtime falls back to running without leases. */
class LeaselessReplicaPubSub extends ReplicaPubSub {
  getLeaseProvider() {
    return undefined;
  }
}

describeForAllEngines('thread runs at shutdown', (engine: EngineVariant) => {
  let llm: LLMock;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
  });

  afterAll(async () => {
    await llm.stop();
  });

  function replica(
    shared: SharedLeases,
    events: EventEmitter,
    memory: MockMemory,
    tools: Record<string, ToolAction>,
    { leases = true }: { leases?: boolean } = {},
  ) {
    const pubsub = leases ? new ReplicaPubSub(shared, events) : new LeaselessReplicaPubSub(shared, events);
    const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llm.url.replace(/\/+$/, '')}/v1` });
    const model = openai('gpt-4o-mini');
    const base =
      engine === 'fs'
        ? assembleAgentFromFsEntry({
            name: 'shutdown-agent',
            config: { model, memory },
            instructionsMd: 'Keep ticking.',
            tools: Object.entries(tools).map(([key, tool]) => ({ key, tool })),
          })
        : new Agent({
            id: 'shutdown-agent',
            name: 'shutdown-agent',
            instructions: 'Keep ticking.',
            model,
            memory,
            tools,
          });
    const agent =
      engine === 'durable'
        ? createDurableAgent({ agent: base })
        : engine === 'evented'
          ? createEventedAgent({ agent: base, pubsub })
          : base;
    const executionEngine = nativeExecutionEngine(engine);
    const mastra = new Mastra({
      ...(executionEngine && { durable: { executionEngine } }),
      agents: engine === 'fs' ? {} : { agent },
      pubsub,
      logger: false,
    });
    if (engine === 'fs') mastra.__registerFsAgents({ agent: base });
    return { mastra, pubsub, agent: mastra.getAgent('agent') };
  }

  /** Follow the thread from a replica that isn't running it, recording what it sees. */
  async function follow(agent: Agent, threadId: string) {
    const subscription = await agent.subscribeToThread({ resourceId: RESOURCE, threadId });
    const types: string[] = [];
    const errors: string[] = [];
    let runEnded = false;
    void (async () => {
      for await (const part of subscription.stream) {
        types.push(part.type);
        if (part.type === 'error') errors.push(String(part.payload.error));
        if (part.type === 'finish' || part.type === 'error' || part.type === 'abort') runEnded = true;
      }
    })();
    return {
      types,
      errors,
      ended: () => runEnded || (types.length > 0 && !subscription.activeRunId()),
      unsubscribe: () => subscription.unsubscribe(),
    };
  }

  async function startStream(agent: Agent, prompt: string, threadId: string, extra: { requireToolApproval?: boolean }) {
    const result = await agent.stream(prompt, {
      maxSteps: 60,
      memory: { thread: threadId, resource: RESOURCE },
      ...extra,
    });
    const output = 'output' in result ? result.output : result;
    void output.consumeStream().catch(() => undefined);
    return output;
  }

  function tickTool(counter: { ticks: number }) {
    return createTool({
      id: 'tick',
      description: 'Tick once',
      inputSchema: z.object({}),
      execute: async () => {
        counter.ticks++;
        await new Promise(resolve => setTimeout(resolve, 20));
        return 'ticked';
      },
    });
  }

  it('stops a still-streaming run, ends it for followers and frees its thread (5b)', async () => {
    const threadId = `shutdown-running-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'keep running', sequenceIndex: i },
        { toolCalls: [{ id: `call_run_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const counter = { ticks: 0 };
    const running = replica(shared, events, memory, { tick: tickTool(counter) });
    const observer = replica(shared, events, memory, {});
    const follower = await follow(observer.agent, threadId);

    const output = await startStream(running.agent, 'keep running', threadId, {});
    await vi.waitFor(() => expect(counter.ticks).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    expect(shared.owner(key)).toBeDefined();

    await running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    // The thread is free as soon as shutdown returns, not one lease TTL later.
    expect(shared.owner(key)).toBeUndefined();
    // The run is stopped, so no tool of it runs once another replica can take the thread,
    // and nothing renews the lease any more.
    const ticksAtShutdown = counter.ticks;
    const renewalsAtShutdown = running.pubsub.renewals;
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(counter.ticks).toBe(ticksAtShutdown);
    expect(running.pubsub.renewals).toBe(renewalsAtShutdown);
    expect(shared.owner(key)).toBeUndefined();
    running.pubsub.dead = true;

    await vi.waitFor(() => expect(follower.ended()).toBe(true), { timeout: 5_000 });
    // Well past the lease TTL: the follower never reports a lost lease.
    await new Promise(resolve => setTimeout(resolve, 900));
    expect(follower.errors.filter(error => error.includes(LEASE_LOST))).toEqual([]);
    expect(follower.types).not.toContain('error');

    follower.unsubscribe();
    await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    void output;
  }, 20_000);

  it('stops a still-streaming run and ends it for followers on a pubsub without leases', async () => {
    const threadId = `shutdown-leaseless-${engine}`;
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'keep running without leases', sequenceIndex: i },
        { toolCalls: [{ id: `call_leaseless_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const counter = { ticks: 0 };
    const running = replica(shared, events, memory, { tick: tickTool(counter) }, { leases: false });
    const observer = replica(shared, events, memory, {}, { leases: false });
    const follower = await follow(observer.agent, threadId);

    await startStream(running.agent, 'keep running without leases', threadId, {});
    await vi.waitFor(() => expect(counter.ticks).toBeGreaterThanOrEqual(2), { timeout: 5_000 });

    await running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    const ticksAtShutdown = counter.ticks;
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(counter.ticks).toBe(ticksAtShutdown);
    running.pubsub.dead = true;

    await vi.waitFor(() => expect(follower.ended()).toBe(true), { timeout: 5_000 });
    expect(follower.types).not.toContain('error');

    follower.unsubscribe();
    await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
  }, 20_000);

  // #30480: recovery can continue a handed-back durable run under the same runId, so the hand-back isn't its final
  // outcome. Nothing recovers a regular agent's run, so its hand-back stays a failure.
  const handBackStatus = isDurableEngineVariant(engine) ? 'interrupted' : 'failed';
  it(`reports a handed-back run as ${handBackStatus} to run-status followers`, async () => {
    const threadId = `shutdown-status-${engine}`;
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'keep running for status', sequenceIndex: i },
        { toolCalls: [{ id: `call_status_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const counter = { ticks: 0 };
    const running = replica(shared, events, memory, { tick: tickTool(counter) });
    const observer = replica(shared, events, memory, {});
    const subscription = await observer.agent.subscribeToThread({
      resourceId: RESOURCE,
      threadId,
      withRunStatus: true,
    });
    const statuses: string[] = [];
    void (async () => {
      for await (const part of subscription.stream) {
        if (part.type === 'thread-run-status') statuses.push(part.payload.status);
      }
    })();

    await startStream(running.agent, 'keep running for status', threadId, {});
    await vi.waitFor(() => expect(counter.ticks).toBeGreaterThanOrEqual(2), { timeout: 5_000 });

    await running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    running.pubsub.dead = true;

    await vi.waitFor(() => expect(statuses).toEqual([handBackStatus]), { timeout: 5_000 });
    // Past the lease TTL: the lease watch reports nothing more.
    await new Promise(resolve => setTimeout(resolve, 900));
    expect(statuses).toEqual([handBackStatus]);

    subscription.unsubscribe();
    await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
  }, 20_000);

  // Only non-durable runs resume in the process that holds their thread run; durable resumes go through recovery.
  it.skipIf(isDurableEngineVariant(engine))(
    'stops the resumed segment of a run still parked on a sibling suspension and frees its thread',
    async () => {
      const threadId = `shutdown-partial-resume-${engine}`;
      const key = [RESOURCE, threadId].join('\u0000');
      llm.on(
        { userMessage: 'two suspensions' },
        {
          toolCalls: [
            { id: 'call_loop', name: 'loop', arguments: {} },
            { id: 'call_sibling', name: 'loop', arguments: {} },
          ],
        },
      );
      const shared = new SharedLeases();
      const events = new EventEmitter();
      events.setMaxListeners(0);
      const memory = new MockMemory();
      const loop = { ticks: 0, aborted: false };
      const loopTool = createTool({
        id: 'loop',
        description: 'Ask, then tick until aborted',
        inputSchema: z.object({}),
        execute: async (_input, context) => {
          if (!context?.agent?.resumeData) return await context?.agent?.suspend({ question: 'go?' });
          for (let i = 0; i < 250 && !context?.abortSignal?.aborted; i++) {
            loop.ticks++;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          loop.aborted = !!context?.abortSignal?.aborted;
          return 'looped';
        },
      });
      const running = replica(shared, events, memory, { loop: loopTool });
      const observer = replica(shared, events, memory, {});
      const follower = await follow(observer.agent, threadId);

      const output = await startStream(running.agent, 'two suspensions', threadId, {});
      await vi.waitFor(() => expect(follower.types.filter(type => type === 'tool-call-suspended')).toHaveLength(2), {
        timeout: 5_000,
      });

      const resumed = await running.agent.resumeStream(
        { answer: 'go' },
        { runId: output.runId, toolCallId: 'call_loop', memory: { thread: threadId, resource: RESOURCE } },
      );
      void resumed.consumeStream().catch(() => undefined);
      await vi.waitFor(() => expect(loop.ticks).toBeGreaterThanOrEqual(2), { timeout: 5_000 });

      await running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
      expect(loop.aborted).toBe(true);
      const ticksAtShutdown = loop.ticks;
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(loop.ticks).toBe(ticksAtShutdown);
      expect(shared.owner(key)).toBeUndefined();
      running.pubsub.dead = true;

      await new Promise(resolve => setTimeout(resolve, 900));
      expect(follower.errors.filter(error => error.includes(LEASE_LOST))).toEqual([]);

      follower.unsubscribe();
      await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    },
    20_000,
  );

  // Durable engines don't dispatch the sibling tool of a step that suspends on an approval.
  it.skipIf(isDurableEngineVariant(engine))(
    'stops a run whose step is still executing after it raised an approval',
    async () => {
      const threadId = `shutdown-suspending-${engine}`;
      const key = [RESOURCE, threadId].join('\u0000');
      llm.on(
        { userMessage: 'approve and sleep' },
        {
          toolCalls: [
            { id: 'call_guarded', name: 'guarded', arguments: {} },
            { id: 'call_slow', name: 'slow', arguments: {} },
          ],
        },
      );
      const shared = new SharedLeases();
      const events = new EventEmitter();
      events.setMaxListeners(0);
      const memory = new MockMemory();
      const slow = { started: false, finished: false, abortedAt: undefined as number | undefined };
      const guarded = createTool({
        id: 'guarded',
        description: 'Needs approval',
        inputSchema: z.object({}),
        requireApproval: true,
        execute: async () => 'guarded',
      });
      const slowTool = createTool({
        id: 'slow',
        description: 'Sleeps, ignoring aborts',
        inputSchema: z.object({}),
        execute: async (_input, context) => {
          slow.started = true;
          context?.abortSignal?.addEventListener('abort', () => (slow.abortedAt ??= Date.now()), { once: true });
          await new Promise(resolve => setTimeout(resolve, 3_000));
          slow.finished = true;
          return 'slept';
        },
      });
      const running = replica(shared, events, memory, { guarded, slow: slowTool });
      const observer = replica(shared, events, memory, {});
      const follower = await follow(observer.agent, threadId);

      await startStream(running.agent, 'approve and sleep', threadId, {});
      await vi.waitFor(
        () => {
          expect(follower.types).toContain('tool-call-approval');
          expect(slow.started).toBe(true);
        },
        { timeout: 5_000 },
      );
      const owner = shared.owner(key);
      expect(owner).toBeDefined();

      const shutdownStarted = Date.now();
      await running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
      // The step was still executing, so shutdown aborted it rather than treating the run as parked.
      expect(slow.abortedAt).toBeGreaterThanOrEqual(shutdownStarted);
      // The slow tool ignores the abort and still runs, so the thread isn't handed over: no release, no renewal.
      expect(slow.finished).toBe(false);
      expect(shared.owner(key)).toBe(owner);
      const renewalsAtShutdown = running.pubsub.renewals;
      // The kept lease lapses by its TTL; until the tool returns, nothing has released it early.
      await vi.waitFor(() => expect(shared.owner(key)).toBeUndefined(), { timeout: 2_000 });
      expect(slow.finished).toBe(false);
      expect(running.pubsub.renewals).toBe(renewalsAtShutdown);
      expect(follower.errors.filter(error => error.includes(LEASE_LOST))).toEqual([]);

      follower.unsubscribe();
      running.pubsub.dead = true;
      await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    },
    20_000,
  );

  it('waits for a tool winding down after the abort before freeing its thread', async () => {
    const threadId = `shutdown-winding-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    llm.on({ userMessage: 'wind down' }, { toolCalls: [{ id: 'call_winding', name: 'winding', arguments: {} }] });
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const winding = { started: false, finished: false };
    const windingTool = createTool({
      id: 'winding',
      description: 'Takes a moment to stop once aborted',
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        winding.started = true;
        await new Promise<void>(resolve =>
          context?.abortSignal?.addEventListener('abort', () => setTimeout(resolve, 150), { once: true }),
        );
        winding.finished = true;
        return 'stopped';
      },
    });
    const running = replica(shared, events, memory, { winding: windingTool });
    const observer = replica(shared, events, memory, {});
    const follower = await follow(observer.agent, threadId);

    await startStream(running.agent, 'wind down', threadId, {});
    await vi.waitFor(() => expect(winding.started).toBe(true), { timeout: 5_000 });
    expect(shared.owner(key)).toBeDefined();

    await running.mastra.shutdown({ drainTimeout: 0 });
    // The thread is handed over only once the aborted tool has stopped, not while it winds down.
    expect(winding.finished).toBe(true);
    expect(shared.owner(key)).toBeUndefined();
    expect(follower.errors.filter(error => error.includes(LEASE_LOST))).toEqual([]);

    follower.unsubscribe();
    running.pubsub.dead = true;
    await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
  }, 20_000);

  it('keeps the thread until the lease expires while an aborted tool keeps executing', async () => {
    const threadId = `shutdown-stubborn-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    llm.on({ userMessage: 'ignore abort' }, { toolCalls: [{ id: 'call_stubborn', name: 'stubborn', arguments: {} }] });
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const stubborn = { started: false, finished: false };
    const stubbornTool = createTool({
      id: 'stubborn',
      description: 'Ignores the abort and keeps working',
      inputSchema: z.object({}),
      execute: async () => {
        stubborn.started = true;
        await new Promise(resolve => setTimeout(resolve, 3_000));
        stubborn.finished = true;
        return 'done';
      },
    });
    const running = replica(shared, events, memory, { stubborn: stubbornTool });
    const observer = replica(shared, events, memory, {});
    const follower = await follow(observer.agent, threadId);

    await startStream(running.agent, 'ignore abort', threadId, {});
    await vi.waitFor(() => expect(stubborn.started).toBe(true), { timeout: 5_000 });
    const owner = shared.owner(key);
    expect(owner).toBeDefined();

    await running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    // The tool is still executing, so the thread isn't handed over: its lease lapses at the TTL instead.
    expect(stubborn.finished).toBe(false);
    expect(shared.owner(key)).toBe(owner);
    const renewalsAtShutdown = running.pubsub.renewals;
    await vi.waitFor(() => expect(shared.owner(key)).toBeUndefined(), { timeout: 2_000 });
    expect(running.pubsub.renewals).toBe(renewalsAtShutdown);
    expect(follower.errors.filter(error => error.includes(LEASE_LOST))).toEqual([]);

    follower.unsubscribe();
    running.pubsub.dead = true;
    await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
  }, 20_000);

  it('ends a run whose idle wake was still being admitted and frees its thread (5c)', async () => {
    const threadId = `shutdown-admitting-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'wake and keep ticking', sequenceIndex: i },
        { toolCalls: [{ id: `call_wake_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const counter = { ticks: 0 };

    const running = replica(shared, events, memory, { tick: tickTool(counter) });

    // Hold the wake between its admission and its registration. The admission is tracked before the
    // stream starts, but the run only enters a shutdown records snapshot once `registerRun` stores its
    // record, so holding there is exactly the window shutdown has to cover. The test releases it, not
    // a timer, so a shutdown that reads its records without waiting for the admission returns early
    // and leaves the run's lease and renewal behind.
    const originalRegisterRun = agentThreadStreamRuntime.registerRun.bind(agentThreadStreamRuntime);
    let releaseRegistration!: () => void;
    const registrationHeld = new Promise<void>(resolve => {
      releaseRegistration = resolve;
    });
    let held = false;
    const registerRunSpy = vi.spyOn(agentThreadStreamRuntime as never, 'registerRun' as never) as unknown as {
      mockImplementation: (impl: (...args: unknown[]) => unknown) => unknown;
      mockRestore: () => void;
    };
    registerRunSpy.mockImplementation((...args: unknown[]) => {
      const streamOptions = args[2] as { memory?: { thread?: string | { id?: string } } } | undefined;
      const thread = streamOptions?.memory?.thread;
      const targetThreadId = typeof thread === 'string' ? thread : thread?.id;
      if (!held && targetThreadId === threadId) {
        held = true;
        return registrationHeld.then(() => (originalRegisterRun as (...a: unknown[]) => unknown)(...args));
      }
      return (originalRegisterRun as (...a: unknown[]) => unknown)(...args);
    });

    let shutdownDone = false;
    let shutdown: Promise<unknown> | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseRegistration();
    };
    try {
      const sent = running.agent.sendSignal(
        { type: 'user-message', contents: 'wake and keep ticking' },
        { resourceId: RESOURCE, threadId, ifIdle: { behavior: 'wake' } },
      );
      // A woken run advances only while someone consumes its stream; leave it running like an app would.
      void sent.accepted
        .then(admission => {
          const output = (admission as { output?: { consumeStream?: () => Promise<unknown> } }).output;
          void output?.consumeStream?.().catch(() => undefined);
        })
        .catch(() => undefined);
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 5_000 });
      expect(shared.owner(key)).toBeDefined();

      shutdown = running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS }).then(() => {
        shutdownDone = true;
      });
      // Shutdown waits for the admission instead of reading its records and missing the run.
      // Give a shutdown that ignores the admission real time to return; without the wait it
      // resolves here, long before the release.
      const negativeDeadline = Date.now() + 250;
      while (Date.now() < negativeDeadline) await new Promise(resolve => setImmediate(resolve));
      expect(shutdownDone).toBe(false);

      release();
      registerRunSpy.mockRestore();
      await shutdown;
      expect(shutdownDone).toBe(true);

      // The thread is free as soon as shutdown returns, not one lease TTL later.
      expect(shared.owner(key)).toBeUndefined();
      // Nothing of the admitted run runs once another replica can take the thread, and nothing renews
      // its lease any more.
      const ticksAtShutdown = counter.ticks;
      const renewalsAtShutdown = running.pubsub.renewals;
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(counter.ticks).toBe(ticksAtShutdown);
      expect(running.pubsub.renewals).toBe(renewalsAtShutdown);
      expect(shared.owner(key)).toBeUndefined();
    } finally {
      release();
      registerRunSpy.mockRestore();
      await Promise.allSettled([shutdown]);
      running.pubsub.dead = true;
    }
  }, 20_000);

  it('stops renewing and frees the thread while an abandoned wake is still stalled (5h)', async () => {
    const threadId = `shutdown-claim-stalled-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'wake stalled', sequenceIndex: i },
        { toolCalls: [{ id: `call_stalled_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const counter = { ticks: 0 };

    const running = replica(shared, events, memory, { tick: tickTool(counter) });

    let threadRenewals = 0;
    const originalRenew = running.pubsub.renewLease.bind(running.pubsub);
    const renewSpy = vi.spyOn(running.pubsub, 'renewLease').mockImplementation(async (k, owner, ttl) => {
      if (k === key) threadRenewals++;
      return originalRenew(k, owner, ttl);
    });

    // Hold the wake where it can stay stalled for as long as the test likes: past its admission, inside
    // `agent.stream`, before its registration. By then it has armed its renewal timer and taken the
    // thread lease, so those are exactly what shutdown has to take back.
    const originalRegisterRun = agentThreadStreamRuntime.registerRun.bind(agentThreadStreamRuntime);
    let releaseRegistration!: () => void;
    const registrationHeld = new Promise<void>(resolve => {
      releaseRegistration = resolve;
    });
    let held = false;
    const registerRunSpy = vi.spyOn(agentThreadStreamRuntime as never, 'registerRun' as never) as unknown as {
      mockImplementation: (impl: (...args: unknown[]) => unknown) => unknown;
      mockRestore: () => void;
    };
    registerRunSpy.mockImplementation((...args: unknown[]) => {
      const streamOptions = args[2] as { memory?: { thread?: string | { id?: string } } } | undefined;
      const thread = streamOptions?.memory?.thread;
      const targetThreadId = typeof thread === 'string' ? thread : thread?.id;
      if (!held && targetThreadId === threadId) {
        held = true;
        return registrationHeld.then(() => (originalRegisterRun as (...a: unknown[]) => unknown)(...args));
      }
      return (originalRegisterRun as (...a: unknown[]) => unknown)(...args);
    });

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseRegistration();
    };
    try {
      const sent = running.agent.sendSignal(
        { type: 'user-message', contents: 'wake stalled' },
        { resourceId: RESOURCE, threadId, ifIdle: { behavior: 'wake' } },
      );
      void sent.accepted
        .then(admission => {
          const output = (admission as { output?: { consumeStream?: () => Promise<unknown> } }).output;
          void output?.consumeStream?.().catch(() => undefined);
        })
        .catch(() => undefined);
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 5_000 });
      // The stalled start holds the thread: this lease and renewal are what shutdown must take back.
      expect(shared.owner(key)).toBeDefined();

      await running.mastra.shutdown({ drainTimeout: 1 });
      const ticksAtShutdown = counter.ticks;

      // Still stalled: shutdown stopped the renewal the start had already armed and gave the exact
      // lease back, instead of leaving a shut-down process holding and renewing the thread.
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(shared.owner(key)).toBeUndefined();
      const renewalsAtShutdown = threadRenewals;
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(threadRenewals).toBe(renewalsAtShutdown);
      expect(shared.owner(key)).toBeUndefined();
      // Nothing of the abandoned start runs after the hand-back either: its registration is refused, so
      // the model and its tools are not called again.
      expect(counter.ticks).toBe(ticksAtShutdown);
    } finally {
      release();
      registerRunSpy.mockRestore();
      renewSpy.mockRestore();
      running.pubsub.dead = true;
    }
  }, 20_000);

  it('gives the thread back when a wake registers only after shutdown gave up on it (5f)', async () => {
    const threadId = `shutdown-registration-timeout-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'wake late', sequenceIndex: i },
        { toolCalls: [{ id: `call_late_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();

    const counter = { ticks: 0 };
    const running = replica(shared, events, memory, { tick: tickTool(counter) });
    // A replica that only watches the thread: a refused start has to show up as no work at all.
    const observer = replica(shared, events, memory, { tick: tickTool({ ticks: 0 }) });
    const follower = await follow(observer.agent, threadId);

    // Only the thread lease's own renewals: the wake's lease is the one that has to stop, while other
    // keys on the pubsub renew on their own timers.
    let threadRenewals = 0;
    const originalRenew = running.pubsub.renewLease.bind(running.pubsub);
    const renewSpy = vi.spyOn(running.pubsub, 'renewLease').mockImplementation(async (k, owner, ttl) => {
      if (k === key) threadRenewals++;
      return originalRenew(k, owner, ttl);
    });

    // Hold the wake between its admission and its registration, past shutdown's grace: its start was
    // abandoned, so the registration that lands afterwards must not take the thread the process gave
    // back.
    const originalRegisterRun = agentThreadStreamRuntime.registerRun.bind(agentThreadStreamRuntime);
    let releaseRegistration!: () => void;
    const registrationHeld = new Promise<void>(resolve => {
      releaseRegistration = resolve;
    });
    let held = false;
    const registerRunSpy = vi.spyOn(agentThreadStreamRuntime as never, 'registerRun' as never) as unknown as {
      mockImplementation: (impl: (...args: unknown[]) => unknown) => unknown;
      mockRestore: () => void;
    };
    registerRunSpy.mockImplementation((...args: unknown[]) => {
      const streamOptions = args[2] as { memory?: { thread?: string | { id?: string } } } | undefined;
      const thread = streamOptions?.memory?.thread;
      const targetThreadId = typeof thread === 'string' ? thread : thread?.id;
      if (!held && targetThreadId === threadId) {
        held = true;
        return registrationHeld.then(() => (originalRegisterRun as (...a: unknown[]) => unknown)(...args));
      }
      return (originalRegisterRun as (...a: unknown[]) => unknown)(...args);
    });

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseRegistration();
    };
    try {
      const sent = running.agent.sendSignal(
        { type: 'user-message', contents: 'wake late' },
        { resourceId: RESOURCE, threadId, ifIdle: { behavior: 'wake' } },
      );
      // A woken run advances only while someone consumes its stream; leave it running like an app would.
      void sent.accepted
        .then(admission => {
          const output = (admission as { output?: { consumeStream?: () => Promise<unknown> } }).output;
          void output?.consumeStream?.().catch(() => undefined);
        })
        .catch(() => undefined);
      await vi.waitFor(() => expect(held).toBe(true), { timeout: 5_000 });
      // The wake took the thread before it registered, so this is the lease its registration has to
      // give back once it learns the start was given up on.
      expect(shared.owner(key)).toBeDefined();

      // The grace floors at 500ms, so even a 1ms drain timeout waits out a full grace while the run is
      // held at registration: shutdown returns with the start still on its way in.
      await running.mastra.shutdown({ drainTimeout: 1 });
      // Work the start did while shutdown was still waiting for it, which is what shutdown waiting means.
      const ticksAtShutdown = counter.ticks;

      release();
      registerRunSpy.mockRestore();

      // The registration ran after shutdown gave the thread back, so it must not take it: the lease is
      // released and its renewal stopped, and the next replica can start at once.
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(shared.owner(key)).toBeUndefined();
      const renewalsAfterRegistration = threadRenewals;
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(threadRenewals).toBe(renewalsAfterRegistration);
      expect(shared.owner(key)).toBeUndefined();
      // Refused means no run-side effects after the hand-back: the registration that lands late neither
      // takes the thread nor resumes the run, and a replica watching the thread never sees its work.
      expect(counter.ticks).toBe(ticksAtShutdown);
      expect(follower.types).not.toContain('tool-call');
      expect(follower.types).not.toContain('text-delta');
    } finally {
      release();
      registerRunSpy.mockRestore();
      renewSpy.mockRestore();
      follower.unsubscribe();
      running.pubsub.dead = true;
      await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    }
  }, 20_000);

  it('does not start either of two wakes on one thread that shutdown gave up on (5g)', async () => {
    const threadId = `shutdown-two-starts-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'wake the claimed owner', sequenceIndex: i },
        { toolCalls: [{ id: `call_two_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();

    const running = replica(shared, events, memory, { tick: tickTool({ ticks: 0 }) });

    // Runs that register for this thread after shutdown gave up on their start, counted per thread.
    let registrations = 0;
    const originalRegisterRun = agentThreadStreamRuntime.registerRun.bind(agentThreadStreamRuntime);
    const registerRunSpy = vi.spyOn(agentThreadStreamRuntime as never, 'registerRun' as never) as unknown as {
      mockImplementation: (impl: (...args: unknown[]) => unknown) => unknown;
      mockRestore: () => void;
    };
    registerRunSpy.mockImplementation((...args: unknown[]) => {
      const streamOptions = args[2] as { memory?: { thread?: string | { id?: string } } } | undefined;
      const thread = streamOptions?.memory?.thread;
      const targetThreadId = typeof thread === 'string' ? thread : thread?.id;
      if (targetThreadId === threadId) registrations++;
      return (originalRegisterRun as (...a: unknown[]) => unknown)(...args);
    });

    // Both wakes suspend in the options their claim was made with, so both are still on their way in
    // when shutdown takes its snapshot: the second must not hide the first from it, and neither may
    // take the thread once the grace has run out.
    let optionsRequests = 0;
    let releaseOptions!: () => void;
    const optionsHeld = new Promise<void>(resolve => {
      releaseOptions = resolve;
    });
    const claim = await running.agent.claimThreadOwnership({
      resourceId: RESOURCE,
      threadId,
      streamOptions: async () => {
        optionsRequests++;
        await optionsHeld;
        return { memory: { resource: RESOURCE, thread: threadId } };
      },
    });
    expect(claim.claimed).toBe(true);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseOptions();
    };
    try {
      for (let i = 0; i < 2; i++) {
        const sent = running.agent.sendSignal(
          { type: 'user-message', contents: 'wake the claimed owner' },
          { resourceId: RESOURCE, threadId, ifIdle: { behavior: 'wake' } },
        );
        // A wake that is not started is refused; that is shutdown's decision, not a test failure.
        void sent.accepted
          .then(admission => {
            void admission.output?.consumeStream?.().catch(() => undefined);
          })
          .catch(() => undefined);
      }
      await waitForCondition(() => optionsRequests >= 2, 5_000);
      expect(shared.owner(key)).toBeUndefined();

      // The grace floors at 500ms: both starts are still held when it runs out and shutdown returns.
      await running.mastra.shutdown({ drainTimeout: 1 });

      release();
      // Give a start that was not invalidated real time to take the thread, register its run and tick.
      await new Promise(resolve => setTimeout(resolve, 500));

      expect(shared.owner(key)).toBeUndefined();
      expect(registrations).toBe(0);
    } finally {
      release();
      registerRunSpy.mockRestore();
      claim.unsubscribe();
      running.pubsub.dead = true;
    }
  }, 20_000);

  it('waits for a claimed-owner wake still resolving its stream options, then hands its run back (5d)', async () => {
    const threadId = `shutdown-claim-starting-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'wake the claimed owner', sequenceIndex: i },
        { toolCalls: [{ id: `call_claimed_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const running = replica(shared, events, memory, { tick: tickTool({ ticks: 0 }) });
    const observer = replica(shared, events, memory, {});
    const follower = await follow(observer.agent, threadId);

    // The thread lease's own renewals, counted by key: the claim lease renews its own key on a timer
    // and shutdown does not touch claims, so the pubsub's total renewal count keeps climbing either way.
    let threadRenewals = 0;
    const originalRenew = running.pubsub.renewLease.bind(running.pubsub);
    const renewSpy = vi.spyOn(running.pubsub, 'renewLease').mockImplementation(async (k, owner, ttl) => {
      if (k === key) threadRenewals++;
      return originalRenew(k, owner, ttl);
    });

    // The claimed owner's options are a function, so the wake suspends inside `#startClaimedIdleRun`
    // before it reserves the thread: `resolveStreamOptions` runs on the first pass, while the pending
    // admission is only registered after it. That is the window a single shutdown snapshot can miss
    // entirely, because the wake has taken neither the thread lease nor a run record yet. The test
    // releases the gate itself, so a shutdown that reads its admissions once without rescanning
    // returns here and leaves the wake to start a run and renew a lease after the process said it
    // was done.
    let optionsRequested = false;
    let releaseOptions!: () => void;
    const optionsHeld = new Promise<void>(resolve => {
      releaseOptions = resolve;
    });
    const claim = await running.agent.claimThreadOwnership({
      resourceId: RESOURCE,
      threadId,
      streamOptions: async () => {
        optionsRequested = true;
        await optionsHeld;
        return { memory: { resource: RESOURCE, thread: threadId } };
      },
    });
    expect(claim.claimed).toBe(true);

    let shutdownDone = false;
    let shutdown: Promise<unknown> | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releaseOptions();
    };
    try {
      const sent = running.agent.sendSignal(
        { type: 'user-message', contents: 'wake the claimed owner' },
        { resourceId: RESOURCE, threadId, ifIdle: { behavior: 'wake' } },
      );
      // A woken run advances only while someone consumes its stream; leave it running like an app would.
      void sent.accepted
        .then(admission => {
          const output = (admission as { output?: { consumeStream?: () => Promise<unknown> } }).output;
          void output?.consumeStream?.().catch(() => undefined);
        })
        .catch(() => undefined);
      await waitForCondition(() => optionsRequested, 5_000);
      // Nothing is reserved yet: no thread lease, and the wake has not reached its admission.
      expect(shared.owner(key)).toBeUndefined();

      shutdown = running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS }).then(() => {
        shutdownDone = true;
      });
      // Shutdown waits for the start instead of reading its admissions once and missing it. Give a
      // shutdown that ignores it real time to return; without the wait it resolves here.
      const negativeDeadline = Date.now() + 250;
      while (Date.now() < negativeDeadline) await new Promise(resolve => setImmediate(resolve));
      expect(shutdownDone).toBe(false);

      release();
      await shutdown;
      expect(shutdownDone).toBe(true);

      // The thread is free as soon as shutdown returns, not one lease TTL later.
      expect(shared.owner(key)).toBeUndefined();
      // The run shutdown waited for is ended for everyone else, and nothing renews its lease any more.
      await vi.waitFor(() => expect(follower.ended()).toBe(true), { timeout: 5_000 });
      const renewalsAtShutdown = threadRenewals;
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(threadRenewals).toBe(renewalsAtShutdown);
      expect(shared.owner(key)).toBeUndefined();
    } finally {
      release();
      renewSpy.mockRestore();
      claim.unsubscribe();
      follower.unsubscribe();
      await Promise.allSettled([shutdown]);
      running.pubsub.dead = true;
      await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    }
  }, 20_000);

  it('does not start a claimed-owner wake that outlived the shutdown grace (5e)', async () => {
    const threadId = `shutdown-claim-abandoned-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    for (let i = 0; i < 60; i++) {
      llm.on(
        { userMessage: 'wake the claimed owner', sequenceIndex: i },
        { toolCalls: [{ id: `call_claimed_${i}`, name: 'tick', arguments: {} }] },
      );
    }
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const running = replica(shared, events, memory, { tick: tickTool({ ticks: 0 }) });

    // A wake released after shutdown's grace must never take the thread, start a run, or renew a
    // lease: shutdown invalidated the start it stopped waiting for, and the start has to notice.
    let threadRenewals = 0;
    const originalRenew = running.pubsub.renewLease.bind(running.pubsub);
    const renewSpy = vi.spyOn(running.pubsub, 'renewLease').mockImplementation(async (k, owner, ttl) => {
      if (k === key) threadRenewals++;
      return originalRenew(k, owner, ttl);
    });
    let registrations = 0;
    const originalRegisterRun = agentThreadStreamRuntime.registerRun.bind(agentThreadStreamRuntime);
    const registerSpy = vi.spyOn(agentThreadStreamRuntime as never, 'registerRun' as never) as unknown as {
      mockImplementation: (impl: (...args: unknown[]) => unknown) => unknown;
      mockRestore: () => void;
    };
    registerSpy.mockImplementation((...args: unknown[]) => {
      const streamOptions = args[2] as { memory?: { thread?: string | { id?: string } } } | undefined;
      const thread = streamOptions?.memory?.thread;
      const targetThreadId = typeof thread === 'string' ? thread : thread?.id;
      if (targetThreadId === threadId) registrations++;
      return (originalRegisterRun as (...a: unknown[]) => unknown)(...args);
    });

    let optionsRequested = false;
    let releaseOptions!: () => void;
    const optionsHeld = new Promise<void>(resolve => {
      releaseOptions = resolve;
    });
    const claim = await running.agent.claimThreadOwnership({
      resourceId: RESOURCE,
      threadId,
      streamOptions: async () => {
        optionsRequested = true;
        await optionsHeld;
        return { memory: { resource: RESOURCE, thread: threadId } };
      },
    });
    expect(claim.claimed).toBe(true);

    let shutdown: Promise<unknown> | undefined;
    try {
      const sent = running.agent.sendSignal(
        { type: 'user-message', contents: 'wake the claimed owner' },
        { resourceId: RESOURCE, threadId, ifIdle: { behavior: 'wake' } },
      );
      // The wake is refused once its start is abandoned, so the caller sees a rejection.
      const acceptance = sent.accepted.then(
        () => undefined,
        (error: unknown) => error,
      );
      await waitForCondition(() => optionsRequested, 5_000);

      // The grace floors at 500ms, so a 1ms drain timeout still waits out a full grace and invalidates
      // the start before this returns.
      shutdown = running.mastra.shutdown({ drainTimeout: 1 });
      await shutdown;

      releaseOptions();
      // Real time for a start that was not invalidated to take the lease, register its run and renew.
      await new Promise(resolve => setTimeout(resolve, 500));

      expect(shared.owner(key)).toBeUndefined();
      expect(registrations).toBe(0);
      expect(threadRenewals).toBe(0);
      expect(await acceptance).toBeInstanceOf(Error);
    } finally {
      releaseOptions();
      renewSpy.mockRestore();
      registerSpy.mockRestore();
      claim.unsubscribe();
      await Promise.allSettled([shutdown]);
      running.pubsub.dead = true;
    }
  }, 20_000);

  it('announces a run parked on an approval as suspended and frees its thread (5)', async () => {
    const threadId = `shutdown-parked-${engine}`;
    const key = [RESOURCE, threadId].join('\u0000');
    llm.on({ userMessage: 'needs approval' }, { toolCalls: [{ id: 'call_parked', name: 'tick', arguments: {} }] });
    const shared = new SharedLeases();
    const events = new EventEmitter();
    events.setMaxListeners(0);
    const memory = new MockMemory();
    const counter = { ticks: 0 };
    const running = replica(shared, events, memory, { tick: tickTool(counter) });
    const observer = replica(shared, events, memory, {});
    const follower = await follow(observer.agent, threadId);

    await startStream(running.agent, 'needs approval', threadId, { requireToolApproval: true });
    await vi.waitFor(() => expect(follower.types).toContain('tool-call-approval'), { timeout: 5_000 });
    expect(shared.owner(key)).toBeDefined();

    await running.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
    expect(shared.owner(key)).toBeUndefined();
    // Nothing renews the parked run's lease after shutdown.
    const renewalsAtShutdown = running.pubsub.renewals;
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(running.pubsub.renewals).toBe(renewalsAtShutdown);
    expect(shared.owner(key)).toBeUndefined();
    running.pubsub.dead = true;

    await new Promise(resolve => setTimeout(resolve, 900));
    expect(follower.errors.filter(error => error.includes(LEASE_LOST))).toEqual([]);
    expect(follower.types).not.toContain('error');
    expect(counter.ticks).toBe(0);

    follower.unsubscribe();
    await observer.mastra.shutdown({ drainTimeout: DRAIN_TIMEOUT_MS });
  }, 20_000);
});

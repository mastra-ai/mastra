/**
 * The claim of a durable execution names the thread stream its output belongs to, and a resumed run holds the thread
 * lease under its own claim (COR-1690).
 *
 * On the evented engine, steps run on workers in other processes. They learn about the run only from the claim the
 * workflow events carry, so the claim names the thread stream the starting, resuming or recovering process registered,
 * and that registration exists before the workflow is dispatched. A resume takes a new claim generation, and the thread
 * lease moves to that generation's owner before dispatch, wherever the resume runs.
 *
 * Each process is its own module registry (its own thread runtime and run registry). They share storage and a broker
 * with one lease table.
 */
import { EventEmitter } from 'node:events';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';

vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '300';
});

import { EventEmitterPubSub } from '../../events/event-emitter';
import type { Event, EventCallback, SubscribeOptions } from '../../events/types';
import { killableProcess } from '../../mastra/test-utils/killable-process';
import { LeasingBrokerConnection } from '../../mastra/test-utils/shared-broker';
import { InMemoryStore } from '../../storage/mock';
import { DurableStepIds } from '../durable/constants';
import type { DurableExecutionClaim } from '../durable/execution-fence';
import { MASTRA_DURABLE_EXECUTIONS_KEY, getExecutionClaim } from '../durable/execution-fence';
import { agentThreadStreamKey, agentThreadStreamTopic } from '../thread-stream-topic';

const RESOURCE = 'claim-user';
/** The lease TTL set above. Renewals run every third of it. */
const LEASE_TTL_MS = 300;
const ANSWER = 'the final answer';
const PROMPT = 'Inspect, then answer.';

/** The claim generation a thread lease owner names, in the owner format every process writes. */
function ownerGeneration(owner: string | undefined): number | undefined {
  const prefix = 'mastra:thread-lease:';
  if (!owner?.startsWith(prefix)) return undefined;
  const [, kind, value] = JSON.parse(owner.slice(prefix.length)) as [string, string, unknown];
  return kind === 'generation' && typeof value === 'number' ? value : undefined;
}

type Published = { process: string; topic: string; type: string; data: any };

/** One process's broker connection. It records what it publishes and the lease calls it makes. */
class ProcessConnection extends LeasingBrokerConnection {
  /** Owners this process asked to renew, in order. */
  readonly renewals: string[] = [];
  /** Renewals the lease table answered, in order of their answers. */
  readonly renewAnswers: Array<{ owner: string; renewed: boolean }> = [];
  /** Acquisitions the lease table answered, in order of their answers. */
  readonly acquireAnswers: Array<{ owner: string; acquired: boolean }> = [];
  /** Answers each renewal of an owner it returns a promise for only once that promise settles. */
  holdRenewal: ((owner: string) => Promise<void> | undefined) | undefined;
  /** Holds each thread event of this type that this process publishes until the promise settles. */
  holdThreadEvent: { type: string; entered: () => void; until: Promise<void> } | undefined;
  /** Makes the publish of each thread event of this type that this process sends reject with `error`. */
  failThreadEvent: { type: string; error: unknown } | undefined;
  /** Makes each subscription this process opens to a thread topic reject with this error. */
  failThreadSubscription: Error | undefined;
  /** The broker keeps each thread event of this type that this process publishes, then the publish rejects. */
  failThreadEventReply: { type: string; error: unknown } | undefined;
  /** Runs in place of each lease transfer this process asks for; `transfer` performs the real one. */
  onTransfer: ((fromOwner: string, toOwner: string, transfer: () => Promise<boolean>) => Promise<boolean>) | undefined;

  /**
   * `threadBacklog`, when given, is the broker's retained thread topics: every thread event is kept there, and a new
   * subscription to a thread topic gets that backlog before later events, as Redis Streams delivers it.
   */
  constructor(
    readonly name: string,
    emitter: EventEmitter,
    leases: EventEmitterPubSub,
    readonly published: Published[],
    readonly threadBacklog?: Map<string, Event[]>,
  ) {
    super(emitter, false, leases);
  }

  /**
   * Record a publish that reaches other processes, after any hold or failure the test set for it, so the record's
   * order is the order the broker received them in.
   */
  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    const type = (event.data as { type?: string } | undefined)?.type ?? event.type;
    const isThreadEvent = topic.startsWith('agent.thread-stream.');
    const held = this.holdThreadEvent;
    if (held && isThreadEvent && type === held.type) {
      held.entered();
      await held.until;
    }
    const failure = this.failThreadEvent;
    if (failure && isThreadEvent && type === failure.type) throw failure.error;
    if (!options?.localOnly) this.published.push({ process: this.name, topic, type, data: event.data });
    if (isThreadEvent && !options?.localOnly && this.threadBacklog) {
      const kept = this.threadBacklog.get(topic) ?? [];
      kept.push({ ...event, id: crypto.randomUUID(), createdAt: new Date() } as Event);
      this.threadBacklog.set(topic, kept);
    }
    await super.publish(topic, event, options);
    const lostReply = this.failThreadEventReply;
    if (lostReply && isThreadEvent && type === lostReply.type) throw lostReply.error;
  }

  /** Each thread-topic callback's replaying wrapper, so unsubscribing finds it. */
  readonly #replayed = new Map<string, Map<EventCallback, EventCallback>>();

  /** Unsubscribe the wrapper a replaying subscription put in place of the callback. */
  override unsubscribe(topic: string, cb: EventCallback) {
    const replayed = this.#replayed.get(topic)?.get(cb);
    if (replayed) this.#replayed.get(topic)!.delete(cb);
    return super.unsubscribe(topic, replayed ?? cb);
  }

  /**
   * Fail a thread-topic subscription if the test asked to, as a broker that refuses it would. With a retained backlog,
   * a thread-topic subscription first gets the backlog, then the events published since it subscribed.
   */
  override async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions) {
    if (this.failThreadSubscription && topic.startsWith('agent.thread-stream.')) throw this.failThreadSubscription;
    if (!this.threadBacklog || !topic.startsWith('agent.thread-stream.')) return super.subscribe(topic, cb, options);
    const backlog = [...(this.threadBacklog.get(topic) ?? [])];
    let replaying = true;
    const queued: Array<[Event, (() => Promise<void>) | undefined]> = [];
    const replayed: EventCallback = (event, ack) => {
      if (replaying) {
        queued.push([event, ack]);
        return;
      }
      return cb(event, ack);
    };
    if (!this.#replayed.has(topic)) this.#replayed.set(topic, new Map());
    this.#replayed.get(topic)!.set(cb, replayed);
    await super.subscribe(topic, replayed, options);
    // Like Redis Streams, the backlog is read after subscribe() returns, and before later events.
    setTimeout(
      () =>
        void (async () => {
          for (const event of backlog) await cb(event, async () => {});
          while (queued.length) {
            const [event, ack] = queued.shift()!;
            await cb(event, ack ?? (async () => {}));
          }
          replaying = false;
        })(),
      0,
    );
  }

  /** Record the renewal, hold it if the test asked to, then record the lease table's answer. */
  override async renewLease(key: string, owner: string, ttlMs: number) {
    this.renewals.push(owner);
    const held = this.holdRenewal?.(owner);
    if (held) await held;
    const renewed = await super.renewLease(key, owner, ttlMs);
    this.renewAnswers.push({ owner, renewed });
    return renewed;
  }

  /** Runs before each acquisition this process asks for, for a test that acts on the lease table first. */
  beforeAcquire: ((owner: string) => Promise<void>) | undefined;

  /** Runs after the lease table answered an acquisition and before the answer reaches this process, as a slow reply. */
  afterAcquire: ((owner: string, acquired: boolean) => Promise<void>) | undefined;

  /**
   * Let the test act on the lease table first, record the lease table's answer to an acquisition, and let the test
   * hold that answer.
   */
  override async acquireLease(key: string, owner: string, ttlMs: number) {
    await this.beforeAcquire?.(owner);
    const lease = await super.acquireLease(key, owner, ttlMs);
    this.leaseHistory?.push({ process: this.name, call: 'acquire', owner, done: lease.acquired, at: Date.now() });
    await this.afterAcquire?.(owner, lease.acquired);
    this.acquireAnswers.push({ owner, acquired: lease.acquired });
    return lease;
  }

  /** The lease table's changes made through any process, in the order the table made them. */
  leaseHistory: LeaseChange[] | undefined;

  /** Record the lease table's answer to a release. */
  override async releaseLease(key: string, owner: string) {
    const ownerBefore = await super.getLeaseOwner(key);
    await super.releaseLease(key, owner);
    this.leaseHistory?.push({
      process: this.name,
      call: 'release',
      owner,
      done: ownerBefore === owner,
      at: Date.now(),
    });
  }

  /** Holds each read of a lease owner this process makes until the promise settles. */
  holdLeaseRead: Promise<void> | undefined;

  /** Hold the read if the test asked to, as a lease backend that does not answer would. */
  override async getLeaseOwner(key: string) {
    if (this.holdLeaseRead) await this.holdLeaseRead;
    return super.getLeaseOwner(key);
  }

  /** Let the test's `onTransfer` stand in for the transfer, if it set one. */
  override transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number) {
    const transfer = async () => {
      const done = await super.transferLease(key, fromOwner, toOwner, ttlMs);
      this.leaseHistory?.push({
        process: this.name,
        call: 'transfer',
        owner: fromOwner,
        to: toOwner,
        done,
        at: Date.now(),
      });
      return done;
    };
    return this.onTransfer ? this.onTransfer(fromOwner, toOwner, transfer) : transfer();
  }
}

/** One change the lease table was asked for, and whether it made it. */
type LeaseChange = {
  process: string;
  call: 'acquire' | 'transfer' | 'release';
  owner: string;
  to?: string;
  done: boolean;
  at: number;
};

/**
 * Whether a lease transfer is a resume moving the thread lease to its claim's generation. Matched on the owner it moves
 * to, so a hook does not depend on which owner held the lease at the moment the resume moved it. A retake's handoff
 * from its temporary token is not a resume.
 */
function isResumeMove(fromOwner: string, toOwner: string, parkedOwner: string): boolean {
  return !isRetakeOwner(fromOwner) && toOwner !== parkedOwner && ownerGeneration(toOwner) !== undefined;
}

/** Whether a thread lease owner is a retake's temporary token, in the owner format every process writes. */
function isRetakeOwner(owner: string): boolean {
  const prefix = 'mastra:thread-lease:';
  return owner.startsWith(prefix) && (JSON.parse(owner.slice(prefix.length)) as unknown[])[1] === 'retake';
}

/**
 * Processes running one agent. Its model calls `inspect`, then with `approval` also `step`, which needs approval, and
 * then answers. It picks its reply from the tool results the prompt holds, so a recovered run that calls the model
 * again gets the same reply. Each tool records the claim its execution carries and waits until the tools are open
 * (`openTools`, closed again with `closeTools`); a tool called in a process named in `hangIn` never returns. With
 * `retainThreadTopics` the broker keeps thread topics and replays them to a new subscriber.
 */
async function cluster({ approval = false, hangIn = [] as string[], retainThreadTopics = false } = {}) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const leases = new EventEmitterPubSub();
  const storage = new InMemoryStore();
  const published: Published[] = [];
  const threadBacklog = retainThreadTopics ? new Map<string, Event[]>() : undefined;
  const leaseHistory: LeaseChange[] = [];
  let toolGate = Promise.withResolvers<void>();
  const executions: Array<{ tool: string; process: string; claim: DurableExecutionClaim | undefined }> = [];
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const results = prompt.flatMap(message =>
        message.role === 'tool' ? message.content.filter(part => part.type === 'tool-result') : [],
      ).length;
      const toolName = results === 0 ? 'inspect' : approval && results === 1 ? 'step' : undefined;
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(toolName
            ? [{ type: 'tool-call' as const, toolCallId: `call-${toolName}`, toolName, input: '{}' }]
            : [
                { type: 'text-start' as const, id: 'text' },
                { type: 'text-delta' as const, id: 'text', delta: ANSWER },
                { type: 'text-end' as const, id: 'text' },
              ]),
          {
            type: 'finish',
            finishReason: toolName ? 'tool-calls' : 'stop',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          },
        ]),
      };
    },
  });
  const instances: Array<{ name: string; mastra: { shutdown: () => Promise<void> }; revive: () => void }> = [];

  /**
   * Boot a process: a fresh module registry sharing only storage and the broker. Its agent runs on the evented engine,
   * or with `durable: false` as a plain agent.
   */
  async function boot(name: string, { workers, durable = true }: { workers: boolean; durable?: boolean }) {
    vi.resetModules();
    const { Mastra } = await import('../../mastra');
    const { Agent } = await import('../agent');
    const { createTool } = await import('../../tools');
    const { MockMemory } = await import('../../memory/mock');
    const connection = new ProcessConnection(name, emitter, leases, published, threadBacklog);
    connection.leaseHistory = leaseHistory;
    const process = killableProcess({ storage, pubsub: connection });
    const tool = (id: string, requireApproval: boolean) =>
      createTool({
        id,
        description: `Do ${id}`,
        inputSchema: z.object({}),
        requireApproval,
        execute: async (_input, context) => {
          const runs = context?.requestContext?.get(MASTRA_DURABLE_EXECUTIONS_KEY as never) as
            | Record<string, unknown>
            | undefined;
          const runId = Object.keys(runs ?? {})[0];
          executions.push({
            tool: id,
            process: name,
            claim: runId ? getExecutionClaim(context?.requestContext, runId) : undefined,
          });
          if (hangIn.includes(name)) await new Promise<never>(() => {});
          await toolGate.promise;
          return { done: true };
        },
      });
    const agent = new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Answer.',
      model,
      memory: new MockMemory({ storage: process.storage as InMemoryStore }),
      tools: { inspect: tool('inspect', false), step: tool('step', true) },
    });
    const mastra = new Mastra({
      agents: { agent },
      ...(durable ? { durable: { executionEngine: 'evented' as const } } : {}),
      storage: process.storage,
      pubsub: process.pubsub,
      ...(workers ? {} : { workers: false }),
      logger: false,
    });
    instances.push({ name, mastra, revive: process.revive });
    if (workers) await mastra.startWorkers();
    const { agentThreadStreamRuntime } = await import('../thread-stream-runtime');
    const processAgent = mastra.getAgent('agent') as any;
    return {
      name,
      connection,
      kill: process.kill,
      agent: processAgent,
      /** The pending approval this process's thread runtime still offers for the run, if any. */
      resumableRun: (runId: string) =>
        agentThreadStreamRuntime.getResumableThreadRun(
          { resourceId: RESOURCE, threadId, runId },
          processAgent.getPubSub(),
        ),
      /** Whether this process holds the run parked: its reader reached the suspension. */
      holdsParked: (runId: string) => agentThreadStreamRuntime.isRunParked(runId, processAgent.getPubSub()),
    };
  }

  // Each shutdown can wait seconds for in-flight workflow events, so the processes shut down side by side, under a hook
  // timeout above that, and one that takes long is named.
  onTestFinished(async () => {
    toolGate.resolve();
    await Promise.all(
      instances.map(async ({ name, mastra, revive }) => {
        revive();
        const startedAt = Date.now();
        await mastra.shutdown().catch(() => {});
        const tookMs = Date.now() - startedAt;
        if (tookMs > 2_000) console.warn(`[thread-stream-resume-claim] shutdown of ${name} took ${tookMs} ms`);
      }),
    );
  }, 30_000);

  const threadId = `thread-${crypto.randomUUID()}`;
  const threadKey = agentThreadStreamKey(RESOURCE, threadId);
  const threadTopic = agentThreadStreamTopic(RESOURCE, threadId);
  return {
    boot,
    threadId,
    /** Let every waiting and later tool call return. */
    openTools: () => toolGate.resolve(),
    /** Make later tool calls wait again until `openTools`. */
    closeTools: () => {
      toolGate = Promise.withResolvers<void>();
    },
    executions,
    /** The streams registered on the thread, in order, with the process that registered each. */
    registrations: () =>
      published
        .filter(event => event.topic === threadTopic && event.type === 'run-registered')
        .map(event => ({ process: event.process, streamId: event.data.streamId as string })),
    /** Every publish of any process, in the order the broker received them. */
    published,
    /** The thread lease's owner, as any process reads it from the broker. */
    leaseOwner: () => leases.getLeaseOwner(threadKey),
    /** Every change any process asked of the lease table, in order. */
    leaseHistory,
    /** The broker's lease table, for a test that plays another holder of the thread lease. */
    leases,
    threadKey,
    /** The run's status in the shared storage. */
    runStatus: async (runId: string) => {
      const run = await (await storage.getStore('workflows'))!.getWorkflowRunById({
        runId,
        workflowName: DurableStepIds.AGENTIC_LOOP,
      });
      return typeof run?.snapshot === 'object' ? run.snapshot.status : undefined;
    },
  };
}

/** Read a durable stream to its end, keeping its parts. */
function drain(output: { fullStream: AsyncIterable<any> }) {
  const parts: any[] = [];
  const done = (async () => {
    try {
      for await (const part of output.fullStream) parts.push(part);
    } catch (error) {
      parts.push({ type: 'thrown', error });
    }
  })();
  return { parts, done, text: () => parts.filter(part => part.type === 'text-delta').map(part => part.payload.text) };
}

/** Follow the thread from `agent`'s process with run statuses, keeping every part a session would show. */
async function follow(agent: any, threadId: string, { withInitialHistory = false } = {}) {
  const subscription = await agent.subscribeToThread({
    resourceId: RESOURCE,
    threadId,
    withRunStatus: true,
    withInitialHistory,
  });
  const parts: any[] = [];
  void (async () => {
    for await (const part of subscription.stream) parts.push(part);
  })();
  onTestFinished(() => subscription.unsubscribe());
  return {
    parts,
    statuses: () => parts.filter(part => part.type === 'thread-run-status').map(part => part.payload.status),
    texts: () => parts.filter(part => part.type === 'text-delta').map(part => part.payload?.text),
    errors: () => parts.filter(part => part.type === 'error'),
  };
}

/**
 * Assert that a drained stream finished with the agent's answer: its text, a `finish` part, and no failure of the
 * stream itself, which `drain` records as a `thrown` part after whatever the stream emitted before it.
 */
function expectAnswered(reader: ReturnType<typeof drain>) {
  expect(reader.text()).toEqual([ANSWER]);
  expect(reader.parts.filter(part => part.type === 'thrown')).toEqual([]);
  expect(reader.parts.map(part => part.type)).toContain('finish');
}

/** Start a run of the agent on the thread and read it in the background. */
async function startRun(agent: any, threadId: string) {
  const output = await agent.stream(PROMPT, { memory: { thread: threadId, resource: RESOURCE } });
  return { runId: output.runId as string, reader: drain(output) };
}

/**
 * Start a run of the agent with the tools open and wait until it is parked on the `step` approval and the starting
 * process renews the parked lease. Returns the run and the owner its parked thread lease is held under.
 */
async function parkRun(
  c: Awaited<ReturnType<typeof cluster>>,
  process: { agent: any; connection: ProcessConnection; holdsParked: (runId: string) => boolean },
) {
  c.openTools();
  const { runId, reader } = await startRun(process.agent, c.threadId);
  await vi.waitFor(() => expect(reader.parts.map(part => part.type)).toContain('tool-call-approval'), {
    timeout: 10_000,
  });
  // The starting process restarts its renewal of the parked lease once its reader reaches the run's suspension, which
  // can come after the approval prompt. A case that interferes with the parked renewal must start once that renewal
  // answered: one answered before the suspension can come from the run's renewal while it was still executing. The
  // run is produced, so the step that parked it publishes `run-suspended`, from whichever process ran it.
  await vi.waitFor(
    () => expect(c.published.some(event => event.type === 'run-suspended' && event.data.runId === runId)).toBe(true),
    { timeout: 5_000 },
  );
  await vi.waitFor(() => expect(process.holdsParked(runId)).toBe(true), { timeout: 5_000 });
  const parkedOwner = (await c.leaseOwner())!;
  const answeredBefore = process.connection.renewAnswers.length;
  await vi.waitFor(
    () =>
      expect(process.connection.renewAnswers.slice(answeredBefore)).toContainEqual({
        owner: parkedOwner,
        renewed: true,
      }),
    { timeout: 5_000 },
  );
  return { runId, reader, parkedOwner };
}

describe('thread identity on durable execution claims', () => {
  it('a worker in another process reads the stream id the run registered, at start and after a resume in the starting process', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    c.openTools();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    await vi.waitFor(() => expect(reader.parts.map(part => part.type)).toContain('tool-call-approval'), {
      timeout: 10_000,
    });
    const [registered] = c.registrations();
    const atStart = c.executions.find(execution => execution.tool === 'inspect')!;
    expect(atStart).toMatchObject({ process: 'worker', claim: { threadStream: { streamId: registered!.streamId } } });

    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await resumed.done;
    // The stream continued: no new registration, and the resumed segment's claim names the same stream.
    expect(c.registrations()).toEqual([registered]);
    const afterResume = c.executions.find(execution => execution.tool === 'step')!;
    expect(afterResume).toMatchObject({
      process: 'worker',
      claim: { threadStream: { streamId: registered!.streamId } },
    });
    expect(afterResume.claim!.generation).toBeGreaterThan(atStart.claim!.generation!);
    expectAnswered(resumed);
  }, 30_000);

  // Before dispatch, the starting process moves the lease from the parked run's owner to the owner the resume claim's
  // generation names, the owner a worker carrying that claim renews it as.
  it('a resume in the starting process holds the thread lease under its own claim until the run ends', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });

    const { runId, reader } = await startRun(api.agent, c.threadId);
    await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']), {
      timeout: 10_000,
    });
    c.openTools();
    await vi.waitFor(() => expect(reader.parts.map(part => part.type)).toContain('tool-call-approval'), {
      timeout: 10_000,
    });
    const parkedOwner = await c.leaseOwner();
    expect(ownerGeneration(parkedOwner)).toBe(c.executions[0]!.claim!.generation);

    c.closeTools();
    const tool = c.executions.length;
    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await vi.waitFor(() => expect(c.executions).toHaveLength(tool + 1), { timeout: 10_000 });
    const owner = await c.leaseOwner();
    expect(ownerGeneration(owner)).toBe(c.executions[tool]!.claim!.generation);
    expect(owner).not.toBe(parkedOwner);

    // Renewal goes on under the new owner past a whole TTL, and the run keeps running.
    const renewedBefore = api.connection.renewals.filter((renewed: string) => renewed === owner).length;
    await vi.waitFor(
      () =>
        expect(api.connection.renewals.filter((renewed: string) => renewed === owner).length).toBeGreaterThan(
          renewedBefore + 3,
        ),
      { timeout: 5 * LEASE_TTL_MS },
    );
    expect(await c.leaseOwner()).toBe(owner);
    expect(api.connection.renewals.slice(-1)).toEqual([owner]);

    c.openTools();
    await resumed.done;
    expectAnswered(resumed);
    expect(resumed.parts.filter(part => part.type === 'error' || part.type === 'abort')).toEqual([]);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // A renewal of the parked owner sent before the resume moved the lease is answered no once the lease is under the
  // resume's owner. By then the run renews under a new timer, which ignores answers to the old one, so the resumed run
  // keeps the stream it continued and the lease the resume moved to its claim.
  it('a parked renewal in flight across the lease move leaves the resumed run its stream and lease', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const { runId, parkedOwner } = await parkRun(c, api);
    // Hold every renewal of the parked owner until the lease has moved away from it.
    const moved = Promise.withResolvers<void>();
    const heldRenewal = Promise.withResolvers<void>();
    api.connection.holdRenewal = (owner: string) => {
      if (owner !== parkedOwner) return undefined;
      heldRenewal.resolve();
      return moved.promise;
    };
    await heldRenewal.promise;

    c.closeTools();
    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
      timeout: 10_000,
    });
    const owner = await c.leaseOwner();
    expect(ownerGeneration(owner)).toBe(c.executions[1]!.claim!.generation);
    moved.resolve();
    await vi.waitFor(() => expect(api.connection.renewAnswers).toContainEqual({ owner: parkedOwner, renewed: false }));

    c.openTools();
    await resumed.done;
    expectAnswered(resumed);
    expect(resumed.parts.filter(part => part.type === 'error' || part.type === 'abort')).toEqual([]);
    // One registration: the resume continued the parked stream, so the refused renewal dropped nothing.
    expect(c.registrations()).toHaveLength(1);
  }, 30_000);

  // The parked renewal is stopped before the lease moves. Otherwise a renewal of the parked owner answered no between
  // the transfer and the new renewal's start still counts for the parked record, which drops the continuation the
  // resume keeps its stream with, and the resume registers a second stream. The transfer below is held until such a
  // renewal is answered, or for two renewal intervals: once the renewal is stopped none is answered, so only a bound
  // can end the wait.
  it('a parked renewal refused while the lease moves does not cost the resume its stream', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const { runId, parkedOwner } = await parkRun(c, api);
    const renewIntervalMs = LEASE_TTL_MS / 3;
    let sentDuringMove: string[] | undefined;
    api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
      if (!isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
      const sentBefore = api.connection.renewals.length;
      const answeredBefore = api.connection.renewAnswers.length;
      const transferred = await transfer();
      await vi
        .waitFor(
          () =>
            expect(api.connection.renewAnswers.slice(answeredBefore)).toContainEqual({
              owner: parkedOwner,
              renewed: false,
            }),
          { timeout: 2 * renewIntervalMs, interval: 5 },
        )
        .catch(() => {});
      // Let the refused renewal's handler run before the transfer's answer arrives, as with a slow reply.
      await new Promise(resolve => setImmediate(resolve));
      sentDuringMove = api.connection.renewals.slice(sentBefore).filter(owner => owner === parkedOwner);
      return transferred;
    };

    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await resumed.done;
    expect(sentDuringMove).toEqual([]);
    expectAnswered(resumed);
    expect(resumed.parts.filter(part => part.type === 'error' || part.type === 'abort')).toEqual([]);
    expect(c.registrations()).toHaveLength(1);
  }, 30_000);

  // The resuming process registers a new stream. A worker may publish the resumed segment's output as soon as the
  // workflow is dispatched, so the registration has to come first, and the claim has to name it.
  it('a resume in another process registers its stream before it dispatches, and holds the lease under its claim', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    c.openTools();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    await vi.waitFor(() => expect(reader.parts.map(part => part.type)).toContain('tool-call-approval'), {
      timeout: 10_000,
    });

    const resumer = await c.boot('resumer', { workers: false });
    c.closeTools();
    // The resumer's `run-registered` is held, so a resume that does not wait for the registration dispatches first. The
    // hold ends once the resumer dispatches the workflow, which only such a resume does while it is held, or one lease
    // TTL after it began: a correct resume dispatches nothing until the hold ends, so only a bound can end it.
    const isDispatch = (event: Published) => event.process === 'resumer' && event.type === 'workflow.resume';
    const approvedAt = c.published.length;
    const entered = Promise.withResolvers<void>();
    resumer.connection.holdThreadEvent = {
      type: 'run-registered',
      entered: entered.resolve,
      until: entered.promise.then(() =>
        vi
          .waitFor(() => expect(c.published.slice(approvedAt).some(isDispatch)).toBe(true), {
            timeout: LEASE_TTL_MS,
            interval: 5,
          })
          .catch(() => {}),
      ),
    };
    const resumed = drain(await resumer.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await entered.promise;

    await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
      timeout: 10_000,
    });
    // The order the broker received them in: the registration, then the resume's dispatch.
    const after = c.published.slice(approvedAt);
    const registeredAt = after.findIndex(event => event.type === 'run-registered' && event.process === 'resumer');
    const dispatchedAt = after.findIndex(isDispatch);
    expect(registeredAt).toBeGreaterThanOrEqual(0);
    expect(dispatchedAt).toBeGreaterThan(registeredAt);

    const registration = c.registrations().find(registered => registered.process === 'resumer')!;
    const execution = c.executions[1]!;
    expect(execution.claim!.threadStream).toMatchObject({
      mode: 'produced',
      threadId: c.threadId,
      resourceId: RESOURCE,
      streamId: registration.streamId,
    });
    expect(ownerGeneration(await c.leaseOwner())).toBe(execution.claim!.generation);

    c.openTools();
    await resumed.done;
    expectAnswered(resumed);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // The resume dispatches only once its thread stream is registered. A registration that fails therefore fails the
  // resume with that error, nothing of the resumed segment runs, and the run stays parked for the next resume. The
  // failure stays with the resume's caller: a follower keeps showing the run parked, then sees the next resume finish
  // it. Any failure of the registration counts: its thread subscription's as much as its publish's, and whatever value
  // the broker rejects with. (COR-1707)
  it.each([
    'its run-registered publish fails',
    'its run-registered publish rejects with a value that is not an Error',
    'its thread subscription fails',
  ] as const)(
    'a resume runs nothing and leaves the run resumable when %s',
    async failure => {
      const c = await cluster({ approval: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const observer = await c.boot('observer', { workers: false });
      const follower = await follow(observer.agent, c.threadId);
      const { runId, parkedOwner } = await parkRun(c, api);
      await vi.waitFor(() => expect(follower.statuses()).toEqual(['suspended']), { timeout: 5_000 });

      const resumer = await c.boot('resumer', { workers: false });
      const refusedBefore = api.connection.renewAnswers.filter(
        answer => answer.owner === parkedOwner && !answer.renewed,
      ).length;
      const refused =
        failure === 'its run-registered publish rejects with a value that is not an Error'
          ? Number.NaN
          : new Error('the broker refused the registration');
      if (failure === 'its thread subscription fails') resumer.connection.failThreadSubscription = refused as Error;
      else resumer.connection.failThreadEvent = { type: 'run-registered', error: refused };
      const rejection = await resumer.agent.approveToolCall({ runId, toolCallId: 'call-step' }).then(
        () => 'resolved',
        (error: unknown) => error,
      );
      if (typeof refused === 'number') expect(rejection).toBeNaN();
      else expect(rejection).toMatchObject({ message: refused.message });
      expect(await c.runStatus(runId)).toBe('suspended');
      // The resumer ends its stream as one that never ran, and puts nothing of it on the thread or the run's stream.
      await vi.waitFor(() =>
        expect(c.published.filter(event => event.process === 'resumer').map(event => event.type)).toContain(
          'run-discarded',
        ),
      );
      expect(
        c.published
          .filter(event => event.process === 'resumer' && event.type !== 'run-discarded')
          .map(event => `${event.topic} ${event.type}`),
      ).toEqual([]);
      expect(follower.statuses()).toEqual(['suspended']);
      expect(follower.errors()).toEqual([]);
      if (failure !== 'its thread subscription fails') {
        // A failed publish comes after the registration moved the thread lease away from the parked run, so the parked
        // run's next renewal is refused. Wait for that refusal before resuming again, so the parked run has settled what
        // it does about it. A failed subscription comes before the lease is touched.
        await vi.waitFor(() =>
          expect(
            api.connection.renewAnswers.filter(answer => answer.owner === parkedOwner && !answer.renewed).length,
          ).toBeGreaterThan(refusedBefore),
        );
        // The refusal's handler runs once the answer is in; let it run.
        await new Promise(resolve => setImmediate(resolve));
      }

      const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
      await resumed.done;
      expectAnswered(resumed);
      await vi.waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'success']), { timeout: 5_000 });
      expect(follower.errors()).toEqual([]);
      // `step` ran once, under the resume that succeeded.
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
      // What the refusal did depends on when it was answered. Answered while the parked lease was still live by the
      // parked run's clock, it drops the continuation, and this resume registers a new stream. Answered after that (seen
      // under CPU load), the parked run takes the lapsed lease back and keeps its continuation, and this resume continues
      // the parked stream. Either way the resumed claim names the stream the run went on in.
      const registrations = c.registrations();
      expect([['api'], ['api', 'api']]).toContainEqual(registrations.map(registered => registered.process));
      expect(c.executions[1]!.claim!.threadStream).toMatchObject({
        mode: 'produced',
        threadId: c.threadId,
        resourceId: RESOURCE,
        streamId: registrations.at(-1)!.streamId,
      });
      // COR-1707 left a parked stream that lost its continuation relaying the resumed segment beside the new stream, so
      // followers got it twice. The run is produced: neither stream's relay writes to the thread, the workers write
      // the segment once, and followers get it once whichever stream the run went on in.
      expect(follower.texts()).toEqual([ANSWER]);
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
      // Nothing else reached the follower once the run let go of the thread.
      expect(follower.statuses()).toEqual(['suspended', 'success']);
      expect(follower.errors()).toEqual([]);
      expect(follower.texts()).toEqual([ANSWER]);
    },
    30_000,
  );

  // The broker keeps the resume's `run-registered` but its reply fails, so the resume is refused and its stream
  // discarded. A session that joins later replays both the registration and the discard: the discarded registration
  // answered nothing, so the session still shows the run parked on its approval.
  it.each([false, true])(
    'a session joining after a discarded registration still sees the parked approval (history: %s)',
    async withInitialHistory => {
      const c = await cluster({ approval: true, retainThreadTopics: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const { runId } = await parkRun(c, api);

      const resumer = await c.boot('resumer', { workers: false });
      const lost = new Error('the broker kept the registration but its reply was lost');
      resumer.connection.failThreadEventReply = { type: 'run-registered', error: lost };
      await expect(resumer.agent.approveToolCall({ runId, toolCallId: 'call-step' })).rejects.toThrow(lost.message);
      await vi.waitFor(() =>
        expect(c.published.filter(event => event.process === 'resumer').map(event => event.type)).toEqual([
          'run-registered',
          'run-discarded',
        ]),
      );
      expect(await c.runStatus(runId)).toBe('suspended');

      const joiner = await c.boot('joiner', { workers: false });
      const session = await follow(joiner.agent, c.threadId, { withInitialHistory });
      await vi.waitFor(() => expect(session.statuses()).toEqual(['suspended']), { timeout: 5_000 });
      expect(session.parts.map(part => part.type)).toContain('tool-call-approval');
      // The parked run's own start, once, and nothing of the discarded stream; with initial history the history read
      // stands for the run so far, and only the pending prompt replays.
      expect(session.parts.filter(part => part.type === 'start')).toHaveLength(withInitialHistory ? 0 : 1);
      expect(session.errors()).toEqual([]);
    },
    30_000,
  );

  // A resume in the starting process that cannot continue the parked stream registers a new one, which replaces the
  // parked record there. When that registration fails, the run stays parked: the starting process still offers its
  // pending approval and keeps the thread's lease, followers there and elsewhere keep showing it parked, and the next
  // resume finishes it.
  it('a resume in the starting process whose new registration fails leaves the run parked there', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const observer = await c.boot('observer', { workers: false });
    const remoteFollower = await follow(observer.agent, c.threadId);
    const localFollower = await follow(api.agent, c.threadId);
    const { runId, parkedOwner } = await parkRun(c, api);
    await vi.waitFor(() => expect(remoteFollower.statuses()).toEqual(['suspended']), { timeout: 5_000 });
    // Another holder takes the thread for a while, so the parked run's renewal is refused and drops the continuation
    // a resume would continue the parked stream with.
    await c.leases.releaseLease(c.threadKey, parkedOwner);
    expect((await c.leases.acquireLease(c.threadKey, ANOTHER_HOLDER, LEASE_TTL_MS)).acquired).toBe(true);
    await vi.waitFor(() => expect(api.connection.renewAnswers).toContainEqual({ owner: parkedOwner, renewed: false }));
    await new Promise(resolve => setImmediate(resolve));
    await c.leases.releaseLease(c.threadKey, ANOTHER_HOLDER);

    const refused = new Error('the broker refused the registration');
    const localPartsBefore = localFollower.parts.map(part => part.type);
    api.connection.failThreadEvent = { type: 'run-registered', error: refused };
    // A session that subscribes in the starting process while the registration is still pending.
    const pending = Promise.withResolvers<void>();
    const registering = Promise.withResolvers<void>();
    api.connection.holdThreadEvent = { type: 'run-registered', entered: registering.resolve, until: pending.promise };
    const resuming = api.agent.approveToolCall({ runId, toolCallId: 'call-step' });
    await registering.promise;
    const lateFollower = await follow(api.agent, c.threadId);
    pending.resolve();
    await expect(resuming).rejects.toThrow(refused.message);
    api.connection.holdThreadEvent = undefined;
    await vi.waitFor(() =>
      expect(c.published.filter(event => event.process === 'api').map(event => event.type)).toContain('run-discarded'),
    );
    expect(await c.runStatus(runId)).toBe('suspended');
    expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']);
    // The starting process still offers the pending approval, and holds and renews the thread's lease.
    expect(api.resumableRun(runId)).toEqual({ runId, toolCallId: 'call-step' });
    const leaseOwner = (await c.leaseOwner())!;
    expect(leaseOwner).toBeDefined();
    const renewed = () => api.connection.renewAnswers.filter(answer => answer.owner === leaseOwner && answer.renewed);
    const renewedBefore = renewed().length;
    await vi.waitFor(() => expect(renewed().length).toBeGreaterThan(renewedBefore + 3), { timeout: 5 * LEASE_TTL_MS });
    expect(remoteFollower.statuses()).toEqual(['suspended']);
    expect(remoteFollower.errors()).toEqual([]);
    // A session in the starting process reads the parked stream and nothing of the failed one.
    expect(localFollower.parts.map(part => part.type)).toEqual(localPartsBefore);
    // One that subscribed while the registration was pending gets nothing of the failed stream either, and once the
    // discard is announced it reads the parked stream, as a session subscribed before the resume does: the run's parts
    // up to its pending approval, without reconnecting.
    await vi.waitFor(() => expect(lateFollower.parts.map(part => part.type)).toEqual(localPartsBefore), {
      timeout: 5_000,
    });
    expect(lateFollower.parts.map(part => part.type)).toContain('tool-call-approval');

    api.connection.failThreadEvent = undefined;
    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await resumed.done;
    expectAnswered(resumed);
    expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
    await vi.waitFor(() => expect(remoteFollower.statuses()).toEqual(['suspended', 'success']), { timeout: 5_000 });
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // A resume that cannot move the lease to its claim is refused before it dispatches, and a later resume still finishes
  // the run. When the move call itself fails, the backend may or may not have changed the lease, so the resume reads
  // who holds it before deciding what the parked run renews.
  const ANOTHER_HOLDER = 'another-holder';
  it.each([
    // The backend refuses the transfer: the parked owner keeps the lease and renews it.
    { failure: 'refuses the transfer', after: 'parked renewing' },
    // The call fails without changing anything: the parked owner keeps the lease and renews it.
    { failure: 'fails', after: 'parked renewing' },
    // The read that settles a failed call gets no answer within a renewal interval: nothing is known, so the parked
    // renewal is restored as before.
    { failure: 'fails and the owner read gets no answer', after: 'parked renewing' },
    // The lease was lost meanwhile and is free: the parked renewal is restored, and finding the lease gone it takes
    // it back, since no other run holds the thread.
    { failure: 'fails after the lease was lost', after: 'parked lease taken back' },
    // Another run took the thread meanwhile: its lease is left alone, and the parked run renews nothing.
    { failure: 'fails after another run took the thread', after: 'another holder' },
    // The same when the backend refuses the transfer because another run took the thread just before it.
    { failure: 'refuses the transfer after another run took the thread', after: 'another holder' },
  ] as const)(
    'a resume whose lease move $failure runs nothing and leaves the run parked',
    async ({ failure, after }) => {
      const c = await cluster({ approval: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const { runId, parkedOwner } = await parkRun(c, api);
      const unavailable = new Error('lease backend unavailable');
      const leaseRead = Promise.withResolvers<void>();
      let failed = false;
      api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
        if (failed || !isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
        failed = true;
        if (failure === 'fails and the owner read gets no answer') api.connection.holdLeaseRead = leaseRead.promise;
        if (failure.endsWith('the lease was lost') || failure.endsWith('another run took the thread')) {
          await c.leases.releaseLease(c.threadKey, parkedOwner);
        }
        if (failure.endsWith('another run took the thread')) {
          await c.leases.acquireLease(c.threadKey, ANOTHER_HOLDER, 60_000);
        }
        if (failure.startsWith('refuses')) return false;
        throw unavailable;
      };

      const renewalsBefore = api.connection.renewals.length;
      const refused = api.agent.approveToolCall({ runId, toolCallId: 'call-step' });
      if (failure.startsWith('refuses')) {
        await expect(refused).rejects.toMatchObject({ name: 'AgentThreadLeaseConflictError' });
      } else {
        await expect(refused).rejects.toThrow(unavailable.message);
      }
      api.connection.holdLeaseRead = undefined;
      leaseRead.resolve();
      expect(failed).toBe(true);
      expect(await c.runStatus(runId)).toBe('suspended');
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']);

      const renewalsAfter = () => api.connection.renewals.slice(renewalsBefore);
      const renewed = () =>
        api.connection.renewAnswers.filter(answer => answer.owner === parkedOwner && answer.renewed);
      if (after === 'parked renewing') {
        // Renewals of the parked owner go on past a whole TTL.
        expect(await c.leaseOwner()).toBe(parkedOwner);
        const renewedBefore = renewed().length;
        await vi.waitFor(() => expect(renewed().length).toBeGreaterThan(renewedBefore + 3), {
          timeout: 5 * LEASE_TTL_MS,
        });
        expect(await c.leaseOwner()).toBe(parkedOwner);
      } else if (after === 'parked lease taken back') {
        // The restored renewal of the parked owner goes out, finds the lease gone and is refused, and the parked run
        // takes the free lease back under its owner.
        await vi.waitFor(() =>
          expect(api.connection.renewAnswers).toContainEqual({ owner: parkedOwner, renewed: false }),
        );
        await vi.waitFor(async () => expect(await c.leaseOwner()).toBe(parkedOwner));
      } else {
        // Nobody in this process renews the thread lease, so the other holder keeps it. Only a bound can show that
        // no renewal goes out: two renewal intervals, enough for a restored renewal's first tick.
        await vi
          .waitFor(() => expect(renewalsAfter()).not.toEqual([]), { timeout: (2 * LEASE_TTL_MS) / 3, interval: 5 })
          .catch(() => {});
        expect(renewalsAfter()).toEqual([]);
        expect(await c.leaseOwner()).toBe(ANOTHER_HOLDER);
        await c.leases.releaseLease(c.threadKey, ANOTHER_HOLDER);
      }

      const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
      await resumed.done;
      expectAnswered(resumed);
      // `step` ran once, under the second resume, which continues the parked stream.
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
      expect(c.registrations()).toHaveLength(1);
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
    },
    30_000,
  );

  // A parked run whose lease lapsed takes it back under a temporary token and then hands it to its owner. A resume that
  // moves the lease meanwhile finds the token holding it, which is no other run, so it waits for the retake to give up
  // instead of refusing the resume as a conflict.
  it('a resume during a retake of the parked lease waits for it and takes the lease', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const { runId, parkedOwner } = await parkRun(c, api);
    // The process stalls: its renewals of the parked owner get no answer, and the backend loses the lease meanwhile.
    const stalled = Promise.withResolvers<void>();
    api.connection.holdRenewal = owner => (owner === parkedOwner ? stalled.promise : undefined);
    const handoffHeld = Promise.withResolvers<void>();
    const handoffEntered = Promise.withResolvers<void>();
    api.connection.onTransfer = async (fromOwner, _toOwner, transfer) => {
      if (!isRetakeOwner(fromOwner)) return transfer();
      handoffEntered.resolve();
      await handoffHeld.promise;
      return transfer();
    };
    await c.leases.releaseLease(c.threadKey, parkedOwner);
    // The run's lease deadline passes; it takes the free lease under a token, and its handoff to the owner is held.
    await handoffEntered.promise;

    c.closeTools();
    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
      timeout: 10_000,
    });
    expect(ownerGeneration(await c.leaseOwner())).toBe(c.executions[1]!.claim!.generation);
    handoffHeld.resolve();
    stalled.resolve();

    c.openTools();
    await resumed.done;
    expectAnswered(resumed);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // A parked run that lost its lease stops renewing it. Its resume takes the lease again, under its own claim's
  // generation rather than the owner the parked run held it with.
  it('a resume of a parked run that lost its lease takes it under its own claim', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const { runId, parkedOwner } = await parkRun(c, api);
    // Another holder takes the thread for a while: the parked run's next renewal is refused and its renewal stops.
    const otherHolder = 'another-holder';
    await c.leases.releaseLease(c.threadKey, parkedOwner);
    expect((await c.leases.acquireLease(c.threadKey, otherHolder, LEASE_TTL_MS)).acquired).toBe(true);
    await vi.waitFor(() => expect(api.connection.renewAnswers).toContainEqual({ owner: parkedOwner, renewed: false }));
    // The refusal's handler stops the renewal once the answer is in; let it run.
    await new Promise(resolve => setImmediate(resolve));
    const renewalsAfterLoss = api.connection.renewals.length;
    await c.leases.releaseLease(c.threadKey, otherHolder);

    c.closeTools();
    const acquiredBefore = api.connection.acquireAnswers.length;
    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
      timeout: 10_000,
    });
    const generation = c.executions[1]!.claim!.generation;
    expect(api.connection.renewals.slice(renewalsAfterLoss)).not.toContain(parkedOwner);
    // The resume takes the lease under its claim's generation before anything else asks for it. The stream the parked
    // run lost with its lease is registered again after that, under the same owner.
    expect(api.connection.acquireAnswers[acquiredBefore]).toEqual({
      owner: expect.stringContaining(`"generation",${generation}]`),
      acquired: true,
    });
    expect(c.registrations()).toHaveLength(2);
    expect(ownerGeneration(await c.leaseOwner())).toBe(generation);

    c.openTools();
    await resumed.done;
    expectAnswered(resumed);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // Two approvals of one parked run race. One resume runs the step and the other is refused. The lease ends up under
  // the winner's claim and is released when the run ends.
  it.each(['the starting process', 'two processes'] as const)(
    'of two concurrent resumes in %s, one runs the run and holds the lease under its claim',
    async where => {
      const c = await cluster({ approval: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const { runId } = await parkRun(c, api);
      const other = where === 'two processes' ? await c.boot('resumer', { workers: false }) : api;

      c.closeTools();
      const resumes = await Promise.allSettled([
        api.agent.approveToolCall({ runId, toolCallId: 'call-step' }),
        other.agent.approveToolCall({ runId, toolCallId: 'call-step' }),
      ]);
      // The loser is refused before it holds a claim on the run: by the resume already running in its process, or by
      // the winner's claim in storage. So it never reaches the lease move.
      expect(resumes.map(resume => resume.status).sort()).toEqual(['fulfilled', 'rejected']);
      const readers = resumes.flatMap(resume => (resume.status === 'fulfilled' ? [drain(resume.value)] : []));
      await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
        timeout: 10_000,
      });
      expect(ownerGeneration(await c.leaseOwner())).toBe(c.executions[1]!.claim!.generation);

      c.openTools();
      await Promise.all(readers.map(reader => reader.done));
      expect(readers.map(reader => reader.text()).filter(text => text.length)).toEqual([[ANSWER]]);
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
    },
    30_000,
  );

  // The backend commits the transfer and loses its reply. Renewing the parked owner after that would be refused on
  // every tick and let the lease expire, so the resume reads the owner, finds the lease under its own claim, and goes
  // on with it.
  it('a resume whose lease transfer commits but loses its reply keeps renewing the moved lease and finishes', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const { runId, parkedOwner } = await parkRun(c, api);
    let lostReply = false;
    api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
      if (lostReply || !isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
      lostReply = true;
      await transfer();
      throw new Error('the connection dropped before the reply');
    };

    c.closeTools();
    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
      timeout: 10_000,
    });
    expect(lostReply).toBe(true);
    const owner = (await c.leaseOwner())!;
    expect(ownerGeneration(owner)).toBe(c.executions[1]!.claim!.generation);
    // Renewals of the moved lease go on past a whole TTL.
    const renewed = () => api.connection.renewAnswers.filter(answer => answer.owner === owner && answer.renewed);
    const renewedBefore = renewed().length;
    await vi.waitFor(() => expect(renewed().length).toBeGreaterThan(renewedBefore + 3), { timeout: 5 * LEASE_TTL_MS });
    expect(await c.leaseOwner()).toBe(owner);

    c.openTools();
    await resumed.done;
    expectAnswered(resumed);
    expect(c.registrations()).toHaveLength(1);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // A slow transfer answers after the lease it committed may already have run out. The resume times its renewal from
  // when it asked for the lease, so it notices the lapse at once and takes the lease back, instead of finding it gone
  // at its first renewal and aborting the run as having lost its lease.
  // A late reply's lease is not trusted, so the resume asks for the lease again. A read of the owner that gets no answer
  // says nothing about another run, so it asks again just the same.
  it.each(['the owner read answers', 'the owner read gets no answer'] as const)(
    'a resume whose lease transfer answers after the moved lease expired retakes the lease and finishes when %s',
    async ownerRead => {
      const c = await cluster({ approval: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const { runId, parkedOwner } = await parkRun(c, api);
      const leaseRead = Promise.withResolvers<void>();
      let slowed = false;
      api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
        if (slowed || !isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
        slowed = true;
        const transferred = await transfer();
        // The reply arrives once the lease the transfer committed has expired.
        await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), {
          timeout: 5 * LEASE_TTL_MS,
          interval: 5,
        });
        // Held past one renewal interval, so the resume's read of the owner gives up.
        if (ownerRead === 'the owner read gets no answer') api.connection.holdLeaseRead = leaseRead.promise;
        return transferred;
      };

      c.closeTools();
      const acquiredBefore = api.connection.acquireAnswers.length;
      const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
      api.connection.holdLeaseRead = undefined;
      leaseRead.resolve();
      await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
        timeout: 10_000,
      });
      expect(slowed).toBe(true);
      await vi.waitFor(async () =>
        expect(ownerGeneration(await c.leaseOwner())).toBe(c.executions[1]!.claim!.generation),
      );
      // Renewal counts from the retake that answered in time, so the lease holds without the run taking it back again.
      expect(api.connection.acquireAnswers.slice(acquiredBefore).filter(answer => isRetakeOwner(answer.owner))).toEqual(
        [],
      );

      c.openTools();
      await resumed.done;
      expectAnswered(resumed);
      expect(resumed.parts.filter(part => part.type === 'error' || part.type === 'abort')).toEqual([]);
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
    },
    30_000,
  );

  // The same slow transfer, answered after the moved lease expired, so the resume does not trust it, and it cannot get
  // a lease it can trust either. It must not dispatch beside a run that may hold the thread: it is refused with the
  // run still parked.
  it.each([
    // Another run takes the thread before the reply arrives: its lease is left alone, and nothing here renews.
    { situation: 'finds another run on the thread', after: 'another holder' },
    // The lease is free, but another run takes it just before the resume asks for it again: the same.
    { situation: 'loses the free lease to another run', after: 'another holder' },
    // The resume asks for the free lease again, but that reply too arrives after its lease expired, and another run
    // took the thread meanwhile: the same.
    { situation: 'gets a late retake after another run took the thread', after: 'another holder' },
    // Every reply arrives late and nobody else takes the thread: the parked renewal comes back and takes the lapsed
    // lease back.
    { situation: 'gets a late retake too', after: 'parked renewal restored' },
    // The retake never gets an answer: the resume gives up on it after the bound, and the parked renewal comes back and
    // takes the lapsed lease back.
    { situation: 'gets no answer to its retake', after: 'parked renewal restored' },
  ] as const)(
    'a resume whose late lease transfer $situation is refused and runs nothing',
    async ({ situation, after }) => {
      const c = await cluster({ approval: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const { runId, parkedOwner } = await parkRun(c, api);
      let slowed = false;
      api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
        if (slowed || !isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
        slowed = true;
        const transferred = await transfer();
        await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), {
          timeout: 5 * LEASE_TTL_MS,
          interval: 5,
        });
        if (situation === 'finds another run on the thread') {
          await c.leases.acquireLease(c.threadKey, ANOTHER_HOLDER, 60_000);
        } else if (situation === 'loses the free lease to another run') {
          api.connection.beforeAcquire = async owner => {
            if (owner !== toOwner) return;
            api.connection.beforeAcquire = undefined;
            await c.leases.acquireLease(c.threadKey, ANOTHER_HOLDER, 60_000);
          };
        } else if (situation === 'gets no answer to its retake') {
          api.connection.beforeAcquire = async owner => {
            if (owner !== toOwner) return;
            api.connection.beforeAcquire = undefined;
            await new Promise<never>(() => {});
          };
        } else {
          // The retake commits, and its reply arrives once the lease it took expired too.
          api.connection.afterAcquire = async (owner, acquired) => {
            if (owner !== toOwner || !acquired) return;
            api.connection.afterAcquire = undefined;
            await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), {
              timeout: 5 * LEASE_TTL_MS,
              interval: 5,
            });
            if (situation === 'gets a late retake after another run took the thread') {
              await c.leases.acquireLease(c.threadKey, ANOTHER_HOLDER, 60_000);
            }
          };
        }
        return transferred;
      };

      const renewalsBefore = api.connection.renewals.length;
      await expect(api.agent.approveToolCall({ runId, toolCallId: 'call-step' })).rejects.toMatchObject({
        name: 'AgentThreadLeaseConflictError',
      });
      expect(slowed).toBe(true);
      expect(await c.runStatus(runId)).toBe('suspended');
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']);
      if (after === 'another holder') {
        // The other run's lease is untouched: nothing in this process renews the thread lease. Only a bound can show
        // that no renewal goes out: two renewal intervals.
        await vi
          .waitFor(() => expect(api.connection.renewals.slice(renewalsBefore)).not.toEqual([]), {
            timeout: (2 * LEASE_TTL_MS) / 3,
            interval: 5,
          })
          .catch(() => {});
        expect(api.connection.renewals.slice(renewalsBefore)).toEqual([]);
        expect(await c.leaseOwner()).toBe(ANOTHER_HOLDER);
        await c.leases.releaseLease(c.threadKey, ANOTHER_HOLDER);
      } else {
        // The restored renewal finds its lease lapsed, takes it back, and renews it.
        const answeredBefore = api.connection.renewAnswers.length;
        await vi.waitFor(() =>
          expect(api.connection.renewAnswers.slice(answeredBefore)).toContainEqual({
            owner: parkedOwner,
            renewed: true,
          }),
        );
        expect(await c.leaseOwner()).toBe(parkedOwner);
      }

      const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
      await resumed.done;
      expectAnswered(resumed);
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
    },
    30_000,
  );

  // Only a durable resume keeps a stream whose registration failed off the thread. A plain agent's run executes
  // whether or not its `run-registered` publish succeeds, so followers still show it from its first part and get its
  // real end.
  it('a plain agent run whose thread registration fails still reaches followers with its parts and its end', async () => {
    const c = await cluster();
    const api = await c.boot('api', { workers: false, durable: false });
    const observer = await c.boot('observer', { workers: false });
    const follower = await follow(observer.agent, c.threadId);
    c.openTools();
    const refused = new Error('the broker refused the registration');
    api.connection.failThreadEvent = { type: 'run-registered', error: refused };

    await expect(startRun(api.agent, c.threadId)).rejects.toThrow(refused.message);
    await vi.waitFor(() => expect(follower.statuses()).toEqual(['success']), { timeout: 10_000 });
    expect(follower.texts()).toEqual([ANSWER]);
    expect(follower.parts.map(part => part.type)).toContain('tool-call');
    expect(c.executions.map(execution => `${execution.process}:${execution.tool}`)).toEqual(['api:inspect']);
  }, 30_000);

  // The resume asks for the lease again after a late transfer, and the backend commits that request only after one
  // TTL, so its reply is late although the lease it just took is live. The resume does not trust it and is refused, so
  // nothing would renew that lease: it goes back to the parked run, which keeps renewing the thread and keeps the
  // continuation its next resume continues the parked stream with.
  it('a resume refused over a late but live retake gives the lease back to the parked run', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const { runId, parkedOwner } = await parkRun(c, api);
    let slowed = false;
    let retakeDelayed = false;
    api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
      if (slowed || !isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
      slowed = true;
      const transferred = await transfer();
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), {
        timeout: 5 * LEASE_TTL_MS,
        interval: 5,
      });
      api.connection.beforeAcquire = async owner => {
        if (owner !== toOwner) return;
        api.connection.beforeAcquire = undefined;
        retakeDelayed = true;
        // The fault under test: a backend that takes one TTL to commit the request.
        const askedAt = Date.now();
        await vi.waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(askedAt + LEASE_TTL_MS), {
          timeout: 5 * LEASE_TTL_MS,
          interval: 5,
        });
      };
      return transferred;
    };

    await expect(api.agent.approveToolCall({ runId, toolCallId: 'call-step' })).rejects.toMatchObject({
      name: 'AgentThreadLeaseConflictError',
    });
    expect(retakeDelayed).toBe(true);
    expect(await c.runStatus(runId)).toBe('suspended');
    expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']);
    // The parked owner renews the thread lease again, past a whole TTL.
    const renewed = () => api.connection.renewAnswers.filter(answer => answer.owner === parkedOwner && answer.renewed);
    const renewedBefore = renewed().length;
    await vi.waitFor(() => expect(renewed().length).toBeGreaterThan(renewedBefore + 3), { timeout: 5 * LEASE_TTL_MS });
    expect(await c.leaseOwner()).toBe(parkedOwner);

    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await resumed.done;
    expectAnswered(resumed);
    expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
    // The parked run kept its continuation, so the resume continued the parked stream.
    expect(c.registrations()).toHaveLength(1);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // The same refusal, but the backend never answers the hand-back of the resume's lease. The refusal must not wait for
  // it: the resume is refused while the hand-back is still pending, and the parked renewal restarts. The next resume
  // takes the thread again and finishes the run.
  it('a resume refused over a late but live retake whose hand-back never answers restores the parked renewal', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const { runId, parkedOwner } = await parkRun(c, api);
    let slowed = false;
    let handBackPending = false;
    api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
      if (slowed && toOwner === parkedOwner) {
        // The hand-back reaches a backend that never answers it.
        handBackPending = true;
        return new Promise<boolean>(() => {});
      }
      if (slowed || !isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
      slowed = true;
      const transferred = await transfer();
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), {
        timeout: 5 * LEASE_TTL_MS,
        interval: 5,
      });
      api.connection.beforeAcquire = async owner => {
        if (owner !== toOwner) return;
        api.connection.beforeAcquire = undefined;
        // A backend that takes one TTL to commit the retake, so its reply is late although its lease is live.
        const askedAt = Date.now();
        await vi.waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(askedAt + LEASE_TTL_MS), {
          timeout: 5 * LEASE_TTL_MS,
          interval: 5,
        });
      };
      return transferred;
    };

    await expect(api.agent.approveToolCall({ runId, toolCallId: 'call-step' })).rejects.toMatchObject({
      name: 'AgentThreadLeaseConflictError',
    });
    const refusedAt = c.leaseHistory.length;
    expect(handBackPending).toBe(true);
    expect(await c.runStatus(runId)).toBe('suspended');
    expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']);
    // The parked renewal restarted without waiting for the hand-back. Its last confirmation is old, so it checks the
    // lease at once and tries to take it back; the lease is still under the refused resume's owner, whose hand-back
    // never landed.
    await vi.waitFor(() =>
      expect(
        c.leaseHistory.slice(refusedAt).some(change => change.call === 'acquire' && isRetakeOwner(change.owner)),
      ).toBe(true),
    );

    // The next resume takes the thread again, from the refused resume's older generation if its lease is still live.
    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await resumed.done;
    expectAnswered(resumed);
    expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // The same refusal, but the hand-back lands late. Meanwhile the restored parked renewal tries to take the lease back
  // and is refused, since the lease is still under the refused resume's owner, and that refusal stops the renewal. The
  // backend answers that retake either before the hand-back commits or after it. Either way the lease the hand-back
  // puts under the parked owner must not be left for nobody to renew: the parked run renews it past a TTL, and the
  // next resume finishes the run.
  it.each(['before', 'after'] as const)(
    'a resume refused over a late but live retake whose hand-back lands %s the retake refusal leaves the parked run renewing',
    async order => {
      const c = await cluster({ approval: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const { runId, parkedOwner } = await parkRun(c, api);
      let slowed = false;
      const handBackReached = Promise.withResolvers<void>();
      const handBackLands = Promise.withResolvers<void>();
      api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
        if (slowed && toOwner === parkedOwner) {
          // The hand-back reaches the backend, which commits it only when the test lets it.
          handBackReached.resolve();
          await handBackLands.promise;
          return transfer();
        }
        if (slowed || !isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
        slowed = true;
        const transferred = await transfer();
        await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), {
          timeout: 5 * LEASE_TTL_MS,
          interval: 5,
        });
        api.connection.beforeAcquire = async owner => {
          if (owner !== toOwner) return;
          api.connection.beforeAcquire = undefined;
          // A backend that takes one TTL to commit the retake, so its reply is late although its lease is live.
          const askedAt = Date.now();
          await vi.waitFor(() => expect(Date.now()).toBeGreaterThanOrEqual(askedAt + LEASE_TTL_MS), {
            timeout: 5 * LEASE_TTL_MS,
            interval: 5,
          });
        };
        return transferred;
      };

      const resumedAt = c.leaseHistory.length;
      const handBackCommitted = () =>
        expect(c.leaseHistory.slice(resumedAt)).toContainEqual(
          expect.objectContaining({ call: 'transfer', to: parkedOwner, done: true }),
        );
      if (order === 'before') {
        // The backend refuses the retake, then commits the hand-back, and only then answers the retake.
        api.connection.afterAcquire = async (owner, acquired) => {
          if (!isRetakeOwner(owner) || acquired) return;
          api.connection.afterAcquire = undefined;
          handBackLands.resolve();
          await vi.waitFor(handBackCommitted);
        };
      }

      await expect(api.agent.approveToolCall({ runId, toolCallId: 'call-step' })).rejects.toMatchObject({
        name: 'AgentThreadLeaseConflictError',
      });
      await handBackReached.promise;
      // The restored parked renewal tries to take the lease back and is refused: it is still under the resume's owner.
      await vi.waitFor(() =>
        expect(
          c.leaseHistory
            .slice(resumedAt)
            .some(change => change.call === 'acquire' && isRetakeOwner(change.owner) && !change.done),
        ).toBe(true),
      );
      if (order === 'after') {
        // The refusal's handler stops the renewal once the answer is in; let it run before the hand-back commits.
        await new Promise(resolve => setImmediate(resolve));
        handBackLands.resolve();
      }
      await vi.waitFor(handBackCommitted);
      const renewed = () =>
        api.connection.renewAnswers.filter(answer => answer.owner === parkedOwner && answer.renewed);
      const renewedBefore = renewed().length;
      // The parked run renews the handed-back lease past a whole TTL.
      await vi.waitFor(() => expect(renewed().length).toBeGreaterThan(renewedBefore + 3), {
        timeout: 5 * LEASE_TTL_MS,
      });
      expect(await c.leaseOwner()).toBe(parkedOwner);
      expect(await c.runStatus(runId)).toBe('suspended');
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']);

      const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
      await resumed.done;
      expectAnswered(resumed);
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
    },
    30_000,
  );

  // The resume stops the parked renewal while it moves the lease. A backend that never answers the move must not leave
  // the resume pending while the parked lease expires: the resume gives up after a bound, is refused, and the parked
  // run renews its lease again. A move the backend commits only after the resume gave up is handed back to the parked
  // run, so nothing holds the thread without renewing it. One it commits without ever answering has expired by the
  // time the resume gives up (the wait is longer than a TTL), so the parked run takes the free lease back.
  it.each(['never answers', 'commits only after the resume gave up', 'commits and never answers'] as const)(
    'a resume whose lease transfer %s is refused and leaves the parked run renewing',
    async behavior => {
      const c = await cluster({ approval: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const { runId, parkedOwner } = await parkRun(c, api);
      const gaveUp = Promise.withResolvers<void>();
      const transferAnswered = Promise.withResolvers<void>();
      let held = false;
      api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
        if (held || !isResumeMove(fromOwner, toOwner, parkedOwner)) return transfer();
        held = true;
        if (behavior === 'commits and never answers') {
          await transfer();
          return new Promise<boolean>(() => {});
        }
        await gaveUp.promise;
        if (behavior === 'never answers') return new Promise<boolean>(() => {});
        // The request reaches the backend only once the parked run renews its lease again, and moves that lease.
        await vi.waitFor(async () => expect(await c.leaseOwner()).toBe(parkedOwner), { timeout: 5 * LEASE_TTL_MS });
        const transferred = await transfer();
        expect(transferred).toBe(true);
        transferAnswered.resolve();
        return transferred;
      };

      await expect(api.agent.approveToolCall({ runId, toolCallId: 'call-step' })).rejects.toThrow(/did not answer/);
      gaveUp.resolve();
      expect(held).toBe(true);
      expect(await c.runStatus(runId)).toBe('suspended');
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']);
      if (behavior === 'commits only after the resume gave up') await transferAnswered.promise;
      // The parked owner holds and renews the thread lease again, past a whole TTL.
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBe(parkedOwner), { timeout: 5 * LEASE_TTL_MS });
      const renewed = () =>
        api.connection.renewAnswers.filter(answer => answer.owner === parkedOwner && answer.renewed);
      const renewedBefore = renewed().length;
      await vi.waitFor(() => expect(renewed().length).toBeGreaterThan(renewedBefore + 3), {
        timeout: 5 * LEASE_TTL_MS,
      });
      expect(await c.leaseOwner()).toBe(parkedOwner);

      const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
      await resumed.done;
      expectAnswered(resumed);
      expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
      // The parked run never lost its lease to the failed move, so it kept its continuation and this resume continued
      // the parked stream.
      expect(c.registrations()).toHaveLength(1);
      await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
    },
    30_000,
  );

  // A parked run whose lease lapsed is resumed, and the backend commits the resume's request for the free lease but
  // answers it only after the resume stopped waiting. The resume gives up, reads the lease under its own owner (the request
  // committed), asks for it again and goes on. The slow request's reply arrives while that retry is under way. The
  // resume went on with the lease, so that late reply must not hand it back to the parked run, which would leave the
  // resumed run renewing a lease it no longer holds.
  it('a late reply to a lease request the resume went on with leaves the lease with the resume', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const { runId, parkedOwner } = await parkRun(c, api);
    // Another holder takes the thread for a while: the parked run's renewal is refused and stops.
    await c.leases.releaseLease(c.threadKey, parkedOwner);
    expect((await c.leases.acquireLease(c.threadKey, ANOTHER_HOLDER, LEASE_TTL_MS)).acquired).toBe(true);
    await vi.waitFor(() => expect(api.connection.renewAnswers).toContainEqual({ owner: parkedOwner, renewed: false }));
    await new Promise(resolve => setImmediate(resolve));
    await c.leases.releaseLease(c.threadKey, ANOTHER_HOLDER);

    const firstReply = Promise.withResolvers<void>();
    const retryAnswered = Promise.withResolvers<void>();
    let resumeOwner: string | undefined;
    let requests = 0;
    api.connection.beforeAcquire = async owner => {
      if (ownerGeneration(owner) === undefined || owner === parkedOwner) return;
      resumeOwner = owner;
      requests++;
      if (requests === 2) {
        // The slow request answers now, while the resume's retry is under way; let its reply be handled first.
        firstReply.resolve();
        await new Promise(resolve => setImmediate(resolve));
      }
    };
    api.connection.afterAcquire = async owner => {
      if (owner !== resumeOwner) return;
      if (requests === 1) {
        // The fault under test: the backend commits the request and answers only once the retry is under way. The
        // committed lease is kept live until then, so the resume's read after it gives up finds it under its own owner
        // however late this process runs; the retry's own grant sets its TTL back.
        expect(await c.leases.renewLease(c.threadKey, owner, 60_000)).toBe(true);
        await firstReply.promise;
      } else if (requests === 2) {
        retryAnswered.resolve();
      }
    };
    api.connection.onTransfer = async (fromOwner, toOwner, transfer) => {
      // A hand-back of the resume's lease reaches the backend only after the resume's retry answered.
      if (fromOwner === resumeOwner && toOwner === parkedOwner) await retryAnswered.promise;
      return transfer();
    };

    c.closeTools();
    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
      timeout: 10_000,
    });
    expect(ownerGeneration(await c.leaseOwner())).toBe(c.executions[1]!.claim!.generation);
    // The lease renews under the resume's owner past a whole TTL, and was never handed back.
    const renewed = () => api.connection.renewAnswers.filter(answer => answer.owner === resumeOwner && answer.renewed);
    const renewedBefore = renewed().length;
    await vi.waitFor(() => expect(renewed().length).toBeGreaterThan(renewedBefore + 3), { timeout: 5 * LEASE_TTL_MS });
    expect(c.leaseHistory.filter(change => change.owner === resumeOwner && change.to === parkedOwner)).toEqual([]);

    c.openTools();
    await resumed.done;
    expectAnswered(resumed);
    expect(resumed.parts.filter(part => part.type === 'error' || part.type === 'abort')).toEqual([]);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // A plain agent's resume takes back a parked lease that lapsed too, and the same bound applies: when the lease backend
  // never answers, the resume fails instead of waiting forever, and the next resume finishes the run.
  it('a plain agent resume whose lapsed lease request never answers fails within the bound', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false, durable: false });
    // As an agent wrapped by Inngest does. Other plain agents never take the lease.
    vi.spyOn(api.agent, '__takesThreadLease').mockReturnValue(true);
    const { runId, parkedOwner } = await parkRun(c, api);
    // Another holder takes the thread for a while: the parked run's renewal is refused and stops.
    await c.leases.releaseLease(c.threadKey, parkedOwner);
    expect((await c.leases.acquireLease(c.threadKey, ANOTHER_HOLDER, LEASE_TTL_MS)).acquired).toBe(true);
    await vi.waitFor(() => expect(api.connection.renewAnswers).toContainEqual({ owner: parkedOwner, renewed: false }));
    await new Promise(resolve => setImmediate(resolve));
    await c.leases.releaseLease(c.threadKey, ANOTHER_HOLDER);
    let stalledAt: number | undefined;
    api.connection.beforeAcquire = async owner => {
      if (owner !== parkedOwner) return;
      api.connection.beforeAcquire = undefined;
      stalledAt = Date.now();
      await new Promise<never>(() => {});
    };

    await expect(api.agent.approveToolCall({ runId, toolCallId: 'call-step' })).rejects.toThrow(/did not answer/);
    // The resume gave up on the request after two TTLs, not later: after that it only reads the owner, which answers at
    // once here. The upper limit gives this process two TTLs of slack, and fails a bound twice as long.
    const waitedMs = Date.now() - stalledAt!;
    expect(waitedMs).toBeGreaterThanOrEqual(2 * LEASE_TTL_MS);
    expect(waitedMs).toBeLessThan(4 * LEASE_TTL_MS);
    expect(c.executions.map(execution => execution.tool)).toEqual(['inspect']);

    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await resumed.done;
    expectAnswered(resumed);
    expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']);
  }, 30_000);

  it('a run recovered in another process carries its new stream on the claim and holds the lease under it', async () => {
    const c = await cluster({ hangIn: ['crashed'] });
    const crashed = await c.boot('crashed', { workers: true });

    const { runId } = await startRun(crashed.agent, c.threadId);
    await vi.waitFor(() => expect(c.executions.map(execution => execution.process)).toEqual(['crashed']), {
      timeout: 10_000,
    });
    crashed.kill();

    const recoverer = await c.boot('recoverer', { workers: true });
    // The crashed process's claim on the run must lapse before another process can take the run.
    const recovered = await vi.waitFor(() => recoverer.agent.recover(runId), { timeout: 10_000, interval: 50 });
    const reader = drain(recovered);
    await vi.waitFor(() => expect(c.executions.map(execution => execution.process)).toEqual(['crashed', 'recoverer']), {
      timeout: 10_000,
    });

    const registration = c.registrations().find(registered => registered.process === 'recoverer')!;
    const execution = c.executions[1]!;
    expect(execution.claim!.threadStream).toMatchObject({
      mode: 'produced',
      threadId: c.threadId,
      resourceId: RESOURCE,
      streamId: registration.streamId,
    });
    expect(registration.streamId).not.toBe(c.executions[0]!.claim!.threadStream!.streamId);
    expect(execution.claim!.generation).toBeGreaterThan(c.executions[0]!.claim!.generation!);
    expect(ownerGeneration(await c.leaseOwner())).toBe(execution.claim!.generation);

    c.openTools();
    await reader.done;
    expectAnswered(reader);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);
});

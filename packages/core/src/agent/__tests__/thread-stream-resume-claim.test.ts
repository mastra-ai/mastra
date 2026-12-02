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
import type { Event } from '../../events/types';
import { killableProcess } from '../../mastra/test-utils/killable-process';
import { LeasingBrokerConnection } from '../../mastra/test-utils/shared-broker';
import { InMemoryStore } from '../../storage/mock';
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

/** One process's broker connection. It records what it publishes and the lease owners it renews. */
class ProcessConnection extends LeasingBrokerConnection {
  /** Owners this process asked to renew, in order. */
  readonly renewals: string[] = [];
  /** Answers each renewal of an owner it returns a promise for only once that promise settles. */
  holdRenewal: ((owner: string) => Promise<void> | undefined) | undefined;
  /** Holds each thread event of this type that this process publishes until the promise settles. */
  holdThreadEvent: { type: string; entered: () => void; until: Promise<void> } | undefined;

  constructor(
    readonly name: string,
    emitter: EventEmitter,
    leases: EventEmitterPubSub,
    readonly published: Published[],
  ) {
    super(emitter, false, leases);
  }

  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    const type = (event.data as { type?: string } | undefined)?.type ?? event.type;
    const held = this.holdThreadEvent;
    if (held && topic.startsWith('agent.thread-stream.') && type === held.type) {
      held.entered();
      await held.until;
    }
    if (!options?.localOnly) this.published.push({ process: this.name, topic, type, data: event.data });
    return super.publish(topic, event, options);
  }

  override async renewLease(key: string, owner: string, ttlMs: number) {
    this.renewals.push(owner);
    const held = this.holdRenewal?.(owner);
    if (held) await held;
    return super.renewLease(key, owner, ttlMs);
  }
}

/**
 * Processes running one agent. Its model calls `inspect`, then with `approval` also `step`, which needs approval, and
 * then answers. It picks its reply from the tool results the prompt holds, so a recovered run that calls the model
 * again gets the same reply. Each tool records the claim its execution carries and waits until the tools are open
 * (`openTools`, closed again with `closeTools`); a tool called in a process named in `hangIn` never returns.
 */
async function cluster({ approval = false, hangIn = [] as string[] } = {}) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const leases = new EventEmitterPubSub();
  const storage = new InMemoryStore();
  const published: Published[] = [];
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
  const instances: Array<{ mastra: { shutdown: () => Promise<void> }; revive: () => void }> = [];

  /** Boot a process: a fresh module registry sharing only storage and the broker. */
  async function boot(name: string, { workers }: { workers: boolean }) {
    vi.resetModules();
    const { Mastra } = await import('../../mastra');
    const { Agent } = await import('../agent');
    const { createTool } = await import('../../tools');
    const { MockMemory } = await import('../../memory/mock');
    const connection = new ProcessConnection(name, emitter, leases, published);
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
      durable: { executionEngine: 'evented' as const },
      storage: process.storage,
      pubsub: process.pubsub,
      ...(workers ? {} : { workers: false }),
      logger: false,
    });
    instances.push({ mastra, revive: process.revive });
    if (workers) await mastra.startWorkers();
    return { name, connection, kill: process.kill, agent: mastra.getAgent('agent') as any };
  }

  onTestFinished(async () => {
    toolGate.resolve();
    for (const { mastra, revive } of instances) {
      revive();
      await mastra.shutdown().catch(() => {});
    }
  });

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

async function startRun(agent: any, threadId: string) {
  const output = await agent.stream(PROMPT, { memory: { thread: threadId, resource: RESOURCE } });
  return { runId: output.runId as string, reader: drain(output) };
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
    expect(resumed.text()).toEqual([ANSWER]);
  }, 30_000);

  // A worker that renews the thread lease does so as the owner its claim's generation names. The starting process
  // therefore moves the lease from the parked run's owner to the resume claim's before dispatch.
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
    expect(resumed.text()).toEqual([ANSWER]);
    expect(resumed.parts.filter(part => part.type === 'error' || part.type === 'abort')).toEqual([]);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);

  // A renewal under the parked owner that the broker answers after the lease moved is refused. Were the parked renewal
  // still the run's, the refusal would abort the resumed run as having lost its lease.
  it('a renewal under the parked owner answered after the lease moved does not abort the resumed run', async () => {
    const c = await cluster({ approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    c.openTools();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    await vi.waitFor(() => expect(reader.parts.map(part => part.type)).toContain('tool-call-approval'), {
      timeout: 10_000,
    });
    const parkedOwner = (await c.leaseOwner())!;
    // Hold every renewal of the parked owner until the lease has moved away from it.
    const moved = Promise.withResolvers<void>();
    const heldRenewal = Promise.withResolvers<void>();
    api.connection.holdRenewal = (owner: string) => {
      if (owner !== parkedOwner) return undefined;
      heldRenewal.resolve();
      return moved.promise;
    };
    await heldRenewal.promise;

    const resumed = drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await vi.waitFor(async () => expect(await c.leaseOwner()).not.toBe(parkedOwner), { timeout: 5_000 });
    moved.resolve();

    await resumed.done;
    expect(resumed.text()).toEqual([ANSWER]);
    expect(resumed.parts.filter(part => part.type === 'error' || part.type === 'abort')).toEqual([]);
  }, 30_000);

  // The resuming process registers a new stream. A worker may publish the resumed segment's output as soon as the
  // workflow is dispatched, so the registration has to come first, and the claim has to name it.
  it('a resume in another process registers its stream before any worker publishes, and holds the lease under its claim', async () => {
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
    // The resumer's `run-registered` is held, so a dispatch that does not wait for the registration reaches a worker
    // first. The hold ends once a worker publishes for the run, which only such a dispatch allows, or one lease TTL
    // after it began: a correct resume publishes nothing until the hold ends, so only a bound can end it.
    const runTopic = `agent.stream.${runId}`;
    const approvedAt = c.published.length;
    const entered = Promise.withResolvers<void>();
    resumer.connection.holdThreadEvent = {
      type: 'run-registered',
      entered: entered.resolve,
      until: entered.promise.then(() =>
        vi
          .waitFor(
            () =>
              expect(
                c.published.slice(approvedAt).some(event => event.process === 'worker' && event.topic === runTopic),
              ).toBe(true),
            { timeout: LEASE_TTL_MS, interval: 5 },
          )
          .catch(() => {}),
      ),
    };
    const resumed = drain(await resumer.agent.approveToolCall({ runId, toolCallId: 'call-step' }));
    await entered.promise;

    await vi.waitFor(() => expect(c.executions.map(execution => execution.tool)).toEqual(['inspect', 'step']), {
      timeout: 10_000,
    });
    const after = c.published.slice(approvedAt);
    const registeredAt = after.findIndex(event => event.type === 'run-registered' && event.process === 'resumer');
    const firstWorkerPublish = after.findIndex(event => event.process === 'worker' && event.topic === runTopic);
    expect(registeredAt).toBeGreaterThanOrEqual(0);
    expect(registeredAt).toBeLessThan(firstWorkerPublish);

    const registration = c.registrations().find(registered => registered.process === 'resumer')!;
    const execution = c.executions[1]!;
    expect(execution.claim!.threadStream).toEqual({ streamId: registration.streamId });
    expect(ownerGeneration(await c.leaseOwner())).toBe(execution.claim!.generation);

    c.openTools();
    await resumed.done;
    expect(resumed.text()).toEqual([ANSWER]);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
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
    expect(execution.claim!.threadStream).toEqual({ streamId: registration.streamId });
    expect(registration.streamId).not.toBe(c.executions[0]!.claim!.threadStream!.streamId);
    expect(execution.claim!.generation).toBeGreaterThan(c.executions[0]!.claim!.generation!);
    expect(ownerGeneration(await c.leaseOwner())).toBe(execution.claim!.generation);

    c.openTools();
    await reader.done;
    expect(reader.text()).toEqual([ANSWER]);
    await vi.waitFor(async () => expect(await c.leaseOwner()).toBeUndefined(), { timeout: 5_000 });
  }, 30_000);
});

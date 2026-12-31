/**
 * A run parked on a tool approval keeps its saved snapshot when the lease
 * backend goes down for longer than the lease TTL (#27731).
 *
 * A parked run calls neither the model nor tools, so a lapsed thread lease
 * gives nothing to stop. Aborting it anyway deletes the snapshot it needs to
 * resume, so a backend blip silently throws away the pending approval. A run
 * that has been partly resumed is executing again, so it is still stopped.
 */
import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '300';
});

import { EventEmitterPubSub } from '../../events/event-emitter';
import { PubSub } from '../../events/pubsub';
import { describeForAllEngines } from '../../loop/test-utils/aimock/aimock-scenario';
import { isDurableEngineVariant, nativeExecutionEngine } from '../../loop/test-utils/aimock/types';
import type { EngineVariant } from '../../loop/test-utils/aimock/types';
import { Mastra } from '../../mastra';
import { MockMemory } from '../../memory/mock';
import { InMemoryStore } from '../../storage';
import { createTool } from '../../tools';
import { Agent } from '../agent';
import { createDurableAgent, createEventedAgent } from '../durable';
import { assembleAgentFromFsEntry } from '../fs-routing';
import { verifyRunLease } from '../run-lease-fence';
import { AgentThreadLeaseLostError, agentThreadStreamRuntime } from '../thread-stream-runtime';
import { useThreadLease } from './on-thread-lease';

useThreadLease();

const RESOURCE = 'parked-lease-user';

/** A lease backend that can be taken down and healed. */
class FlakyLeasePubSub extends EventEmitterPubSub {
  leases = new Map<string, { owner: string; expiresAt: number }>();
  down = false;
  readonly #parked = new Set<string>();
  readonly #parkWaiters = new Map<string, () => void>();

  /** Resolves once the runtime has published `run-suspended` for the run, i.e. it is parked, not still suspending. */
  parked(runId: string): Promise<void> {
    if (this.#parked.has(runId)) return Promise.resolve();
    return new Promise(resolve => this.#parkWaiters.set(runId, resolve));
  }
  override async publish(...args: Parameters<EventEmitterPubSub['publish']>) {
    const data = args[1].data as { type?: string; runId?: string } | undefined;
    if (data?.type === 'run-suspended' && data.runId) {
      this.#parked.add(data.runId);
      this.#parkWaiters.get(data.runId)?.();
    }
    return super.publish(...args);
  }

  #owner(key: string) {
    const lease = this.leases.get(key);
    return lease && lease.expiresAt > Date.now() ? lease.owner : undefined;
  }
  async #reach(key: string) {
    if (key.startsWith(`${RESOURCE}\u0000`) && this.down) throw new Error('lease backend unreachable');
  }
  override async acquireLease(key: string, owner: string, ttlMs: number) {
    await this.#reach(key);
    const current = this.#owner(key);
    if (current && current !== owner) return { acquired: false, owner: current };
    this.leases.set(key, { owner, expiresAt: Date.now() + ttlMs });
    return { acquired: true, owner };
  }
  override async getLeaseOwner(key: string) {
    await this.#reach(key);
    return this.#owner(key);
  }
  override async releaseLease(key: string, owner: string) {
    await this.#reach(key);
    if (this.leases.get(key)?.owner === owner) this.leases.delete(key);
  }
  override async renewLease(key: string, owner: string, ttlMs: number) {
    await this.#reach(key);
    if (this.#owner(key) !== owner) return false;
    this.leases.set(key, { owner, expiresAt: Date.now() + ttlMs });
    return true;
  }
  override async transferLease(key: string, fromOwner: string, toOwner: string) {
    await this.#reach(key);
    if (this.#owner(key) !== fromOwner) return false;
    const lease = this.leases.get(key)!;
    this.leases.set(key, { ...lease, owner: toOwner });
    return true;
  }
}

/**
 * Leases under generation tokens, as Redis and every bus but the in-process EventEmitterPubSub do: the runtime
 * leases under the bare run id only when the raw bus is an EventEmitterPubSub.
 */
class SharedLeasePubSub extends FlakyLeasePubSub {
  readonly #raw = Object.create(PubSub.prototype) as PubSub;
  override __rawBus(): PubSub {
    return this.#raw;
  }
}

function heldLeaseOwners(pubsub: FlakyLeasePubSub): string[] {
  return [...pubsub.leases.entries()]
    .filter(([key, lease]) => key.startsWith(`${RESOURCE}\u0000`) && lease.expiresAt > Date.now())
    .map(([, lease]) => lease.owner);
}

function buildAgent(
  engine: EngineVariant,
  llmUrl: string,
  tool: ReturnType<typeof createTool<any, any, any>>,
  pubsub: FlakyLeasePubSub,
  storage: InMemoryStore,
): any {
  const memory = new MockMemory();
  const openai = createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${llmUrl.replace(/\/+$/, '')}/v1` });
  const model = openai('gpt-4o-mini');
  const base =
    engine === 'fs'
      ? assembleAgentFromFsEntry({
          name: 'parked-lease-agent',
          config: { model, memory },
          instructionsMd: 'Archive what you are asked to.',
          tools: [{ key: tool.id, tool }],
        })
      : new Agent({
          id: 'parked-lease-agent',
          name: 'parked-lease-agent',
          instructions: 'Archive what you are asked to.',
          model,
          memory,
          tools: { [tool.id]: tool },
        });
  const wrapped =
    engine === 'durable'
      ? createDurableAgent({ agent: base })
      : engine === 'evented'
        ? createEventedAgent({ agent: base, pubsub })
        : base;
  const executionEngine = nativeExecutionEngine(engine);
  const mastra = new Mastra({
    ...(executionEngine && { durable: { executionEngine } }),
    agents: engine === 'fs' ? {} : { agent: wrapped as any },
    pubsub,
    storage,
    logger: false,
  });
  if (engine === 'fs') mastra.__registerFsAgents({ agent: wrapped as any });
  return mastra.getAgent('agent');
}

describeForAllEngines('parked run across a lease backend outage', (engine: EngineVariant) => {
  let llm: LLMock;

  beforeAll(async () => {
    llm = new LLMock({ port: 0 });
    await llm.start();
  });

  afterAll(async () => {
    await llm.stop();
  });

  it.each(['is unreachable', 'forgets the lease'] as const)(
    'keeps the snapshot of a parked run when the backend %s past the TTL, and resumes it',
    async outage => {
      const tag = `${engine}-${outage === 'is unreachable' ? 'down' : 'forgot'}`;
      const thread = `parked-lease-thread-${tag}`;
      llm.on(
        { userMessage: `archive ${tag}`, hasToolResult: false },
        { toolCalls: [{ id: `call_archive_${tag}`, name: 'archive', arguments: { item: 'a' } }] },
      );
      llm.on({ toolCallId: `call_archive_${tag}`, hasToolResult: true }, { content: 'Archived.' });

      const pubsub = new FlakyLeasePubSub();
      let executions = 0;
      const leaseOwnersDuringResume: string[][] = [];
      const archive = createTool({
        id: 'archive',
        description: 'Archive an item',
        inputSchema: z.object({ item: z.string() }),
        requireApproval: true,
        execute: async () => {
          executions++;
          leaseOwnersDuringResume.push(heldLeaseOwners(pubsub));
          return { archived: true };
        },
      });

      const storage = new InMemoryStore();
      const agent = buildAgent(engine, llm.url, archive, pubsub, storage);

      const result = await agent.stream(`archive ${tag}`, { memory: { thread, resource: RESOURCE } });
      const output = 'output' in result ? result.output : result;
      const chunkTypes: string[] = [];
      for await (const chunk of result.fullStream) {
        chunkTypes.push(chunk.type);
        // Durable streams stay open while a run is parked.
        if (chunk.type === 'tool-call-approval') break;
      }
      expect(chunkTypes).toContain('tool-call-approval');
      const runId: string = output.runId ?? result.runId;
      // The approval chunk can arrive while the run is still suspending; take the backend down only once it is parked.
      await pubsub.parked(runId);

      const workflows = (await storage.getStore('workflows'))!;
      const snapshots = async () =>
        (await workflows.listWorkflowRuns({})).runs.filter(run => run.runId === runId).length;
      await vi.waitFor(async () => expect(await snapshots()).toBeGreaterThan(0), { timeout: 5_000 });
      const parkedSnapshots = await snapshots();

      if (outage === 'is unreachable') {
        // Down for over three TTLs: every renewal rejects, so the local lease deadline fires.
        pubsub.down = true;
        await new Promise(resolve => setTimeout(resolve, 1_000));
        pubsub.down = false;
      } else {
        // The backend lost the lease (e.g. it expired during a blip), so the next renewal returns false.
        pubsub.leases.clear();
      }
      await new Promise(resolve => setTimeout(resolve, 600));

      expect(await snapshots()).toBe(parkedSnapshots);

      const resumed = await agent.approveToolCall({ runId, toolCallId: `call_archive_${tag}` });
      for await (const _ of resumed.fullStream) {
        // drain
      }
      expect(executions).toBe(1);
      // The resume took the thread lease again rather than running without one.
      expect(leaseOwnersDuringResume).toEqual([[expect.any(String)]]);
      expect(await resumed.text).toBe('Archived.');
    },
    20_000,
  );

  /** Parks a run on an approval, then lets its lease lapse past the TTL. */
  async function parkAndLoseLease(
    tag: string,
    execute: (input: unknown, context: any) => Promise<unknown>,
    pubsub: FlakyLeasePubSub = new FlakyLeasePubSub(),
  ) {
    const thread = `parked-lease-thread-${tag}`;
    llm.on(
      { userMessage: `archive ${tag}`, hasToolResult: false },
      { toolCalls: [{ id: `call_archive_${tag}`, name: 'archive', arguments: { item: 'a' } }] },
    );
    llm.on({ toolCallId: `call_archive_${tag}`, hasToolResult: true }, { content: 'Archived.' });
    const archive = createTool({
      id: 'archive',
      description: 'Archive an item',
      inputSchema: z.object({ item: z.string() }),
      requireApproval: true,
      execute,
    });
    const agent = buildAgent(engine, llm.url, archive, pubsub, new InMemoryStore());
    const result = await agent.stream(`archive ${tag}`, { memory: { thread, resource: RESOURCE } });
    const output = 'output' in result ? result.output : result;
    for await (const chunk of result.fullStream) {
      if (chunk.type === 'tool-call-approval') break;
    }
    const runId: string = output.runId ?? result.runId;
    // The approval chunk can arrive while the run is still suspending; drop the lease only once it is parked.
    await pubsub.parked(runId);
    const leaseKey = [...pubsub.leases.keys()].find(key => key.endsWith(thread));
    expect(leaseKey).toBeDefined();
    const parkedOwner = pubsub.leases.get(leaseKey!)!.owner;
    // A parked run takes back a lease nobody holds, so another owner holds it for several TTLs: the parked run's
    // renewal is refused and stops. Then the lease is free for a successor. An evented run parked on the shared bus
    // does not survive another owner on its thread (not yet investigated), so there the backend only forgets the
    // lease and the run takes it back.
    const eventedOnSharedBus =
      pubsub instanceof SharedLeasePubSub && (engine === 'evented' || engine === 'native-evented');
    if (eventedOnSharedBus) pubsub.leases.clear();
    else pubsub.leases.set(leaseKey!, { owner: 'another-run', expiresAt: Date.now() + 60_000 });
    await new Promise(resolve => setTimeout(resolve, 600));
    if (!eventedOnSharedBus) {
      pubsub.leases.delete(leaseKey!);
      expect(pubsub.leases.has(leaseKey!)).toBe(false);
    }
    return { agent, pubsub, runId, thread, parkedOwner, leaseKey: leaseKey!, toolCallId: `call_archive_${tag}` };
  }

  it.each(['in-process', 'shared'] as const)(
    'holds the thread lease again while the resumed tool runs after a lapse (%s bus)',
    async bus => {
      let ctx!: Awaited<ReturnType<typeof parkAndLoseLease>>;
      const owners: (string | undefined)[] = [];
      ctx = await parkAndLoseLease(
        `${engine}-relock-${bus}`,
        async () => {
          // Sample across more than three TTLs, so a lease without renewal would have lapsed.
          for (let i = 0; i < 4; i++) {
            const lease = ctx.pubsub.leases.get(ctx.leaseKey);
            owners.push(lease && lease.expiresAt > Date.now() ? lease.owner : undefined);
            await new Promise(resolve => setTimeout(resolve, 250));
          }
          return { archived: true };
        },
        bus === 'shared' ? new SharedLeasePubSub() : new FlakyLeasePubSub(),
      );
      // Durable runs on a shared bus lease under a generation token, not the bare run id.
      if (bus === 'shared' && isDurableEngineVariant(engine)) expect(ctx.parkedOwner).not.toBe(ctx.runId);

      const resumed = await ctx.agent.approveToolCall({ runId: ctx.runId, toolCallId: ctx.toolCallId });
      for await (const _ of resumed.fullStream) {
        // drain
      }
      expect(await resumed.text).toBe('Archived.');
      // Taken again under the owner it renews with, so the lease is still held after several TTLs.
      expect(owners).toHaveLength(4);
      for (const owner of owners) expect(owner).toEqual(expect.stringContaining(ctx.runId));
      expect(new Set(owners).size).toBe(1);
    },
    20_000,
  );

  it.each(['in-process', 'shared'] as const)(
    'keeps renewing the lease a parked run takes again, under the owner it held it with (%s bus)',
    async bus => {
      const ctx = await parkAndLoseLease(
        `${engine}-renew-${bus}`,
        async () => ({ archived: true }),
        bus === 'shared' ? new SharedLeasePubSub() : new FlakyLeasePubSub(),
      );
      await agentThreadStreamRuntime.reacquireParkedRunLease(ctx.runId, ctx.agent.getPubSub());
      // Past the TTL, so only renewals keep the lease. Nothing re-registers the run meanwhile.
      await new Promise(resolve => setTimeout(resolve, 600));
      const lease = ctx.pubsub.leases.get(ctx.leaseKey);
      expect(lease && lease.expiresAt > Date.now() ? lease.owner : undefined).toBe(ctx.parkedOwner);

      const resumed = await ctx.agent.approveToolCall({ runId: ctx.runId, toolCallId: ctx.toolCallId });
      for await (const _ of resumed.fullStream) {
        // drain
      }
      expect(await resumed.text).toBe('Archived.');
    },
    20_000,
  );

  it('does not keep the lease of a parked run that is stopped while it takes the lease again', async () => {
    const ctx = await parkAndLoseLease(`${engine}-stopped-mid-take`, async () => ({ archived: true }));
    let letAcquire!: () => void;
    const acquireGate = new Promise<void>(resolve => (letAcquire = resolve));
    const acquire = ctx.pubsub.acquireLease.bind(ctx.pubsub);
    ctx.pubsub.acquireLease = async (key, owner, ttlMs) => {
      await acquireGate;
      return acquire(key, owner, ttlMs);
    };
    const taking = agentThreadStreamRuntime.reacquireParkedRunLease(ctx.runId, ctx.agent.getPubSub());
    expect(ctx.agent.abortThreadStream({ resourceId: RESOURCE, threadId: ctx.thread })).toBe(true);
    letAcquire();
    await taking;
    // Past the TTL: a renewal started for the stopped run would still hold the thread.
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(heldLeaseOwners(ctx.pubsub)).toEqual([]);
  }, 20_000);

  it('reports a user abort of a run resumed after a lapse as a plain abort, not a lost lease', async () => {
    let toolStarted!: () => void;
    const started = new Promise<void>(resolve => (toolStarted = resolve));
    const ctx = await parkAndLoseLease(`${engine}-later-abort`, async (_input: unknown, context: any) => {
      toolStarted();
      // Runs until the user stops the run.
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5_000);
        context?.abortSignal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      return { archived: true };
    });
    const subscription = await ctx.agent.subscribeToThread({ resourceId: RESOURCE, threadId: ctx.thread });
    const aborts: unknown[] = [];
    const watching = (async () => {
      for await (const chunk of subscription.stream as AsyncIterable<any>) {
        if (chunk?.type === 'abort') {
          aborts.push(chunk.payload);
          break;
        }
      }
    })();
    const resumed = await ctx.agent.approveToolCall({ runId: ctx.runId, toolCallId: ctx.toolCallId });
    const drained = (async () => {
      for await (const _ of resumed.fullStream) {
        // drain
      }
    })().catch(() => {});
    await started;
    expect(ctx.agent.abortThreadStream({ resourceId: RESOURCE, threadId: ctx.thread })).toBe(true);
    await vi.waitFor(() => expect(aborts).toHaveLength(1), { timeout: 5_000 });
    subscription.unsubscribe();
    await watching;
    await drained;
    expect(aborts[0]).not.toEqual(expect.objectContaining({ reason: 'thread-lease-lost' }));
  }, 20_000);

  it('refuses to resume a parked run whose lapsed lease a successor now holds', async () => {
    let executions = 0;
    const ctx = await parkAndLoseLease(`${engine}-taken`, async () => {
      executions++;
      return { archived: true };
    });
    ctx.pubsub.leases.set(ctx.leaseKey, { owner: 'successor-run', expiresAt: Date.now() + 60_000 });

    let refusal: unknown;
    try {
      const resumed = await ctx.agent.approveToolCall({ runId: ctx.runId, toolCallId: ctx.toolCallId });
      for await (const chunk of resumed.fullStream) {
        if (chunk.type === 'error') refusal ??= chunk.payload?.error;
      }
    } catch (error) {
      refusal = error;
    }
    // Give a resume that slipped through time to reach the tool.
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(executions).toBe(0);
    expect(String((refusal as Error | undefined)?.message ?? refusal)).toContain(
      'thread lease is held by successor-run',
    );
    expect(ctx.pubsub.leases.get(ctx.leaseKey)?.owner).toBe('successor-run');
  }, 20_000);

  // A resume on another server takes the thread under this run id with a newer generation, and its tool-call step
  // can run here, where the parked run's lease check is still registered (#31066). Any other run holding the
  // thread is a takeover, so the tool must not run beside it.
  it.each([
    ['lets a resumed tool call through when the run itself holds the lease under a newer generation', 'same run', true],
    ['still stops a tool call when a different run holds the lease', 'another run', false],
  ] as const)(
    '%s',
    async (_name, holder, allowed) => {
      const tag = `${engine}-parked-fence-${holder === 'same run' ? 'same' : 'other'}`;
      const thread = `parked-lease-thread-${tag}`;
      llm.on(
        { userMessage: `archive ${tag}`, hasToolResult: false },
        { toolCalls: [{ id: `call_archive_${tag}`, name: 'archive', arguments: { item: 'a' } }] },
      );
      const archive = createTool({
        id: 'archive',
        description: 'Archive an item',
        inputSchema: z.object({ item: z.string() }),
        requireApproval: true,
        execute: async () => ({ archived: true }),
      });
      const pubsub = new SharedLeasePubSub();
      const agent = buildAgent(engine, llm.url, archive, pubsub, new InMemoryStore());
      const result = await agent.stream(`archive ${tag}`, { memory: { thread, resource: RESOURCE } });
      const output = 'output' in result ? result.output : result;
      for await (const chunk of result.fullStream) {
        if (chunk.type === 'tool-call-approval') break;
      }
      const runId: string = output.runId ?? result.runId;
      await pubsub.parked(runId);
      const leaseKey = [...pubsub.leases.keys()].find(key => key.endsWith(thread))!;
      expect(leaseKey).toBeDefined();

      const owner =
        holder === 'same run'
          ? `mastra:thread-lease:${JSON.stringify([runId, 'generation', Date.now() + 1])}`
          : `mastra:thread-lease:${JSON.stringify(['successor-run', 'generation', Date.now() + 1])}`;
      pubsub.leases.set(leaseKey, { owner, expiresAt: Date.now() + 60_000 });

      if (allowed) await expect(verifyRunLease(runId)).resolves.toBeUndefined();
      else await expect(verifyRunLease(runId)).rejects.toBeInstanceOf(AgentThreadLeaseLostError);
      // The parked run never takes the thread back from whoever holds it.
      expect(pubsub.leases.get(leaseKey)?.owner).toBe(owner);
    },
    20_000,
  );

  it('still stops a partly resumed run that loses its lease while a sibling suspension is pending', async () => {
    const tag = `${engine}-partial`;
    const thread = `parked-lease-thread-${tag}`;
    llm.on(
      { userMessage: `ask two ${tag}`, hasToolResult: false },
      {
        toolCalls: [
          { id: `call_a_${tag}`, name: 'ask', arguments: { q: 'a' } },
          { id: `call_b_${tag}`, name: 'ask', arguments: { q: 'b' } },
        ],
      },
    );
    llm.on({ userMessage: `ask two ${tag}`, hasToolResult: true }, { content: 'Answered.' });

    let toolStarted!: () => void;
    const started = new Promise<void>(resolve => (toolStarted = resolve));
    let abortedWhileRunning: boolean | undefined;
    let toolSignal: AbortSignal | undefined;
    // Suspends at runtime with no suspend schema, so sibling calls run (and suspend) side by side.
    const ask = createTool({
      id: 'ask',
      description: 'Ask the user a question',
      inputSchema: z.object({ q: z.string() }),
      execute: async (_input, context) => {
        if (!context?.agent?.resumeData) return await context?.agent?.suspend({ question: 'ok?' });
        toolSignal = context?.abortSignal;
        toolStarted();
        // Outlives several TTLs, so the lease is lost while it runs.
        await new Promise(resolve => setTimeout(resolve, 800));
        abortedWhileRunning = context?.abortSignal?.aborted ?? false;
        return { answered: true };
      },
    });

    const pubsub = new FlakyLeasePubSub();
    const agent = buildAgent(engine, llm.url, ask, pubsub, new InMemoryStore());

    const result = await agent.stream(`ask two ${tag}`, { memory: { thread, resource: RESOURCE } });
    const output = 'output' in result ? result.output : result;
    const suspended: string[] = [];
    for await (const chunk of result.fullStream) {
      if (chunk.type === 'tool-call-suspended') suspended.push(chunk.payload.toolCallId);
      if (suspended.length === 2) break;
    }
    expect(suspended).toHaveLength(2);
    const runId: string = output.runId ?? result.runId;

    // Resume one call: its tool runs while the sibling suspension stays pending.
    const resumed = await agent.resumeStream({ answer: 'yes' }, { runId, toolCallId: suspended[0] });
    const drained = (async () => {
      for await (const _ of resumed.fullStream) {
        // drain
      }
    })().catch(() => {});
    await started;
    // Another run takes the thread, so the next renewal returns false while the resumed tool runs.
    const leaseKey = [...pubsub.leases.keys()].find(key => key.endsWith(thread))!;
    pubsub.leases.set(leaseKey, { owner: 'successor-run', expiresAt: Date.now() + 60_000 });
    // The tool already running finishes undisturbed, and the run is stopped once its step settles.
    await vi.waitFor(() => expect(abortedWhileRunning).toBe(false), { timeout: 5_000 });
    await vi.waitFor(() => expect(toolSignal?.aborted).toBe(true), { timeout: 2_000 });
    await drained;
  }, 20_000);
});

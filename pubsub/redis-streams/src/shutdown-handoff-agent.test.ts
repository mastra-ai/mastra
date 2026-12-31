import { randomUUID } from 'node:crypto';
import { Agent } from '@mastra/core/agent';
import type { LanguageModel } from '@mastra/core/llm';
import { Mastra } from '@mastra/core/mastra';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { agentThreadStreamRuntime } from '../../../packages/core/src/agent/thread-stream-runtime';
import { REDIS_URL } from '../test-fixtures/harness';
import { DEFAULT_TTL, MEMORY, startDeployment, until, WITH_PLAIN } from '../test-fixtures/thread-admission.servers';
import { RedisStreamsPubSub } from './index';

// Short leases, so a lease the old instance stopped renewing lapses within the test.
const LEASE_TTL_MS = vi.hoisted(() => {
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '2000';
  return 2_000;
});

type Model = Extract<LanguageModel, { specificationVersion: 'v2' }>;
type StreamPart = Awaited<ReturnType<Model['doStream']>>['stream'] extends ReadableStream<infer Part> ? Part : never;

const CONNECTION_STRING =
  process.env.POSTGRES_CONNECTION_STRING ?? 'postgres://postgres:postgres@localhost:5436/postgres';
const ANSWER = 'Order 42 has shipped.';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

type Gates = { modelCall: Promise<void>; tool: Promise<void> };

/**
 * Asks for the `lookupOrder` tool, then answers once the last message is its result. Every model request and tool
 * execution is recorded as `<instance>:<what>`. The model request that asks for the tool waits for `gates.modelCall`,
 * the tool for `gates.tool`.
 */
function makeAgent(instance: string, storage: PostgresStore, gates: Gates, log: string[]) {
  const model: Model = {
    specificationVersion: 'v2',
    provider: 'test',
    modelId: `support-${instance}`,
    supportedUrls: {},
    async doGenerate() {
      throw new Error('stream only');
    },
    async doStream({ prompt }) {
      const answering = prompt.at(-1)?.role === 'tool';
      log.push(`${instance}:model:${answering ? 'answer' : 'tool-call'}`);
      if (!answering) await gates.modelCall;
      const parts: StreamPart[] = answering
        ? [
            { type: 'text-start', id: 'answer' },
            { type: 'text-delta', id: 'answer', delta: ANSWER },
            { type: 'text-end', id: 'answer' },
          ]
        : [{ type: 'tool-call', toolCallId: randomUUID(), toolName: 'lookupOrder', input: '{"orderId":"42"}' }];
      return {
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] });
            for (const part of parts) controller.enqueue(part);
            controller.enqueue({ type: 'finish', finishReason: answering ? 'stop' : 'tool-calls', usage });
            controller.close();
          },
        }),
      };
    },
  };
  return new Agent({
    id: 'support',
    name: 'Support',
    instructions: 'Look orders up before answering.',
    model,
    durable: { executionEngine: 'evented' },
    memory: new Memory({ storage, options: { generateTitle: false } }),
    tools: {
      lookupOrder: createTool({
        id: 'lookupOrder',
        description: 'Look an order up.',
        inputSchema: z.object({ orderId: z.string() }),
        execute: async ({ orderId }) => {
          log.push(`${instance}:tool`);
          await gates.tool;
          return { orderId, status: 'shipped' };
        },
      }),
    },
  });
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

/**
 * An "old" and a "new" instance of one app, each with its own store client and pubsub connection as two processes
 * would have, sharing one Postgres schema and one Redis Streams prefix. A run of the evented agent is started on the
 * old instance, which alone consumes workflow events, and the new instance starts its workers once the run's first
 * model request is in flight.
 */
async function startDeploy({ admitted = true } = {}) {
  const suffix = randomUUID().replaceAll('-', '');
  const schemaName = `drain_step_${suffix}`;
  const memory = { thread: `order-${suffix}`, resource: 'customer' };
  const modelCall = deferred();
  const tool = deferred();
  const gates = { modelCall: modelCall.promise, tool: tool.promise };
  const log: string[] = [];
  const threadLeaseCalls: string[] = [];
  const threadPublishes: Array<{ instance: string; type: string; status?: string; at: number }> = [];

  cleanups.push(async () => {
    const store = new PostgresStore({ id: `cleanup-${suffix}`, connectionString: CONNECTION_STRING, schemaName });
    await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await store.close();
  });
  const instance = async (name: string) => {
    const storage = new PostgresStore({ id: `${name}-${suffix}`, connectionString: CONNECTION_STRING, schemaName });
    // One at a time: concurrent first inits race on creating the schema.
    await storage.init();
    // Without it the agent is not admitted: its runs take the thread lease, as on a store without admission.
    if (!admitted) Object.defineProperty(await storage.getStore('memory'), 'tryAdmitSignalRun', { value: undefined });
    const pubsub = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix: `handoff-agent-${suffix}`, blockMs: 50 });
    // Every lease call on the thread's key; run claims and other keys are not reported.
    for (const method of ['acquireLease', 'renewLease', 'releaseLease', 'getLeaseOwner', 'transferLease'] as const) {
      const call = (pubsub[method] as (...args: any[]) => Promise<any>).bind(pubsub);
      (pubsub as any)[method] = (key: string, ...rest: any[]) => {
        if (key.includes(`${memory.resource}\u0000${memory.thread}`)) threadLeaseCalls.push(`${name}:${method}`);
        return call(key, ...rest);
      };
    }
    // What this instance publishes on the thread's topic, with when.
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event) => {
      if (topic.startsWith('agent.thread-stream.') && event.data?.type) {
        threadPublishes.push({ instance: name, type: event.data.type, status: event.data.status, at: Date.now() });
      }
      return publish(topic, event);
    };
    const mastra = new Mastra({
      agents: { support: makeAgent(name, storage, gates, log) },
      storage,
      pubsub,
      logger: false,
    });
    cleanups.push(async () => {
      modelCall.resolve();
      tool.resolve();
      await mastra.shutdown({ drainTimeout: 0 });
    });
    return { mastra, pubsub, storage, agent: mastra.getAgent('support') };
  };
  const old = await instance('old');
  const next = await instance('new');

  await old.mastra.startWorkers();
  const output = await old.agent.stream('Where is order 42?', { memory });
  await vi.waitFor(() => expect(log).toEqual(['old:model:tool-call']), { timeout: 10_000 });
  await next.mastra.startWorkers();

  // A read the old instance issued before it stopped can still hand it one more batch, so the model request is
  // released only once its reader is closed.
  let readerClosed = false;
  const { unsubscribe } = old.pubsub;
  old.pubsub.unsubscribe = async (topic, cb) => {
    await unsubscribe.call(old.pubsub, topic, cb);
    if (topic === 'workflows') readerClosed = true;
  };
  const releaseModelCallOnceReaderClosed = async () => {
    await vi.waitFor(() => expect(readerClosed).toBe(true), { timeout: 5_000 });
    modelCall.resolve();
  };

  const workflows = (await next.storage.getStore('workflows'))!;
  const followUp = async () => {
    const accepted = await next.agent.sendMessage('And order 43?', {
      resourceId: memory.resource,
      threadId: memory.thread,
    }).accepted;
    expect(accepted).toMatchObject({ action: 'wake' });
    if (accepted.action !== 'wake') return;
    expect(accepted.runId).not.toBe(output.runId);
    await expect(accepted.output.text).resolves.toBe(ANSWER);
  };

  // The old instance's drain window ends while the new one runs the tool, so its shutdown hands the run over.
  const shutDownWhileToolRunsOnNew = async () => {
    const shutdown = old.mastra.shutdown({ drainTimeout: 3_000 });
    await releaseModelCallOnceReaderClosed();
    await vi.waitFor(() => expect(log).toEqual(['old:model:tool-call', 'new:tool']), { timeout: 10_000 });
    await shutdown;
  };

  const runReleased = () =>
    vi.waitFor(
      async () =>
        expect(await workflows.getRunOwnership({ runId: output.runId })).toMatchObject({ leaseExpiresAt: null }),
      { timeout: 10_000 },
    );

  return {
    old,
    next,
    output,
    log,
    memory,
    workflows,
    releaseModelCallOnceReaderClosed,
    shutDownWhileToolRunsOnNew,
    releaseTool: tool.resolve,
    runReleased,
    followUp,
    instance,
    threadLeaseCalls,
    threadPublishes,
  };
}

describe('shutdown() during a rolling deploy of an evented agent', () => {
  // COR-1691: an instance that kept taking the run's steps until its drain window ended had the model request in
  // flight at the deadline cut and sent again from the other instance.
  it('finishes the model request in flight once and leaves the rest of the run to the other instance', async () => {
    const { old, output, log, workflows, releaseModelCallOnceReaderClosed, releaseTool, runReleased, followUp } =
      await startDeploy();
    releaseTool();
    const text = output.text;

    const shutdown = old.mastra.shutdown({ drainTimeout: 20_000 });
    await releaseModelCallOnceReaderClosed();

    await expect(text).resolves.toBe(ANSWER);
    await shutdown;
    expect(log).toEqual(['old:model:tool-call', 'new:tool', 'new:model:answer']);
    // The new instance releases the run's claim as it settles the run, which can land just after the old instance's
    // shutdown ended. The old instance follows the claim until its shutdown ends; it must not renew it after that.
    await runReleased();
    const released = await workflows.getRunOwnership({ runId: output.runId });
    await new Promise(resolve => setTimeout(resolve, 2 * LEASE_TTL_MS));
    expect(await workflows.getRunOwnership({ runId: output.runId })).toEqual(released);
    await followUp();
  });

  // The old instance stops renewing what holds the thread for a run it handed over. The instance executing the run
  // has to keep it, or the thread looks idle while the run still executes and another run could start on it.
  // An agent whose store admits its runs holds the thread by the run's claim alone; one that is not admitted holds it
  // by the thread lease too.
  it.each([
    ['an admitted agent', true],
    ['an agent that is not admitted', false],
  ])(
    'keeps the thread for a run still executing on the other instance when the drain window ends (%s)',
    async (_, admitted) => {
      const deploy = await startDeploy({ admitted });
      const { next, output, log, memory, workflows, shutDownWhileToolRunsOnNew, releaseTool, runReleased } = deploy;
      void output.text.catch(() => {});
      await shutDownWhileToolRunsOnNew();

      // Renewed by the new instance more than a TTL after the old one stopped renewing.
      const stoppedAt = Date.now();
      await vi.waitFor(
        async () => {
          const record = await workflows.getRunOwnership({ runId: output.runId });
          expect(record?.leaseExpiresAt?.getTime()).toBeGreaterThan(stoppedAt + 2 * LEASE_TTL_MS);
        },
        { timeout: 4 * LEASE_TTL_MS, interval: 100 },
      );
      if (!admitted) {
        expect(
          await agentThreadStreamRuntime.isRunHoldingThreadLease(
            next.pubsub,
            output.runId,
            memory.thread,
            memory.resource,
          ),
        ).toBe(true);
      }
      // The run executes on the new instance, which ends it for the thread's watchers: an end the old instance put on
      // its stream on the way out would be a second, false one.
      expect(
        deploy.threadPublishes.filter(
          event => event.instance === 'old' && ['run-completed', 'run-suspended', 'run-aborted'].includes(event.type),
        ),
      ).toEqual([]);

      if (!admitted) {
        // On the lease, a turn that asks between the run's end event and the release is refused, as on main.
        releaseTool();
        await runReleased();
        expect(log).toEqual(['old:model:tool-call', 'new:tool', 'new:model:answer']);
        await deploy.followUp();
        return;
      }

      // A direct turn from another instance waits for the run, then answers after it.
      const other = await deploy.instance('other');
      const directRun = other.agent.stream('Where is order 44?', { memory });
      const directText = directRun.then(direct => direct.text);
      directText.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 2 * LEASE_TTL_MS));
      expect(log).toEqual(['old:model:tool-call', 'new:tool']);

      releaseTool();
      await expect(directText).resolves.toBe(ANSWER);
      await runReleased();
      // Any instance's workers may take a step of either run; the run answers before the direct turn asks.
      expect(log.slice(0, 3)).toEqual(['old:model:tool-call', 'new:tool', expect.stringMatching(/:model:answer$/)]);
      expect(log.slice(3, 4)).toEqual([expect.stringMatching(/:model:tool-call$/)]);
      // The thread is free for the next message once the direct turn gave it up too.
      const directRunId = (await directRun).runId;
      await vi.waitFor(
        async () =>
          expect(await workflows.getRunOwnership({ runId: directRunId })).toMatchObject({ leaseExpiresAt: null }),
        { timeout: 10_000 },
      );
      await deploy.followUp();
      expect(deploy.threadLeaseCalls).toEqual([]);
    },
  );

  // The instance that runs a step writes its output to the thread topic (COR-1690, #32454). Before that only the old
  // instance's thread runtime relayed it, and on shutdown it handed the run back without announcing anything, so a
  // watcher saw no more output and then `AgentThreadLeaseLostError` once the lease was released.
  it('shows a thread watcher the end of a run that finished on the other instance', async () => {
    const { next, output, memory, shutDownWhileToolRunsOnNew, releaseTool, runReleased } = await startDeploy();
    void output.text.catch(() => {});
    const watcher = await next.agent.subscribeToThread({ resourceId: memory.resource, threadId: memory.thread });
    cleanups.push(async () => watcher.unsubscribe());
    const seen: Array<{ type: string; payload?: any }> = [];
    void (async () => {
      for await (const chunk of watcher.stream) seen.push(chunk as (typeof seen)[number]);
    })();

    await shutDownWhileToolRunsOnNew();
    releaseTool();
    await runReleased();

    await vi.waitFor(() => expect(seen.some(chunk => chunk.type === 'finish' || chunk.type === 'error')).toBe(true), {
      timeout: 4 * LEASE_TTL_MS,
    });
    expect(seen.filter(chunk => chunk.type === 'error').map(chunk => chunk.payload?.error?.name)).toEqual([]);
    expect(seen.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.payload?.text)).toEqual([ANSWER]);
  });
});

/**
 * Two instances of one app as in `startDeploy`, with a default-engine durable agent: a run executes in the instance
 * that started it. The first turn's model request is held until released or aborted; every model request is recorded
 * as `<instance>:<turn>` with the user and assistant messages its prompt carried.
 */
async function startDefaultDeploy({ admitted }: { admitted: boolean }) {
  const suffix = randomUUID().replaceAll('-', '');
  const schemaName = `drain_exec_${suffix}`;
  const memory = { thread: `order-${suffix}`, resource: 'customer' };
  const held = deferred();
  const calls: Array<{ call: string; users: string[]; assistants: string[]; aborted?: boolean }> = [];
  const threadLeaseCalls: string[] = [];
  const threadPublishes: Array<{ instance: string; type: string; runId?: string; status?: string; at: number }> = [];
  cleanups.push(async () => {
    const store = new PostgresStore({ id: `cleanup-${suffix}`, connectionString: CONNECTION_STRING, schemaName });
    await store.db.none(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await store.close();
  });
  const instance = async (name: string) => {
    const storage = new PostgresStore({ id: `${name}-${suffix}`, connectionString: CONNECTION_STRING, schemaName });
    await storage.init();
    if (!admitted) Object.defineProperty(await storage.getStore('memory'), 'tryAdmitSignalRun', { value: undefined });
    const pubsub = new RedisStreamsPubSub({ url: REDIS_URL, keyPrefix: `exec-agent-${suffix}`, blockMs: 50 });
    for (const method of ['acquireLease', 'renewLease', 'releaseLease', 'getLeaseOwner', 'transferLease'] as const) {
      const call = (pubsub[method] as (...args: any[]) => Promise<any>).bind(pubsub);
      (pubsub as any)[method] = (key: string, ...rest: any[]) => {
        if (key.includes(`${memory.resource}\u0000${memory.thread}`)) threadLeaseCalls.push(`${name}:${method}`);
        return call(key, ...rest);
      };
    }
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event) => {
      if (topic.startsWith('agent.thread-stream.') && event.data?.type) {
        threadPublishes.push({
          instance: name,
          type: event.data.type,
          runId: event.data.runId,
          status: event.data.status,
          at: Date.now(),
        });
      }
      return publish(topic, event);
    };
    const model: Model = {
      specificationVersion: 'v2',
      provider: 'test',
      modelId: `support-${name}`,
      supportedUrls: {},
      async doGenerate() {
        throw new Error('stream only');
      },
      async doStream({ prompt, abortSignal }) {
        const texts = (role: string) =>
          prompt
            .filter(message => message.role === role)
            .map(message =>
              typeof message.content === 'string'
                ? message.content
                : (message.content as Array<{ text?: string }>).map(part => part.text ?? '').join(''),
            );
        const users = texts('user');
        const first = users.at(-1) === 'Where is order 42?';
        const entry: (typeof calls)[number] = {
          call: `${name}:${first ? 'first' : 'next'}`,
          users,
          assistants: texts('assistant'),
        };
        calls.push(entry);
        if (first) {
          await new Promise<void>(resolve => {
            void held.promise.then(resolve);
            abortSignal?.addEventListener('abort', () => resolve(), { once: true });
          });
          entry.aborted = !!abortSignal?.aborted;
          if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('aborted');
        }
        const parts: StreamPart[] = [
          { type: 'text-start', id: 'answer' },
          { type: 'text-delta', id: 'answer', delta: first ? ANSWER : 'Order 43 is on its way.' },
          { type: 'text-end', id: 'answer' },
        ];
        return {
          stream: new ReadableStream<StreamPart>({
            start(controller) {
              controller.enqueue({ type: 'stream-start', warnings: [] });
              for (const part of parts) controller.enqueue(part);
              controller.enqueue({ type: 'finish', finishReason: 'stop', usage });
              controller.close();
            },
          }),
        };
      },
    };
    const mastra = new Mastra({
      agents: {
        support: new Agent({
          id: 'support',
          name: 'Support',
          instructions: 'Answer about orders.',
          model,
          durable: { executionEngine: 'default' },
          memory: new Memory({ storage, options: { generateTitle: false } }),
        }),
      },
      storage,
      pubsub,
      logger: false,
    });
    cleanups.push(async () => {
      held.resolve();
      await mastra.shutdown({ drainTimeout: 0 });
    });
    return { mastra, storage, agent: mastra.getAgent('support') };
  };
  const old = await instance('old');
  const next = await instance('new');
  return { old, next, memory, calls, threadLeaseCalls, threadPublishes };
}

describe('shutdown() while the instance executes a run of a default-engine durable agent', () => {
  // The shutting-down instance aborts the turn it executes and, within its drain window, ends it for the thread's
  // watchers as interrupted. The thread then runs the direct turn another instance started meanwhile, once, with the
  // thread's history and without the interrupted turn's reply; the interrupted turn is not run again and its claim is
  // released. An admitted agent's direct turn waits for the interrupted one, holding no lease; one that is not
  // admitted takes the lease, which does not keep a second turn from running alongside, as before admission.
  it.each([
    ['an admitted agent', true],
    ['an agent that is not admitted', false],
  ])(
    'ends the run it executes and leaves the thread to the turn started elsewhere (%s)',
    async (_, admitted) => {
      const { old, next, memory, calls, threadLeaseCalls, threadPublishes } = await startDefaultDeploy({ admitted });
      const output = await old.agent.stream('Where is order 42?', { memory });
      void output.text.catch(() => {});
      await vi.waitFor(() => expect(calls.map(entry => entry.call)).toEqual(['old:first']), { timeout: 10_000 });

      const directText = next.agent.stream('And order 43?', { memory }).then(direct => direct.text);
      directText.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 2 * LEASE_TTL_MS));
      if (admitted) expect(calls.map(entry => entry.call)).toEqual(['old:first']);

      const drainTimeout = 2_000;
      await old.mastra.shutdown({ drainTimeout });
      const shutDownAt = Date.now();
      expect(
        threadPublishes
          .filter(event => event.instance === 'old' && event.runId === output.runId && event.type !== 'stream-part')
          .map(event => [event.type, event.status]),
      ).toEqual([
        ['run-registered', undefined],
        ['run-completed', 'interrupted'],
      ]);
      expect(threadPublishes.find(event => event.status === 'interrupted')!.at).toBeLessThanOrEqual(shutDownAt);

      await expect(directText).resolves.toBe('Order 43 is on its way.');
      expect(calls.map(entry => [entry.call, entry.aborted])).toEqual([
        ['old:first', true],
        ['new:next', undefined],
      ]);
      expect(calls[1]).toMatchObject({ users: ['Where is order 42?', 'And order 43?'], assistants: [] });
      const workflows = (await next.storage.getStore('workflows'))!;
      await vi.waitFor(
        async () => expect((await workflows.getRunOwnership({ runId: output.runId }))?.live ?? false).toBe(false),
        { timeout: 4 * LEASE_TTL_MS },
      );
      const { messages } = await (await next.storage.getStore('memory'))!.listMessages({
        threadId: memory.thread,
        perPage: false,
      });
      const stored = messages.map(message => `${message.role}:${JSON.stringify(message.content)}`);
      for (const text of ['user:Where is order 42?', 'user:And order 43?', 'assistant:Order 43 is on its way.']) {
        const [role, said] = [text.slice(0, text.indexOf(':')), text.slice(text.indexOf(':') + 1)];
        expect(stored.filter(entry => entry.startsWith(`${role}:`) && entry.includes(said))).toHaveLength(1);
      }
      expect(stored.filter(entry => entry.includes(ANSWER))).toEqual([]);
      if (admitted) expect(threadLeaseCalls).toEqual([]);
    },
    60_000,
  );
});

// Servers of one deployment as their own processes, sharing one thread (COR-1713); see
// `test-fixtures/thread-admission.servers.ts`.
describe.each(WITH_PLAIN)('%s: shutdown() of a server with a turn on a shared thread', engine => {
  // #31622: a deploy stops a server in the same tick a message woke the thread there, before the send was answered.
  // Shutdown waits for that wake and drains the turn it started, so the message is answered and the thread is free.
  // A plain agent's turn is ended instead; see the test below.
  it.skipIf(engine === 'plain').for(['an instance', 'a function'])(
    'answers once a message that woke a turn as it began, and the next turn on another server reads it (memory is %s)',
    async (memoryIs, ctx) => {
      const d = await startDeployment(ctx, engine, MEMORY[memoryIs]);
      const [stopping, other] = await d.servers('stopping', 'other');
      for (const server of [stopping, other]) await server.ask({ cmd: 'subscribe' }, 'sub');
      const { accepted } = await stopping.ask(
        { cmd: 'signal', idle: 'wake', shutdown: true, text: 'name: my name is Arthur' },
        'signal',
      );
      expect(accepted).toMatchObject({ action: 'wake' });
      await until(() => stopping.exited, 'the stopping server to exit');

      const { runId } = accepted;
      expect(await d.threadRun()).toBeNull();
      expect((await d.workflows.getRunOwnership({ runId }))?.live ?? false).toBe(false);
      const ends = () =>
        other
          .all('sub')
          .filter(
            event => event.runId === runId && ['finish', 'error', 'abort', 'thread-run-status'].includes(event.part),
          );
      await until(() => ends().some(event => event.part === 'thread-run-status'), 'the other server to see the end');
      expect(ends().map(event => [event.part, event.status])).toEqual([
        ['finish', undefined],
        ['thread-run-status', 'success'],
      ]);

      expect(await other.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done')).toMatchObject({
        reply: 'name-known:true',
      });
      expect(d.events('model-open', 'second').map(call => call.replies)).toEqual([['noted']]);
      expect(await d.storedCount('name: my name is Arthur')).toBe(1);
      expect(await d.storedCount('noted', 'assistant')).toBe(1);
    },
    180_000,
  );

  // R25: a turn waiting for the thread on a server that shuts down never gets it, so the next turn elsewhere runs at
  // once instead of waiting for a turn whose server is gone.
  it('a turn waiting on it never gets the thread, and the next turn elsewhere runs at once', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [owner, stopping] = await d.servers('owner', 'stopping');
    d.hold('first');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    stopping.send({ cmd: 'stream', text: 'direct: hello' });
    const waiting = await until(() => stopping.all('admission-refused')[0], 'the turn to wait');
    // Work in flight on the stopping server keeps its shutdown draining.
    d.hold('inner');
    stopping.send({ cmd: 'read', text: 'inner: hello' });
    await d.opened('inner');
    // A plain agent's stream was already handed out, so it ends as aborted. A durable agent's call is refused.
    const isPlain = engine === 'plain';
    const failed = until(
      () => stopping.all('done').find(event => (isPlain ? event.runId === waiting.runId : event.error)),
      'the waiting turn to end',
    );
    stopping.send({ cmd: 'shutdown' });
    const first = owner.next('done');
    d.release('first');
    expect(await first).toMatchObject({ reply: 'noted' });

    if (isPlain) expect((await failed).types).toContain('abort');
    else expect((await failed).error.id).toBe('DURABLE_AGENT_EXECUTION_ABANDONED');
    expect(await d.threadRun()).toBeNull();
    expect(await owner.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done')).toMatchObject({
      reply: 'name-known:true',
    });
    expect(d.events('model-open', 'B')).toEqual([]);
    d.release('inner');
  }, 180_000);
});

describe('plain: shutdown() of a server with a turn on a shared thread', () => {
  it('ends the running turn, saves nothing of its reply, and the turn waiting on another server runs at once', async ctx => {
    // With the claim time of production, a thread that is not given back would keep the other turn waiting for 15 s.
    const d = await startDeployment(ctx, 'plain', DEFAULT_TTL);
    const [stopping, other] = await d.servers('stopping', 'other');
    d.hold('first');
    const ended = stopping.next('done');
    stopping.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    const waited = other.next('done');
    other.send({ cmd: 'stream', text: 'ask: what is my name?' });
    expect(await d.waitedOrWent('second')).toBe('waited');

    const stoppedAt = Date.now();
    await stopping.shutDown();

    expect((await ended).types).toContain('abort');
    expect((await waited).error).toBeUndefined();
    expect(d.events('model-open', 'second')[0]!.at - stoppedAt).toBeLessThan(5_000);
    expect(await d.storedCount('noted', 'assistant')).toBe(0);
    expect(await d.threadRun()).toBeNull();
  }, 180_000);
});

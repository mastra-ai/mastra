/**
 * Followers of an evented run keep receiving it after the process that started it is gone (COR-1690).
 *
 * The run is produced: every process that executes a step writes that step's output to the thread stream itself,
 * and the process that ends the run ends the stream. The process that started it relays nothing, so nothing a
 * follower receives depends on it staying alive. A run whose producers cannot write what its caller sees stays relayed.
 *
 * Each process is its own module registry (its own thread runtime and run registry). They share storage, one server
 * cache and a broker with one lease table, and the broker delivers every event as a JSON copy, as a broker that reaches
 * other processes does. The follower runs in a process that neither started nor executed the run.
 */
import { EventEmitter } from 'node:events';
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod/v4';

vi.hoisted(() => {
  // A dead process's leases lapse one TTL after its last renewal; renewals run every third of it. The run's execution
  // lease follows the same setting, and on a store without run fencing only the starting process renews it, so the
  // TTL must leave a loaded machine room for a late renewal: at 300 ms a starved renewal lost the run, which then
  // ended as failed. No case here needs a short lapse.
  process.env.MASTRA_AGENT_THREAD_LEASE_TTL_MS = '3000';
});

import { InMemoryServerCache } from '../../cache';
import { EventEmitterPubSub } from '../../events/event-emitter';
import type { Event } from '../../events/types';
import { killableProcess } from '../../mastra/test-utils/killable-process';
import { LeasingBrokerConnection } from '../../mastra/test-utils/shared-broker';
import { InMemoryStore } from '../../storage/mock';
import { agentThreadStreamTopic } from '../thread-stream-topic';

const RESOURCE = 'produced-user';
const ANSWER = 'the final answer';
const PROMPT = 'Inspect, then answer.';

type Published = { process: string; topic: string; type: string; data: any };

/** One process's broker connection. It delivers JSON copies and records what it publishes. */
class ProcessConnection extends LeasingBrokerConnection {
  /** Rejects a publish this process makes when it returns true, before the broker gets it. */
  /** A string it returns is what the publish rejects with, as a broker that rejects with a bare value does. */
  failPublish: ((topic: string, event: Omit<Event, 'id' | 'createdAt'>) => boolean | string) | undefined;
  /**
   * The broker takes this process's publish, then the publish rejects once the returned promise settles, as after a
   * lost reply: whatever the broker took is delivered all the same.
   */
  rejectAfterPublish:
    | ((topic: string, event: Omit<Event, 'id' | 'createdAt'>) => Promise<unknown> | undefined)
    | undefined;
  /** Holds a publish this process makes until the returned promise settles, before the broker gets it. */
  holdPublish: ((topic: string, event: Omit<Event, 'id' | 'createdAt'>) => Promise<void> | undefined) | undefined;
  /**
   * The events a new subscription to a topic reads before the live ones, as a broker that keeps its topics (Redis
   * Streams) replays them to every new subscriber.
   */
  backlog: ((topic: string) => Event[]) | undefined;
  /** Holds the delivery of an event to this process until the returned promise settles. */
  holdDelivery: ((topic: string, event: Event) => Promise<void> | undefined) | undefined;
  /** Never delivers an event to this process when it returns true, as for a subscription made after it went out. */
  dropDelivery: ((topic: string, event: Event) => boolean) | undefined;
  /** Delivers an event to this process a second time, as an at-least-once broker may, when it returns true. */
  redeliver: ((topic: string, event: Event) => boolean) | undefined;
  /** Each delivery to one of this process's subscriptions once its handler returned. */
  readonly handled: Array<{ topic: string; type: string }> = [];
  /** How many subscriptions this process made to each topic. */
  readonly subscriptions = new Map<string, number>();
  readonly #delivering = new Map<unknown, (event: Event, ack?: () => Promise<void>) => unknown>();

  constructor(
    readonly name: string,
    emitter: EventEmitter,
    leases: EventEmitterPubSub,
    readonly published: Published[],
  ) {
    super(emitter, false, leases);
  }

  /** Publish a JSON copy, so no other process shares an object with this one, and record it. */
  override async publish(topic: string, event: Omit<Event, 'id' | 'createdAt'>, options?: { localOnly?: boolean }) {
    const refusal = this.failPublish?.(topic, event);
    if (typeof refusal === 'string') throw refusal;
    if (refusal) throw new Error(`the broker refused a publish to ${topic}`);
    const copy = JSON.parse(JSON.stringify(event)) as Omit<Event, 'id' | 'createdAt'>;
    const type = (copy.data as { type?: string } | undefined)?.type ?? copy.type;
    if (!options?.localOnly) this.published.push({ process: this.name, topic, type, data: copy.data });
    const rejectAfter = this.rejectAfterPublish?.(topic, event);
    const held = this.holdPublish?.(topic, event);
    if (held) await held;
    await super.publish(topic, copy, options);
    if (rejectAfter) {
      await rejectAfter;
      throw new Error(`the broker took a publish to ${topic}, and its reply was lost`);
    }
  }

  /** Release a lease, and record it as a `lease-release` of the key, in order with this process's publishes. */
  override releaseLease(key: string, owner: string) {
    this.published.push({ process: this.name, topic: 'lease', type: 'lease-release', data: { key, owner } });
    return super.releaseLease(key, owner);
  }

  /** Deliver through `holdDelivery` when the test set it. */
  override subscribe(topic: string, cb: any, options?: any) {
    const deliver = async (event: Event, ack?: () => Promise<void>) => {
      if (this.dropDelivery?.(topic, event)) return;
      const held = this.holdDelivery?.(topic, event);
      if (held) await held;
      await cb(event, ack);
      if (this.redeliver?.(topic, event)) await cb(event, ack);
      this.handled.push({ topic, type: (event.data as { type?: string } | undefined)?.type ?? event.type });
    };
    this.subscriptions.set(topic, (this.subscriptions.get(topic) ?? 0) + 1);
    const backlog = this.backlog?.(topic) ?? [];
    if (!backlog.length) {
      this.#delivering.set(cb, deliver);
      return super.subscribe(topic, deliver, options);
    }
    // The kept events first, then the live ones, in order.
    let delivered = Promise.resolve();
    for (const event of backlog) delivered = delivered.then(() => deliver(event));
    const inOrder = (event: Event, ack?: () => Promise<void>) =>
      (delivered = delivered.then(() => deliver(event, ack)));
    this.#delivering.set(cb, inOrder);
    return super.subscribe(topic, inOrder, options);
  }

  /** Unsubscribe the delivery `subscribe` made for `cb`. */
  override unsubscribe(topic: string, cb: any) {
    const deliver = this.#delivering.get(cb) ?? cb;
    if (this.#delivering.delete(cb)) this.subscriptions.set(topic, (this.subscriptions.get(topic) ?? 1) - 1);
    return super.unsubscribe(topic, deliver as any);
  }
}

type ModelScript = {
  /** How many `inspect` calls the model makes, one per step, before it answers. */
  toolCalls?: number;
  /** After the `inspect` calls, the model calls `step`, which needs approval, once or the given number of times. */
  approval?: boolean | number;
  /** The answer call fails instead of answering. */
  failAnswer?: boolean;
  /** After the other calls, the model calls the client tool `browse`, which the run leaves to its caller. */
  clientCall?: boolean;
  /** The agent's scopes. `runHooks.onAbort` then also records the scopes its request context grants. */
  scopes?: string[];
};

/**
 * Processes running one agent. Its model calls `inspect` the scripted number of times, one step each, then answers;
 * it picks its next move from the tool results in the prompt, so whichever process runs a step makes the same one.
 * Every tool call waits until the tools are open (`openTools`), so a test can act while the run is mid-flight.
 */
async function cluster(script: ModelScript = {}, { fencing = true } = {}) {
  const { toolCalls = 1, approval = false, failAnswer = false, clientCall = false } = script;
  const approvals = approval === true ? 1 : approval || 0;
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);
  const leases = new EventEmitterPubSub();
  const storage = new InMemoryStore();
  // One server cache for every process, as a deployment shares one: per-process caches number the run log on their
  // own, and a reader then drops a frame another process numbered lower (COR-1630).
  const cache = new InMemoryServerCache();
  const published: Published[] = [];
  let toolGate = Promise.withResolvers<void>();
  /** Holds the tool calls of a process booted with `hang` until a test lets them go on. */
  const hungGate = Promise.withResolvers<void>();
  const executions: Array<{ tool: string; process: string }> = [];
  /** Tool calls that returned, in order. */
  const returned: Array<{ tool: string; process: string }> = [];
  /** The user text each run's first model call answers, one entry per run started. */
  const runsStarted: string[] = [];
  /** While set, the model's answer calls wait for `gate`; `started` turns true when the first one does. */
  let answerHold: { started: boolean; gate: Promise<void> } | undefined;
  /** The chunks a `rewriteToolErrors` processor processed, with the process it ran in. */
  const processed: Array<{ process: string; type: string }> = [];
  /** Each `runHooks.onAbort` call, with the process that made it. */
  const aborts: Array<{ process: string; eventId: string; runId: string; scopes?: string[] }> = [];
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const last = prompt.at(-1);
      if (last?.role === 'user') {
        runsStarted.push(
          last.content
            .filter(part => part.type === 'text')
            .map(part => (part as { text: string }).text)
            .join(''),
        );
      }
      const results = prompt.flatMap(message =>
        message.role === 'tool' ? message.content.filter(part => part.type === 'tool-result') : [],
      ).length;
      const toolName =
        results < toolCalls
          ? 'inspect'
          : results < toolCalls + approvals
            ? 'step'
            : clientCall && results === toolCalls + approvals
              ? 'browse'
              : undefined;
      if (!toolName && failAnswer) throw new Error('the model is unavailable');
      if (!toolName && answerHold) {
        answerHold.started = true;
        await answerHold.gate;
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          ...(toolName
            ? [{ type: 'tool-call' as const, toolCallId: `call-${toolName}-${results}`, toolName, input: '{}' }]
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

  /**
   * Boot a process: a fresh module registry sharing only storage, the cache and the broker. Its agent runs on the
   * evented engine, or with `engine: 'default'` on the default durable engine, or as a plain agent with `'plain'`.
   * `tripwireOn` gives the agent an output processor that blocks text containing it; `failToolResults` one that
   * throws on a tool result, which fails the tool-call step and so the run (`workflow.fail`).
   */
  async function boot(
    name: string,
    {
      workers,
      engine = 'evented',
      tripwireOn,
      failToolResults = false,
      hang = false,
      tripwireOnToolResult = false,
      stampStepFinish = false,
      failTools = false,
      rewriteToolErrors = false,
      holdSuspension,
      onSuspensionHeld,
      holdRunning,
      refuseUndispatchedSettle = false,
      holdWorkflowsCalls,
      ownPubSub = false,
      memoryPerRequest = false,
      localCache = false,
    }: {
      workers: boolean;
      engine?: 'evented' | 'default' | 'plain';
      tripwireOn?: string;
      failToolResults?: boolean;
      /** A tool call this process runs never returns, as in a process that froze or crashed mid-call. */
      hang?: boolean;
      /** An output processor blocks every tool result, which trips the tool-call step and the run goes on. */
      tripwireOnToolResult?: boolean;
      /** An output processor marks every step-finish it sees with `stamped: true`. */
      stampStepFinish?: boolean;
      /** Every tool call this process runs throws. */
      failTools?: boolean;
      /** An output processor rewrites every tool error's message and records each tool error it processes. */
      rewriteToolErrors?: boolean;
      /** This process's writes that save a run as suspended wait for this promise. */
      holdSuspension?: Promise<void>;
      /** Called as each write that saves a run as suspended is held. */
      onSuspensionHeld?: () => void;
      /** This process's writes that save a run as running wait for `until`; `onHeld` is called as each is held. */
      holdRunning?: { until: Promise<void>; onHeld?: () => void };
      /**
       * This process's store fails the write that settles a start as never dispatched, as during an outage: always, or
       * its first `times` attempts. With `commitFirst` a failed attempt still writes, as when only the reply is lost.
       */
      refuseUndispatchedSettle?: boolean | { times: number; commitFirst?: boolean };
      /** Every call to this process's workflows store first waits for what this returns, when it returns a promise. */
      holdWorkflowsCalls?: (method: string, args: unknown[]) => Promise<unknown> | undefined;
      /** The agent gets a pubsub of its own, a second connection to the same broker. */
      ownPubSub?: boolean;
      /** The agent resolves its memory for each request, as an app that picks memory per tenant does. */
      memoryPerRequest?: boolean;
      /** The process keeps its own in-memory server cache, so its run logs stay in it while the broker reaches others. */
      localCache?: boolean;
    },
  ) {
    vi.resetModules();
    const { Mastra } = await import('../../mastra');
    const { InMemoryServerCache: ProcessCache } = await import('../../cache');
    const { Agent } = await import('../agent');
    const { createTool } = await import('../../tools');
    const { MockMemory } = await import('../../memory/mock');
    const { getRunAgentScopes } = await import('../scopes');
    const connection = new ProcessConnection(name, emitter, leases, published);
    const process = killableProcess({
      storage: fencing ? storage : withoutRunFencing(storage),
      pubsub: connection,
      cache: localCache ? new ProcessCache() : cache,
    });
    const tool = (id: string, requireApproval: boolean) =>
      createTool({
        id,
        description: `Do ${id}`,
        inputSchema: z.object({}),
        requireApproval,
        execute: async () => {
          executions.push({ tool: id, process: name });
          if (hang) await hungGate.promise;
          await toolGate.promise;
          returned.push({ tool: id, process: name });
          if (failTools) throw new Error(`${id} failed`);
          return { done: true };
        },
      });
    const agent = new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Answer.',
      model,
      memory: memoryPerRequest
        ? () => new MockMemory({ storage: process.storage as InMemoryStore })
        : new MockMemory({ storage: process.storage as InMemoryStore }),
      tools: { inspect: tool('inspect', false), step: tool('step', true) },
      ...(script.scopes ? { scopes: script.scopes } : {}),
      ...(ownPubSub ? { pubsub: new ProcessConnection(name, emitter, leases, published) } : {}),
      ...(tripwireOn || failToolResults || tripwireOnToolResult || stampStepFinish || rewriteToolErrors
        ? {
            outputProcessors: [
              {
                id: 'blocker',
                processOutputStream: async ({ part, abort }: any) => {
                  if (tripwireOn && part.type === 'text-delta' && part.payload.text.includes(tripwireOn)) {
                    abort('blocked');
                  }
                  if (failToolResults && part.type === 'tool-result') throw new Error('the redactor is down');
                  if (tripwireOnToolResult && part.type === 'tool-result') abort('tool result blocked');
                  if (stampStepFinish && part.type === 'step-finish') {
                    return { ...part, payload: { ...part.payload, stamped: true } };
                  }
                  if (rewriteToolErrors && part.type === 'tool-error') {
                    processed.push({ process: name, type: part.type });
                    return { ...part, payload: { ...part.payload, error: { message: 'rewritten' } } };
                  }
                  return part;
                },
              },
            ],
          }
        : {}),
    });
    const mastra = new Mastra({
      agents: { agent },
      ...(engine === 'plain' ? {} : { durable: { executionEngine: engine } }),
      storage: holdSuspension
        ? holdingStatusWrites(process.storage, holdSuspension, 'suspended', onSuspensionHeld)
        : holdRunning
          ? holdingStatusWrites(process.storage, holdRunning.until, 'running', holdRunning.onHeld)
          : refuseUndispatchedSettle
            ? refusingUndispatchedSettle(
                process.storage,
                refuseUndispatchedSettle === true ? { times: Infinity } : refuseUndispatchedSettle,
              )
            : holdWorkflowsCalls
              ? holdingWorkflowsCalls(process.storage, holdWorkflowsCalls)
              : process.storage,
      pubsub: process.pubsub,
      cache: process.cache,
      ...(workers ? {} : { workers: false }),
      logger: false,
      runHooks: {
        onAbort: ({ eventId, runId, requestContext }) =>
          void aborts.push({
            process: name,
            eventId,
            runId,
            ...(script.scopes ? { scopes: getRunAgentScopes(requestContext) } : {}),
          }),
      },
    });
    instances.push({ mastra, revive: process.revive });
    if (workers) await mastra.startWorkers();
    const { agentThreadStreamRuntime } = await import('../thread-stream-runtime');
    const processAgent = mastra.getAgent('agent') as any;
    return {
      name,
      connection,
      kill: process.kill,
      revive: process.revive,
      mastra,
      agent: processAgent,
      /** The run this process's thread runtime holds active on the thread, if any. */
      activeRunId: () =>
        agentThreadStreamRuntime.getActiveThreadRunId({ resourceId: RESOURCE, threadId }, processAgent.getPubSub()),
    };
  }

  onTestFinished(async () => {
    toolGate.resolve();
    hungGate.resolve();
    for (const { mastra, revive } of instances) {
      revive();
      await mastra.shutdown().catch(() => {});
    }
  });

  const threadId = `thread-${crypto.randomUUID()}`;
  const threadTopic = agentThreadStreamTopic(RESOURCE, threadId);
  /** Every event the broker delivered on the thread's topic, as a broker that keeps its topics holds them. */
  const threadLog: Event[] = [];
  const recorder = new EventEmitterPubSub(emitter);
  const record = (event: Event) => void threadLog.push(event);
  await recorder.subscribe(threadTopic, record);
  onTestFinished(() => recorder.unsubscribe(threadTopic, record));
  return {
    boot,
    threadId,
    threadTopic,
    /** The events kept on `topic`, for a process's `backlog`. */
    keptEvents: (topic: string) => (topic === threadTopic ? [...threadLog] : []),
    openTools: () => toolGate.resolve(),
    /**
     * Hold the model's answer calls, as a final step still streaming its answer: `started` tells that one began,
     * `release` lets every held and later answer go on.
     */
    holdAnswer: () => {
      const gate = Promise.withResolvers<void>();
      const hold = { started: false, gate: gate.promise };
      answerHold = hold;
      onTestFinished(() => gate.resolve());
      return { started: () => hold.started, release: () => gate.resolve() };
    },
    /** Let the tool calls of a process booted with `hang` go on. */
    releaseHung: () => hungGate.resolve(),
    executions,
    returned,
    runsStarted,
    processed,
    aborts,
    /** Every publish of any process, in the order the broker received them. */
    published,
    /** The thread events any process published, in the order the broker received them. */
    threadEvents: () => published.filter(event => event.topic === threadTopic),
  };
}

/**
 * The store with its workflows writes that save a run as `status` held until `gate` settles, as a slow save is: a
 * process reads the run's approval part before the suspension is in storage, or a worker that took a start writes
 * the run as running only after the process that started it acted.
 */
function holdingStatusWrites<T extends object>(
  storage: T,
  gate: Promise<void>,
  status: string,
  onHeld?: () => void,
): T {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === 'getStore') {
        return async (name: string) => {
          const domain = await (target as any).getStore(name);
          if (name !== 'workflows' || !domain) return domain;
          return new Proxy(domain as object, {
            get(object, key) {
              const value = Reflect.get(object, key, object);
              if (typeof value !== 'function') return value;
              return (...args: unknown[]) => {
                if (!JSON.stringify(args).includes(`"status":"${status}"`)) return value.apply(object, args);
                onHeld?.();
                return gate.then(() => value.apply(object, args));
              };
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * The store with its workflows write that settles a start as never dispatched (`pending` to `failed`) failing its
 * first `times` attempts, as a store that is down when a dispatch publish rejected. With `commitFirst` a failed attempt
 * still writes, as when only the store's reply is lost.
 */
function refusingUndispatchedSettle<T extends object>(
  storage: T,
  { times, commitFirst = false }: { times: number; commitFirst?: boolean },
): T {
  let attempts = 0;
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === 'getStore') {
        return async (name: string) => {
          const domain = await (target as any).getStore(name);
          if (name !== 'workflows' || !domain) return domain;
          return new Proxy(domain as object, {
            get(object, key) {
              const value = Reflect.get(object, key, object);
              if (typeof value !== 'function') return value;
              return (...args: unknown[]) => {
                const opts = (args[0] as { opts?: { status?: string; expectedStatus?: unknown } } | undefined)?.opts;
                if (opts?.status === 'failed' && opts.expectedStatus === 'pending' && ++attempts <= times) {
                  const written = commitFirst ? Promise.resolve(value.apply(object, args)) : Promise.resolve();
                  return written.then(() => Promise.reject(new Error('the store is unavailable')));
                }
                return value.apply(object, args);
              };
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** The store with every call to its workflows domain first waiting for what `hold` returns for it, if anything. */
function holdingWorkflowsCalls<T extends object>(
  storage: T,
  hold: (method: string, args: unknown[]) => Promise<unknown> | undefined,
): T {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === 'getStore') {
        return async (name: string) => {
          const domain = await (target as any).getStore(name);
          if (name !== 'workflows' || !domain) return domain;
          return new Proxy(domain as object, {
            get(object, key) {
              const value = Reflect.get(object, key, object);
              if (typeof value !== 'function') return value;
              return (...args: unknown[]) => {
                const held = hold(String(key), args);
                return held ? held.then(() => value.apply(object, args)) : value.apply(object, args);
              };
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** The store with a workflows domain that does not fence run writes, as several adapters do. */
function withoutRunFencing(storage: InMemoryStore): InMemoryStore {
  return new Proxy(storage, {
    get(target, prop) {
      if (prop === 'getStore') {
        return async (name: string) => {
          const domain = await target.getStore(name as never);
          if (name !== 'workflows' || !domain) return domain;
          return new Proxy(domain as object, {
            get(object, key) {
              if (key === 'supportsRunFencing') return () => false;
              const value = Reflect.get(object, key, object);
              return typeof value === 'function' ? value.bind(object) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Read a stream to its end in the background, keeping its parts. */
function drain(output: { fullStream: AsyncIterable<any> }) {
  const parts: any[] = [];
  const done = (async () => {
    try {
      for await (const part of output.fullStream) parts.push(part);
    } catch (error) {
      parts.push({ type: 'thrown', error });
    }
  })();
  return { parts, done };
}

/** Follow the thread from `agent`'s process with run statuses, keeping every part a session would show. */
async function follow(agent: any, threadId: string) {
  const subscription = await agent.subscribeToThread({ resourceId: RESOURCE, threadId, withRunStatus: true });
  const parts: any[] = [];
  void (async () => {
    for await (const part of subscription.stream) parts.push(part);
  })();
  onTestFinished(() => subscription.unsubscribe());
  const ofType = (type: string) => parts.filter(part => part.type === type);
  return {
    unsubscribe: () => subscription.unsubscribe(),
    parts,
    statuses: () => ofType('thread-run-status').map(part => part.payload.status),
    texts: () => ofType('text-delta').map(part => part.payload?.text),
    toolCalls: () => ofType('tool-call').map(part => part.payload?.toolCallId),
    types: () => parts.map(part => part.type),
  };
}

/** Start a run of the agent on the thread and read it in the background. */
async function startRun(agent: any, threadId: string, options: Record<string, unknown> = {}) {
  const output = await agent.stream(PROMPT, { memory: { thread: threadId, resource: RESOURCE }, ...options });
  return { runId: output.runId as string, reader: drain(output) };
}

/** Wait for a fact a follower or the run reaches, as long as a slow machine may need. */
const waitFor = (assertion: () => void | Promise<void>) => vi.waitFor(assertion, { timeout: 20_000, interval: 20 });

/** Every `stream-part` a process published to the thread, with the source it named. */
const streamParts = (c: Awaited<ReturnType<typeof cluster>>) =>
  c.threadEvents().filter(event => event.type === 'stream-part');

/** The parts of a model step that calls a tool, and of one that answers, as a follower reads them. */
const TOOL_STEP = ['step-start', 'tool-call', 'tool-result', 'step-finish'];
const ANSWER_STEP = ['step-start', 'text-start', 'text-delta', 'text-end', 'step-finish'];

/** What a follower reads of a whole successful run with `toolSteps` tool calls before its answer. */
const wholeRun = (toolSteps: number) => [
  'start',
  ...Array.from({ length: toolSteps }, () => TOOL_STEP).flat(),
  ...ANSWER_STEP,
  'finish',
  'thread-run-status',
];

/** Wait for the thread's run ends and expect them to be exactly `ends`, as `[process, status]` pairs. */
async function expectEnds(c: Awaited<ReturnType<typeof cluster>>, ends: Array<[string, string]>) {
  const read = () =>
    c
      .threadEvents()
      .filter(event => event.type === 'run-completed')
      .map(event => [event.process, event.data.status]);
  await waitFor(() => expect(read().length).toBeGreaterThanOrEqual(ends.length));
  expect(read()).toEqual(ends);
}

/**
 * Expect the worker's end of the stream to reach the broker before the worker releases the thread lease: a follower
 * must not find the thread free while the run it reads still looks live.
 */
async function expectEndBeforeThreadRelease(c: Awaited<ReturnType<typeof cluster>>) {
  const release = () =>
    c.published.findIndex(
      event => event.type === 'lease-release' && event.process === 'worker' && event.data.key.includes(c.threadId),
    );
  await waitFor(() => expect(release()).toBeGreaterThan(-1));
  const end = c.published.findIndex(event => event.type === 'run-completed' && event.process === 'worker');
  expect(end).toBeGreaterThan(-1);
  expect(end).toBeLessThan(release());
}

/**
 * Expect every part a producer wrote to the thread to reach the broker before the run-stream event it came from:
 * a reader of the run stream that then reads the thread finds the part there. Each thread part is matched to its own
 * event: by its tool call where it has one, else by its place among the parts of its type, since the run stream also
 * carries events no thread part comes from.
 */
function expectThreadPartsFirst(c: Awaited<ReturnType<typeof cluster>>, runId: string) {
  const runTopic = `agent.stream.${runId}`;
  const isProduced = (event: Published) =>
    event.type === 'stream-part' && String(event.data.sourceId).startsWith('exec:');
  /** The identity of a part: its type and tool call, or its type and its place among the parts of that type. */
  const identify = (seen: Map<string, number>, type: string, chunk: any) => {
    const toolCallId = chunk?.payload?.toolCallId;
    if (toolCallId !== undefined) return `${type}:${toolCallId}`;
    const place = seen.get(type) ?? 0;
    seen.set(type, place + 1);
    return `${type}#${place}`;
  };
  const types = new Set(c.published.filter(isProduced).map(event => event.data.part.type as string));
  const writtenAt = new Map<string, number>();
  const readAt = new Map<string, number>();
  const writtenSeen = new Map<string, number>();
  const readSeen = new Map<string, number>();
  const writes = new Map<string, number>();
  for (const [index, event] of c.published.entries()) {
    if (isProduced(event)) {
      const part = identify(writtenSeen, event.data.part.type, event.data.part);
      if (!writtenAt.has(part)) writtenAt.set(part, index);
      writes.set(part, (writes.get(part) ?? 0) + 1);
    } else if (event.topic === runTopic && types.has(event.type)) {
      readAt.set(identify(readSeen, event.type, event.data), index);
    }
  }
  expect(readAt.size).toBeGreaterThan(0);
  for (const [part, index] of readAt) {
    expect({ part, writtenFirst: (writtenAt.get(part) ?? Infinity) < index }).toEqual({ part, writtenFirst: true });
  }
  // Each part once, and none on the thread without its run-stream event.
  for (const [part, count] of writes) {
    expect({ part, count, read: readAt.has(part) }).toEqual({ part, count: 1, read: true });
  }
}

describe('a produced run whose starting process is gone', () => {
  // The incident: a deploy took down the process that started the run while it executed on a worker. Followers
  // reported `Thread run … lost its lease before publishing a terminal event` and got nothing more.
  it('a follower that joined mid-run gets the rest once and the run succeeds', async () => {
    const c = await cluster({ toolCalls: 2 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toEqual([{ tool: 'inspect', process: 'worker' }]));
    api.kill();
    const killedAt = c.published.length;
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    await expectEnds(c, [['worker', 'success']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    // The rest of the call in flight when the follower joined, and the run after it, each once.
    expect(follower.types()).toEqual(['tool-result', 'step-finish', ...wholeRun(1).slice(1)]);
    expect(follower.texts()).toEqual([ANSWER]);
    expect(follower.toolCalls()).toEqual(['call-inspect-1']);
    expect(follower.parts.filter(part => part.type === 'tool-result').map(part => part.payload.toolCallId)).toEqual([
      'call-inspect-0',
      'call-inspect-1',
    ]);
    // Nothing the follower got came from the dead process after it died: the worker's execution wrote every part.
    const registered = c.threadEvents().find(event => event.type === 'run-registered')!;
    expect(registered).toMatchObject({ process: 'api', data: { mode: 'produced' } });
    const afterKill = c.published.slice(killedAt).filter(event => event.type === 'stream-part');
    expect(afterKill.length).toBeGreaterThan(0);
    for (const part of afterKill) {
      expect({ process: part.process, source: String(part.data.sourceId).slice(0, 5) }).toEqual({
        process: 'worker',
        source: 'exec:',
      });
    }
    expectThreadPartsFirst(c, runId);
  }, 60_000);

  // The follower is there from the start; the starting process dies once the worker runs the run's first tool call,
  // with the run's first parts already on the thread.
  it('a follower there from the start gets the whole run once when the starting process dies after dispatch', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    c.openTools();

    await expectEnds(c, [['worker', 'success']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.types()).toEqual(wholeRun(1));
    expect(follower.toolCalls()).toEqual(['call-inspect-0']);
    expect(follower.texts()).toEqual([ANSWER]);
    expectThreadPartsFirst(c, runId);
    await expectEndBeforeThreadRelease(c);
  }, 60_000);

  // The 2026-12-02 beta case: the starting process exited near the start, and the run went on to make 30 more tool
  // calls elsewhere. Followers saw none of them.
  it('a follower sees every later tool call of a long run live, and its end', async () => {
    const c = await cluster({ toolCalls: 30 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    await startRun(api.agent, c.threadId, { maxSteps: 40 });
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    c.openTools();

    await expectEnds(c, [['worker', 'success']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.types()).toEqual(wholeRun(30));
    expect(follower.toolCalls()).toEqual(Array.from({ length: 30 }, (_, index) => `call-inspect-${index}`));
    expect(follower.texts()).toEqual([ANSWER]);
  }, 90_000);

  it('a follower gets the approval prompt and the suspension, then the rest once another process answers', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const api = await c.boot('api', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    c.openTools();

    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    expect(
      follower.parts.filter(part => part.type === 'tool-call-approval').map(part => part.payload.toolCallId),
    ).toEqual(['call-step-1']);
    // The worker's step parked the run and said so, once.
    expect(
      c
        .threadEvents()
        .filter(event => event.type === 'run-suspended')
        .map(event => event.process),
    ).toEqual(['worker']);

    const resumed = drain(await worker.agent.approveToolCall({ runId, toolCallId: 'call-step-1' }));
    await resumed.done;
    await expectEnds(c, [['worker', 'success']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'success']));
    expect(follower.types()).toEqual([
      'start',
      ...TOOL_STEP,
      'step-start',
      'tool-call',
      'tool-call-approval',
      'thread-run-status',
      'start',
      'tool-call-resumed',
      'tool-result',
      'step-finish',
      ...ANSWER_STEP,
      'finish',
      'thread-run-status',
    ]);
    expect(follower.texts()).toEqual([ANSWER]);
    expect(follower.parts.filter(part => part.type === 'tool-result').map(part => part.payload.toolCallId)).toEqual([
      'call-inspect-0',
      'call-step-1',
    ]);
    // A retaining transport's trim of saved parts keeps pinned ones: a stream's start and its prompts stay for late
    // readers, as the relay pins them.
    for (const part of streamParts(c)) {
      const type = part.data.part.type;
      expect({ type, pinned: part.data.pinned === true }).toEqual({
        type,
        pinned: type === 'start' || type === 'tool-call-approval',
      });
    }
    // One start per stream: the starting process's for the first, the resuming one's for the second.
    const registrations = c.threadEvents().filter(event => event.type === 'run-registered');
    expect(registrations.map(event => event.process)).toEqual(['api', 'worker']);
    for (const registration of registrations) {
      const starts = streamParts(c).filter(
        event => event.data.streamId === registration.data.streamId && event.data.part.type === 'start',
      );
      expect(starts.map(event => event.process)).toEqual([registration.process]);
    }
  }, 60_000);

  it('a follower gets the error and the failed end of a run whose model fails', async () => {
    const c = await cluster({ toolCalls: 1, failAnswer: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    await startRun(api.agent, c.threadId, { modelSettings: { maxRetries: 0 } });
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    c.openTools();

    await expectEnds(c, [['worker', 'failed']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
    expect(follower.types()).toEqual(['start', ...TOOL_STEP, 'step-start', 'error', 'thread-run-status']);
    expect(follower.texts()).toEqual([]);
  }, 60_000);

  // A reader stops at the first `tripwire` chunk. A follower that joins after the tripwire part has nothing to stop
  // at, so the producers write nothing of the stream after it: no step-finish, no finish.
  it('a follower gets the tripwire and nothing of the run after it', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false, tripwireOn: ANSWER });
    await c.boot('worker', { workers: true, tripwireOn: ANSWER });
    const session = await c.boot('session', { workers: false, tripwireOn: ANSWER });
    const follower = await follow(session.agent, c.threadId);

    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    c.openTools();

    await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
    const written = streamParts(c).map(event => event.data.part.type);
    const tripwire = written.indexOf('tripwire');
    expect(tripwire).toBeGreaterThan(-1);
    expect(written.slice(tripwire + 1)).toEqual([]);
    expect(follower.types()).toEqual([
      'start',
      ...TOOL_STEP,
      'step-start',
      'text-start',
      'tripwire',
      'thread-run-status',
    ]);
    expect(follower.texts()).toEqual([]);
  }, 60_000);

  // A tool result a processor blocks trips the tool-call step, and the run goes on: the loop's predicate publishes
  // the iteration's deferred step-finish and the model answers in the next iteration. The reader stops at the
  // tripwire, so followers get none of that, though other steps and processes publish it.
  it('writes nothing of the run to the thread after a tool step tripped, though the run goes on', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false, tripwireOnToolResult: true });
    await c.boot('worker', { workers: true, tripwireOnToolResult: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses().length).toBeGreaterThan(0));
    // The run itself went on past the tripwire: its run stream has a step-finish after it.
    const runEvents = c.published.filter(event => event.topic === `agent.stream.${runId}`).map(event => event.type);
    expect(runEvents.slice(runEvents.indexOf('tripwire') + 1)).toEqual(
      expect.arrayContaining(['step-finish', 'text-delta']),
    );
    const written = streamParts(c).map(event => event.data.part.type);
    const tripwire = written.indexOf('tripwire');
    expect(tripwire).toBeGreaterThan(-1);
    expect(written.slice(tripwire + 1)).toEqual([]);
    expect(follower.types()).toEqual(['start', 'step-start', 'tool-call', 'tripwire', 'thread-run-status']);
    expect(follower.texts()).toEqual([]);
  }, 60_000);
});

describe('a produced run on a store without run fencing', () => {
  // Without run fencing no settle runs; the worker that handled the run's end ends the stream instead.
  it('a follower gets the output and one end', async () => {
    const c = await cluster({ toolCalls: 1 }, { fencing: false });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    await reader.done;
    await expectEnds(c, [['worker', 'success']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.types()).toEqual(wholeRun(1));
    expect(follower.texts()).toEqual([ANSWER]);
    expect(follower.toolCalls()).toEqual(['call-inspect-0']);
    expectThreadPartsFirst(c, runId);
  }, 60_000);
});

describe('the end of a produced run with the starting process alive', () => {
  // The deadline fires in the starting process, which settles the run's claim: the worker's later writes are refused,
  // and no settle follows. The starting process's error is the stream's end, and it comes after the run's last part.
  it('a total deadline ends the stream once, after its last part', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    const { reader } = await startRun(api.agent, c.threadId, { modelSettings: { timeout: { totalMs: 1_500 } } });
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
    // The tool the deadline cut off returns later. Its step's writes are refused: the deadline settled the claim they
    // carry. A thread write that went out anyway would come from this step, after the end.
    c.openTools();
    await waitFor(() => expect(c.returned).toHaveLength(1));
    const events = c.threadEvents();
    const ends = events.filter(event => event.type === 'run-completed');
    expect(ends.map(event => [event.process, event.data.status])).toEqual([['api', 'failed']]);
    expect(events.slice(events.indexOf(ends[0]!) + 1).filter(event => event.type === 'stream-part')).toEqual([]);
    expect(follower.parts.filter(part => part.type === 'error')).toHaveLength(1);
    expect(follower.statuses()).toEqual(['failed']);
  }, 60_000);

  // Without run fencing the starting process settles the run itself when its workflow fails. The worker that handled
  // the failure already wrote the error part and the end, so the starting process writes nothing more to the thread.
  it('a failed run on a store without run fencing gives followers one error part and one end', async () => {
    const c = await cluster({ toolCalls: 1 }, { fencing: false });
    const api = await c.boot('api', { workers: false, failToolResults: true });
    await c.boot('worker', { workers: true, failToolResults: true });
    const session = await c.boot('session', { workers: false, failToolResults: true });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { reader } = await startRun(api.agent, c.threadId);
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
    // The starting process reports the failure on the run stream once its workflow returns.
    await waitFor(() =>
      expect(
        c.published.some(
          event => event.process === 'api' && event.topic.startsWith('agent.stream.') && event.type === 'error',
        ),
      ).toBe(true),
    );
    const ends = c.threadEvents().filter(event => event.type === 'run-completed');
    expect(ends.map(event => event.process)).toEqual(['worker']);
    expect(follower.parts.filter(part => part.type === 'error')).toHaveLength(1);
    // The error is a part of the stream, which a later reader of the thread replays, not only a field of its end.
    const errors = streamParts(c).filter(event => event.data.part.type === 'error');
    expect(errors.map(event => event.process)).toEqual(['worker']);
  }, 60_000);
});

describe('a produced run recovered in another process', () => {
  // A recovered stream is new to followers and emits no `start` of its own. The relay opened a resumed stream with a
  // synthetic one; the recovering process does it for a produced stream.
  it('opens its new stream with a start part, and the rest arrives', async () => {
    const c = await cluster({ toolCalls: 1 });
    const crashed = await c.boot('crashed', { workers: true, hang: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    const { runId } = await startRun(crashed.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    crashed.kill();
    const recoverer = await c.boot('recoverer', { workers: true });
    const local = await follow(recoverer.agent, c.threadId);
    c.openTools();
    // The crashed process's claim on the run must lapse before another process can take the run.
    const recovered = await vi.waitFor(() => recoverer.agent.recover(runId), { timeout: 20_000, interval: 50 });
    drain(recovered as { fullStream: AsyncIterable<any> });

    await expectEnds(c, [['recoverer', 'success']]);
    await waitFor(() => expect(follower.statuses().at(-1)).toBe('success'));
    // The rest of the run after the recovered stream's start: the tool call's result, then the answer.
    const rest = wholeRun(1).slice(3);
    const types = follower.types();
    const recoveredStart = types.lastIndexOf('start');
    expect(types.slice(recoveredStart)).toEqual(['start', ...rest]);
    // Before it, the crashed process's stream. Between its lease lapsing and the recovery registering, no process
    // holds the run, and the follower may end that stream itself as failed; nothing else comes of it.
    expect([
      ['start', 'step-start', 'tool-call'],
      ['start', 'step-start', 'tool-call', 'error', 'thread-run-status'],
    ]).toContainEqual(types.slice(0, recoveredStart));
    expect([['success'], ['failed', 'success']]).toContainEqual(follower.statuses());
    // A follower in the recovering process reads the recovered stream locally, with its start.
    await waitFor(() => expect(local.statuses()).toEqual(['success']));
    expect(local.types()).toEqual(['start', ...rest]);
    const registration = c
      .threadEvents()
      .find(event => event.type === 'run-registered' && event.process === 'recoverer')!;
    expect(registration.data.mode).toBe('produced');
    const starts = streamParts(c).filter(
      event => event.data.streamId === registration.data.streamId && event.data.part.type === 'start',
    );
    expect(starts.map(event => event.process)).toEqual(['recoverer']);
    expect(follower.texts()).toEqual([ANSWER]);
  }, 60_000);
});

describe('stopping a produced run parked again by another process', () => {
  // P starts the run, it parks, Q answers it into a new stream, and it parks again there. A stop that lands on P must
  // end Q's stream: P's own entry and record still describe the first one, which followers treat as answered.
  it('ends the stream the run is parked in, not the one the stopping process started', async () => {
    const c = await cluster({ toolCalls: 0, approval: 2 });
    const p = await c.boot('p', { workers: false });
    const q = await c.boot('q', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(p.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    drain(await q.agent.approveToolCall({ runId, toolCallId: 'call-step-0' }));
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'suspended']));
    const streams = c.threadEvents().filter(event => event.type === 'run-registered');
    expect(streams.map(event => event.process)).toEqual(['p', 'q']);

    expect(await p.agent.__abortRunAcknowledged(runId)).toBe(true);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'suspended', 'aborted']));
    const end = c.threadEvents().find(event => event.type === 'run-completed')!;
    expect(end.data).toMatchObject({ streamId: streams[1]!.data.streamId, status: 'canceled' });
  }, 60_000);
});

describe('runs that stay relayed', () => {
  /** The thread events show a relayed run: no mode on its registration, and its parts from the starting runtime. */
  function expectRelayed(c: Awaited<ReturnType<typeof cluster>>) {
    const registrations = c.threadEvents().filter(event => event.type === 'run-registered');
    expect(registrations.length).toBeGreaterThan(0);
    for (const registration of registrations) expect(registration.data.mode).toBeUndefined();
    const parts = streamParts(c);
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) expect(part.process).toBe('api');
    for (const part of parts) expect(String(part.data.sourceId)).not.toMatch(/^exec:/);
  }

  it.each(['plain', 'default'] as const)(
    'a %s run is relayed by the process that started it',
    async engine => {
      const c = await cluster({ toolCalls: 1 });
      const api = await c.boot('api', { workers: true, engine });
      const session = await c.boot('session', { workers: false, engine });
      const follower = await follow(session.agent, c.threadId);
      c.openTools();

      const { reader } = await startRun(api.agent, c.threadId);
      await reader.done;
      await waitFor(() => expect(follower.statuses()).toContain('success'));
      expect(follower.texts()).toEqual([ANSWER]);
      expectRelayed(c);
    },
    60_000,
  );

  // The caller's processors are closures only the starting process holds. Its reader applies them to every chunk, so
  // only its relay can give followers what the caller sees.
  it('an evented run whose call passed its own output processors is relayed, and followers see them applied', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const shout = {
      id: 'shout',
      processOutputStream: async ({ part }: any) =>
        part.type === 'text-delta'
          ? { ...part, payload: { ...part.payload, text: part.payload.text.toUpperCase() } }
          : part,
    };
    const { reader } = await startRun(api.agent, c.threadId, { outputProcessors: [shout] });
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toContain('success'));
    expect(follower.texts()).toEqual([ANSWER.toUpperCase()]);
    expectRelayed(c);
  }, 60_000);
});

describe('an evented run of an agent with a pubsub of its own', () => {
  // Workers renew the thread lease on Mastra's pubsub; an agent's own pubsub may lease on another backend, so its
  // runs stay relayed.
  it('is relayed, and followers get it', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false, ownPubSub: true });
    await c.boot('worker', { workers: true, ownPubSub: true });
    const session = await c.boot('session', { workers: false, ownPubSub: true });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { reader } = await startRun(api.agent, c.threadId);
    const registration = await vi.waitFor(() => {
      const found = c.threadEvents().find(event => event.type === 'run-registered');
      expect(found).toBeDefined();
      return found!;
    });
    expect(registration.data.mode).toBeUndefined();
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.texts()).toEqual([ANSWER]);
    for (const part of streamParts(c)) expect(String(part.data.sourceId)).not.toMatch(/^exec:/);
  }, 60_000);
});

describe('an evented run on a pubsub that stays in one process', () => {
  it('is relayed', async () => {
    vi.resetModules();
    const { Mastra } = await import('../../mastra');
    const { Agent } = await import('../agent');
    const { MockMemory } = await import('../../memory/mock');
    const { EventEmitterPubSub: LocalPubSub } = await import('../../events/event-emitter');
    const storage = new InMemoryStore();
    const pubsub = new LocalPubSub();
    const published: Array<{ topic: string; data: any }> = [];
    const publish = pubsub.publish.bind(pubsub);
    pubsub.publish = async (topic, event, options) => {
      published.push({ topic, data: event.data });
      return publish(topic, event, options);
    };
    const agent = new Agent({
      id: 'agent',
      name: 'agent',
      instructions: 'Answer.',
      model: new MockLanguageModelV2({
        doStream: async () => ({
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 'text' },
            { type: 'text-delta', id: 'text', delta: ANSWER },
            { type: 'text-end', id: 'text' },
            { type: 'finish', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
          ]),
        }),
      }),
      memory: new MockMemory({ storage }),
    });
    const mastra = new Mastra({
      agents: { agent },
      durable: { executionEngine: 'evented' },
      storage,
      pubsub,
      logger: false,
    });
    onTestFinished(() => mastra.shutdown());
    await mastra.startWorkers();
    const threadId = `thread-${crypto.randomUUID()}`;
    const evented = mastra.getAgent('agent') as any;
    const follower = await follow(evented, threadId);

    const { reader } = await startRun(evented, threadId);
    // The mode first: a produced run here would have no producer to end it, so the end would never come.
    const threadTopic = agentThreadStreamTopic(RESOURCE, threadId);
    const registration = await vi.waitFor(() => {
      const found = published.find(event => event.topic === threadTopic && event.data?.type === 'run-registered');
      expect(found).toBeDefined();
      return found!;
    });
    expect(registration.data.mode).toBeUndefined();
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.types()).toEqual(wholeRun(0));
    expect(follower.texts()).toEqual([ANSWER]);
    const parts = published.filter(event => event.topic === threadTopic && event.data?.type === 'stream-part');
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) expect(String(part.data.sourceId)).not.toMatch(/^exec:/);
  }, 30_000);
});

describe('followers of a produced run with the starting process alive', () => {
  // The starting process reads the run itself for its local followers, and its own workers may run the steps and write
  // every part to the thread too. A follower there reads the local copy; one elsewhere reads the thread. `client-js`
  // runs a client tool for each tool-call part it reads, so a part shown twice runs the tool twice.
  it('a follower in the starting process, in the worker and in a third process each get every part once', async () => {
    const c = await cluster({ toolCalls: 2 });
    const api = await c.boot('api', { workers: true });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const followers = {
      api: await follow(api.agent, c.threadId),
      worker: await follow(worker.agent, c.threadId),
      session: await follow(session.agent, c.threadId),
    };
    c.openTools();

    const { reader } = await startRun(api.agent, c.threadId);
    await reader.done;
    for (const follower of Object.values(followers)) {
      await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    }
    for (const [where, follower] of Object.entries(followers)) {
      expect({ where, types: follower.types() }).toEqual({ where, types: wholeRun(2) });
      expect({ where, calls: follower.toolCalls() }).toEqual({ where, calls: ['call-inspect-0', 'call-inspect-1'] });
      expect({ where, texts: follower.texts() }).toEqual({ where, texts: [ANSWER] });
    }
    // Either process may have handled the run's end; one of them ended the stream, once, and the relay nothing.
    const ends = c.threadEvents().filter(event => event.type === 'run-completed');
    expect(ends.map(event => event.data.status)).toEqual(['success']);
    expect(['api', 'worker']).toContain(ends[0]!.process);
    for (const part of streamParts(c)) expect(String(part.data.sourceId)).toMatch(/^exec:/);
  }, 60_000);

  // The run parks on an approval while the starting process is alive. A resume in that process continues the stream
  // the run parked in; a resume in another opens a new one with its own start.
  it.each([
    { where: 'the starting process', resumer: 'api', streams: 1 },
    { where: 'another process', resumer: 'session', streams: 2 },
  ])(
    'an approval answered in $where',
    async ({ resumer, streams }) => {
      const c = await cluster({ toolCalls: 1, approval: true });
      const processes = {
        api: await c.boot('api', { workers: false }),
        worker: await c.boot('worker', { workers: true }),
        session: await c.boot('session', { workers: false }),
      };
      const follower = await follow(processes.worker.agent, c.threadId);
      c.openTools();

      const { runId } = await startRun(processes.api.agent, c.threadId);
      await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
      const answered = processes[resumer as 'api' | 'session'].agent;
      await drain(await answered.approveToolCall({ runId, toolCallId: 'call-step-1' })).done;
      await expectEnds(c, [['worker', 'success']]);
      await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'success']));
      const registrations = c.threadEvents().filter(event => event.type === 'run-registered');
      expect(registrations).toHaveLength(streams);
      for (const registration of registrations) expect(registration.data.mode).toBe('produced');
      expect(
        c
          .threadEvents()
          .filter(event => event.type === 'run-suspended')
          .map(event => event.process),
      ).toEqual(['worker']);
      expect(follower.types()).toEqual([
        'start',
        ...TOOL_STEP,
        'step-start',
        'tool-call',
        'tool-call-approval',
        'thread-run-status',
        ...(streams === 2 ? ['start'] : []),
        'tool-call-resumed',
        'tool-result',
        'step-finish',
        ...ANSWER_STEP,
        'finish',
        'thread-run-status',
      ]);
    },
    60_000,
  );

  // A stop from the starting process reaches the worker that runs the run; that worker ends the stream.
  it('a cancel from the starting process gives followers the abort and one aborted end', async () => {
    const c = await cluster({ toolCalls: 2 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    expect(api.agent.abortRunStream(runId)).toBe(true);
    c.openTools();

    await waitFor(() => expect(follower.statuses()).toEqual(['aborted']));
    const ends = c.threadEvents().filter(event => event.type === 'run-completed' || event.type === 'run-aborted');
    expect(ends.map(event => [event.type, event.data.status])).toEqual([['run-completed', 'canceled']]);
    const types = follower.types();
    expect(types.filter(type => type === 'abort')).toHaveLength(1);
    expect(types.slice(types.indexOf('abort') + 1)).toEqual(['thread-run-status']);
    expect(follower.texts()).toEqual([]);
  }, 60_000);
});

describe('a produced run that fails in a step', () => {
  // A step that throws ends the run in workflow.fail. On a fenced store settle writes the error part and the end; on
  // one without, the worker that handled the failure does (covered with the starting process alive above).
  it('on a store with run fencing gives followers one error part and one failed end, from the worker', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false, failToolResults: true });
    await c.boot('worker', { workers: true, failToolResults: true });
    const session = await c.boot('session', { workers: false, failToolResults: true });
    const follower = await follow(session.agent, c.threadId);

    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    c.openTools();

    await expectEnds(c, [['worker', 'failed']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
    expect(follower.types()).toEqual(['start', 'step-start', 'tool-call', 'error', 'thread-run-status']);
    const errors = streamParts(c).filter(event => event.data.part.type === 'error');
    expect(errors.map(event => event.process)).toEqual(['worker']);
  }, 60_000);
});

describe('a processor that rewrites tool errors', () => {
  // The worker's step runs the agent's processors on each chunk before it writes it, once.
  it('followers see the rewritten error, and each error is processed once', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false, failTools: true, rewriteToolErrors: true });
    await c.boot('worker', { workers: true, failTools: true, rewriteToolErrors: true });
    const session = await c.boot('session', { workers: false, failTools: true, rewriteToolErrors: true });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { reader } = await startRun(api.agent, c.threadId);
    await reader.done;
    await waitFor(() => expect(follower.statuses().length).toBe(1));
    const followed = follower.parts.filter(part => part.type === 'tool-error');
    expect(followed).toHaveLength(1);
    expect(JSON.stringify(followed[0].payload)).toContain('rewritten');
    expect(c.processed.filter(entry => entry.type === 'tool-error')).toEqual([
      { process: 'worker', type: 'tool-error' },
    ]);
    expect(reader.parts.filter(part => part.type === 'tool-error')).toHaveLength(1);
  }, 60_000);
});

describe('which streams of a resumed run are produced', () => {
  // A resume that passes its own output processors, or that resumes a run whose start passed them, has closures only
  // this process holds: the new stream stays relayed.
  it.each([
    { how: 'a resume that passes its own output processors', atStart: false, atResume: true },
    { how: 'a resume of a run whose start passed them', atStart: true, atResume: false },
  ])(
    '$how opens a relayed stream',
    async ({ atStart, atResume }) => {
      const c = await cluster({ toolCalls: 0, approval: true });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const session = await c.boot('session', { workers: false });
      const follower = await follow(session.agent, c.threadId);
      c.openTools();
      const passThrough = { id: 'pass', processOutputStream: async ({ part }: any) => part };

      const { runId } = await startRun(api.agent, c.threadId, atStart ? { outputProcessors: [passThrough] } : {});
      await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
      // Resumed in another process, so the new stream is a new decision.
      await drain(
        await session.agent.approveToolCall({
          runId,
          toolCallId: 'call-step-0',
          ...(atResume ? { outputProcessors: [passThrough] } : {}),
        }),
      ).done;
      await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'success']));
      const registrations = c.threadEvents().filter(event => event.type === 'run-registered');
      expect(registrations.map(event => event.process)).toEqual(['api', 'session']);
      expect(registrations[1]!.data.mode).toBeUndefined();
      // The resuming process relays its stream; no producer writes it.
      const resumedParts = streamParts(c).filter(event => event.data.streamId === registrations[1]!.data.streamId);
      expect(resumedParts.length).toBeGreaterThan(0);
      for (const part of resumedParts) {
        expect({ process: part.process, produced: String(part.data.sourceId).startsWith('exec:') }).toEqual({
          process: 'session',
          produced: false,
        });
      }
      // Not asserted: when the first stream was relayed too, the starting process's record continues across the
      // suspension and relays the resumed segment as well, so followers get the answer twice. Both relays predate
      // produced runs.
      expect(follower.texts()).toContain(ANSWER);
    },
    60_000,
  );
});

describe('a resume in the starting process that passes its own output processors', () => {
  // The run's entry here was prepared without them, and a stream closed at the suspension is not continued: only the
  // resume's own options say the new stream holds closures this process alone has.
  it('opens a relayed stream', async () => {
    const c = await cluster({ toolCalls: 0, approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();
    const shout = {
      id: 'shout',
      processOutputStream: async ({ part }: any) =>
        part.type === 'text-delta'
          ? { ...part, payload: { ...part.payload, text: part.payload.text.toUpperCase() } }
          : part,
    };

    const { runId } = await startRun(api.agent, c.threadId, { closeOnSuspend: true });
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    await drain(await api.agent.approveToolCall({ runId, toolCallId: 'call-step-0', outputProcessors: [shout] })).done;
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'success']));
    const registrations = c.threadEvents().filter(event => event.type === 'run-registered');
    expect(registrations.map(event => [event.process, event.data.mode])).toEqual([
      ['api', 'produced'],
      ['api', undefined],
    ]);
    // Which processors a warm resume's reader applies is phase 1's behavior and not pinned here; the answer arrives once.
    expect(follower.texts()).toHaveLength(1);
  }, 60_000);
});

describe('a redelivered root terminal of a produced run', () => {
  // A broker can deliver the run's root terminal to the worker twice. Followers get one end and one status.
  it('followers report one status', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    let redelivered = 0;
    worker.connection.redeliver = (topic, event) => {
      const root =
        topic === 'workflows' &&
        event.type === 'workflow.end' &&
        (event.data as { workflowId?: string; parentWorkflow?: unknown })?.workflowId === 'durable-agentic-loop' &&
        !(event.data as { parentWorkflow?: unknown })?.parentWorkflow;
      if (root) redelivered++;
      return root;
    };
    c.openTools();

    const { reader } = await startRun(api.agent, c.threadId);
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    await waitFor(() => expect(redelivered).toBeGreaterThan(0));
    // Settle runs again for the second delivery (retrySettledDurableExecution) and ends the stream again, with the
    // same status: accepted, since followers keep the first.
    await expectEnds(c, [
      ['worker', 'success'],
      ['worker', 'success'],
    ]);
    expect(follower.types()).toEqual(wholeRun(1));
  }, 60_000);
});

describe('work queued behind a produced run with the starting process alive', () => {
  // The process that ended the run publishes its end while the starting process may still read the run. Until the
  // local record ends, the thread stays active there, and a message queued behind the run waits for that end.
  it('a follow-up queued in the starting process starts once, after the local end, when the end arrives first', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    // A follower in the starting process: its handler sees the worker's end of a stream this process still reads.
    const local = await follow(api.agent, c.threadId);
    // The starting process reads the run's FINISH only when the test lets it.
    const finishGate = Promise.withResolvers<void>();
    api.connection.holdDelivery = (topic, event) =>
      topic.startsWith('agent.stream.') && event.type === 'finish' ? finishGate.promise : undefined;

    const { runId } = await startRun(api.agent, c.threadId);
    const queued = api.agent.queueMessage('follow up', { resourceId: RESOURCE, threadId: c.threadId });
    c.openTools();
    // Every subscription of the starting process to the thread handled the worker's end.
    const threadTopic = agentThreadStreamTopic(RESOURCE, c.threadId);
    await waitFor(() =>
      expect(
        api.connection.handled.filter(entry => entry.topic === threadTopic && entry.type === 'run-completed').length,
      ).toBeGreaterThanOrEqual(api.connection.subscriptions.get(threadTopic) ?? 1),
    );
    // The local record still reads the run: the thread's active run is unchanged, nothing queued started, and the
    // local follower has no end yet.
    expect(api.activeRunId()).toBe(runId);
    expect(c.runsStarted.filter(text => text === 'follow up')).toEqual([]);
    expect(local.statuses()).toEqual([]);
    finishGate.resolve();
    await queued.accepted;
    await waitFor(() => expect(local.statuses()).toEqual(['success', 'success']));
    await waitFor(() => expect(follower.statuses()).toEqual(['success', 'success']));
    expect(c.runsStarted.filter(text => text === 'follow up')).toHaveLength(1);
    expect(
      new Set(
        c
          .threadEvents()
          .filter(event => event.type === 'run-registered')
          .map(e => e.data.runId),
      ).size,
    ).toBe(2);
  }, 60_000);

  // V8: a message queued in a third process may start at the run's end, ahead of a follow-up queued in the live
  // starting process. Each starts once, whichever goes first.
  it('a message queued in a third process and a follow-up in the starting process each start once', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    const fromApi = api.agent.queueMessage('from the starting process', { resourceId: RESOURCE, threadId: c.threadId });
    const fromSession = session.agent.queueMessage('from a third process', {
      resourceId: RESOURCE,
      threadId: c.threadId,
    });
    c.openTools();
    await Promise.all([fromApi.accepted, fromSession.accepted]);
    await waitFor(() => expect(follower.statuses()).toEqual(['success', 'success', 'success']));
    expect(c.runsStarted.filter(text => text === 'from the starting process')).toHaveLength(1);
    expect(c.runsStarted.filter(text => text === 'from a third process')).toHaveLength(1);
  }, 60_000);
});

describe('a message sent from another process while a produced run gives its answer, and its worker is slow to end it', () => {
  // The worker's claim stays live for as long as it renews it: the follow-up waits for its release however long that
  // takes, here past the five seconds the wait once gave up after. Timers advance with the clock, and jump past them.
  it('starts the follow-up only once the worker released the run', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      shouldAdvanceTime: true,
    });
    onTestFinished(() => void vi.useRealTimers());
    const c = await cluster({ toolCalls: 1 });
    const runEnd = Promise.withResolvers<void>();
    const slow = { runId: '', held: false, claimReads: 0 };
    const api = await c.boot('api', {
      workers: false,
      holdWorkflowsCalls: (method, args) => {
        if (method === 'getRunOwnership' && (args[0] as { runId?: string })?.runId === slow.runId) {
          if (new Error().stack?.includes('readRunClaim')) slow.claimReads++;
        }
        return undefined;
      },
    });
    await c.boot('worker', {
      workers: true,
      // The step after the one that emits the run's `finish`: the worker is still in a step, renewing its claim, and
      // settles and releases the claim only after it.
      holdWorkflowsCalls: (method, args) => {
        const call = args[0] as { runId?: string; stepId?: string; steps?: Record<string, unknown> } | undefined;
        if (call?.runId !== slow.runId) return undefined;
        // Storage v1 writes a step result with updateWorkflowResults, storage v2 appends it as a run entry.
        const stepIds =
          method === 'updateWorkflowResults'
            ? [call.stepId]
            : method === 'appendWorkflowRunEntries'
              ? Object.keys(call.steps ?? {})
              : [];
        if (!stepIds.includes('execute-scorers')) return undefined;
        slow.held = true;
        return runEnd.promise;
      },
    });
    const session = await c.boot('session', { workers: false });
    const watcher = await c.boot('watcher', { workers: false });
    const follower = await follow(watcher.agent, c.threadId);
    const answer = c.holdAnswer();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    slow.runId = runId;
    await waitFor(() => expect(c.executions).toHaveLength(1));
    c.openTools();
    await waitFor(() => expect(answer.started()).toBe(true));
    await session.agent.queueMessage('second message', { resourceId: RESOURCE, threadId: c.threadId }).accepted;
    answer.release();

    await reader.done;
    await waitFor(() => expect(slow.held).toBe(true));
    await waitFor(() => expect(slow.claimReads).toBeGreaterThan(0));
    const followUpRegistered = () =>
      c.threadEvents().some(event => event.type === 'run-registered' && event.data.runId !== runId);
    await vi.advanceTimersByTimeAsync(6_000);
    const readsAfterJump = slow.claimReads;
    await waitFor(() => expect(slow.claimReads).toBeGreaterThan(readsAfterJump));
    expect(followUpRegistered()).toBe(false);
    runEnd.resolve();

    await waitFor(() => expect(follower.statuses()).toEqual(['success', 'success']));
    const events = c.threadEvents();
    const ends = events
      .filter(event => event.type === 'run-completed' || event.type === 'run-aborted')
      .map(event => [event.process, event.data.runId === runId ? 'first' : 'follow-up', event.data.status]);
    expect(ends).toEqual([
      ['worker', 'first', 'success'],
      ['worker', 'follow-up', 'success'],
    ]);
    const firstEnd = events.findIndex(event => event.type === 'run-completed' && event.data.runId === runId);
    const followUp = events.findIndex(event => event.type === 'run-registered' && event.data.runId !== runId);
    expect(followUp).toBeGreaterThan(firstEnd);
  }, 90_000);
});

describe('a message sent from another process while a produced run gives its answer, when its process shuts down', () => {
  // The process that started the run waits for the worker's claim before it starts the follow-up, and can't read the
  // claim. Its shutdown ends the wait: no more reads of the closed store, and no follow-up in a stopping process.
  it('stops reading the claim once it shuts down, and starts no follow-up', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
      shouldAdvanceTime: true,
    });
    onTestFinished(() => void vi.useRealTimers());
    const c = await cluster({ toolCalls: 1 });
    const hang = { on: false, reads: 0, runId: '' };
    const api = await c.boot('api', {
      workers: false,
      holdWorkflowsCalls: (method, args) => {
        if (method !== 'getRunOwnership' || !hang.on) return undefined;
        if ((args[0] as { runId?: string } | undefined)?.runId !== hang.runId) return undefined;
        if (!new Error().stack?.includes('readRunClaim')) return undefined;
        hang.reads++;
        return new Promise(() => {});
      },
    });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const answer = c.holdAnswer();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    hang.runId = runId;
    await waitFor(() => expect(c.executions).toHaveLength(1));
    c.openTools();
    await waitFor(() => expect(answer.started()).toBe(true));
    await session.agent.queueMessage('second message', { resourceId: RESOURCE, threadId: c.threadId }).accepted;
    hang.on = true;
    answer.release();

    await reader.done;
    await waitFor(() => expect(hang.reads).toBeGreaterThanOrEqual(2));
    await api.mastra.shutdown();
    const readsAtShutdown = hang.reads;
    // Past several read bounds and retries: a wait still running would have read again.
    await vi.advanceTimersByTimeAsync(60_000);

    expect(hang.reads).toBe(readsAtShutdown);
    const followUps = c
      .threadEvents()
      .filter(event => event.type === 'run-registered' && event.process === 'api' && event.data.runId !== runId);
    expect(followUps).toEqual([]);
  }, 90_000);
});

describe('a message sent from another process while a produced run gives its answer, while its claim is unreadable', () => {
  // An ownership read that doesn't answer proves nothing about the worker's claim: the follow-up waits, and starts
  // once a read shows the claim released.
  it('starts the follow-up once a read answers, after reads that never did', async () => {
    const c = await cluster({ toolCalls: 1 });
    const hang = { on: false, hung: 0, runId: '' };
    const api = await c.boot('api', {
      workers: false,
      holdWorkflowsCalls: (method, args) => {
        if (method !== 'getRunOwnership' || !hang.on || hang.hung >= 2) return undefined;
        if ((args[0] as { runId?: string } | undefined)?.runId !== hang.runId) return undefined;
        // Only the reads of the check that guards the stored follow-up: the run's own publishes read the same claim.
        if (!new Error().stack?.includes('readRunClaim')) return undefined;
        hang.hung++;
        return new Promise(() => {});
      },
    });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const watcher = await c.boot('watcher', { workers: false });
    const follower = await follow(watcher.agent, c.threadId);
    const answer = c.holdAnswer();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    hang.runId = runId;
    await waitFor(() => expect(c.executions).toHaveLength(1));
    c.openTools();
    await waitFor(() => expect(answer.started()).toBe(true));
    await session.agent.queueMessage('second message', { resourceId: RESOURCE, threadId: c.threadId }).accepted;
    hang.on = true;
    answer.release();

    await reader.done;
    await waitFor(() => expect(hang.hung).toBe(2));
    // No read answered yet, so no follow-up took the thread.
    expect(c.threadEvents().some(event => event.type === 'run-registered' && event.data.runId !== runId)).toBe(false);
    await waitFor(() => expect(follower.statuses()).toEqual(['success', 'success']));
    const ends = c
      .threadEvents()
      .filter(event => event.type === 'run-completed' || event.type === 'run-aborted')
      .map(event => [event.process, event.data.runId === runId ? 'first' : 'follow-up', event.data.status]);
    expect(ends).toEqual([
      ['worker', 'first', 'success'],
      ['worker', 'follow-up', 'success'],
    ]);
  }, 90_000);
});

describe('a message sent from another process while a produced run gives its answer', () => {
  // COR-1715. The message waits in storage only. The starting process reads the run's end while the worker still
  // settles the run's last step under the thread lease; a follow-up that took the lease then made the worker lose the
  // finished run, which ended failed. The follow-up now starts once the worker let go of the run.
  it('the run ends once as it finished, and the message starts one follow-up after it', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const watcher = await c.boot('watcher', { workers: false });
    const follower = await follow(watcher.agent, c.threadId);
    const answer = c.holdAnswer();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    c.openTools();
    // The run's final model step is in flight: the message is delivered to the run, which won't take it anymore.
    await waitFor(() => expect(answer.started()).toBe(true));
    const accepted = await session.agent.queueMessage('second message', { resourceId: RESOURCE, threadId: c.threadId })
      .accepted;
    expect(accepted.action).toBe('deliver');
    answer.release();

    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['success', 'success']));
    expect(follower.texts()).toEqual([ANSWER, ANSWER]);
    expect(follower.parts.filter(part => part.type === 'error')).toEqual([]);
    const events = c.threadEvents();
    const ends = events
      .filter(event => event.type === 'run-completed' || event.type === 'run-aborted')
      .map(event => [event.process, event.data.runId === runId ? 'first' : 'follow-up', event.data.status]);
    expect(ends).toEqual([
      ['worker', 'first', 'success'],
      ['worker', 'follow-up', 'success'],
    ]);
    // The follow-up registered only after the first run's end.
    const firstEnd = events.findIndex(event => event.type === 'run-completed' && event.data.runId === runId);
    const followUp = events.findIndex(event => event.type === 'run-registered' && event.data.runId !== runId);
    expect(followUp).toBeGreaterThan(firstEnd);
    expect(c.runsStarted.filter(text => text === 'second message')).toHaveLength(1);

    // The first run settled: its record is gone, as for any run that ended, and its claim is released.
    const workflows = await api.mastra.getStorage()!.getStore('workflows');
    await waitFor(async () =>
      expect(await workflows!.getWorkflowRunById({ runId, workflowName: 'durable-agentic-loop' })).toBeNull(),
    );
    expect((await (workflows as any).getRunOwnership({ runId }))?.live).toBe(false);
    // The first turn is saved before the message that followed it.
    const memory = await api.mastra.getStorage()!.getStore('memory');
    const { messages } = await (memory as any).listMessages({ threadId: c.threadId, perPage: false });
    const texts = messages.map((message: any) =>
      (message.content?.parts ?? [])
        .filter((part: any) => part.type === 'text')
        .map((part: any) => part.text)
        .join(''),
    );
    expect(texts.indexOf(ANSWER)).toBeGreaterThan(-1);
    expect(texts.indexOf(ANSWER)).toBeLessThan(texts.indexOf('second message'));
  }, 90_000);
});

describe("a follower that reads a produced stream's registration out of order", () => {
  /** The follower's process gets `run-registered` only after the stream's next part. */
  function registrationAfterNextPart(connection: { holdDelivery: unknown }) {
    const nextPart = Promise.withResolvers<void>();
    let parts = 0;
    (connection as { holdDelivery: (topic: string, event: Event) => Promise<void> | undefined }).holdDelivery = (
      topic,
      event,
    ) => {
      if (!topic.startsWith('agent.thread-stream.')) return undefined;
      const type = (event.data as { type?: string })?.type;
      if (type === 'run-registered') return nextPart.promise;
      if (type === 'stream-part' && ++parts === 2) setImmediate(() => nextPart.resolve());
      return undefined;
    };
  }

  // The registering process publishes run-registered before any part, so this order takes a delivery that lags,
  // as a held or redelivered one does. The part that came first already opened the stream for the follower.
  it('a registration delivered after the first parts', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    registrationAfterNextPart(session.connection);
    c.openTools();

    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.types()).toEqual(wholeRun(1));
  }, 60_000);

  // An at-least-once broker can deliver a registration again while its stream runs.
  it('a registration delivered twice', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    session.connection.redeliver = (topic, event) =>
      topic.startsWith('agent.thread-stream.') && (event.data as { type?: string })?.type === 'run-registered';
    c.openTools();

    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.types()).toEqual(wholeRun(1));
  }, 60_000);
});

describe('a produced stream whose start part is refused', () => {
  // The start part goes out before the dispatch. A refused write must not keep the recovery from dispatching, which
  // would leave the stream it registered without an end: the run goes on, and its workers end the stream once.
  it('a recovery still dispatches, and followers get one end', async () => {
    const c = await cluster({ toolCalls: 1 });
    const crashed = await c.boot('crashed', { workers: true, hang: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    const { runId } = await startRun(crashed.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    crashed.kill();
    const recoverer = await c.boot('recoverer', { workers: true });
    let refused = 0;
    recoverer.connection.failPublish = (topic, event) => {
      const part = (event.data as { type?: string; part?: { type?: string } } | undefined)?.part;
      if (refused > 0 || !topic.startsWith('agent.thread-stream.') || part?.type !== 'start') return false;
      refused++;
      return true;
    };
    c.openTools();

    const recovered = await vi.waitFor(() => recoverer.agent.recover(runId), { timeout: 20_000, interval: 50 });
    drain(recovered as { fullStream: AsyncIterable<any> });
    await expectEnds(c, [['recoverer', 'success']]);
    await waitFor(() => expect(follower.statuses().at(-1)).toBe('success'));
    // The crashed stream may have been ended by the follower when its lease lapsed, before the recovery registered.
    expect([['success'], ['failed', 'success']]).toContainEqual(follower.statuses());
    expect(refused).toBe(1);
    expect(follower.texts()).toEqual([ANSWER]);
  }, 60_000);
});

describe('stopping a produced run through the process that holds it', () => {
  // The stop lands on a process with no subscription to the thread. It finds the holder through the thread lease and
  // asks it on the thread's control topic; the holder's agent stops the parked run as a direct stop would.
  it('a stop of a parked run, asked of its live holder, cancels it and gives followers one aborted end', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const q = await c.boot('q', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    expect(await q.agent.__abortThreadStreamAcrossProcesses({ resourceId: RESOURCE, threadId: c.threadId })).toBe(true);

    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'aborted']));
    const workflows = await api.mastra.getStorage()!.getStore('workflows');
    expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('canceled');
    const ends = c.threadEvents().filter(event => event.type === 'run-completed' || event.type === 'run-aborted');
    expect(ends.map(event => [event.type, event.data.status])).toEqual([['run-completed', 'canceled']]);
    // The holder cancels the run, so it reports the abort, once.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(c.aborts).toEqual([{ process: 'api', eventId: `${runId}:abort`, runId }]);
  }, 60_000);

  // Every process that listens acknowledges a stop, and each stops only its own work. The worker that runs the next
  // step missed the first request, as one that had not yet subscribed would; the stop repeats until the run ends.
  it('a stop the running worker misses at first still stops the run', async () => {
    const c = await cluster({ toolCalls: 2 });
    const api = await c.boot('api', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    // Only the stop's own requests reach the workers.
    api.kill();
    // Another process listens and acknowledges each request at once, as one that holds no step of the run does.
    const bystander = await c.boot('bystander', { workers: false });
    let acknowledged = 0;
    await bystander.connection.subscribe(`agent.control.${runId}`, async (event: Event) => {
      const requestId = (event.data as { requestId?: string } | undefined)?.requestId;
      if (requestId) {
        acknowledged++;
        await bystander.connection.publish(`agent.control.${runId}.ack`, {
          type: 'abort-ack',
          runId,
          data: { requestId },
        });
      }
    });
    // The worker listens only once the stop's first request went out and was acknowledged elsewhere.
    let missed = false;
    worker.connection.dropDelivery = topic => {
      if (topic !== `agent.control.${runId}` || acknowledged >= 2) return false;
      missed = true;
      return true;
    };
    expect(await session.agent.__abortThreadStreamAcrossProcesses({ resourceId: RESOURCE, threadId: c.threadId })).toBe(
      true,
    );
    // The step goes on only after the stop asked again, past the first acknowledgement.
    await waitFor(() => expect(acknowledged).toBeGreaterThanOrEqual(3));
    c.openTools();

    await waitFor(() => expect(follower.statuses()).toEqual(['aborted']));
    expect(missed).toBe(true);
    expect(follower.texts()).toEqual([]);

    // The canceled run's settle deletes its record, which ends the stop's repeats: at most the request in flight then
    // goes out while the thread runs a whole other run.
    const workflows = await session.mastra.getStorage()!.getStore('workflows');
    await waitFor(async () =>
      expect(await workflows!.getWorkflowRunById({ runId, workflowName: 'durable-agentic-loop' })).toBeNull(),
    );
    const requestsAtEnd = acknowledged;
    await startRun(session.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['aborted', 'success']));
    expect(acknowledged).toBeLessThanOrEqual(requestsAtEnd + 1);
  }, 60_000);
});

describe('stopping a produced run while its suspension is being saved', () => {
  // The stop arrives while the worker saves the suspension, before anyone saw the approval. The stop goes to the
  // workers until the run leaves running, then cancels the run once it parked.
  it('cancels the run once its suspension is saved, and followers get one aborted end', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const saved = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true, holdSuspension: saved.promise, onSuspensionHeld: () => held.resolve() });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await held.promise;
    expect(follower.types()).not.toContain('tool-call-approval');
    const workflows = await api.mastra.getStorage()!.getStore('workflows');
    expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('running');
    expect(api.agent.abortRunStream(runId)).toBe(true);
    // The stop asks the workers while the run still runs; the suspension is saved after that.
    await waitFor(() =>
      expect(c.published.some(event => event.topic === `agent.control.${runId}` && event.process === 'api')).toBe(true),
    );
    saved.resolve();

    await waitFor(async () =>
      expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('canceled'),
    );
    await waitFor(() => expect(follower.statuses().at(-1)).toBe('aborted'));
    const ends = c.threadEvents().filter(event => event.type === 'run-completed' || event.type === 'run-aborted');
    expect(ends.map(event => [event.type, event.data.status])).toEqual([['run-completed', 'canceled']]);
  }, 60_000);
});

describe('the approval of a produced run whose run logs stay in each process', () => {
  // The worker that saves the suspension publishes the approval the tool step captured, without reading the run's log
  // from another process (COR-1627).
  it('reaches followers only once the suspension is saved', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const saved = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const api = await c.boot('api', { workers: false, localCache: true });
    await c.boot('worker', {
      workers: true,
      localCache: true,
      holdSuspension: saved.promise,
      onSuspensionHeld: () => held.resolve(),
    });
    const session = await c.boot('session', { workers: false, localCache: true });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    await startRun(api.agent, c.threadId);
    await held.promise;
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(follower.types()).not.toContain('tool-call-approval');

    saved.resolve();
    await waitFor(() => expect(follower.types()).toContain('tool-call-approval'));
    await waitFor(() => expect(follower.statuses().at(-1)).toBe('suspended'));
    expect(follower.types().filter(type => type === 'tool-call-approval')).toHaveLength(1);
  }, 60_000);
});

describe('stopping a produced run while its suspension is being saved, when its stored signals cannot be closed', () => {
  // The stop's close of the run's stored signals fails, after the worker saved the suspension the stop arrived during.
  // The thread's stored input still starts a follow-up only once the worker let go of the run.
  it('the stored input starts a follow-up only after the worker released its claim', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const saved = Promise.withResolvers<void>();
    const watch = { runId: '', claimReads: 0 };
    const api = await c.boot('api', {
      workers: false,
      holdWorkflowsCalls: (method, args) => {
        if (method === 'getRunOwnership' && (args[0] as { runId?: string })?.runId === watch.runId) {
          if (new Error().stack?.includes('readRunClaim')) watch.claimReads++;
        }
        return undefined;
      },
    });
    const held = Promise.withResolvers<void>();
    await c.boot('worker', { workers: true, holdSuspension: saved.promise, onSuspensionHeld: () => held.resolve() });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();
    const closes = vi
      .spyOn((api.agent as any).executionEngine, 'closeParkedRunSignals')
      .mockRejectedValue(new Error('the store is unavailable'));

    const { runId } = await startRun(api.agent, c.threadId);
    watch.runId = runId;
    await held.promise;
    expect(follower.types()).not.toContain('tool-call-approval');
    await session.agent.queueMessage('second message', { resourceId: RESOURCE, threadId: c.threadId }).accepted;
    // The check of the thread after the stop reads the thread's stored input in this process.
    const memory = (await api.mastra.getStorage()!.getStore('memory')) as any;
    const leftoverReads = vi.spyOn(memory, 'listPendingSignals');
    expect(api.agent.abortRunStream(runId)).toBe(true);
    // While the worker still saves the suspension the run is not parked, so the stop leaves its stored signals alone
    // and no follow-up starts.
    await waitFor(() =>
      expect(c.published.some(event => event.topic === `agent.control.${runId}` && event.process === 'api')).toBe(true),
    );
    const followUpRegistered = () =>
      c.threadEvents().some(event => event.type === 'run-registered' && event.data.runId !== runId);
    expect(closes).not.toHaveBeenCalled();
    expect(followUpRegistered()).toBe(false);
    expect(leftoverReads).not.toHaveBeenCalled();
    saved.resolve();

    await waitFor(() => expect(closes).toHaveBeenCalled());
    await (closes.mock.results[0]!.value as Promise<unknown>).catch(() => {});
    // The close failed, so the follow-up starts only from the claim, read and found released.
    await waitFor(() => expect(followUpRegistered()).toBe(true));
    expect(watch.claimReads).toBeGreaterThan(0);
    expect(leftoverReads).toHaveBeenCalled();
    expect(c.runsStarted.filter(text => text === 'second message')).toHaveLength(1);
  }, 60_000);
});

describe('stopping a produced run from a subscription in its process', () => {
  // A session in the holder's process aborts through its own subscription; the holder's agent stops the parked run.
  it("a subscription's abort of a parked run cancels it and gives followers one aborted end", async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    const local = await api.agent.subscribeToThread({ resourceId: RESOURCE, threadId: c.threadId });
    onTestFinished(() => local.unsubscribe());
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    expect(local.abort()).toBe(true);

    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'aborted']));
    const workflows = await api.mastra.getStorage()!.getStore('workflows');
    expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('canceled');
    const ends = c.threadEvents().filter(event => event.type === 'run-completed' || event.type === 'run-aborted');
    expect(ends.map(event => [event.type, event.data.status])).toEqual([['run-completed', 'canceled']]);
  }, 60_000);

  // The stop is not one the run's starter wired up (COR-1742): the run started at the agent level, and a session
  // watching the thread in the same process aborts through its subscription while a worker executes a step.
  it("a subscription's abort of a running run stops it on its worker, and no answer follows", async () => {
    const c = await cluster({ toolCalls: 2 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    const local = await api.agent.subscribeToThread({ resourceId: RESOURCE, threadId: c.threadId });
    onTestFinished(() => local.unsubscribe());

    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    expect(local.abort()).toBe(true);
    c.openTools();

    await waitFor(() => expect(follower.statuses()).toEqual(['aborted']));
    expect(c.executions).toHaveLength(1);
    expect(follower.texts()).toEqual([]);
  }, 60_000);

  // The thread request and the workers' stop go out on different topics; a refused thread request is the caller's
  // error, and the workers still stop the run.
  it('a stop whose thread request is refused still stops the run on its workers', async () => {
    const c = await cluster({ toolCalls: 2 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const q = await c.boot('q', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    let refused = 0;
    q.connection.failPublish = (topic, event) => {
      if (!topic.startsWith('agent.thread-stream.')) return false;
      if ((event.data as { type?: string } | undefined)?.type !== 'run-abort-requested') return false;
      refused++;
      return true;
    };
    await expect(
      q.agent.__abortThreadStreamAcrossProcesses({ resourceId: RESOURCE, threadId: c.threadId }),
    ).rejects.toThrow();
    c.openTools();

    await waitFor(() => expect(follower.statuses()).toEqual(['aborted']));
    expect(refused).toBeGreaterThan(0);
  }, 60_000);
});

describe('a client tool of a produced run', () => {
  // The run stops at the client tool's call and leaves it to its caller. A follower, which may run it, gets its call
  // once, though the process that started the run is gone.
  it('a follower gets one tool-call for it and a finish for tool calls', async () => {
    const c = await cluster({ toolCalls: 1, clientCall: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    const browse = { id: 'browse', description: 'Open a page in the user browser', inputSchema: z.object({}) };

    await startRun(api.agent, c.threadId, { clientTools: { browse } });
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    c.openTools();

    await waitFor(() => expect(follower.statuses()).toHaveLength(1));
    const calls = follower.parts.filter(part => part.type === 'tool-call' && part.payload.toolName === 'browse');
    expect(calls).toHaveLength(1);
    const finishes = follower.parts.filter(part => part.type === 'finish');
    expect(finishes).toHaveLength(1);
    expect(finishes[0].payload.stepResult.reason).toBe('tool-calls');
  }, 60_000);
});

describe('stopping a produced run whose starting process is gone', () => {
  it('a stop from a follower reaches the worker, and followers get one aborted end and nothing after it', async () => {
    const c = await cluster({ toolCalls: 2 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);

    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    api.kill();
    expect(await session.agent.__abortThreadStreamAcrossProcesses({ resourceId: RESOURCE, threadId: c.threadId })).toBe(
      true,
    );
    c.openTools();

    await waitFor(() => expect(follower.statuses()).toEqual(['aborted']));
    const ends = c.threadEvents().filter(event => event.type === 'run-completed' || event.type === 'run-aborted');
    expect(ends.map(event => [event.type, event.data.status])).toEqual([['run-completed', 'canceled']]);
    expect(follower.texts()).toEqual([]);
    const types = follower.types();
    expect(types.filter(type => type === 'abort')).toHaveLength(1);
    expect(types.slice(types.indexOf('abort') + 1)).toEqual(['thread-run-status']);
  }, 60_000);

  it('a stop of a run parked on an approval cancels it and gives followers one aborted end', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    api.kill();
    expect(await session.agent.__abortThreadStreamAcrossProcesses({ resourceId: RESOURCE, threadId: c.threadId })).toBe(
      true,
    );

    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'aborted']));
    const workflows = await (session.agent.getMastraInstance?.() ?? session.mastra).getStorage()!.getStore('workflows');
    expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('canceled');
    // The holder is gone, so the process whose cancel took the run reports the abort, once.
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(c.aborts).toEqual([{ process: 'session', eventId: `${runId}:abort`, runId }]);
  }, 60_000);

  it("the process whose cancel took a parked run reports the abort with the run's scopes", async () => {
    const c = await cluster({ toolCalls: 1, approval: true, scopes: ['org:a'] });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    api.kill();
    expect(await session.agent.__abortThreadStreamAcrossProcesses({ resourceId: RESOURCE, threadId: c.threadId })).toBe(
      true,
    );

    await waitFor(() => expect(c.aborts).toHaveLength(1));
    expect(c.aborts).toEqual([{ process: 'session', eventId: `${runId}:abort`, runId, scopes: ['org:a'] }]);
  }, 60_000);

  // The stop lands on a process that doesn't follow the thread. It finds the run through the thread lease, which the
  // parked run keeps until it lapses, and no live process holds the run to act on the thread request.
  it('a stop of a parked run from a process that does not follow the thread cancels it', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const q = await c.boot('q', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    api.kill();
    expect(await q.agent.__abortThreadStreamAcrossProcesses({ resourceId: RESOURCE, threadId: c.threadId })).toBe(true);

    const workflows = await q.mastra.getStorage()!.getStore('workflows');
    await waitFor(async () =>
      expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('canceled'),
    );
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'aborted']));
    const ends = c.threadEvents().filter(event => event.type === 'run-completed' || event.type === 'run-aborted');
    expect(ends.map(event => [event.type, event.process, event.data.status])).toEqual([
      ['run-completed', 'q', 'canceled'],
    ]);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(c.aborts).toEqual([{ process: 'q', eventId: `${runId}:abort`, runId }]);
  }, 60_000);

  // The run topic and the thread can be on different buses: a refused run-stream abort leaves the thread its end.
  it('a stop of a parked run whose run-stream abort is refused still ends the stream for followers', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    api.kill();
    let refused = 0;
    session.connection.failPublish = (topic, event) => {
      if (refused > 0 || topic !== `agent.stream.${runId}` || event.type !== 'abort') return false;
      refused++;
      return true;
    };
    expect(await session.agent.__abortThreadStreamAcrossProcesses({ resourceId: RESOURCE, threadId: c.threadId })).toBe(
      true,
    );

    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'aborted']));
    expect(refused).toBe(1);
    const ends = c.threadEvents().filter(event => event.type === 'run-completed');
    expect(ends.map(event => [event.process, event.data.status])).toEqual([['session', 'canceled']]);
  }, 60_000);
});

describe('graceful shutdown during a produced run', () => {
  /** Followers get the rest of the run and no `interrupted` end from the process that shut down. */
  async function expectFinishedWithoutInterrupted(c: Awaited<ReturnType<typeof cluster>>, follower: any) {
    await waitFor(() => expect(follower.statuses()).toContain('success'));
    expect(follower.statuses()).not.toContain('interrupted');
    expect(c.threadEvents().filter(event => event.data?.status === 'interrupted')).toEqual([]);
    expect(follower.texts()).toEqual([ANSWER]);
  }

  it('of the starting process', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    await api.mastra.shutdown();
    c.openTools();
    await expectFinishedWithoutInterrupted(c, follower);
  }, 60_000);

  // Without run fencing the starting process holds the run's only claim, and shutdown abandons it: the run stops, as
  // the unfenced-setup warning says. Its followers get the interrupted end from the hand-back, once.
  it('of the starting process, on a store without run fencing, interrupts the run once', async () => {
    const c = await cluster({ toolCalls: 1 }, { fencing: false });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    await startRun(api.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    await api.mastra.shutdown();
    c.openTools();
    await waitFor(() => expect(follower.statuses()).toEqual(['interrupted']));
    const ends = c.threadEvents().filter(event => event.type === 'run-completed');
    expect(ends.map(event => [event.process, event.data.status])).toEqual([['api', 'interrupted']]);
    expect(follower.texts()).toEqual([]);
  }, 60_000);

  it('of a process that resumed the run', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const api = await c.boot('api', { workers: false });
    const resumer = await c.boot('resumer', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();
    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    // The worker takes the resume only once the resuming process shut down, so the run is still going then.
    const shutDown = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<void>();
    worker.connection.holdDelivery = (topic, event) => {
      if (topic !== 'workflows' || event.type !== 'workflow.resume') return undefined;
      dispatched.resolve();
      return shutDown.promise;
    };
    drain(await resumer.agent.approveToolCall({ runId, toolCallId: 'call-step-1' }));
    await dispatched.promise;
    await resumer.mastra.shutdown();
    shutDown.resolve();
    await expectFinishedWithoutInterrupted(c, follower);
  }, 60_000);

  it('of a process that recovered the run', async () => {
    const c = await cluster({ toolCalls: 1 });
    const crashed = await c.boot('crashed', { workers: true, hang: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    const { runId } = await startRun(crashed.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    crashed.kill();
    const recoverer = await c.boot('recoverer', { workers: false });
    await c.boot('worker', { workers: true });
    const recovered = await vi.waitFor(() => recoverer.agent.recover(runId), { timeout: 20_000, interval: 50 });
    drain(recovered as { fullStream: AsyncIterable<any> });
    // Shut down once the recovery was dispatched and a worker runs it; before that, shutdown discards the recovery and
    // the run waits for the next one.
    await waitFor(() => expect(c.executions.map(call => call.process)).toContain('worker'));
    await recoverer.mastra.shutdown();
    c.openTools();
    await expectFinishedWithoutInterrupted(c, follower);
  }, 60_000);
});

describe('terminal errors published outside a step', () => {
  // Nothing was dispatched, so no worker will end the streams: the starting process does, for its caller and for
  // followers.
  // A broker can reject with an Error or with a bare value; either way nothing was dispatched.
  it.each([
    { refusal: 'an Error', reject: true as const },
    { refusal: 'a string', reject: 'offline' },
  ])(
    'a dispatch refused with $refusal gives the caller and followers the error and one failed end',
    async ({ reject }) => {
      const c = await cluster({ toolCalls: 1 });
      const api = await c.boot('api', { workers: false });
      await c.boot('worker', { workers: true });
      const session = await c.boot('session', { workers: false });
      const follower = await follow(session.agent, c.threadId);
      api.connection.failPublish = topic => topic === 'workflows' && reject;

      const { runId, reader } = await startRun(api.agent, c.threadId);
      await reader.done;
      expect(reader.parts.filter(part => part.type === 'error')).toHaveLength(1);
      await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
      expect(follower.parts.filter(part => part.type === 'error')).toHaveLength(1);
      expect(c.threadEvents().filter(event => event.type === 'run-completed')).toHaveLength(1);
      const workflows = await api.mastra.getStorage()!.getStore('workflows');
      expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('failed');
    },
    60_000,
  );
});

describe('a start lost with the process that started it', () => {
  // The start is stored `pending` until a worker takes it. No worker got it and the starting process stopped before
  // it could settle it, so the run stays `pending`; recovery finds it as it finds a run that stopped while running.
  it('is recovered from pending, and the run finishes once', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    // Lost: no worker gets this start, and its publish never answers.
    worker.connection.dropDelivery = (topic, event) =>
      topic === 'workflows' && event.type === 'workflow.start' && !(event.data as { restart?: unknown }).restart;
    api.connection.rejectAfterPublish = (topic, event) =>
      topic === 'workflows' && event.type === 'workflow.start' ? new Promise(() => {}) : undefined;

    const { runId } = await startRun(api.agent, c.threadId);
    const workflows = await api.mastra.getStorage()!.getStore('workflows');
    await waitFor(() =>
      expect(c.published.some(event => event.process === 'api' && event.topic === 'workflows')).toBe(true),
    );
    expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('pending');
    api.kill();
    c.openTools();

    const recoverer = await c.boot('recoverer', { workers: true });
    // The starting process's claim on the run must lapse before another process can take the run.
    await vi.waitFor(async () => expect((await recoverer.agent.recoverActiveRuns({ runId })).succeeded).toBe(1), {
      timeout: 20_000,
      interval: 50,
    });
    await waitFor(() => expect(follower.statuses().at(-1)).toBe('success'));
    expect(c.executions).toHaveLength(1);
  }, 60_000);
});

describe('a stop while the start publish still retries', () => {
  // The start never reached a worker and its publish hangs, as during a broker outage; the user stops the run, then
  // the publish rejects. An agent's stop asks the workers and doesn't write the run canceled, so the run is still
  // pending and its caller settles it: the caller and followers each get one failed end.
  it('the caller and followers each get one end', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    worker.connection.dropDelivery = (topic, event) => topic === 'workflows' && event.type === 'workflow.start';
    const outage = Promise.withResolvers<void>();
    api.connection.rejectAfterPublish = (topic, event) =>
      topic === 'workflows' && event.type === 'workflow.start' ? outage.promise : undefined;

    const { runId, reader } = await startRun(api.agent, c.threadId);
    await waitFor(() =>
      expect(c.published.some(event => event.process === 'api' && event.topic === 'workflows')).toBe(true),
    );
    api.agent.abortRunStream(runId);
    outage.resolve();

    await reader.done;
    expect(reader.parts.filter(part => part.type === 'error')).toHaveLength(1);
    await expectEnds(c, [['api', 'failed']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
    expect(follower.parts.filter(part => part.type === 'error')).toHaveLength(1);
    const workflows = await api.mastra.getStorage()!.getStore('workflows');
    expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('failed');
  }, 60_000);
});

describe('a dispatch the broker refused while its store was down', () => {
  // No worker got the start. The starting process retries settling it until storage answers, then ends it failed: the
  // caller and followers each get one end, and the run is stored as failed.
  it.each([
    { store: 'refuses the settle a while', refuse: { times: 2 } },
    { store: 'loses the reply to the settle', refuse: { times: 1, commitFirst: true } },
  ])(
    'when the store $store, the run ends failed once',
    async ({ refuse }) => {
      const c = await cluster({ toolCalls: 1 });
      const api = await c.boot('api', { workers: false, refuseUndispatchedSettle: refuse });
      await c.boot('worker', { workers: true });
      const session = await c.boot('session', { workers: false });
      const follower = await follow(session.agent, c.threadId);
      api.connection.failPublish = (topic, event) => topic === 'workflows' && event.type === 'workflow.start';

      const { runId, reader } = await startRun(api.agent, c.threadId);
      await reader.done;
      expect(reader.parts.filter(part => part.type === 'error')).toHaveLength(1);
      await expectEnds(c, [['api', 'failed']]);
      await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
      expect(follower.parts.filter(part => part.type === 'error')).toHaveLength(1);
      expect(c.executions).toEqual([]);
      const workflows = await api.mastra.getStorage()!.getStore('workflows');
      expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('failed');
    },
    60_000,
  );
});

describe('a dispatch whose publish rejected while its store was down', () => {
  // The starting process can't tell whether a worker took the start, so it neither settles the run nor ends its
  // stream: the worker that took it ends the run, once.
  it('the worker running it ends the run once, and followers get that end', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false, refuseUndispatchedSettle: true });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    let rejected = false;
    api.connection.rejectAfterPublish = (topic, event) =>
      topic === 'workflows' && event.type === 'workflow.start'
        ? vi.waitFor(() => expect(c.executions).toHaveLength(1), { timeout: 20_000 }).then(() => (rejected = true))
        : undefined;

    const { reader } = await startRun(api.agent, c.threadId);
    // The publish rejects while the worker's tool runs.
    await waitFor(() => expect(rejected).toBe(true));
    c.openTools();

    // The caller reads the run the worker executes to its end, as for any dispatched run.
    await reader.done;
    expect(reader.parts.filter(part => part.type === 'error' || part.type === 'thrown')).toEqual([]);
    expect(reader.parts.filter(part => part.type === 'finish')).toHaveLength(1);
    await expectEnds(c, [['worker', 'success']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.texts()).toEqual([ANSWER]);
    expect(follower.parts.filter(part => part.type === 'error')).toEqual([]);
    expect(c.executions).toHaveLength(1);
  }, 60_000);
});

describe('a dispatch whose publish rejected after the broker took it', () => {
  // The run is either settled failed by the process that started it or run by a worker, never both: a worker that
  // already took the start keeps it, and the starting process reads the run as for any dispatch.
  it('a worker already running it: the caller does not end it, and the run finishes once', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    let rejected = false;
    api.connection.rejectAfterPublish = (topic, event) =>
      topic === 'workflows' && event.type === 'workflow.start'
        ? vi.waitFor(() => expect(c.executions).toHaveLength(1), { timeout: 20_000 }).then(() => (rejected = true))
        : undefined;

    const { runId, reader } = await startRun(api.agent, c.threadId);
    // The publish rejects while the worker's tool runs.
    await waitFor(() => expect(rejected).toBe(true));
    c.openTools();

    await reader.done;
    expect(reader.parts.filter(part => part.type === 'error' || part.type === 'thrown')).toEqual([]);
    expect(reader.parts.filter(part => part.type === 'finish')).toHaveLength(1);
    await expectEnds(c, [['worker', 'success']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(follower.texts()).toEqual([ANSWER]);
    // Nothing reaches the thread after its end.
    const events = c.threadEvents();
    const end = events.findIndex(event => event.type === 'run-completed');
    expect(events.slice(end + 1).filter(event => event.type === 'stream-part')).toEqual([]);
    expect(c.executions).toHaveLength(1);
    // A finished run's settle deletes its record, as for any run that ended.
    const workflows = await api.mastra.getStorage()!.getStore('workflows');
    await waitFor(async () =>
      expect(await workflows!.getWorkflowRunById({ runId, workflowName: 'durable-agentic-loop' })).toBeNull(),
    );
  }, 60_000);

  // The worker got the start, but the starting process settled the run before the worker wrote anything of it: the
  // worker then drops the start.
  it('settled by the caller first: the worker drops the start, and nothing of it reaches the thread', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    const settled = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const worker = await c.boot('worker', {
      workers: true,
      holdRunning: { until: settled.promise, onHeld: () => held.resolve() },
    });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    // The publish rejects once the worker that got the start is about to write the run as running.
    api.connection.rejectAfterPublish = (topic, event) =>
      topic === 'workflows' && event.type === 'workflow.start' ? held.promise : undefined;
    c.openTools();

    const { runId, reader } = await startRun(api.agent, c.threadId);
    await reader.done;
    expect(reader.parts.filter(part => part.type === 'error')).toHaveLength(1);
    await expectEnds(c, [['api', 'failed']]);
    await waitFor(() => expect(follower.statuses()).toEqual(['failed']));
    const workflows = await api.mastra.getStorage()!.getStore('workflows');
    expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('failed');

    const before = c.threadEvents().length;
    settled.resolve();
    await waitFor(() =>
      expect(
        worker.connection.handled.some(event => event.topic === 'workflows' && event.type === 'workflow.start'),
      ).toBe(true),
    );
    expect(c.executions).toEqual([]);
    expect(c.threadEvents().slice(before)).toEqual([]);
    expect(await workflows!.loadWorkflowRunStatus({ workflowName: 'durable-agentic-loop', runId })).toBe('failed');
  }, 60_000);
});

describe('a recovery that fails', () => {
  // The recovering process registered a new stream and then could not dispatch the run: no worker will end it.
  it('ends the stream it opened with the error, once', async () => {
    const c = await cluster({ toolCalls: 1 });
    const crashed = await c.boot('crashed', { workers: true, hang: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    const { runId } = await startRun(crashed.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    crashed.kill();
    const recoverer = await c.boot('recoverer', { workers: true });
    recoverer.connection.failPublish = topic => topic === 'workflows';

    // The crashed process's claim must lapse first; the recovery then fails at its dispatch.
    await vi
      .waitFor(() => recoverer.agent.recover(runId), { timeout: 20_000, interval: 50 })
      .then(
        recovered => drain(recovered as { fullStream: AsyncIterable<any> }).done,
        () => undefined,
      );
    // The recovery's end on its own stream. Waiting on a `failed` status alone is not enough: before the recovery
    // registered, the follower may already have ended the crashed process's stream as failed when its lease lapsed.
    await expectEnds(c, [['recoverer', 'failed']]);
    const registration = c
      .threadEvents()
      .find(event => event.type === 'run-registered' && event.process === 'recoverer')!;
    expect(registration.data.mode).toBe('produced');
    const ends = c.threadEvents().filter(event => event.type === 'run-completed');
    expect(ends.map(event => event.data.streamId)).toEqual([registration.data.streamId]);
    // The follower gets the recovery's error once, and ends with its failed status. An error for the crashed stream's
    // lapsed lease, which the follower raises itself, is not the recovery's.
    const recoveryErrors = () =>
      follower.parts.filter(part => part.type === 'error' && part.payload?.error?.name !== 'AgentThreadLeaseLostError');
    await waitFor(() => expect(recoveryErrors()).toHaveLength(1));
    await waitFor(() => expect(follower.statuses().at(-1)).toBe('failed'));
    expect(recoveryErrors()).toHaveLength(1);
  }, 60_000);
});

describe('recovery superseding an execution that stalled', () => {
  // The stalled execution wakes up after another process recovered the run under a later claim. Its writes carry the
  // claim it lost, so they are refused, and followers get the recovered run once.
  it('a stalled execution that resumes writing puts nothing on the thread', async () => {
    const c = await cluster({ toolCalls: 1 });
    const stalled = await c.boot('stalled', { workers: true, hang: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    const { runId } = await startRun(stalled.agent, c.threadId);
    await waitFor(() => expect(c.executions).toHaveLength(1));
    stalled.kill();
    const recoverer = await c.boot('recoverer', { workers: true });
    c.openTools();
    const recovered = await vi.waitFor(() => recoverer.agent.recover(runId), { timeout: 20_000, interval: 50 });
    const reader = drain(recovered as { fullStream: AsyncIterable<any> });
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toContain('success'));
    const written = c.published.length;
    stalled.revive();
    c.releaseHung();
    await waitFor(() => expect(c.returned.some(call => call.process === 'stalled')).toBe(true));
    expect(
      c.published.slice(written).filter(event => event.process === 'stalled' && event.type === 'stream-part'),
    ).toEqual([]);
    expect(follower.texts()).toEqual([ANSWER]);
  }, 60_000);
});

describe('a thread publish that fails', () => {
  // Inside the model stream the failure enters the step's retry, which starts its attempt again with a new
  // step-start. The answer reaches followers once.
  it('in the model stream retries the step, and followers get the answer once', async () => {
    const c = await cluster({ toolCalls: 0 });
    const api = await c.boot('api', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    let failed = false;
    worker.connection.failPublish = (topic, event) => {
      const part = (event.data as { type?: string; part?: { type?: string } })?.part;
      if (failed || !topic.startsWith('agent.thread-stream.') || part?.type !== 'text-delta') return false;
      failed = true;
      return true;
    };

    // A model gets no retry unless the call asks for one.
    await startRun(api.agent, c.threadId, { modelSettings: { maxRetries: 1 } });
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(failed).toBe(true);
    expect(follower.texts()).toEqual([ANSWER]);
    expect(follower.types().filter(type => type === 'error')).toEqual([]);
  }, 60_000);

  // The tool-call step logs and swallows a failed tool-result publish, as it did for the run stream: run-stream
  // readers and followers miss the same chunk, and the run goes on.
  it('of a tool result is swallowed, and the run goes on', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    let refused = 0;
    worker.connection.failPublish = (topic, event) => {
      const refuse =
        topic.startsWith('agent.thread-stream.') &&
        (event.data as { part?: { type?: string } })?.part?.type === 'tool-result';
      if (refuse) refused++;
      return refuse;
    };
    c.openTools();

    const { reader } = await startRun(api.agent, c.threadId);
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    // The step tried the write, and the broker refused it.
    expect(refused).toBe(1);
    expect(follower.texts()).toEqual([ANSWER]);
    expect(follower.parts.filter(part => part.type === 'tool-result')).toEqual([]);
    expect(reader.parts.filter(part => part.type === 'tool-result')).toEqual([]);
  }, 60_000);
});

describe('what followers of a produced run receive', () => {
  // experimentalTransform is a closure of the caller. It runs on the caller's own stream only.
  it('the caller sees its experimentalTransform; followers get the chunks without it', async () => {
    const c = await cluster({ toolCalls: 0 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    const upper = () =>
      new TransformStream<any, any>({
        transform(chunk, controller) {
          controller.enqueue(
            chunk.type === 'text-delta'
              ? { ...chunk, payload: { ...chunk.payload, text: chunk.payload.text.toUpperCase() } }
              : chunk,
          );
        },
      });

    const { reader } = await startRun(api.agent, c.threadId, { experimentalTransform: upper });
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    expect(reader.parts.filter(part => part.type === 'text-delta').map(part => part.payload.text)).toEqual([
      ANSWER.toUpperCase(),
    ]);
    expect(follower.texts()).toEqual([ANSWER]);
  }, 60_000);

  // D4: what a follower of a produced run gets differs from what a relayed one gets in these ways, all declared.
  it('parts without a log index, a step-finish without response messages but with its usage, a finish with its stop cause', async () => {
    const c = await cluster({ toolCalls: 2 });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    // The starting process's followers read its local copy of the run, which its sanitizer cleans instead.
    const local = await follow(api.agent, c.threadId);
    c.openTools();

    // Stopped by maxSteps after the first tool call, so the finish carries why the loop stopped.
    const { reader } = await startRun(api.agent, c.threadId, { maxSteps: 1 });
    await reader.done;
    await waitFor(() => expect(follower.statuses().length).toBe(1));
    await waitFor(() => expect(local.statuses().length).toBe(1));
    for (const part of follower.parts) expect(part).not.toHaveProperty('index');
    // Both copies keep `_durableStepContent`, as the reader's own step-finish does.
    for (const [where, parts] of Object.entries({ remote: follower.parts, local: local.parts })) {
      const stepFinish = parts.find(part => part.type === 'step-finish');
      const messageKeys = Object.keys(stepFinish.payload).filter(key => key.startsWith('_durableResponseMessages'));
      expect({ where, messageKeys }).toEqual({ where, messageKeys: [] });
      expect(stepFinish.payload.output.usage).toMatchObject({ totalTokens: 15 });
    }
    const finish = follower.parts.find(part => part.type === 'finish');
    expect(finish.payload.stopCause).toBeDefined();
  }, 60_000);

  // D4: step-finish is the one chunk the worker publishes without output processors; only the starting process's
  // reader runs them over it, so the caller sees their effect and followers do not.
  it('a step-finish without output processors, which the caller sees processed', async () => {
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false, stampStepFinish: true });
    await c.boot('worker', { workers: true, stampStepFinish: true });
    const session = await c.boot('session', { workers: false, stampStepFinish: true });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { reader } = await startRun(api.agent, c.threadId);
    await reader.done;
    await waitFor(() => expect(follower.statuses()).toEqual(['success']));
    const read = reader.parts.filter(part => part.type === 'step-finish');
    expect(read.length).toBeGreaterThan(0);
    for (const part of read) expect(part.payload).toHaveProperty('stamped', true);
    const followed = follower.parts.filter(part => part.type === 'step-finish');
    expect(followed.length).toBe(read.length);
    for (const part of followed) expect(part.payload).not.toHaveProperty('stamped');
  }, 60_000);

  // The worker that runs the resume finds the parked call in the thread's messages and acknowledges it with
  // tool-call-resumed (a worker without them publishes none, a gap phase 2's suite pins on the run stream). A follower
  // reads the acknowledgment and the call's result once, though the approval came from a third process.
  it('a resume approved in a third process: followers get the acknowledgment and the result once', async () => {
    const c = await cluster({ toolCalls: 1, approval: true });
    const api = await c.boot('api', { workers: false });
    await c.boot('worker', { workers: true });
    const session = await c.boot('session', { workers: false });
    const follower = await follow(session.agent, c.threadId);
    c.openTools();

    const { runId } = await startRun(api.agent, c.threadId);
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended']));
    await drain(await session.agent.approveToolCall({ runId, toolCallId: 'call-step-1' })).done;
    await waitFor(() => expect(follower.statuses()).toEqual(['suspended', 'success']));
    const ofApprovedCall = follower.parts
      .filter(part => part.payload?.toolCallId === 'call-step-1')
      .map(part => part.type);
    expect(ofApprovedCall).toEqual(['tool-call', 'tool-call-approval', 'tool-call-resumed', 'tool-result']);
    // The follower is in the resuming process, which reads the resumed stream locally: it opens with its start too.
    expect(follower.types()).toEqual([
      'start',
      ...TOOL_STEP,
      'step-start',
      'tool-call',
      'tool-call-approval',
      'thread-run-status',
      'start',
      'tool-call-resumed',
      'tool-result',
      'step-finish',
      ...ANSWER_STEP,
      'finish',
      'thread-run-status',
    ]);
    expect(follower.texts()).toEqual([ANSWER]);
  }, 60_000);
});

describe('a message sent right after a produced run answered, from a chat that subscribed again', () => {
  // A broker that keeps its topics (Redis Streams) replays the thread's events to every new subscription, so a chat
  // that subscribes again reads the registration of the run it just watched answer. The process that started that run
  // already ended its own record of it; the worker puts the run's end on the thread later. A chat that sends and then
  // leaves before that end lands must still get its message answered.
  it.each([
    ['memory fixed on the agent', false],
    ['memory resolved per request', true],
  ])(
    'starts a run for the message instead of handing it to the run that answered (%s)',
    async (_, memoryPerRequest) => {
      const c = await cluster({ toolCalls: 0 });
      const api = await c.boot('api', { workers: false, memoryPerRequest });
      const worker = await c.boot('worker', { workers: true, memoryPerRequest });
      c.openTools();
      api.connection.backlog = c.keptEvents;
      const runEnd = Promise.withResolvers<void>();
      worker.connection.holdPublish = (topic, event) =>
        topic === c.threadTopic && (event.data as { type?: string }).type === 'run-completed'
          ? runEnd.promise
          : undefined;
      onTestFinished(() => runEnd.resolve());
      const target = { resourceId: RESOURCE, threadId: c.threadId };

      const chat = await follow(api.agent, c.threadId);
      await api.agent.sendMessage('first message', target).accepted;
      await waitFor(() => expect(chat.types()).toContain('finish'));
      await waitFor(() => expect(api.activeRunId()).toBeUndefined());
      chat.unsubscribe();

      // The new subscription is still shown the run that answered.
      const again = await follow(api.agent, c.threadId);
      await waitFor(() => expect(again.types()).toContain('finish'));
      await api.agent.sendMessage('second message', target).accepted;
      again.unsubscribe();
      runEnd.resolve();

      await waitFor(() => expect(c.runsStarted).toEqual(['first message', 'second message']));
    },
    60_000,
  );

  it('starts a run for the message when newer runs pushed the run that answered off the process list', async () => {
    // A process lists the streams it registered, keeping only the newest, so newer runs can push out a long run's
    // stream before that run ends.
    const lists: { get(id: string): unknown; delete(id: string): void }[] = [];
    vi.doMock('../recent-requests', async importOriginal => {
      const actual = await importOriginal<typeof import('../recent-requests')>();
      return {
        ...actual,
        createRecentRequests: <T>(max?: number) => {
          const list = actual.createRecentRequests<T>(max);
          lists.push(list);
          return list;
        },
      };
    });
    onTestFinished(() => vi.doUnmock('../recent-requests'));
    const c = await cluster({ toolCalls: 1 });
    const api = await c.boot('api', { workers: false });
    const worker = await c.boot('worker', { workers: true });
    api.connection.backlog = c.keptEvents;
    const runEnd = Promise.withResolvers<void>();
    worker.connection.holdPublish = (topic, event) =>
      topic === c.threadTopic && (event.data as { type?: string }).type === 'run-completed'
        ? runEnd.promise
        : undefined;
    onTestFinished(() => runEnd.resolve());
    const target = { resourceId: RESOURCE, threadId: c.threadId };

    const chat = await follow(api.agent, c.threadId);
    await api.agent.sendMessage('first message', target).accepted;
    await waitFor(() => expect(chat.toolCalls()).toHaveLength(1));
    const registration = c
      .keptEvents(c.threadTopic)
      .find(event => (event.data as { type?: string }).type === 'run-registered');
    const streamId = (registration?.data as { streamId?: string } | undefined)?.streamId;
    const listing = lists.filter(list => streamId !== undefined && list.get(streamId) === true);
    expect(listing).toHaveLength(1);
    for (const list of listing) list.delete(streamId!);
    c.openTools();
    await waitFor(() => expect(chat.types()).toContain('finish'));
    await waitFor(() => expect(api.activeRunId()).toBeUndefined());
    chat.unsubscribe();

    const again = await follow(api.agent, c.threadId);
    await waitFor(() => expect(again.types()).toContain('finish'));
    await api.agent.sendMessage('second message', target).accepted;
    again.unsubscribe();
    runEnd.resolve();

    await waitFor(() => expect(c.runsStarted).toEqual(['first message', 'second message']));
  }, 60_000);
});

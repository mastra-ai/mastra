/**
 * One server of a deployment sharing Postgres and Redis, for the `thread-*.test.ts` files. Every server
 * registers the same durable agents `support` and `billing` (ENGINE: `default-off`, `default-auto` or `evented`) on
 * one thread, and `plain`, which is not durable. Commands go to `support` unless `stream`, `subscribe` or `history`
 * names another `agent`; with `noResource`, those three name the thread by its id alone.
 *
 * The test drives it with newline-delimited JSON commands on stdin and reads newline-delimited JSON events on stdout
 * (`{ "type": ..., "at": <epoch ms>, ... }`):
 *   {"cmd":"stream","text":...,"agent"?}  -> started {runId}, done {reply, types, error?}
 *   {"cmd":"read","text":...}             -> started {runId}, done {reply, types, error?}  (a turn with `readOnly` memory)
 *   {"cmd":"park","text":"pay: ..."}       -> parked {runId}            (the run waits on the `pay` approval)
 *   {"cmd":"approve","runId":...}          -> approved {reply, error?}  (`decline` declines it)
 *   {"cmd":"park","text":"book: ..."}      -> parked {runId}            (the run waits for the `city` tool's answer)
 *   {"cmd":"answer","runId","city"}        -> answered {reply, types, error?}  (resumes `city`; `autoResume` overrides)
 *   {"cmd":"shutdown"}                     -> the server shuts down as a deploy stops it, then exits
 *   {"cmd":"signal","text":...}            -> signal {text, accepted, error?}  (once any message it saves is saved)
 *   {"cmd":"transient","text":...}         -> transient {accepted, error?}  (a signal that is never stored)
 *   {"cmd":"queue","text":...}             -> queued {id, accepted, error?}
 *   {"cmd":"cancel","ids":[...]}           -> cancelled {ids, error?}
 *   {"cmd":"abort","resourceId","threadId"} -> abort {aborted, error?}  (the method the abort route calls)
 *                                             (or with `via`: `abortThreadStream`, or the `subscription` it opened)
 *   {"cmd":"recover-active"}               -> recovered-active {runs}   (what a boot with automatic recovery runs)
 *   {"cmd":"recover","runId":...}          -> recovered {reply, types, error?}
 *   {"cmd":"subscribe"}                    -> sub {part, runId, ...} per part a thread subscriber reads
 *   {"cmd":"history"}                      -> history {activeRunId}     (what a client opening the thread is shown)
 * and reports model-open/model-close {who, ...}, pay-executed, lookup-executed, unsubscribed {topic} (once the server
 * stopped reading a topic, as its workers do when it shuts down), thread-lease {method} (any PubSub lease call on the
 * thread's key), and admission-refused (each time the store answers this process that another run holds the thread;
 * the test uses it only to know a turn reached the gate). It exits when stdin closes.
 *
 * The model is scripted by the turn's own user message; a model call for `who` is held open while `hold-<who>` exists
 * in DIR, until `release-<who>` exists or the call is aborted. Files are used because on evented any server's
 * workers may run a step. With PORT, the server also serves the Mastra HTTP API. With HOLDER_READ_DELAY_MS, its reads
 * of the thread's signal run answer that much later, as from a slow store; with FAIL_HOLDER_READ they fail; with
 * REPORT_HOLDER_READS each is reported as holder-read. With
 * HOLD_SIGNAL_INSERT, storing a signal for a run is reported as signal-insert-held and waits for `release-insert`. With
 * FAIL_REPLY_SAVE, saving a `noted` reply fails, which fails its turn; with FAIL_LOOKUP_RESULT, processing a `lookup` result fails, which fails the iteration that called it; with FAIL_ROOT_FINISH, the broker
 * refuses every root run outcome on `workflows-finish` (reported as finish-refused). With NOT_ADMITTED, the memory
 * store does not admit runs, so the agent takes the thread lease. With EXIT_BEFORE_ADMIT_PAST, the server exits as a
 * turn admits itself past a retired run (reported as exiting-before-admit-past). A turn admitted past a retired run is
 * reported as admitted-past {holder}. With RECOVERY_AUTO, an evented server sets `recovery.durableAgents: 'auto'` too.
 * With RECLAIM_IDLE_MS, the broker takes over a dead consumer's pending events after that idle time, checked every
 * 100 ms, and each event delivered again is reported as redelivered {topic, event, runId, attempt}, then
 * redelivery-settled {how} once its handler acks or nacks it. With ONLY_BILLING, `support` is not registered here. With
 * RECOVERY_CLAIM_ERROR, this server's first claim of a stopped run fails with that error code. With NO_LEASES, the
 * broker has no lease methods, as Google Cloud Pub/Sub. While `hold-admit-past` exists, a turn about to be admitted past
 * a retired run is reported as admitting-past and waits for `release-admit-past`. With FUNCTION_MEMORY, each agent's
 * memory is a function of the request context that throws unless the context names the `tenant` and that agent, as
 * every command and HTTP request to it does. With AUTO_RESUME, the agents' default options
 * set `autoResumeSuspendedTools`. With NEST_READONLY, the turn the `nest` tool starts has `readOnly` memory.
 * With HOLD_HOLDER_READ, while `hold-holder-read` exists, the first read of a run's claim after a turn was refused the
 * thread is reported as holder-read-held and waits for `release-holder-read`.
 * With WORKFLOWS_IN_MEMORY, only the agents' memory is in Postgres: Mastra gets no `storage`, so each server keeps its
 * own workflows in memory.
 * While `hold-admit` exists, the next turn that asks for the thread on a server with HOLD_ADMIT is reported as admitting
 * {runId} and waits for `release-admit`; `hold-claim` and `hold-close` hold the next claim and the next close of the
 * thread's signals on any server, reported as claim-held and close-held. A follow-up refused because its stored message
 * no longer waits is reported as input-gone {runId}. With HOLD_PREPARE, while `hold-prepare` exists, the next
 * turn whose input processor runs, after it got the thread, is reported as preparing and waits for `release-prepare`,
 * then fails. With LATE_PARK, the second time a run announces that it parked goes out only once `release-park-repeat`
 * exists (reported as park-repeat-held {runId}), and each listener that handled such an announcement is reported as
 * park-heard {runId}.
 */
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Agent } from '@mastra/core/agent';
import { PubSub } from '@mastra/core/events';
import type { EventCallback, SubscribeOptions } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { z } from 'zod';
import { RedisStreamsPubSub } from '../src/index.ts';

const env = process.env;
const engine = env.ENGINE as 'default-off' | 'default-auto' | 'evented';
const dir = env.DIR!;
const target = { resourceId: env.RESOURCE!, threadId: env.THREAD! };
const memory = { thread: env.THREAD!, resource: env.RESOURCE! };
const readOnlyMemory = { ...memory, options: { readOnly: true } };
/** The own context of a request to agent `id`, new for every call as a server makes one. */
const requestFields = (id: string) => ({ tenant: 'acme', agent: id });
const caller = (id = 'support') =>
  env.FUNCTION_MEMORY ? { requestContext: new RequestContext<unknown>(Object.entries(requestFields(id))) } : {};

const emit = (type: string, data: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ type, at: Date.now(), ...data })}\n`);
const file = (name: string) => join(dir, name);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** What the runtime decided for a signal, without a woken run's output stream. */
const decision = ({ action, runId, reason }: { action: string; runId?: string; reason?: string }) => ({
  action,
  runId,
  reason,
});
const errorOf = (error: unknown) => {
  const { id, message } = (error ?? {}) as { id?: string; message?: string };
  return { id, message };
};

type Prompt = Array<{ role: string; content: unknown }>;
const textOf = (content: unknown) =>
  typeof content === 'string' ? content : (content as Array<{ text?: string }>).map(part => part.text ?? '').join('');

/** The turn a model call belongs to, from the last user message the test wrote (signals carry no prefix). */
type Turn = {
  who: string;
  reply?: string;
  tool?: string;
  input?: Record<string, unknown>;
  callId?: string;
  lookups: number;
  signal: boolean;
  transient: boolean;
  arthur: boolean;
  /** The prompt carries the `first` turn's stored reply. */
  noted: boolean;
  /** The assistant replies the prompt carries, in order. */
  replies: string[];
  /** The user messages the prompt carries, in order. */
  asked: string[];
};
function turnOf(prompt: Prompt): Turn {
  const all = JSON.stringify(prompt);
  const said = (text: string) => all.includes(text);
  const answered = (tool: string) =>
    prompt.some(m => m.role === 'tool' && JSON.stringify(m.content).includes(`"toolName":"${tool}"`));
  const called = (tool: string) => said(`"toolName":"${tool}"`);
  const own = prompt
    .filter(m => m.role === 'user')
    .map(m => textOf(m.content))
    .reverse()
    .find(text => /^(multi|name|ask|direct|pay|queued|look|nest|inner|live|book|answer):/.test(text));
  const flags = {
    /** How many of the `multi` turn's lookups the prompt carries. */
    lookups: new Set(all.match(/call-lookup-m\d/g) ?? []).size,
    signal: said('SIGNAL_T'),
    transient: said('TRANSIENT_S'),
    arthur: said('my name is Arthur'),
    noted: prompt.some(m => m.role === 'assistant' && textOf(m.content).includes('noted')),
    replies: prompt.filter(m => m.role === 'assistant').map(m => textOf(m.content)),
    asked: prompt.filter(m => m.role === 'user').map(m => textOf(m.content)),
  };
  switch (own?.split(':')[0]) {
    case 'multi':
      // Three model calls, M0 to M2, each but the last calling `lookup`.
      if (flags.lookups >= 2) return { who: `M${flags.lookups}`, reply: 'multi done', ...flags };
      return { who: `M${flags.lookups}`, tool: 'lookup', callId: `call-lookup-m${flags.lookups}`, ...flags };
    case 'name':
      return { who: 'first', reply: 'noted', ...flags };
    case 'ask':
      return { who: 'second', reply: `name-known:${flags.arthur}`, ...flags };
    case 'direct':
      return { who: 'B', reply: `B aPaid=${said('A paid')}`, ...flags };
    case 'queued':
      return { who: 'Q', reply: 'queued answered', ...flags };
    case 'look':
      // Looks the invoice up once it was handed the message.
      return flags.signal && !called('lookup')
        ? { who: 'L', tool: 'lookup', ...flags }
        : { who: 'L', reply: 'looked', ...flags };
    case 'nest':
      return called('nest') ? { who: 'N', reply: 'nest done', ...flags } : { who: 'N', tool: 'nest', ...flags };
    case 'inner':
      return { who: 'inner', reply: 'inner answered', ...flags };
    case 'pay':
      if (own!.startsWith('pay:signal') && !called('lookup')) return { who: 'A-first', tool: 'lookup', ...flags };
      if (!called('pay')) return { who: 'A-ask', tool: 'pay', ...flags };
      if (answered('pay')) return { who: 'A-resumed', reply: 'A paid', ...flags };
      break;
    case 'live':
      return { who: 'live', reply: 'one two', ...flags };
    case 'book':
      return called('city') ? { who: 'C', reply: 'booked', ...flags } : { who: 'C-ask', tool: 'city', ...flags };
    case 'answer':
      if (answered('city')) return { who: 'answer', reply: 'booked', ...flags };
      // With auto-resume on, the prompt names the question still open; the model calls its tool again with the answer.
      if (!said('Analyse the suspended tools')) return { who: 'answer', reply: 'no question', ...flags };
      return {
        who: 'answer',
        tool: 'city',
        input: { suspendedToolCallId: 'call-city', resumeData: { city: 'Paris' } },
        ...flags,
      };
  }
  return { who: 'other', reply: 'other', ...flags };
}

const chunks = (parts: unknown[]) =>
  new ReadableStream({
    start(controller) {
      for (const part of [{ type: 'stream-start', warnings: [] }, ...parts]) controller.enqueue(part);
      controller.close();
    },
  });
const finish = (finishReason: string) => ({
  type: 'finish',
  finishReason,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
});

const model = {
  specificationVersion: 'v2',
  provider: 'test',
  modelId: 'thread-admission',
  supportedUrls: {},
  async doGenerate() {
    throw new Error('stream only');
  },
  async doStream({ prompt, abortSignal }: { prompt: Prompt; abortSignal?: AbortSignal }) {
    const turn = turnOf(prompt);
    // The hold is taken before the call is reported open, so a test that holds `who` again once it saw the call open
    // holds the next call, not this one.
    const held = existsSync(file(`hold-${turn.who}`));
    if (held) rmSync(file(`hold-${turn.who}`), { force: true });
    emit('model-open', { ...turn, tool: undefined, reply: undefined });
    if (turn.who === 'N' && turn.reply) await nestReported;
    if (held) {
      while (!existsSync(file(`release-${turn.who}`)) && !abortSignal?.aborted) await sleep(20);
    }
    emit('model-close', { who: turn.who, aborted: !!abortSignal?.aborted });
    if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('aborted');
    if (turn.tool) {
      return {
        stream: chunks([
          {
            type: 'tool-call',
            toolCallId: turn.callId ?? `call-${turn.tool}${turn.input ? '-again' : ''}`,
            toolName: turn.tool,
            input: JSON.stringify(turn.input ?? {}),
          },
          finish('tool-calls'),
        ]),
      };
    }
    if (turn.who === 'live') {
      // Says its first word, then the rest once `release-live` exists.
      return {
        stream: new ReadableStream({
          async start(controller) {
            for (const part of [
              { type: 'stream-start', warnings: [] },
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: 'one' },
            ])
              controller.enqueue(part);
            while (!existsSync(file('release-live')) && !abortSignal?.aborted) await sleep(20);
            for (const part of [
              { type: 'text-delta', id: 't', delta: ' two' },
              { type: 'text-end', id: 't' },
              finish('stop'),
            ])
              controller.enqueue(part);
            controller.close();
          },
        }),
      };
    }
    return {
      stream: chunks([
        { type: 'text-start', id: 't' },
        { type: 'text-delta', id: 't', delta: turn.reply },
        { type: 'text-end', id: 't' },
        finish('stop'),
      ]),
    };
  },
};

const pay = createTool({
  id: 'pay',
  description: 'Pays the invoice.',
  inputSchema: z.object({}),
  requireApproval: true,
  execute: async () => {
    emit('pay-executed');
    return { paid: true };
  },
});
const lookup = createTool({
  id: 'lookup',
  description: 'Looks the invoice up.',
  inputSchema: z.object({}),
  execute: async () => {
    emit('lookup-executed');
    return { found: true };
  },
});
/** Asks the user for a city: suspends until it is resumed with one. */
const city = createTool({
  id: 'city',
  description: 'Books a table in a city.',
  inputSchema: z.object({}),
  suspendSchema: z.object({ question: z.string() }),
  resumeSchema: z.object({ city: z.string() }),
  execute: async (_input, context) => {
    const answer = context?.agent?.resumeData?.city;
    if (!answer) return context?.agent?.suspend({ question: 'Which city?' }) as never;
    emit('city-executed', { city: answer });
    return { booked: answer };
  },
});

// Starts a turn of this agent on the thread from inside the run that holds it, and reports what that turn got. With
// NEST_START `timer` or `detached` the tool starts it from a timer or a promise it doesn't await; the holder's next
// model call waits for the report, so the holder still holds the thread meanwhile.
let nestReported: Promise<void> = Promise.resolve();
const nest = createTool({
  id: 'nest',
  description: 'Starts another turn on this thread.',
  inputSchema: z.object({}),
  execute: async (_input, context) => {
    const attempt = async () => {
      const began = Date.now();
      const result = await Promise.race([
        (async () => {
          const out = await agent.stream('inner: from the tool', {
            ...options,
            ...(env.NEST_READONLY ? { memory: readOnlyMemory } : {}),
            requestContext: context.requestContext,
          });
          return { admitted: true, ...(await drain(out)) };
        })().catch(error => ({ name: (error as Error)?.name, ...errorOf(error) })),
        // A turn that waits for its own holder would never end: report it as still waiting.
        sleep(10_000).then(() => ({ waiting: true })),
      ]);
      emit('nested', { ...result, ms: Date.now() - began });
    };
    if (env.NEST_START === 'timer')
      nestReported = new Promise(resolve => setTimeout(() => void attempt().then(resolve)));
    else if (env.NEST_START === 'detached') nestReported = Promise.resolve().then(attempt);
    else await attempt();
    return { started: true };
  },
});

// Reports every lease call on this thread's key (`resourceId NUL threadId`). Other keys, such as run claims and
// `thread-claim:` session ownership, pass through unreported.
const isThreadLease = (key: string) =>
  !key.startsWith('thread-claim:') && key.includes(`${target.resourceId}\u0000${target.threadId}`);
class ReportingPubSub extends RedisStreamsPubSub {
  #report(method: string, key: string) {
    if (isThreadLease(key)) emit('thread-lease', { method });
  }
  #reporting = new WeakMap<EventCallback, EventCallback>();
  #reportRedeliveries(topic: string, cb: EventCallback): EventCallback {
    if (!env.RECLAIM_IDLE_MS) return cb;
    let reporting = this.#reporting.get(cb);
    if (!reporting) {
      reporting = (event, ack, nack, extend) => {
        const attempt = event.deliveryAttempt ?? 1;
        if (attempt < 2) return cb(event, ack, nack, extend);
        emit('redelivered', { topic, event: event.type, runId: event.runId, attempt });
        const settle = (how: string, done?: () => Promise<void>) =>
          done &&
          (async () => {
            await done();
            emit('redelivery-settled', { topic, event: event.type, runId: event.runId, how });
          });
        return cb(event, settle('ack', ack), settle('nack', nack), extend);
      };
      this.#reporting.set(cb, reporting);
    }
    return reporting;
  }
  override async subscribe(topic: string, cb: EventCallback, options?: SubscribeOptions) {
    if (env.LATE_PARK && !this.#reporting.has(cb)) {
      this.#reporting.set(cb, async (event, ...settle) => {
        await cb(event, ...settle);
        const { type, runId } = event.data ?? {};
        if (type === 'run-suspended') emit('park-heard', { runId });
      });
    }
    return super.subscribe(topic, this.#reporting.get(cb) ?? this.#reportRedeliveries(topic, cb), options);
  }
  override async unsubscribe(topic: string, cb: EventCallback) {
    await super.unsubscribe(topic, this.#reporting.get(cb) ?? cb);
    emit('unsubscribed', { topic });
  }
  // With FAIL_ROOT_FINISH, the broker refuses the outcome of a turn's root run on `workflows-finish`, every time and
  // marked as not worth redelivering, so the processor abandons the run's terminal delivery after its end was saved.
  override async publish(topic: string, event: any, options?: { localOnly?: boolean }) {
    if (
      env.FAIL_ROOT_FINISH &&
      topic === 'workflows-finish' &&
      event?.data?.workflowId === 'durable-agentic-loop' &&
      (event.type === 'workflow.end' || event.type === 'workflow.fail')
    ) {
      emit('finish-refused', { runId: event.runId, event: event.type });
      const error = new Error('broker refused the run outcome');
      Object.defineProperty(error, Symbol.for('mastra.evented.nonRedeliverable'), { value: true });
      throw error;
    }
    if (env.LATE_PARK && event?.data?.type === 'run-suspended') {
      const announced = (this.#parks.get(event.data.runId) ?? 0) + 1;
      this.#parks.set(event.data.runId, announced);
      if (announced === 2) {
        emit('park-repeat-held', { runId: event.data.runId });
        void (async () => {
          while (!existsSync(file('release-park-repeat'))) await sleep(20);
          await super.publish(topic, event, options);
        })();
        return;
      }
    }
    return super.publish(topic, event, options);
  }
  #parks = new Map<string, number>();
  override async acquireLease(key: string, owner: string, ttlMs: number) {
    this.#report('acquireLease', key);
    return super.acquireLease(key, owner, ttlMs);
  }
  override async getLeaseOwner(key: string) {
    this.#report('getLeaseOwner', key);
    return super.getLeaseOwner(key);
  }
  override async releaseLease(key: string, owner: string) {
    this.#report('releaseLease', key);
    return super.releaseLease(key, owner);
  }
  override async renewLease(key: string, owner: string, ttlMs: number) {
    this.#report('renewLease', key);
    return super.renewLease(key, owner, ttlMs);
  }
  override async transferLease(key: string, fromOwner: string, toOwner: string, ttlMs: number) {
    this.#report('transferLease', key);
    return super.transferLease(key, fromOwner, toOwner, ttlMs);
  }
}

/** Redis Streams without its lease methods: only what every pubsub has. */
class LeaselessPubSub extends PubSub {
  constructor(private readonly bus: RedisStreamsPubSub) {
    super();
  }
  override get supportedModes() {
    return this.bus.supportedModes;
  }
  override get redeliversUnacked() {
    return this.bus.redeliversUnacked;
  }
  publish(...args: Parameters<PubSub['publish']>) {
    return this.bus.publish(...args);
  }
  subscribe(...args: Parameters<PubSub['subscribe']>) {
    return this.bus.subscribe(...args);
  }
  unsubscribe(topic: string, cb: EventCallback) {
    return this.bus.unsubscribe(topic, cb);
  }
  flush() {
    return this.bus.flush();
  }
}

const storage = new PostgresStore({ id: 'thread-admission', connectionString: env.POSTGRES!, schemaName: env.SCHEMA! });
const memoryOf = (id: string) => {
  const own = new Memory({
    ...(env.WORKFLOWS_IN_MEMORY ? { storage } : {}),
    options: { lastMessages: 20, generateTitle: false },
  });
  if (!env.FUNCTION_MEMORY) return own;
  return ({ requestContext }: { requestContext: RequestContext }) => {
    if (requestContext.get('tenant') !== 'acme' || requestContext.get('agent') !== id) {
      throw new Error(`the memory of ${id} needs the context of a request to it`);
    }
    return own;
  };
};
const agentOf = (id: string) =>
  new Agent({
    id,
    name: id,
    instructions: 'Help the customer.',
    model: model as any,
    tools: { pay, lookup, nest, city },
    memory: memoryOf(id),
    ...(env.HOLD_PREPARE
      ? {
          inputProcessors: [
            {
              id: 'fail-preparation',
              async processInput({ messages }: { messages: any[] }) {
                if (await heldOnce('prepare', 'preparing', '')) throw new Error('could not prepare the turn');
                return messages;
              },
            },
          ],
        }
      : {}),
    ...(env.AUTO_RESUME ? { defaultOptions: { autoResumeSuspendedTools: true } } : {}),
    // With FAIL_LOOKUP_RESULT, an output processor fails on the `lookup` result, which fails the iteration that called it.
    ...(env.FAIL_LOOKUP_RESULT
      ? {
          outputProcessors: [
            {
              id: 'fail-lookup-result',
              async processOutputStream({ part }: { part: any }) {
                if (part.type === 'tool-result' && part.payload?.toolName === 'lookup') {
                  throw new Error('could not process the lookup result');
                }
                return part;
              },
            },
          ],
        }
      : {}),
    durable: { executionEngine: engine === 'evented' ? 'evented' : 'default' },
  });
const agent = agentOf('support');
const billing = agentOf('billing');
/** An agent that is not durable, on the same thread. */
const plain = new Agent({
  id: 'plain',
  name: 'plain',
  instructions: 'Help the customer.',
  model: model as any,
  memory: memoryOf('plain'),
});
const agentNamed = (id?: string): Agent<any, any, any> =>
  id === 'billing' ? billing : id === 'plain' ? (plain as Agent<any, any, any>) : agent;
const bus = new ReportingPubSub({
  url: env.REDIS_URL,
  keyPrefix: env.KEY_PREFIX,
  ...(env.RECLAIM_IDLE_MS ? { reclaimIdleMs: Number(env.RECLAIM_IDLE_MS), reclaimIntervalMs: 100 } : {}),
});
const mastra = new Mastra({
  logger: false,
  agents: { ...(env.ONLY_BILLING ? {} : { support: agent }), billing, plain },
  ...(env.WORKFLOWS_IN_MEMORY ? {} : { storage }),
  pubsub: env.NO_LEASES ? new LeaselessPubSub(bus) : bus,
  ...(engine === 'default-auto' || env.RECOVERY_AUTO ? { recovery: { durableAgents: 'auto' as const } } : {}),
  ...(env.PORT
    ? {
        server: {
          port: Number(env.PORT),
          middleware: async (c: any, next: () => Promise<void>) => {
            if (env.FUNCTION_MEMORY) {
              for (const [key, value] of Object.entries(requestFields('support')))
                c.get('requestContext').set(key, value);
            }
            await next();
          },
        },
      }
    : {}),
  // With NO_WORKERS, this server starts runs and reads their streams; the steps run on other servers.
  ...(env.NO_WORKERS ? { workers: false as const } : {}),
});
await storage.init();

// Each refusal of the thread to a turn of this server: how the test knows a turn is waiting, not merely slow.
const memoryStore = (await storage.getStore('memory')) as unknown as Record<string, (...args: any[]) => Promise<any>>;
const holderReadDelay = Number(env.HOLDER_READ_DELAY_MS ?? 0);
const getSignalRun = memoryStore.getSignalRun?.bind(memoryStore);
if (holderReadDelay > 0 && getSignalRun) {
  memoryStore.getSignalRun = async (...args: any[]) => {
    await sleep(holderReadDelay);
    return getSignalRun(...args);
  };
}
if (env.REPORT_HOLDER_READS && getSignalRun) {
  memoryStore.getSignalRun = async (...args: any[]) => {
    emit('holder-read');
    return getSignalRun(...args);
  };
}
if (env.FAIL_HOLDER_READ) {
  memoryStore.getSignalRun = async () => {
    throw new Error('could not read the signal run');
  };
}
if (env.HOLD_SIGNAL_INSERT) {
  const enqueue = memoryStore.enqueuePendingSignal!.bind(memoryStore);
  memoryStore.enqueuePendingSignal = async (...args: any[]) => {
    emit('signal-insert-held');
    while (!existsSync(file('release-insert'))) await sleep(20);
    return enqueue(...args);
  };
}
// With FAIL_REPLY_SAVE, saving a turn's `noted` reply fails, so that turn fails at its end without saving it.
const saveMessages = memoryStore.saveMessages!.bind(memoryStore);
if (env.FAIL_REPLY_SAVE) {
  memoryStore.saveMessages = async (args: { messages: Array<{ role: string; content: unknown }> }) => {
    if (args.messages.some(m => m.role === 'assistant' && JSON.stringify(m.content).includes('noted'))) {
      throw new Error('could not save the reply');
    }
    return saveMessages(args);
  };
}
/** Holds the call that finds `hold-<name>` until `release-<name>` exists, as a slow database does. */
const heldOnce = async (name: string, reported: string, runId: string) => {
  if (!existsSync(file(`hold-${name}`))) return false;
  rmSync(file(`hold-${name}`), { force: true });
  emit(reported, { runId });
  while (!existsSync(file(`release-${name}`))) await sleep(20);
  return true;
};
for (const [method, name] of [
  ['claimPendingSignals', 'claim'],
  ['closeSignalRun', 'close'],
] as const) {
  const original = memoryStore[method]!.bind(memoryStore);
  memoryStore[method] = async (args: { runId: string }) => {
    await heldOnce(name, `${name}-held`, args.runId);
    return original(args);
  };
}
const admit = memoryStore.tryAdmitSignalRun?.bind(memoryStore);
let wasRefused = false;
if (env.NOT_ADMITTED) {
  // Without it the agent is not admitted: its runs take the thread lease, as on a store without admission.
  Object.defineProperty(memoryStore, 'tryAdmitSignalRun', { value: undefined });
} else if (admit) {
  memoryStore.tryAdmitSignalRun = async (...args: any[]) => {
    // With EXIT_BEFORE_ADMIT_PAST, this server dies as its turn admits itself past a retired run, after the
    // retirement's writes to that run and before the admission.
    if (env.EXIT_BEFORE_ADMIT_PAST && args[0]?.predecessor) {
      const line = `${JSON.stringify({ type: 'exiting-before-admit-past', at: Date.now(), holder: args[0].predecessor.fence.runId })}\n`;
      process.stdout.write(line, () => process.exit(1));
      return new Promise<never>(() => {});
    }
    if (args[0]?.predecessor && existsSync(file('hold-admit-past'))) {
      emit('admitting-past', { holder: args[0].predecessor.fence.runId });
      while (!existsSync(file('release-admit-past'))) await sleep(20);
    }
    if (env.HOLD_ADMIT) await heldOnce('admit', 'admitting', args[0]?.fence?.runId);
    const result = await admit(...args);
    if (!result?.acquired) wasRefused = true;
    if (result?.inputGone) emit('input-gone', { runId: args[0]?.fence?.runId });
    else if (!result?.acquired)
      emit('admission-refused', { holder: result?.holder ?? null, runId: args[0]?.fence?.runId });
    else if (args[0]?.predecessor) {
      emit('admitted-past', { holder: args[0].predecessor.fence.runId, runId: args[0]?.fence?.runId });
    }
    return result;
  };
}

// With RECOVERY_CLAIM_ERROR, the first claim of a run another server left behind fails, as when the database drops out.
const workflowsStore = (await storage.getStore('workflows'))!;
if (env.HOLD_HOLDER_READ) {
  const readClaim = workflowsStore.getRunOwnership.bind(workflowsStore);
  workflowsStore.getRunOwnership = async args => {
    if (wasRefused) await heldOnce('holder-read', 'holder-read-held', args.runId);
    return readClaim(args);
  };
}
const claimRun = workflowsStore.claimRunOwnership.bind(workflowsStore);
let failsRecoveryClaim = !!env.RECOVERY_CLAIM_ERROR;
workflowsStore.claimRunOwnership = async args => {
  if (failsRecoveryClaim && !args.force && args.expectedGeneration) {
    failsRecoveryClaim = false;
    emit('recovery-claim-failed', { runId: args.runId });
    throw Object.assign(new Error('the claim failed'), { code: env.RECOVERY_CLAIM_ERROR });
  }
  if (!args.force && args.expectedGeneration) await heldOnce('recovery-claim', 'recovery-claim-held', args.runId);
  return claimRun(args);
};

if (!env.NO_WORKERS) await mastra.startWorkers();
if (env.PORT) {
  const { createNodeServer } = await import('@mastra/deployer/server');
  await createNodeServer(mastra, { tools: {}, studio: false, isDev: false });
}

async function drain(output: { fullStream: AsyncIterable<any> }, untilApproval = false) {
  let reply = '';
  const types: string[] = [];
  let error: ReturnType<typeof errorOf> | undefined;
  for await (const chunk of output.fullStream) {
    if (chunk.type === 'text-delta') reply += chunk.payload.text;
    else types.push(chunk.type);
    if (chunk.type === 'error') error = errorOf(chunk.payload?.error);
    if (untilApproval && (chunk.type === 'tool-call-approval' || chunk.type === 'tool-call-suspended')) break;
  }
  return { reply, types, ...(error ? { error } : {}) };
}

const options = { memory, maxSteps: 4 };
/** The thread a subscriber names; with `noResource`, by its id alone. */
const watched = (cmd: { noResource?: boolean }) => (cmd.noResource ? { threadId: env.THREAD! } : target);
/** The subscription the last `subscribe` opened, for a stop asked on it. */
let followed: { abort: () => boolean } | undefined;
const commands: Record<string, (cmd: any) => Promise<void>> = {
  async stream(cmd) {
    const to = agentNamed(cmd.agent);
    const out = await to.stream(cmd.text, {
      ...options,
      ...caller(to.id),
      ...(cmd.noResource ? { memory: { thread: env.THREAD! } } : {}),
    });
    emit('started', { runId: out.runId });
    emit('done', { runId: out.runId, ...(await drain(out)) });
  },
  async read(cmd) {
    const out = await agent.stream(cmd.text, { ...options, ...caller(), memory: readOnlyMemory });
    emit('started', { runId: out.runId });
    emit('done', { runId: out.runId, ...(await drain(out)) });
  },
  async park(cmd) {
    const out = await agent.stream(cmd.text, { ...options, ...caller() });
    emit('parked', { runId: out.runId, ...(await drain(out, true)) });
  },
  async transient(cmd) {
    const sent = agent.sendSignal({ type: 'user', contents: cmd.text, transient: true }, target);
    emit('transient', { accepted: decision(await sent.accepted) });
  },
  async approve(cmd) {
    const decision = { runId: cmd.runId, toolCallId: 'call-pay', memory, ...caller() };
    const out = await (cmd.decline ? agent.declineToolCall(decision) : agent.approveToolCall(decision));
    emit('approved', await drain(out));
  },
  // Answers the `city` question; an empty city makes the tool ask again.
  async answer(cmd) {
    const out = await agent.resumeStream(
      { city: cmd.city },
      { runId: cmd.runId, toolCallId: 'call-city', memory, autoResumeSuspendedTools: cmd.autoResume, ...caller() },
    );
    emit('answered', await drain(out, true));
  },
  async shutdown() {
    await mastra.shutdown();
    process.stdout.write('', () => process.exit(0));
  },
  // `active` and `idle` name the `ifActive` and `ifIdle` behaviors, and `pin` the run the signal is meant for; `billing`
  // sends it to the other agent. `tagged` gives it a `sent` attribute that says which of the two applied. A signal that starts a run is reported as `done` like a streamed one. With `shutdown`,
  // the server starts to shut down in the same tick and exits after it, as when a deploy stops it.
  async signal(cmd) {
    const to = cmd.billing ? billing : agent;
    const sent = to.sendSignal(
      { type: 'user', contents: cmd.text, ...(cmd.transient ? { transient: true } : {}) },
      {
        ...target,
        ...(cmd.pin ? { runId: cmd.pin } : {}),
        ifActive: { behavior: cmd.active, attributes: cmd.tagged ? { sent: 'while-running' } : undefined },
        ifIdle: {
          behavior: cmd.idle,
          attributes: cmd.tagged ? { sent: 'while-idle' } : undefined,
          ...(env.FUNCTION_MEMORY ? { streamOptions: caller(to.id) } : {}),
        },
      },
    );
    const shutdown = cmd.shutdown ? mastra.shutdown() : undefined;
    const accepted = await sent.accepted;
    await sent.persisted;
    emit('signal', { text: cmd.text, accepted: decision(accepted) });
    if (accepted.action === 'wake') emit('done', { runId: accepted.runId, ...(await drain(accepted.output)) });
    if (!shutdown) return;
    await shutdown;
    process.stdout.write('', () => process.exit(0));
  },
  async queue(cmd) {
    const queued = agent.queueMessage(cmd.text, {
      ...target,
      ...(env.FUNCTION_MEMORY ? { ifIdle: { streamOptions: caller() } } : {}),
    });
    emit('queued', { id: queued.signal.id, accepted: decision(await queued.accepted) });
  },
  async cancel(cmd) {
    const { cancelledSignalIds } = await agent.cancelQueuedMessages({ ...target, signalIds: cmd.ids });
    emit('cancelled', { ids: cancelledSignalIds });
  },
  async abort(cmd) {
    if (cmd.via === 'abortThreadStream') {
      emit('abort', { aborted: agent.abortThreadStream({ ...target, ...caller() }) });
      return;
    }
    if (cmd.via === 'subscription') {
      emit('abort', { aborted: followed!.abort() });
      return;
    }
    emit('aborting');
    emit('abort', {
      aborted: await agent.__abortThreadStreamAcrossProcesses({
        resourceId: cmd.resourceId,
        threadId: cmd.threadId,
        ...caller(),
      }),
    });
  },
  // What a boot with `recovery.durableAgents: 'auto'` runs, whatever this server's ENGINE: every run it finds active
  // is restarted.
  async 'recover-active'() {
    const { recovered } = await agent.recoverActiveRuns();
    emit('recovered-active', {
      runs: recovered.map(run => ({ runId: run.runId, status: run.status, error: run.error?.message })),
    });
  },
  async recover(cmd) {
    const out = await agent.recover(cmd.runId);
    emit('recovered', await drain(out));
  },
  // Follows the thread as a client does, with its history and run outcomes; each part is reported as sub {part, ...}.
  async subscribe(cmd) {
    const from = agentNamed(cmd.agent);
    const subscription = await from.subscribeToThread({
      ...watched(cmd),
      ...caller(from.id),
      withInitialHistory: true,
      withRunStatus: true,
    });
    followed = subscription;
    void (async () => {
      for await (const chunk of subscription.stream as AsyncIterable<any>) emit('sub', subPart(chunk));
      emit('sub-closed');
    })().catch(error => emit('sub-closed', { error: errorOf(error) }));
  },
  // What a client opening the thread now is shown as its running run.
  async history(cmd) {
    const from = agentNamed(cmd.agent);
    const subscription = await from.subscribeToThread({
      ...watched(cmd),
      ...caller(from.id),
      withInitialHistory: true,
    });
    const { value } = await (subscription.stream as AsyncIterable<any>)[Symbol.asyncIterator]().next();
    subscription.unsubscribe();
    emit('history', { part: value?.type, activeRunId: value?.payload?.activeRunId });
  },
};

function subPart(chunk: any) {
  const part = { part: chunk.type, runId: chunk.runId };
  switch (chunk.type) {
    case 'thread-history':
      return { ...part, activeRunId: chunk.payload?.activeRunId };
    case 'text-delta':
      return { ...part, text: chunk.payload?.text };
    case 'thread-run-status':
      return { ...part, status: chunk.payload?.status };
    case 'error':
      return { ...part, error: chunk.payload?.error?.name ?? errorOf(chunk.payload?.error).message };
  }
  return part;
}

// A failed command answers with the event its success would have used, carrying the error.
const answerOf: Record<string, string> = {
  stream: 'done',
  read: 'done',
  park: 'parked',
  approve: 'approved',
  answer: 'answered',
  queue: 'queued',
  cancel: 'cancelled',
  recover: 'recovered',
};
createInterface({ input: process.stdin })
  .on('line', line => {
    if (!line.trim()) return;
    const cmd = JSON.parse(line);
    commands[cmd.cmd]!(cmd).catch(error => emit(answerOf[cmd.cmd] ?? cmd.cmd, { error: errorOf(error) }));
  })
  // stdin closes when the test process goes away, however it ends; the server must not outlive it.
  .on('close', () => process.exit(0));
emit('ready');

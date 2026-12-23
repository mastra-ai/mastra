/**
 * On the evented engine any step of a run can land on any server. A server that has not seen the run
 * rebuilds its runtime (tools, memory, workspace, processors) before the step can run, 10 to 14 s on a
 * Factory deployment. When the tool calls of one model step reach such a server together, they must
 * share one rebuild. The model step that follows there rebuilds in full, as before.
 *
 * Three instances share one store and one bus: `api` starts the run and runs no steps, `w1` runs the
 * first model step, and `w2` receives everything after it, as when a deploy moves the run mid-way. With
 * only two instances one worker runs the model step first and its tool calls never take the cold path.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { __coldBuildWaitersForTests, globalRunRegistry } from '@mastra/core/agent/durable';
import { InMemoryServerCache } from '@mastra/core/cache';
import { EventEmitterPubSub } from '@mastra/core/events';
import type { EventCallback } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { MockMemory } from '@mastra/core/memory';
import { SpanType } from '@mastra/core/observability';
import type { Processor, ProcessOutputStreamArgs } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Observability } from './default';
import { waitForEndedSpans } from './ended-spans.test-utils';
import { TestExporter } from './exporters';

const PARALLEL_CALLS = 10;
/** How long `tools` takes on `w2`, so every tool call arrives while the first build runs. */
const BUILD_MS = 100;
const SYSTEM_NOTE = 'Report temperatures in Celsius.';
const THREAD_ID = 'thread-1';
/** Written by the agent's `tools` callback on the context it builds the tools with. */
const BUILT_BY_KEY = 'test:builtBy';

/**
 * Turn 1 calls `get_weather` ten times at once, turn 2 calls it once more, turn 3 answers. Records the
 * prompt of every call and moves worker deliveries to `w2` once the first call starts.
 */
function scriptedModel(bus: RoutingPubSub) {
  const prompts: string[] = [];
  const toolCall = (index: number) => ({
    type: 'tool-call',
    toolCallType: 'function',
    toolCallId: `call-${index}`,
    toolName: 'get_weather',
    input: JSON.stringify({ city: `City ${index}` }),
    providerExecuted: false,
  });
  const model = new MockLanguageModelV2({
    doStream: async ({ prompt }) => {
      const turn = prompts.length;
      prompts.push(JSON.stringify(prompt));
      bus.target = 'w2';
      let parts: unknown[];
      if (turn === 0) parts = Array.from({ length: PARALLEL_CALLS }, (_, i) => toolCall(i + 1));
      else if (turn === 1) parts = [toolCall(PARALLEL_CALLS + 1)];
      else
        parts = [
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'Done.' },
          { type: 'text-end', id: 't' },
        ];
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: `id-${turn}`, modelId: 'mock-model-id', timestamp: new Date(0) },
          ...parts,
          {
            type: 'finish',
            finishReason: turn < 2 ? 'tool-calls' : 'stop',
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          },
        ] as any),
        rawCall: { rawPrompt: null, rawSettings: {} },
        warnings: [],
      };
    },
  });
  return { model, prompts };
}

/** Passes every chunk through; a call that passes it replaces the agent's output processors. */
const passThrough = {
  id: 'pass-through',
  processOutputStream: async ({ part }: ProcessOutputStreamArgs) => part,
} satisfies Processor;

describe.each([false, true])(
  'tool calls that reach a server new to the run together (deliversAcrossProcesses: %s)',
  acrossProcesses => {
    let testExporter: TestExporter;
    const hosts: Mastra[] = [];
    beforeEach(() => {
      testExporter = new TestExporter();
    });
    afterEach(async () => {
      await Promise.all(hosts.splice(0).map(host => host.shutdown()));
    });

    /**
     * Starts `api`, `w1` and `w2`. `failFirstBuild` makes the first `tools` call on `w2` throw. That call
     * waits until every tool call of the turn waits for it, or for `w2BuildMs` when given.
     * `w2BuildStarted` resolves when it starts.
     */
    async function threeServers({
      failFirstBuild = false,
      w2BuildMs,
    }: { failFirstBuild?: boolean; w2BuildMs?: number } = {}) {
      const storage = new InMemoryStore();
      const runId = `shared-cold-build-${Math.random().toString(36).slice(2)}`;
      const bus = new RoutingPubSub(acrossProcesses);
      const cache = new InMemoryServerCache();
      const { model, prompts } = scriptedModel(bus);
      const w2BuildStarted = Promise.withResolvers<void>();
      const builds: Array<{ host: string; requestContext: RequestContext }> = [];
      const toolRuns: Array<{ host: string; city: string; toolCallId?: string; builtBy?: unknown }> = [];
      const instance = async (host: string) => {
        const memory = new MockMemory({ storage });
        const agent = new Agent({
          id: 'weather',
          name: 'weather',
          instructions: 'use the tool',
          model: model as any,
          memory: () => memory,
          inputProcessors: [
            {
              id: 'system-note',
              processInputStep: ({ systemMessages }) => ({
                systemMessages: [...systemMessages, { role: 'system', content: SYSTEM_NOTE }],
              }),
            },
          ],
          // Each tool assembly calls this once.
          tools: async ({ requestContext, mastra }) => {
            builds.push({ host, requestContext });
            // Marks the context this build's tools close over, so a call shows whose build it runs with.
            requestContext.set(BUILT_BY_KEY, `${host} build ${builds.length}`);
            if (host === 'w2') {
              const first = builds.filter(build => build.host === 'w2').length === 1;
              w2BuildStarted.resolve();
              if (first && w2BuildMs === undefined) {
                // Released once every call of the turn waits for it, however late a step arrives.
                await vi.waitFor(() => expect(__coldBuildWaitersForTests(runId, mastra!)).toBe(PARALLEL_CALLS), {
                  timeout: 10_000,
                });
              } else {
                await new Promise(resolve => setTimeout(resolve, first ? w2BuildMs : BUILD_MS));
              }
            }
            if (failFirstBuild && host === 'w2' && builds.filter(build => build.host === 'w2').length === 1) {
              throw new Error('tool store unreachable');
            }
            return {
              get_weather: createTool({
                id: 'get_weather',
                description: 'Get the weather for a city',
                inputSchema: z.object({ city: z.string() }),
                execute: async ({ city }, context) => {
                  toolRuns.push({
                    host,
                    city,
                    toolCallId: context?.agent?.toolCallId,
                    builtBy: context?.requestContext?.get(BUILT_BY_KEY),
                  });
                  return { city, tempC: 21 };
                },
              }),
            };
          },
          durable: { executionEngine: 'evented' },
        });
        bus.host = host;
        const mastra = new Mastra({
          agents: { weather: agent },
          storage,
          pubsub: bus,
          cache,
          logger: false,
          observability: new Observability({
            configs: { test: { serviceName: 'shared-cold-build-it', exporters: [testExporter] } },
          }),
          ...(host === 'api' ? { workers: false as const } : {}),
        });
        hosts.push(mastra);
        if (host !== 'api') await mastra.startWorkers();
        bus.host = undefined;
        return mastra;
      };
      const api = await instance('api');
      await instance('w1');
      const w2 = await instance('w2');
      // Every run of the test passes `runId`, which the first build on `w2` reads its waiters by.
      const stream = (options: Record<string, unknown>) =>
        api.getAgent('weather').stream('weather?', { maxSteps: 5, ...memoryOptions, ...options, runId });
      return { api, w2, bus, storage, prompts, builds, toolRuns, stream, w2BuildStarted: w2BuildStarted.promise };
    }

    const restoreSpans = () =>
      (testExporter.getSpansByType(SpanType.GENERIC) as any[]).filter(span => span.name === 'agent:restore-runtime');

    /** The result of each tool call the thread holds in the `result` state, by tool call id. */
    async function savedToolResults(storage: InMemoryStore): Promise<Map<string, unknown>> {
      const memoryStore = await storage.getStore('memory');
      const { messages } = await memoryStore!.listMessages({ threadId: THREAD_ID, perPage: false });
      const invocations = messages
        .flatMap(message => message.content.parts ?? [])
        .flatMap(part => (part.type === 'tool-invocation' ? [part.toolInvocation] : []))
        .filter(invocation => invocation.state === 'result');
      return new Map(invocations.map(invocation => [invocation.toolCallId, invocation.result]));
    }

    /** The result the model saw for each tool call, from its prompt. */
    function resultsSeen(prompt: string): Map<string, string> {
      const messages = JSON.parse(prompt) as Array<{ role: string; content: unknown }>;
      const results = messages
        .filter(message => message.role === 'tool')
        .flatMap(message => message.content as Array<{ toolCallId: string; output: unknown }>);
      return new Map(results.map(result => [result.toolCallId, JSON.stringify(result.output)]));
    }

    const memoryOptions = { memory: { thread: THREAD_ID, resource: 'user-1' } };

    // `callOutputProcessors`: the call replaced the output processors, so the tool steps leave output
    // processing to the starting process and rebuild no processors at all. The model step that follows
    // rebuilds in full and still runs the input processors.
    it.each([{ callOutputProcessors: false }, { callOutputProcessors: true }])(
      'ten calls share one rebuild, and the model step after them rebuilds in full (callOutputProcessors: $callOutputProcessors)',
      async ({ callOutputProcessors }) => {
        const { w2, storage, prompts, builds, toolRuns, stream } = await threeServers();

        const output = await stream(callOutputProcessors ? { outputProcessors: [passThrough] } : {});
        expect(await output.text).toBe('Done.');
        // The shared build's span and the model step's rebuild span carry their metadata on the end event.
        const spansOf = (caller: string) => restoreSpans().filter(span => span.attributes?.caller === caller);
        await waitForEndedSpans(
          testExporter,
          () => spansOf('tool-step').length > 0 && spansOf('model-step').length > 0,
          "the shared build's and the model step's restore spans",
        );

        // On w2: one build for the ten calls, and one for the model step after them, which resolves its
        // runtime again. The call of the next turn and the last model step run on the model step's.
        const w2Builds = builds.filter(build => build.host === 'w2');
        expect(w2Builds).toHaveLength(2);
        expect(toolRuns.every(run => run.host === 'w2')).toBe(true);
        // Each call ran with its own id and arguments, the ten on the context of the shared build, and the
        // model saw each call's own result.
        const calls = Array.from({ length: PARALLEL_CALLS + 1 }, (_, i) => i + 1);
        expect(toolRuns.map(run => [run.toolCallId, run.city]).sort()).toEqual(
          calls.map(n => [`call-${n}`, `City ${n}`]).sort(),
        );
        const builtBy = (build: number) => w2Builds[build]!.requestContext.get(BUILT_BY_KEY);
        const firstTurn = toolRuns.filter(run => run.toolCallId !== `call-${PARALLEL_CALLS + 1}`);
        expect(firstTurn.map(run => run.builtBy)).toEqual(firstTurn.map(() => builtBy(0)));
        expect(toolRuns.find(run => run.toolCallId === `call-${PARALLEL_CALLS + 1}`)?.builtBy).toBe(builtBy(1));
        const seen = resultsSeen(prompts[1]!);
        for (let n = 1; n <= PARALLEL_CALLS; n++) expect(seen.get(`call-${n}`)).toContain(`City ${n}`);
        // The thread holds every call's result.
        const saved = await savedToolResults(storage);
        expect([...saved.keys()].sort()).toEqual(calls.map(n => `call-${n}`).sort());
        for (const n of calls) expect(saved.get(`call-${n}`)).toEqual({ city: `City ${n}`, tempC: 21 });
        // Every model call, including the two on w2 after the cold tool steps, had its input processor.
        expect(prompts).toHaveLength(3);
        for (const prompt of prompts) expect(prompt).toContain(SYSTEM_NOTE);

        // One span for the shared build, from the step that started it; nine steps joined it.
        const toolStepSpans = spansOf('tool-step');
        expect(toolStepSpans).toHaveLength(1);
        expect(toolStepSpans[0].metadata.joinedSteps).toBe(PARALLEL_CALLS - 1);
        // Two model steps rebuilt, both in full: the first on w1, and the one after the ten calls on w2.
        const modelStepSpans = spansOf('model-step');
        expect(modelStepSpans).toHaveLength(2);
        for (const span of modelStepSpans) expect(span.metadata.phasesMs.tools).toEqual(expect.any(Number));

        // The registry holds the model step's tools and the context they write to.
        const entry = globalRunRegistry.get(output.runId, w2);
        expect(entry?.toolsRequestContext).toBe(w2Builds[1]!.requestContext);
      },
    );

    // The model step's full rebuild is not a shared build; that a failed shared build is dropped from its
    // slot is checked in core (`resolve-runtime-shared-build.test.ts`).
    it('every call waiting on a build that fails recovers the same way, and the model step after them rebuilds in full', async () => {
      const { builds, toolRuns, prompts, stream } = await threeServers({ failFirstBuild: true });

      // The call replaced the output processors, so a tool step whose rebuild fails goes on without the tools.
      const output = await stream({ outputProcessors: [passThrough] });
      expect(await output.text).toBe('Done.');

      // The ten calls shared the failed build: each got a tool-not-found error, none ran.
      const w2Builds = builds.filter(build => build.host === 'w2');
      expect(w2Builds).toHaveLength(2);
      expect(prompts[1]!.match(/Tool \\"get_weather\\" not found/g)).toHaveLength(PARALLEL_CALLS);
      // The model step's full rebuild installed the tools, and the call of the next turn ran with them.
      expect(toolRuns.map(run => run.city)).toEqual([`City ${PARALLEL_CALLS + 1}`]);
    });

    // The thread is aborted from the server that started the run while the ten calls wait for the build on
    // the server new to the run. They stop at once instead of waiting for the build, none of the tools runs,
    // and the build, which then belongs to nobody, leaves no tools in that server's entry. Before this
    // change the run finished only after the build, and its tools ran: all 11 calls with
    // `deliversAcrossProcesses: false` (the run then finished with `stop`), some with `true`.
    it('a run aborted while its calls wait for the build stops them, and no tool runs', async () => {
      const BUILD_HELD_MS = 3000;
      const { api, w2, builds, toolRuns, stream, w2BuildStarted } = await threeServers({ w2BuildMs: BUILD_HELD_MS });

      const output = await stream({});
      await w2BuildStarted;
      const abortedAt = Date.now();
      await api.getAgent('weather').abortThreadStream({ threadId: THREAD_ID, resourceId: 'user-1' });

      const reason = await output.finishReason;
      const stoppedAfterMs = Date.now() - abortedAt;
      // Wait past the end of the build, so a tool that would run after it has had the chance to.
      await new Promise(resolve => setTimeout(resolve, BUILD_HELD_MS));
      expect(reason).toBe('aborted');
      expect(stoppedAfterMs).toBeLessThan(BUILD_HELD_MS / 2);
      expect(toolRuns).toEqual([]);
      // The abandoned build finished after the run stopped; whatever the entry holds, it is not its tools.
      const abandonedBuild = builds.filter(build => build.host === 'w2')[0]!;
      expect(globalRunRegistry.get(output.runId, w2)?.toolsRequestContext).not.toBe(abandonedBuild.requestContext);
    }, 30_000);

    it('every call waiting on a build that fails with processors to rebuild fails the run, once', async () => {
      const { bus, builds, toolRuns, stream } = await threeServers({ failFirstBuild: true });

      const output = await stream({});
      const text = await output.text.catch(() => undefined);
      const error = await output.error;

      expect(text).not.toBe('Done.');
      expect(String((error as Error | undefined)?.message)).toContain('Failed to rebuild processor pipeline');
      expect(builds.filter(build => build.host === 'w2')).toHaveLength(1);
      expect(toolRuns).toEqual([]);
      // Ten steps saw the failure; the run was failed and its error published once, not once per step.
      const published = (topic: string, type: string) =>
        bus.published.filter(record => record.topic === topic && record.event?.type === type);
      await vi.waitFor(() => expect(published('workflows-finish', 'workflow.finish-cleanup-complete')).toHaveLength(1));
      expect(published('workflows-finish', 'workflow.fail')).toHaveLength(1);
      expect(published(`agent.stream.${output.runId}`, 'error')).toHaveLength(1);
    });
  },
);

/**
 * One broker for every instance. Worker (consumer-group) deliveries go to the instance named by
 * `target`; everything else fans out to every subscriber, as on Redis Streams. Events travel as JSON.
 */
class RoutingPubSub extends EventEmitterPubSub {
  /** Set while an instance starts, to label its worker subscriptions. */
  host?: string;
  /** The instance that takes worker deliveries. */
  target = 'w1';
  readonly #members = new Map<string, Array<{ host?: string; cb: EventCallback }>>();

  constructor(private readonly acrossProcesses: boolean) {
    super();
  }

  override get deliversAcrossProcesses(): boolean {
    return this.acrossProcesses;
  }

  /** Every event published, as it was published. */
  readonly published: Array<{ topic: string; event: any }> = [];

  override async publish(...[topic, event, options]: Parameters<EventEmitterPubSub['publish']>) {
    this.published.push({ topic, event: JSON.parse(JSON.stringify(event)) });
    return super.publish(topic, JSON.parse(JSON.stringify(event)), options);
  }

  override async subscribe(...[topic, cb, options]: Parameters<EventEmitterPubSub['subscribe']>) {
    if (!options?.group) return super.subscribe(topic, cb, options);
    const key = `${topic}\u0000${options.group}`;
    let members = this.#members.get(key);
    if (!members) {
      members = [];
      this.#members.set(key, members);
      await super.subscribe(topic, event => this.#deliver(key, event));
    }
    members.push({ host: this.host, cb });
  }

  override async unsubscribe(...[topic, cb]: Parameters<EventEmitterPubSub['unsubscribe']>) {
    for (const members of this.#members.values()) {
      const index = members.findIndex(member => member.cb === cb);
      if (index !== -1) {
        members.splice(index, 1);
        return;
      }
    }
    return super.unsubscribe(topic, cb);
  }

  #deliver(key: string, event: Parameters<EventCallback>[0]) {
    const members = this.#members.get(key) ?? [];
    const member = members.find(candidate => candidate.host === this.target) ?? members[0];
    if (!member) return;
    const ack = async () => {};
    // A nacked event comes back, to whichever instance is the target by then.
    const nack = async () => {
      setTimeout(() => this.#deliver(key, { ...event, deliveryAttempt: (event.deliveryAttempt ?? 1) + 1 }), 10);
    };
    void Promise.resolve(member.cb(event, ack, nack)).catch(() => {});
  }
}

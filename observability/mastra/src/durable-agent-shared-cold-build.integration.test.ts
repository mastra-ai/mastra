/**
 * On the evented engine any step of a run can land on any server. A server that has not seen the run
 * rebuilds its runtime (tools, memory, workspace, processors) before the step can run, 10 to 14 s on a
 * Factory deployment. When the tool calls of one model step reach such a server together, they must
 * share one rebuild, and the model step that follows there must not rebuild the tools again.
 *
 * Three instances share one store and one bus: `api` starts the run and runs no steps, `w1` runs the
 * first model step, and `w2` receives everything after it, as when a deploy moves the run mid-way. With
 * only two instances one worker runs the model step first and its tool calls never take the cold path.
 */
import { MockLanguageModelV2, convertArrayToReadableStream } from '@internal/ai-sdk-v5/test';
import { Agent } from '@mastra/core/agent';
import { globalRunRegistry } from '@mastra/core/agent/durable';
import { InMemoryServerCache } from '@mastra/core/cache';
import { EventEmitterPubSub } from '@mastra/core/events';
import type { EventCallback } from '@mastra/core/events';
import { Mastra } from '@mastra/core/mastra';
import { SpanType } from '@mastra/core/observability';
import type { Processor, ProcessOutputStreamArgs } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { createTool } from '@mastra/core/tools';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Observability } from './default';
import { TestExporter } from './exporters';

const PARALLEL_CALLS = 10;
/** How long `tools` takes on `w2`, so every tool call arrives while the first build runs. */
const BUILD_MS = 100;
const SYSTEM_NOTE = 'Report temperatures in Celsius.';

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

    /** Starts `api`, `w1` and `w2`. `failFirstBuild` makes the first `tools` call on `w2` throw. */
    async function threeServers({ failFirstBuild = false }: { failFirstBuild?: boolean } = {}) {
      const storage = new InMemoryStore();
      const bus = new RoutingPubSub(acrossProcesses);
      const cache = new InMemoryServerCache();
      const { model, prompts } = scriptedModel(bus);
      const builds: Array<{ host: string; requestContext: RequestContext }> = [];
      const toolRuns: Array<{ host: string; city: string }> = [];
      const instance = async (host: string) => {
        const agent = new Agent({
          id: 'weather',
          name: 'weather',
          instructions: 'use the tool',
          model: model as any,
          inputProcessors: [
            {
              id: 'system-note',
              processInputStep: ({ systemMessages }) => ({
                systemMessages: [...systemMessages, { role: 'system', content: SYSTEM_NOTE }],
              }),
            },
          ],
          // Each tool assembly calls this once.
          tools: async ({ requestContext }) => {
            builds.push({ host, requestContext });
            if (host === 'w2') await new Promise(resolve => setTimeout(resolve, BUILD_MS));
            if (failFirstBuild && host === 'w2' && builds.filter(build => build.host === 'w2').length === 1) {
              throw new Error('tool store unreachable');
            }
            return {
              get_weather: createTool({
                id: 'get_weather',
                description: 'Get the weather for a city',
                inputSchema: z.object({ city: z.string() }),
                execute: async ({ city }) => {
                  toolRuns.push({ host, city });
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
      return { api, w2, prompts, builds, toolRuns };
    }

    const restoreSpans = () =>
      (testExporter.getSpansByType(SpanType.GENERIC) as any[]).filter(span => span.name === 'agent:restore-runtime');

    async function settle(maxMs = 2000) {
      let prev = -1;
      for (let waited = 0; waited < maxMs; waited += 20) {
        const n = testExporter.getAllSpans().length;
        if (n > 0 && n === prev) return;
        prev = n;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }

    // `callOutputProcessors`: the call replaced the output processors, so the tool steps leave output
    // processing to the starting process and rebuild no processors at all. The model step that follows
    // must still run the input processors.
    it.each([{ callOutputProcessors: false }, { callOutputProcessors: true }])(
      'ten calls share one rebuild, and the model steps after them rebuild no tools (callOutputProcessors: $callOutputProcessors)',
      async ({ callOutputProcessors }) => {
        const { api, w2, prompts, builds, toolRuns } = await threeServers();

        const output = await api
          .getAgent('weather')
          .stream('weather?', { maxSteps: 5, ...(callOutputProcessors ? { outputProcessors: [passThrough] } : {}) });
        expect(await output.text).toBe('Done.');
        await settle();

        // One build on w2 for the ten calls, none for the call of the next turn or either model step.
        const w2Builds = builds.filter(build => build.host === 'w2');
        expect(w2Builds).toHaveLength(1);
        expect(toolRuns.every(run => run.host === 'w2')).toBe(true);
        // Each call ran with its own arguments, and the model saw each result.
        expect(toolRuns.map(run => run.city).sort()).toEqual(
          Array.from({ length: PARALLEL_CALLS + 1 }, (_, i) => `City ${i + 1}`).sort(),
        );
        for (let i = 1; i <= PARALLEL_CALLS; i++) expect(prompts[1]).toContain(`City ${i}`);
        // Every model call, including the two on w2 after the cold tool steps, had its input processor.
        expect(prompts).toHaveLength(3);
        for (const prompt of prompts) expect(prompt).toContain(SYSTEM_NOTE);

        // One span for the shared build, from the step that started it; nine steps joined it.
        const toolStepSpans = restoreSpans().filter(span => span.attributes?.caller === 'tool-step');
        expect(toolStepSpans).toHaveLength(1);
        expect(toolStepSpans[0].metadata.joinedSteps).toBe(PARALLEL_CALLS - 1);
        // The model step after them resolved the model (and the processors the tool steps left out), no tools.
        const completed = restoreSpans().filter(span => span.attributes?.completesToolStepBuild);
        expect(completed).toHaveLength(1);
        expect(completed[0].metadata.phasesMs.tools).toBeUndefined();
        expect(completed[0].metadata.phasesMs.model).toEqual(expect.any(Number));
        expect('inputProcessors' in completed[0].metadata.phasesMs).toBe(callOutputProcessors);

        // The registry holds the tools and the context they write to from that one build.
        const entry = globalRunRegistry.get(output.runId, w2);
        expect(entry?.toolsRequestContext).toBe(w2Builds[0]!.requestContext);
      },
    );

    it('every call waiting on a build that fails recovers the same way, and the next step rebuilds', async () => {
      const { api, builds, toolRuns, prompts } = await threeServers({ failFirstBuild: true });

      // The call replaced the output processors, so a tool step whose rebuild fails goes on without the tools.
      const output = await api.getAgent('weather').stream('weather?', { maxSteps: 5, outputProcessors: [passThrough] });
      expect(await output.text).toBe('Done.');

      // The ten calls shared the failed build: each got a tool-not-found error, none ran.
      const w2Builds = builds.filter(build => build.host === 'w2');
      expect(w2Builds).toHaveLength(2);
      expect(prompts[1]!.match(/Tool \\"get_weather\\" not found/g)).toHaveLength(PARALLEL_CALLS);
      // The failure was not kept: the next model step rebuilt, and the call of the next turn ran.
      expect(toolRuns.map(run => run.city)).toEqual([`City ${PARALLEL_CALLS + 1}`]);
    });

    it('every call waiting on a build that fails with processors to rebuild fails the run, once', async () => {
      const { api, builds, toolRuns } = await threeServers({ failFirstBuild: true });

      const output = await api.getAgent('weather').stream('weather?', { maxSteps: 5 });
      const text = await output.text.catch(() => undefined);
      const error = await output.error;

      expect(text).not.toBe('Done.');
      expect(String((error as Error | undefined)?.message)).toContain('Failed to rebuild processor pipeline');
      expect(builds.filter(build => build.host === 'w2')).toHaveLength(1);
      expect(toolRuns).toEqual([]);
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

  override async publish(...[topic, event, options]: Parameters<EventEmitterPubSub['publish']>) {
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

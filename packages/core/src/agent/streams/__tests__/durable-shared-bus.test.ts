/**
 * A DurableAgent on the default engine publishes its run frames on the Mastra
 * bus once registered, so a second Mastra instance sharing that bus and server
 * cache (standing in for another process) can observe the run: the replay of
 * what was already published plus the live tail through finish. Model traffic
 * goes through AIMock.
 */
import { createOpenAI } from '@ai-sdk/openai-v5';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { InMemoryServerCache } from '../../../cache/inmemory';
import { CachingPubSub } from '../../../events/caching-pubsub';
import { EventEmitterPubSub } from '../../../events/event-emitter';
import type { PubSub } from '../../../events/pubsub';
import { useLoopScenarioAimock } from '../../../loop/test-utils/aimock/aimock-scenario';
import { SCENARIO_MODEL_ID } from '../../../loop/test-utils/aimock/types';
import { Mastra } from '../../../mastra';
import { MockMemory } from '../../../memory/mock';
import { InMemoryStore } from '../../../storage';
import { createTool } from '../../../tools';
import { Agent } from '../../agent';
import type { DurableAgent } from '../../durable';
import { createDurableAgent } from '../../durable/create-durable-agent';
import { createEventedAgent } from '../../durable/create-evented-agent';
import { __resetExecutionFencesForTests } from '../../durable/execution-fence';
import { globalRunRegistry } from '../../durable/run-registry';
import { AGENT_STREAM_TOPIC, AgentStreamEventTypes } from '../constants';

describe('DurableAgent default engine on the shared Mastra bus', () => {
  const getMock = useLoopScenarioAimock();

  const setup = ({
    resolveBeforeRegistering = false,
    standalone = false,
    agentPubsub,
    streamPubsub,
  }: {
    resolveBeforeRegistering?: boolean;
    standalone?: boolean;
    agentPubsub?: PubSub;
    streamPubsub?: PubSub;
  } = {}) => {
    let toolStarted!: () => void;
    const started = new Promise<void>(resolve => (toolStarted = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));

    getMock().on(
      { endpoint: 'chat', hasToolResult: false },
      { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
    );
    getMock().on({ endpoint: 'chat', hasToolResult: true }, { content: 'The answer is FOUND.' });

    const makeAgent = () =>
      new Agent({
        id: 'durable-shared',
        name: 'durable-shared',
        instructions: 'Use the tool.',
        model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
        durable: true,
        pubsub: agentPubsub,
        tools: {
          lookup: createTool({
            id: 'lookup',
            description: 'Look something up',
            inputSchema: z.object({ q: z.string() }),
            outputSchema: z.object({ value: z.string() }),
            execute: async () => {
              toolStarted();
              await released;
              return { value: 'FOUND' };
            },
          }),
        },
      });

    const pubsub = new EventEmitterPubSub();
    const serverCache = new InMemoryServerCache();
    // Reading the bus before registration resolves it against the agent's own default bus.
    const agentA = createDurableAgent({ agent: makeAgent(), pubsub: streamPubsub });
    if (standalone) {
      return {
        a: agentA,
        b: agentA,
        pubsub: agentA.pubsub instanceof CachingPubSub ? agentA.pubsub.getInner() : agentA.pubsub,
        started,
        release,
      };
    }
    if (resolveBeforeRegistering) void (agentA as DurableAgent).pubsub;
    const mastraA = new Mastra({ agents: { agent: agentA }, pubsub, cache: serverCache, logger: false });
    const mastraB = new Mastra({
      agents: { agent: createDurableAgent({ agent: makeAgent(), pubsub: streamPubsub }) },
      pubsub: agentPubsub ? new EventEmitterPubSub() : pubsub,
      cache: serverCache,
      logger: false,
    });
    return {
      a: mastraA.getAgent('agent') as unknown as DurableAgent,
      b: mastraB.getAgent('agent') as unknown as DurableAgent,
      pubsub,
      started,
      release,
    };
  };

  it.each([
    { resolveBeforeRegistering: false, fork: false, standalone: false },
    { resolveBeforeRegistering: true, fork: false, standalone: false },
    { resolveBeforeRegistering: false, fork: true, standalone: false },
    { resolveBeforeRegistering: true, fork: true, standalone: false },
    { resolveBeforeRegistering: false, fork: true, standalone: true },
  ])(
    'observes replay plus live tail on the inherited bus (resolveBeforeRegistering=$resolveBeforeRegistering, fork=$fork, standalone=$standalone)',
    { timeout: 15_000 },
    async ({ resolveBeforeRegistering, fork, standalone }) => {
      const { a, b, pubsub, started, release } = setup({ resolveBeforeRegistering, standalone });
      const runner = fork ? (a.__fork() as unknown as DurableAgent) : a;
      const publish = vi.spyOn(pubsub, 'publish');

      const run = await runner.stream('Look it up then answer.', { maxSteps: 3 });
      const consumed = run.output.consumeStream();
      await started;
      await pubsub.flush();

      const observed = await b.observe(run.runId);
      const types: string[] = [];
      const reading = (async () => {
        for await (const chunk of observed.fullStream) types.push(chunk.type);
      })();
      release();

      await consumed;
      await reading;

      // Registered replicas share replay storage; standalone forks only inherit the transport.
      if (!standalone) {
        expect(types.slice(0, 1)).toEqual(['start']);
        expect(types).toContain('tool-call');
      }
      // Live tail: the second turn ran after the observer subscribed.
      expect(types).toContain('tool-result');
      expect(types).toContain('text-delta');
      expect(types.at(-1)).toBe('finish');
      expect(await observed.output.text).toBe('The answer is FOUND.');
      expect(
        publish.mock.calls.some(
          ([topic, event]) => topic === AGENT_STREAM_TOPIC(run.runId) && event.type === AgentStreamEventTypes.FINISH,
        ),
      ).toBe(true);
    },
  );

  // Technical: durable generate() used to clear its run log on return, so a
  // client whose /generate request dropped could not read the answer from
  // another server instance.
  it('reads a finished generate() answer from another instance by run ID', { timeout: 15_000 }, async () => {
    const { a, b, release } = setup();
    release();

    const result = await a.generate('Look it up then answer.', { maxSteps: 3 });
    expect(result.text).toBe('The answer is FOUND.');

    const observed = await b.observe(result.runId!);
    try {
      const replayed = await observed.output.getFullOutput();
      expect(replayed.text).toBe(result.text);
      expect(replayed.finishReason).toBe('stop');
      expect(replayed.usage).toEqual(result.usage);
      expect(replayed.toolResults.map(r => r.payload.result)).toEqual([{ value: 'FOUND' }]);
    } finally {
      observed.detach();
    }
  });

  // Workers share storage, a replay cache and a PubSub transport. Worker A dies
  // inside a tool, so its generate() caller never gets an answer. Worker B
  // recovers the run. The caller, reconnecting to a third worker, finds the run
  // through its thread and reads the full answer by run ID.
  it(
    'serves a generate() run that another worker recovered to a caller reconnecting through its thread',
    { timeout: 20_000 },
    async () => {
      getMock().on(
        { endpoint: 'chat', hasToolResult: false },
        { toolCalls: [{ id: 'call_1', name: 'lookup', arguments: { q: 'x' } }] },
      );
      getMock().on({ endpoint: 'chat', hasToolResult: true }, { content: 'The answer is FOUND.' });

      const storage = new InMemoryStore();
      const pubsub = new EventEmitterPubSub();
      const cache = new InMemoryServerCache();
      const worker = (lookup: () => Promise<{ value: string }>) => {
        const agent = createDurableAgent({
          agent: new Agent({
            id: 'durable-shared',
            name: 'durable-shared',
            instructions: 'Use the tool.',
            model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
            memory: new MockMemory({ storage }),
            tools: {
              lookup: createTool({
                id: 'lookup',
                description: 'Look something up',
                inputSchema: z.object({ q: z.string() }),
                outputSchema: z.object({ value: z.string() }),
                execute: lookup,
              }),
            },
          }),
        });
        const mastra = new Mastra({
          agents: { agent },
          storage,
          pubsub,
          cache,
          logger: false,
          recovery: { durableAgents: 'auto' },
        });
        return mastra.getAgent('agent') as unknown as DurableAgent;
      };
      let aEnteredTool!: () => void;
      const aInTool = new Promise<void>(resolve => (aEnteredTool = resolve));
      const a = worker(() => {
        aEnteredTool();
        return new Promise(() => {});
      });
      const b = worker(async () => ({ value: 'FOUND' }));
      const c = worker(async () => ({ value: 'FOUND' }));
      const threadId = 'recovered-thread';
      const resourceId = 'recovered-resource';

      void a.generate('Look it up then answer.', { maxSteps: 3, memory: { thread: threadId, resource: resourceId } });
      await aInTool;
      const { runs } = await b.listActiveRuns({ threadId });
      expect(runs).toHaveLength(1);
      const runId = runs[0]!.runId;

      // Worker A's process is gone: nothing of its run is left in memory.
      globalRunRegistry.clear();
      __resetExecutionFencesForTests();

      const subscription = await c.subscribeToThread({ threadId, resourceId, withRunStatus: true });
      const recovered = await b.recover(runId, { force: true });
      try {
        const status = await (async () => {
          for await (const chunk of subscription.stream) {
            if (chunk.type === 'thread-run-status' && chunk.runId === runId) return chunk.payload.status;
          }
        })();
        expect(status).toBe('success');

        const observed = await c.observe(runId);
        try {
          const replayed = await observed.output.getFullOutput();
          const answer = await recovered.output.getFullOutput();
          expect(replayed.text).toBe('The answer is FOUND.');
          expect(replayed.finishReason).toBe('stop');
          expect(replayed.usage).toEqual(answer.usage);
          expect(replayed.toolResults.map(r => r.payload.result)).toEqual([{ value: 'FOUND' }]);
          // Worker B rebuilt the run from storage alone and still called the
          // provider's non-streaming method, as worker A did.
          expect(
            getMock()
              .getRequests()
              .map(request => request.body?.stream === true),
          ).toEqual([false, false]);
        } finally {
          observed.detach();
        }
      } finally {
        subscription.unsubscribe();
        recovered.cleanup();
      }
    },
  );

  // Agent-level pubsub must also carry thread coordination, not just run frames (#29882).
  it.each([
    { fork: false, sharedFrames: false },
    { fork: true, sharedFrames: false },
    { fork: false, sharedFrames: true },
    { fork: true, sharedFrames: true },
  ])(
    'shares thread runs, leases, subscriptions and Stop through the agent bus ($fork, sharedFrames=$sharedFrames)',
    { timeout: 15_000 },
    async ({ fork, sharedFrames }) => {
      const custom = new EventEmitterPubSub();
      const { a, b, started, release } = setup({
        agentPubsub: custom,
        streamPubsub: sharedFrames ? custom : undefined,
      });
      const runner = fork ? (a.__fork() as unknown as DurableAgent) : a;
      const threadId = `custom-thread-${fork}`;
      const resourceId = 'custom-resource';
      const subscription = await b.subscribeToThread({ threadId, resourceId });
      const events: string[] = [];
      const reading = (async () => {
        for await (const chunk of subscription.stream) events.push(chunk.type);
      })();
      const run = await runner.stream('Look it up then answer.', {
        maxSteps: 3,
        memory: { thread: threadId, resource: resourceId },
      });
      const consumed = run.output.consumeStream();
      try {
        await started;
        await custom.flush();
        expect(await custom.getLeaseOwner(`${resourceId}\u0000${threadId}`)).toContain(run.runId);
        expect(b.listActiveThreadRuns().map(run => run.runId)).toContain(run.runId);
        await vi.waitFor(() => expect(events).toContain('tool-call'));
        // Agent-level pubsub must carry run frames even without a separate durable pubsub option.
        const observed = await b.observe(run.runId);
        const observedTypes: string[] = [];
        const observing = (async () => {
          for await (const chunk of observed.fullStream) observedTypes.push(chunk.type);
        })();
        expect(await b.__abortThreadStreamAcrossProcesses({ threadId, resourceId })).toBe(true);
        release();
        await observing;
        expect(observedTypes).toContain('tool-call');
        expect(observedTypes.at(-1)).toBe('finish');
      } finally {
        release();
        await consumed;
        subscription.unsubscribe();
        await reading;
      }
      expect(await run.output.finishReason).toBe('aborted');
      await vi.waitFor(async () =>
        expect(await custom.getLeaseOwner(`${resourceId}\u0000${threadId}`)).toBeUndefined(),
      );
      expect(getMock().getRequests()).toHaveLength(1);
    },
  );

  it.each(['plain', 'durable'] as const)(
    'preserves owned and injected coordination buses on %s forks without owning inherited buses',
    kind => {
      const makeAgent = (pubsub?: PubSub) =>
        new Agent({
          id: 'coordination-bus',
          name: 'coordination-bus',
          instructions: 'x',
          model: 'openai/gpt-4.1-mini',
          pubsub,
        });
      const owned = new EventEmitterPubSub();
      const injected = new EventEmitterPubSub();
      const transport = new EventEmitterPubSub();
      for (const source of ['owned', 'injected', 'mastra'] as const) {
        const inner = makeAgent(source === 'owned' ? owned : undefined);
        const agent = kind === 'durable' ? createDurableAgent({ agent: inner, pubsub: transport }) : inner;
        expect(agent.getPubSub()).toBe(source === 'owned' ? owned : undefined);
        expect(agent.__fork().getPubSub()).toBe(source === 'owned' ? owned : undefined);
        const mastra = new Mastra({ agents: { agent }, logger: false });
        if (source !== 'mastra') agent.__setPubSub(injected);
        const expected = source === 'owned' ? owned : source === 'injected' ? injected : mastra.pubsub;
        for (const candidate of [inner, agent, agent.__fork()]) {
          expect(candidate.getPubSub()?.__rawBus()).toBe(expected.__rawBus());
          expect(candidate.hasOwnPubSub()).toBe(source === 'owned');
        }
      }
    },
  );

  it.each(['plain', 'durable', 'evented'] as const)(
    'routes %s run frames with agent configuration taking precedence except on the evented engine',
    async engine => {
      getMock().on({ endpoint: 'chat' }, { content: 'Shared transport works.' });
      const custom = new EventEmitterPubSub();
      const shared = new EventEmitterPubSub();
      const inner = new Agent({
        id: `precedence-${engine}`,
        name: 'precedence',
        instructions: 'Answer briefly.',
        model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
        durable: true,
        pubsub: custom,
      });
      // Construct the native bus before wrapping to verify that wrapping preserves it.
      const originalBus = inner.__getStreamBus();
      const agent =
        engine === 'plain'
          ? inner
          : engine === 'evented'
            ? createEventedAgent({ agent: inner })
            : createDurableAgent({ agent: inner });
      new Mastra({
        agents: { agent },
        pubsub: shared,
        storage: new InMemoryStore(),
        logger: false,
      });
      const customPublish = vi.spyOn(custom, 'publish');
      const sharedPublish = vi.spyOn(shared, 'publish');
      expect(agent.__getStreamBus()).toBe(inner.__getStreamBus());
      expect(agent.__getStreamBus()).toBe(originalBus);
      for (const candidate of [agent, agent.__fork()]) {
        const run = await candidate.stream('Say something.');
        await ('output' in run ? run.output : run).consumeStream();
        const topic = AGENT_STREAM_TOPIC(run.runId);
        const transport = engine === 'evented' ? sharedPublish : customPublish;
        const other = engine === 'evented' ? customPublish : sharedPublish;
        await vi.waitFor(() =>
          expect(
            transport.mock.calls.some(([name, event]) => name === topic && event.type === AgentStreamEventTypes.FINISH),
          ).toBe(true),
        );
        expect(other.mock.calls.some(([name]) => name === topic)).toBe(false);
        const observed = await candidate.observe(run.runId);
        await observed.output.consumeStream();
        expect(await observed.output.text).toBe('Shared transport works.');
      }
    },
  );

  it.each(
    (['stream', 'generate'] as const).flatMap(method =>
      (['durable', 'evented', 'override'] as const).map(wrapper => ({ method, wrapper })),
    ),
  )('keeps direct native $method routing independent of an $wrapper wrapper', async ({ method, wrapper }) => {
    getMock().on({ endpoint: 'chat' }, { content: 'Independent transport.' });
    const nativePubsub = new EventEmitterPubSub();
    const wrapperPubsub = new EventEmitterPubSub();
    const sharedPubsub = new EventEmitterPubSub();
    const inner = new Agent({
      id: `isolated-${method}-${wrapper}`,
      name: 'isolated',
      instructions: 'Answer briefly.',
      model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
      durable: true,
      pubsub: nativePubsub,
    });
    const agent =
      wrapper === 'evented'
        ? createEventedAgent({ agent: inner })
        : createDurableAgent({ agent: inner, ...(wrapper === 'override' ? { pubsub: wrapperPubsub } : {}) });
    new Mastra({ agents: { inner, agent }, pubsub: sharedPubsub, storage: new InMemoryStore(), logger: false });
    const nativePublish = vi.spyOn(nativePubsub, 'publish');
    const wrapperPublish = vi.spyOn(wrapperPubsub, 'publish');
    const sharedPublish = vi.spyOn(sharedPubsub, 'publish');
    for (const candidate of [inner, inner.__fork()]) {
      const run = await candidate[method]('Say something.');
      if ('consumeStream' in run) await run.consumeStream();
      expect(await run.text).toBe('Independent transport.');
      const topic = AGENT_STREAM_TOPIC(run.runId);
      await vi.waitFor(() =>
        expect(
          nativePublish.mock.calls.some(
            ([name, event]) => name === topic && event.type === AgentStreamEventTypes.FINISH,
          ),
        ).toBe(true),
      );
      expect(wrapperPublish.mock.calls.some(([name]) => name === topic)).toBe(false);
      expect(sharedPublish.mock.calls.some(([name]) => name === topic)).toBe(false);
      const replay = await candidate.observe(run.runId);
      await replay.output.consumeStream();
      expect(await replay.output.text).toBe('Independent transport.');
    }
    const run = await agent.stream('Say something.');
    await run.output.consumeStream();
    const selected = wrapper === 'evented' ? sharedPublish : wrapper === 'override' ? wrapperPublish : nativePublish;
    await vi.waitFor(() =>
      expect(
        selected.mock.calls.some(
          ([name, event]) => name === AGENT_STREAM_TOPIC(run.runId) && event.type === AgentStreamEventTypes.FINISH,
        ),
      ).toBe(true),
    );
    const replay = await agent.observe(run.runId);
    await replay.output.consumeStream();
    expect(await replay.output.text).toBe('Independent transport.');
  });

  it('streams and replays an unregistered durable agent with streams disabled on the wrapped Agent', async () => {
    getMock().on({ endpoint: 'chat' }, { content: 'Standalone transport works.' });
    const inner = new Agent({
      id: 'standalone-streams',
      name: 'standalone',
      instructions: 'Answer briefly.',
      model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
      durable: false,
    });
    const agent = createDurableAgent({ agent: inner });
    expect(agent.__getStreamBus()).toBe(inner.__getStreamBus(true));
    const run = await agent.stream('Say something.');
    await run.output.consumeStream();
    const observed = await agent.observe(run.runId);
    await observed.output.consumeStream();
    expect(await observed.output.text).toBe('Standalone transport works.');
  });

  it.each(
    (['stream', 'generate'] as const).flatMap(method =>
      (['none', 'pubsub', 'cache', 'cleanupTimeoutMs', 'shouldCache'] as const).map(setting => ({ method, setting })),
    ),
  )(
    'preserves an in-flight native $method when wrapping with $setting settings',
    async ({ method, setting }) => {
      const override = setting !== 'none';
      let started!: () => void;
      const toolStarted = new Promise<void>(resolve => (started = resolve));
      let release!: () => void;
      const released = new Promise<void>(resolve => (release = resolve));
      getMock().on(
        { endpoint: 'chat', hasToolResult: false },
        {
          toolCalls: [{ id: 'call_live', name: 'wait', arguments: {} }],
        },
      );
      getMock().on({ endpoint: 'chat', hasToolResult: true }, { content: 'Live wrapping works.' });
      const oldPubsub = new EventEmitterPubSub();
      const newPubsub = new EventEmitterPubSub();
      const inner = new Agent({
        id: 'live-wrap',
        name: 'live-wrap',
        instructions: 'Use the tool.',
        model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
        durable: true,
        pubsub: oldPubsub,
        tools: {
          wait: createTool({
            id: 'wait',
            description: 'Wait for release',
            inputSchema: z.object({}),
            execute: async () => {
              started();
              await released;
              return 'released';
            },
          }),
        },
      });
      const warn = vi.spyOn(inner.__getLogger(), 'warn').mockImplementation(() => {});
      const oldPublish = vi.spyOn(oldPubsub, 'publish');
      const newPublish = vi.spyOn(newPubsub, 'publish');
      const runId = `live-wrap-${method}-${override}`;
      const running =
        method === 'stream'
          ? inner.stream('Use the tool.', { runId }).then(async output => {
              await output.consumeStream();
              return output.text;
            })
          : inner.generate('Use the tool.', { runId }).then(output => output.text);
      await toolStarted;
      const bus = inner.__getStreamBus()!;
      const nativeCache = bus.cache;
      const nativeCleanupTimeout = bus.cleanupTimeoutMs;
      const before = await inner.observe(runId);
      const beforeChunks = (async () => {
        const chunks = [];
        for await (const chunk of before.fullStream) chunks.push(chunk);
        return chunks;
      })();
      let sameBus = false;
      let afterChunks: typeof beforeChunks | undefined;
      const settings = {
        pubsub: newPubsub,
        cache: new InMemoryServerCache(),
        cleanupTimeoutMs: 0,
        shouldCache: vi.fn(() => true),
      };
      const wrapper = createDurableAgent({
        agent: inner,
        ...(setting === 'none' ? {} : { [setting]: settings[setting] }),
      });
      try {
        sameBus = wrapper.__getStreamBus() === bus;
        expect(inner.__getStreamBus()).toBe(bus);
        {
          const after = await inner.observe(runId);
          afterChunks = (async () => {
            const chunks = [];
            for await (const chunk of after.fullStream) chunks.push(chunk);
            return chunks;
          })();
        }
      } finally {
        release();
      }
      expect(await running).toBe('Live wrapping works.');
      for (const chunks of [await beforeChunks, ...(afterChunks ? [await afterChunks] : [])]) {
        expect(chunks.at(-1)?.type).toBe('finish');
        expect(chunks.some(chunk => chunk.type === 'tool-result')).toBe(true);
        expect(
          chunks
            .filter(chunk => chunk.type === 'text-delta')
            .map(chunk => chunk.payload.text)
            .join(''),
        ).toBe('Live wrapping works.');
      }
      expect(sameBus).toBe(!override);
      expect(warn).not.toHaveBeenCalled();
      expect(
        oldPublish.mock.calls.some(
          ([topic, event]) => topic === AGENT_STREAM_TOPIC(runId) && event.type === AgentStreamEventTypes.FINISH,
        ),
      ).toBe(true);
      expect(newPublish.mock.calls.some(([topic]) => topic === AGENT_STREAM_TOPIC(runId))).toBe(false);
      const next = await wrapper.stream('Use the tool.');
      await next.output.consumeStream();
      expect(await next.output.text).toBe('Live wrapping works.');
      const nextPublish = setting === 'pubsub' ? newPublish : oldPublish;
      await vi.waitFor(() =>
        expect(
          nextPublish.mock.calls.some(
            ([topic, event]) => topic === AGENT_STREAM_TOPIC(next.runId) && event.type === AgentStreamEventTypes.FINISH,
          ),
        ).toBe(true),
      );
      const replay = await wrapper.observe(next.runId);
      await replay.output.consumeStream();
      expect(await replay.output.text).toBe('Live wrapping works.');
      if (setting === 'cache') expect(wrapper.cache).toBe(settings.cache);
      if (setting === 'cleanupTimeoutMs') expect(wrapper.cleanupTimeoutMs).toBe(0);
      if (setting === 'shouldCache') expect(settings.shouldCache).toHaveBeenCalled();
      const policyCalls = settings.shouldCache.mock.calls.length;
      const native = await inner.stream('Use the tool.');
      await native.consumeStream();
      expect(await native.text).toBe('Live wrapping works.');
      expect(bus.cache).toBe(nativeCache);
      expect(bus.cleanupTimeoutMs).toBe(nativeCleanupTimeout);
      expect(settings.shouldCache.mock.calls).toHaveLength(policyCalls);
      await vi.waitFor(() =>
        expect(
          oldPublish.mock.calls.some(
            ([topic, event]) =>
              topic === AGENT_STREAM_TOPIC(native.runId) && event.type === AgentStreamEventTypes.FINISH,
          ),
        ).toBe(true),
      );
      expect(newPublish.mock.calls.some(([topic]) => topic === AGENT_STREAM_TOPIC(native.runId))).toBe(false);
      const nativeReplay = await inner.observe(native.runId);
      await nativeReplay.output.consumeStream();
      expect(await nativeReplay.output.text).toBe('Live wrapping works.');
      warn.mockRestore();
    },
    15_000,
  );

  it('aborts an existing observer on its original transport after wrapping with another pubsub', async () => {
    let started!: () => void;
    const toolStarted = new Promise<void>(resolve => (started = resolve));
    let release!: () => void;
    const released = new Promise<void>(resolve => (release = resolve));
    let toolSignal: AbortSignal | undefined;
    getMock().on(
      { endpoint: 'chat', hasToolResult: false },
      { toolCalls: [{ id: 'call_abort_wrap', name: 'wait', arguments: {} }] },
    );
    getMock().on({ endpoint: 'chat', hasToolResult: true }, { content: 'Released.' });
    const inner = new Agent({
      id: 'observe-abort-wrap',
      name: 'observe-abort-wrap',
      instructions: 'Use the tool.',
      model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
      durable: true,
      pubsub: new EventEmitterPubSub(),
      tools: {
        wait: createTool({
          id: 'wait',
          description: 'Wait for release',
          inputSchema: z.object({}),
          execute: async (_input, context) => {
            toolSignal = context?.abortSignal;
            started();
            await released;
            return 'released';
          },
        }),
      },
    });
    const running = await inner.stream('Use the tool.');
    const consuming = running.consumeStream();
    await toolStarted;
    const observer = await inner.observe(running.runId);
    const observing = observer.output.consumeStream();
    createDurableAgent({ agent: inner, pubsub: new EventEmitterPubSub() });
    try {
      await observer.abort();
      await vi.waitFor(() => expect(toolSignal?.aborted).toBe(true));
    } finally {
      release();
      await consuming;
      await observing;
    }
    expect(await observer.output.finishReason).toBe('aborted');
  });

  it.each(['pubsub', 'cache', 'cleanupTimeoutMs', 'shouldCache'] as const)(
    'does not warn when an idle Agent is wrapped with %s',
    setting => {
      const inner = new Agent({
        id: 'idle-wrap',
        name: 'idle-wrap',
        instructions: 'Answer briefly.',
        durable: true,
        model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
      });
      const warn = vi.spyOn(inner.__getLogger(), 'warn').mockImplementation(() => {});
      const settings = {
        pubsub: new EventEmitterPubSub(),
        cache: false as const,
        cleanupTimeoutMs: 0,
        shouldCache: () => false,
      };
      createDurableAgent({ agent: inner, [setting]: settings[setting] });
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    },
  );

  it('keeps the private bus while unregistered', () => {
    const makeAgent = () =>
      new Agent({
        id: 'durable-bus',
        name: 'durable-bus',
        instructions: 'x',
        model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
      });
    const shared = new EventEmitterPubSub();
    const raw = (bus: PubSub) => (bus instanceof CachingPubSub ? bus.getInner() : bus).__rawBus();

    const standalone = createDurableAgent({ agent: makeAgent() });
    expect(raw(standalone.pubsub)).not.toBe(shared.__rawBus());
  });

  it('publishes and replays wrapper and fork runs on the wrapper pubsub instead of the Agent or Mastra pubsub', async () => {
    getMock().on({ endpoint: 'chat' }, { content: 'Wrapper transport wins.' });
    const agentPubsub = new EventEmitterPubSub();
    const wrapperPubsub = new EventEmitterPubSub();
    const mastraPubsub = new EventEmitterPubSub();
    const inner = new Agent({
      id: 'wrapper-precedence',
      name: 'wrapper-precedence',
      instructions: 'Answer briefly.',
      model: createOpenAI({ apiKey: 'aimock-test-key', baseURL: `${getMock().url}/v1` })(SCENARIO_MODEL_ID),
      pubsub: agentPubsub,
    });
    const agent = createDurableAgent({ agent: inner, pubsub: wrapperPubsub });
    new Mastra({ agents: { agent }, pubsub: mastraPubsub, storage: new InMemoryStore(), logger: false });
    const wrapperPublish = vi.spyOn(wrapperPubsub, 'publish');
    const agentPublish = vi.spyOn(agentPubsub, 'publish');
    const mastraPublish = vi.spyOn(mastraPubsub, 'publish');

    for (const candidate of [agent, agent.__fork()]) {
      const run = await candidate.stream('Say something.');
      await run.output.consumeStream();
      expect(await run.output.text).toBe('Wrapper transport wins.');
      const topic = AGENT_STREAM_TOPIC(run.runId);
      await vi.waitFor(() =>
        expect(
          wrapperPublish.mock.calls.some(
            ([name, event]) => name === topic && event.type === AgentStreamEventTypes.FINISH,
          ),
        ).toBe(true),
      );
      expect(agentPublish.mock.calls.some(([name]) => name === topic)).toBe(false);
      expect(mastraPublish.mock.calls.some(([name]) => name === topic)).toBe(false);
      const observed = await candidate.observe(run.runId);
      await observed.output.consumeStream();
      expect(await observed.output.text).toBe('Wrapper transport wins.');
    }
  });
});

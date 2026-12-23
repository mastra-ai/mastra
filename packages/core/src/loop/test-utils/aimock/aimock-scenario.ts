import { createOpenAI } from '@ai-sdk/openai-v5';
import { LLMock } from '@copilotkit/aimock';
import type { ChatCompletionRequest } from '@copilotkit/aimock';
import { afterAll, afterEach, beforeAll, describe } from 'vitest';
import { Agent } from '../../../agent';
import { createDurableAgent, createEventedAgent } from '../../../agent/durable';
import { assembleAgentFromFsEntry } from '../../../agent/fs-routing';
import { isDurableAgentLike } from '../../../agent/types';
import { EventEmitterPubSub } from '../../../events';
import { Mastra } from '../../../mastra';
import { InMemoryStore } from '../../../storage';
import type { MastraCompositeStore } from '../../../storage';
import type { MastraModelOutput } from '../../../stream/base/output';
import type { ChunkType } from '../../../stream/types';
import { deepMerge } from '../../../utils';
import type {
  EngineVariant,
  LoopScenarioResult,
  RunApprovalScenarioOptions,
  RunLoopScenarioOptions,
  ScenarioEngineHost,
} from './types';
import { ALL_ENGINE_VARIANTS, isDurableEngineVariant, nativeExecutionEngine, SCENARIO_MODEL_ID } from './types';

export { isDurableEngineVariant } from './types';

/**
 * A durable run rejects per-call options it can't carry to another process, so on a durable engine the harness hands
 * them to the agent through `defaultOptions` instead, merged over the scenario's own defaults the way a call would be.
 */
function withRunOptionsAsDefaults(
  defaultOptions: RunLoopScenarioOptions['defaultOptions'],
  runOptions: Record<string, unknown>,
): RunLoopScenarioOptions['defaultOptions'] {
  if (!Object.keys(runOptions).length) return defaultOptions;
  if (typeof defaultOptions === 'function') {
    return async args => deepMerge((await defaultOptions(args)) ?? {}, runOptions);
  }
  return deepMerge(defaultOptions ?? {}, runOptions);
}

/**
 * The run options of the latest `runLoopScenario` call on each durable shared agent, by agent id. A shared agent is
 * built before its calls, so its `defaultOptions` reads them from here. The instance from
 * {@link createSharedAgentInAnotherProcess} has the same id, so it reads the same options, as the same code would.
 */
const sharedRunOptions = new Map<string, Record<string, unknown>>();

function withSharedRunOptionsAsDefaults(
  defaultOptions: RunLoopScenarioOptions['defaultOptions'],
  agentId: string,
): RunLoopScenarioOptions['defaultOptions'] {
  sharedRunOptions.set(agentId, {});
  return async args => {
    const base = typeof defaultOptions === 'function' ? await defaultOptions(args) : defaultOptions;
    return deepMerge(base ?? {}, sharedRunOptions.get(agentId) ?? {});
  };
}

/**
 * Whether a tool result appears anywhere in the request. AIMock's `hasToolResult`
 * only looks at messages after the last `user` message, so scenarios that add a
 * user-role message after a tool round (signals, queued messages, request
 * processors) must match on the whole conversation instead.
 */
export function anyToolResult(req: ChatCompletionRequest): boolean {
  return req.messages.some(message => message.role === 'tool');
}

/**
 * Start a shared AIMock server for the lifetime of a test suite and wire its
 * vitest lifecycle hooks.
 *
 * One HTTP server is reused across the whole suite (an AIMock server per test
 * is slow). Between tests we reset fixtures and the captured request journal so
 * each scenario starts from a clean slate.
 *
 * Returns a getter — call it inside a test to access the live {@link LLMock}.
 */
export function useLoopScenarioAimock(): () => LLMock {
  let mock: LLMock | undefined;

  beforeAll(async () => {
    // port: 0 -> ephemeral port, avoids cross-suite port collisions.
    mock = new LLMock({ port: 0 });
    await mock.start();
  });

  afterEach(() => {
    // Drop scenario-specific fixtures and captured requests, but keep the
    // server (and its port) alive for the next test in the suite.
    mock?.clearFixtures();
    mock?.clearRequests();
    mock?.resetMatchCounts();
  });

  afterAll(async () => {
    await mock?.stop();
    mock = undefined;
  });

  return () => {
    if (!mock) {
      throw new Error('AIMock server is not running. Did you call useLoopScenarioAimock() at suite scope?');
    }
    return mock;
  };
}

let scenarioAgentCounter = 0;

let engineHost: ScenarioEngineHost | undefined;

/**
 * Run every `describeForAllEngines` scenario on an engine that lives outside core (e.g. Inngest).
 * Call from a vitest setup file in the package that provides the engine.
 */
export function setScenarioEngineHost(host: ScenarioEngineHost | undefined): void {
  engineHost = host;
}

/** The external engine host registered by {@link setScenarioEngineHost}, if any. */
export function getScenarioEngineHost(): ScenarioEngineHost | undefined {
  return engineHost;
}

function wrapForEngine(
  agent: any,
  engine: EngineVariant,
  pubsub?: any,
  streamReplay?: false,
  storageVersion?: 1 | 2,
): any {
  const replay = {
    ...(streamReplay === false ? { cache: false as const } : {}),
    ...(storageVersion ? { storageVersion } : {}),
  };
  if (engine === 'durable') return createDurableAgent({ agent, ...replay });
  if (engine === 'evented') return createEventedAgent({ agent, pubsub, ...replay });
  if (engineHost && engine === engineHost.engine) return engineHost.wrapAgent(agent);
  return agent;
}

/**
 * Create a shared agent/mastra pair that persists across multiple
 * `runLoopScenario` calls. Use for suspend/resume scenarios where the same
 * agent+storage must survive across calls.
 *
 * Pass the result to `runLoopScenario` via the `sharedAgent` option:
 * ```ts
 * const shared = await createSharedAgent(getMock(), { tools: { myTool } });
 * await runLoopScenario({ llm: getMock(), ..., sharedAgent: shared });
 * await runLoopScenario({ llm: getMock(), ..., sharedAgent: shared });
 * ```
 */
export async function createSharedAgent(
  llm: LLMock,
  opts: Pick<
    RunLoopScenarioOptions,
    | 'tools'
    | 'signals'
    | 'instructions'
    | 'memory'
    | 'workspace'
    | 'agents'
    | 'workflows'
    | 'agentBackgroundTasks'
    | 'goal'
    | 'backgroundTasks'
    | 'model'
    | 'errorProcessors'
    | 'defaultOptions'
    | 'runHooks'
    | 'mastraRunHooks'
    | 'pubsub'
    | 'cache'
    | 'streamReplay'
    | 'storageVersion'
    | 'observability'
    | 'tracingPolicy'
    | 'engine'
    | 'inputProcessors'
  > = {},
): Promise<{ agent: Agent; mastra: any }> {
  // Shared agents are resumed across calls, and a resumed run only sees
  // processors registered on the agent, so always put inputProcessors there.
  return buildScenarioAgent({ llm, ...opts, inputProcessorsOnAgent: true, shared: true });
}

/**
 * The agent of `shared` as another process sees it: a second {@link Mastra} instance with the same agent id and
 * storage and its own pubsub, so it can resume the runs `shared` parked but holds none of their in-process state.
 * Pass the same `opts` that built `shared`.
 */
export async function createSharedAgentInAnotherProcess(
  llm: LLMock,
  shared: { agent: Agent; mastra: any },
  opts: Omit<Parameters<typeof createSharedAgent>[1], 'pubsub'> = {},
): Promise<{ agent: Agent; mastra: any }> {
  return buildScenarioAgent({
    llm,
    ...opts,
    inputProcessorsOnAgent: true,
    shared: true,
    agentId: shared.agent.id,
    storage: shared.mastra.getStorage(),
    pubsub: new EventEmitterPubSub(),
  });
}

/**
 * Build an {@link Agent} backed by a real OpenAI v5 provider pointed at the
 * in-test AIMock server, registered on a {@link Mastra} instance with storage
 * so suspend/resume (tool approval) works.
 *
 * When `engine === 'durable'`, wraps the agent with `createDurableAgent` and
 * moves stream-level inputProcessors onto the agent constructor.
 */
async function buildScenarioAgent({
  llm,
  tools,
  signals,
  instructions,
  memory,
  workspace,
  agents,
  workflows,
  agentBackgroundTasks,
  goal,
  backgroundTasks,
  startWorkers,
  model,
  errorProcessors,
  defaultOptions: scenarioDefaultOptions,
  runHooks,
  mastraRunHooks,
  pubsub,
  cache,
  streamReplay,
  storageVersion,
  observability,
  server,
  engine,
  inputProcessors,
  fsRouted,
  maxRetries,
  inputProcessorsOnAgent,
  agentOutputProcessors,
  tracingPolicy,
  shared,
  agentId: sharedAgentId,
  storage,
}: {
  inputProcessorsOnAgent?: boolean;
  /** Built for several `runLoopScenario` calls, which hand it their run options on a durable engine. */
  shared?: boolean;
  /** Reuse an existing agent's id, for a second instance that resumes its runs. */
  agentId?: string;
  /** Reuse an existing instance's storage, for a second instance that resumes its runs. */
  storage?: MastraCompositeStore;
} & Pick<
  RunLoopScenarioOptions,
  | 'llm'
  | 'tools'
  | 'signals'
  | 'instructions'
  | 'memory'
  | 'workspace'
  | 'agents'
  | 'workflows'
  | 'agentBackgroundTasks'
  | 'goal'
  | 'backgroundTasks'
  | 'startWorkers'
  | 'model'
  | 'errorProcessors'
  | 'defaultOptions'
  | 'runHooks'
  | 'mastraRunHooks'
  | 'pubsub'
  | 'cache'
  | 'streamReplay'
  | 'storageVersion'
  | 'observability'
  | 'server'
  | 'engine'
  | 'inputProcessors'
  | 'fsRouted'
  | 'maxRetries'
  | 'agentOutputProcessors'
  | 'tracingPolicy'
>): Promise<{ agent: any; mastra: any }> {
  const openai = createOpenAI({
    apiKey: 'aimock-test-key',
    baseURL: `${llm.url.replace(/\/+$/, '')}/v1`,
  });

  // Unique id per run so repeated scenarios in one suite don't collide on the
  // Mastra agent registry.
  const agentId = sharedAgentId ?? `aimock-loop-scenario-agent-${++scenarioAgentCounter}`;
  const defaultOptions =
    shared && isDurableEngineVariant(engine)
      ? withSharedRunOptionsAsDefaults(scenarioDefaultOptions, agentId)
      : scenarioDefaultOptions;

  // Use dynamic model function if provided, otherwise use default AIMock-backed model
  const modelConfig = model ?? openai(SCENARIO_MODEL_ID);

  const defaultInstructions = 'You are a test agent driven by scripted AIMock responses.';

  // The `'fs'` variant assembles the agent via file-system routing; the explicit
  // `fsRouted` flag is kept as an alias so a single scenario can opt in without
  // running across the whole engine matrix.
  const isFs = engine === 'fs' || fsRouted === true;
  const executionEngine = nativeExecutionEngine(engine);
  const durable = executionEngine
    ? {
        executionEngine,
        ...(streamReplay === false ? { cache: false as const } : {}),
        ...(storageVersion ? { storageVersion } : {}),
      }
    : streamReplay === false && !isDurableEngineVariant(engine)
      ? { cache: false as const }
      : undefined;

  let agent: any;
  if (isFs) {
    // Build the agent exactly as the bundler would for an `agents/<name>/`
    // directory: a partial `config.ts` plus `instructions.md` and `tools/*`.
    // This proves a file-routed agent runs identically through the real loop.
    if (typeof instructions === 'function') {
      throw new Error("the 'fs' agent variant requires a static `instructions` string (the instructions.md body).");
    }
    if (typeof tools === 'function') {
      throw new Error("the 'fs' agent variant requires static `tools` (one file per tool under tools/).");
    }
    const fsTools = tools
      ? Object.entries(tools as Record<string, any>).map(([key, tool]) => ({ key, tool }))
      : undefined;
    agent = assembleAgentFromFsEntry({
      name: agentId,
      config: {
        model: modelConfig,
        ...(signals ? { signals } : {}),
        ...(memory ? { memory } : {}),
        ...(workspace ? { workspace } : {}),
        ...(agents ? { agents } : {}),
        ...(workflows ? { workflows } : {}),
        ...(agentBackgroundTasks ? { backgroundTasks: agentBackgroundTasks } : {}),
        ...(goal ? { goal } : {}),
        ...(errorProcessors ? { errorProcessors } : {}),
        ...(defaultOptions ? { defaultOptions } : {}),
        ...(runHooks ? { runHooks } : {}),
        ...(maxRetries === undefined ? {} : { maxRetries }),
        ...(inputProcessorsOnAgent && inputProcessors ? { inputProcessors } : {}),
        ...(agentOutputProcessors ? { outputProcessors: agentOutputProcessors } : {}),
        ...(durable ? { durable } : {}),
        ...(tracingPolicy ? { options: { tracingPolicy } } : {}),
      },
      instructionsMd: (instructions as string | undefined) ?? defaultInstructions,
      ...(fsTools ? { tools: fsTools } : {}),
    });
  } else {
    agent = new Agent({
      id: agentId,
      name: 'AIMock Loop Scenario Agent',
      instructions: instructions ?? defaultInstructions,
      model: modelConfig,
      ...(tools ? { tools } : {}),
      ...(signals ? { signals } : {}),
      ...(memory ? { memory } : {}),
      ...(workspace ? { workspace } : {}),
      ...(agents ? { agents } : {}),
      ...(workflows ? { workflows } : {}),
      ...(agentBackgroundTasks ? { backgroundTasks: agentBackgroundTasks } : {}),
      ...(goal ? { goal } : {}),
      ...(errorProcessors ? { errorProcessors } : {}),
      ...(defaultOptions ? { defaultOptions } : {}),
      ...(runHooks ? { runHooks } : {}),
      ...(maxRetries === undefined ? {} : { maxRetries }),
      ...(agentOutputProcessors ? { outputProcessors: agentOutputProcessors } : {}),
      ...(durable ? { durable } : {}),
      ...(tracingPolicy ? { options: { tracingPolicy } } : {}),
      // For durable engines, inputProcessors must be on the agent constructor
      // (not yet supported as call-time options for durable); outputProcessors
      // are forwarded at call-time via preparation.ts.
      ...((isDurableEngineVariant(engine) || inputProcessorsOnAgent) && inputProcessors ? { inputProcessors } : {}),
    });
  }

  // The evented engine publishes on `mastra.pubsub` and the agent's stream
  // follows it (source-follower wiring at registration). Share one bus between
  // the agent and the Mastra host, mirroring the evented conformance leg.
  const eventedPubsub =
    engine === 'evented' || executionEngine === 'evented' ? (pubsub ?? new EventEmitterPubSub()) : undefined;

  // Wrap with the durable/evented wrapper for those engine variants
  const registrableAgent = wrapForEngine(agent, engine ?? 'normal', eventedPubsub, streamReplay, storageVersion);

  // An external engine's worker resolves agents from the host's Mastra, so register there.
  if (engineHost && engine === engineHost.engine) {
    const hostMastra = engineHost.getMastra();
    if (mastraRunHooks && !engineHost.setMastraRunHooks) {
      throw new Error(`The ${engine} scenario host can't set Mastra run hooks`);
    }
    engineHost.setMastraRunHooks?.(mastraRunHooks, agentId);
    // Remote-engine scenarios execute against the host, including their real exporters.
    const instance = observability?.getDefaultInstance();
    const exporter = instance?.getExporters()[0];
    if (instance && exporter && observability) {
      if (!hostMastra.observability.getDefaultInstance()) {
        // registerExporter bootstraps a no-op host by registering its own
        // "default" name. Free that alias on the supplied entrypoint first.
        observability.unregisterInstance('default');
        hostMastra.registerExporter(exporter, instance, observability);
      } else {
        hostMastra.observability.registerInstance(agentId, instance, true);
      }
      // Registration above may happen after the host's initial context setup.
      // Initialize the scenario's exporters against the actual worker storage.
      observability.setMastraContext({ mastra: hostMastra });
    }
    hostMastra.addAgent(registrableAgent, agentId);
    return { agent: hostMastra.getAgent(agentId), mastra: hostMastra };
  }

  // Registering the agent on a Mastra instance with storage is required for the
  // suspended snapshot rows that approveToolCall/declineToolCall resume from.
  // For the fs variant, register through the real file-routing path
  // (`__registerFsAgents`) instead of the constructor map, so the scenario
  // exercises exactly how the bundler injects file-based agents.
  const mastra = new Mastra({
    agents: isFs ? {} : { [agentId]: registrableAgent as any },
    logger: false,
    storage: storage ?? new InMemoryStore(),
    ...(backgroundTasks ? { backgroundTasks } : {}),
    ...(eventedPubsub ? { pubsub: eventedPubsub } : pubsub ? { pubsub } : {}),
    ...(cache ? { cache } : {}),
    ...(observability ? { observability } : {}),
    ...(server ? { server } : {}),
    ...(mastraRunHooks ? { runHooks: mastraRunHooks } : {}),
  });

  if (isFs) {
    mastra.__registerFsAgents({ [agentId]: registrableAgent as any });
  }

  // Start workers if background tasks are enabled (unless the scenario opts
  // out to keep dispatched tasks deterministically pending).
  if (backgroundTasks?.enabled && startWorkers !== false) {
    await mastra.startWorkers();
  }

  return { agent: mastra.getAgent(agentId), mastra };
}

/**
 * Run a single scripted loop scenario against the AIMock server.
 *
 * Builds a real OpenAI v5 provider pointed at the in-test AIMock HTTP server
 * (via `baseURL`), constructs an {@link Agent} with the scenario's tools, runs
 * the prompt through the agentic loop, fully consumes the stream, and returns
 * both the emitted loop output and the per-turn requests AIMock captured.
 *
 * This mirrors how mastracode's e2e controller routes the real provider at AIMock
 * through `OPENAI_BASE_URL`, but stays in `packages/core` and asserts on loop
 * output instead of TUI screen text.
 */
export async function runLoopScenario(opts: RunLoopScenarioOptions): Promise<LoopScenarioResult> {
  const {
    llm,
    fixtures,
    prompt,
    tools,
    signals,
    instructions,
    stopWhen,
    maxSteps,
    isTaskComplete,
    structuredOutput,
    activeTools,
    outputProcessors,
    maxProcessorRetries,
    requireToolApproval,
    autoResumeSuspendedTools,
    closeOnSuspend,
    inputProcessors,
    prepareStep,
    transform,
    memory,
    threadId,
    resourceId,
    memoryOptions,
    onTitleGenerated,
    workspace,
    agents,
    workflows,
    requestContext,
    collectChunks,
    expectStreamError,
    manualStreamConsumption,
    backgroundTasks,
    startWorkers,
    streamUntilIdle,
    agentBackgroundTasks,
    goal,
    objective,
    onIterationComplete,
    clientTools,
    toolChoice,
    model,
    delegation,
    abortSignal,
    providerOptions,
    modelSettings,
    maxRetries,
    agentOutputProcessors,
    toolsets,
    errorProcessors,
    onError,
    onChunk,
    onStepFinish,
    onFinish,
    savePerStep,
    actor,
    defaultOptions,
    runHooks,
    mastraRunHooks,
    hooks,
    sharedAgent,
    pubsub,
    cache,
    observability,
    server,
    engine = 'normal',
    fsRouted,
    tracingPolicy,
    storageVersion,
  } = opts;

  fixtures(llm);

  const isDurable = isDurableEngineVariant(engine);
  const runOptions = {
    ...(stopWhen ? { stopWhen } : {}),
    ...(outputProcessors ? { outputProcessors } : {}),
    ...(requireToolApproval !== undefined ? { requireToolApproval } : {}),
    // Pass the scenario's error processors with the run so they form the complete list. Without
    // this, the agent's constructor list is the base and the shared stability defaults are added
    // after it, which would add retries these scenarios do not expect.
    ...(errorProcessors ? { errorProcessors } : {}),
    ...(prepareStep ? { prepareStep } : {}),
    ...(transform ? { transform } : {}),
    ...(delegation ? { delegation } : {}),
    ...(hooks ? { hooks } : {}),
    ...(onIterationComplete ? { onIterationComplete } : {}),
    ...(isTaskComplete ? { isTaskComplete } : {}),
  };
  // On a durable engine, agents the harness built read these from their defaultOptions. A shared agent the scenario
  // built itself gets them with the call, which a durable run rejects for the ones it can't carry.
  const runOptionsAsDefaults = isDurable && (!sharedAgent || sharedRunOptions.has(sharedAgent.agent.id));
  if (runOptionsAsDefaults && sharedAgent) sharedRunOptions.set(sharedAgent.agent.id, runOptions);

  // Use shared agent/mastra if provided (for suspend/resume flows across calls),
  // otherwise build a fresh one.
  let agent: any;
  let mastra: any;
  if (sharedAgent) {
    // Wrapper variants may need to wrap a shared plain agent on the first call.
    const sharedIsRealDurableWrapper =
      isDurableAgentLike(sharedAgent.agent) && (sharedAgent.agent as any).agent !== sharedAgent.agent;
    const nativeEngine = nativeExecutionEngine(engine);
    if (nativeEngine && sharedAgent.agent.__getExecutionEnginePolicy?.() !== nativeEngine) {
      throw new Error(`Build the shared scenario agent with engine: '${engine}'.`);
    }
    if (!nativeEngine && isDurableEngineVariant(engine) && !sharedIsRealDurableWrapper) {
      // sharedAgent provides a regular Agent on the first call; wrap it for
      // the durable/evented engine and re-register on the Mastra instance so
      // .getAgent() returns the wrapper.  On subsequent calls
      // (e.g. resume), the agent is already wrapped — skip re-wrapping to
      // preserve the run registry across calls.
      const durableWrapper = wrapForEngine(sharedAgent.agent, engine, undefined, undefined, storageVersion);
      const agentId = sharedAgent.agent.name;
      // An external engine's worker looks the agent up on the host's Mastra, so move it there.
      if (engineHost && engine === engineHost.engine) sharedAgent.mastra = engineHost.getMastra();
      sharedAgent.mastra.removeAgent(agentId);
      sharedAgent.mastra.addAgent(durableWrapper as any, agentId);
      agent = sharedAgent.mastra.getAgent(agentId);
      // Mutate sharedAgent so subsequent calls see the wrapped version
      sharedAgent.agent = agent;
      mastra = sharedAgent.mastra;
    } else {
      agent = sharedAgent.agent;
      mastra = sharedAgent.mastra;
    }
  } else {
    const built = await buildScenarioAgent({
      llm,
      tools,
      signals,
      instructions,
      memory,
      workspace,
      agents,
      workflows,
      agentBackgroundTasks,
      goal,
      backgroundTasks,
      startWorkers,
      model,
      errorProcessors,
      defaultOptions: runOptionsAsDefaults ? withRunOptionsAsDefaults(defaultOptions, runOptions) : defaultOptions,
      runHooks,
      mastraRunHooks,
      pubsub,
      cache,
      observability,
      server,
      engine,
      inputProcessors,
      fsRouted,
      maxRetries,
      agentOutputProcessors,
      tracingPolicy,
      storageVersion,
    });
    agent = built.agent;
    mastra = built.mastra;
  }

  // Set objective before streaming if provided (for goal scenarios)
  if (objective && threadId && resourceId) {
    await agent.setObjective(objective, { threadId, resourceId });
  }

  const memoryOption =
    memory && threadId
      ? {
          memory: {
            thread: threadId,
            ...(resourceId ? { resource: resourceId } : {}),
            ...(memoryOptions ? { options: memoryOptions } : {}),
            ...(onTitleGenerated ? { onTitleGenerated } : {}),
          },
        }
      : {};

  // For durable engines (durable/evented), only pass options that
  // DurableAgentStreamOptions supports. inputProcessors are on the agent
  // constructor, not call-time options.
  const streamOptions = {
    ...(runOptionsAsDefaults ? {} : runOptions),
    ...(maxSteps ? { maxSteps } : {}),
    // Durable needs maxSteps as a fallback when stopWhen was the only bound
    ...(!maxSteps && stopWhen && isDurable ? { maxSteps: 10 } : {}),
    ...(structuredOutput ? { structuredOutput } : {}),
    ...(activeTools ? { activeTools } : {}),
    ...(maxProcessorRetries !== undefined ? { maxProcessorRetries } : {}),
    ...(autoResumeSuspendedTools !== undefined ? { autoResumeSuspendedTools } : {}),
    ...(closeOnSuspend !== undefined && isDurable ? { closeOnSuspend } : {}),
    ...(inputProcessors && !isDurable ? { inputProcessors } : {}),
    ...(requestContext ? { requestContext } : {}),
    ...(opts.tracingOptions ? { tracingOptions: opts.tracingOptions } : {}),
    ...(onStepFinish ? { onStepFinish } : {}),
    ...(onFinish ? { onFinish } : {}),
    ...(onError ? { onError } : {}),
    ...(onChunk && !isDurable ? { onChunk } : {}),
    ...(savePerStep !== undefined ? { savePerStep } : {}),
    ...(actor ? { actor } : {}),
    ...(abortSignal ? { abortSignal } : {}),
    ...(providerOptions ? { providerOptions } : {}),
    ...(modelSettings ? { modelSettings } : {}),
    ...(toolsets ? { toolsets } : {}),
    ...(clientTools ? { clientTools } : {}),
    ...(toolChoice ? { toolChoice } : {}),
    ...memoryOption,
  };

  const rawResult = streamUntilIdle
    ? await agent.streamUntilIdle(prompt, streamOptions)
    : await agent.stream(prompt, streamOptions);
  const output: MastraModelOutput<unknown> = rawResult.output ?? rawResult;
  const fullStream = rawResult.fullStream;

  // Drain the stream so every loop turn (and every AIMock request) completes
  // before we hand back the captured journal.
  let chunks: ChunkType[] | undefined;
  let suspendedDuringDrain = false;
  let streamError: unknown;
  let streamErrored = false;
  if (manualStreamConsumption) {
    // Skip consumption — test will manually drain the stream after publishing events.
  } else if (collectChunks) {
    chunks = [];
    try {
      for await (const chunk of fullStream as AsyncIterable<ChunkType>) {
        chunks.push(chunk);
        // Durable streams stay open after suspension (no FINISH event fires).
        // Break out so the harness returns and the test can call resume.
        if (isDurable && (chunk.type === 'tool-call-suspended' || chunk.type === 'tool-call-approval')) {
          suspendedDuringDrain = true;
          break;
        }
      }
    } catch (error) {
      streamError = error;
      streamErrored = true;
    }
  } else if (isDurable) {
    // Durable: drain via fullStream iteration
    try {
      for await (const chunk of fullStream as AsyncIterable<ChunkType>) {
        // Durable streams stay open after suspension — break so the harness returns.
        if (chunk.type === 'tool-call-suspended' || chunk.type === 'tool-call-approval') {
          suspendedDuringDrain = true;
          break;
        }
      }
    } catch (error) {
      streamError = error;
      streamErrored = true;
    }
  } else {
    // consumeStream resolves on a failed drain and only reports it through onError.
    await output.consumeStream({
      onError: error => {
        streamError = error;
        streamErrored = true;
      },
    });
  }

  if (!suspendedDuringDrain && !manualStreamConsumption) await opts.afterStream?.();

  // Clean up durable resources — but NOT when the stream was suspended or
  // the test wants to consume the stream manually (e.g. streamUntilIdle tests
  // that publish bg-task events after runLoopScenario returns).
  if (isDurable && rawResult.cleanup && !suspendedDuringDrain && !manualStreamConsumption) {
    rawResult.cleanup();
  }

  if (streamErrored && !expectStreamError) {
    throw new Error(
      `runLoopScenario: stream failed while draining (set expectStreamError if the scenario triggers this on purpose): ${String(streamError)}`,
      { cause: streamError },
    );
  }

  return {
    output,
    requests: llm.getRequests(),
    llm,
    ...(chunks ? { chunks } : {}),
    ...(streamErrored ? { streamError } : {}),
    agent,
    mastra,
  };
}

/**
 * Options for skipping specific engine variants within `describeForAllEngines`.
 */
export interface EngineSkipOptions {
  /** Engine variants to skip for this test file. */
  skip?: EngineVariant[];
}

/**
 * Parameterised describe that runs a test factory once per engine variant.
 *
 * Usage:
 * ```ts
 * describeForAllEngines('my scenario', (engine) => {
 *   const getMock = useLoopScenarioAimock();
 *   it('does something', async () => {
 *     await runLoopScenario({ llm: getMock(), engine, ... });
 *   });
 * });
 * ```
 *
 * Tests that use features unsupported by durable (stopWhen, delegation, etc.)
 * can pass `{ skip: ['durable'] }` to exclude specific variants.
 */
export function describeForAllEngines(
  name: string,
  factory: (engine: EngineVariant) => void,
  options?: EngineSkipOptions,
): void {
  const skip = options?.skip ?? [];
  const isSkipped = (engine: EngineVariant) =>
    skip.includes(engine) || (engine === 'inngest' && skip.includes('durable'));
  // Skipped engines are still registered (as skipped) so the report shows them and a file
  // skipped on an external host's engine isn't reported as having no tests.
  for (const engine of engineHost ? [engineHost.engine] : ALL_ENGINE_VARIANTS) {
    (isSkipped(engine) ? describe.skip : describe)(`${name} [${engine}]`, () => {
      factory(engine);
    });
  }
}

/**
 * Run a scripted loop scenario that suspends for tool approval, then resolves
 * each approval request (approve or decline) and drives the loop to completion.
 *
 * The loop is started with `requireToolApproval: true`. Every `tool-call-approval`
 * chunk is collected, resolved via `agent.approveToolCall` / `agent.declineToolCall`
 * per the `decision` callback, and resumed until the run no longer suspends.
 *
 * Returns the final resumed output, the full ordered list of chunks observed
 * across the initial run and every resume, and the captured AIMock requests.
 */
export async function runApprovalScenario({
  llm,
  fixtures,
  prompt,
  tools,
  instructions,
  stopWhen,
  decision,
  requireToolApproval = true,
  engine,
  observability,
  tracingOptions,
  afterStream,
  agentOutputProcessors,
  memory,
  threadId,
  resourceId,
  resumeOptions,
  defaultOptions,
  runHooks,
  mastraRunHooks,
  model,
}: RunApprovalScenarioOptions): Promise<LoopScenarioResult & { chunks: ChunkType[]; approvals: string[] }> {
  fixtures(llm);

  const isDurable = isDurableEngineVariant(engine);
  const runOptions = {
    ...(requireToolApproval !== false ? { requireToolApproval } : {}),
    ...(stopWhen ? { stopWhen } : {}),
  };
  const { agent } = await buildScenarioAgent({
    llm,
    tools,
    instructions,
    engine,
    observability,
    agentOutputProcessors,
    memory,
    defaultOptions: isDurable ? withRunOptionsAsDefaults(defaultOptions, runOptions) : defaultOptions,
    runHooks,
    mastraRunHooks,
    model,
  });
  const memoryOption =
    memory && threadId ? { memory: { thread: threadId, ...(resourceId ? { resource: resourceId } : {}) } } : {};

  const chunks: ChunkType[] = [];
  const approvals: string[] = [];

  // DurableAgent.stream()/approveToolCall() return { output, fullStream, runId };
  // the plain Agent returns MastraModelOutput, which carries fullStream itself.
  type RunHandle = { output?: MastraModelOutput<unknown>; fullStream: AsyncIterable<ChunkType>; runId: string };
  const outputOf = (run: RunHandle) => (run.output ?? run) as MastraModelOutput<unknown>;

  let run = (await agent.stream(prompt, {
    tracingOptions,
    ...memoryOption,
    ...(isDurable ? {} : runOptions),
    // Durable needs maxSteps as a fallback when stopWhen is the only bound.
    ...(stopWhen && isDurable ? { maxSteps: 10 } : {}),
  })) as unknown as RunHandle;
  const runId = run.runId;

  // Resume loop: drain the stream, collect any approval requests, resolve them,
  // and resume. Continue until a run completes without suspending.
  // The bound guards against an accidental infinite approval loop in a test.
  for (let iterations = 0; iterations < 50; iterations++) {
    const pendingApprovals: string[] = [];
    for await (const chunk of run.fullStream) {
      chunks.push(chunk);
      if (chunk.type === 'tool-call-approval') {
        pendingApprovals.push((chunk.payload as { toolCallId: string }).toolCallId);
        // Durable streams stay open while suspended; stop at the approval.
        if (isDurable) break;
      }
    }

    if (pendingApprovals.length === 0) break;

    // Resolve the first pending approval; subsequent ones (if any) surface on
    // the next resume iteration.
    const toolCallId = pendingApprovals[0]!;
    const approve = decision({ toolCallId, approvalIndex: approvals.length });
    approvals.push(`${approve ? 'approve' : 'decline'}:${toolCallId}`);

    run = (await (approve
      ? agent.approveToolCall({ runId, toolCallId, ...resumeOptions })
      : agent.declineToolCall({ runId, toolCallId, ...resumeOptions }))) as unknown as RunHandle;
  }

  await afterStream?.();

  return {
    output: outputOf(run),
    chunks,
    approvals,
    llm,
    requests: llm.getRequests(),
  };
}

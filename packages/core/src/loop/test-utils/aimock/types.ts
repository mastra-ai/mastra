import type { JournalEntry, LLMock } from '@copilotkit/aimock';
import type { AgentConfig, ToolsInput } from '../../../agent';
import type { MessageListInput } from '../../../agent/message-list';
import type { MastraServerCache } from '../../../cache';
import type { ServerConfig } from '../../../server/types';
import type { ObservabilityEntrypoint, TracingOptions, TracingPolicy } from '../../../observability';
import type { PubSub } from '../../../events/pubsub';
import type { MastraMemory } from '../../../memory';
import type { MemoryConfigInternal } from '../../../memory/types';
import type { RequestContext } from '../../../request-context';
import type { MastraModelOutput } from '../../../stream/base/output';
import type { ChunkType } from '../../../stream/types';
import type { ToolHooks } from '../../../tools/types';
import type { AnyWorkspace } from '../../../workspace/workspace';

/**
 * The model id used for every AIMock-backed loop scenario. Fixtures match on
 * this id (`match.model`), so keep it in sync with the model passed to the
 * Agent in {@link runLoopScenario}.
 */
export const SCENARIO_MODEL_ID = 'gpt-4o-mini';

/**
 * Result of running a single loop scenario against the AIMock server.
 *
 * - `output` is the agentic-loop's emitted stream output (already consumed), so
 *   assertions can inspect the final text, tool calls, steps, etc.
 * - `requests` is the ordered list of HTTP requests AIMock captured. Each
 *   request's `body` is the parsed OpenAI chat-completion payload the loop sent
 *   for that turn — the surface for cross-turn composition assertions
 *   (tool-result plumbing, message ordering, turn counts).
 */
export interface LoopScenarioResult {
  output: MastraModelOutput<unknown>;
  requests: JournalEntry[];
  /**
   * The LLMock instance used for this scenario. Useful for manual stream
   * consumption scenarios where you need to call `llm.getRequests()` after
   * draining the stream.
   */
  llm: LLMock;
  /**
   * Collected chunks from `output.fullStream` — only populated when
   * {@link RunLoopScenarioOptions.collectChunks} is set. Useful for asserting
   * delta-level ordering and streaming fidelity.
   */
  chunks?: ChunkType[];
  /**
   * The agent instance used for the scenario run. Exposed so scenarios can
   * call agent-level methods post-run (e.g. `agent.getObjective()`,
   * `agent.approveToolCall()`).
   */
  agent?: any;
  /**
   * The Mastra instance backing the agent. Exposed so scenarios can access
   * `mastra.backgroundTaskManager` for background task assertions or shutdown.
   */
  mastra?: any;
  /**
   * The error thrown while {@link runLoopScenario} drained `fullStream`. Only
   * returned when {@link RunLoopScenarioOptions.expectStreamError} is set;
   * otherwise the harness rethrows it.
   */
  streamError?: unknown;
  /** Which instance ran each step, for the `split*` variants. */
  split?: SplitTrace;
}

/** Which `Mastra` instance ran each model call and tool call of a `split*` scenario. */
export interface SplitTrace {
  shape: SplitEngineVariant;
  /** Instance that ran each model call, in call order (`'A'` starts the run and reads its stream). */
  modelCalls: string[];
  /** Instance that ran each tool execution, in execution order. */
  toolCalls: Array<{ host: string; toolName: string }>;
  /** Instance whose workers were stopped during the first model call (`split-handoff`, `split-three`). */
  handedOffFrom?: string;
}

/**
 * Agent / execution variant for loop scenarios.
 *
 * The first two select the *execution engine* (how the loop runs); `'fs'`
 * selects the *agent-assembly method* (how the agent is built) and runs on the
 * normal execution path. Treating them as one axis lets every scenario run
 * through {@link describeForAllEngines} cover the file-routing path for free.
 *
 * - `'normal'` — default direct engine (regular `new Agent(...)`).
 * - `'durable'` — durable execution via `createDurableAgent` wrapper.
 * - `'evented'` — durable execution on the evented engine via
 *   `createEventedAgent` wrapper (fire-and-forget run driven by events on the
 *   Mastra host's pubsub). Behaves like `'durable'` from the caller's
 *   perspective — same stream shape, same option restrictions — so scenarios
 *   that skip `'durable'` should skip `'evented'` too.
 * - `'fs'` — agent assembled from file-system routing (`assembleAgentFromFsEntry`,
 *   `instructions.md` body + discovered `tools/*`) and registered through
 *   `Mastra.__registerFsAgents`, then run on the normal engine. `agents`
 *   (subagents), `goal`, `workspace`, and `workflows` config are threaded through,
 *   so supervisor / agents-as-tools and goal scenarios run on `'fs'`. Scenarios
 *   whose inputs the file-routing path cannot model (dynamic-function
 *   instructions, `sharedAgent`, `workflows`-as-tool, durable resume/suspension)
 *   skip this variant via `{ skip: ['fs'] }`.
 * - `'inngest'` — durable execution on Inngest via `createInngestAgent`. Core
 *   cannot depend on `@mastra/inngest`, so this variant only runs when the
 *   Inngest package registers a {@link ScenarioEngineHost} (see
 *   `setScenarioEngineHost`); the host then replaces the four in-repo variants.
 *   Skipping `'durable'` also skips `'inngest'`.
 * - `'split'`, `'split-handoff'`, `'split-three'` — the evented engine with steps
 *   run by another `Mastra` instance sharing the same storage and pubsub, each
 *   instance with its own (cold) run registry. Instance `A` starts the run and
 *   reads its stream.
 *   - `'split'`: `A` runs no workers (an API server in front of a worker tier);
 *     `B` runs every step.
 *   - `'split-handoff'`: `A` runs workers and the first model call; during it
 *     `A.stopWorkers()` is called (a deploy), and `B` runs the following steps.
 *   - `'split-three'`: `A` runs no workers; worker `B` runs the first model call
 *     and stops its workers during it; worker `C` runs the following steps.
 *   In the hand-off shapes the next worker starts only once the previous one has
 *   stopped, so step ownership is fixed.
 *   These are opt-in: {@link describeForAllEngines} adds them only for
 *   `{ split: true }` or when `AIMOCK_SPLIT=1`. Skipping `'evented'` skips them.
 */
export type EngineVariant =
  | 'normal'
  | 'durable'
  | 'evented'
  | 'native-default'
  | 'native-evented'
  | 'fs'
  | 'inngest'
  | SplitEngineVariant;

export type SplitEngineVariant = 'split' | 'split-handoff' | 'split-three';

export const SPLIT_ENGINE_VARIANTS: readonly SplitEngineVariant[] = ['split', 'split-handoff', 'split-three'] as const;

export function isSplitEngineVariant(engine: EngineVariant | undefined): engine is SplitEngineVariant {
  return engine === 'split' || engine === 'split-handoff' || engine === 'split-three';
}

/**
 * An engine provided from outside core (e.g. `@mastra/inngest`). When set, scenarios run only on
 * this engine; the host wraps each scenario agent and owns the Mastra instance that serves it.
 */
export interface ScenarioEngineHost {
  engine: EngineVariant;
  /** Mastra instance the engine's worker resolves agents from. Scenario agents are added to it. */
  getMastra(): any;
  /** Wrap a plain scenario `Agent` for this engine. */
  wrapAgent(agent: any): any;
}

/** All supported engine variants for parameterised test runs. */
export const ALL_ENGINE_VARIANTS: readonly EngineVariant[] = [
  'normal',
  'durable',
  'evented',
  'native-default',
  'native-evented',
  'fs',
] as const;

export function nativeExecutionEngine(engine: EngineVariant | undefined): 'default' | 'evented' | undefined {
  if (engine === 'native-default') return 'default';
  return engine === 'native-evented' || isSplitEngineVariant(engine) ? 'evented' : undefined;
}

/** Whether the variant runs through durable execution, with or without a wrapper. */
export function isDurableEngineVariant(engine: EngineVariant | undefined): boolean {
  return (
    engine === 'durable' ||
    engine === 'evented' ||
    engine === 'native-default' ||
    engine === 'native-evented' ||
    engine === 'inngest' ||
    isSplitEngineVariant(engine)
  );
}

export interface RunLoopScenarioOptions {
  /** Wait for run-side effects after the consumer stream ends, before disposing its resources. */
  afterStream?: () => Promise<void>;
  /** Active AIMock handle for the current suite (from {@link useLoopScenarioAimock}). */
  llm: LLMock;
  /**
   * Execution engine variant. Defaults to `'normal'`.
   * - `'durable'` wraps the agent with `createDurableAgent`.
   */
  engine?: EngineVariant;
  /**
   * Imperatively script the per-turn model responses on the AIMock instance,
   * e.g. `llm.onMessage(...)`, `llm.onToolCall(...)`, `llm.onTurn(...)`.
   * Runs once before the loop starts.
   */
  fixtures: (llm: LLMock) => void;
  /** Real observability implementation for exported-span assertions. */
  observability?: ObservabilityEntrypoint;
  /** Server config for the Mastra instance, e.g. an FGA provider. Local engines only. */
  server?: ServerConfig;
  /** The input that kicks off the loop: a user prompt, or messages (e.g. ending on an assistant prefill). */
  prompt: string | MessageListInput;
  /**
   * Default options for the agent (e.g. `autoResumeSuspendedTools`).
   * Applied to the Agent constructor via `defaultOptions` config.
   */
  defaultOptions?: AgentConfig['defaultOptions'];
  /** Per-call tool hooks forwarded to agent.stream(). */
  hooks?: ToolHooks;
  /** Tools available to the loop. Tool ids must match the scripted tool-call names. */
  tools?: ToolsInput;
  /** Signal providers registered on the Agent constructor. */
  signals?: AgentConfig['signals'];
  /**
   * System instructions for the agent. May be a static string or a
   * `DynamicArgument` function `({ requestContext }) => string` to exercise
   * dynamic-instructions resolution. Combine with `requestContext` to assert the
   * resolved system prompt lands in the request.
   */
  instructions?: AgentConfig['instructions'];
  /**
   * Subagents registered on the agent (`agents: { writer }`). Mastra converts
   * each to a tool named `agent-<key>`, enabling supervisor / agents-as-tools
   * scenarios. Subagents share the same AIMock-backed provider.
   */
  agents?: AgentConfig['agents'];
  /**
   * Workflows registered on the agent (`workflows: { researchWorkflow }`). Mastra
   * converts each to a tool named `workflow-<key>`, enabling workflow-as-tools
   * scenarios. Workflows are executed when the model calls them.
   */
  workflows?: Record<string, any>;
  /**
   * Additional tool sets available for this generation, merged with agent-level
   * tools. Forwarded to `agent.stream({ toolsets })`. Toolsets allow dynamic
   * tool availability per-request.
   */
  toolsets?: Record<string, ToolsInput>;
  /**
   * Request context forwarded to `agent.stream({ requestContext })`. Used to
   * drive dynamic instructions / configuration.
   */
  requestContext?: RequestContext<any>;
  /**
   * Forwarded to `agent.stream({ requireToolApproval })`. `runApprovalScenario` defaults it to `true`;
   * pass `false` to test tool-level `requireApproval`, or a function to decide per tool call.
   */
  requireToolApproval?: boolean | ((context: { toolName: string; args?: unknown }) => boolean);
  /** Close a durable stream on approval suspension so its output promises settle. */
  closeOnSuspend?: boolean;
  /** Forwarded to `agent.stream({ autoResumeSuspendedTools })`, overriding the agent's default for this call. */
  autoResumeSuspendedTools?: boolean;
  /**
   * Stop condition for the loop. Forwarded to `agent.stream({ stopWhen })`.
   * Use this to bound long/looping tool scenarios.
   */
  stopWhen?: any;
  /**
   * Maximum number of steps (model invocations) before the loop terminates.
   * Forwarded to `agent.stream({ maxSteps })`. Prevents runaway execution.
   * `stopWhen` can terminate earlier if its predicate is satisfied.
   */
  maxSteps?: number;
  /**
   * Provider-specific options forwarded to `agent.stream({ providerOptions })`.
   * These land in the model request and can include provider-specific metadata
   * like OpenAI's `prediction` or `store` flags.
   */
  providerOptions?: any;
  /**
   * Model settings forwarded to `agent.stream({ modelSettings })`. These control
   * model behavior like temperature, maxTokens, topP, etc. and land in the
   * request body.
   */
  modelSettings?: any;
  /**
   * Agent-level model-call retry count set on the Agent constructor. An explicit
   * value (including 0) takes precedence over call-time `modelSettings.maxRetries`.
   */
  maxRetries?: number;
  /**
   * Client-side tools to merge with agent-level tools. Forwarded to `agent.stream({ clientTools })`.
   * Useful for testing tool merging scenarios where tools are defined at the call site rather than
   * at agent construction time.
   */
  clientTools?: ToolsInput;
  /**
   * Controls how the model uses tools. Forwarded to `agent.stream({ toolChoice })`.
   * - 'auto': Model decides whether to call tools (default)
   * - 'required': Model must call at least one tool
   * - 'none': Model cannot call tools
   * - { type: 'tool', toolName: 'specific-tool' }: Model must call specific tool
   */
  toolChoice?: 'auto' | 'required' | 'none' | { type: 'tool'; toolName: string };
  /**
   * Dynamic model function that resolves based on requestContext. When provided,
   * the harness uses this function instead of the default AIMock-backed model.
   * The function receives `{ requestContext }` and returns a model instance.
   */
  model?: (ctx: { requestContext: any }) => any;
  /**
   * Error processors registered on the Agent constructor (`errorProcessors: [...]`).
   * These intercept non-retryable API errors (400/422) and can retry after applying
   * modifications. Combine with AIMock error fixtures to test error recovery paths.
   */
  errorProcessors?: any[];
  /**
   * Error callback fired on tool execution errors or API errors.
   * Forwarded to `agent.stream({ onError })`. Useful for asserting error handling
   * and observing error propagation. Fires after errorProcessors (if any).
   */
  onError?: ({ error }: { error: Error | string }) => Promise<void> | void;
  /**
   * Callback fired for stream chunks. Forwarded to `agent.stream({ onChunk })`.
   * Useful for asserting server-side chunk observability separately from
   * chunks collected from `fullStream`.
   */
  onChunk?: (chunk: ChunkType) => Promise<void> | void;
  /**
   * Callback fired after each execution step (including intermediate tool-call steps).
   * Forwarded to `agent.stream({ onStepFinish })`. Useful for asserting step-level
   * observability and tracking tool execution progress.
   */
  onStepFinish?: any;
  /**
   * Callback fired when execution completes. Forwarded to `agent.stream({ onFinish })`.
   * Useful for asserting final result properties and cleanup logic.
   */
  onFinish?: any;
  /**
   * Save messages incrementally after each stream step completes. Forwarded to
   * `agent.stream({ savePerStep })`. Requires `memory` and `threadId` to be set.
   * Useful for testing intermediate message persistence.
   */
  savePerStep?: boolean;
  /**
   * Trusted server-side signal for this agent FGA check. Forwarded to
   * `agent.stream({ actor })`. Useful for testing fine-grained authorization
   * scenarios where the actor identity affects tool access.
   */
  actor?: any;
  /**
   * isTaskComplete (supervisor-style completion) config forwarded to
   * `agent.stream({ isTaskComplete })`. Supply custom `scorers` to gate the loop
   * deterministically: a scorer returning `score: 0` forces another iteration,
   * `score: 1` lets the loop finish. Each evaluation emits an `is-task-complete`
   * chunk and injects completion feedback into the next request.
   */
  isTaskComplete?: any;
  /**
   * Background tasks config forwarded to the Mastra instance
   * (`backgroundTasks: { enabled, globalConcurrency, ... }`). When set, the
   * agent can dispatch tools to the background via tool-level or agent-level
   * `backgroundTasks` opt-in. Combine with `streamUntilIdle: true` to keep the
   * stream open until background tasks complete and re-invoke the agent.
   */
  backgroundTasks?: any;
  /**
   * Whether to start the Mastra background workers when `backgroundTasks` is
   * enabled (default: true). Set to `false` to keep dispatched tasks pending —
   * e.g. to deterministically pin the placeholder tool-result content a
   * backgrounded delegation hands to the supervisor's continuation turn.
   */
  startWorkers?: boolean;
  /**
   * When set, uses `agent.streamUntilIdle()` instead of `agent.stream()`. The
   * stream stays open until all background tasks complete, and the agent is
   * re-invoked so it can process the results. Requires `backgroundTasks` to be
   * enabled on the Mastra instance.
   */
  streamUntilIdle?: boolean;
  /**
   * Agent-level background tasks config forwarded to the Agent constructor
   * (`backgroundTasks: { tools: { toolName: { enabled, timeoutMs } } }`).
   * Overrides tool-level opt-in for specific tools.
   */
  agentBackgroundTasks?: any;
  /**
   * Goal config forwarded to the Agent constructor (`goal: { judge, maxRuns,
   * scorer, prompt }`). Requires storage and a memory-backed thread. Combine
   * with `setObjective()` on the exposed agent to set a durable objective.
   */
  goal?: any;
  /**
   * Objective text to set on the agent before streaming via `setObjective()`.
   * Requires `goal` config to be set. When provided, the objective is set
   * before the stream starts so the goal step can evaluate it.
   */
  objective?: string;
  /**
   * Delegation hooks forwarded to `agent.stream({ delegation })` for
   * supervisor-agents scenarios. Supports `onDelegationStart`,
   * `onDelegationComplete`, `messageFilter`, and
   * `includeSubAgentToolResultsInModelContext`.
   */
  delegation?: any;
  /** MCP server context forwarded to `agent.stream({ mcp })`, which tools read as `context.mcp`. */
  mcp?: any;
  /**
   * Iteration-complete hook forwarded to `agent.stream({ onIterationComplete })`.
   * Fires after each iteration, providing visibility into what happened (text,
   * tool calls/results) and the ability to control whether to continue or inject
   * feedback. Return `{ continue: false }` to stop early, or `{ feedback: string }`
   * to inject a message the model sees on the next iteration.
   */
  onIterationComplete?: any;
  /**
   * AbortSignal forwarded to `agent.stream({ abortSignal })`. Use to halt the
   * loop mid-stream and assert that the loop stops cleanly without making
   * additional model requests.
   */
  abortSignal?: AbortSignal;
  /**
   * Structured-output options forwarded to `agent.stream({ structuredOutput })`.
   * When set, the final object is available on `output.object`.
   */
  structuredOutput?: any;
  /**
   * Restrict the tools exposed to the model for this run. Forwarded to
   * `agent.stream({ activeTools })`.
   */
  activeTools?: any;
  /**
   * Output processors forwarded to `agent.stream({ outputProcessors })`. Use to
   * assert transform/redact behavior over the loop output.
   */
  outputProcessors?: any;
  /** Output processors set on the Agent constructor (static array or a `({ requestContext }) => processors` function). */
  agentOutputProcessors?: any;
  /** Forwarded to `agent.stream({ maxProcessorRetries })`. */
  maxProcessorRetries?: number;
  /**
   * Input processors forwarded to `agent.stream({ inputProcessors })`. Run before
   * the user message reaches the model request — assert on `requests[0]`.
   */
  inputProcessors?: any;
  /**
   * Per-step hook forwarded to `agent.stream({ prepareStep })`. Use to override
   * activeTools/messages per step and assert the change lands in the request.
   */
  prepareStep?: any;
  /** Tool payload transform policy forwarded to `agent.stream({ transform })`. */
  transform?: any;
  /**
   * Memory instance attached to the agent. Combine with `threadId`/`resourceId`
   * to exercise conversation-history recall and working memory across turns.
   */
  memory?: MastraMemory;
  /** Thread id for memory-backed runs. Forwarded to `agent.stream({ memory: { thread } })`. */
  threadId?: string;
  /** Resource id for memory-backed runs. Forwarded to `agent.stream({ memory: { resource } })`. */
  resourceId?: string;
  /**
   * Memory options forwarded to `agent.stream({ memory: { options } })`.
   * Controls recall behavior like `lastMessages` (number of messages to recall)
   * or `semanticRecall` (enable/disable semantic recall).
   */
  memoryOptions?: Pick<MemoryConfigInternal, 'lastMessages' | 'semanticRecall' | 'observationalMemory' | 'readOnly'>;
  /** Forwarded to `agent.stream({ memory: { onTitleGenerated } })`. */
  onTitleGenerated?: (title: string) => void | Promise<void>;
  /** Forwarded to `agent.stream({ tracingOptions })`. */
  tracingOptions?: TracingOptions;
  /**
   * Workspace attached to the agent. Passed into tool execution context so tools
   * can read `workspace.filesystem` / `workspace.sandbox` mid-loop.
   */
  workspace?: AnyWorkspace;
  /**
   * PubSub instance for signal/event scenarios. Passed to the Mastra constructor
   * to enable `subscribeToThread()`, `sendMessage()`, and other signal APIs.
   * Use for testing the signal integration (subscribe → sendMessage → receive response).
   */
  pubsub?: PubSub;
  /** Shared cache for durable/evented pubsub scenarios. */
  cache?: MastraServerCache;
  /** Set to false to publish the agent's run events without a replay cache (`cache: false`). */
  streamReplay?: false;
  /**
   * When set, {@link runLoopScenario} iterates `output.fullStream` itself
   * (instead of the default `consumeStream` drain) and returns every emitted
   * chunk in {@link LoopScenarioResult.chunks}. Use for delta-level / streaming
   * fidelity assertions (text-delta ordering, reasoning chunks, etc.).
   */
  collectChunks?: boolean;
  /**
   * The scenario deliberately makes the stream throw (provider error, tripwire,
   * abort, …). When set, a drain error is returned on
   * {@link LoopScenarioResult.streamError}; when unset, {@link runLoopScenario}
   * rethrows it with the original error as `cause`.
   */
  expectStreamError?: boolean;
  /**
   * When set, {@link runLoopScenario} returns the output WITHOUT consuming the
   * stream. The test must manually drain `output.fullStream` after publishing
   * any lifecycle events. Use for `streamUntilIdle` scenarios where events
   * need to be published while the stream is still open.
   */
  manualStreamConsumption?: boolean;
  /**
   * Pre-built agent and Mastra instances for scenarios that need to share
   * storage/memory across multiple `runLoopScenario` calls. When provided,
   * the harness skips building a new agent and uses these instead. Required
   * for suspend/resume flows (autoResumeSuspendedTools, resumeStream) where
   * the same agent+storage must persist across calls.
   */
  sharedAgent?: { agent: any; mastra: any; split?: SplitTrace };
  tracingPolicy?: TracingPolicy;
  /**
   * Build the agent via file-system routing (`assembleAgentFromFsEntry`) instead
   * of `new Agent(...)`, then register it through `Mastra.__registerFsAgents`.
   * `instructions` is treated as the `instructions.md` body and `tools` as the
   * discovered `tools/*` map, so the exact same scenario runs an FS-assembled
   * agent through the real loop. Used to prove file-based agents behave
   * identically to code-registered ones.
   */
  fsRouted?: boolean;
}

/**
 * Options for {@link runApprovalScenario}: the subset of
 * {@link RunLoopScenarioOptions} it forwards, plus a per-approval decision
 * callback. The loop runs with `requireToolApproval: true` unless overridden;
 * each suspended tool call is approved or declined based on `decision`.
 */
export interface RunApprovalScenarioOptions extends Pick<
  RunLoopScenarioOptions,
  | 'llm'
  | 'fixtures'
  | 'prompt'
  | 'tools'
  | 'instructions'
  | 'stopWhen'
  | 'requireToolApproval'
  | 'engine'
  | 'observability'
  | 'afterStream'
  | 'agentOutputProcessors'
  | 'memory'
  | 'threadId'
  | 'resourceId'
  | 'defaultOptions'
> {
  tracingOptions?: TracingOptions;
  /** Options passed to every `approveToolCall` / `declineToolCall`, such as the resume call's `tracingOptions`. */
  resumeOptions?: Record<string, unknown>;
  /**
   * Decide whether to approve (`true`) or decline (`false`) each suspended tool
   * call. Called once per approval, in order. `approvalIndex` is the 0-based
   * count of approvals resolved so far.
   */
  decision: (context: { toolCallId: string; approvalIndex: number }) => boolean;
}

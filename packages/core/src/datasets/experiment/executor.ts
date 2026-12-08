import type { Agent } from '../../agent';
import { isSupportedLanguageModel } from '../../agent';
import type { MastraDBMessage, MessageListInput } from '../../agent/message-list';
import { isUserAuthoredMessage } from '../../agent/signals';
import type { AgentController } from '../../agent-controller';
import type { MastraScorer } from '../../evals/base';
import type { ScorerRunInputForAgent, ScorerRunOutputForAgent } from '../../evals/types';
import type { ScoringData } from '../../llm/model/base.types';
import type { MastraModelConfig } from '../../llm/model/shared.types';
import type { VersionOverrides } from '../../mastra/types';
import { EntityType, getOrCreateSpan, resolveObservabilityContext, SpanType } from '../../observability';
import {
  MASTRA_RESOURCE_ID_KEY,
  MASTRA_THREAD_ID_KEY,
  RequestContext,
  isReservedRequestContextKey,
} from '../../request-context';
import type { TargetType } from '../../storage/types';
import type { MastraToolInvocationOptions, ToolHookContext, ToolHooks } from '../../tools/types';
import type { StepResult, Workflow } from '../../workflows';
import { loadStepResults } from '../../workflows/run-journal';
import { agentModelLabel } from './agent-model';
import type { ItemToolMock, ToolMockReport, UnmockedToolPolicy } from './tool-mocks';
import { ToolMockMatcher } from './tool-mocks';
import {
  EXPERIMENT_TURNS_INVALID,
  EXPERIMENT_TURNS_REQUIRE_MEMORY,
  EXPERIMENT_TURNS_VERSION,
  isTurnsItemInput,
  parseTurnsItem,
} from './turns';
import type { AgentConversationOutput, AgentExperimentOutput, ScorerExperimentOutput } from './types';

/**
 * Common fields extracted from both FullOutput (v2/v3) and GenerateTextResult/GenerateObjectResult (v1).
 * Used to type the agent result uniformly without coupling to the full return types.
 */
interface AgentGenerateResult {
  text?: string;
  object?: unknown;
  toolCalls?: Record<string, unknown>[];
  toolResults?: Record<string, unknown>[];
  sources?: Record<string, unknown>[];
  files?: Record<string, unknown>[];
  usage?: Record<string, unknown>;
  reasoningText?: string;
  traceId?: string;
  spanId?: string;
  error?: Error;
  scoringData?: ScoringData;
}

/**
 * Target types supported for dataset execution.
 * Agent and Workflow are Phase 2; scorer and processor are Phase 4.
 */
export type Target = Agent | AgentController<any> | Workflow | MastraScorer<any, any, any, any>;

/**
 * Result from executing a target against a dataset item.
 */
export interface ExecutionResult {
  /** Output from the target (null if failed) */
  output: unknown;
  /** Structured error if execution failed */
  error: { message: string; stack?: string; code?: string } | null;
  /** Trace ID from agent/workflow execution (null when execution has no trace identity) */
  traceId: string | null;
  /** Root span ID from agent/workflow execution (null when not traced) */
  spanId?: string | null;
  /** Structured input for scorers (extracted from agent scoring data) */
  scorerInput?: ScorerRunInputForAgent;
  /** Structured output for scorers (extracted from agent scoring data) */
  scorerOutput?: ScorerRunOutputForAgent;
  /** Per-step results from a workflow run, keyed by step ID */
  stepResults?: Record<string, StepResult<any, any, any, any>>;
  /** Order in which workflow steps actually executed */
  stepExecutionPath?: string[];
  /** Diagnostic receipt for item-level tool mocks (agent targets only) */
  toolMockReport?: ToolMockReport;
}

/**
 * Execute a dataset item against a scorer (LLM-as-judge calibration).
 * item.input should contain exactly what the scorer expects - direct passthrough.
 * For calibration: item.input = { input, output, groundTruth } (user structures it)
 */
async function executeScorer(
  scorer: MastraScorer<any, any, any, any>,
  item: { input: unknown; groundTruth?: unknown },
): Promise<ExecutionResult> {
  try {
    // Direct passthrough - scorer receives item.input exactly as provided
    // User structures item.input to match scorer's expected shape (e.g., { input, output, groundTruth })
    const result = await scorer.run(item.input as any);

    // Validate score is a number
    const score = typeof result.score === 'number' && !isNaN(result.score) ? result.score : null;

    if (score === null && result.score !== undefined) {
      console.warn(`Scorer ${scorer.id} returned invalid score: ${result.score}`);
    }

    const output: ScorerExperimentOutput = {
      score,
      reason: typeof result.reason === 'string' ? result.reason : null,
      ...(result.notScorable ? { notScorable: result.notScorable } : {}),
    };

    return {
      output,
      error: null,
      traceId: null, // Scorers don't produce traces
    };
  } catch (error) {
    return {
      output: null,
      error: {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
      traceId: null,
    };
  }
}

/** Maximum number of suspend/resume cycles to prevent infinite loops */
const MAX_RESUME_CYCLES = 10;

/**
 * Execute a dataset item against a target (agent, workflow, scorer, processor).
 * Phase 2: agent/workflow. Phase 4: scorer. Processor deferred.
 */
export async function executeTarget(
  target: Target,
  targetType: TargetType,
  item: {
    id?: string;
    input: unknown;
    groundTruth?: unknown;
    metadata?: Record<string, unknown>;
    resumeSteps?: Record<string, unknown>;
    resumeData?: unknown;
  },
  options?: {
    signal?: AbortSignal;
    /** The caller's request context. */
    requestContext?: Record<string, unknown>;
    /** The item's stored request context. Its keys override the caller's for the run. */
    itemRequestContext?: Record<string, unknown>;
    experimentId?: string;
    versions?: VersionOverrides;
    /** Per-call model override (agent targets only). */
    agentModel?: MastraModelConfig;
    /** Item-level static tool mocks (agent targets only). */
    toolMocks?: ItemToolMock[];
    /** Handling for agent tool calls not declared in `toolMocks`. */
    unmockedToolPolicy?: UnmockedToolPolicy;
  },
): Promise<ExecutionResult> {
  let traceId: string | null = null;
  // The turns a multi-turn item has run so far, kept when the item times out mid-conversation.
  let partialConversation: AgentConversationOutput | null = null;

  try {
    const signal = options?.signal;

    // Check if already aborted before starting
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }

    const requestContext =
      options?.requestContext || options?.itemRequestContext
        ? { ...options?.requestContext, ...options?.itemRequestContext }
        : undefined;
    let executionPromise: Promise<ExecutionResult>;
    switch (targetType) {
      case 'agent': {
        const agentArgs = [
          target as Agent,
          item,
          signal,
          requestContext,
          options?.experimentId,
          options?.versions,
          options?.toolMocks,
          options?.unmockedToolPolicy,
          (assignedTraceId: string) => {
            traceId = assignedTraceId;
          },
          options?.agentModel,
        ] as const;
        executionPromise = isTurnsItemInput(item.input)
          ? executeAgentTurns(...agentArgs, conversation => {
              partialConversation = conversation;
            })
          : executeAgent(...agentArgs);
        break;
      }
      case 'agent-controller':
        executionPromise = executeAgentController(target as AgentController<any>, item, {
          signal,
          requestContext: options?.requestContext,
          itemRequestContext: options?.itemRequestContext,
          experimentId: options?.experimentId,
          agentModel: options?.agentModel,
          toolMocks: options?.toolMocks,
          unmockedToolPolicy: options?.unmockedToolPolicy,
          onTraceIdAssigned: assignedTraceId => {
            traceId = assignedTraceId;
          },
        });
        break;
      case 'workflow':
        executionPromise = executeWorkflow(target as Workflow, item, requestContext, options?.experimentId);
        break;
      case 'scorer':
        executionPromise = executeScorer(target as MastraScorer<any, any, any, any>, item);
        break;
      case 'processor':
        // Processor targets dropped from roadmap - not a core use case
        throw new Error(`Target type '${targetType}' not yet supported.`);
      default:
        throw new Error(`Unknown target type: ${targetType}`);
    }

    // Race execution against signal abort (ensures timeout works even if target ignores signal)
    if (signal) {
      return await raceWithSignal(executionPromise, signal);
    }

    return await executionPromise;
  } catch (error) {
    return {
      output: partialConversation,
      error: {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
      traceId,
    };
  }
}

/**
 * Race a promise against an AbortSignal. Rejects with the signal's reason when aborted.
 */
function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };

    signal.addEventListener('abort', onAbort, { once: true });

    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Everything one agent run needs that must stay the same across the turns of a conversation:
 * the request context, the memory thread, and the tool-mock matcher (mocks are one queue
 * for the whole item, consumed in order).
 */
interface AgentRun {
  reqCtx?: RequestContext;
  useLegacy: boolean;
  memoryOption?: Record<string, unknown>;
  matcher: ToolMockMatcher;
  shouldInterceptTools: boolean;
  mockHooks?: ToolHooks;
  generateSignal?: AbortSignal;
  mockConcurrency?: { toolCallConcurrency: number };
  experimentId?: string;
  versions?: VersionOverrides;
  agentModel?: MastraModelConfig;
}

/**
 * Whether a run of this agent creates a memory thread for the item. Memory-enabled experiment
 * runs need a thread even when the caller provides no memory identifiers. Explicit empty/null
 * resource values retain their previous opt-out behavior, and explicit threads still win.
 */
function runCreatesMemoryThread(agent: Agent, requestContext?: Record<string, unknown>): boolean {
  const contextResourceId = requestContext?.[MASTRA_RESOURCE_ID_KEY];
  return (
    (Boolean(contextResourceId) || contextResourceId === undefined) &&
    !requestContext?.[MASTRA_THREAD_ID_KEY] &&
    typeof agent.hasOwnMemory === 'function' &&
    agent.hasOwnMemory()
  );
}

async function prepareAgentRun(
  agent: Agent,
  item: { id?: string },
  options: {
    signal?: AbortSignal;
    requestContext?: Record<string, unknown>;
    experimentId?: string;
    versions?: VersionOverrides;
    toolMocks?: ItemToolMock[];
    unmockedToolPolicy?: UnmockedToolPolicy;
    agentModel?: MastraModelConfig;
  },
): Promise<AgentRun> {
  const { signal, requestContext, experimentId, versions, toolMocks, unmockedToolPolicy, agentModel } = options;
  const reqCtx: RequestContext | undefined = requestContext
    ? new RequestContext(Object.entries(requestContext))
    : undefined;
  // generateLegacy() has no per-call model, so an override always runs through generate().
  const useLegacy = !agentModel && !isSupportedLanguageModel(await agent.getModel({ requestContext: reqCtx }));

  // Use the caller's resource when present; otherwise isolate every item under an
  // experiment-owned resource so resource-scoped memory cannot leak context between
  // concurrently evaluated items.
  const contextResourceId = requestContext?.[MASTRA_RESOURCE_ID_KEY];
  const injectedThreadId = runCreatesMemoryThread(agent, requestContext) ? globalThis.crypto.randomUUID() : undefined;
  const memoryOption = injectedThreadId
    ? {
        memory: {
          thread: {
            id: injectedThreadId,
            // Tag experimentId (and the item id when known) so a large run's threads
            // map back to their items without matching transcripts.
            ...(experimentId || item.id
              ? {
                  metadata: {
                    ...(experimentId ? { experimentId } : {}),
                    ...(item.id ? { experimentItemId: item.id } : {}),
                  },
                }
              : {}),
          },
          resource: contextResourceId
            ? String(contextResourceId)
            : `dataset-experiment:${experimentId ?? globalThis.crypto.randomUUID()}:thread:${injectedThreadId}`,
          // Suppress title generation: these threads are runner bookkeeping, so an
          // extra title LLM call per item (and per retry) is pure waste (precedent:
          // ephemeral subagent-delegation threads, issue #18738). lastMessages is
          // deliberately NOT disabled — it also gates the MessageHistory output
          // processor, and disabling it would persist every injected thread empty.
          options: { generateTitle: false },
        },
      }
    : undefined;

  // Build a fresh matcher per item run so ordered consumption is deterministic and
  // not leaked across retries. Compose with the agent's configured hooks.
  const matcher = new ToolMockMatcher(toolMocks, unmockedToolPolicy);
  const shouldInterceptTools = matcher.hasMocks || matcher.unmockedToolPolicy === 'deny';

  // When tool calls are intercepted, abort the whole run the instant a tool is
  // mis-called so the model cannot go on to invoke later (possibly side-effecting,
  // unmocked) tools live. The mock-abort signal is combined with the outer signal.
  const mockAbort = shouldInterceptTools ? new AbortController() : undefined;
  const mockHooks = shouldInterceptTools ? buildToolMockHooks(agent, matcher, mockAbort!) : undefined;
  const generateSignal =
    mockAbort && signal ? AbortSignal.any([signal, mockAbort.signal]) : (mockAbort?.signal ?? signal);

  // Force sequential tool execution when mocks exist so the provider's tool-call
  // order equals the execution (and consumption) order — deterministic ordered
  // consumption of repeated (toolName, args) mocks. No cost for mock-free runs.
  const mockConcurrency = shouldInterceptTools ? { toolCallConcurrency: 1 } : undefined;

  return {
    reqCtx,
    useLegacy,
    memoryOption,
    matcher,
    shouldInterceptTools,
    mockHooks,
    generateSignal,
    mockConcurrency,
    experimentId,
    versions,
    agentModel,
  };
}

/**
 * Send one input to the agent and trim its result to what an experiment persists.
 * Throws when the agent call fails for any reason other than a mis-called tool mock.
 */
async function generateAgentTurn(
  agent: Agent,
  input: MessageListInput,
  run: AgentRun,
  onTraceIdAssigned?: (traceId: string) => void,
): Promise<ExecutionResult> {
  const { reqCtx, memoryOption, matcher, shouldInterceptTools, mockHooks, generateSignal, mockConcurrency } = run;
  const { experimentId, versions, agentModel } = run;

  const assignedTraceId = globalThis.crypto.randomUUID().replaceAll('-', '');
  onTraceIdAssigned?.(assignedTraceId);
  const tracingOptions = {
    traceId: assignedTraceId,
    ...(experimentId || agentModel
      ? {
          metadata: {
            ...(experimentId ? { experimentId } : {}),
            ...(agentModel ? { agentModel: agentModelLabel(agentModel) } : {}),
          },
        }
      : {}),
  };

  let rawResult: unknown;
  try {
    rawResult = !run.useLegacy
      ? await agent.generate(input, {
          scorers: {},
          returnScorerData: true,
          abortSignal: generateSignal,
          ...memoryOption,
          ...(reqCtx ? { requestContext: reqCtx } : {}),
          tracingOptions,
          ...(versions ? { versions } : {}),
          ...(agentModel ? { model: agentModel } : {}),
          ...(mockHooks ? { hooks: mockHooks } : {}),
          ...(mockConcurrency ?? {}),
        })
      : await agent.generateLegacy(input, {
          scorers: {},
          returnScorerData: true,
          abortSignal: generateSignal,
          ...memoryOption,
          ...(reqCtx ? { requestContext: reqCtx } : {}),
          tracingOptions,
          ...(mockHooks ? { hooks: mockHooks } : {}),
          ...(mockConcurrency ?? {}),
        });
  } catch (error) {
    // A mock failure aborts the run mid-flight: surface the deterministic coded
    // error instead of the raw abort. Any other error rethrows unchanged.
    const mockReport = shouldInterceptTools ? matcher.report() : undefined;
    if (mockReport?.failure) {
      return toolMockFailureResult(mockReport, assignedTraceId);
    }
    throw error;
  }

  // Narrow to the common fields we need — both v1 and v2 results share these
  const result = rawResult as AgentGenerateResult;

  const traceId = result.traceId ?? null;
  const scoringData = result.scoringData;

  const toolMockReport = shouldInterceptTools ? matcher.report() : undefined;

  // Fallback for the race where the model finishes a step before the abort
  // propagates: the matcher still recorded the first failure, so fail the item
  // deterministically with the coded error. The mis-called tool never ran live.
  if (toolMockReport?.failure) {
    return toolMockFailureResult(toolMockReport, traceId ?? assignedTraceId);
  }

  // Only persist fields relevant to experiment evaluation — drop provider metadata,
  // duplicate messages, steps trace, and other debugging internals
  const trimmedOutput: AgentExperimentOutput = {
    text: result.text,
    object: result.object,
    toolCalls: result.toolCalls,
    toolResults: result.toolResults,
    sources: result.sources,
    files: result.files,
    usage: result.usage,
    reasoningText: result.reasoningText,
    traceId,
    // Error instances serialize to {} — persist the readable parts explicitly
    error: result.error ? { message: result.error.message, stack: result.error.stack } : null,
  };

  return {
    output: trimmedOutput,
    error: null,
    traceId,
    spanId: result.spanId ?? null,
    scorerInput: scoringData?.input,
    scorerOutput: scoringData?.output,
    ...(toolMockReport ? { toolMockReport } : {}),
  };
}

/**
 * Execute a dataset item against an agent.
 * Uses generate() for both v1 and v2 models.
 */
async function executeAgent(
  agent: Agent,
  item: { id?: string; input: unknown; groundTruth?: unknown },
  signal?: AbortSignal,
  requestContext?: Record<string, unknown>,
  experimentId?: string,
  versions?: VersionOverrides,
  toolMocks?: ItemToolMock[],
  unmockedToolPolicy?: UnmockedToolPolicy,
  onTraceIdAssigned?: (traceId: string) => void,
  agentModel?: MastraModelConfig,
): Promise<ExecutionResult> {
  const run = await prepareAgentRun(agent, item, {
    signal,
    requestContext,
    experimentId,
    versions,
    toolMocks,
    unmockedToolPolicy,
    agentModel,
  });
  // Both generate() and generateLegacy() return different types (FullOutput vs GenerateTextResult)
  // but share the fields we extract. Cast input to MessageListInput at the boundary.
  return generateAgentTurn(agent, item.input as MessageListInput, run, onTraceIdAssigned);
}

/**
 * Replay a multi-turn item (`input: { version: 1, turns }`) against an agent: send each
 * turn in order on one memory thread, so every turn sees the turns before it, and record
 * each turn's reply as a single-turn item would.
 *
 * The item is checked against the turns contract first; an invalid item, an agent without
 * memory, or a request context that opts out of the run's memory thread (an empty resource
 * id, or a thread of its own) fails without calling the agent. When a turn fails the conversation stops there: the item fails and keeps the
 * turns that ran, the failed one last with its error. The item's trace is the first turn's;
 * each turn's own trace id is on its output, so every turn's trace can be found and is
 * deleted with the experiment.
 *
 * `onProgress` receives the conversation so far whenever it changes, the turn in flight
 * included, so a caller that stops waiting (an item timeout) still has every trace id.
 */
async function executeAgentTurns(
  agent: Agent,
  item: { id?: string; input: unknown; groundTruth?: unknown },
  signal?: AbortSignal,
  requestContext?: Record<string, unknown>,
  experimentId?: string,
  versions?: VersionOverrides,
  toolMocks?: ItemToolMock[],
  unmockedToolPolicy?: UnmockedToolPolicy,
  onTraceIdAssigned?: (traceId: string) => void,
  agentModel?: MastraModelConfig,
  onProgress?: (conversation: AgentConversationOutput) => void,
): Promise<ExecutionResult> {
  const parsed = parseTurnsItem(item);
  if (!parsed.success) {
    return { output: null, error: { message: parsed.message, code: EXPERIMENT_TURNS_INVALID }, traceId: null };
  }
  if (!(typeof agent.hasOwnMemory === 'function' && agent.hasOwnMemory())) {
    return {
      output: null,
      error: {
        message: `Agent "${agent.id}" has no memory, so it can't run a multi-turn item: each turn sees the turns before it through the agent's memory thread. Configure memory on the agent.`,
        code: EXPERIMENT_TURNS_REQUIRE_MEMORY,
      },
      traceId: null,
    };
  }
  // Turns share the conversation through the memory thread the run creates for the item, so
  // every attempt starts on an empty thread. A thread the request context names outlives the
  // attempt: a retry, or another item, would replay its turns after earlier ones. An empty or
  // null resource id opts out of the thread, which would leave every turn on its own. Checked
  // before the run is prepared, so nothing resolved at run time can fail first and be retried.
  if (!runCreatesMemoryThread(agent, requestContext)) {
    return {
      output: null,
      error: {
        message: requestContext?.[MASTRA_THREAD_ID_KEY]
          ? `The request context names a memory thread ("${MASTRA_THREAD_ID_KEY}"). A multi-turn item replays its conversation on a thread of its own, so that a retry or another item never sees earlier turns. Remove that key.`
          : `The request context sets an empty resource id ("${MASTRA_RESOURCE_ID_KEY}"), which opts out of the memory thread a multi-turn item needs to share the conversation across turns. Remove that key or set a resource id.`,
        code: EXPERIMENT_TURNS_REQUIRE_MEMORY,
      },
      traceId: null,
    };
  }

  const run = await prepareAgentRun(agent, item, {
    signal,
    requestContext,
    experimentId,
    versions,
    toolMocks,
    unmockedToolPolicy,
    agentModel,
  });
  const { turns } = parsed.input;
  const turnsRun: AgentConversationOutput['turns'] = [];
  const conversation = (inFlight?: AgentConversationOutput['turns'][number]): AgentConversationOutput => ({
    version: EXPERIMENT_TURNS_VERSION,
    turns: inFlight ? [...turnsRun, inFlight] : [...turnsRun],
  });
  let traceId: string | null = null;

  for (const [index, turn] of turns.entries()) {
    const label = `Turn ${index + 1} of ${turns.length}`;
    let turnTraceId: string | null = null;
    let turnResult: ExecutionResult;
    try {
      signal?.throwIfAborted();
      turnResult = await generateAgentTurn(agent, turn.input as MessageListInput, run, assignedTraceId => {
        turnTraceId = assignedTraceId;
        if (index === 0) {
          traceId = assignedTraceId;
          onTraceIdAssigned?.(assignedTraceId);
        }
        // Until the turn returns it counts as unfinished, so a timeout still keeps its trace id.
        onProgress?.(
          conversation({
            input: turn.input,
            output: { traceId: assignedTraceId, error: { message: `${label} did not finish` } },
          }),
        );
      });
    } catch (error) {
      turnResult = {
        output: null,
        error: {
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        },
        traceId: null,
      };
    }

    if (index === 0 && turnResult.traceId) traceId = turnResult.traceId;
    if (turnResult.error) {
      const { message, stack } = turnResult.error;
      turnsRun.push({
        input: turn.input,
        output: { traceId: turnResult.traceId ?? turnTraceId, error: { message, ...(stack ? { stack } : {}) } },
      });
      return {
        output: conversation(),
        error: { ...turnResult.error, message: `${label} failed: ${message}` },
        traceId,
        ...(turnResult.toolMockReport ? { toolMockReport: turnResult.toolMockReport } : {}),
      };
    }
    turnsRun.push({ input: turn.input, output: turnResult.output as AgentExperimentOutput });
    onProgress?.(conversation());
  }

  return {
    output: conversation(),
    error: null,
    traceId,
    ...(run.shouldInterceptTools ? { toolMockReport: run.matcher.report() } : {}),
  };
}

/** An agent-controller item that can't run as configured, so a retry would fail the same way. */
export const AGENT_CONTROLLER_UNSUPPORTED = 'AGENT_CONTROLLER_UNSUPPORTED';
/** A session tool needed approval or input that nobody can give during an experiment. */
export const AGENT_CONTROLLER_TOOL_BLOCKED = 'AGENT_CONTROLLER_TOOL_BLOCKED';

/**
 * Whether an agent can answer on a model other than the session's selected one. Only a model
 * function can read the selection from the live controller context, as Mastra Code's does. In a
 * fallback list, any enabled entry can answer when the ones before it fail, so each must read it.
 */
function hasFixedModel(agent: Agent): boolean {
  const { model } = agent;
  if (!Array.isArray(model)) return typeof model !== 'function';
  return model.some(entry => entry.enabled !== false && typeof entry.model !== 'function');
}

/** Unprefixed keys a controller session's authorization reads: who runs it, and for a trusted actor, its tenant. */
const SESSION_AUTHORIZATION_KEYS = new Set(['user', 'userPermissions', 'userRoles', 'actor', 'organizationId']);

/** Request context entries without the live controller, which a session builds itself. */
function sessionContextEntries(context: Record<string, unknown>) {
  return Object.entries(context).filter(([key]) => key !== 'controller');
}

/**
 * Execute a dataset item as a user message in a new AgentController session,
 * the harness Mastra Code runs on. Agents that read the live controller context
 * (`requestContext.get('controller')`) only work inside a session.
 */
async function executeAgentController(
  controller: AgentController<any>,
  item: { id?: string; input: unknown },
  options: {
    signal?: AbortSignal;
    requestContext?: Record<string, unknown>;
    itemRequestContext?: Record<string, unknown>;
    experimentId?: string;
    agentModel?: MastraModelConfig;
    toolMocks?: ItemToolMock[];
    unmockedToolPolicy?: UnmockedToolPolicy;
    onTraceIdAssigned: (traceId: string) => void;
  },
): Promise<ExecutionResult> {
  const { signal, experimentId, agentModel } = options;
  if (isTurnsItemInput(item.input)) {
    return {
      output: null,
      error: {
        message: 'agent-controller targets cannot replay multi-turn items yet. Run the item against an agent target.',
        code: AGENT_CONTROLLER_UNSUPPORTED,
      },
      traceId: null,
    };
  }
  // A session runs its tools live, so it can't honor mocks or a deny policy. Running anyway
  // would call the real tools the caller meant to keep out of the run.
  if (options.toolMocks?.length || options.unmockedToolPolicy === 'deny') {
    return {
      output: null,
      error: {
        message:
          "agent-controller targets run tools live and can't use toolMocks or unmockedToolPolicy 'deny'. Remove them or use an agent target.",
        code: AGENT_CONTROLLER_UNSUPPORTED,
      },
      traceId: null,
    };
  }
  if (typeof item.input !== 'string') {
    return {
      output: null,
      error: {
        message: 'agent-controller targets need a string input: the message sent to the session',
        code: AGENT_CONTROLLER_UNSUPPORTED,
      },
      traceId: null,
    };
  }
  if (agentModel !== undefined && typeof agentModel !== 'string') {
    return {
      output: null,
      error: {
        message: 'agentModel for agent-controller targets must be a "provider/model" string',
        code: AGENT_CONTROLLER_UNSUPPORTED,
      },
      traceId: null,
    };
  }

  await controller.init();
  // Anyone who can write dataset items sets an item's stored request context. So the session and
  // its message are authorized on the caller's context alone, and the item's keys reach only the
  // run. Framework keys and the keys a session's authorization reads come only from the caller.
  const callerEntries = sessionContextEntries(options.requestContext ?? {});
  const itemEntries = sessionContextEntries(options.itemRequestContext ?? {}).filter(
    ([key]) => !SESSION_AUTHORIZATION_KEYS.has(key) && !isReservedRequestContextKey(key),
  );
  const requestContext: RequestContext = new RequestContext([...callerEntries, ...itemEntries]);
  const callerContext: RequestContext = new RequestContext(callerEntries);
  // A new session and memory resource per item run, so nothing leaks between items.
  const sessionId = `experiment-${experimentId ?? 'adhoc'}-${item.id ?? 'item'}-${globalThis.crypto.randomUUID()}`;
  const session = await controller.createSession({
    id: sessionId,
    resourceId: sessionId,
    resumeLatestThread: false,
    requestContext: callerContext,
  });

  try {
    // A fixed model would answer while the experiment records agentModel, so model comparisons would lie.
    if (agentModel && hasFixedModel(controller.getCurrentAgent(session))) {
      return {
        output: null,
        error: {
          message: `agentModel can't change this controller's agent: its model is fixed. Give the agent a model function that reads requestContext.get('controller').session.modelId, or remove agentModel.`,
          code: AGENT_CONTROLLER_UNSUPPORTED,
        },
        traceId: null,
      };
    }
    if (agentModel) await session.model.switch(agentModel);
    // The item may have timed out or been cancelled while the session started.
    signal?.throwIfAborted();

    let blockedBy: string | undefined;
    let runError: Error | undefined;
    let endReason: string | undefined;
    const unsubscribe = session.subscribe(event => {
      // An abort that lands while sendMessage is still preparing the run has no run to stop yet.
      if (event.type === 'agent_start' && signal?.aborted) void session.abort();
      if (event.type === 'error') runError ??= event.error;
      if (event.type === 'agent_end') endReason = event.reason;
      // Nobody can answer an approval or a suspended tool during an experiment, so stop the run.
      if ((event.type === 'tool_approval_required' || event.type === 'tool_suspended') && !blockedBy) {
        blockedBy = `Tool "${event.toolName}" ${event.type === 'tool_approval_required' ? 'needs approval' : 'suspended for input'}, which an experiment can't give`;
        void session.abort();
      }
    });
    const abortSession = () => session.abort();
    signal?.addEventListener('abort', abortSession, { once: true });

    const traceId = controller.getMastra()?.observability?.getSelectedInstance({ requestContext })
      ? globalThis.crypto.randomUUID().replaceAll('-', '')
      : null;
    if (traceId) options.onTraceIdAssigned(traceId);
    try {
      await session.sendMessage({
        content: item.input,
        requestContext,
        authorizationRequestContext: callerContext,
        tracingOptions: {
          ...(traceId ? { traceId } : {}),
          metadata: { ...(experimentId ? { experimentId } : {}), ...(agentModel ? { agentModel } : {}) },
        },
      });
    } finally {
      unsubscribe();
      signal?.removeEventListener('abort', abortSession);
    }

    if (blockedBy) return { output: null, error: { message: blockedBy, code: AGENT_CONTROLLER_TOOL_BLOCKED }, traceId };
    if (endReason !== 'complete' && (endReason || runError)) {
      return {
        output: null,
        error: { message: runError?.message ?? `Agent run ended: ${endReason}`, stack: runError?.stack },
        traceId,
      };
    }

    // The thread is new, so every stored message belongs to this run.
    const { messages } = await controller.queryThreadMessages({
      threadId: session.thread.getId()!,
      perPage: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });
    if (messages.length === 0) {
      return {
        output: null,
        error: {
          message:
            "The agent controller stored no messages for this run in Mastra's storage. Configure memory on it that uses the same storage as Mastra.",
        },
        traceId,
      };
    }
    const outputMessages = messages.filter(message => message.role === 'assistant');
    return {
      output: { text: assistantText(outputMessages) },
      error: null,
      traceId,
      scorerInput: {
        inputMessages: messages.filter(isUserAuthoredMessage),
        rememberedMessages: [],
        systemMessages: [],
        taggedSystemMessages: {},
      },
      scorerOutput: outputMessages,
    };
  } finally {
    // Threads stay in storage like other experiment runs. The session is deregistered even if
    // releasing its thread lock fails, so that failure must not fail a finished item.
    await controller.deleteSession({ sessionId }).catch(() => {});
  }
}

/** All text the assistant wrote in the run, joined like an agent result's `text`. */
function assistantText(messages: MastraDBMessage[]): string | undefined {
  const textParts = messages.flatMap(message => message.content.parts).filter(part => part.type === 'text');
  return textParts.length ? textParts.map(part => part.text).join('') : undefined;
}

/** Build the deterministic, non-retryable failure result for a mis-called mock. */
function toolMockFailureResult(report: ToolMockReport, traceId: string | null): ExecutionResult {
  const failure = report.failure!;
  return {
    output: null,
    error: {
      message:
        failure.code === 'TOOL_MOCK_NOT_DECLARED'
          ? `Tool "${failure.toolName}" was called without a declared mock (${failure.code}).`
          : `Mocked tool "${failure.toolName}" was called with arguments that did not match an available mock (${failure.code}).`,
      code: failure.code,
    },
    traceId,
    toolMockReport: report,
  };
}

/**
 * Compose item-level tool mocks with the agent's configured tool hooks into a
 * single set of run-level hooks.
 *
 * Composition order (per spec):
 *  1. User `beforeToolCall` (if `{ proceed: false }`, short-circuit — the mock is
 *     left unconsumed and reported as such; user `afterToolCall` is NOT called,
 *     matching the agent's own short-circuit behavior).
 *  2. Mock matcher — `serve` returns the mocked output; `fail` aborts the run so
 *     the model cannot call any further (possibly unmocked, side-effecting) tools
 *     live; `live` falls through to the real tool.
 *  3. User `afterToolCall` runs for served mocks (the agent skips its own on
 *     short-circuit, so it is invoked here to honor the documented composition).
 *
 * Ordered consumption of repeated `(toolName, args)` mocks is deterministic because
 * the caller forces `toolCallConcurrency: 1` when mocks exist, so tool calls arrive
 * (and consume) in the provider's call order — no mutex needed.
 */
function buildToolMockHooks(agent: Agent, matcher: ToolMockMatcher, mockAbort: AbortController): ToolHooks {
  const userHooks = agent.getConfiguredToolHooks();

  return {
    beforeToolCall: async context => {
      // 1. User hook first — a short-circuit leaves the mock unconsumed.
      const userResult = await userHooks?.beforeToolCall?.(context);
      if (userResult?.proceed === false) {
        return userResult;
      }

      // 2. Mock matcher.
      const resolution = matcher.resolve(context.toolName, context.input);
      if (resolution.kind === 'serve') {
        recordMockedToolCallSpan(context, resolution.output, true);
        await userHooks?.afterToolCall?.({ ...context, output: resolution.output });
        return { proceed: false, output: resolution.output };
      }
      if (resolution.kind === 'fail') {
        // Abort the whole run immediately. The matcher recorded the first failure;
        // the item fails deterministically via the catch path. Short-circuit the
        // tool here too so the mis-called tool never runs live even before the
        // abort propagates.
        const output = { error: resolution.code };
        recordMockedToolCallSpan(context, output, false);
        mockAbort.abort(new Error(`Tool mock failure for "${context.toolName}" (${resolution.code})`));
        return { proceed: false, output };
      }

      // 3. `live` — fall through to the real tool.
      return undefined;
    },
    // Pass the user's afterToolCall through as-is (preserving undefined) so the
    // agent skips a no-op call when the user configured no afterToolCall. Served
    // mocks invoke it manually above, since they short-circuit the real tool.
    afterToolCall: userHooks?.afterToolCall,
  };
}

/**
 * Record a `tool_call` span for a tool call the mock matcher short-circuited.
 *
 * The real tool never runs, so `CoreToolBuilder` never opens its span and the
 * trace would show only model steps. This span mirrors the builder's shape and
 * is flagged `mocked: true` so trace readers can tell a mock-intercepted call
 * (served, mismatched, exhausted or denied) from a live call. Without a current
 * span (observability off) nothing is recorded.
 */
function recordMockedToolCallSpan(context: ToolHookContext, output: unknown, success: boolean): void {
  const invocation = context.context as MastraToolInvocationOptions | undefined;
  const toolSpan = getOrCreateSpan({
    type: SpanType.TOOL_CALL,
    name: `tool: '${context.toolName}'`,
    input: context.input,
    entityType: EntityType.TOOL,
    entityId: context.toolName,
    entityName: context.toolName,
    attributes: { toolType: 'tool', toolCallId: invocation?.toolCallId, mocked: true },
    // Inherit the model step's policy so `InternalSpans.TOOL` hides mocked spans like live ones.
    tracingPolicy: invocation?.tracingContext?.currentSpan?.tracingPolicy,
    tracingContext: invocation?.tracingContext,
    requestContext: invocation?.requestContext,
  });
  toolSpan?.end({ output, attributes: { success } });
}

/**
 * Extract resume data from item fields and metadata.
 *
 * Checks top-level `resumeSteps`/`resumeData` first (inline data path),
 * then falls back to `metadata.resumeSteps`/`metadata.resumeData` (storage-backed path).
 *
 * Supports two shapes:
 * 1. Keyed by step ID: `resumeSteps: { "step-id": <payload> }`
 *    Used when the workflow may suspend on multiple steps and each needs distinct data.
 * 2. Flat payload: `resumeData: <payload>`
 *    Used when the workflow has a single suspended step (auto-detected).
 */
function extractResumeData(item: {
  metadata?: Record<string, unknown>;
  resumeSteps?: Record<string, unknown>;
  resumeData?: unknown;
}): {
  perStep?: Record<string, unknown>;
  flat?: unknown;
} {
  // Top-level fields (from inline DataItem) take precedence.
  // Use explicit `undefined` checks rather than `??` so that falsy values
  // like `null`, `false`, `0`, `""` are treated as valid resume payloads.
  const perStep =
    item.resumeSteps !== undefined
      ? item.resumeSteps
      : (item.metadata?.resumeSteps as Record<string, unknown> | undefined);
  const flat = item.resumeData !== undefined ? item.resumeData : item.metadata?.resumeData;
  return { perStep, flat };
}

/**
 * Execute a dataset item against a workflow.
 * Creates a run with scorers disabled to avoid double-scoring.
 *
 * When the workflow suspends, checks for resume data in `item.metadata`
 * (via `resumeSteps` keyed by step ID or `resumeData` for single-step workflows)
 * and automatically resumes. Loops through multiple suspend/resume cycles up to
 * MAX_RESUME_CYCLES to support multi-step suspend workflows.
 *
 * Mirrors `executeWorkflow` in evals/run so dataset experiments and runEvals
 * produce the same observability spans and scoring data for workflow targets.
 */
async function executeWorkflow(
  workflow: Workflow,
  item: {
    input: unknown;
    groundTruth?: unknown;
    metadata?: Record<string, unknown>;
    resumeSteps?: Record<string, unknown>;
    resumeData?: unknown;
  },
  requestContext?: Record<string, unknown>,
  experimentId?: string,
): Promise<ExecutionResult> {
  const reqCtx: RequestContext | undefined = requestContext
    ? new RequestContext(Object.entries(requestContext))
    : undefined;
  const observabilityContext = resolveObservabilityContext({});
  // Root workflow span metadata is inherited by child spans and metrics, so
  // tagging start and every resume ties the whole run to the experiment.
  const tracingOptions = experimentId ? { tracingOptions: { metadata: { experimentId } } } : {};

  const run = await workflow.createRun({ disableScorers: true });
  let result = await run.start({
    inputData: item.input,
    ...(reqCtx ? { requestContext: reqCtx } : {}),
    ...observabilityContext,
    ...tracingOptions,
  });

  // Auto-resume loop: if the workflow suspends and resume data is provided,
  // resume the workflow automatically. Cap iterations to prevent infinite loops.
  const { perStep, flat } = extractResumeData(item);
  const hasResumeData = perStep !== undefined || flat !== undefined;

  if (hasResumeData) {
    let cycle = 0;
    while (result.status === 'suspended' && cycle < MAX_RESUME_CYCLES) {
      cycle++;

      // Determine which steps are suspended
      const suspendedPaths: string[][] = result.suspended ?? [];
      if (suspendedPaths.length === 0) break;

      // An earlier branch without data must not block a later branch with data.
      // Prefer per-step data over the flat fallback, preserving falsy payloads.
      let stepToResume: string | undefined;
      let stepResumeData: unknown;
      for (const suspendedPath of suspendedPaths) {
        const suspendedStep = suspendedPath?.[0];
        if (!suspendedStep) continue;

        const perStepValue = perStep?.[suspendedStep];
        const candidate = perStepValue !== undefined ? perStepValue : flat;
        if (candidate === undefined) continue;

        stepToResume = suspendedStep;
        stepResumeData = candidate;
        break;
      }
      if (stepToResume === undefined) break; // No data for any suspended step, stop resuming

      result = await run.resume({
        resumeData: stepResumeData,
        step: stepToResume,
        ...(reqCtx ? { requestContext: reqCtx } : {}),
        ...observabilityContext,
        ...tracingOptions,
      });
    }
  }

  return handleWorkflowResult({ ...result, steps: await loadStepResults(result.steps) });
}

/**
 * Map a terminal WorkflowResult to an ExecutionResult.
 * Uses a loose `result: any` parameter because WorkflowResult is heavily generic;
 * status-narrowing guards below keep accesses safe.
 */

function handleWorkflowResult(result: any): ExecutionResult {
  // TracingProperties is intersected on every WorkflowResult variant
  const traceId = result.traceId ?? null;
  const spanId = result.spanId ?? null;

  if (result.status === 'success') {
    return {
      output: result.result,
      error: null,
      traceId,
      spanId,
      stepResults: result.steps as Record<string, StepResult<any, any, any, any>>,
      stepExecutionPath: result.stepExecutionPath,
    };
  }

  if (result.status === 'failed') {
    return {
      output: null,
      error: { message: result.error?.message ?? 'Workflow failed', stack: result.error?.stack },
      traceId,
      spanId,
      stepResults: result.steps as Record<string, StepResult<any, any, any, any>>,
      stepExecutionPath: result.stepExecutionPath,
    };
  }

  if (result.status === 'tripwire') {
    return {
      output: null,
      error: { message: `Workflow tripwire: ${result.tripwire?.reason ?? 'Unknown reason'}` },
      traceId,
      spanId,
      stepResults: result.steps as Record<string, StepResult<any, any, any, any>>,
      stepExecutionPath: result.stepExecutionPath,
    };
  }

  if (result.status === 'suspended') {
    // Workflow suspended but no resume data was provided (or exhausted).
    // Return partial results with suspend payload for debugging.
    return {
      output: result.suspendPayload ?? null,
      error: {
        message:
          'Workflow suspended — provide resume data via item.resumeSteps/item.resumeData (or metadata.resumeSteps/metadata.resumeData) to auto-resume',
      },
      traceId,
      spanId,
      stepResults: result.steps as Record<string, StepResult<any, any, any, any>>,
      stepExecutionPath: result.stepExecutionPath,
    };
  }

  if (result.status === 'paused') {
    return {
      output: null,
      error: { message: 'Workflow paused - not yet supported in dataset experiments' },
      traceId,
      spanId,
      stepResults: result.steps as Record<string, StepResult<any, any, any, any>>,
      stepExecutionPath: result.stepExecutionPath,
    };
  }

  // Catch-all for any other status
  return {
    output: null,
    error: { message: `Workflow ended with unexpected status: ${result.status}` },
    traceId,
    spanId,
  };
}

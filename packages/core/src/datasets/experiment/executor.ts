import type { Agent } from '../../agent';
import { isSupportedLanguageModel } from '../../agent';
import type { MessageListInput } from '../../agent/message-list';
import type { MastraScorer } from '../../evals/base';
import type { ScorerRunInputForAgent, ScorerRunOutputForAgent } from '../../evals/types';
import type { ScoringData } from '../../llm/model/base.types';
import type { MastraModelConfig } from '../../llm/model/shared.types';
import type { VersionOverrides } from '../../mastra/types';
import { isWorkingMemoryToolName } from '../../memory/working-memory-utils';
import { EntityType, getOrCreateSpan, resolveObservabilityContext, SpanType } from '../../observability';
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from '../../request-context';
import type { TargetType } from '../../storage/types';
import type { MastraToolInvocationOptions, ToolHookContext, ToolHooks } from '../../tools/types';
import type { StepResult, Workflow } from '../../workflows';
import { loadStepResults } from '../../workflows/run-journal';
import { conversationItemSchema, isConversationInput } from '../replay/conversation';
import { agentModelLabel } from './agent-model';
import type { ItemToolMock, ToolMockReport, UnmockedToolPolicy } from './tool-mocks';
import { ToolMockMatcher } from './tool-mocks';
import type { AgentExperimentOutput, ConversationTurnResult, ScorerExperimentOutput } from './types';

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
  totalUsage?: Record<string, unknown>;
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
export type Target = Agent | Workflow | MastraScorer<any, any, any, any>;

/**
 * Result from executing a target against a dataset item.
 */
export interface ExecutionResult {
  /** Transient scorer data for completed conversation turns; never stored as a separate entity. */
  turns?: ExecutionResult[];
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
    expectedTrajectory?: unknown;
    metadata?: Record<string, unknown>;
    resumeSteps?: Record<string, unknown>;
    resumeData?: unknown;
    memorySeed?: { workingMemory?: string };
    toolMocks?: ItemToolMock[];
    toolMockMatchMode?: 'ordered' | 'lookup';
    unmockedToolPolicy?: UnmockedToolPolicy;
  },
  options?: {
    signal?: AbortSignal;
    requestContext?: Record<string, unknown>;
    experimentId?: string;
    versions?: VersionOverrides;
    /** Per-call model override (agent targets only). */
    agentModel?: MastraModelConfig;
    /** Item-level static tool mocks (agent targets only). */
    toolMocks?: ItemToolMock[];
    /** Handling for agent tool calls not declared in `toolMocks`. */
    unmockedToolPolicy?: UnmockedToolPolicy;
    toolMockMatchMode?: 'ordered' | 'lookup';
  },
): Promise<ExecutionResult> {
  let traceId: string | null = null;
  const withReplayContext = (result: ExecutionResult): ExecutionResult => {
    if (targetType === 'agent' && isConversationInput(item.input)) return result;
    const replay = item.metadata?.replay;
    if (
      targetType !== 'agent' ||
      !replay ||
      typeof replay !== 'object' ||
      !('sourceThreadId' in replay) ||
      typeof replay.sourceThreadId !== 'string' ||
      !('turnIndex' in replay) ||
      typeof replay.turnIndex !== 'number' ||
      !('turnCount' in replay) ||
      typeof replay.turnCount !== 'number'
    )
      return result;
    return {
      ...result,
      output: {
        ...(result.output && typeof result.output === 'object' ? result.output : {}),
        replay: {
          sourceThreadId: replay.sourceThreadId,
          turnIndex: replay.turnIndex,
          turnCount: replay.turnCount,
          expectedTrajectory: item.expectedTrajectory,
          memorySeed: item.memorySeed,
        },
      },
    };
  };

  try {
    const signal = options?.signal;

    // Check if already aborted before starting
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
    }

    let executionPromise: Promise<ExecutionResult>;
    switch (targetType) {
      case 'agent':
        executionPromise = executeAgent(
          target as Agent,
          item,
          signal,
          options?.requestContext,
          options?.experimentId,
          options?.versions,
          options?.toolMocks,
          options?.unmockedToolPolicy,
          assignedTraceId => {
            traceId = assignedTraceId;
          },
          options?.agentModel,
          options?.toolMockMatchMode,
        );
        break;
      case 'workflow':
        executionPromise = executeWorkflow(target as Workflow, item, options?.requestContext, options?.experimentId);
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
    if (signal && !(targetType === 'agent' && isConversationInput(item.input))) {
      return withReplayContext(await raceWithSignal(executionPromise, signal));
    }

    return withReplayContext(await executionPromise);
  } catch (error) {
    return withReplayContext({
      output: null,
      error: {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      },
      traceId,
    });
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
 * Execute a dataset item against an agent.
 * Uses generate() for both v1 and v2 models.
 */
async function executeAgent(
  agent: Agent,
  item: {
    id?: string;
    input: unknown;
    groundTruth?: unknown;
    memorySeed?: { workingMemory?: string };
    metadata?: Record<string, unknown>;
    expectedTrajectory?: unknown;
    toolMocks?: ItemToolMock[];
    toolMockMatchMode?: 'ordered' | 'lookup';
    unmockedToolPolicy?: UnmockedToolPolicy;
  },
  signal?: AbortSignal,
  requestContext?: Record<string, unknown>,
  experimentId?: string,
  versions?: VersionOverrides,
  toolMocks?: ItemToolMock[],
  unmockedToolPolicy?: UnmockedToolPolicy,
  onTraceIdAssigned?: (traceId: string) => void,
  agentModel?: MastraModelConfig,
  toolMockMatchMode?: 'ordered' | 'lookup',
): Promise<ExecutionResult> {
  const conversation = isConversationInput(item.input) ? conversationItemSchema.parse(item).input : undefined;
  const reqCtx: RequestContext | undefined = requestContext
    ? new RequestContext(Object.entries(requestContext))
    : undefined;
  // generateLegacy() has no per-call model, so an override always runs through generate().
  const configuredModel = agentModel ? undefined : await agent.getModel({ requestContext: reqCtx });
  const useLegacy = configuredModel !== undefined && !isSupportedLanguageModel(configuredModel);
  // Leave the default model to normal version resolution. Only explicit model
  // overrides take precedence over a stored agent version on every turn.

  // Both generate() and generateLegacy() return different types (FullOutput vs GenerateTextResult)
  // but share the fields we extract. Cast input to MessageListInput at the boundary.
  const hasSeed = item.memorySeed?.workingMemory !== undefined;
  const isReplay = !!conversation || hasSeed || toolMockMatchMode === 'lookup';
  // Message ingestion assigns IDs and thread IDs in place. Keep the stored
  // recording reusable across runs and concurrent repetitions.
  const input = (isReplay ? structuredClone(item.input) : item.input) as MessageListInput;
  // A caller-owned resource is just as dangerous as a caller-owned thread:
  // resource-scoped memory tools would otherwise overwrite production memory.
  if (
    isReplay &&
    (requestContext?.[MASTRA_THREAD_ID_KEY] !== undefined || requestContext?.[MASTRA_RESOURCE_ID_KEY] !== undefined)
  ) {
    throw new Error(
      'Replay memory requires an isolated experiment thread and resource. Remove explicit thread and resource IDs from requestContext.',
    );
  }

  // Memory-enabled experiment runs need a thread even when the caller provides no
  // memory identifiers. Use the caller's resource when present; otherwise isolate
  // every item under an experiment-owned resource so resource-scoped memory cannot
  // leak context between concurrently evaluated items. Explicit empty/null resource
  // values retain their previous opt-out behavior, and explicit threads still win.
  const contextResourceId = requestContext?.[MASTRA_RESOURCE_ID_KEY];
  const shouldInjectThread =
    (Boolean(contextResourceId) || contextResourceId === undefined) &&
    !requestContext?.[MASTRA_THREAD_ID_KEY] &&
    typeof agent.hasOwnMemory === 'function' &&
    agent.hasOwnMemory();
  const injectedThreadId = shouldInjectThread ? globalThis.crypto.randomUUID() : undefined;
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

  const memory = isReplay ? await agent.getMemory({ requestContext: reqCtx }) : undefined;
  if (conversation && (!memory || !memoryOption)) {
    throw new Error('Conversation replay requires an agent with configured memory.');
  }
  if (hasSeed && !memory) {
    console.warn('Ignoring experiment memorySeed because the agent has no memory.');
  }
  if (hasSeed && memory && memoryOption) {
    const { thread, resource } = memoryOption.memory;
    await memory.createThread({ threadId: thread.id, resourceId: resource, metadata: thread.metadata });
    await memory.updateWorkingMemory({
      threadId: thread.id,
      resourceId: resource,
      workingMemory: item.memorySeed!.workingMemory!,
    });
  }

  const executeTurn = async (turnInput: MessageListInput, turnMocks?: ItemToolMock[]): Promise<ExecutionResult> => {
    // Build a fresh matcher per item run so ordered consumption is deterministic and
    // not leaked across retries. Compose with the agent's configured hooks.
    const matcher = new ToolMockMatcher(
      turnMocks,
      conversation ? 'deny' : unmockedToolPolicy,
      conversation ? 'lookup' : toolMockMatchMode,
    );
    const shouldInterceptTools =
      matcher.hasMocks || matcher.unmockedToolPolicy === 'deny' || toolMockMatchMode === 'lookup';

    // When tool calls are intercepted, abort the whole run the instant a tool is
    // mis-called so the model cannot go on to invoke later (possibly side-effecting,
    // unmocked) tools live. The mock-abort signal is combined with the outer signal.
    const mockAbort = shouldInterceptTools ? new AbortController() : undefined;
    const mockHooks = shouldInterceptTools
      ? buildToolMockHooks(agent, matcher, mockAbort!, isReplay && !!memoryOption)
      : undefined;
    const generateSignal =
      mockAbort && signal ? AbortSignal.any([signal, mockAbort.signal]) : (mockAbort?.signal ?? signal);

    // Force sequential tool execution when mocks exist so the provider's tool-call
    // order equals the execution (and consumption) order — deterministic ordered
    // consumption of repeated (toolName, args) mocks. No cost for mock-free runs.
    const mockConcurrency = shouldInterceptTools ? { toolCallConcurrency: 1 } : undefined;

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
      const generation: Promise<unknown> = !useLegacy
        ? agent.generate(turnInput, {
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
        : agent.generateLegacy(turnInput, {
            scorers: {},
            returnScorerData: true,
            abortSignal: generateSignal,
            ...memoryOption,
            ...(reqCtx ? { requestContext: reqCtx } : {}),
            tracingOptions,
            ...(mockHooks ? { hooks: mockHooks } : {}),
            ...(mockConcurrency ?? {}),
          });
      rawResult = signal ? await raceWithSignal(generation, signal) : await generation;
    } catch (error) {
      // A mock failure aborts the run mid-flight: surface the deterministic coded
      // error instead of the raw abort. Any other error rethrows unchanged.
      const mockReport = shouldInterceptTools ? matcher.report() : undefined;
      if (mockReport?.failure) {
        return toolMockFailureResult(mockReport, assignedTraceId);
      }
      if (!conversation) throw error;
      return {
        output: null,
        error: { message: error instanceof Error ? error.message : String(error) },
        traceId: assignedTraceId,
        toolMockReport: mockReport,
      };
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
      usage: conversation ? (result.totalUsage ?? result.usage) : result.usage,
      reasoningText: result.reasoningText,
      traceId,
      // Error instances serialize to {} — persist the readable parts explicitly
      error: result.error ? { message: result.error.message, stack: result.error.stack } : null,
      ...(memory && memoryOption
        ? {
            workingMemory: await memory.getWorkingMemory({
              threadId: memoryOption.memory.thread.id,
              resourceId: memoryOption.memory.resource,
            }),
          }
        : {}),
    };

    return {
      output: trimmedOutput,
      error: conversation && result.error ? { message: result.error.message, stack: result.error.stack } : null,
      traceId,
      spanId: result.spanId ?? null,
      scorerInput: scoringData?.input,
      scorerOutput: scoringData?.output,
      ...(toolMockReport ? { toolMockReport } : {}),
    };
  };

  if (!conversation) return executeTurn(input, toolMocks);

  const startedAt = Date.now();
  const turns: ConversationTurnResult[] = [];
  const executions: ExecutionResult[] = [];
  let error: ExecutionResult['error'] = null;
  let lastOutput: AgentExperimentOutput = {};
  let lastTraceId: string | null = null;
  const report: ToolMockReport = { matchMode: 'lookup', served: [], unconsumed: [], misses: [], liveCalls: [] };
  let mockOffset = 0;
  let callOffset = 0;
  for (const [turnIndex, turn] of conversation.turns.entries()) {
    if (signal?.aborted) {
      error = { message: String(signal.reason ?? 'Conversation replay aborted') };
      break;
    }
    const turnStartedAt = Date.now();
    let workingMemoryBefore: string | null | undefined;
    let execution: ExecutionResult;
    try {
      workingMemoryBefore = await memory!.getWorkingMemory({
        threadId: memoryOption!.memory.thread.id,
        resourceId: memoryOption!.memory.resource,
      });
      // Only the recorded user input enters the agent. Normal memory processors
      // recall and persist candidate history on the attempt's shared thread.
      signal?.throwIfAborted();
      execution = await executeTurn(
        turn.input.map(message => ({
          ...structuredClone(message),
          id: globalThis.crypto.randomUUID(),
          createdAt: new Date(),
        })),
        turn.toolMocks,
      );
    } catch (cause) {
      execution = {
        output: null,
        traceId: null,
        error: {
          message: cause instanceof Error ? cause.message : String(cause),
        },
      };
    }
    executions.push(execution);
    const output = execution.output as AgentExperimentOutput | null;
    turns.push({
      ...conversationTurnProvenance(item.metadata, turnIndex),
      turnIndex,
      input: turn.input,
      groundTruth: turn.groundTruth,
      expectedTrajectory: turn.expectedTrajectory,
      workingMemoryBefore,
      output,
      scores: [],
      error: execution.error,
      traceId: execution.traceId,
      toolMockReport: execution.toolMockReport,
      durationMs: Date.now() - turnStartedAt,
    });
    if (output && !execution.error) lastOutput = output;
    lastTraceId = execution.traceId;
    if (execution.toolMockReport) {
      const receipt = execution.toolMockReport;
      report.served.push(
        ...receipt.served.map(entry => ({
          ...entry,
          mockIndex: entry.mockIndex + mockOffset,
          ...(entry.callIndex !== undefined ? { callIndex: entry.callIndex + callOffset } : {}),
        })),
      );
      report.unconsumed.push(
        ...receipt.unconsumed.map(entry => ({ ...entry, mockIndex: entry.mockIndex + mockOffset })),
      );
      report.misses!.push(...(receipt.misses ?? []));
      report.liveCalls.push(...receipt.liveCalls);
      callOffset += receipt.served.length + (receipt.misses?.length ?? 0) + receipt.liveCalls.length;
    }
    mockOffset += turn.toolMocks?.length ?? 0;
    if (execution.error || signal?.aborted) {
      error = execution.error ?? { message: String(signal?.reason ?? 'Conversation replay aborted') };
      break;
    }
  }
  // A failed turn may still have updated working memory before failing.
  try {
    lastOutput = {
      ...lastOutput,
      workingMemory: await memory!.getWorkingMemory({
        threadId: memoryOption!.memory.thread.id,
        resourceId: memoryOption!.memory.resource,
      }),
    };
  } catch (cause) {
    error ??= { message: cause instanceof Error ? cause.message : String(cause) };
  }
  const replay = item.metadata?.replay;
  const sourceThreadId =
    replay && typeof replay === 'object' && 'sourceThreadId' in replay && typeof replay.sourceThreadId === 'string'
      ? replay.sourceThreadId
      : undefined;
  return {
    output: {
      ...lastOutput,
      turns,
      usage: sumConversationUsage(turns.map(turn => turn.output?.usage)),
      durationMs: Date.now() - startedAt,
      replay: {
        mode: 'conversation',
        sourceThreadId,
        turnCount: conversation.turns.length,
        memorySeed: item.memorySeed,
      },
      error,
    } satisfies AgentExperimentOutput,
    error,
    traceId: lastTraceId,
    turns: executions,
    toolMockReport: report,
  };
}

function conversationTurnProvenance(metadata: Record<string, unknown> | undefined, index: number) {
  const replay = metadata?.replay;
  if (!replay || typeof replay !== 'object' || !('turns' in replay) || !Array.isArray(replay.turns)) return {};
  const turn: unknown = replay.turns[index];
  if (!turn || typeof turn !== 'object') return {};
  return {
    ...('sourceMessageId' in turn && typeof turn.sourceMessageId === 'string'
      ? { sourceMessageId: turn.sourceMessageId }
      : {}),
    ...('unresolvedToolCalls' in turn && Array.isArray(turn.unresolvedToolCalls)
      ? {
          unresolvedToolCalls: turn.unresolvedToolCalls.filter((value): value is string => typeof value === 'string'),
        }
      : {}),
  };
}

/** A missing metric stays unavailable, rather than silently undercounting the conversation. */
function sumConversationUsage(usages: (Record<string, unknown> | undefined)[]): Record<string, unknown> | undefined {
  if (!usages.length || usages.some(usage => !usage)) return undefined;
  const total: Record<string, unknown> = {};
  for (const key of Object.keys(usages[0]!)) {
    const values = usages.map(usage => usage![key]);
    if (values.every((value): value is number => typeof value === 'number' && Number.isFinite(value))) {
      total[key] = values.reduce((sum, value) => sum + value, 0);
    } else if (
      values.every(
        (value): value is Record<string, unknown> =>
          typeof value === 'object' && value !== null && !Array.isArray(value),
      )
    ) {
      total[key] = sumConversationUsage(values);
    }
  }
  return Object.keys(total).length ? total : undefined;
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
function buildToolMockHooks(
  agent: Agent,
  matcher: ToolMockMatcher,
  mockAbort: AbortController,
  liveMemoryTools = false,
): ToolHooks {
  const userHooks = agent.getConfiguredToolHooks();

  return {
    beforeToolCall: async context => {
      // 1. User hook first — a short-circuit leaves the mock unconsumed.
      const userResult = await userHooks?.beforeToolCall?.(context);
      if (userResult?.proceed === false) {
        return userResult;
      }

      // 2. Mock matcher.
      if (liveMemoryTools && isWorkingMemoryToolName(context.toolName)) return undefined;
      const resolution = matcher.resolve(context.toolName, context.input);
      if (resolution.kind === 'miss') {
        recordMockedToolCallSpan(context, resolution.output, false);
        await userHooks?.afterToolCall?.({ ...context, output: resolution.output });
        return { proceed: false, output: resolution.output };
      }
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

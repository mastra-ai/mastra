import { ReadableStream } from 'node:stream/web';
import { isAbortError } from '@ai-sdk/provider-utils-v6';
import type { LanguageModelV2Usage } from '@ai-sdk/provider-v5';
import { APICallError } from '@internal/ai-sdk-v5';
import type { StepResult, ToolChoice, ToolSet } from '@internal/ai-sdk-v5';
import { wrapSchemaWithNullTransform } from '@mastra/schema-compat';
import type { Agent, StructuredOutputOptions } from '../../../agent';
import { needsNullToUndefined } from '../../../agent/durable/structured-output-null-transform';
import type { MessageList } from '../../../agent/message-list';
import { isDownloadAssetsError } from '../../../agent/message-list/prompt/download-assets';
import { startRunStep } from '../../../agent/run-lease-fence';
import { createSignal } from '../../../agent/signals';
import { TripWire } from '../../../agent/trip-wire';
import { isSupportedLanguageModel, supportedLanguageModelSpecifications } from '../../../agent/utils';
import { ErrorCategory, ErrorDomain, MastraError } from '../../../error';
import { providerErrorLogArgs, providerModelId, singleLineLogText } from '../../../error/provider-error';
import { getErrorFromUnknown } from '../../../error/utils.js';
import type { MastraModelSettings } from '../../../llm/model/model-settings';
import { validateModelTimeoutSettings } from '../../../llm/model/model-settings';
import { mergeProviderOptions } from '../../../llm/model/provider-options';
import { ModelRouterLanguageModel, resolveApiProviderId } from '../../../llm/model/router';
import type { MastraLanguageModel, SharedProviderOptions } from '../../../llm/model/shared.types';
import type { IMastraLogger } from '../../../logger';
import { ConsoleLogger } from '../../../logger';
import type { Mastra } from '../../../mastra';
import { createObservabilityContext, EntityType, SpanType } from '../../../observability';
import type {
  AnySpan,
  IModelSpanTracker,
  ModelInferenceContext,
  ObservabilityContext,
  TracingContext,
} from '../../../observability';
import type { SpanTermination } from '../../../observability/types/outcome';
import { executeWithContextSync, getRootExportSpan } from '../../../observability/utils';
import { checkDurableStates } from '../../../processors/durable-state';
import type {
  CachedLLMStepResponse,
  InputProcessorOrWorkflow,
  LLMRequestProcessorOrWorkflow,
  OutputProcessorOrWorkflow,
  ProcessorStreamWriter,
} from '../../../processors/index';
import { isProcessorWorkflow } from '../../../processors/is-processor-workflow';
import { PrepareStepProcessor } from '../../../processors/processors/prepare-step';
import { resolveMaxProcessorRetries } from '../../../processors/retry-budget';
import type { ProcessorState } from '../../../processors/runner';
import { ProcessorRunner } from '../../../processors/runner';
import {
  needsTrailingAssistantGuard,
  removeTrailingAssistantGuardContinuations,
} from '../../../processors/trailing-assistant-guard';
import { RequestContext } from '../../../request-context';
import { getToolDefinitionsForTracing } from '../../../stream/aisdk/v5/compat/prepare-tools';
import { execute, sendsNativeResponseFormat, sendsStrictJsonSchema } from '../../../stream/aisdk/v5/execute';
import { DefaultStepResult } from '../../../stream/aisdk/v5/output-helpers';
import { safeEnqueue } from '../../../stream/base';
import { MastraModelOutput, persistProcessorDataChunk } from '../../../stream/base/output';
import { isStructuredOutputError } from '../../../stream/base/output-format-handlers';
import type {
  ChunkType,
  ExecuteStreamModelManager,
  ModelManagerModelConfig,
  StreamChunkType,
  StreamTransport,
  StreamTransportRef,
} from '../../../stream/types';
import { ChunkFrom, isDataChunk, readModelStreamTransport } from '../../../stream/types';
import {
  transformToolPayloadForTargets,
  withToolPayloadTransformMetadata,
  withToolPayloadTransformProviderMetadata,
} from '../../../tools/payload-transform';
import { findProviderToolByName, inferProviderExecuted } from '../../../tools/provider-tool-utils';
import type { ToolToConvert } from '../../../tools/tool-builder/builder';
import { withToolTitle } from '../../../tools/tool-title';
import { getNeedsApprovalFn, getProviderToolName, isMastraTool, isProviderTool } from '../../../tools/toolchecks';
import { createMastraProxy, makeProcessorCoreTool } from '../../../utils';
import { deepEqual } from '../../../utils/deep-equal';
import { createStep } from '../../../workflows/workflow';
import type { Workspace } from '../../../workspace/workspace';
import type { RunScopeContext } from '../../run-scope-access';
import { readScoped, writeScoped } from '../../run-scope-access';
import {
  AGENT_BACKGROUND_CONFIG_KEY,
  BACKGROUND_TASK_MANAGER_KEY,
  DRAIN_PENDING_SIGNALS_KEY,
  EAGER_TOOL_EXECUTION_KEY,
  FAILED_STEP_USAGE_KEY,
  GENERATE_ID_KEY,
  INITIAL_SIGNAL_ECHOES_KEY,
  MEMORY_CONFIG_KEY,
  MEMORY_KEY,
  RESOURCE_ID_KEY,
  SKIP_BG_TASK_WAIT_KEY,
  STEP_ACTIVE_TOOLS_KEY,
  STEP_MODEL_MESSAGES_KEY,
  STEP_RESPONSE_MESSAGE_ID_KEY,
  STEP_TOOLS_KEY,
  STEP_WORKSPACE_KEY,
  SUBSCRIBE_PENDING_SIGNALS_KEY,
  THREAD_ID_KEY,
  TOOL_PAYLOAD_TRANSFORM_KEY,
  TOOL_SCHEMA_COMPAT_KEY,
  TRANSPORT_REF_KEY,
  UPSTREAM_ERROR_MODEL_KEY,
} from '../../run-scope-keys';
import { applyAutoResumeSystemMessage } from '../../shared/auto-resume-system-message';
import { backgroundOutcomesInPrompt, snapshotBackgroundOutcomes } from '../../shared/background-outcomes';
import { buildLlmPromptArgs } from '../../shared/build-llm-prompt-args';
import { composeStepInput } from '../../shared/compose-step-input';
import { injectBackgroundTaskPrompt } from '../../shared/inject-background-task-prompt';
import { trackOpenReasoning, watchInterruptibleStream } from '../../shared/interruptible-stream';
import { buildMemoryHeaders, mergeLlmCallHeaders } from '../../shared/merge-llm-call-headers';
import { describeNonSuccessFinishReason } from '../../shared/non-success-finish-reason';
import { persistUnavailableAttachments } from '../../shared/persist-unavailable-attachments';
import { recordTerminalErrorMessage } from '../../shared/record-terminal-error-message';
import { remapReusedToolCallIds } from '../../shared/remap-reused-tool-call-ids';
import { snapshotSignalOutcome } from '../../shared/signal-outcome';
import { STEP_CONTENT_CHUNK_TYPES } from '../../shared/step-content-chunk-types';
import { processAndEmitChunk } from '../../shared/steps/process-chunk-core';
import { TERMINAL_FINISH_REASONS, TOOL_CALL_TERMINAL_FINISH_REASONS } from '../../shared/terminal-finish-reasons';
import { TOOL_ABORT_NOTICE } from '../../shared/tool-abort-grace';
import type { TranscriptStep } from '../../shared/transcript-step';
import { getTranscriptStepContent } from '../../shared/transcript-step';
import { isMastraTimeoutError } from '../../timeout';
import type { LoopConfig, OuterLLMRun } from '../../types';
import { AgenticRunState } from '../run-state';
import { llmIterationOutputSchema } from '../schema';
import { buildMessagesFromChunks } from './build-messages-from-chunks';
import type { CollectedChunk } from './build-messages-from-chunks';
import {
  EAGER_TOOL_ABORT_SIGNAL,
  EAGER_TOOL_BAILOUT,
  EAGER_TOOL_EXECUTION_MARKER,
  EagerToolExecutionNotRun,
  isEagerlyExecutableToolCall,
} from './eager-tool-execution';
import type { EagerToolBailout, EagerToolExecutionCoordinator } from './eager-tool-execution';
import { getToolResultInvocationState } from './provider-tool-result-state';
import type { PendingProviderToolCall } from './provider-tool-spans';
import { endPendingProviderToolSpan } from './provider-tool-spans';
import { resolveRunToolApprovalPolicy } from './tool-approval-verdict';
import { resolveConfiguredToolCallConcurrency, updateToolCallForeachConcurrency } from './tool-call-concurrency';
import type { ToolCallForeachOptions } from './tool-call-concurrency';

function getRequestInputProcessors({
  inputProcessors,
  llmRequestInputProcessors,
}: {
  inputProcessors?: InputProcessorOrWorkflow[];
  llmRequestInputProcessors?: LLMRequestProcessorOrWorkflow[];
}): LLMRequestProcessorOrWorkflow[] {
  if (!llmRequestInputProcessors?.length) {
    return inputProcessors || [];
  }

  if (!inputProcessors?.length) {
    return llmRequestInputProcessors;
  }

  const requestProcessorIds = new Set(
    llmRequestInputProcessors.filter(processor => !isProcessorWorkflow(processor)).map(processor => processor.id),
  );
  const additionalInputProcessors = inputProcessors.filter(
    processor => !isProcessorWorkflow(processor) && !requestProcessorIds.has(processor.id),
  );

  return additionalInputProcessors.length
    ? [...llmRequestInputProcessors, ...additionalInputProcessors]
    : llmRequestInputProcessors;
}

type ProcessOutputStreamResult = {
  collectedChunks: CollectedChunk[];
  toolResultTripwire: TripWire | null;
  /** A processOutputStream abort({ retry: true }) that has a retry left. */
  streamRetryTripwire: TripWire | null;
};

type ProcessOutputStreamOptions<OUTPUT = undefined> = {
  /** Caller-owned buffer, so chunks streamed before a throw are still available to the caller. */
  collectedChunks?: CollectedChunk[];
  tools?: ToolSet;
  /** Reasoning blocks the client has seen open; maintained when interruption is possible. */
  openReasoningIds?: Set<string>;
  runId: string;
  messageId: string;
  includeRawChunks?: boolean;
  messageList: MessageList;
  outputStream: MastraModelOutput<OUTPUT>;
  runState: AgenticRunState;
  options?: LoopConfig<OUTPUT>;
  controller: ReadableStreamDefaultController<StreamChunkType<OUTPUT>>;
  responseFromModel: {
    warnings: any;
    request: any;
    rawResponse: any;
  };
  logger?: IMastraLogger;
  transportRef?: StreamTransportRef;
  transportResolver?: () => StreamTransport | undefined;
  // processToolResult plumbing — let the streaming case 'tool-result' handler
  // invoke output processors after tool.execute() returns and before the result
  // chunk is forwarded to streaming clients.
  outputProcessors?: OutputProcessorOrWorkflow[];
  processorStates?: Map<string, ProcessorState>;
  agentId?: string;
  agent?: Agent<any, any, any, any>;
  processorRetryCount?: number;
  maxProcessorRetries?: number;
  outputWriter?: (chunk: ChunkType, options?: { messageId?: string }) => Promise<void> | void;
  requestContext?: RequestContext;
  toolResultObservability?: Partial<ObservabilityContext>;
  toolResultStepNumber?: number;
  toolResultSteps?: Array<unknown>;
  toolPayloadTransform?: NonNullable<OuterLLMRun['_internal']>['toolPayloadTransform'];
  /**
   * Mastra instance reference. Used to look up the client tool
   * observability ingest implementation when emitting tool-call chunks
   * for client-side tools, so we can attach a W3C trace context carrier
   * the client SDK can extract.
   */
  mastra?: Mastra;
  /** Active tracing context. Parent of any CLIENT_TOOL_CALL spans we create. */
  tracingContext?: TracingContext;
  /** Closure-scoped map for provider tool calls awaiting a result, which may arrive in a later iteration. */
  pendingProviderToolCallsByToolCallId?: Map<string, PendingProviderToolCall>;
  /** Live step tracker, consulted at tool-result time to parent PROVIDER_TOOL_CALL spans. */
  modelSpanTracker?: IModelSpanTracker;
  onCompleteToolCall?: (toolCall: {
    toolCallId: string;
    toolName: string;
    args: unknown;
    providerMetadata?: Record<string, unknown>;
    providerExecuted?: boolean;
  }) => void;
  /**
   * Called the moment the model's terminal chunk is accepted, before any further await.
   * Closing eager dispatch after this function returns instead would leave a window in
   * which an execution settling frees its permit and promotes a queued call, which then
   * runs alongside whatever the foreach picks up under a limit that counted neither.
   */
  onModelFinished?: () => void;
};

/**
 * Walk messageList backwards looking for a tool-invocation part with the given
 * toolCallId in result state. Returns the result value if found, undefined otherwise.
 *
 * Used to read the post-processToolResult value back from the message list so we can
 * sync any processor mutations into the downstream tool-result stream chunk.
 */
function readToolResultFromMessageList(messageList: MessageList, toolCallId: string): unknown {
  const messages = messageList.get.all.db();
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant' || !msg.content?.parts) continue;
    for (const part of msg.content.parts) {
      if (
        part?.type === 'tool-invocation' &&
        part.toolInvocation?.toolCallId === toolCallId &&
        (part.toolInvocation?.state === 'result' || part.toolInvocation?.state === 'output-error')
      ) {
        return part.toolInvocation.result;
      }
    }
  }
  return undefined;
}

type ToolResolvers = {
  resolveTool: (toolName: string) => ToolSet[string] | undefined;
  resolveDirectOrProviderTool: (toolName: string) => ToolSet[string] | undefined;
  resolveDirectOrIdTool: (toolName: string) => ToolSet[string] | undefined;
};

function createToolResolvers(tools?: ToolSet): ToolResolvers {
  let providerToolsByName: Map<string, ToolSet[string]> | undefined;
  let toolsById: Map<string, ToolSet[string]> | undefined;

  const ensureToolIndexes = () => {
    if (providerToolsByName && toolsById) {
      return;
    }

    const nextProviderToolsByName = new Map<string, ToolSet[string]>();
    const nextToolsById = new Map<string, ToolSet[string]>();

    for (const tool of Object.values(tools || {})) {
      if (!tool || typeof tool !== 'object') {
        continue;
      }

      if (isProviderTool(tool)) {
        const providerToolName = getProviderToolName(tool.id);
        if (!nextProviderToolsByName.has(providerToolName)) {
          nextProviderToolsByName.set(providerToolName, tool);
        }

        const explicitProviderName = (tool as { name?: unknown }).name;
        if (typeof explicitProviderName === 'string' && !nextProviderToolsByName.has(explicitProviderName)) {
          nextProviderToolsByName.set(explicitProviderName, tool);
        }
      }

      const toolId = (tool as { id?: unknown }).id;
      if (typeof toolId === 'string' && !nextToolsById.has(toolId)) {
        nextToolsById.set(toolId, tool);
      }
    }

    providerToolsByName = nextProviderToolsByName;
    toolsById = nextToolsById;
  };

  const resolveDirectOrProviderTool = (toolName: string) => {
    const directTool = tools?.[toolName];
    if (directTool) {
      return directTool;
    }
    ensureToolIndexes();
    return providerToolsByName?.get(toolName);
  };
  const resolveDirectOrIdTool = (toolName: string) => {
    const directTool = tools?.[toolName];
    if (directTool) {
      return directTool;
    }
    ensureToolIndexes();
    return toolsById?.get(toolName);
  };

  return {
    resolveTool: toolName => {
      const tool = resolveDirectOrProviderTool(toolName);
      if (tool) {
        return tool;
      }
      ensureToolIndexes();
      return toolsById?.get(toolName);
    },
    resolveDirectOrProviderTool,
    resolveDirectOrIdTool,
  };
}

async function addToolPayloadTransformToChunk<OUTPUT>(
  chunk: ChunkType<OUTPUT>,
  {
    resolveTool,
    policy,
    logger,
  }: {
    resolveTool: ToolResolvers['resolveTool'];
    policy?: NonNullable<OuterLLMRun['_internal']>['toolPayloadTransform'];
    logger?: IMastraLogger;
  },
): Promise<ChunkType<OUTPUT>> {
  const payload = 'payload' in chunk ? chunk.payload : undefined;
  if (!payload || typeof payload !== 'object') {
    return chunk;
  }

  const toolName = (payload as { toolName?: unknown }).toolName;
  const toolCallId = (payload as { toolCallId?: unknown }).toolCallId;
  if (typeof toolName !== 'string' || typeof toolCallId !== 'string') {
    return chunk;
  }

  const tool = resolveTool(toolName);
  chunk = withToolTitle(chunk, tool);
  const source = {
    policy,
    toolTransform: (tool as { transform?: unknown } | undefined)?.transform as any,
  };
  let transform;

  if (chunk.type === 'tool-call') {
    transform = await transformToolPayloadForTargets(
      {
        phase: 'input-available',
        toolName,
        toolCallId,
        input: (payload as { args?: unknown }).args,
        providerMetadata: (payload as { providerMetadata?: Record<string, unknown> }).providerMetadata,
      },
      source,
      logger,
    );
  } else if (chunk.type === 'tool-call-delta') {
    transform = await transformToolPayloadForTargets(
      {
        phase: 'input-delta',
        toolName,
        toolCallId,
        inputTextDelta: (payload as { argsTextDelta?: string }).argsTextDelta,
        providerMetadata: (payload as { providerMetadata?: Record<string, unknown> }).providerMetadata,
      },
      source,
      logger,
    );
  } else if (chunk.type === 'tool-result') {
    chunk = withToolPayloadTransformMetadata(
      chunk,
      await transformToolPayloadForTargets(
        {
          phase: 'input-available',
          toolName,
          toolCallId,
          input: (payload as { args?: unknown }).args,
          providerMetadata: (payload as { providerMetadata?: Record<string, unknown> }).providerMetadata,
        },
        source,
        logger,
      ),
    );
    transform = await transformToolPayloadForTargets(
      {
        phase: 'output-available',
        toolName,
        toolCallId,
        input: (payload as { args?: unknown }).args,
        output: (payload as { result?: unknown }).result,
        providerMetadata: (payload as { providerMetadata?: Record<string, unknown> }).providerMetadata,
      },
      source,
      logger,
    );
  } else if (chunk.type === 'tool-error') {
    chunk = withToolPayloadTransformMetadata(
      chunk,
      await transformToolPayloadForTargets(
        {
          phase: 'input-available',
          toolName,
          toolCallId,
          input: (payload as { args?: unknown }).args,
          providerMetadata: (payload as { providerMetadata?: Record<string, unknown> }).providerMetadata,
        },
        source,
        logger,
      ),
    );
    transform = await transformToolPayloadForTargets(
      {
        phase: 'error',
        toolName,
        toolCallId,
        input: (payload as { args?: unknown }).args,
        error: (payload as { error?: unknown }).error,
        providerMetadata: (payload as { providerMetadata?: Record<string, unknown> }).providerMetadata,
      },
      source,
      logger,
    );
  }

  return withToolPayloadTransformMetadata(chunk, transform);
}

function buildResponseModelMetadata(
  runState: AgenticRunState,
  model?: { provider?: string; modelId?: string },
  tracingContext?: TracingContext,
): { metadata: Record<string, unknown> } | undefined {
  const metadata: Record<string, unknown> = {};
  const modelId = model?.modelId ?? runState.state.responseMetadata?.modelId;

  if (modelId) {
    metadata.modelId = modelId;
  }

  if (model?.provider) {
    metadata.provider = model.provider;
  }

  // Correlate the persisted message with its trace (#19891). Message rows carry no
  // traceId column and spans carry no messageId, so this metadata is the only link
  // between a stored assistant message and the trace that produced it. Use the same
  // root export span the stream result uses for its own traceId so both agree.
  const traceId = getRootExportSpan(tracingContext?.currentSpan)?.externalTraceId;

  if (traceId) {
    metadata.traceId = traceId;
  }

  return Object.keys(metadata).length > 0 ? { metadata } : undefined;
}

function buildTripWireBailResponse<OUTPUT = undefined, TOOLS extends ToolSet = ToolSet>({
  error,
  controller,
  runId,
  model,
  messageList,
  messageId,
  stepTools,
  _internal,
}: {
  error: TripWire;
  controller: ReadableStreamDefaultController<StreamChunkType<OUTPUT>>;
  runId: string;
  model: MastraLanguageModel;
  messageList: MessageList;
  messageId: string;
  stepTools?: TOOLS;
  _internal: OuterLLMRun<TOOLS, OUTPUT>['_internal'];
}) {
  const tripwireChunk: ChunkType<OUTPUT> = {
    type: 'tripwire',
    runId,
    from: ChunkFrom.AGENT,
    payload: {
      reason: error.message,
      retry: error.options?.retry,
      metadata: error.options?.metadata,
      processorId: error.processorId,
    },
  };

  safeEnqueue(controller, tripwireChunk);

  const runState = new AgenticRunState({
    _internal,
    model,
  });

  return {
    callBail: true,
    outputStream: new MastraModelOutput<OUTPUT>({
      model: {
        modelId: model.modelId,
        provider: model.provider,
        version: model.specificationVersion,
      },
      stream: new ReadableStream({
        start(c) {
          c.enqueue(tripwireChunk);
          c.close();
        },
      }),
      messageList,
      messageId,
      options: { runId },
    }),
    runState,
    stepTools,
  };
}

async function processOutputStream<OUTPUT = undefined>({
  collectedChunks = [],
  tools,
  messageId,
  messageList,
  outputStream,
  runState,
  options,
  controller,
  responseFromModel,
  includeRawChunks,
  logger,
  transportRef,
  transportResolver,
  outputProcessors,
  processorStates,
  agentId,
  agent,
  processorRetryCount,
  maxProcessorRetries,
  outputWriter,
  requestContext,
  toolResultObservability,
  toolResultStepNumber,
  toolResultSteps,
  toolPayloadTransform,
  mastra,
  tracingContext,
  pendingProviderToolCallsByToolCallId,
  modelSpanTracker,
  onCompleteToolCall,
  onModelFinished,
  openReasoningIds,
}: ProcessOutputStreamOptions<OUTPUT>): Promise<ProcessOutputStreamResult> {
  let transportSet = false;
  let hasStepContent = false;
  // Like hasStepContent, but reasoning alone does not count: it is not an answer.
  let hasAnswerContent = false;
  let toolResultTripwire: TripWire | null = null;
  let streamRetryTripwire: TripWire | null = null;
  let toolResultProcessorRunner: ProcessorRunner | null = null;
  const getToolResultProcessorRunner = (): ProcessorRunner => {
    if (toolResultProcessorRunner) return toolResultProcessorRunner;
    toolResultProcessorRunner = new ProcessorRunner({
      inputProcessors: [],
      outputProcessors: outputProcessors ?? [],
      logger: logger || new ConsoleLogger({ level: 'error' }),
      agentName: agentId || 'unknown',
      agent,
      processorStates,
    });
    return toolResultProcessorRunner;
  };
  const toolResultWriter: ProcessorStreamWriter | undefined = outputWriter
    ? {
        custom: async (data: { type: string }, customOptions?: { messageId?: string }) =>
          outputWriter(data as ChunkType, { ...customOptions, messageId: outputStream.messageId }),
      }
    : undefined;
  const { resolveTool, resolveDirectOrProviderTool, resolveDirectOrIdTool } = createToolResolvers(tools);
  const clientToolArgsTextByToolCallId = new Map<string, string[]>();
  const clientToolObservabilityByToolCallId = new Map<
    string,
    {
      carrier: unknown;
      span: AnySpan;
      ended: boolean;
    }
  >();

  const endClientToolObservabilitySpan = (toolCallId: string, args?: unknown): void => {
    const entry = clientToolObservabilityByToolCallId.get(toolCallId);
    if (!entry || entry.ended) {
      clientToolArgsTextByToolCallId.delete(toolCallId);
      return;
    }

    entry.span.end(args !== undefined ? { metadata: { args } } : undefined);
    entry.ended = true;
    clientToolArgsTextByToolCallId.delete(toolCallId);
  };

  const parseClientToolArgsFromDeltas = (toolCallId: string): unknown | undefined => {
    const deltas = clientToolArgsTextByToolCallId.get(toolCallId);
    if (!deltas?.length) {
      return undefined;
    }

    const input = deltas.join('');
    if (!input) {
      return undefined;
    }

    try {
      return JSON.parse(input);
    } catch {
      return undefined;
    }
  };

  const injectClientToolObservability = ({
    toolCallId,
    toolName,
    args,
    providerExecuted,
    payload,
  }: {
    toolCallId: string;
    toolName: string;
    args?: unknown;
    providerExecuted?: boolean;
    payload: Record<string, unknown> & { observability?: unknown };
  }) => {
    const toolDef = resolveDirectOrProviderTool(toolName);
    const inferredProviderExecuted = inferProviderExecuted(providerExecuted, toolDef);
    const isClientTool = !inferredProviderExecuted && !(toolDef as { execute?: unknown } | undefined)?.execute;

    if (!isClientTool || !mastra || !tracingContext?.currentSpan) {
      return { toolDef, inferredProviderExecuted };
    }

    const existingCarrier = clientToolObservabilityByToolCallId.get(toolCallId);
    if (existingCarrier) {
      payload.observability = existingCarrier.carrier;
      if (args !== undefined) {
        endClientToolObservabilitySpan(toolCallId, args);
      }
      return { toolDef, inferredProviderExecuted };
    }

    const proxy = mastra.observability?.getClientObservabilityProxy?.();
    if (!proxy) {
      return { toolDef, inferredProviderExecuted };
    }

    try {
      // Unlike PROVIDER_TOOL_CALL, this span must exist at call time so proxy.inject
      // can place its trace carrier into the outgoing tool-call payload, and the tool
      // runs outside the step lifecycle — so it anchors to AGENT_RUN, not the step.
      const parentSpan =
        tracingContext.currentSpan.type === SpanType.AGENT_RUN
          ? tracingContext.currentSpan
          : (tracingContext.currentSpan.findParent(SpanType.AGENT_RUN) ?? tracingContext.currentSpan);
      const clientToolSpan = parentSpan.createChildSpan({
        type: SpanType.CLIENT_TOOL_CALL,
        name: `client_tool: '${toolName}'`,
        entityType: EntityType.TOOL,
        entityId: toolName,
        entityName: toolName,
        attributes: {
          toolDescription: (toolDef as { description?: string } | undefined)?.description,
          toolType: 'client-tool',
        },
        ...(args !== undefined ? { input: args } : {}),
      });
      if (clientToolSpan) {
        const carrier = proxy.inject(clientToolSpan);
        const entry = { carrier, span: clientToolSpan, ended: false };
        clientToolObservabilityByToolCallId.set(toolCallId, entry);
        payload.observability = carrier;
        if (args !== undefined) {
          endClientToolObservabilitySpan(toolCallId, args);
        }
      }
    } catch (err) {
      logger?.warn?.('[ClientObservabilityProxy] failed to create CLIENT_TOOL_CALL span', {
        error: err instanceof Error ? err.message : String(err),
        toolName,
      });
    }

    return { toolDef, inferredProviderExecuted };
  };

  const recordProviderToolCall = ({
    toolCallId,
    toolName,
    args,
    providerExecuted,
  }: {
    toolCallId: string;
    toolName: string;
    args?: unknown;
    providerExecuted?: boolean;
  }) => {
    if (!pendingProviderToolCallsByToolCallId || !tracingContext?.currentSpan) {
      return;
    }

    const toolDef = resolveDirectOrProviderTool(toolName);
    const inferredProviderExecuted = inferProviderExecuted(providerExecuted, toolDef);

    if (!inferredProviderExecuted) {
      return;
    }

    const existingEntry = pendingProviderToolCallsByToolCallId.get(toolCallId);
    if (existingEntry) {
      // If args arrive after the call was first recorded (e.g. from
      // tool-call-input-streaming-start), fill them in.
      if (args !== undefined && existingEntry.args === undefined) {
        existingEntry.args = args;
      }
      return;
    }

    const fallbackParentSpan =
      tracingContext.currentSpan.type === SpanType.AGENT_RUN
        ? tracingContext.currentSpan
        : (tracingContext.currentSpan.findParent(SpanType.AGENT_RUN) ?? tracingContext.currentSpan);

    pendingProviderToolCallsByToolCallId.set(toolCallId, {
      toolName,
      args,
      startTime: new Date(),
      toolDescription: (toolDef as { description?: string } | undefined)?.description,
      fallbackParentSpan,
    });
  };

  // The structured-output transformer emits its error before the model's `finish` chunk. After
  // such an error we read on, without handling chunks, only until `finish` so the output records
  // that chunk's usage.
  let awaitingFinishAfterStructuredOutputError = false;

  for await (let chunk of outputStream._getBaseStream()) {
    // Stop processing chunks if the abort signal has fired.
    // Some LLM providers continue streaming data after abort (e.g. due to buffering),
    // so we must check the signal on each iteration to avoid accumulating the full
    // response into the messageList after the caller has disconnected.
    if (options?.abortSignal?.aborted) {
      break;
    }

    if (!chunk) {
      continue;
    }

    // Not forwarded when the step will be retried: readers stop at a tripwire chunk.
    if (
      chunk.type === 'tripwire' &&
      chunk.payload.retry &&
      maxProcessorRetries !== undefined &&
      (processorRetryCount ?? 0) < maxProcessorRetries
    ) {
      const { reason, metadata, processorId } = chunk.payload;
      streamRetryTripwire = new TripWire(reason, { retry: true, metadata }, processorId);
      break;
    }

    if (awaitingFinishAfterStructuredOutputError) {
      if (chunk.type === 'finish') break;
      continue;
    }

    if (openReasoningIds) trackOpenReasoning(chunk, openReasoningIds);

    if (!transportSet && transportRef && transportResolver) {
      const transport = transportResolver();
      if (transport) {
        transportRef.current = transport;
        transportSet = true;
      }
    }

    if (chunk.type == 'object' || chunk.type == 'object-result') {
      hasStepContent = true;
      hasAnswerContent = true;
      controller.enqueue(chunk);
      continue;
    }

    chunk = await addToolPayloadTransformToChunk(chunk, {
      resolveTool,
      policy: toolPayloadTransform,
      logger,
    });

    let toolInputStartToolDef: ToolSet[string] | undefined;
    if (chunk.type === 'tool-call-input-streaming-start') {
      ({ toolDef: toolInputStartToolDef } = injectClientToolObservability({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        providerExecuted: chunk.payload.providerExecuted,
        payload: chunk.payload as unknown as Record<string, unknown> & { observability?: unknown },
      }));
      recordProviderToolCall({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        providerExecuted: chunk.payload.providerExecuted,
      });
    } else if (chunk.type === 'tool-call-delta') {
      const toolCallId = chunk.payload.toolCallId;
      if (toolCallId && chunk.payload.argsTextDelta) {
        const deltas = clientToolArgsTextByToolCallId.get(toolCallId) ?? [];
        deltas.push(chunk.payload.argsTextDelta);
        clientToolArgsTextByToolCallId.set(toolCallId, deltas);
      }
    } else if (chunk.type === 'tool-call-input-streaming-end') {
      const parsedArgs = parseClientToolArgsFromDeltas(chunk.payload.toolCallId);
      if (parsedArgs !== undefined) {
        endClientToolObservabilitySpan(chunk.payload.toolCallId, parsedArgs);
      }
    } else if (chunk.type === 'tool-call') {
      injectClientToolObservability({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        args: chunk.payload.args,
        providerExecuted: chunk.payload.providerExecuted,
        payload: chunk.payload as unknown as Record<string, unknown> & { observability?: unknown },
      });
      recordProviderToolCall({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        args: chunk.payload.args,
        providerExecuted: chunk.payload.providerExecuted,
      });
      onCompleteToolCall?.({
        toolCallId: chunk.payload.toolCallId,
        toolName: chunk.payload.toolName,
        args: chunk.payload.args,
        providerMetadata: chunk.payload.providerMetadata,
        providerExecuted: chunk.payload.providerExecuted,
      });
    }

    if (STEP_CONTENT_CHUNK_TYPES.has(chunk.type)) {
      hasStepContent = true;
      // An empty text-delta can still arrive to carry provider metadata (e.g. a Gemini
      // thought signature), and a source is a citation; neither is part of an answer.
      const isEmptyTextDelta = chunk.type === 'text-delta' && !chunk.payload.text;
      if (chunk.type !== 'reasoning-delta' && chunk.type !== 'source' && !isEmptyTextDelta) hasAnswerContent = true;
    }

    // Collect every chunk for post-stream message building
    collectedChunks.push({
      type: chunk.type,
      payload: 'payload' in chunk ? chunk.payload : undefined,
      metadata: chunk.metadata,
    });

    // Track the assistant text emitted so far so an abort can hand the caller
    // the partial response. This sits after the `abortSignal.aborted` break
    // above, so chunks a provider keeps sending post-abort are never included.
    if (chunk.type === 'text-delta') {
      runState.setState({ partialText: runState.state.partialText + chunk.payload.text });
    }

    switch (chunk.type) {
      case 'response-metadata': {
        // Providers may split metadata across several chunks (e.g. id first, modelId later),
        // so keep earlier values for fields a chunk omits.
        const previous = runState.state.responseMetadata;
        runState.setState({
          responseMetadata: {
            id: chunk.payload.id ?? previous?.id,
            timestamp: chunk.payload.timestamp ?? previous?.timestamp,
            modelId: chunk.payload.modelId ?? previous?.modelId,
            headers: chunk.payload.headers ?? previous?.headers,
          },
        });
        break;
      }

      case 'tool-call-input-streaming-start': {
        const tool = toolInputStartToolDef || resolveDirectOrIdTool(chunk.payload.toolName);

        if (tool && 'onInputStart' in tool) {
          try {
            await tool?.onInputStart?.({
              toolCallId: chunk.payload.toolCallId,
              messages: messageList.get.input.aiV5.model(),
              abortSignal: options?.abortSignal,
            });
          } catch (error) {
            logger?.error('Error calling onInputStart', error);
          }
        }

        safeEnqueue(controller, chunk);
        break;
      }

      case 'tool-call-delta': {
        const tool = chunk.payload.toolName ? resolveDirectOrIdTool(chunk.payload.toolName) : undefined;

        if (tool && 'onInputDelta' in tool) {
          try {
            await tool?.onInputDelta?.({
              inputTextDelta: chunk.payload.argsTextDelta,
              toolCallId: chunk.payload.toolCallId,
              messages: messageList.get.input.aiV5.model(),
              abortSignal: options?.abortSignal,
            });
          } catch (error) {
            logger?.error('Error calling onInputDelta', error);
          }
        }
        safeEnqueue(controller, chunk);
        break;
      }

      case 'finish': {
        onModelFinished?.();
        runState.setState({
          providerOptions: chunk.payload.metadata?.providerMetadata ?? chunk.payload.providerMetadata,
          stepResult: {
            reason: chunk.payload.reason,
            rawReason: chunk.payload.stepResult.rawReason,
            logprobs: chunk.payload.logprobs,
            warnings: responseFromModel.warnings,
            totalUsage: chunk.payload.totalUsage,
            headers: responseFromModel.rawResponse?.headers,
            messageId,
            isContinued: !TERMINAL_FINISH_REASONS.includes(chunk.payload.stepResult.reason),
            request: responseFromModel.request,
          },
        });

        // A provider can end the stream with finishReason 'error' without ever enqueueing
        // an error part (e.g. Google reports MALFORMED_FUNCTION_CALL this way). Without a
        // synthesized error the run would close silently: no error chunk, no onError, and
        // callers could not tell this apart from a turn that simply produced no text.
        // Route it through the same deferred-error path as a real error part so error
        // processors still get a chance to intercept and retry.
        if (chunk.payload.stepResult.reason === 'error' && !runState.state.hasErrored) {
          const rawReason = chunk.payload.stepResult.rawReason;
          const syntheticError = new MastraError({
            id: 'AGENT_STREAM_ERROR',
            text: rawReason
              ? `Agent stream finished with finishReason "error" (provider reported "${rawReason}") but no error payload was provided`
              : 'Agent stream finished with finishReason "error" but no error payload was provided',
            domain: ErrorDomain.AGENT,
            category: ErrorCategory.SYSTEM,
            details: {
              runId: chunk.runId,
              ...(rawReason && { rawFinishReason: rawReason }),
            },
          });

          runState.setState({
            hasErrored: true,
            apiError: syntheticError,
            deferredErrorChunk: {
              type: 'error',
              runId: chunk.runId,
              from: chunk.from,
              payload: { error: syntheticError },
            },
          });
        }

        // A provider can also close the stream cleanly with finishReason 'other' without
        // producing any output (e.g. @ai-sdk/openai defaults to 'other' when the SSE
        // stream ends before a response.completed event arrives). 'other' is not terminal,
        // so the loop would re-issue the identical request and spin until maxSteps
        // (issue #21897). When the step produced zero output, treat it as a stream error
        // via the same deferred-error path so error processors can intercept and retry
        // boundedly. A finish with reason 'other' that DID produce output continues as usual.
        if (chunk.payload.stepResult.reason === 'other' && !hasStepContent && !runState.state.hasErrored) {
          const rawReason = chunk.payload.stepResult.rawReason;
          const syntheticError = new MastraError({
            id: 'AGENT_STREAM_ERROR',
            text: rawReason
              ? `Agent stream finished with finishReason "other" (provider reported "${rawReason}") without producing any output`
              : 'Agent stream finished with finishReason "other" without producing any output',
            domain: ErrorDomain.AGENT,
            category: ErrorCategory.SYSTEM,
            details: {
              runId: chunk.runId,
              ...(rawReason && { rawFinishReason: rawReason }),
            },
          });

          runState.setState({
            hasErrored: true,
            apiError: syntheticError,
            deferredErrorChunk: {
              type: 'error',
              runId: chunk.runId,
              from: chunk.from,
              payload: { error: syntheticError },
            },
            stepResult: {
              ...runState.state.stepResult,
              reason: 'error',
              isContinued: false,
            },
          });
        }

        // A model that spends its whole output budget before answering (typically all of it
        // on reasoning) stops with finishReason 'length' and no text. Truncated text is a
        // usable result, but an empty one is not: without an error the caller just gets ''.
        // Report it the way AgentController does, through the deferred-error path.
        if (chunk.payload.stepResult.reason === 'length' && !hasAnswerContent && !runState.state.hasErrored) {
          const syntheticError = new MastraError({
            id: 'AGENT_STREAM_ERROR',
            text: `${describeNonSuccessFinishReason('length', chunk.payload.metadata?.providerMetadata ?? chunk.payload.providerMetadata)} The step produced no text or tool calls; increase maxOutputTokens to leave room for the answer.`,
            domain: ErrorDomain.AGENT,
            category: ErrorCategory.USER,
            details: {
              runId: chunk.runId,
              finishReason: 'length',
            },
          });

          runState.setState({
            hasErrored: true,
            apiError: syntheticError,
            deferredErrorChunk: {
              type: 'error',
              runId: chunk.runId,
              from: chunk.from,
              payload: { error: syntheticError },
            },
          });
        }
        break;
      }

      case 'error':
        if (isAbortError(chunk.payload.error) && options?.abortSignal?.aborted) {
          break;
        }

        runState.setState({
          hasErrored: true,
          apiError: chunk.payload.error,
        });

        runState.setState({
          stepResult: {
            isContinued: false,
            reason: 'error',
          },
        });

        // Defer enqueueing the error chunk — processAPIError handlers may intercept it
        // after processOutputStream completes and signal a retry instead.
        // Store the chunk so it can be enqueued later if no retry occurs.
        runState.setState({
          deferredErrorChunk: chunk,
        });
        break;

      case 'tool-result': {
        // Partial provider results (e.g. OpenAI image_generation partial images) are
        // streamed as-is; only the final result is processed, saved and ends the span.
        if (chunk.payload.preliminary) {
          safeEnqueue(controller, chunk);
          break;
        }
        // Patch deferred provider-executed tool results inline.
        // When a provider tool is deferred (e.g., Anthropic web_search called alongside
        // a client tool), the tool-call arrives in step N and is added to messageList as
        // state:'call' by buildMessagesFromChunks. The tool-result arrives in step N+1's
        // stream. We patch the existing call part to state:'result' with real data here
        // so the messageList is up-to-date as early as possible.
        // For same-stream results (call + result in one step), no matching part exists yet
        // so updateToolInvocation returns false — buildMessagesFromChunks handles the merge.
        // Use a presence check so a tool that legitimately returns `null` still triggers
        // processToolResult (governance integrations may need to inspect/redact null).
        if ('result' in chunk.payload) {
          const resultToolDef = resolveDirectOrProviderTool(chunk.payload.toolName);
          const inferredProviderExecuted = inferProviderExecuted(chunk.payload.providerExecuted, resultToolDef);

          // Run processToolResult BEFORE the raw result is persisted to messageList.
          // This honors the "scan before history / next LLM call" guarantee — if a
          // processor aborts via TripWire, the raw value never makes it into the
          // assembled messageList. A processor that wants to redact can still call
          // messageList.updateToolInvocation itself; the runtime then reads the
          // post-processor result back and uses that for the deferred outer write.
          //
          // This case path covers provider-executed deferred tools (e.g. Anthropic
          // web_search) whose results arrive in a later LLM stream. Client-executed
          // tools take a different path through llm-mapping-step.ts, which has its
          // own processToolResult invocation site.
          if (outputProcessors && outputProcessors.length > 0) {
            try {
              await getToolResultProcessorRunner().runProcessToolResult({
                steps: (toolResultSteps ?? []) as Array<StepResult<any>>,
                messages: messageList.get.all.db(),
                messageList,
                stepNumber: toolResultStepNumber ?? 0,
                toolName: chunk.payload.toolName,
                toolCallId: chunk.payload.toolCallId,
                toolArgs: chunk.payload.args,
                result: chunk.payload.result,
                providerExecuted: inferredProviderExecuted,
                ...(toolResultObservability ?? {}),
                requestContext,
                retryCount: processorRetryCount ?? 0,
                writer: toolResultWriter,
                abortSignal: options?.abortSignal,
              });

              // Sync any processor mutation back into the chunk so streaming clients
              // see the post-processor value, not the raw tool return.
              const postProcessorResult = readToolResultFromMessageList(messageList, chunk.payload.toolCallId);
              if (postProcessorResult !== undefined && postProcessorResult !== chunk.payload.result) {
                (chunk.payload as { result: unknown }).result = postProcessorResult;
              }
            } catch (error) {
              if (error instanceof TripWire) {
                toolResultTripwire = error;
                logger?.warn('Tool result processor tripwire triggered', {
                  reason: error.message,
                  processorId: error.processorId,
                  retry: error.options?.retry,
                });
                // Stop processing further chunks; the outer LLM execution step
                // joins this tripwire with the existing processOutputStep tripwire path.
                // The raw tool result was never persisted to messageList — the abort
                // honors the "scan before history" guarantee.
                runState.setState({ hasErrored: true });
                break;
              }
              logger?.error('Error in processToolResult processors:', error);
              throw error;
            }
          }

          // Patch the deferred tool-call to state:'result' with the (possibly
          // post-processor-mutated) value. For same-stream results no matching
          // part exists yet — updateToolInvocation returns false and
          // buildMessagesFromChunks handles the merge.
          messageList.updateToolInvocation({
            type: 'tool-invocation',
            toolInvocation: {
              toolCallId: chunk.payload.toolCallId,
              toolName: chunk.payload.toolName,
              args: chunk.payload.args,
              ...getToolResultInvocationState(chunk.payload),
            },
            providerMetadata: withToolPayloadTransformProviderMetadata(chunk.payload.providerMetadata, chunk.metadata),
            providerExecuted: inferredProviderExecuted,
          });
        }
        // The result determines which MODEL_STEP owns the provider tool call, so the
        // PROVIDER_TOOL_CALL span is created now, backdated to the tool-call chunk.
        if (pendingProviderToolCallsByToolCallId) {
          const pending = pendingProviderToolCallsByToolCallId.get(chunk.payload.toolCallId);
          if (pending) {
            // Re-fetch the live step context so the span parents under whichever
            // MODEL_STEP is open right now (mirrors the durable path); a live
            // lookup never returns a closed step.
            endPendingProviderToolSpan({
              toolCallId: chunk.payload.toolCallId,
              pending,
              parentSpan: modelSpanTracker?.getTracingContext()?.currentSpan ?? pending.fallbackParentSpan,
              result: { output: chunk.payload.result, isError: chunk.payload.isError },
              logger,
            });
            pendingProviderToolCallsByToolCallId.delete(chunk.payload.toolCallId);
          }
        }
        safeEnqueue(controller, chunk);
        break;
      }

      case 'tool-call': {
        safeEnqueue(controller, chunk);
        break;
      }
      default:
        safeEnqueue(controller, chunk);
    }

    if (
      [
        'text-delta',
        'reasoning-delta',
        'source',
        'tool-call',
        'tool-call-input-streaming-start',
        'tool-call-delta',
        'tool-call-input-streaming-end',
        'raw',
      ].includes(chunk.type)
    ) {
      if (chunk.type === 'raw' && !includeRawChunks) {
        continue;
      }

      await options?.onChunk?.(chunk);
    }

    if (runState.state.hasErrored) {
      if (chunk.type === 'error' && isStructuredOutputError(chunk.payload.error)) {
        awaitingFinishAfterStructuredOutputError = true;
        continue;
      }
      break;
    }
  }

  for (const [toolCallId, entry] of clientToolObservabilityByToolCallId.entries()) {
    if (!entry.ended) {
      const parsedArgs = parseClientToolArgsFromDeltas(toolCallId);
      entry.span.end(parsedArgs !== undefined ? { metadata: { args: parsedArgs } } : undefined);
      entry.ended = true;
    }
  }
  clientToolArgsTextByToolCallId.clear();

  return { collectedChunks, toolResultTripwire, streamRetryTripwire };
}

/**
 * What the next step needs to stay on the model serving this generation. A resumed run
 * resolves its models again, and the list can come back in another order: the id finds the
 * model again when the caller named it, the first one included.
 */
function carriedFallbackModel(models: ModelManagerModelConfig[], index: number, triesEarlierEntries: boolean) {
  if (models.length < 2) return {};
  return {
    ...(index > 0 ? { fallbackModelIndex: index } : {}),
    fallbackModelId: models[index]?.id,
    ...(triesEarlierEntries ? { fallbackModelTriesEarlierEntries: true } : {}),
  };
}

function carriedFallbackModelIndex(
  models: ModelManagerModelConfig[],
  carried: { fallbackModelIndex?: number; fallbackModelId?: string },
): number {
  const saved = carried.fallbackModelIndex ?? 0;
  // Two models can share an id: the saved position tells them apart.
  if (models[saved]?.id === carried.fallbackModelId) return saved;
  const byId = models.findIndex(candidate => candidate.id === carried.fallbackModelId);
  // An unnamed model gets a new random id each time the models resolve: its position is all there is.
  return byId >= 0 ? byId : carried.fallbackModelIndex || 0;
}

/**
 * True when a resumed run found its model by id at another position than the one it saved: the
 * list came back in another order, so the entries now ahead of that model were not tried yet.
 */
function resumedInAnotherOrder(
  models: ModelManagerModelConfig[],
  carried: { fallbackModelIndex?: number; fallbackModelId?: string },
): boolean {
  const saved = carried.fallbackModelIndex ?? 0;
  if (carried.fallbackModelId === undefined || models[saved]?.id === carried.fallbackModelId) return false;
  return models.some(candidate => candidate.id === carried.fallbackModelId);
}

function executeStreamWithFallbackModels<T>(
  models: ModelManagerModelConfig[],
  logger?: IMastraLogger,
  startIndex = 0,
  throwIfInterrupted?: () => void,
  tryEntriesBeforeStart = false,
  // prepareStep/processInputStep can replace modelConfig.model for an attempt; name the model that ran.
  executedModel?: () => MastraLanguageModel | undefined,
): ExecuteStreamModelManager<T> {
  return async callback => {
    const order = [...models.slice(startIndex), ...(tryEntriesBeforeStart ? models.slice(0, startIndex) : [])];
    let finalResult: T | undefined;
    let lastError: unknown;
    for (const [attempt, modelConfig] of order.entries()) {
      try {
        const isLastModel = attempt === order.length - 1;
        finalResult = await callback(modelConfig, isLastModel);
        break;
      } catch (err) {
        throwIfInterrupted?.();
        // TripWire errors should be re-thrown immediately - they are intentional aborts
        // from processors (e.g., processInputStep) and should not trigger model retries
        if (err instanceof TripWire) {
          throw err;
        }

        // A total-run timeout is a hard deadline for the whole run, so it must not be
        // laundered into an attempt against the next fallback model. A step timeout is
        // a per-model failure and does fall through to the next model.
        if (isMastraTimeoutError(err) && err.timeoutType === 'total') {
          throw err;
        }

        lastError = err;

        const nextModel = order[attempt + 1];
        const failedModel = executedModel?.() ?? modelConfig.model;
        if (APICallError.isInstance(err)) {
          const modelId = modelLogLabel(failedModel);
          if (nextModel) {
            const nextModelId = modelLogLabel(nextModel.model);
            logger?.warn(
              ...providerErrorLogArgs(
                `Model ${modelId} failed; falling back to ${nextModelId} (attempt ${attempt + 1}/${order.length})`,
                err,
              ),
            );
          } else {
            logger?.error(...providerErrorLogArgs(`Error executing model ${modelId}`, err));
          }
          logger?.debug('Upstream LLM API error details', { error: err });
        } else if (nextModel) {
          logger?.warn(`Model ${failedModel.modelId} failed; falling back to ${nextModel.model.modelId}`, {
            error: err,
            modelId: failedModel.modelId,
            nextModelId: nextModel.model.modelId,
            attempt: attempt + 1,
            totalModels: order.length,
          });
        } else {
          logger?.error(`Error executing model ${failedModel.modelId}`, err);
        }
      }
    }
    if (typeof finalResult === 'undefined') {
      const fatalError = lastError ?? new Error('Exhausted all fallback models without receiving a result.');
      // The last attempt already logged an upstream API error at ERROR.
      if (!APICallError.isInstance(fatalError)) {
        logger?.error('Exhausted all fallback models.', fatalError);
      }
      throw fatalError;
    }
    return finalResult;
  };
}

function modelLogLabel(model: { provider?: string; modelId: string }): string {
  const modelId = singleLineLogText(model.modelId, 100);
  return model.provider ? `${singleLineLogText(model.provider, 100)}/${modelId}` : modelId;
}

export function createLLMExecutionStep<TOOLS extends ToolSet = ToolSet, OUTPUT = undefined>({
  models,
  _internal,
  messageId: messageIdPassed,
  runId,
  tools,
  toolChoice,
  activeTools,
  messageList,
  includeRawChunks,
  modelSettings,
  providerOptions,
  options,
  toolCallStreaming,
  controller,
  structuredOutput,
  outputProcessors,
  inputProcessors,
  llmRequestInputProcessors,
  errorProcessors,
  hasConfiguredErrorProcessors,
  logger,
  agentId,
  agent,
  downloadRetries,
  downloadConcurrency,
  processorStates,
  requestContext,
  methodType,
  requireToolApproval,
  toolCallConcurrency,
  toolCallForeachOptions,
  modelSpanTracker,
  autoResumeSuspendedTools,
  maxProcessorRetries,
  workspace,
  outputWriter,
  mastra,
  snapshotMastra,
  tracingScope,
  rotateResponseMessageId: rotateLoopResponseMessageId,
  eagerCoordinator,
  eagerToolCallStep,
  runAbortSignal,
  streamState,
}: OuterLLMRun<TOOLS, OUTPUT> & {
  toolCallForeachOptions?: ToolCallForeachOptions;
  eagerCoordinator?: EagerToolExecutionCoordinator;
  eagerToolCallStep?: { execute: (context: any) => Promise<unknown> };
}) {
  const configuredToolCallConcurrency = resolveConfiguredToolCallConcurrency(toolCallConcurrency);

  let currentIteration = 0;
  let eagerAbortListenerRegistered = false;
  // Built the first time a model needs it, then shared by every step and fallback of the run.
  let nullConvertingSchema: StructuredOutputOptions<OUTPUT>['schema'] | undefined;
  // Where each accepted step's content sits in the response, by step index. A queued
  // signal can rotate the response message mid-run, so counting step-start markers
  // would read the wrong parts.
  const transcriptSteps: (TranscriptStep | undefined)[] = [];
  const apiErrorRows: Array<{ messageId: string; part: { type: `data-${string}`; data: unknown } }> = [];
  const restoreApiErrorRows = (messageId: string) => {
    const parts = messageList.get.all.db().find(message => message.id === messageId)?.content.parts ?? [];
    const missing = apiErrorRows
      .filter(row => row.messageId === messageId)
      .filter(row => !parts.some(part => part.type === row.part.type && deepEqual(part.data, row.part.data)))
      .map(row => row.part);
    if (missing.length === 0) return;
    messageList.add(
      { id: messageId, role: 'assistant', content: { format: 2, parts: missing }, createdAt: new Date() },
      'response',
    );
  };
  const pendingProviderToolCallsByToolCallId = new Map<string, PendingProviderToolCall>();

  const cleanupProviderToolSpans = (terminal: boolean) => {
    if (!terminal) {
      return;
    }
    for (const [toolCallId, pending] of pendingProviderToolCallsByToolCallId.entries()) {
      endPendingProviderToolSpan({ toolCallId, pending, parentSpan: pending.fallbackParentSpan, logger });
    }
    pendingProviderToolCallsByToolCallId.clear();
  };

  return createStep({
    id: 'llm-execution' as const,
    inputSchema: llmIterationOutputSchema,
    outputSchema: llmIterationOutputSchema,
    execute: async ({ inputData, bail, tracingContext }) => {
      currentIteration++;
      // Resolve run-scoped state from either the Mastra-managed RunScope or
      // the legacy `_internal` bag (back-compat for tests).
      const scopeCtx: RunScopeContext = { mastra: mastra ?? snapshotMastra, runId, _internal };

      // Input queued while this request has produced only reasoning cancels the request
      // (not the run), and the step returns so the loop asks again with that input.
      const subscribePendingSignals = readScoped(scopeCtx, SUBSCRIBE_PENDING_SIGNALS_KEY, 'subscribePendingSignals');
      const interruption = new AbortController();
      let interruptionOutcome: SpanTermination = { outcome: 'interrupted', stopReason: 'signal_received' };
      let interruptible = false;
      let queuedDuringRead = false;
      const stopListening = subscribePendingSignals?.(runId, signals => {
        queuedDuringRead = true;
        if (interruptible && !options?.abortSignal?.aborted && !interruption.signal.aborted) {
          interruptionOutcome = {
            outcome: 'interrupted',
            stopReason: 'signal_received',
            stopReasonContext: snapshotSignalOutcome(signals),
          };
          interruption.abort(new Error('Interrupted by a queued signal'));
        }
      });
      const throwIfInterrupted = () => {
        if (interruption.signal.aborted) throw interruption.signal.reason;
      };
      const modelOptions = subscribePendingSignals
        ? {
            ...options,
            abortSignal: options?.abortSignal
              ? AbortSignal.any([options.abortSignal, interruption.signal])
              : interruption.signal,
          }
        : options;
      const openReasoningIds = new Set<string>();
      let processorPartCounts = new Map<ProcessorState, number>();
      let appendedStepBoundary: unknown;

      /**
       * This attempt is being thrown away: the error handling either retries the request
       * or falls through to the next model, and the tool calls this attempt emitted are
       * discarded with it.
       *
       * Eager work that already started is waited out rather than cancelled. A running
       * tool may already have done its side effect, and a cancelled call is one the
       * replacement attempt is free to make again. Once every started call has settled,
       * each outcome — result or thrown error — is written into the conversation, so the
       * replacement sees those calls as done. Work that never started is simply dropped.
       * `beginTurn` then reopens dispatch so the retry or fallback model is treated like
       * any other turn.
       *
       * Every path that discards an attempt has to call this. There are three: an error
       * thrown out of the stream (which also covers falling over to the next model), an
       * error chunk that an error processor answers with a retry, and a processor
       * rejecting the step's output with a retrying tripwire.
       */
      const discardAttemptEagerWork = async () => {
        eagerCoordinator?.stop();
        await eagerCoordinator?.settleRunning(runAbortSignal);
        // An abort ended the wait: the abort exit settles and commits instead.
        if (runAbortSignal?.aborted) return;
        const completed = eagerCoordinator?.stop({ cancelRunning: true });
        eagerCoordinator?.beginTurn();
        // Written the moment the attempt dies, not when a replacement starts: a retry that
        // never runs (out of steps, a bail) would otherwise lose the only record of a
        // side effect that happened.
        if (completed?.length) eagerCoordinator?.carryDiscardedWork(completed);
        await commitCarriedEagerWork(currentMessageId);
      };

      const recoveryProcessorRunner = outputProcessors?.length
        ? new ProcessorRunner({
            inputProcessors: [],
            outputProcessors,
            logger: logger || new ConsoleLogger({ level: 'error' }),
            agentName: agentId,
            processorStates,
          })
        : undefined;
      const recoveryObservability = createObservabilityContext(modelSpanTracker?.getTracingContext());
      const recoveryWriter = outputWriter
        ? { custom: async (data: { type: string }) => outputWriter(data as ChunkType<OUTPUT>) }
        : undefined;

      const commitCarriedEagerWork = async (messageId: string) => {
        const completed = eagerCoordinator?.takeCarriedWork() ?? [];
        if (!completed.length) return [];
        // Recorded before the awaits below so a concurrent rollback can still recarry it.
        eagerCoordinator?.recordCommittedWork(messageId, completed);

        // A tool that already ran is the one thing the discard cannot undo. Committing
        // the call and its result into the conversation is what keeps eager execution
        // observably equal to the default: the replacement attempt sees the work as
        // done, so it is not asked to call the tool again.
        //
        // Written under the id the starting attempt is using. On a fallback that is the
        // dead attempt's own id, so the result merges into the assistant message that
        // already carries the call instead of adding a second message with the same tool
        // call id. On a retry that deleted the dead attempt's messages, it is the new
        // attempt's id, and this is the only surviving record of the side effect.
        //
        // Chunks go through the same payload transforms as streamed tool chunks, so
        // configured transcript/display redaction applies to recovered work too.
        const stepTools = readScoped(scopeCtx, STEP_TOOLS_KEY, 'stepTools') as ToolSet | undefined;
        const { resolveTool } = createToolResolvers({ ...tools, ...stepTools } as ToolSet);
        const transformOptions = {
          resolveTool,
          policy: readScoped(scopeCtx, TOOL_PAYLOAD_TRANSFORM_KEY, 'toolPayloadTransform'),
          logger,
        };
        const chunks: CollectedChunk[] = [];
        for (const work of completed) {
          const call = {
            type: 'tool-call',
            payload: { toolCallId: work.toolCallId, toolName: work.toolName, args: work.args },
          };
          // A started call without an outcome gets an explicit cancellation notice.
          for (const chunk of [
            call,
            'error' in work
              ? {
                  type: 'tool-error',
                  payload: {
                    toolCallId: work.toolCallId,
                    toolName: work.toolName,
                    args: work.args,
                    error: work.error,
                  },
                }
              : {
                  type: 'tool-result',
                  payload: {
                    toolCallId: work.toolCallId,
                    toolName: work.toolName,
                    args: work.args,
                    result: work.incomplete ? TOOL_ABORT_NOTICE : work.result,
                  },
                },
          ]) {
            const transformed = await addToolPayloadTransformToChunk(chunk as ChunkType<OUTPUT>, transformOptions);
            if (transformed.type === 'tool-result' && recoveryProcessorRunner) {
              await recoveryProcessorRunner.runProcessToolResult({
                steps: inputData.output?.steps ?? [],
                messages: messageList.get.all.db(),
                messageList,
                stepNumber: inputData.output?.steps?.length ?? 0,
                toolName: work.toolName,
                toolCallId: work.toolCallId,
                toolArgs: work.args,
                result: transformed.payload.result,
                providerExecuted: false,
                ...recoveryObservability,
                requestContext,
                retryCount: 0,
                writer: recoveryWriter,
                abortSignal: options?.abortSignal,
              });
              const processedResult = readToolResultFromMessageList(messageList, work.toolCallId);
              if (processedResult !== undefined) transformed.payload.result = processedResult;
            }
            chunks.push(transformed as CollectedChunk);
          }
        }
        const messages = buildMessagesFromChunks({
          chunks,
          messageId,
          // No tool set needed: it is only consulted to infer provider execution, and
          // the eligibility whitelist never dispatches a provider-executed call.
        });
        for (const message of messages) {
          messageList.add(message, 'response');
        }
        return chunks;
      };

      /**
       * Keep outcomes returned during the run's bounded cancellation window.
       * Calls still running at the deadline get a cancellation notice; work that
       * never started is dropped.
       */
      const settleEagerWorkOnAbort = async (controller: ReadableStreamDefaultController<ChunkType<OUTPUT>>) => {
        if (!eagerCoordinator) return;
        await eagerCoordinator.settleOnAbort();
        for (const chunk of await commitCarriedEagerWork(currentMessageId)) {
          if (chunk.type === 'tool-call') continue;
          await processAndEmitChunk({ ...chunk, runId, from: ChunkFrom.AGENT } as ChunkType<OUTPUT>, {
            runner: recoveryProcessorRunner,
            processorStates,
            observabilityContext: recoveryObservability,
            requestContext,
            messageList,
            streamWriter: recoveryWriter,
            emitChunk: processed => {
              safeEnqueue(controller, processed);
            },
          });
        }
      };

      /**
       * Ends a step that never reached the model as aborted, like every other abort exit (#32324):
       * a run aborted before the step starts, or a processor that trips after the abort (memory
       * refusing to prepare a stopped run). The processor's message is the abort's `reason`.
       */
      const bailOnAbortBeforeModel = async (
        model: MastraLanguageModel,
        messageId: string,
        stepTools?: TOOLS,
        reason?: string,
      ) => {
        cleanupProviderToolSpans(true);
        await options?.onAbort?.({ steps: inputData?.output?.steps ?? [], text: '' });
        await settleEagerWorkOnAbort(controller);
        safeEnqueue(controller, {
          type: 'abort',
          runId,
          from: ChunkFrom.AGENT,
          payload: reason === undefined ? {} : { reason },
        });
        return {
          callBail: true,
          bailReason: 'abort' as const,
          outputStream: new MastraModelOutput<OUTPUT>({
            model: { modelId: model.modelId, provider: model.provider, version: model.specificationVersion },
            stream: new ReadableStream({ start: c => c.close() }),
            messageList,
            messageId,
            options: { runId },
          }),
          runState: new AgenticRunState({ _internal, model }),
          stepTools,
        };
      };

      if (eagerCoordinator) {
        writeScoped(scopeCtx, EAGER_TOOL_EXECUTION_KEY, 'eagerToolExecutionCoordinator', eagerCoordinator);
        // A caller abort stops further eager dispatch permanently. Work already running is
        // given a bounded window to finish and be committed. Registered once for
        // the whole run rather than per iteration, so long loops do not pile up listeners.
        if (!eagerAbortListenerRegistered && runAbortSignal) {
          eagerAbortListenerRegistered = true;
          // `runAbortSignal` is owned by this run (see `workflows/stream.ts`), which unlinks
          // it from the caller's signal when the run ends, so this listener cannot outlive
          // the run even when the caller reuses one signal across many runs.
          runAbortSignal.addEventListener('abort', () => void eagerCoordinator.settleOnAbort(), { once: true });
        }
        // A stop caused by one bad turn (tripwire, model error, retry) must not disable
        // eager dispatch for the rest of the run: the next turn is a fresh model call.
        // Only an abort is permanent.
        eagerCoordinator.beginTurn();
      }

      let currentMessageId = inputData.isTaskCompleteCheckFailed
        ? `${messageIdPassed}-${currentIteration}`
        : inputData.messageId || messageIdPassed;

      // A signal sent while a tool was running seals the message holding that tool call, but
      // this step's id was carried over from before the tool ran. Streaming into the sealed
      // message would place the reply ahead of the signal it answers.
      const carriedMessageSealed =
        !inputData.isTaskCompleteCheckFailed &&
        !inputData.processorRetryFeedback &&
        (
          messageList.get.all.db().find(message => message.id === currentMessageId)?.content.metadata?.mastra as
            | { responseBoundary?: boolean }
            | undefined
        )?.responseBoundary === true;
      if (carriedMessageSealed) {
        currentMessageId = rotateLoopResponseMessageId(currentMessageId);
      }

      // The abort reason from a processor-requested retry goes at the end of the conversation,
      // verbatim, as a reminder signal, so the retry reuses the cached prompt prefix. A system message would
      // sit ahead of the whole conversation and invalidate it. The response message id is
      // rotated first so the retry streams into a new message after the signal; this happens
      // before the boundary is opened so that boundary belongs to the retry's own message.
      if (inputData.processorRetryFeedback) {
        currentMessageId = rotateLoopResponseMessageId(currentMessageId);
        const feedbackSignal = messageList.addSignal(
          createSignal({
            type: 'reactive',
            tagName: 'system-reminder',
            contents: inputData.processorRetryFeedback,
          }),
        );
        safeEnqueue(controller, feedbackSignal.toDataPart());
      }

      const initialSignalEchoes =
        readScoped(scopeCtx, INITIAL_SIGNAL_ECHOES_KEY, 'initialSignalEchoes')?.splice(0) ?? [];
      for (const signal of initialSignalEchoes) safeEnqueue(controller, signal.toDataPart());
      const drainPendingSignals = readScoped(scopeCtx, DRAIN_PENDING_SIGNALS_KEY, 'drainPendingSignals');
      // Pre-run signals join the first request, as before. After the first request, signals
      // queued since the loop's last drain join this one: they arrived before this step
      // subscribed, so they could not interrupt it, and this is the request they would restart.
      const signalScopes: ('pending' | 'pre-run')[] = [];
      if ((inputData.output?.steps?.length ?? 0) === 0) signalScopes.push('pre-run');
      if (currentIteration > 1) signalScopes.push('pending');

      let hasQueuedSignals = false;
      for (const scope of signalScopes) {
        do {
          queuedDuringRead = false;
          const drained = drainPendingSignals?.(runId, scope) ?? [];
          // Only a promise is awaited: signals taken from memory must reach the message list before anything else runs.
          const queuedSignals = Array.isArray(drained) ? drained : await drained;
          if (queuedSignals.length && !hasQueuedSignals) {
            hasQueuedSignals = true;
            currentMessageId = rotateLoopResponseMessageId();
          }
          // Before the next read: these are consumed, so a deadline during that read must find them in the list.
          for (const signal of queuedSignals) safeEnqueue(controller, messageList.addSignal(signal).toDataPart());
          // It can have come too late for the read, and it could not interrupt the request yet.
        } while (queuedDuringRead);
      }
      // Subscribed before the drain above, so nothing queued in between is missed.
      interruptible = true;
      processorPartCounts = new Map(
        [...(processorStates?.values() ?? [])].map(state => [state, state.streamParts.length]),
      );

      // Insert a step-start boundary between loop iterations so that
      // consecutive tool-only turns are not collapsed into a single block
      // by convertToModelMessages. This ensures the LLM sees them as
      // sequential steps rather than parallel tool calls.
      // Held for the rollback below: it identifies *this* iteration's boundary, which
      // "the last step-start part" does not — markers are also synthesized within a single
      // response when a tool call is followed by text, and nothing stored tells them apart.
      // Undefined on the first iteration, and on any iteration with no open assistant message to
      // append to — both roll the message back whole, which is what the rejection means there.
      // A resumed stream restarts `currentIteration`, so earlier steps also open a boundary.
      const openedBoundary =
        currentIteration > 1 || (inputData.output?.steps?.length ?? 0) > 0 ? messageList.openStepBoundary() : undefined;
      const iterationBoundary = openedBoundary?.boundary;
      if (openedBoundary?.appended) appendedStepBoundary = iterationBoundary;
      let transcriptStep: TranscriptStep = {
        messageId: currentMessageId,
        start: messageList.get.response.aiV5.ui().find(message => message.id === currentMessageId)?.parts.length ?? 0,
        end: 0,
      };
      const apiErrorWriter: ProcessorStreamWriter | undefined = outputWriter
        ? {
            custom: async (
              data: { type: string; data?: unknown; transient?: boolean },
              options?: { messageId?: string },
            ) => {
              if (isDataChunk(data) && !data.transient) {
                apiErrorRows.push({ messageId: currentMessageId, part: { type: data.type, data: data.data } });
              }
              return outputWriter(data as ChunkType, { ...options, messageId: currentMessageId });
            },
          }
        : undefined;

      // Start the MODEL_STEP span at the beginning of LLM execution
      modelSpanTracker?.startStep();

      let modelResult: ReturnType<typeof execute> | undefined;
      let warnings: any;
      let request: any;
      let rawResponse: any;
      let activeFallbackModelIndex = carriedFallbackModelIndex(models, inputData);
      // Once a resume finds its model in another order, the run keeps the entries ahead of it eligible.
      const triesEarlierEntries =
        inputData.fallbackModelTriesEarlierEntries === true || resumedInAnotherOrder(models, inputData);
      let executedStepModel: string | undefined;
      let executedStepLanguageModel: MastraLanguageModel | undefined;
      // Set when the last model's input step processors throw. The turn ends in that
      // error instead of failing the run, so it is saved like any other failed turn.
      let terminalInputStepFailure: { error: unknown; attemptMessageId: string } | undefined;
      // Builds the attempt's streamed chunks into the message list. Set only while those
      // chunks are not materialized yet, which is the case when the stream threw.
      let materializeFailedAttempt: (() => void) | undefined;
      const maxErrorProcessorRetries = resolveMaxProcessorRetries({
        maxProcessorRetries,
        hasErrorProcessors: Boolean(errorProcessors?.length),
        hasConfiguredErrorProcessors: Boolean(hasConfiguredErrorProcessors),
        agentId,
        logger,
      });
      // A run that loses its thread lease while a request streams lets the request finish before it stops.
      let settleRequest = () => {};
      const execution = await executeStreamWithFallbackModels<{
        outputStream: MastraModelOutput<OUTPUT>;
        runState: AgenticRunState;
        callBail?: boolean;
        bailReason?: 'abort';
        stepTools?: TOOLS;
        stepWorkspace?: Workspace;
        processAPIErrorRetry?: { retry: boolean };
        toolResultTripwire?: TripWire | null;
        streamRetryTripwire?: TripWire | null;
      }>(
        models,
        logger,
        activeFallbackModelIndex,
        throwIfInterrupted,
        triesEarlierEntries,
        () => executedStepLanguageModel,
      )(async (modelConfig, isLastModel) => {
        // The entry itself, not its id: two entries can share an id.
        activeFallbackModelIndex = models.indexOf(modelConfig);
        materializeFailedAttempt = undefined;
        executedStepLanguageModel = undefined;
        settleRequest();
        settleRequest = startRunStep(options?.stepOwner ?? options?.abortSignal);
        const model = modelConfig.model;
        const modelHeaders = modelConfig.headers;

        // Re-stamp MODEL_GENERATION span with the fallback model so that downstream
        // exporters (Langfuse, etc.) attribute usage and cost to the model that
        // actually served the request instead of the first model in the list.
        if (modelSpanTracker && activeFallbackModelIndex > 0) {
          modelSpanTracker.updateGeneration({
            name: `llm: '${model.modelId}'`,
            attributes: {
              model: model.modelId,
              provider: model.provider,
            },
          });
        }
        // Reset the mutable untagged bucket before each step execution. Tagged
        // processor-owned buckets remain on messageList and are assembled later.
        // Captured here rather than when the step is built, so it includes what
        // processInput added (#24844). A resumed run gets it from the suspended
        // state: its restored list also holds the suspended step's own messages.
        streamState.initialUntaggedSystemMessages ??= messageList.getSystemMessages();
        messageList.replaceAllSystemMessages(streamState.initialUntaggedSystemMessages);

        // Per-model modelSettings shallow-merge on top of call-time modelSettings,
        // resolved once here so that input processors see (and can override) the
        // settings this step will actually run with. Mirrors how per-model
        // providerOptions are merged below.
        // An explicit model or agent maxRetries wins; otherwise preserve modelSettings before using the default.
        const resolvedModelSettings: MastraModelSettings = {
          ...modelSettings,
          ...modelConfig.modelSettings,
          timeout:
            modelSettings?.timeout || modelConfig.modelSettings?.timeout
              ? { ...modelSettings?.timeout, ...modelConfig.modelSettings?.timeout }
              : undefined,
          maxRetries: modelConfig.maxRetriesConfigured
            ? modelConfig.maxRetries
            : (modelSettings?.maxRetries ?? modelConfig.maxRetries),
        };

        // An attempt is starting, which is the only proof a replacement for a discarded
        // one exists. Every replacement route arrives here — the next fallback model, and
        // a retry re-entering the step as a fresh invocation — so this is the single place
        // a dead attempt's finished tool work is written into the conversation the new
        // attempt will see. Before the request, so the model gets it, and after the
        // pre-run signal drain above, so it is not recorded under an id that drain is
        // about to rotate away. A later rotation — an input processor can still call
        // rotateResponseMessageId — is harmless for a different reason: rotation seals
        // the committed message, so the attempt streams into a fresh one and a removal
        // of that fresh id cannot take the committed record with it.
        await commitCarriedEagerWork(currentMessageId);

        const primary = models[0];
        const primaryConvertsNulls =
          !!primary &&
          needsNullToUndefined(primary.model, mergeProviderOptions(providerOptions, primary.providerOptions));
        const convertsNulls = (
          answering: MastraLanguageModel,
          answeringOptions: SharedProviderOptions | undefined,
          answeringOutput: StructuredOutputOptions<OUTPUT> | undefined,
        ) =>
          // The primary keeps the provider-name check agents have always applied to it. Any other model
          // converts when that check does, as it did for the whole run before, or when its own request
          // is actually sent as strict json_schema.
          answering === primary?.model
            ? needsNullToUndefined(answering, answeringOptions)
            : primaryConvertsNulls || sendsStrictJsonSchema(answeringOutput, answering, answeringOptions);
        const currentStep: {
          messageId: string;
          model: MastraLanguageModel;
          tools?: TOOLS | undefined;
          toolChoice?: ToolChoice<TOOLS> | undefined;
          activeTools?: (keyof TOOLS)[] | undefined;
          providerOptions?: SharedProviderOptions | undefined;
          modelSettings?: MastraModelSettings | undefined;
          structuredOutput?: StructuredOutputOptions<OUTPUT>;
          workspace?: Workspace;
        } = {
          messageId: currentMessageId,
          model,
          tools,
          toolChoice,
          activeTools,
          providerOptions: mergeProviderOptions(providerOptions, modelConfig.providerOptions),
          modelSettings: resolvedModelSettings,
          structuredOutput,
          workspace,
        };
        const rotateResponseMessageId = () => {
          currentMessageId = rotateLoopResponseMessageId(currentMessageId);
          currentStep.messageId = currentMessageId;
          return currentMessageId;
        };

        // Steps completed so far. The content of the most recent one is
        // re-extracted here because it was captured at step-finish time, before
        // that step's tool results reached the messageList. By now the list is
        // complete, so this is what makes `steps[i].toolResults` visible to
        // input-step processors.
        const previousSteps = inputData.output?.steps || [];
        const lastPreviousStep = previousSteps[previousSteps.length - 1];
        const lastTranscriptStep = transcriptSteps?.[previousSteps.length - 1];
        if (lastPreviousStep) {
          const refreshedContent = lastTranscriptStep
            ? getTranscriptStepContent(messageList, lastTranscriptStep)
            : messageList.get.response.aiV5.modelContent(previousSteps.length);
          // Durable agents deserialize a fresh MessageList per workflow step, so
          // the re-extraction can legitimately come back empty there. Never let
          // that wipe content we already have.
          if (refreshedContent.length > 0) {
            previousSteps[previousSteps.length - 1] = new DefaultStepResult({
              content: refreshedContent,
              finishReason: lastPreviousStep.finishReason,
              usage: lastPreviousStep.usage,
              warnings: lastPreviousStep.warnings,
              request: lastPreviousStep.request,
              response: lastPreviousStep.response,
              providerMetadata: lastPreviousStep.providerMetadata,
              tripwire: lastPreviousStep.tripwire,
            });
          }
        }

        // A run aborted during the previous step (an aborted delegation returns normally) takes no
        // further step: its input processors would prepare a stopped run (#32324).
        if (options?.abortSignal?.aborted) {
          return bailOnAbortBeforeModel(model, currentStep.messageId, tools);
        }

        // Captured before processors can rotate the active response id.
        const inputStepAttemptMessageId = currentMessageId;
        const inputStepProcessors = [
          ...(inputProcessors || []),
          ...(options?.prepareStep ? [new PrepareStepProcessor({ prepareStep: options.prepareStep })] : []),
        ];
        if (needsTrailingAssistantGuard(model, inputStepProcessors)) {
          const processorRunner = new ProcessorRunner({
            inputProcessors: inputStepProcessors,
            outputProcessors: [],
            logger: logger || new ConsoleLogger({ level: 'error' }),
            agentName: agentId || 'unknown',
            agent,
            processorStates,
          });

          try {
            // Use MODEL_STEP context so step processor spans are children of MODEL_STEP
            const stepTracingContext = modelSpanTracker?.getTracingContext() ?? tracingContext;

            // Create a ProcessorStreamWriter from outputWriter if available.
            // Forward any processor-supplied options (e.g. a future `transient`
            // flag) and override messageId so the step always owns the
            // response id for persisted data-* chunks.
            const inputStepWriter: ProcessorStreamWriter | undefined = outputWriter
              ? {
                  custom: async (data: { type: string }, options?: { messageId?: string }) =>
                    outputWriter(data as ChunkType, { ...options, messageId: currentStep.messageId }),
                }
              : undefined;

            const processInputStepResult = await processorRunner.runProcessInputStep({
              llmRequestProcessorIds: ProcessorRunner.getLLMRequestProcessorIds(
                getRequestInputProcessors({ inputProcessors, llmRequestInputProcessors }),
              ),
              messageList,
              runId,
              stepNumber: inputData.output?.steps?.length || 0,
              ...createObservabilityContext(stepTracingContext),
              requestContext,
              memory: readScoped(scopeCtx, MEMORY_KEY, 'memory'),
              resourceId: readScoped(scopeCtx, RESOURCE_ID_KEY, 'resourceId'),
              threadId: readScoped(scopeCtx, THREAD_ID_KEY, 'threadId'),
              model,
              steps: inputData.output?.steps || [],
              messageId: currentStep.messageId,
              rotateResponseMessageId,
              tools,
              toolChoice,
              activeTools: activeTools as string[] | undefined,
              providerOptions: currentStep.providerOptions,
              modelSettings: currentStep.modelSettings,
              structuredOutput: currentStep.structuredOutput,
              retryCount: inputData.processorRetryCount || 0,
              writer: inputStepWriter,
              abortSignal: options?.abortSignal,
            });
            const mergedStepInput = composeStepInput(
              {
                messageId: currentStep.messageId,
                model: currentStep.model,
                tools: currentStep.tools,
                toolChoice: currentStep.toolChoice,
                activeTools: currentStep.activeTools as string[] | undefined,
                providerOptions: currentStep.providerOptions,
                modelSettings: currentStep.modelSettings,
                structuredOutput: currentStep.structuredOutput,
                workspace: currentStep.workspace,
              },
              processInputStepResult,
            );
            // Object.assign mirrors the legacy behavior: every property the
            // processor returned (including extras like `workspace`) lands on
            // `currentStep`. This is the contract the regular path relied on
            // before composeStepInput was extracted.
            Object.assign(currentStep, mergedStepInput);
            // `composeStepInput` replaces `modelSettings` wholesale, so a processor
            // returning the idiomatic partial shape (`{ temperature }`) drops every
            // key it did not restate. `maxRetries` and `timeout` are infrastructure
            // budgets rather than model knobs, and were re-applied after the
            // processor ran before this resolution moved into `currentStep` — keep
            // them rather than silently falling back to provider defaults.
            const processorSettings = currentStep.modelSettings;
            currentStep.modelSettings = {
              ...processorSettings,
              maxRetries: processorSettings?.maxRetries ?? resolvedModelSettings.maxRetries,
              timeout: processorSettings?.timeout ?? resolvedModelSettings.timeout,
            };
            executedStepModel =
              currentStep.model.provider && currentStep.model.modelId
                ? `${currentStep.model.provider}/${currentStep.model.modelId}`
                : undefined;
            executedStepLanguageModel = currentStep.model;

            // Update MODEL_GENERATION span if processor actually changed model or modelSettings
            const modelChanged = processInputStepResult.model && processInputStepResult.model !== model;
            const modelSettingsChanged =
              processInputStepResult.modelSettings && processInputStepResult.modelSettings !== resolvedModelSettings;
            if (modelSpanTracker && (modelChanged || modelSettingsChanged)) {
              modelSpanTracker.updateGeneration({
                ...(modelChanged ? { name: `llm: '${currentStep.model.modelId}'` } : {}),
                attributes: {
                  ...(modelChanged
                    ? {
                        model: currentStep.model.modelId,
                        provider: currentStep.model.provider,
                      }
                    : {}),
                  ...(modelSettingsChanged ? { parameters: currentStep.modelSettings } : {}),
                },
              });
            }

            // Update AGENT_RUN span if processor actually changed available tools
            const toolsChanged = processInputStepResult.tools && processInputStepResult.tools !== tools;
            const activeToolsChanged =
              processInputStepResult.activeTools && processInputStepResult.activeTools !== activeTools;
            if (toolsChanged || activeToolsChanged) {
              const agentSpan = tracingContext?.currentSpan?.findParent(SpanType.AGENT_RUN);
              if (agentSpan) {
                const toolNames = activeToolsChanged
                  ? (processInputStepResult.activeTools as string[])
                  : currentStep.tools
                    ? Object.keys(currentStep.tools)
                    : undefined;
                if (toolNames !== undefined) {
                  agentSpan.update({
                    attributes: {
                      availableTools: toolNames,
                    },
                  });
                }
              }
            }

            // Convert any raw Mastra Tool objects returned by processors into CoreTool format.
            // Processors like ToolSearchProcessor return raw Tool instances that lack requestContext binding.
            if (processInputStepResult.tools && currentStep.tools) {
              const convertedTools: Record<string, unknown> = {};
              for (const [name, tool] of Object.entries(currentStep.tools)) {
                if (isMastraTool(tool)) {
                  convertedTools[name] = makeProcessorCoreTool(
                    tool as unknown as ToolToConvert,
                    {
                      name,
                      runId,
                      threadId: readScoped(scopeCtx, THREAD_ID_KEY, 'threadId'),
                      resourceId: readScoped(scopeCtx, RESOURCE_ID_KEY, 'resourceId'),
                      logger,
                      mastra: mastra
                        ? createMastraProxy({ mastra, logger: logger || new ConsoleLogger({ level: 'error' }) })
                        : undefined,
                      memory: readScoped(scopeCtx, MEMORY_KEY, 'memory'),
                      agentName: agentId,
                      agentId,
                      requestContext: requestContext || new RequestContext(),
                      outputWriter,
                      workspace: currentStep.workspace,
                      model: currentStep.model,
                      toolSchemaCompat: readScoped(scopeCtx, TOOL_SCHEMA_COMPAT_KEY, 'toolSchemaCompat'),
                      requireApproval: (tool as any).requireApproval,
                      backgroundConfig: (tool as any).background,
                      agentBackgroundConfig: readScoped(scopeCtx, AGENT_BACKGROUND_CONFIG_KEY, 'agentBackgroundConfig'),
                    },
                    undefined,
                    autoResumeSuspendedTools,
                  );
                } else {
                  convertedTools[name] = tool;
                }
              }
              currentStep.tools = convertedTools as TOOLS;
            }
          } catch (error) {
            // Handle TripWire from processInputStep - emit tripwire chunk and signal abort
            if (error instanceof TripWire && options?.abortSignal?.aborted) {
              return bailOnAbortBeforeModel(model, currentStep.messageId, tools, error.message);
            }
            if (error instanceof TripWire) {
              logger?.warn('Streaming input processor tripwire triggered', {
                reason: error.message,
                processorId: error.processorId,
                retry: error.options?.retry,
              });
              return buildTripWireBailResponse({
                error,
                controller,
                runId,
                model,
                messageList,
                messageId: currentStep.messageId,
                stepTools: tools,
                _internal: _internal,
              });
            }
            logger?.error('Error in processInputStep processors:', error);
            // Earlier models fall through to the next one, which reruns the processors.
            if (isLastModel) terminalInputStepFailure = { error, attemptMessageId: inputStepAttemptMessageId };
            throw error;
          }
        }

        // OpenAI strict mode answers optional fields with null, which schemas like Zod's .optional()
        // reject, so the nulls of a model that needs it become undefined before validation. Decided
        // once prepareStep and the input processors have settled the model; a schema they set
        // themselves stays as it is. Skipped with structuredOutput.model, whose own agent call applies it.
        const settledOutput = currentStep.structuredOutput;
        if (
          structuredOutput?.schema &&
          !structuredOutput.model &&
          settledOutput?.schema === structuredOutput.schema &&
          convertsNulls(currentStep.model, currentStep.providerOptions, settledOutput)
        ) {
          nullConvertingSchema ??= wrapSchemaWithNullTransform(structuredOutput.schema);
          currentStep.structuredOutput = { ...settledOutput, schema: nullConvertingSchema };
        }

        // Publish activeTools to the run scope so toolCallStep can enforce them.
        writeScoped(
          scopeCtx,
          STEP_ACTIVE_TOOLS_KEY,
          'stepActiveTools',
          currentStep.activeTools as string[] | undefined,
        );

        // Publish the response message this step writes into. A processor can rotate
        // it (task-state signals) well after the run-level id was chosen, and a tool
        // data chunk persisted under the stale id replaces the sealed earlier row.
        writeScoped(scopeCtx, STEP_RESPONSE_MESSAGE_ID_KEY, 'stepResponseMessageId', currentStep.messageId);

        if (toolCallForeachOptions) {
          updateToolCallForeachConcurrency(toolCallForeachOptions, {
            requireToolApproval,
            tools: currentStep.tools,
            activeTools: currentStep.activeTools as string[] | undefined,
            configuredConcurrency: configuredToolCallConcurrency,
          });
        }

        const runState = new AgenticRunState({
          _internal: _internal,
          model: currentStep.model,
        });

        const messageListPromptArgs = await buildLlmPromptArgs({
          model: currentStep.model,
          downloadRetries,
          downloadConcurrency,
          skipUnavailableAttachments: inputData.skipUnavailableAttachments,
        });
        const llmPromptForModel =
          currentStep.model?.specificationVersion === 'v4'
            ? messageList.get.all.aiV7.llmPrompt
            : currentStep.model?.specificationVersion === 'v3'
              ? messageList.get.all.aiV6.llmPrompt
              : messageList.get.all.aiV5.llmPrompt;
        // `skipBgTaskWait` marks an `untilIdle` inner run, the only reader of these outcomes. Taken
        // before the prompt is built so an outcome that lands meanwhile is never counted as sent.
        const backgroundOutcomes = readScoped(scopeCtx, SKIP_BG_TASK_WAIT_KEY, 'skipBgTaskWait')
          ? snapshotBackgroundOutcomes(messageList)
          : undefined;
        let downloadError: MastraError | undefined;
        let inputMessages = await llmPromptForModel(messageListPromptArgs).catch(error => {
          if (!isDownloadAssetsError(error)) {
            throw error;
          }
          downloadError = error;
          return [];
        });
        const builtPrompt = inputMessages;
        removeTrailingAssistantGuardContinuations(messageList);
        await persistUnavailableAttachments({
          messageList,
          memory: readScoped(scopeCtx, MEMORY_KEY, 'memory'),
          readOnly: readScoped(scopeCtx, MEMORY_CONFIG_KEY, 'memoryConfig')?.readOnly,
          logger,
        });
        let cachedResponse: CachedLLMStepResponse | undefined;
        const requestStepRunner = new ProcessorRunner({
          inputProcessors: getRequestInputProcessors({ inputProcessors, llmRequestInputProcessors }),
          outputProcessors: [],
          logger: logger || new ConsoleLogger({ level: 'error' }),
          agentName: agentId || 'unknown',
          agent,
          processorStates,
        });
        const requestStepWriter: ProcessorStreamWriter | undefined = outputWriter
          ? {
              custom: async (data: { type: string }, options?: { messageId?: string }) =>
                outputWriter(data as ChunkType, { ...options, messageId: currentStep.messageId }),
            }
          : undefined;

        if (!downloadError) {
          inputMessages = applyAutoResumeSystemMessage({
            autoResume: autoResumeSuspendedTools,
            inputMessages,
            messages: messageList.get.all.db(),
          });

          inputMessages = injectBackgroundTaskPrompt({
            inputMessages,
            backgroundTaskManager: readScoped(scopeCtx, BACKGROUND_TASK_MANAGER_KEY, 'backgroundTaskManager'),
            tools: currentStep.tools,
            agentBackgroundConfig: readScoped(scopeCtx, AGENT_BACKGROUND_CONFIG_KEY, 'agentBackgroundConfig'),
          });

          // Run `processLLMRequest` for any input processors that implement it.
          // This hook lets processors rewrite the outbound prompt transiently
          // without persisting changes back to the message list, or short-circuit
          // the call entirely by returning a cached response.
          try {
            const requestStepResult = await requestStepRunner.runProcessLLMRequest({
              prompt: inputMessages,
              model: currentStep.model,
              apiProviderId: await resolveApiProviderId(currentStep.model),
              messageList,
              workspace: currentStep.workspace,
              // A native structured-output request under toolChoice 'none' sends no tools (see prepareToolsAndToolChoice).
              tools:
                currentStep.toolChoice === 'none' &&
                sendsNativeResponseFormat(currentStep.structuredOutput, currentStep.model)
                  ? {}
                  : currentStep.tools,
              activeTools: currentStep.activeTools as string[] | undefined,
              providerOptions: currentStep.providerOptions,
              stepNumber: inputData.output?.steps?.length || 0,
              steps: inputData.output?.steps || [],
              retryCount: inputData.processorRetryCount || 0,
              requestContext,
              tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
              writer: requestStepWriter,
              abortSignal: options?.abortSignal,
            });
            inputMessages = requestStepResult.prompt;
            cachedResponse = requestStepResult.response;
          } catch (error) {
            if (error instanceof TripWire && options?.abortSignal?.aborted) {
              return bailOnAbortBeforeModel(currentStep.model, currentStep.messageId, currentStep.tools, error.message);
            }
            if (error instanceof TripWire) {
              logger?.warn('Streaming request processor tripwire triggered', {
                reason: error.message,
                processorId: error.processorId,
                retry: error.options?.retry,
              });
              return buildTripWireBailResponse({
                error,
                controller,
                runId,
                model: currentStep.model,
                messageList,
                messageId: currentStep.messageId,
                stepTools: currentStep.tools,
                _internal: _internal,
              });
            }
            // The fallback runner logs upstream API errors once, with the model and provider.
            if (!APICallError.isInstance(error)) {
              logger?.error('Error in processLLMRequest processors:', error);
            }
            throw error;
          }

          const omContinuation = messageList.get.all.db().find(message => message.id === 'om-continuation');
          const omContinuationText = omContinuation?.content.parts
            .filter(part => part.type === 'text')
            .map(part => part.text)
            .join('');
          const delegationMessages = omContinuationText
            ? inputMessages.filter(message => {
                if (message.role !== 'user' || !Array.isArray(message.content)) return true;
                const text = message.content
                  .filter(part => part.type === 'text')
                  .map(part => part.text)
                  .join('');
                return text !== omContinuationText;
              })
            : inputMessages;
          writeScoped(scopeCtx, STEP_MODEL_MESSAGES_KEY, 'stepModelMessages', delegationMessages);
        }
        // A cached reply may come from a different prompt under a custom cache key, so it never
        // counts as having answered a background result.
        const backgroundResultTaskIds =
          backgroundOutcomes && !cachedResponse
            ? backgroundOutcomesInPrompt(backgroundOutcomes, builtPrompt, inputMessages)
            : [];

        if (downloadError) {
          // Use the existing error-processor and model-fallback path without calling
          // request processors or the model with an incomplete prompt.
          modelResult = new globalThis.ReadableStream<ChunkType>({
            start(controller) {
              controller.error(downloadError);
            },
          });
        } else if (cachedResponse) {
          // Short-circuit: replay cached chunks instead of calling the model.
          // Output processors are skipped on cache hit because the cached
          // chunks already reflect their effects from the original call.
          warnings = cachedResponse.warnings ?? [];
          request = cachedResponse.request ?? {};
          rawResponse = cachedResponse.rawResponse;
          modelSpanTracker?.updateStep?.({
            request: request || {},
            inputMessages,
            warnings: warnings || [],
            messageId: currentStep.messageId,
          });
          const replayChunks = cachedResponse.chunks;
          modelResult = new ReadableStream({
            start(controller) {
              for (const chunk of replayChunks) {
                // Reattach per-run metadata that was stripped at cache time. A cached
                // step-start timestamp belongs to the original provider call, so omit it
                // rather than reporting stale inference timing for the replay. Cached background
                // task ids belong to the original run.
                let replayChunk = chunk;
                if (chunk.type === 'step-start' && chunk.payload && typeof chunk.payload === 'object') {
                  const {
                    startedAt: _startedAt,
                    backgroundResultTaskIds: _cachedTaskIds,
                    ...payload
                  } = chunk.payload as Record<string, unknown>;
                  replayChunk = { ...chunk, payload };
                }
                controller.enqueue({
                  ...replayChunk,
                  runId,
                  from: ChunkFrom.AGENT,
                });
              }
              controller.close();
            },
          }) as unknown as ReturnType<typeof execute>;
        } else if (isSupportedLanguageModel(currentStep.model)) {
          throwIfInterrupted();
          validateModelTimeoutSettings(currentStep.modelSettings?.timeout);

          // Apply request-side context to MODEL_INFERENCE using the post-processor
          // tool set + per-step settings, then open the inference span. Doing this
          // immediately before execute() ensures the span's startTime excludes
          // input processor / prepareStep / processLLMRequest work, and that
          // tools / availableTools / toolChoice reflect any per-step mutations.
          // availableTools is derived from the serialized definitions so the
          // two can't disagree. Skipped when tracing is off or the trace was
          // not sampled (a no-op span still hands out a tracker). The prompt is
          // passed at creation so MODEL_INFERENCE records what this call sent.
          const inferenceTools = modelSpanTracker?.getTracingContext()?.currentSpan?.isValid
            ? getToolDefinitionsForTracing({
                tools: currentStep.tools,
                toolChoice: currentStep.toolChoice,
                activeTools: currentStep.activeTools as string[] | undefined,
                specificationVersion: currentStep.model.specificationVersion,
                stripToolsWhenNone: sendsNativeResponseFormat(currentStep.structuredOutput, currentStep.model),
              })
            : undefined;
          modelSpanTracker?.setInferenceContext?.({
            parameters: currentStep.modelSettings as Record<string, unknown> | undefined,
            providerOptions: currentStep.providerOptions as Record<string, unknown> | undefined,
            availableTools: inferenceTools?.map(tool => tool.name) ?? [],
            tools: inferenceTools,
            toolChoice: currentStep.toolChoice as ModelInferenceContext['toolChoice'],
            responseFormat: currentStep.structuredOutput ? 'json_schema' : undefined,
          });
          modelSpanTracker?.startInference?.({
            request: {},
            inputMessages,
            messageId: currentStep.messageId,
            modelId: currentStep.model.modelId,
            provider: currentStep.model.provider,
          });
          const inferenceStartedAt = Date.now();

          modelResult = executeWithContextSync({
            span: modelSpanTracker?.getTracingContext()?.currentSpan,
            fn: () =>
              execute({
                runId,
                // The request failed: a run that lost its lease meanwhile stops now instead of retrying it. Nothing
                // runs while the retry waits, so a lease lost during that wait stops the run too.
                onRequestFailed: () => settleRequest(),
                onRequestRetry: () => {
                  settleRequest = startRunStep(options?.stepOwner ?? options?.abortSignal);
                },
                model: currentStep.model,
                providerOptions: currentStep.providerOptions,
                inputMessages,
                tools: currentStep.tools,
                toolChoice: currentStep.toolChoice,
                activeTools: currentStep.activeTools as string[] | undefined,
                options: modelOptions,
                // Resolved once in `currentStep` above (call-time < per-model < processor).
                modelSettings: currentStep.modelSettings,
                includeRawChunks,
                structuredOutput: currentStep.structuredOutput,
                headers: mergeLlmCallHeaders({
                  memoryHeaders: buildMemoryHeaders({
                    threadId: readScoped(scopeCtx, THREAD_ID_KEY, 'threadId'),
                    resourceId: readScoped(scopeCtx, RESOURCE_ID_KEY, 'resourceId'),
                  }),
                  modelConfigHeaders: modelHeaders,
                  callTimeHeaders: currentStep.modelSettings?.headers as Record<string, string> | undefined,
                }),
                methodType,
                generateId: readScoped(scopeCtx, GENERATE_ID_KEY, 'generateId'),
                onResult: ({
                  warnings: warningsFromStream,
                  request: requestFromStream,
                  rawResponse: rawResponseFromStream,
                }) => {
                  warnings = warningsFromStream;
                  request = requestFromStream || {};
                  rawResponse = rawResponseFromStream;

                  modelSpanTracker?.updateStep?.({
                    request: request || {},
                    inputMessages,
                    warnings: warnings || [],
                    messageId: currentStep.messageId,
                  });

                  return {
                    runId,
                    from: ChunkFrom.AGENT,
                    type: 'step-start',
                    payload: {
                      request: request || {},
                      warnings: warnings || [],
                      messageId: currentStep.messageId,
                      startedAt: inferenceStartedAt,
                      modelId: currentStep.model.modelId,
                      provider: currentStep.model.provider,
                      ...(backgroundResultTaskIds.length > 0 ? { backgroundResultTaskIds } : {}),
                    },
                  };
                },
                shouldThrowError: !isLastModel,
              }),
          });
        } else {
          throw new Error(
            `Unsupported model version: ${(currentStep.model as { specificationVersion?: string }).specificationVersion}. Supported versions: ${supportedLanguageModelSpecifications.join(', ')}`,
          );
        }

        if (transcriptStep.messageId !== currentStep.messageId) {
          transcriptStep = { messageId: currentStep.messageId, start: 0, end: 0 };
        }
        // Capture the provider boundary before processors can hold its finish chunk
        // or replace the logical result with a guardrail. A rejected buffered reply
        // does not retroactively reject the completed physical request.
        const modelStream = remapReusedToolCallIds(
          modelResult as ReadableStream<ChunkType<OUTPUT>>,
          messageList,
          toolName => currentStep.tools?.[toolName] || findProviderToolByName(currentStep.tools, toolName),
        );
        const providerStream = modelSpanTracker?.wrapInferenceStream?.(modelStream) ?? modelStream;
        const outputStream = new MastraModelOutput<OUTPUT>({
          model: {
            modelId: currentStep.model.modelId,
            provider: currentStep.model.provider,
            version: currentStep.model.specificationVersion,
          },
          stream: subscribePendingSignals
            ? watchInterruptibleStream(providerStream, interruption.signal, () => (interruptible = false))
            : providerStream,
          messageList,
          messageId: currentStep.messageId,
          options: {
            runId,
            logger,
            toolCallStreaming,
            includeRawChunks,
            structuredOutput: currentStep.structuredOutput,
            // Cached chunks were already shaped by output processors in the
            // original call. Re-running them on replay would double up.
            outputProcessors: cachedResponse ? [] : outputProcessors,
            isLLMExecutionStep: true,
            // Error chunks describe this single model call, which processAPIError
            // or a fallback model may still recover from. Keep them away from the
            // per-chunk processor pass; the deferred-error branch below runs
            // processors on the error once recovery has been ruled out.
            deferErrorChunks: true,
            processorRetryCount: inputData.processorRetryCount,
            // Stream processors run per step, so their spans belong under the step span.
            tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
            processorStates,
            agent,
            requestContext,
            abortSignal: options?.abortSignal,
          },
        });

        let transportResolver: (() => StreamTransport | undefined) | undefined;
        if (currentStep.model instanceof ModelRouterLanguageModel) {
          const routerModel = currentStep.model;
          transportResolver = () => readModelStreamTransport(modelResult) ?? routerModel._getStreamTransport();
        }

        // Publish the step's tools and workspace before the stream rather than after it.
        // The post-stream write below is the one that mattered when tool execution could
        // only start after the model finished; eager dispatch runs a tool while the stream
        // is still open, and it reads both of these from the run scope. Written late, a
        // tool would see no workspace and no step tools. The values here are the ones
        // `prepareStep` and the input processors already settled on; the later write
        // repeats them and picks up anything the stream itself changed.
        writeScoped(scopeCtx, STEP_TOOLS_KEY, 'stepTools', currentStep.tools);
        if (currentStep.workspace !== undefined) {
          writeScoped(scopeCtx, STEP_WORKSPACE_KEY, 'stepWorkspace', currentStep.workspace);
        }

        let toolResultTripwireFromStream: TripWire | null = null;
        let streamRetryTripwire: TripWire | null = null;
        const attemptChunks: CollectedChunk[] = [];
        // Same build as the success path below, for a stream that throws before reaching it.
        materializeFailedAttempt = () => {
          for (const msg of buildMessagesFromChunks({
            chunks: attemptChunks,
            messageId: currentStep.messageId,
            responseModelMetadata: buildResponseModelMetadata(
              runState,
              currentStep.model,
              modelSpanTracker?.getTracingContext() ?? tracingContext,
            ),
            tools: currentStep.tools,
          })) {
            messageList.add(msg, 'response');
          }
        };
        try {
          const {
            collectedChunks,
            toolResultTripwire: streamToolResultTripwire,
            streamRetryTripwire: retryTripwire,
          } = await processOutputStream({
            collectedChunks: attemptChunks,
            outputStream,
            openReasoningIds: subscribePendingSignals ? openReasoningIds : undefined,
            includeRawChunks,
            tools: currentStep.tools,
            runId,
            messageId: currentStep.messageId,
            messageList,
            runState,
            options,
            controller,
            responseFromModel: {
              warnings,
              request,
              rawResponse,
            },
            logger,
            transportRef: readScoped(scopeCtx, TRANSPORT_REF_KEY, 'transportRef'),
            transportResolver,
            outputProcessors,
            processorStates,
            agentId,
            agent,
            processorRetryCount: inputData.processorRetryCount,
            maxProcessorRetries,
            outputWriter,
            requestContext,
            toolResultObservability: createObservabilityContext(
              modelSpanTracker?.getTracingContext() ?? tracingContext,
            ),
            toolResultStepNumber: inputData.output?.steps?.length ?? 0,
            toolResultSteps: inputData.output?.steps ?? [],
            toolPayloadTransform: readScoped(scopeCtx, TOOL_PAYLOAD_TRANSFORM_KEY, 'toolPayloadTransform'),
            mastra,
            tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
            pendingProviderToolCallsByToolCallId,
            modelSpanTracker,
            // Synchronous with the terminal chunk, so no execution can settle and promote
            // a queued sibling between the model stopping and dispatch closing.
            onModelFinished: () => eagerCoordinator?.stop(),
            onCompleteToolCall:
              eagerCoordinator && eagerToolCallStep
                ? toolCall => {
                    if (options?.abortSignal?.aborted) return;
                    if (
                      !isEagerlyExecutableToolCall({
                        toolCall,
                        tool: currentStep.tools?.[toolCall.toolName],
                        // Read at dispatch, not at coordinator construction, so a
                        // `prepareStep` that reshapes the tool set for this step is
                        // the version the predicate sees.
                        activeTools: readScoped(scopeCtx, STEP_ACTIVE_TOOLS_KEY, 'stepActiveTools') as
                          | string[]
                          | undefined,
                        requireToolApproval: resolveRunToolApprovalPolicy(requireToolApproval, requestContext),
                        autoResumeSuspendedTools,
                        // Output processors reach the loop wrapped in a workflow, so the
                        // plain `processOutputStep` / `processLLMResponse` methods are not
                        // visible here. The wrapper records whether anything inside it runs
                        // after the stream; a workflow that does not say is assumed to.
                        hasPostStreamProcessor:
                          // `processOutputStream` can reject the response after this call and
                          // ask for a retry, which would run the tool again.
                          ((inputData.processorRetryCount || 0) < (maxProcessorRetries ?? 0) &&
                            Boolean(
                              outputProcessors?.some(processor =>
                                isProcessorWorkflow(processor)
                                  ? processor.__processOutputStream !== false
                                  : 'processOutputStream' in processor,
                              ),
                            )) ||
                          Boolean(
                            outputProcessors?.some(processor =>
                              isProcessorWorkflow(processor)
                                ? processor.__processOutputStep !== false
                                : 'processLLMResponse' in processor || 'processOutputStep' in processor,
                            ),
                          ) ||
                          // Request-stage processors run `processLLMResponse` after the
                          // stream too, and a tripwire there bails with no tool calls.
                          // Workflows are skipped by runProcessLLMResponse, so only plain
                          // processors count.
                          getRequestInputProcessors({ inputProcessors, llmRequestInputProcessors }).some(
                            processor => !isProcessorWorkflow(processor) && 'processLLMResponse' in processor,
                          ),
                        // `processToolResult` only matters in conjunction with a
                        // provider-executed tool: that is the one result reaching the hook
                        // mid-stream, where an abort bails the attempt before the foreach
                        // would ever start the call. Local results reach the hook after
                        // adoption, so a hook alone is no reason to hold dispatch back.
                        hasToolResultProcessor:
                          Object.values(currentStep.tools ?? {}).some(stepTool => isProviderTool(stepTool)) &&
                          Boolean(
                            outputProcessors?.some(processor =>
                              isProcessorWorkflow(processor)
                                ? processor.__processToolResult !== false
                                : 'processToolResult' in processor,
                            ),
                          ),
                        isProviderTool,
                        getNeedsApprovalFn,
                        backgroundTaskManager: readScoped(
                          scopeCtx,
                          BACKGROUND_TASK_MANAGER_KEY,
                          'backgroundTaskManager',
                        ),
                        agentBackgroundConfig: readScoped(
                          scopeCtx,
                          AGENT_BACKGROUND_CONFIG_KEY,
                          'agentBackgroundConfig',
                        ),
                      })
                    ) {
                      return;
                    }

                    eagerCoordinator.start(
                      toolCall.toolCallId,
                      async eagerAbortSignal => {
                        // Raising "did not run" from the stubs below is not enough on its
                        // own: the throw unwinds through the tool's own body, and a tool
                        // that wraps its work in try/catch swallows it and returns
                        // normally. The step would then resolve an ordinary-looking
                        // envelope, and the foreach would adopt a "result" for a call that
                        // asked to suspend. This flag is what actually makes the bailout
                        // fail-safe: whatever the body does with the throw, the settlement
                        // below is converted back into a rejection, so the call is handed
                        // to the foreach instead of recorded.
                        //
                        // It is created per dispatch rather than kept on the coordinator, so
                        // a later attempt reusing this toolCallId cannot observe it.
                        const bailout: EagerToolBailout = {};
                        const settled = await eagerToolCallStep.execute({
                          inputData: toolCall,
                          runId,
                          mastra,
                          // The workflow engine always hands the foreach a context; calling the
                          // step directly does not, and the step reads it unconditionally. The
                          // raw `loop()` entry point has no request context of its own.
                          requestContext: requestContext || new RequestContext(),
                          // The coordinator's own signal, combined with the run's inside the
                          // step, so eager work can be cancelled when its attempt is discarded
                          // without the caller having aborted anything.
                          [EAGER_TOOL_ABORT_SIGNAL]: eagerAbortSignal,
                          [EAGER_TOOL_BAILOUT]: bailout,
                          writer: outputWriter,
                          // The eligibility whitelist excludes every tool shape that can
                          // suspend or bail, so neither of these should be reachable. They
                          // stay as a loud, fail-safe assertion: raising "did not run" hands
                          // the call back to the foreach rather than half-completing it here.
                          // The flag is recorded before the throw so the bailout survives a
                          // tool that catches it.
                          suspend: async () => {
                            bailout.reason = `"${toolCall.toolName}" requested suspension`;
                            throw new EagerToolExecutionNotRun(bailout.reason, {
                              inputAvailableCalled: bailout.inputAvailableCalled,
                            });
                          },
                          bail: async () => {
                            bailout.reason = `"${toolCall.toolName}" bailed`;
                            throw new EagerToolExecutionNotRun(bailout.reason, {
                              inputAvailableCalled: bailout.inputAvailableCalled,
                            });
                          },
                          resumeData: undefined,
                          tracingContext,
                          [EAGER_TOOL_EXECUTION_MARKER]: true,
                        });
                        if (bailout.reason) {
                          throw new EagerToolExecutionNotRun(bailout.reason, {
                            inputAvailableCalled: bailout.inputAvailableCalled,
                            // A tool that swallowed the suspend throw and returned settles
                            // here, so the intent has to be carried across or the foreach
                            // iteration has nothing to raise the real suspension from.
                            suspension: bailout.suspension,
                          });
                        }
                        return settled;
                      },
                      // Enough to write the call back into the conversation if this
                      // attempt is discarded after the tool has already run.
                      { toolName: toolCall.toolName, args: toolCall.args },
                    );
                  }
                : undefined,
          });
          throwIfInterrupted();
          interruptible = false;
          toolResultTripwireFromStream = streamToolResultTripwire;
          streamRetryTripwire = retryTripwire;

          // Backstop for the paths that never reach a terminal chunk at all: a tripwire,
          // or a stream that ends without finishing. `onModelFinished` has normally closed
          // dispatch already, and stopping twice is harmless.
          //
          // Queued work dropped here falls back to the foreach when the step reaches it,
          // which accounts for it against the same limit. Work already running is left
          // alone rather than cancelled: on a normal terminal finish, and on a per-chunk
          // stream-processor tripwire, the step still returns its tool calls and the
          // foreach adopts it — cancelling here would strip the adoption entry and make
          // the foreach run the body a second time.
          //
          // The bail below is the one path where nothing adopts the work, and it cannot
          // reach here holding any: a `processToolResult` hook is the only thing that
          // reaches that branch, and a run declaring one does not dispatch early in the
          // first place (`isEagerlyExecutableToolCall`), unless a hand-built processor
          // workflow falsifies its own `__processToolResult`. Were it to dispatch, the bail
          // would start a tool the post-stream pass never starts at all, which is why
          // the exclusion is up front rather than repaired here.
          eagerCoordinator?.stop();

          if (toolResultTripwireFromStream) {
            return buildTripWireBailResponse({
              error: toolResultTripwireFromStream,
              controller,
              runId,
              model: currentStep.model,
              messageList,
              messageId: currentStep.messageId,
              stepTools: currentStep.tools,
              _internal: _internal!,
            });
          }

          // Build messages from the full chunk sequence and add to messageList.
          // This replaces the old inline flush approach — all parts are built in
          // correct stream order with proper providerMetadata attribution.
          const builtMessages = buildMessagesFromChunks({
            chunks: collectedChunks,
            messageId: currentStep.messageId,
            responseModelMetadata: buildResponseModelMetadata(
              runState,
              currentStep.model,
              modelSpanTracker?.getTracingContext() ?? tracingContext,
            ),
            tools: currentStep.tools,
          });
          for (const msg of builtMessages) {
            messageList.add(msg, 'response');
          }
          materializeFailedAttempt = undefined;

          // Apply structuredOutput metadata to the assistant message.
          // MastraModelOutput's finish handler runs during the stream before messages
          // are added to messageList, so it can't find the message. We apply it here.
          const bufferedObject = outputStream._getImmediateObject();
          if (bufferedObject !== undefined) {
            const responseMessages = messageList.get.response.db();
            const lastAssistant = [...responseMessages].reverse().find(m => m.role === 'assistant');
            if (lastAssistant) {
              if (!lastAssistant.content.metadata) {
                lastAssistant.content.metadata = {};
              }
              lastAssistant.content.metadata.structuredOutput = bufferedObject;
            }
          }

          // Run `processLLMResponse` for any input processors that implement
          // it. Pairs with `processLLMRequest`: lets a processor write the
          // response to a cache (or sink) using state stashed in the
          // request hook. Skipped on cache hit — that response did not come
          // from the model, so writing it back would just rewrite the same
          // value to the same key.
          if (!cachedResponse && !streamRetryTripwire) {
            try {
              await requestStepRunner.runProcessLLMResponse({
                chunks: collectedChunks,
                model: currentStep.model,
                stepNumber: inputData.output?.steps?.length || 0,
                steps: inputData.output?.steps || [],
                warnings,
                request,
                rawResponse,
                fromCache: false,
                retryCount: inputData.processorRetryCount || 0,
                requestContext,
                tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
                writer: requestStepWriter,
                abortSignal: options?.abortSignal,
              });
            } catch (responseProcessorError) {
              if (responseProcessorError instanceof TripWire) {
                logger?.warn('Streaming response processor tripwire triggered', {
                  reason: responseProcessorError.message,
                  processorId: responseProcessorError.processorId,
                  retry: responseProcessorError.options?.retry,
                });
                return buildTripWireBailResponse({
                  error: responseProcessorError,
                  controller,
                  runId,
                  model: currentStep.model,
                  messageList,
                  messageId: currentStep.messageId,
                  stepTools: currentStep.tools,
                  _internal: _internal,
                });
              }
              logger?.error('Error in processLLMResponse processors:', responseProcessorError);
              throw responseProcessorError;
            }
          }
        } catch (error) {
          throwIfInterrupted();
          // Force-close any server tool spans opened during the failed stream
          // before abort/error/fallback handling can return or throw.
          cleanupProviderToolSpans(true);

          // Stop dispatching, but do not cancel yet: whether this attempt is discarded is
          // only known below. A last model with no retry keeps its tool calls, and the
          // foreach adopts the running work — cancelling it would run the body twice.
          eagerCoordinator?.stop();

          const provider = model?.provider;
          const modelIdStr = model?.modelId;

          // Handle abort first — a client-disconnect mid-stream is the
          // expected exit path, not an error. Logging it at error level
          // pollutes monitoring (see #15844 for the production
          // numbers). Bail out with a debug log before the upstream /
          // generic error branches so we never emit an
          // `error`-level entry for an AbortError.
          if (isAbortError(error) && options?.abortSignal?.aborted) {
            logger?.debug?.('LLM execution aborted', { runId });
            await options?.onAbort?.({
              steps: inputData?.output?.steps ?? [],
              text: runState.state.partialText,
            });

            await settleEagerWorkOnAbort(controller);

            safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });

            return {
              callBail: true,
              bailReason: 'abort' as const,
              outputStream,
              runState,
              stepTools: currentStep.tools,
            };
          }

          // Settled before deciding, so a call that suspends while still running is seen
          // by the retry gates below rather than after the attempt was already retried.
          // After the abort branch, which waits running work out itself.
          await eagerCoordinator?.settleRunning(runAbortSignal);
          // The wait ends early when the run aborts; that abort wins over any retry or fallback.
          if (runAbortSignal?.aborted) {
            await options?.onAbort?.({
              steps: inputData?.output?.steps ?? [],
              text: runState.state.partialText,
            });
            await settleEagerWorkOnAbort(controller);
            safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });
            return {
              callBail: true,
              bailReason: 'abort' as const,
              outputStream,
              runState,
              stepTools: currentStep.tools,
            };
          }

          const isUpstreamError = APICallError.isInstance(error);
          const isTerminalAttempt = isLastModel || eagerCoordinator?.hasSuspendedHandback;

          // Non-terminal failures are rethrown and logged once as a failover warning by the fallback runner.
          if (isTerminalAttempt && isUpstreamError) {
            const activeProvider = currentStep.model.provider;
            const providerInfo = activeProvider ? ` from ${singleLineLogText(activeProvider, 100)}` : '';
            const requestedModelId = providerModelId(error) ?? currentStep.model.modelId;
            const modelInfo = requestedModelId ? ` (model: ${singleLineLogText(requestedModelId, 100)})` : '';
            logger?.error(...providerErrorLogArgs(`Upstream LLM API error${providerInfo}${modelInfo}`, error, runId));
            logger?.debug('Upstream LLM API error details', { error, runId });
          } else if (isTerminalAttempt) {
            logger?.error('Error in LLM execution', {
              error,
              runId,
              ...(provider && { provider }),
              ...(modelIdStr && { modelId: modelIdStr }),
            });
          }

          // A call that already ran up to a runtime suspend() would run that work again in
          // a retried or failed-over attempt, so the attempt ends here and the foreach
          // raises the suspension instead.
          if (isLastModel || eagerCoordinator?.hasSuspendedHandback) {
            // Defer enqueueing the error chunk — processAPIError handlers may intercept it
            // and signal a retry instead.
            runState.setState({
              hasErrored: true,
              apiError: error,
              deferredErrorChunk: {
                type: 'error',
                runId,
                from: ChunkFrom.AGENT,
                payload: { error },
              },
              stepResult: {
                isContinued: false,
                reason: 'error',
              },
            });
          } else {
            // For non-last models, try processAPIError before falling through to next model
            // This allows error processors to fix the request and retry with the SAME model
            // The attempt is over either way: the retry or the next model opens its own inference span.
            modelSpanTracker?.failInference?.(error instanceof Error ? error : new Error(String(error)));
            const processorRunner = new ProcessorRunner({
              inputProcessors: inputProcessors || [],
              outputProcessors: outputProcessors || [],
              errorProcessors: errorProcessors || [],
              logger: logger || new ConsoleLogger({ level: 'error' }),
              agentName: agentId || 'unknown',
              agent,
              processorStates,
            });

            const currentRetryCount = inputData.processorRetryCount || 0;
            const canRetryError =
              maxErrorProcessorRetries !== undefined && currentRetryCount < maxErrorProcessorRetries;

            const errorResult = await processorRunner.runProcessAPIError({
              error,
              messages: messageList.get.all.db(),
              messageList,
              stepNumber: inputData.output?.steps?.length || 0,
              steps: inputData.output?.steps || [],
              retryCount: currentRetryCount,
              requestContext,
              tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
              writer: apiErrorWriter,
              abortSignal: options?.abortSignal,
              messageId: currentMessageId,
              rotateResponseMessageId: () => {
                currentMessageId = rotateLoopResponseMessageId(currentMessageId);
                // Keep the active output stream in sync so bail/retry paths
                // below report the rotated id instead of the stale one, and so
                // any subsequent chunks the stream writes itself use the new id.
                outputStream.messageId = currentMessageId;
                return currentMessageId;
              },
            });

            // Retried or failed over: this attempt's calls are dropped either way.
            await discardAttemptEagerWork();
            if (runAbortSignal?.aborted) {
              await options?.onAbort?.({
                steps: inputData?.output?.steps ?? [],
                text: runState.state.partialText,
              });
              await settleEagerWorkOnAbort(controller);
              safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });
              return {
                callBail: true,
                bailReason: 'abort' as const,
                outputStream,
                runState,
                stepTools: currentStep.tools,
              };
            }

            if (errorResult.retry && canRetryError) {
              // Signal retry - store on runState so it's handled after the callback returns
              runState.setState({
                hasErrored: false,
                apiError: undefined,
              });

              // Return normally (don't throw) so executeStreamWithFallbackModels considers this done
              // The retry will be handled by the processAPIError handling below
              return {
                outputStream,
                callBail: false,
                runState,
                stepTools: currentStep.tools,
                stepWorkspace: currentStep.workspace,
                processAPIErrorRetry: {
                  retry: true,
                },
              };
            }

            throw error;
          }
        }

        // The response has streamed: a run whose lease was lost meanwhile stops here, before another step.
        settleRequest();
        // Handle abort detected via signal check in processOutputStream (loop broke early).
        // The model may not have thrown an AbortError (e.g. it continued streaming despite abort),
        // so this handles the case where processOutputStream completed normally via `break`.
        if (options?.abortSignal?.aborted) {
          cleanupProviderToolSpans(true);
          await options?.onAbort?.({
            steps: inputData?.output?.steps ?? [],
            text: runState.state.partialText,
          });

          await settleEagerWorkOnAbort(controller);

          safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });

          return { callBail: true, bailReason: 'abort' as const, outputStream, runState, stepTools: currentStep.tools };
        }

        // An upstream failure may reach onFinish as a streamed error instead of a throw.
        const attemptError = runState.state.apiError;
        if (APICallError.isInstance(attemptError)) {
          tracingScope?.set(UPSTREAM_ERROR_MODEL_KEY, {
            error: attemptError,
            provider: currentStep.model.provider,
            modelId: currentStep.model.modelId,
          });
        }

        return {
          outputStream,
          callBail: false,
          runState,
          stepTools: currentStep.tools,
          stepWorkspace: currentStep.workspace,
          toolResultTripwire: toolResultTripwireFromStream,
          streamRetryTripwire,
        };
      })
        .catch(error => {
          if (terminalInputStepFailure && error === terminalInputStepFailure.error) return;
          if (!interruption.signal.aborted) throw error;
        })
        .finally(() => {
          settleRequest();
          stopListening?.();
        });

      if (!execution && terminalInputStepFailure) {
        const error = getErrorFromUnknown(terminalInputStepFailure.error, {
          fallbackMessage: 'Unknown error in input processor',
        });
        recordTerminalErrorMessage({
          messageList,
          attemptId: terminalInputStepFailure.attemptMessageId,
          activeId: currentMessageId,
          error,
        });
        safeEnqueue(controller, { type: 'error', runId, from: ChunkFrom.AGENT, payload: { error } });
        await options?.onError?.({ error });
        return bail({
          messageId: currentMessageId,
          stepResult: { reason: 'error', isContinued: false, warnings: [] },
          metadata: {},
          output: {
            text: '',
            toolCalls: [],
            usage: inputData.output?.usage ?? {},
            steps: inputData.output?.steps ?? [],
          },
          messages: {
            all: messageList.get.all.aiV5.model(),
            user: messageList.get.input.aiV5.model(),
            nonUser: messageList.get.response.aiV5.model(),
          },
        });
      }

      if (!execution) {
        // Discard what this request left behind, then hand the loop an empty, continuing
        // step so it asks again with the queued input. A run abort that raced the
        // interruption still ends the run, without the discarded output.
        for (const state of processorStates?.values() ?? []) {
          state.streamParts.splice(processorPartCounts.get(state) ?? 0);
        }
        for (const message of messageList.get.response.db()) {
          const index = message.content.parts.indexOf(appendedStepBoundary as (typeof message.content.parts)[number]);
          if (index !== -1) message.content.parts.splice(index, 1);
        }
        for (const id of openReasoningIds) {
          safeEnqueue(controller, { type: 'reasoning-end', runId, from: ChunkFrom.AGENT, payload: { id } });
        }
        modelSpanTracker?.interruptInference?.(interruptionOutcome);
        const steps = inputData.output?.steps ?? [];
        const aborted = options?.abortSignal?.aborted === true;
        const result = {
          messageId: currentMessageId,
          stepResult: {
            reason: aborted ? ('abort' as const) : ('other' as const),
            isContinued: !aborted,
            signalPreempted: true,
            warnings: [],
          },
          metadata: {},
          output: { text: '', toolCalls: [], usage: {}, steps },
          messages: { all: messageList.get.all.aiV5.model(), user: messageList.get.input.aiV5.model(), nonUser: [] },
          processorRetryCount: inputData.processorRetryCount,
          ...carriedFallbackModel(models, activeFallbackModelIndex, triesEarlierEntries),
          ...(inputData.skipUnavailableAttachments ? { skipUnavailableAttachments: true } : {}),
        };
        if (!aborted) return result;
        const abortReason = options?.abortSignal?.reason;
        if (!isMastraTimeoutError(abortReason) || abortReason.timeoutType !== 'total') {
          await options?.onAbort?.({ steps, text: '' });
          safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });
        }
        return bail(result);
      }

      const {
        outputStream,
        callBail,
        bailReason,
        runState,
        stepTools,
        stepWorkspace,
        processAPIErrorRetry,
        toolResultTripwire: toolResultTripwireFromStreamOuter,
        streamRetryTripwire,
      } = execution;

      if (executedStepModel) {
        messageList.enrichLastStepStart(executedStepModel);
      }

      // Publish modified tools/workspace to the run scope so toolCallStep can read them
      // without going through workflow serialization (which would lose execute functions).
      writeScoped(scopeCtx, STEP_TOOLS_KEY, 'stepTools', stepTools);
      const existingWorkspace = stepWorkspace ?? readScoped(scopeCtx, STEP_WORKSPACE_KEY, 'stepWorkspace');
      if (existingWorkspace !== undefined) {
        writeScoped(scopeCtx, STEP_WORKSPACE_KEY, 'stepWorkspace', existingWorkspace);
      }

      const bailFromExecution = (reason: 'tripwire' | 'abort' = 'tripwire') => {
        const usage = outputStream._getImmediateUsage();
        const responseMetadata = runState.state.responseMetadata;
        const text = outputStream._getImmediateText();

        return bail({
          messageId: outputStream.messageId,
          ...(inputData.backgroundTaskPending !== undefined
            ? { backgroundTaskPending: inputData.backgroundTaskPending }
            : {}),
          stepResult: {
            reason,
            warnings,
            isContinued: false,
          },
          metadata: {
            providerMetadata: runState.state.providerOptions,
            ...responseMetadata,
            modelMetadata: runState.state.modelMetadata,
            headers: rawResponse?.headers,
            request,
          },
          output: {
            text,
            toolCalls: [],
            usage: usage ?? inputData.output.usage,
            steps: [],
          },
          messages: {
            all: messageList.get.all.aiV5.model(),
            user: messageList.get.input.aiV5.model(),
            nonUser: messageList.get.response.aiV5.model(),
          },
        });
      };

      if (callBail) {
        return bailFromExecution(bailReason);
      }

      // The failed attempt's materialization id, captured before processAPIError
      // can rotate the active response id. This attempt's partial output was
      // stored under this id, so a terminal error part has to land on that same
      // record instead of a fresh one.
      const attemptMessageId = currentMessageId;

      // Handle processAPIError for API rejections
      // This covers two cases:
      // 1. Non-last model: processAPIError was already run in the catch block, result passed via processAPIErrorRetry
      // 2. Last model: error came as a stream chunk, run processAPIError now
      let apiErrorRetryResult: { retry: boolean } | undefined = processAPIErrorRetry;
      const attemptError = runState.state.apiError;

      if (!apiErrorRetryResult && runState.state.hasErrored && runState.state.apiError) {
        // Settled first so the suspension gate below sees calls still running.
        await eagerCoordinator?.settleRunning(runAbortSignal);
        if (runAbortSignal?.aborted) {
          cleanupProviderToolSpans(true);
          await options?.onAbort?.({
            steps: inputData?.output?.steps ?? [],
            text: runState.state.partialText,
          });
          await settleEagerWorkOnAbort(controller);
          safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });
          return bailFromExecution('abort');
        }
        const currentRetryCount = inputData.processorRetryCount || 0;
        // Never retry an attempt holding a call that already ran up to a runtime suspend().
        const canRetryError =
          maxErrorProcessorRetries !== undefined &&
          currentRetryCount < maxErrorProcessorRetries &&
          !eagerCoordinator?.hasSuspendedHandback;
        const processorRunner = new ProcessorRunner({
          inputProcessors: inputProcessors || [],
          outputProcessors: outputProcessors || [],
          errorProcessors: errorProcessors || [],
          logger: logger || new ConsoleLogger({ level: 'error' }),
          agentName: agentId || 'unknown',
          agent,
          processorStates,
        });

        const errorResult = await processorRunner.runProcessAPIError({
          error: runState.state.apiError,
          messages: messageList.get.all.db(),
          messageList,
          stepNumber: inputData.output?.steps?.length || 0,
          steps: inputData.output?.steps || [],
          retryCount: currentRetryCount,
          requestContext,
          tracingContext: modelSpanTracker?.getTracingContext() ?? tracingContext,
          writer: apiErrorWriter,
          abortSignal: options?.abortSignal,
          messageId: currentMessageId,
          rotateResponseMessageId: () => {
            currentMessageId = rotateLoopResponseMessageId(currentMessageId);
            // Keep the active output stream in sync so the retry payload and
            // any downstream chunks use the rotated id.
            outputStream.messageId = currentMessageId;
            return currentMessageId;
          },
        });

        // A processor cancelled by the run's abort rejects, which the runner reports as no retry.
        if (options?.abortSignal?.aborted) {
          cleanupProviderToolSpans(true);
          await options.onAbort?.({
            steps: inputData?.output?.steps ?? [],
            text: runState.state.partialText,
          });
          await settleEagerWorkOnAbort(controller);
          safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });
          return bailFromExecution('abort');
        }

        if (errorResult.retry && canRetryError) {
          apiErrorRetryResult = errorResult;
          // Clear error state for retry
          runState.setState({
            hasErrored: false,
            apiError: undefined,
            deferredErrorChunk: undefined,
          });
        }
      }

      // Nothing recovered an attachment download failure. Rather than failing the
      // turn (and every later turn that replays the same history), retry once with
      // unavailable attachments replaced by a placeholder.
      let skipUnavailableAttachments = inputData.skipUnavailableAttachments;
      if (
        !apiErrorRetryResult?.retry &&
        !skipUnavailableAttachments &&
        runState.state.hasErrored &&
        isDownloadAssetsError(runState.state.apiError)
      ) {
        logger?.warn('Could not download an attachment; retrying without unavailable attachments', {
          runId,
          error: runState.state.apiError.message,
        });
        skipUnavailableAttachments = true;
        apiErrorRetryResult = { retry: true };
        runState.setState({
          hasErrored: false,
          apiError: undefined,
          deferredErrorChunk: undefined,
        });
      }

      if (apiErrorRetryResult?.retry && options?.abortSignal?.aborted) {
        cleanupProviderToolSpans(true);
        await options.onAbort?.({
          steps: inputData?.output?.steps ?? [],
          text: runState.state.partialText,
        });
        await settleEagerWorkOnAbort(controller);
        safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });
        return bailFromExecution('abort');
      }

      // If processAPIError signaled retry, return early with retry metadata
      if (apiErrorRetryResult?.retry) {
        // The retry opens its own inference span within this step, so close the failed one with its error.
        if (attemptError) {
          const failure = attemptError instanceof Error ? attemptError : new Error(String(attemptError));
          modelSpanTracker?.failInference?.(failure);
        }
        cleanupProviderToolSpans(true);
        // The failed attempt already streamed its partial output into the messageList.
        // Roll it back to this iteration's boundary, as a retrying tripwire does, so the
        // retry prompt and the recovered response do not carry the failed prefix (#26081).
        // The attempt streamed under `transcriptStep.messageId`; processAPIError may have
        // rotated `currentMessageId` (and `outputStream.messageId`) since. Anything an
        // earlier discard committed under that id goes back to the carry buffer and is
        // written again by the discard below.
        eagerCoordinator?.recarryCommittedWork(transcriptStep.messageId);
        messageList.rollbackToStepBoundary(transcriptStep.messageId, iterationBoundary);
        restoreApiErrorRows(transcriptStep.messageId);
        // Same discard as the thrown-error path: this attempt's tool calls are dropped
        // (the step returns `toolCalls: []`), so its eager work must not survive either.
        await discardAttemptEagerWork();
        if (runAbortSignal?.aborted) {
          await options?.onAbort?.({
            steps: inputData?.output?.steps ?? [],
            text: runState.state.partialText,
          });
          await settleEagerWorkOnAbort(controller);
          safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });
          return bailFromExecution('abort');
        }
        const currentProcessorRetryCount = inputData.processorRetryCount || 0;
        const steps = inputData.output?.steps || [];
        const nextProcessorRetryCount = currentProcessorRetryCount + 1;

        const messages = {
          all: messageList.get.all.aiV5.model(),
          user: messageList.get.input.aiV5.model(),
          // Do not return failed assistant output as new response messages for this retry step.
          // That output was already added to messageList while processing the failed stream;
          // returning it in messages.nonUser would make agentic-execution/index.ts append it again.
          nonUser: [],
        };

        return {
          messageId: outputStream.messageId,
          stepResult: {
            reason: 'retry',
            warnings,
            isContinued: true,
            // The failed request is re-attempted within the same logical step, as durable does:
            // no step, no step-finish, and nothing counted against maxSteps (COR-1554).
            signalPreempted: true,
          },
          metadata: {
            providerMetadata: runState.state.providerOptions,
            ...runState.state.responseMetadata,
            modelMetadata: runState.state.modelMetadata,
            headers: rawResponse?.headers,
            request,
          },
          output: {
            text: '',
            toolCalls: [],
            usage: outputStream._getImmediateUsage() ?? inputData.output?.usage,
            steps,
          },
          messages,
          processorRetryCount: nextProcessorRetryCount,
          ...carriedFallbackModel(models, activeFallbackModelIndex, triesEarlierEntries),
          ...(skipUnavailableAttachments ? { skipUnavailableAttachments } : {}),
        };
      }

      // If error was deferred and no retry was signaled, enqueue the error chunk now
      if (runState.state.deferredErrorChunk && runState.state.hasErrored) {
        const deferredChunk = runState.state.deferredErrorChunk;
        const deferredError = getErrorFromUnknown(deferredChunk.payload.error, {
          fallbackMessage: 'Unknown error in agent stream',
        });
        let errorChunk = {
          ...deferredChunk,
          payload: { ...deferredChunk.payload, error: deferredError },
        };

        // The per-chunk processor pass skipped this chunk (deferErrorChunks) so
        // processors would not react to a failure that retry or a fallback model
        // might still have recovered from. Nothing recovered, so run it through
        // them now — this is the one place a terminal error reaches processors.
        // A processor must never be able to swallow it: a blocked or missing
        // result falls back to the original chunk, and a throwing processor is
        // logged and ignored.
        if (outputProcessors?.length) {
          try {
            const errorChunkRunner = new ProcessorRunner({
              inputProcessors: inputProcessors || [],
              outputProcessors,
              errorProcessors: errorProcessors || [],
              logger: logger || new ConsoleLogger({ level: 'error' }),
              agentName: agentId || 'unknown',
              agent,
              processorStates,
            });

            const { part: processedErrorChunk } = await errorChunkRunner.processPart(
              errorChunk as ChunkType,
              processorStates as Map<string, ProcessorState>,
              createObservabilityContext(modelSpanTracker?.getTracingContext() ?? tracingContext),
              requestContext,
              messageList,
              inputData.processorRetryCount,
            );

            if (processedErrorChunk) {
              errorChunk = processedErrorChunk as typeof errorChunk;
            }
          } catch (processorError) {
            logger?.debug?.(`Output processor failed on deferred error chunk: ${processorError}`, { runId });
          }
        }

        // Nothing recovered, so this is the terminal failure for the turn: keep it
        // in thread history as an `error` part on this attempt's assistant record
        // (creating one when the attempt produced no output). The streamed chunk,
        // onError callback and result.error keep the original error identity.
        // Output streamed before a mid-stream failure is kept next to the error.
        materializeFailedAttempt?.();
        materializeFailedAttempt = undefined;
        recordTerminalErrorMessage({
          messageList,
          attemptId: attemptMessageId,
          activeId: currentMessageId,
          error: deferredError,
        });

        safeEnqueue(controller, errorChunk);
        tracingScope?.set(FAILED_STEP_USAGE_KEY, outputStream._getImmediateUsage());
        await options?.onError?.({ error: deferredError });
        runState.setState({ deferredErrorChunk: undefined });
      }

      if (outputStream.tripwire) {
        // Set the step result to indicate abort
        runState.setState({
          stepResult: {
            isContinued: false,
            reason: 'tripwire',
          },
        });
      }

      // Tool calls are added to the message list inline during stream processing (case 'tool-call').
      // Tool results (including deferred provider results) are handled inline (case 'tool-result').
      const toolCalls = (outputStream._getImmediateToolCalls() ?? []).map(chunk => {
        const tool = stepTools?.[chunk.payload.toolName] || findProviderToolByName(stepTools, chunk.payload.toolName);
        return {
          ...chunk.payload,
          providerExecuted: inferProviderExecuted(chunk.payload.providerExecuted, tool),
        };
      });

      // Call processOutputStep for processors (runs AFTER LLM response, BEFORE tool execution)
      // This allows processors to validate/modify the response and trigger retries if needed.
      //
      // toolResultTripwireFromStreamOuter is a tripwire that fired during stream processing
      // from a processToolResult hook (per-tool, post-tool-execute). We seed
      // processOutputStepTripwire with it so the existing tripwire/retry/abort flow handles
      // both kinds of step-level processor tripwires uniformly.
      // A response already rejected by processOutputStream is not judged again.
      let processOutputStepTripwire: TripWire | null = toolResultTripwireFromStreamOuter ?? streamRetryTripwire ?? null;
      if (outputProcessors && outputProcessors.length > 0 && !streamRetryTripwire) {
        const processorRunner = new ProcessorRunner({
          inputProcessors: [],
          outputProcessors,
          logger: logger || new ConsoleLogger({ level: 'error' }),
          agentName: agentId || 'unknown',
          agent,
          processorStates,
        });

        try {
          const stepNumber = inputData.output?.steps?.length || 0;
          const immediateText = outputStream._getImmediateText();
          const immediateFinishReason = outputStream._getImmediateFinishReason();

          // Convert toolCalls to ToolCallInfo format
          const toolCallInfos = toolCalls.map(tc => ({
            toolName: tc.toolName,
            toolCallId: tc.toolCallId,
            args: tc.args,
          }));

          // Get current processor retry count from iteration data
          const currentRetryCount = inputData.processorRetryCount || 0;

          // Use MODEL_STEP context so step processor spans are children of MODEL_STEP
          const outputStepTracingContext = modelSpanTracker?.getTracingContext() ?? tracingContext;

          // Create a ProcessorStreamWriter from outputWriter if available.
          // Forward any processor-supplied options and override messageId so
          // the step always owns the response id for persisted data-* chunks.
          const processorWriter: ProcessorStreamWriter | undefined = outputWriter
            ? {
                custom: async (data: { type: string }, options?: { messageId?: string }) =>
                  outputWriter(data as ChunkType, { ...options, messageId: outputStream.messageId }),
              }
            : undefined;

          await processorRunner.runProcessOutputStep({
            steps: inputData.output?.steps ?? [],
            messages: messageList.get.all.db(),
            messageList,
            stepNumber,
            finishReason: immediateFinishReason,
            providerMetadata: outputStream._getImmediateProviderMetadata(),
            toolCalls: toolCallInfos.length > 0 ? toolCallInfos : undefined,
            text: immediateText,
            usage: outputStream._getImmediateUsage(),
            ...createObservabilityContext(outputStepTracingContext),
            requestContext,
            retryCount: currentRetryCount,
            writer: processorWriter,
          });

          // A processor may hold data the hook wrote (a processDataParts batcher). The model stream's
          // last release ran before the hook, so release it here, before this step's tools run.
          if (processorStates && !options?.abortSignal?.aborted) {
            const persistAndEmit = (part: ChunkType) => {
              persistProcessorDataChunk(messageList, outputStream.messageId, part);
              safeEnqueue(controller, part as ChunkType<OUTPUT>);
            };
            const released = await processorRunner.flushHeldParts(
              processorStates,
              createObservabilityContext(outputStepTracingContext),
              requestContext,
              messageList,
              currentRetryCount,
              { custom: async data => persistAndEmit(data as ChunkType) },
              options?.abortSignal,
            );
            for (const r of released) {
              if (r.blocked) {
                safeEnqueue(controller, {
                  type: 'tripwire',
                  runId,
                  from: ChunkFrom.AGENT,
                  payload: {
                    reason: r.reason || 'Output processor blocked content',
                    retry: r.tripwireOptions?.retry,
                    metadata: r.tripwireOptions?.metadata,
                    processorId: r.processorId,
                  },
                });
                break;
              }
              if (r.part != null) persistAndEmit(r.part);
            }
          }
        } catch (error) {
          if (error instanceof TripWire) {
            processOutputStepTripwire = error;
            logger?.warn('Output step processor tripwire triggered', {
              reason: error.message,
              processorId: error.processorId,
              retry: error.options?.retry,
            });
            // If retry is requested, we'll handle it below
            // For now, we just capture the tripwire
          } else {
            logger?.error('Error in processOutputStep processors:', error);
            // The model call finished, so the run's onError counts the tokens it reported.
            tracingScope?.set(FAILED_STEP_USAGE_KEY, outputStream._getImmediateUsage());
            throw error;
          }
        }
      }

      const finishReason = runState?.state?.stepResult?.reason ?? outputStream._getImmediateFinishReason();
      const hasErrored = runState.state.hasErrored;
      const usage = outputStream._getImmediateUsage();
      // The model call finished. A tool call or anything else that ends the run before the step finishes reports
      // this usage to onError.
      tracingScope?.set(FAILED_STEP_USAGE_KEY, usage);
      // Durable runs save durableState here, so a value storage can't keep fails on every engine.
      checkDurableStates(processorStates);
      const responseMetadata = runState.state.responseMetadata;
      const text = outputStream._getImmediateText();
      const object = outputStream._getImmediateObject();
      // Check if tripwire was triggered (from stream processors or output step processors)
      const tripwireTriggered = outputStream.tripwire || processOutputStepTripwire !== null;

      // Get current processor retry count
      const currentProcessorRetryCount = inputData.processorRetryCount || 0;

      // Check if this is a retry request from processOutputStep or processOutputStream
      const retryRequested = processOutputStepTripwire?.options?.retry === true;
      const canRetry = maxProcessorRetries !== undefined && currentProcessorRetryCount < maxProcessorRetries;
      const shouldRetry = retryRequested && canRetry;

      // Log if retry was requested but not allowed
      if (retryRequested && !canRetry) {
        if (maxProcessorRetries === undefined) {
          logger?.warn?.(`Processor requested retry but maxProcessorRetries is not set. Treating as abort.`);
        } else {
          logger?.warn?.(
            `Processor requested retry but maxProcessorRetries (${maxProcessorRetries}) exceeded. ` +
              `Current count: ${currentProcessorRetryCount}. Treating as abort.`,
          );
        }
      }

      // NOTE: hasPendingToolCalls must NOT override finishReason='length'.
      // When the provider hits max_tokens mid-generation, it returns finishReason='length' and
      // may also emit a partial/truncated tool call. Retrying with the same parameters produces
      // the same truncation → infinite loop until maxSteps. PR #13861 / issue #13012 explicitly
      // excluded 'length' from shouldContinue; this guard prevents hasPendingToolCalls from
      // inadvertently re-enabling it.
      // See: https://github.com/mastra-ai/mastra/issues/15717
      // `error` failures, `length` truncation, and `content-filter` refusals
      // must never be overridden by a pending tool call: retrying re-sends the
      // same request (reproducing the failure/truncation, or re-triggering the
      // same refusal) and the loop spins until maxSteps — or forever when
      // maxSteps is unset. Note we deliberately do NOT exclude `stop` here:
      // some models return finishReason='stop' alongside tool calls, which the
      // loop must process.
      const hasPendingToolCalls =
        toolCalls && toolCalls.some(tc => !tc.providerExecuted) && !TOOL_CALL_TERMINAL_FINISH_REASONS.has(finishReason);
      // A non-terminal finish reason only re-enters the loop when the step produced tool calls
      // (matching the durable engine). Without tool calls (e.g. openai-compatible reports 'other'
      // when the stream omits finish_reason) re-sending the same request would duplicate the
      // answer until maxSteps. See: https://github.com/mastra-ai/mastra/issues/26811
      const hasToolCallContinuation = toolCalls.length > 0 && !TERMINAL_FINISH_REASONS.includes(finishReason);
      const shouldContinue = shouldRetry || (!tripwireTriggered && (hasPendingToolCalls || hasToolCallContinuation));

      // Fail abandoned provider calls before creating snapshots so persisted history
      // cannot retain pending calls after a terminal error. Only target this step's IDs.
      if (runState.state.hasErrored && !shouldContinue && !shouldRetry) {
        const providerToolCallIds = toolCalls.filter(tc => tc.providerExecuted === true).map(tc => tc.toolCallId);
        if (providerToolCallIds.length > 0) {
          messageList.addOutputErrorsToProviderToolCalls(outputStream.messageId, providerToolCallIds);
        }
      }

      // A processOutputStep rejection that ends the run (retries exhausted, or an abort
      // without retry) must drop the rejected step too, or it is persisted to memory and
      // surfaces in response messages and result text (issue #26048). Rolled back before the
      // step snapshot below so its response messages exclude it as well.
      if (processOutputStepTripwire && !shouldRetry) {
        eagerCoordinator?.recarryCommittedWork(outputStream.messageId);
        messageList.rollbackToStepBoundary(outputStream.messageId, iterationBoundary);
        await discardAttemptEagerWork();
      }

      const steps = inputData.output?.steps || [];

      transcriptStep.end =
        messageList.get.response.aiV5.ui().find(message => message.id === transcriptStep?.messageId)?.parts.length ?? 0;
      transcriptSteps[steps.length] = transcriptStep;
      const currentIterationContent = getTranscriptStepContent(messageList, transcriptStep);

      // Build tripwire data if this step is being rejected
      // This includes both retry scenarios and max retries exceeded
      const stepTripwireData = processOutputStepTripwire
        ? {
            reason: processOutputStepTripwire.message,
            retry: processOutputStepTripwire.options?.retry,
            metadata: processOutputStepTripwire.options?.metadata,
            processorId: processOutputStepTripwire.processorId,
          }
        : undefined;

      // Always add the current step to the steps array
      // If tripwire data is set, the step's text will return empty string
      // This keeps the step in history but excludes its text from final output
      steps.push(
        new DefaultStepResult({
          warnings: outputStream._getImmediateWarnings(),
          providerMetadata: runState.state.providerOptions,
          finishReason: runState.state.stepResult?.reason,
          content: currentIterationContent,
          response: { ...responseMetadata, ...rawResponse, messages: messageList.get.response.aiV5.model() },
          request: request,
          usage: outputStream._getImmediateUsage() as LanguageModelV2Usage,
          tripwire: stepTripwireData,
        }),
      );

      // Remove the rejected response from the messageList before the next iteration.
      // Without this, the LLM sees the rejected assistant response in its prompt on retry,
      // which confuses models and often causes empty text responses.
      //
      // Scoped to the rejected step, not the whole message: the response message id is stable
      // across retry iterations, so removing the message outright also destroyed the reasoning
      // and tool-invocation parts of steps the processor already accepted. That left a persisted
      // assistant message carrying an OpenAI text itemId with no reasoning item to pair with,
      // which OpenAI rejects with a non-retryable 400 on the next turn (issue #22291).
      if (shouldRetry) {
        // Rolling this attempt's parts back also removes anything an earlier discard
        // committed under the same id. That record is a side effect that happened, so it
        // goes back into the carry buffer for the next attempt to write again rather than
        // disappearing with the rejected response.
        eagerCoordinator?.recarryCommittedWork(outputStream.messageId);
        messageList.rollbackToStepBoundary(outputStream.messageId, iterationBoundary);
        // A processor retry throws this attempt away like the error paths do, so it gets
        // the same treatment: cancel what is still running, keep what finished.
        //
        // A `processOutputStream` retry can reach here holding eager work, dispatched for a
        // tool call streamed before the rejection. A `processOutputStep` processor switches
        // eager dispatch off for the whole turn, and a `processToolResult` tripwire bails at
        // the `toolResultTripwireFromStream` return above.
        await discardAttemptEagerWork();
        if (streamRetryTripwire) {
          // Stream processors judge the retry on its own parts, not the rejected draft's.
          for (const state of processorStates?.values() ?? []) {
            state.streamParts.splice(processorPartCounts.get(state) ?? 0);
          }
        }
        if (runAbortSignal?.aborted) {
          await options?.onAbort?.({
            steps: inputData?.output?.steps ?? [],
            text: runState.state.partialText,
          });
          await settleEagerWorkOnAbort(controller);
          safeEnqueue(controller, { type: 'abort', runId, from: ChunkFrom.AGENT, payload: {} });
          return bailFromExecution('abort');
        }
      }

      const retryFeedbackText =
        shouldRetry && processOutputStepTripwire ? processOutputStepTripwire.message : undefined;

      const messages = {
        all: messageList.get.all.aiV5.model(),
        user: messageList.get.input.aiV5.model(),
        nonUser: messageList.get.response.aiV5.model(),
      };

      // Determine step result
      // If shouldRetry is true, we continue the loop instead of triggering tripwire
      const stepReason = shouldRetry ? 'retry' : tripwireTriggered ? 'tripwire' : hasErrored ? 'error' : finishReason;

      // isContinued should be true if:
      // - shouldRetry is true (processor requested retry)
      // - OR there are non-provider-executed tool calls to process (some LLMs return finishReason 'stop' even with tool calls)
      // - OR finishReason indicates more work (e.g., tool-use)
      // Provider-executed tools (e.g. web_search) are handled server-side — the response already
      // contains both the tool execution and the text output, so no additional loop iteration is needed.
      // The shouldContinue/hasPendingToolCalls decision is computed above so reconciliation can run
      // before the returned snapshots are built.
      // On terminal exit, materialize spans for provider tool calls whose result never arrived.
      // On retry (shouldRetry), pending calls from the rejected attempt must also be flushed —
      // the LLM will produce a fresh response with new tool calls.
      cleanupProviderToolSpans(!shouldContinue || shouldRetry);

      // Reset retry count after a successful non-retry step; only consecutive retries carry forward.
      const nextProcessorRetryCount = shouldRetry ? currentProcessorRetryCount + 1 : 0;

      return {
        messageId: outputStream.messageId,
        stepResult: {
          reason: stepReason,
          ...(runState.state.stepResult?.rawReason && { rawReason: runState.state.stepResult.rawReason }),
          warnings,
          isContinued: shouldContinue,
          // Pass retry metadata for tracking
          ...(shouldRetry && processOutputStepTripwire
            ? {
                retryReason: processOutputStepTripwire.message,
                retryMetadata: processOutputStepTripwire.options?.metadata,
                retryProcessorId: processOutputStepTripwire.processorId,
              }
            : {}),
        },
        metadata: {
          providerMetadata: runState.state.providerOptions,
          ...responseMetadata,
          ...rawResponse,
          modelMetadata: runState.state.modelMetadata,
          headers: rawResponse?.headers,
          request,
        },
        output: {
          text,
          toolCalls: processOutputStepTripwire ? [] : toolCalls, // Rejected tool calls must never execute
          usage: usage ?? inputData.output?.usage,
          steps,
          ...(object ? { object } : {}),
        },
        messages,
        // Track processor retry count for next iteration
        processorRetryCount: nextProcessorRetryCount,
        processorRetryFeedback: retryFeedbackText,
        // A run that ends here never resumes, so it carries no model.
        ...(shouldContinue ? carriedFallbackModel(models, activeFallbackModelIndex, triesEarlierEntries) : {}),
      };
    },
  });
}

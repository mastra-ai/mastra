import { generateId } from '@internal/ai-sdk-v5';
import type { ToolSet } from '@internal/ai-sdk-v5';
import { applyCarriedProcessorState, readCarriedProcessorState } from '../agent/durable/utils/carried-processor-state';
import type { CarriedProcessorState } from '../agent/durable/utils/carried-processor-state';
import { createStoredMessageLoader } from '../agent/message-list/memory-message-refs';
import { ErrorCategory, ErrorDomain, MastraError } from '../error';
import { validateModelTimeoutSettings } from '../llm/model/model-settings';
import { ConsoleLogger } from '../logger';
import { createRunScope } from '../mastra/run-scope';
import { createObservabilityContext } from '../observability';
import type { ProcessorState } from '../processors';
import { createDestructurableOutput, MastraModelOutput } from '../stream/base/output';
import type { LanguageModelUsage } from '../stream/types';
import { findSuspendedStreamState } from './suspended-stream-state';
import type { LoopOptions, LoopRun, StreamInternal } from './types';
import { workflowLoopStream } from './workflows/stream';

export function loop<Tools extends ToolSet = ToolSet, OUTPUT = undefined>({
  resumeContext,
  models,
  logger,
  runId,
  idGenerator,
  messageList,
  includeRawChunks,
  experimentalTransform,
  hideSignals,
  modelSettings,
  tools,
  _internal,
  outputProcessors,
  returnScorerData,
  requireToolApproval,
  agentId,
  toolCallConcurrency,
  ...rest
}: LoopOptions<Tools, OUTPUT>) {
  let loggerToUse =
    logger ||
    new ConsoleLogger({
      level: 'error',
    });

  if (models.length === 0 || !models[0]) {
    const mastraError = new MastraError({
      id: 'LOOP_MODELS_EMPTY',
      domain: ErrorDomain.LLM,
      category: ErrorCategory.USER,
    });
    loggerToUse.trackException(mastraError);
    throw mastraError;
  }

  validateModelTimeoutSettings(modelSettings?.timeout);
  for (const model of models) {
    validateModelTimeoutSettings(model.modelSettings?.timeout);
  }

  const firstModel = models[0];

  let runIdToUse = runId;

  if (!runIdToUse) {
    runIdToUse =
      idGenerator?.({
        idType: 'run',
        source: 'agent',
        entityId: agentId,
        threadId: _internal?.threadId,
        resourceId: _internal?.resourceId,
      }) || crypto.randomUUID();
  }

  const internalToUse: StreamInternal = {
    now: _internal?.now || (() => Date.now()),
    generateId: _internal?.generateId || (() => generateId()),
    currentDate: _internal?.currentDate || (() => new Date()),
    saveQueueManager: _internal?.saveQueueManager,
    memoryConfig: _internal?.memoryConfig,
    threadId: _internal?.threadId,
    resourceId: _internal?.resourceId,
    memory: _internal?.memory,
    fixedMemory: _internal?.fixedMemory,
    threadExists: _internal?.threadExists,
    transportRef: _internal?.transportRef ?? {},
    backgroundTaskManager: _internal?.backgroundTaskManager,
    agentBackgroundConfig: _internal?.agentBackgroundConfig,
    backgroundTaskManagerConfig: _internal?.backgroundTaskManagerConfig,
    skipBgTaskWait: _internal?.skipBgTaskWait,
    drainPendingSignals: _internal?.drainPendingSignals,
    subscribePendingSignals: _internal?.subscribePendingSignals,
    initialSignalEchoes: _internal?.initialSignalEchoes ? [..._internal.initialSignalEchoes] : undefined,
    // Forward the tool payload transform policy. Every other consumed field is
    // rebuilt here and this bag is what hydrates the run scope, so omitting it
    // silently drops the policy for the whole run (the scope slot stays unset
    // and `readScoped` falls back to this same bag). See `hydrate-run-scope.ts`.
    toolPayloadTransform: _internal?.toolPayloadTransform,
    toolSchemaCompat: _internal?.toolSchemaCompat,
  };

  let startTimestamp = internalToUse.now?.();

  let currentResponseMessageId = rest.experimental_generateMessageId?.() || internalToUse.generateId?.();
  const rotateResponseMessageId = (sealMessageId?: string) => {
    currentResponseMessageId = messageList.rotateResponseMessageId(sealMessageId ?? currentResponseMessageId);
    return currentResponseMessageId;
  };

  let modelOutput: MastraModelOutput<OUTPUT> | undefined;
  const serializeStreamState = (pendingSuspension?: { usage?: LanguageModelUsage }) => {
    const state = modelOutput?.serializeState(pendingSuspension);
    const processorState = readCarriedProcessorState({ processorStates });
    return (
      state && {
        ...state,
        initialUntaggedSystemMessages: streamState.initialUntaggedSystemMessages,
        ...(processorState ? { processorState } : {}),
      }
    );
  };
  const deserializeStreamState = (state: any) => {
    modelOutput?.deserializeState(state);
  };
  const initialStreamState = findSuspendedStreamState(resumeContext?.snapshot)?.streamState;
  const streamState: LoopRun<Tools, OUTPUT>['streamState'] = {
    serialize: serializeStreamState,
    deserialize: deserializeStreamState,
    initialUntaggedSystemMessages:
      initialStreamState?.initialUntaggedSystemMessages as LoopRun['streamState']['initialUntaggedSystemMessages'],
  };

  // Use the passed-in processorStates map if available, otherwise create a new one.
  // This map persists across loop iterations and is shared by all processor methods.
  const processorStates = rest.processorStates ?? new Map<string, ProcessorState>();
  // A resumed run's processors get back the durableState they had when the run suspended.
  applyCarriedProcessorState(
    { processorStates },
    initialStreamState?.processorState as CarriedProcessorState | undefined,
  );

  const tracingScope = rest.tracingScope ?? createRunScope();

  const workflowLoopProps: LoopRun<Tools, OUTPUT> = {
    resumeContext,
    models,
    runId: runIdToUse,
    logger: loggerToUse,
    startTimestamp: startTimestamp!,
    messageList,
    includeRawChunks: !!includeRawChunks,
    _internal: internalToUse,
    tools,
    modelSettings,
    outputProcessors,
    messageId: currentResponseMessageId!,
    rotateResponseMessageId,
    agentId,
    requireToolApproval,
    returnScorerData,
    toolCallConcurrency,
    streamState,
    processorStates,
    ...rest,
    tracingScope,
  };

  let finalizeRun: (() => Promise<void>) | undefined;
  const baseStream = workflowLoopStream(workflowLoopProps, {
    register: cleanup => {
      finalizeRun = cleanup;
    },
  });

  // Trackers without recordChunk trace chunks as the consumer reads them.
  const stream = rest.modelSpanTracker?.recordChunk
    ? baseStream
    : (rest.modelSpanTracker?.wrapStream(baseStream) ?? baseStream);

  // Build observability context from modelSpanTracker if tracing context is available
  const observabilityContext = createObservabilityContext(rest.modelSpanTracker?.getTracingContext());

  // Readers following the run on its topic see it end only once this output has finished,
  // after the agent's final memory save.
  const streamPublisher = rest.streamPublisher;
  streamPublisher?.holdFinish();
  modelOutput = new MastraModelOutput({
    model: {
      modelId: firstModel.model.modelId,
      provider: firstModel.model.provider,
      version: firstModel.model.specificationVersion,
    },
    stream,
    messageList,
    messageId: currentResponseMessageId!,
    options: {
      runId: runIdToUse,
      logger: loggerToUse,
      toolCallStreaming: rest.toolCallStreaming,
      onFinish: rest.options?.onFinish,
      onStepFinish: rest.options?.onStepFinish,
      beforeDeadlineSave: rest.options?.beforeDeadlineSave,
      onDeadlineTripwire: rest.options?.onDeadlineTripwire,
      whileSavingReply: rest.options?.whileSavingReply,
      includeRawChunks: !!includeRawChunks,
      structuredOutput: rest.structuredOutput,
      outputProcessors,
      returnScorerData,
      loadStoredMessages: returnScorerData ? createStoredMessageLoader(_internal?.memory) : undefined,
      ...observabilityContext,
      requestContext: rest.requestContext,
      processorStates,
      agent: rest.agent,
      transportRef: internalToUse.transportRef,
      experimentalTransform,
      hideSignals,
    },
    initialState: initialStreamState,
    onTracingTripwire: rest.onTracingTripwire,
    onFinishComplete: async () => {
      await finalizeRun?.();
    },
    onFinishSettled: error => streamPublisher?.releaseFinish(error),
  });

  return createDestructurableOutput(modelOutput);
}

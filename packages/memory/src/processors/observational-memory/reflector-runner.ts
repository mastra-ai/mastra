import { Agent } from '@mastra/core/agent';
import type { AgentMemoryOption, MessageList, ModelWithRetries } from '@mastra/core/agent';
import type { WidenedMastraModelConfig, WidenModelId } from '@mastra/core/llm';
import type { Mastra } from '@mastra/core/mastra';
import { getThreadOMMetadata } from '@mastra/core/memory';
import type { MastraMemory } from '@mastra/core/memory';
import type { ObservabilityContext } from '@mastra/core/observability';
import type { ProcessorContext, ProcessorStreamWriter } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { MemoryStorage, ObservationalMemoryRecord } from '@mastra/core/storage';
import type { ProviderMetadata } from '@mastra/core/stream';

import type { Memory } from '../../index';
import { getMarkerActivationTTL, resolveActivationTTL } from './activation-ttl';
import { publishBufferedReflectionValues, stageBufferedReflectionValues } from './buffered-reflection-values';
import { BufferingCoordinator } from './buffering-coordinator';
import type { ReflectionBufferOwner } from './buffering-coordinator';
import { runOMCommit } from './commit-queue';
import { omDebug, omError } from './debug';
import { isOmModelExecutionError, OmModelExecutionError, recordModelFailure, rethrowModelTimeout } from './error';
import {
  applyExtractorHooks,
  applyReflectionValuesToThreadMetadata,
  getBuiltInExtractedValues,
  getPriorExtractedValues,
  mergeExtractedValues,
  mergeExtractionFailures,
} from './extracted-values';
import { extractStructuredValues } from './extraction-runner';
import type { Extractor } from './extractor';
import { resolveExtractors } from './extractor';
import { geminiThinkingDefaultsProcessors } from './gemini-thinking-defaults';
import { withOmInternalThreadId } from './internal-request-context';
import {
  createActivationMarker,
  createBufferingEndMarker,
  createBufferingFailedMarker,
  createBufferingStartMarker,
  createObservationEndMarker,
  createObservationFailedMarker,
  createObservationStartMarker,
} from './markers';
import { getObservableMessages, withDurableObservationCursor } from './message-utils';
import type { ModelByInputTokens } from './model-by-input-tokens';
import { didProviderChange } from './model-context';
import { alignLineCutToObservationGroups } from './observation-groups';
import { describeDegenerateOutput } from './observer-agent';
import { registerOp, unregisterOp, isOpActiveInProcess } from './operation-registry';
import {
  buildReflectorSystemPrompt,
  buildReflectorPrompt,
  MAX_COMPRESSION_LEVEL,
  parseReflectorOutput,
  validateCompression,
} from './reflector-agent';
import type { CompressionLevel } from './reflector-agent';
import { assertCompleteModelResponse, RETRY_CONFIG, withRetry } from './retry';
import { createTemporaryOmMemoryContext } from './temporary-memory';
import { getMaxThreshold } from './thresholds';
import type { TokenCounter } from './token-counter';
import { withOmTracingSpan } from './tracing';
import { applyTextTransform } from './transform-hooks';
import type {
  ObservationDebugEvent,
  ObservationMarkerConfig,
  ObservationModelContext,
  ObserveHookUsage,
  ObserveHooks,
  ObserveTransformHooks,
  ObserveTrigger,
  ResolvedObservationConfig,
  ResolvedReflectionConfig,
  ThresholdRange,
} from './types';
import { waitWithAbort } from './wait-with-abort';

async function getThreadExtractedValues(
  storage: MemoryStorage,
  extractors: readonly Extractor<any>[],
  threadId?: string | null,
): Promise<Record<string, unknown> | undefined> {
  if (!threadId) {
    return undefined;
  }

  const thread = await storage.getThreadById({ threadId });
  return getPriorExtractedValues(getThreadOMMetadata(thread?.metadata), extractors);
}

async function persistThreadExtractedValues(
  storage: MemoryStorage,
  extractors: readonly Extractor<any>[],
  threadId: string | undefined,
  values: Record<string, unknown> | undefined,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (!threadId || !values) {
    return;
  }

  // The abort is checked once the thread is read, and thrown outside the callback: pg wraps
  // what the callback throws in a MastraError.
  await storage.updateThreadMetadata({
    id: threadId,
    update: thread =>
      abortSignal?.aborted ? undefined : applyReflectionValuesToThreadMetadata(thread.metadata, extractors, values),
  });
  abortSignal?.throwIfAborted();
}

function formatModelContext(provider?: string, modelId?: string): string | undefined {
  if (provider && modelId) {
    return `${provider}/${modelId}`;
  }

  return modelId;
}

function getCurrentModel(model?: ObservationModelContext): string | undefined {
  return formatModelContext(model?.provider, model?.modelId);
}

function getLastModelFromMessageList(messageList?: MessageList): string | undefined {
  const messages = messageList ? getObservableMessages(messageList) : undefined;
  if (!messages) return undefined;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== 'assistant' || !message.content || typeof message.content === 'string') {
      continue;
    }

    for (let j = message.content.parts.length - 1; j >= 0; j--) {
      const part = message.content.parts[j];
      if (part?.type === 'step-start' && typeof part.model === 'string' && part.model.length > 0) {
        return part.model;
      }
    }

    const metadata = message.content.metadata as { provider?: string; modelId?: string } | undefined;
    const model = formatModelContext(metadata?.provider, metadata?.modelId);
    if (model) {
      return model;
    }
  }

  return undefined;
}

type ConcreteReflectionModel = Exclude<ResolvedReflectionConfig['model'], ModelByInputTokens | 'auto'>;

type ReflectionModelResolver = (
  inputTokens: number,
  options?: {
    requestContext?: RequestContext;
    mainAgent?: ProcessorContext['agent'];
    currentModel?: ObservationModelContext;
  },
) => Promise<{
  model: ConcreteReflectionModel;
  selectedThreshold?: number;
  routingStrategy?: 'model-by-input-tokens';
  routingThresholds?: string;
}>;

async function withAbortCheck<T>(fn: () => Promise<T>, abortSignal?: AbortSignal): Promise<T> {
  if (abortSignal?.aborted) throw new Error('The operation was aborted.');
  const result = await fn();
  if (abortSignal?.aborted) throw new Error('The operation was aborted.');
  return result;
}

/**
 * Minimum size of combined (buffered reflection + unreflected tail) expressed
 * as a ratio of the regular threshold-activation target
 * (reflectThreshold × (1 − bufferActivation)). Early TTL / provider-change
 * triggers are suppressed if the post-activation size would fall below this
 * floor — keeps early activations close to the system's tuned post-activation
 * size while still letting them fire sooner than a threshold activation.
 */
const EARLY_ACTIVATION_SIZE_FLOOR_RATIO = 0.75;

/**
 * Result of an attempt to activate a buffered reflection. The caller uses
 * this to decide whether to fall through to sync reflection or background
 * buffering, without re-deriving state that `tryActivateBufferedReflection`
 * already evaluated.
 */
type TryActivateResult =
  | { status: 'activated' }
  | { status: 'not-applied' }
  | { status: 'no-buffer' }
  | { status: 'suppressed'; reason: 'composition' | 'size' };

/**
 * Outcome of the buffered-reflection activation commit.
 * - `not-applied`: this invocation created no generation. `headId` is the head it observed, which
 *   tells the caller whether the snapshot's generation is still current.
 * - `applied`: this invocation's swap created a new generation. `snapshotBufferActivated` says
 *   whether the adapter proved that generation holds exactly the snapshot's buffered reflection;
 *   it is false when another writer extended the buffer between the head check and the swap, or
 *   when the adapter cannot prove it did not (`bufferedReflectionVerified` missing).
 */
type BufferedReflectionCommit =
  | { kind: 'not-applied'; headId: string }
  | { kind: 'applied'; record: ObservationalMemoryRecord; snapshotBufferActivated: boolean };

/** A reflection commit that created nothing because the reflected record is no longer the head. */
class ReflectionNotAppliedError extends Error {
  constructor(recordId: string, headId: string) {
    super(`Reflection not applied: record ${recordId} is no longer the current generation (head is ${headId})`);
    this.name = 'ReflectionNotAppliedError';
  }
}

/**
 * Whether a reflection commit created the generation the caller asked for. Storage creates
 * nothing (and returns the current head or the stored record) when the reflected record was
 * already retired or its observations were rewritten since the reflection read them.
 *
 * Adapters that predate `newRecordId` ignore it and do not report `supersededBy`; for those a
 * returned record other than the reflected one means a new generation was created.
 */
export function isReflectionApplied(
  returned: ObservationalMemoryRecord,
  newRecordId: string,
  reflectedRecordId: string,
): boolean {
  if (returned.id === newRecordId) return true;
  return returned.supersededBy === undefined && returned.id !== reflectedRecordId;
}

/**
 * The active observations a buffered-reflection swap writes: the buffered reflection replaces the
 * first `reflectedLineCount` lines, and the trimmed remainder follows after a blank line. Mirrors
 * `swapBufferedReflectionToActive` in the storage adapters.
 */
function bufferedActivationText({
  bufferedReflection,
  observations,
  reflectedLineCount,
}: {
  bufferedReflection: string;
  observations: string;
  reflectedLineCount: number;
}): string {
  const unreflected = observations.split('\n').slice(reflectedLineCount).join('\n').trim();
  return unreflected ? `${bufferedReflection}\n\n${unreflected}` : bufferedReflection;
}

/**
 * Runs the Reflector agent for compressing observations.
 * Handles synchronous reflection, async buffered reflection, and activation.
 */
export class ReflectorRunner {
  private readonly reflectionConfig: ResolvedReflectionConfig;
  private readonly observationConfig: ResolvedObservationConfig;
  private readonly tokenCounter: TokenCounter;
  private readonly resolveModel: ReflectionModelResolver;

  private readonly storage: MemoryStorage;
  private readonly scope: 'thread' | 'resource';
  private readonly buffering: BufferingCoordinator;
  private readonly emitDebugEvent: (event: ObservationDebugEvent) => void;
  private readonly persistMarkerToStorage: (
    marker: { type: string; data: unknown },
    threadId: string,
    resourceId?: string,
    abortSignal?: AbortSignal,
  ) => Promise<void>;
  private readonly persistMarkerToMessage: (
    marker: { type: string; data: unknown },
    messageList: MessageList | undefined,
    threadId: string,
    resourceId?: string,
    abortSignal?: AbortSignal,
  ) => Promise<boolean>;
  private readonly getCompressionStartLevel: (requestContext?: RequestContext) => Promise<CompressionLevel>;
  private readonly memory?: Memory;
  private readonly hooks?: ObserveTransformHooks;
  private mastra?: Mastra;

  /**
   * Per-lock-key observation-token count of the last unproductive synchronous
   * reflection (failed, or committed while still over the reflection
   * threshold). `call()` already runs the full bounded compression ladder for
   * a given input, so re-running it against unchanged observations cannot
   * succeed — threshold-triggered sync reflection is skipped while the count
   * is unchanged and retried as soon as the input differs.
   * Keyed by lock key (thread/resource), which is stable across generations —
   * record ids change every time a generation is created.
   *
   * Lifecycle: an entry is deleted when a sync reflection finishes under
   * threshold and replaced on each unproductive attempt. Entries are one
   * number per active thread/resource key and live for the runner's lifetime.
   */
  private readonly syncReflectionSuppression = new Map<string, number>();

  private readonly trackBackgroundWork?: (work: Promise<unknown>, lockKey: string) => void;

  constructor(opts: {
    reflectionConfig: ResolvedReflectionConfig;
    observationConfig: ResolvedObservationConfig;
    tokenCounter: TokenCounter;
    storage: MemoryStorage;
    scope: 'thread' | 'resource';
    buffering: BufferingCoordinator;
    emitDebugEvent: (event: ObservationDebugEvent) => void;
    persistMarkerToStorage: (
      marker: { type: string; data: unknown },
      threadId: string,
      resourceId?: string,
      abortSignal?: AbortSignal,
    ) => Promise<void>;
    persistMarkerToMessage: (
      marker: { type: string; data: unknown },
      messageList: MessageList | undefined,
      threadId: string,
      resourceId?: string,
      abortSignal?: AbortSignal,
    ) => Promise<boolean>;
    getCompressionStartLevel: (requestContext?: RequestContext) => Promise<CompressionLevel>;
    resolveModel: ReflectionModelResolver;
    mastra?: Mastra;
    memory?: Memory;
    hooks?: ObserveTransformHooks;
    /** Registers background work so `settled()` can join it. */
    trackBackgroundWork?: (work: Promise<unknown>, lockKey: string) => void;
  }) {
    this.reflectionConfig = opts.reflectionConfig;
    this.observationConfig = opts.observationConfig;
    this.tokenCounter = opts.tokenCounter;
    this.resolveModel = opts.resolveModel;
    this.storage = opts.storage;
    this.scope = opts.scope;
    this.buffering = opts.buffering;
    this.emitDebugEvent = opts.emitDebugEvent;
    this.persistMarkerToStorage = opts.persistMarkerToStorage;
    this.persistMarkerToMessage = opts.persistMarkerToMessage;
    this.getCompressionStartLevel = opts.getCompressionStartLevel;
    this.mastra = opts.mastra;
    this.memory = opts.memory;
    this.hooks = opts.hooks;
    this.trackBackgroundWork = opts.trackBackgroundWork;
  }

  __registerMastra(mastra: Mastra): void {
    this.mastra = mastra;
  }

  private createAgent(
    model: ConcreteReflectionModel,
    memory?: MastraMemory,
    extractors = this.reflectionConfig.extractors,
  ): Agent {
    let agentModel: WidenModelId<ConcreteReflectionModel> = model;
    if (Array.isArray(agentModel)) {
      agentModel = agentModel.map(fallback => ({ ...fallback, maxRetries: 0 }));
    } else if (typeof agentModel === 'function') {
      const resolveDynamicModel = agentModel;
      agentModel = (async args => {
        const resolvedModel: WidenedMastraModelConfig | ModelWithRetries[] = await resolveDynamicModel(args);
        return Array.isArray(resolvedModel)
          ? resolvedModel.map(fallback => ({ ...fallback, maxRetries: 0 }))
          : resolvedModel;
      }) as typeof agentModel;
    }
    const agent = new Agent({
      id: 'observational-memory-reflector',
      name: 'Reflector',
      instructions: buildReflectorSystemPrompt(this.reflectionConfig.instruction, extractors),
      model: agentModel,
      inputProcessors: [
        ...geminiThinkingDefaultsProcessors(this.reflectionConfig.providerOptions, 'reflection'),
        ...(this.reflectionConfig.inputProcessors ?? []),
      ],
      maxRetries: 0,
      // withRetry owns retries and restarts each attempt from a clean prompt.
      // Processor retries would continue from the failed attempt instead.
      errorProcessorDefaults: false,
      ...(memory ? { memory } : {}),
      ...(this.mastra ? { mastra: this.mastra } : {}),
    });
    return agent;
  }

  private getObservationMarkerConfig(record?: ObservationalMemoryRecord): ObservationMarkerConfig {
    return {
      messageTokens: getMaxThreshold(this.observationConfig.messageTokens),
      observationTokens: getMaxThreshold(
        record ? this.getEffectiveReflectionTokens(record) : this.reflectionConfig.observationTokens,
      ),
      scope: this.scope,
      activateAfterIdle: getMarkerActivationTTL(this.reflectionConfig.activateAfterIdle),
    };
  }

  /**
   * Resolve the effective reflection observationTokens for a record.
   * Only explicit per-record overrides (stored under `_overrides`) win;
   * the initial config snapshot is ignored so instance-level changes
   * still take effect for existing records.
   */
  private getEffectiveReflectionTokens(record: ObservationalMemoryRecord): number | ThresholdRange {
    const overrides = (
      record.config as { _overrides?: { reflection?: { observationTokens?: number | ThresholdRange } } }
    )?._overrides;
    const recordTokens = overrides?.reflection?.observationTokens;
    if (recordTokens) {
      return recordTokens;
    }
    return this.reflectionConfig.observationTokens;
  }

  /**
   * Call the Reflector agent with escalating compression levels.
   */
  async call(
    observations: string,
    manualPrompt?: string,
    streamContext?: {
      writer?: ProcessorStreamWriter;
      cycleId: string;
      startedAt: string;
      recordId: string;
      threadId: string;
      resourceId?: string;
    },
    observationTokensThreshold?: number,
    abortSignal?: AbortSignal,
    skipContinuationHints?: boolean,
    compressionStartLevel?: CompressionLevel,
    requestContext?: RequestContext,
    priorExtractedValues?: Record<string, unknown>,
    observabilityContext?: ObservabilityContext,
    model?: ConcreteReflectionModel,
    mainAgent?: ProcessorContext['agent'],
    sendSignal?: ProcessorContext['sendSignal'],
    currentModel?: ObservationModelContext,
  ): Promise<{
    observations: string;
    suggestedContinuation?: string;
    extractedValues?: Record<string, unknown>;
    extractionFailures?: Array<{ slug: string; error: string }>;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    providerMetadata?: ProviderMetadata;
  }> {
    const originalTokens = this.tokenCounter.countObservations(observations);
    const resolvedModel = model
      ? { model }
      : await this.resolveModel(originalTokens, { requestContext, mainAgent, currentModel });
    const activeExtractors = await resolveExtractors(
      (skipContinuationHints
        ? this.reflectionConfig.extractors?.filter(
            extractor => extractor.slug !== 'current-task' && extractor.slug !== 'suggested-response',
          )
        : this.reflectionConfig.extractors) ?? [],
      {
        source: 'reflector',
        threadId: streamContext?.threadId,
        resourceId: streamContext?.resourceId,
        mainAgent,
        memory: this.memory,
        requestContext,
      },
    );
    const structuredExtractors = activeExtractors.filter(extractor => extractor.mode === 'structured');
    const temporaryMemory =
      structuredExtractors.length > 0 ? await createTemporaryOmMemoryContext('structured-reflector') : undefined;
    const agent = temporaryMemory
      ? this.createAgent(resolvedModel.model, temporaryMemory.memory, activeExtractors)
      : this.createAgent(resolvedModel.model, undefined, activeExtractors);
    const internalRequestContext = withOmInternalThreadId(requestContext, agent.id);
    let attemptMemory: AgentMemoryOption | undefined;
    const targetThreshold = observationTokensThreshold ?? getMaxThreshold(this.reflectionConfig.observationTokens);

    let totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let finalProviderMetadata: ProviderMetadata | undefined;

    const startLevel: CompressionLevel = compressionStartLevel ?? 0;
    let currentLevel: CompressionLevel = startLevel;
    const maxLevel: CompressionLevel = Math.min(MAX_COMPRESSION_LEVEL, startLevel + 3) as CompressionLevel;
    let parsed: ReturnType<typeof parseReflectorOutput> = { observations: '', suggestedContinuation: undefined };
    let reflectedTokens = 0;
    let attemptNumber = 0;
    /** True when the latest attempt returned an empty block for non-empty input. */
    let emptyOutput = false;

    while (currentLevel <= maxLevel) {
      attemptNumber++;
      const isRetry = attemptNumber > 1;

      const prompt = buildReflectorPrompt(
        observations,
        manualPrompt,
        currentLevel,
        skipContinuationHints,
        activeExtractors,
        priorExtractedValues,
      );
      omDebug(
        `[OM:callReflector] ${isRetry ? `retry #${attemptNumber - 1}` : 'first attempt'}: level=${currentLevel}, originalTokens=${originalTokens}, targetThreshold=${targetThreshold}, promptLen=${prompt.length}, skipContinuationHints=${skipContinuationHints}`,
      );

      let chunkCount = 0;
      const result = await withRetry(
        (attemptSignal, onActivity) =>
          withOmTracingSpan({
            phase: 'reflector',
            model: resolvedModel.model,
            inputTokens: originalTokens,
            requestContext,
            observabilityContext,
            metadata: {
              omCompressionLevel: currentLevel,
              omCompressionAttempt: attemptNumber,
              omTargetThreshold: targetThreshold,
              omSkipContinuationHints: skipContinuationHints ?? false,
              ...(resolvedModel.selectedThreshold !== undefined
                ? { omSelectedThreshold: resolvedModel.selectedThreshold }
                : {}),
              ...(resolvedModel.routingStrategy ? { omRoutingStrategy: resolvedModel.routingStrategy } : {}),
              ...(resolvedModel.routingThresholds ? { omRoutingThresholds: resolvedModel.routingThresholds } : {}),
            },
            callback: childObservabilityContext =>
              withAbortCheck(async () => {
                // Reset chunk counter per attempt so retry-after-transient-error
                // doesn't get tagged with the previous attempt's chunk count.
                chunkCount = 0;
                attemptMemory = temporaryMemory?.newThread();
                const attempt = recordModelFailure();
                let replied = false;
                try {
                  const streamResult = await agent.stream(prompt, {
                    errorProcessors: attempt.errorProcessors,
                    maxProcessorRetries: 0,
                    // One prompt, one reply. Without this cap, a reply cut off with finishReason
                    // "other" or "unknown" makes the loop continue from the partial text, and
                    // assertCompleteModelResponse would only see the final step's "stop".
                    maxSteps: 1,
                    modelSettings: {
                      ...this.reflectionConfig.modelSettings,
                    },
                    providerOptions: this.reflectionConfig.providerOptions as any,
                    ...(attemptMemory ? { memory: attemptMemory } : {}),
                    abortSignal: attemptSignal,
                    ...(internalRequestContext ? { requestContext: internalRequestContext } : {}),
                    ...childObservabilityContext,
                    // Every chunk resets the idle timer; the debug hooks only run on the first attempt.
                    onChunk(chunk: any) {
                      onActivity();
                      if (attemptNumber !== 1) return;
                      chunkCount++;
                      if (chunkCount === 1 || chunkCount % 50 === 0) {
                        const preview =
                          chunk.type === 'text-delta'
                            ? ` text="${chunk.textDelta?.slice(0, 80)}..."`
                            : chunk.type === 'tool-call'
                              ? ` tool=${chunk.toolName}`
                              : '';
                        omDebug(`[OM:callReflector] chunk#${chunkCount}: type=${chunk.type}${preview}`);
                      }
                    },
                    ...(attemptNumber === 1
                      ? {
                          onFinish(event: any) {
                            omDebug(
                              `[OM:callReflector] onFinish: chunks=${chunkCount}, finishReason=${event.finishReason}, inputTokens=${event.usage?.inputTokens}, outputTokens=${event.usage?.outputTokens}, textLen=${event.text?.length}`,
                            );
                          },
                          onAbort(event: any) {
                            omDebug(
                              `[OM:callReflector] onAbort: chunks=${chunkCount}, reason=${event?.reason ?? 'unknown'}`,
                            );
                          },
                          onError({ error }: { error: unknown }) {
                            omError(`[OM:callReflector] onError after ${chunkCount} chunks`, error);
                          },
                        }
                      : {}),
                  });

                  const fullOutput = await streamResult.getFullOutput();
                  replied = true;
                  return assertCompleteModelResponse(fullOutput, 'OM reflector');
                } catch (error) {
                  if (abortSignal?.aborted || (!attempt.failed() && !replied)) throw error;
                  throw new OmModelExecutionError(
                    'reflector-model',
                    error,
                    childObservabilityContext.tracingContext?.currentSpan,
                  );
                }
              }, abortSignal),
          }),
        {
          label: 'reflector',
          abortSignal,
          idleTimeoutMs: RETRY_CONFIG.modelCallIdleTimeoutMs,
          maxRetries: this.reflectionConfig.maxRetries,
        },
      ).catch(error => rethrowModelTimeout(error, 'reflector-model', abortSignal));

      omDebug(
        `[OM:callReflector] attempt #${attemptNumber} returned: textLen=${result.text?.length}, textPreview="${result.text?.slice(0, 120)}...", inputTokens=${result.usage?.inputTokens ?? result.totalUsage?.inputTokens}, outputTokens=${result.usage?.outputTokens ?? result.totalUsage?.outputTokens}`,
      );

      const usage = result.totalUsage ?? result.usage;
      if (usage) {
        totalUsage.inputTokens += usage.inputTokens ?? 0;
        totalUsage.outputTokens += usage.outputTokens ?? 0;
        totalUsage.totalTokens += usage.totalTokens ?? 0;
      }
      finalProviderMetadata = result.providerMetadata ?? finalProviderMetadata;

      parsed = parseReflectorOutput(result.text, observations, activeExtractors);

      emptyOutput = !parsed.degenerate && observations.trim().length > 0 && parsed.observations.trim().length === 0;
      if (parsed.degenerate) {
        omDebug(
          `[OM:callReflector] attempt #${attemptNumber}: degenerate repetition detected, treating as compression failure. ${describeDegenerateOutput(result.text, 2000)}`,
        );
        reflectedTokens = originalTokens;
      } else if (emptyOutput) {
        // An empty block over non-empty input is never a valid compression —
        // treat it like degenerate output so the ladder escalates instead of
        // accepting 0 tokens as a successful result.
        omDebug(
          `[OM:callReflector] attempt #${attemptNumber}: empty observations block for non-empty input, treating as compression failure`,
        );
        reflectedTokens = originalTokens;
      } else {
        reflectedTokens = this.tokenCounter.countObservations(parsed.observations);
      }
      omDebug(
        `[OM:callReflector] attempt #${attemptNumber} parsed: reflectedTokens=${reflectedTokens}, targetThreshold=${targetThreshold}, compressionValid=${validateCompression(reflectedTokens, targetThreshold)}, parsedObsLen=${parsed.observations?.length}, degenerate=${parsed.degenerate ?? false}`,
      );

      if (
        !parsed.degenerate &&
        !emptyOutput &&
        (validateCompression(reflectedTokens, targetThreshold) || currentLevel >= maxLevel)
      ) {
        break;
      }

      if ((parsed.degenerate || emptyOutput) && currentLevel >= maxLevel) {
        omDebug(
          `[OM:callReflector] ${parsed.degenerate ? 'degenerate' : 'empty'} output persists at maxLevel=${maxLevel}, breaking`,
        );
        break;
      }

      // Emit failed marker and start marker for next retry
      if (streamContext?.writer) {
        const failedMarker = createObservationFailedMarker({
          cycleId: streamContext.cycleId,
          operationType: 'reflection',
          startedAt: streamContext.startedAt,
          tokensAttempted: originalTokens,
          error: `Did not compress below threshold (${originalTokens} → ${reflectedTokens}, target: ${targetThreshold}), retrying at level ${currentLevel + 1}`,
          retrying: true,
          recordId: streamContext.recordId,
          threadId: streamContext.threadId,
        });
        // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
        await streamContext.writer.custom({ ...failedMarker, transient: true }).catch(() => {});
        await this.persistMarkerToStorage(failedMarker, streamContext.threadId, streamContext.resourceId, abortSignal);

        const retryCycleId = crypto.randomUUID();
        streamContext.cycleId = retryCycleId;

        const startMarker = createObservationStartMarker({
          cycleId: retryCycleId,
          operationType: 'reflection',
          tokensToObserve: originalTokens,
          recordId: streamContext.recordId,
          threadId: streamContext.threadId,
          threadIds: [streamContext.threadId],
          config: this.getObservationMarkerConfig(),
        });
        streamContext.startedAt = startMarker.data.startedAt;
        // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
        await streamContext.writer.custom({ ...startMarker, transient: true }).catch(() => {});
        await this.persistMarkerToStorage(startMarker, streamContext.threadId, streamContext.resourceId, abortSignal);
      }

      currentLevel = Math.min(currentLevel + 1, maxLevel) as CompressionLevel;
    }

    // A reflection of non-empty observations must never come back empty: the
    // caller commits the result as the new activeObservations (sync path) or
    // as the bufferedReflection replacing the reflected slice (buffered path),
    // so returning '' here silently wipes memory. Empty output only happens
    // when every ladder attempt was degenerate (parseReflectorOutput discards
    // degenerate text) or the model returned nothing — both are failures.
    if (observations.trim().length > 0 && parsed.observations.trim().length === 0) {
      throw new OmModelExecutionError(
        'reflector-model',
        new Error(
          `Reflector produced empty output after ${attemptNumber} attempt(s)${parsed.degenerate ? ' (degenerate repetition)' : ''} — refusing to commit an empty reflection over ${originalTokens} observation tokens`,
        ),
      );
    }

    const structuredExtraction = await extractStructuredValues({
      agent,
      source: 'reflector',
      extractors: activeExtractors,
      memory: attemptMemory,
      priorExtractedValues,
      requestContext: internalRequestContext,
      observabilityContext,
      abortSignal,
    });
    const parsedExtractedValues = mergeExtractedValues(parsed.extractedValues, structuredExtraction.values);
    const parsedExtractionFailures = mergeExtractionFailures(parsed.extractionFailures, structuredExtraction.failures);
    const hookedValues = await applyExtractorHooks({
      source: 'reflector',
      extractors: activeExtractors,
      values: parsedExtractedValues,
      failures: parsedExtractionFailures,
      previousValues: priorExtractedValues,
      threadId: streamContext?.threadId ?? 'unknown',
      resourceId: streamContext?.resourceId,
      mainAgent,
      memory: this.memory,
      sendSignal,
      writer: streamContext?.writer,
      abortSignal,
      requestContext,
    });
    const extractedValues = hookedValues.values;
    const extractionFailures = hookedValues.failures;
    const builtIns = getBuiltInExtractedValues(extractedValues);

    return {
      observations: parsed.observations,
      suggestedContinuation: builtIns.suggestedContinuation ?? parsed.suggestedContinuation,
      extractedValues,
      extractionFailures,
      usage: totalUsage.totalTokens > 0 ? totalUsage : undefined,
      providerMetadata: finalProviderMetadata,
    };
  }

  /**
   * Start an async buffered reflection in the background.
   */
  private startAsyncBufferedReflection(
    record: ObservationalMemoryRecord,
    observationTokens: number,
    lockKey: string,
    writer?: ProcessorStreamWriter,
    requestContext?: RequestContext,
    observabilityContext?: ObservabilityContext,
    reflectionHooks?: Pick<ObserveHooks, 'onReflectionStart' | 'onReflectionEnd'>,
    priorExtractedValues?: Record<string, unknown>,
    mainAgent?: ProcessorContext['agent'],
    sendSignal?: ProcessorContext['sendSignal'],
    trigger?: ObserveTrigger,
    currentModel?: ObservationModelContext,
  ): void {
    const bufferKey = this.buffering.getReflectionBufferKey(lockKey);

    if (this.buffering.isAsyncBufferingInProgress(bufferKey)) {
      return;
    }

    const owner = BufferingCoordinator.startReflectionBuffer(bufferKey, observationTokens, record.id);

    registerOp(record.id, 'bufferingReflection');
    const flagSet = this.storage.setBufferingReflectionFlag(record.id, true).catch(err => {
      omError('[OM] Failed to set buffering reflection flag', err);
    });

    const run = async () => {
      await flagSet;
      let outcome:
        | {
            usage?: ObserveHookUsage;
            providerMetadata?: ProviderMetadata;
          }
        | undefined;
      let reflectionError: Error | undefined;
      try {
        await reflectionHooks?.onReflectionStart?.();
        outcome = await this.doAsyncBufferedReflection(
          record,
          bufferKey,
          owner,
          writer,
          requestContext,
          observabilityContext,
          priorExtractedValues,
          mainAgent,
          sendSignal,
          trigger,
          currentModel,
        );
      } catch (error) {
        reflectionError = error instanceof Error ? error : new Error(String(error));
        if (writer) {
          try {
            const failedMarker = createBufferingFailedMarker({
              cycleId: `reflect-buf-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
              operationType: 'reflection',
              startedAt: new Date().toISOString(),
              tokensAttempted: observationTokens,
              error,
              failurePolicy: this.reflectionConfig.failurePolicy,
              recordId: record.id,
              threadId: record.threadId ?? '',
            });
            // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
            void writer.custom({ ...failedMarker, transient: true }).catch(() => {});
            await this.persistMarkerToStorage(failedMarker, record.threadId ?? '', record.resourceId ?? undefined);
          } catch (markerError) {
            omError(
              '[OM] Failed to persist buffering-failed marker after async buffered reflection failure',
              markerError,
            );
          }
        }
        omError('[OM] Async buffered reflection failed', error);
        // Clear the boundary once this op finishes so a failed reflection doesn't
        // permanently block future async reflection attempts, without disturbing a newer op.
        owner.retired = true;
      } finally {
        try {
          await reflectionHooks?.onReflectionEnd?.({
            usage: outcome?.usage,
            error: reflectionError,
            ...(outcome?.providerMetadata ? { providerMetadata: outcome.providerMetadata } : {}),
          });
        } catch (hookError) {
          omError('[OM] onReflectionEnd hook failed after async buffered reflection', hookError);
        }

        // Retirement seen while this op ran (including while the hook was awaited) is completed
        // here. State of a newer op, e.g. one started after the memory was cleared, is kept.
        BufferingCoordinator.finishReflectionBuffer(bufferKey, owner);
        if (BufferingCoordinator.asyncBufferingOps.get(bufferKey) === asyncOp) {
          BufferingCoordinator.asyncBufferingOps.delete(bufferKey);
        }
        unregisterOp(record.id, 'bufferingReflection');
        await this.storage.setBufferingReflectionFlag(record.id, false).catch(err => {
          omError('[OM] Failed to clear buffering reflection flag', err);
        });
      }
    };
    const asyncOp = run();

    BufferingCoordinator.asyncBufferingOps.set(bufferKey, asyncOp);
    this.trackBackgroundWork?.(asyncOp, lockKey);
  }

  /**
   * Perform async buffered reflection — reflects observations and stores to bufferedReflection.
   * Does NOT create a new generation or update activeObservations.
   */
  private async doAsyncBufferedReflection(
    record: ObservationalMemoryRecord,
    bufferKey: string,
    owner: ReflectionBufferOwner,
    writer?: ProcessorStreamWriter,
    requestContext?: RequestContext,
    observabilityContext?: ObservabilityContext,
    priorExtractedValues?: Record<string, unknown>,
    mainAgent?: ProcessorContext['agent'],
    sendSignal?: ProcessorContext['sendSignal'],
    trigger?: ObserveTrigger,
    currentModel?: ObservationModelContext,
  ): Promise<
    | {
        usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
        providerMetadata?: ProviderMetadata;
      }
    | undefined
  > {
    const freshRecord = await this.storage.getObservationalMemory(record.threadId, record.resourceId);
    // This process cleared the memory (`clear()` drops the owner) while the op waited, e.g. in
    // `onReflectionStart`. Whatever is stored now belongs to the recreated memory, so this op must
    // not rebase onto it, take over its cycle id, or run the reflector for it.
    if (BufferingCoordinator.reflectionBufferOwners.get(bufferKey) !== owner) {
      omDebug(`[OM:reflect] doAsyncBufferedReflection: ${bufferKey} was cleared while the op waited; stopping`);
      return undefined;
    }
    const currentRecord = freshRecord ?? record;
    if (freshRecord?.bufferedReflection) {
      omDebug(
        `[OM:reflect] doAsyncBufferedReflection: live head ${freshRecord.id} already has a buffered reflection; skipping duplicate run`,
      );
      owner.retired = true;
      return undefined;
    }
    const observationTokens = currentRecord.observationTokenCount ?? 0;
    const reflectThreshold = getMaxThreshold(this.getEffectiveReflectionTokens(currentRecord));
    const bufferActivation = this.reflectionConfig.bufferActivation ?? 0.5;
    const startedAt = new Date().toISOString();
    const cycleId = `reflect-buf-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

    // The buffer is written for the generation read here, which may be newer than `record`.
    // Any retirement recorded against the superseded `record.id` does not apply to the
    // generation this operation is now buffering for.
    if (owner.recordId !== currentRecord.id) {
      owner.recordId = currentRecord.id;
      owner.retired = false;
    }
    BufferingCoordinator.reflectionBufferCycleIds.set(bufferKey, cycleId);

    const fullObservations = currentRecord.activeObservations ?? '';
    const allLines = fullObservations.split('\n');
    const totalLines = allLines.length;

    const avgTokensPerLine = totalLines > 0 ? observationTokens / totalLines : 0;
    const activationPointTokens = reflectThreshold * bufferActivation;
    // Activation keeps the lines after this cut verbatim, so a cut inside an <observation-group>
    // would leave its bullets and closing tag without an opening tag (#28445).
    const linesToReflect = alignLineCutToObservationGroups(
      allLines,
      avgTokensPerLine > 0 ? Math.min(Math.floor(activationPointTokens / avgTokensPerLine), totalLines) : totalLines,
    );

    const hookContext = {
      threadId: currentRecord.threadId ?? undefined,
      resourceId: currentRecord.resourceId ?? undefined,
      trigger,
    };
    // Only the text handed to the reflector is transformed; line-count
    // bookkeeping stays based on the untransformed slice.
    const activeObservations = await applyTextTransform(
      this.hooks,
      'beforeReflection',
      allLines.slice(0, linesToReflect).join('\n'),
      hookContext,
    );
    const reflectedObservationLineCount = linesToReflect;
    const sliceTokenEstimate = Math.round(avgTokensPerLine * linesToReflect);
    const compressionTarget = Math.round(sliceTokenEstimate * 0.75);

    omDebug(
      `[OM:reflect] doAsyncBufferedReflection: slicing observations for reflection — totalLines=${totalLines}, avgTokPerLine=${avgTokensPerLine.toFixed(1)}, activationPointTokens=${activationPointTokens}, linesToReflect=${linesToReflect}/${totalLines}, sliceTokenEstimate=${sliceTokenEstimate}, compressionTarget=${compressionTarget}`,
    );

    omDebug(
      `[OM:reflect] doAsyncBufferedReflection: starting reflector call, recordId=${currentRecord.id}, observationTokens=${sliceTokenEstimate}, compressionTarget=${compressionTarget} (inputTokens), activeObsLength=${activeObservations.length}, reflectedLineCount=${reflectedObservationLineCount}`,
    );

    if (writer) {
      const startMarker = createBufferingStartMarker({
        cycleId,
        operationType: 'reflection',
        tokensToBuffer: sliceTokenEstimate,
        recordId: record.id,
        threadId: record.threadId ?? '',
        threadIds: record.threadId ? [record.threadId] : [],
        config: this.getObservationMarkerConfig(currentRecord),
      });
      // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
      void writer.custom({ ...startMarker, transient: true }).catch(() => {});
      await this.persistMarkerToStorage(
        startMarker,
        currentRecord.threadId ?? '',
        currentRecord.resourceId ?? undefined,
      );
    }

    const compressionStartLevel = await this.getCompressionStartLevel(requestContext);
    const reflectResult = await this.call(
      activeObservations,
      undefined,
      undefined,
      compressionTarget,
      undefined,
      true,
      compressionStartLevel,
      requestContext,
      priorExtractedValues,
      observabilityContext,
      undefined,
      mainAgent,
      sendSignal,
      currentModel,
    );
    reflectResult.observations = await applyTextTransform(
      this.hooks,
      'afterReflection',
      reflectResult.observations,
      hookContext,
    );
    if (!reflectResult.observations.trim()) {
      // An empty buffer could never activate, and keeping this op's boundary would stop the
      // next turn from buffering again until `blockAfter` forces a synchronous reflection.
      // Retiring releases only this op's boundary when it finishes.
      omDebug(
        `[OM:reflect] doAsyncBufferedReflection: reflection for ${currentRecord.id} is empty after afterReflection; discarding it`,
      );
      owner.retired = true;
      return { usage: reflectResult.usage, providerMetadata: reflectResult.providerMetadata };
    }

    const reflectionTokenCount = this.tokenCounter.countObservations(reflectResult.observations);
    omDebug(
      `[OM:reflect] doAsyncBufferedReflection: reflector returned ${reflectionTokenCount} tokens (${reflectResult.observations?.length} chars), saving to recordId=${currentRecord.id}`,
    );

    // `reflectedObservationLineCount` counts lines of this record's text, so the buffered
    // reflection is only valid on this record. If a reflection retired it meanwhile, discard.
    const saved = await runOMCommit(
      this.buffering.getLockKey(currentRecord.threadId, currentRecord.resourceId),
      async () => {
        const head = await this.storage.getObservationalMemory(currentRecord.threadId, currentRecord.resourceId);
        // A local `clear()` while the model ran drops the owner; the buffer must not be saved
        // even if the stored head happens to have the same id.
        if (head?.id !== currentRecord.id || BufferingCoordinator.reflectionBufferOwners.get(bufferKey) !== owner) {
          return false;
        }
        await this.storage.updateBufferedReflection({
          id: currentRecord.id,
          reflection: reflectResult.observations,
          tokenCount: reflectionTokenCount,
          inputTokenCount: sliceTokenEstimate,
          reflectedObservationLineCount,
        });
        // Only associate this result with the exact persisted buffer. A different
        // buffer may have been written by another process while the model ran.
        const buffered = await this.storage.getObservationalMemory(currentRecord.threadId, currentRecord.resourceId);
        if (buffered?.id === currentRecord.id && buffered.bufferedReflection === reflectResult.observations) {
          await stageBufferedReflectionValues(this.storage, buffered, reflectResult.extractedValues);
        }
        return true;
      },
    );
    if (!saved) {
      omDebug(
        `[OM:reflect] doAsyncBufferedReflection: record ${currentRecord.id} is no longer the head; discarding the buffered reflection`,
      );
      // Its boundary and cycle are dropped when this op finishes.
      owner.retired = true;
      return { usage: reflectResult.usage, providerMetadata: reflectResult.providerMetadata };
    }
    omDebug(
      `[OM:reflect] doAsyncBufferedReflection: bufferedReflection saved with lineCount=${reflectedObservationLineCount}`,
    );

    if (writer) {
      const endMarker = createBufferingEndMarker({
        cycleId,
        operationType: 'reflection',
        startedAt,
        tokensBuffered: sliceTokenEstimate,
        bufferedTokens: reflectionTokenCount,
        recordId: currentRecord.id,
        threadId: currentRecord.threadId ?? '',
        observations: reflectResult.observations,
        extractedValues: reflectResult.extractedValues,
        extractionFailures: reflectResult.extractionFailures,
      });
      // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
      void writer.custom({ ...endMarker, transient: true }).catch(() => {});
      await this.persistMarkerToStorage(endMarker, currentRecord.threadId ?? '', currentRecord.resourceId ?? undefined);
    }

    return { usage: reflectResult.usage, providerMetadata: reflectResult.providerMetadata };
  }

  /**
   * Decide what a buffered-reflection swap did. Built-in adapters only swap the buffer and line
   * count in the snapshot, return the stored record (no new generation) when another writer
   * extended them after the head check, and mark a generation they created after that check with
   * `bufferedReflectionVerified`. Adapters without that check build the new generation from
   * whatever is stored. Either way the swap must also produce what the snapshot's buffer and line
   * count give from the text the swap retired (retired records are never written again, so that
   * text is exactly what the swap read).
   *
   * Staged values are published only with the adapter's proof. Without it an extension that
   * repeats the unreflected tail produces the same text as the snapshot's buffer, so the values
   * fail closed: the activation still applies, but the staged values stay unpublished.
   */
  private async classifyBufferedReflectionSwap({
    result,
    newRecordId,
    snapshot,
    bufferedReflection,
    reflectedLineCount,
  }: {
    result: ObservationalMemoryRecord;
    newRecordId: string;
    snapshot: ObservationalMemoryRecord;
    bufferedReflection: string;
    reflectedLineCount: number;
  }): Promise<BufferedReflectionCommit> {
    // The stored observations were rewritten since the snapshot, so nothing was created.
    if (result.id === snapshot.id) return { kind: 'not-applied', headId: result.id };
    const createdByThisSwap = result.id === newRecordId;
    // Adapters that honour `newRecordId` report `supersededBy`; another id means another writer.
    if (!createdByThisSwap && result.supersededBy !== undefined) return { kind: 'not-applied', headId: result.id };

    // Read before awaiting: adapters that hand out their stored record would show writes made
    // after the swap (an observation appended to the new generation) by the time history returns.
    const swapActiveObservations = result.activeObservations;
    const bufferedReflectionVerified = result.bufferedReflectionVerified === true;
    let matchesSnapshotBuffer = false;
    try {
      const history = await this.storage.getObservationalMemoryHistory(snapshot.threadId, snapshot.resourceId, 5, {
        recordId: snapshot.id,
      });
      const retired = history.find(candidate => candidate.id === snapshot.id);
      matchesSnapshotBuffer =
        retired !== undefined &&
        swapActiveObservations ===
          bufferedActivationText({ bufferedReflection, observations: retired.activeObservations, reflectedLineCount });
    } catch (error) {
      omError('[OM] Failed to read the generation retired by buffered reflection activation', error);
    }
    const snapshotBufferActivated = matchesSnapshotBuffer && bufferedReflectionVerified;

    if (createdByThisSwap) return { kind: 'applied', record: result, snapshotBufferActivated };
    // Adapters that ignore `newRecordId` return the successor both when this swap created it and
    // when another writer retired the snapshot first. Only a successor holding exactly this
    // snapshot's activation is treated as this invocation's.
    return matchesSnapshotBuffer
      ? { kind: 'applied', record: result, snapshotBufferActivated }
      : { kind: 'not-applied', headId: result.id };
  }

  /**
   * Try to activate buffered reflection when threshold is reached.
   * Returns a discriminated result so the caller can distinguish between
   * "activated", "no buffer present", and "suppressed by overshoot guard"
   * without re-deriving that state.
   */
  private async tryActivateBufferedReflection(
    record: ObservationalMemoryRecord,
    lockKey: string,
    writer?: ProcessorStreamWriter,
    messageList?: MessageList,
    activationMetadata?: {
      triggeredBy: 'threshold' | 'ttl' | 'provider_change';
      lastActivityAt?: number;
      activateAfterIdle?: number;
      ttlExpiredMs?: number;
      previousModel?: string;
      currentModel?: string;
    },
    abortSignal?: AbortSignal,
  ): Promise<TryActivateResult> {
    const bufferKey = this.buffering.getReflectionBufferKey(lockKey);

    const asyncOp = BufferingCoordinator.asyncBufferingOps.get(bufferKey);
    if (asyncOp) {
      // TTL and provider-change triggers should not block on in-progress
      // reflection buffering. The async op will finish in the background
      // and the buffered result will be available for activation on the next turn.
      if (activationMetadata?.triggeredBy === 'ttl' || activationMetadata?.triggeredBy === 'provider_change') {
        omDebug(
          `[OM:reflect] tryActivateBufferedReflection: async op in progress, not blocking for ${activationMetadata.triggeredBy} trigger`,
        );
      } else {
        omDebug(`[OM:reflect] tryActivateBufferedReflection: waiting for in-progress op...`);
        try {
          await waitWithAbort(
            Promise.race([asyncOp, new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout')), 5_000))]),
            abortSignal,
          );
        } catch {
          abortSignal?.throwIfAborted();
          // Timeout or error - proceed with what we have
        }
      }
    }

    const storedRecord = await this.storage.getObservationalMemory(record.threadId, record.resourceId);
    // Some adapters return live references which the swap clears in place.
    const freshRecord = storedRecord ? { ...storedRecord } : undefined;

    omDebug(
      `[OM:reflect] tryActivateBufferedReflection: recordId=${record.id}, hasBufferedReflection=${!!freshRecord?.bufferedReflection}, bufferedReflectionLen=${freshRecord?.bufferedReflection?.length ?? 0}`,
    );
    omDebug(
      `[OM:reflect] tryActivateBufferedReflection: freshRecord.id=${freshRecord?.id}, freshBufferedReflection=${freshRecord?.bufferedReflection ? 'present (' + freshRecord.bufferedReflection.length + ' chars)' : 'empty'}, freshObsTokens=${freshRecord?.observationTokenCount}`,
    );

    if (freshRecord) {
      await BufferingCoordinator.reconcileReflectionBufferHead(bufferKey, freshRecord.id, () =>
        this.storage.getObservationalMemory(record.threadId, record.resourceId),
      );
    }

    if (!freshRecord?.bufferedReflection) {
      omDebug(`[OM:reflect] tryActivateBufferedReflection: no buffered reflection after re-fetch`);
      return { status: 'no-buffer' };
    }

    const beforeTokens = freshRecord.observationTokenCount ?? 0;

    const reflectedLineCount = freshRecord.reflectedObservationLineCount ?? 0;
    const currentObservations = freshRecord.activeObservations ?? '';
    const allLines = currentObservations.split('\n');
    const unreflectedLines = allLines.slice(reflectedLineCount);
    const unreflectedContent = unreflectedLines.join('\n').trim();
    const bufferedReflection = freshRecord.bufferedReflection;
    const combinedObservations = bufferedActivationText({
      bufferedReflection,
      observations: currentObservations,
      reflectedLineCount,
    });
    const combinedTokenCount = this.tokenCounter.countObservations(combinedObservations);

    // Early-trigger overshoot guard:
    // TTL and provider-change triggers can fire immediately after a buffered reflection
    // is written — before observations have grown enough to produce a healthy
    // activation outcome. Two checks guard against this:
    //
    // 1. Composition floor (≥ 50/50 mix): unreflected tail must be at least as
    //    large as the buffered reflection. Prevents post-activation active
    //    observations from collapsing to ~just the buffered reflection.
    //
    // 2. Size floor (≥ 75% of regular activation target): combined
    //    reflection + tail must be at least 75% of what a normal threshold
    //    activation would leave. Regular activation target ≈ reflectThreshold
    //    × (1 − bufferActivation) (the raw tail remaining when a threshold
    //    activation fires). 75% keeps early fires close to the system's tuned
    //    post-activation size while still allowing them to happen sooner than
    //    normal. Prevents cliff cases like 17k → 4k active observations.
    //
    // If either check fails, keep the buffer in place for the eventual
    // threshold activation.
    if (activationMetadata?.triggeredBy === 'ttl' || activationMetadata?.triggeredBy === 'provider_change') {
      const unreflectedTailTokens = unreflectedContent ? this.tokenCounter.countObservations(unreflectedContent) : 0;
      const bufferedReflectionTokens = freshRecord.bufferedReflectionTokens ?? 0;
      if (unreflectedTailTokens < bufferedReflectionTokens) {
        omDebug(
          `[OM:reflect] tryActivateBufferedReflection: suppressing early ${activationMetadata.triggeredBy} activation — unreflectedTailTokens=${unreflectedTailTokens} < bufferedReflectionTokens=${bufferedReflectionTokens}; keeping buffer for threshold activation`,
        );
        return { status: 'suppressed', reason: 'composition' };
      }

      // bufferActivation is guaranteed defined here: reaching this function
      // requires isAsyncReflectionEnabled(), which in turn requires a
      // defined, positive bufferActivation. Dropping the ?? fallback keeps
      // that invariant visible in the types.
      const bufferActivation = this.reflectionConfig.bufferActivation!;
      const reflectThreshold = getMaxThreshold(this.getEffectiveReflectionTokens(freshRecord));
      const regularActivationTarget = reflectThreshold * (1 - bufferActivation);
      const minCombinedTokens = Math.round(regularActivationTarget * EARLY_ACTIVATION_SIZE_FLOOR_RATIO);
      if (combinedTokenCount < minCombinedTokens) {
        omDebug(
          `[OM:reflect] tryActivateBufferedReflection: suppressing early ${activationMetadata.triggeredBy} activation — combinedTokenCount=${combinedTokenCount} < minCombinedTokens=${minCombinedTokens} (${EARLY_ACTIVATION_SIZE_FLOOR_RATIO * 100}% of regular activation target ${Math.round(regularActivationTarget)}, threshold=${reflectThreshold}, bufferActivation=${bufferActivation}); keeping buffer for threshold activation`,
        );
        return { status: 'suppressed', reason: 'size' };
      }
    }

    omDebug(
      `[OM:reflect] tryActivateBufferedReflection: activating, beforeTokens=${beforeTokens}, combinedTokenCount=${combinedTokenCount}, reflectedLineCount=${reflectedLineCount}, unreflectedLines=${unreflectedLines.length}`,
    );
    const newRecordId = crypto.randomUUID();
    const commit = await runOMCommit(
      lockKey,
      async (): Promise<BufferedReflectionCommit> => {
        abortSignal?.throwIfAborted();
        const head = await this.storage.getObservationalMemory(record.threadId, record.resourceId);
        if (
          head &&
          (head.id !== freshRecord.id ||
            head.bufferedReflection !== freshRecord.bufferedReflection ||
            head.reflectedObservationLineCount !== freshRecord.reflectedObservationLineCount)
        ) {
          // Another writer changed the head after the snapshot read. No swap runs, so the head
          // says nothing about this activation.
          return { kind: 'not-applied', headId: head.id };
        }
        const result = await this.storage.swapBufferedReflectionToActive({
          currentRecord: withDurableObservationCursor(freshRecord),
          tokenCount: combinedTokenCount,
          newRecordId,
        });
        const outcome = await this.classifyBufferedReflectionSwap({
          result,
          newRecordId,
          snapshot: freshRecord,
          bufferedReflection,
          reflectedLineCount,
        });
        if (outcome.kind === 'applied' && outcome.snapshotBufferActivated) {
          try {
            await publishBufferedReflectionValues(this.storage, this.reflectionConfig.extractors, freshRecord);
          } catch (error) {
            omError('[OM] Failed to publish buffered reflection values after activation', error);
          }
        }
        return outcome;
      },
      { priority: 'reflection', abortSignal },
    );
    if (commit.kind === 'not-applied') {
      // Nothing was created by this invocation; the next turn re-evaluates against the head.
      omDebug(
        `[OM:reflect] tryActivateBufferedReflection: buffered reflection on ${freshRecord.id} not applied (head is ${commit.headId})`,
      );
      if (commit.headId !== freshRecord.id) {
        // Another writer retired the snapshot's generation. Its buffering boundary and cycle
        // describe a buffer that can never activate, and would stop this process from buffering
        // for the current generation. Only this process's coordinator state is dropped (once the
        // op that set it finishes): the stored state belongs to the winning generation, and no
        // marker is emitted.
        BufferingCoordinator.retireReflectionBuffer(bufferKey, freshRecord.id);
      }
      return { status: 'not-applied' };
    }
    if (!commit.snapshotBufferActivated) {
      omDebug(
        `[OM:reflect] tryActivateBufferedReflection: ${commit.record.id} does not hold exactly the snapshot's buffered reflection (extended by another writer, or unverifiable); staged values stay unpublished`,
      );
    }
    const originalCycleId = BufferingCoordinator.consumeReflectionBuffer(bufferKey, freshRecord.id);

    const afterRecord = await this.storage.getObservationalMemory(record.threadId, record.resourceId);
    const afterTokens = afterRecord?.observationTokenCount ?? 0;
    omDebug(
      `[OM:reflect] tryActivateBufferedReflection: activation complete! beforeTokens=${beforeTokens}, afterTokens=${afterTokens}, newRecordId=${afterRecord?.id}, newGenCount=${afterRecord?.generationCount}`,
    );

    if (writer) {
      const activationMarker = createActivationMarker({
        cycleId: originalCycleId ?? `reflect-act-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
        operationType: 'reflection',
        chunksActivated: 1,
        tokensActivated: beforeTokens,
        observationTokens: afterTokens,
        messagesActivated: 0,
        recordId: freshRecord.id,
        threadId: freshRecord.threadId ?? '',
        generationCount: afterRecord?.generationCount ?? freshRecord.generationCount ?? 0,
        observations: afterRecord?.activeObservations,
        triggeredBy: activationMetadata?.triggeredBy,
        lastActivityAt: activationMetadata?.lastActivityAt,
        ttlExpiredMs: activationMetadata?.ttlExpiredMs,
        previousModel: activationMetadata?.previousModel,
        currentModel: activationMetadata?.currentModel,
        config: {
          ...this.getObservationMarkerConfig(freshRecord),
          activateAfterIdle:
            activationMetadata?.activateAfterIdle ?? getMarkerActivationTTL(this.reflectionConfig.activateAfterIdle),
        },
      });
      // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
      void writer.custom({ ...activationMarker, transient: true }).catch(() => {});
      await this.persistMarkerToMessage(
        activationMarker,
        messageList,
        freshRecord.threadId ?? '',
        freshRecord.resourceId ?? undefined,
        abortSignal,
      );
    }

    return { status: 'activated' };
  }

  /**
   * Check if reflection needed and trigger if so.
   * Supports both synchronous reflection and async buffered reflection.
   * @internal Used by observation strategies. Do not call directly.
   */
  async maybeReflect(opts: {
    record: ObservationalMemoryRecord;
    observationTokens: number;
    threadId?: string;
    writer?: ProcessorStreamWriter;
    abortSignal?: AbortSignal;
    mainAgent?: ProcessorContext['agent'];
    sendSignal?: ProcessorContext['sendSignal'];
    sendStateSignal?: ProcessorContext['sendStateSignal'];
    messageList?: MessageList;
    currentModel?: ObservationModelContext;
    reflectionHooks?: Pick<ObserveHooks, 'onReflectionStart' | 'onReflectionEnd'>;
    /** Which pipeline path initiated this cycle; forwarded to transform hooks. */
    trigger?: ObserveTrigger;
    requestContext?: RequestContext;
    observabilityContext?: ObservabilityContext;
    lastActivityAt?: number;
  }): Promise<void> {
    opts.abortSignal?.throwIfAborted();
    const {
      record: callerRecord,
      observationTokens,
      writer,
      abortSignal,
      mainAgent,
      sendSignal,
      sendStateSignal,
      messageList,
      currentModel,
      reflectionHooks,
      trigger,
      requestContext,
      observabilityContext,
      lastActivityAt,
      threadId: requestedThreadId,
    } = opts;
    // The reflection commit compares the stored record against the text the Reflector read, so
    // that text must be a fixed snapshot (some stores hand out live record references).
    const record = { ...callerRecord };
    const lockKey = this.buffering.getLockKey(record.threadId, record.resourceId);
    const reflectThreshold = getMaxThreshold(this.getEffectiveReflectionTokens(record));
    const priorExtractedValues = await getThreadExtractedValues(
      this.storage,
      this.reflectionConfig.extractors,
      requestedThreadId ?? record.threadId,
    );
    abortSignal?.throwIfAborted();

    // ════════════════════════════════════════════════════════════════════════
    // ASYNC BUFFERING: Trigger background reflection at bufferActivation ratio
    // ════════════════════════════════════════════════════════════════════════
    if (this.buffering.isAsyncReflectionEnabled() && observationTokens < reflectThreshold) {
      const shouldTrigger = await (async () => {
        if (!this.buffering.isAsyncReflectionEnabled()) return false;
        if (record.isBufferingReflection) {
          if (isOpActiveInProcess(record.id, 'bufferingReflection')) return false;
          omDebug(`[OM:shouldTriggerAsyncRefl] isBufferingReflection=true but stale, clearing`);
          this.storage.setBufferingReflectionFlag(record.id, false).catch(() => {});
        }
        const bufferKey = this.buffering.getReflectionBufferKey(lockKey);
        await BufferingCoordinator.reconcileReflectionBufferHead(bufferKey, record.id, () =>
          this.storage.getObservationalMemory(record.threadId, record.resourceId),
        );
        if (this.buffering.isAsyncBufferingInProgress(bufferKey)) return false;
        if (BufferingCoordinator.lastBufferedBoundary.has(bufferKey)) return false;
        if (record.bufferedReflection) return false;
        const activationPoint = reflectThreshold * this.reflectionConfig.bufferActivation!;
        return observationTokens >= activationPoint;
      })();
      if (shouldTrigger) {
        this.startAsyncBufferedReflection(
          record,
          observationTokens,
          lockKey,
          writer,
          requestContext,
          observabilityContext,
          reflectionHooks,
          priorExtractedValues,
          mainAgent,
          sendSignal,
          trigger,
          currentModel,
        );
      }
    }

    const activateAfterIdle = resolveActivationTTL(this.reflectionConfig.activateAfterIdle, currentModel);
    const ttlExpiredMs =
      activateAfterIdle !== undefined && lastActivityAt !== undefined ? Date.now() - lastActivityAt : undefined;
    const ttlExpired =
      ttlExpiredMs !== undefined && activateAfterIdle !== undefined && ttlExpiredMs >= activateAfterIdle;
    const actorModel = getCurrentModel(currentModel);
    const lastModel = getLastModelFromMessageList(messageList);
    const providerChanged =
      this.reflectionConfig.activateOnProviderChange === true && didProviderChange(actorModel, lastModel);

    if (observationTokens < reflectThreshold && !ttlExpired && !providerChanged) {
      return;
    }

    const activationTriggeredBy =
      observationTokens >= reflectThreshold
        ? ('threshold' as const)
        : providerChanged
          ? ('provider_change' as const)
          : ('ttl' as const);
    const activationMetadata = {
      triggeredBy: activationTriggeredBy,
      lastActivityAt: activationTriggeredBy === 'ttl' ? lastActivityAt : undefined,
      activateAfterIdle: activationTriggeredBy === 'ttl' ? activateAfterIdle : undefined,
      ttlExpiredMs: activationTriggeredBy === 'ttl' ? ttlExpiredMs : undefined,
      previousModel: activationTriggeredBy === 'provider_change' ? lastModel : undefined,
      currentModel: activationTriggeredBy === 'provider_change' ? actorModel : undefined,
    };

    // ═══════════════════════════════════════════════════════════
    // LOCKING: Check if reflection is already in progress
    // ════════════════════════════════════════════════════════════
    if (record.isReflecting) {
      if (isOpActiveInProcess(record.id, 'reflecting')) {
        omDebug(`[OM:reflect] isReflecting=true and active in this process, skipping`);
        return;
      }
      omDebug(`[OM:reflect] isReflecting=true but NOT active in this process — stale flag from dead process, clearing`);
      await this.storage.setReflectingFlag(record.id, false);
    }

    // ════════════════════════════════════════════════════════════════════════
    // ASYNC ACTIVATION: Try to activate buffered reflection first
    // ════════════════════════════════════════════════════════════════════════
    if (this.buffering.isAsyncReflectionEnabled()) {
      const activationResult = await this.tryActivateBufferedReflection(
        record,
        lockKey,
        writer,
        messageList,
        activationMetadata,
        abortSignal,
      );
      if (activationResult.status === 'activated' || activationResult.status === 'not-applied') {
        return;
      }
      // Early-trigger overshoot guard: tryActivateBufferedReflection already
      // decided the early trigger should not activate the existing buffer.
      // Don't fall through to sync reflection (which would compress the
      // entire active observations — the lossy outcome we're preventing) or
      // start another background buffering op on top of the existing one.
      // Return and let the next turn re-evaluate.
      if (activationResult.status === 'suppressed') {
        omDebug(
          `[OM:reflect] skipping sync fallback / re-buffer after suppressed early ${activationMetadata.triggeredBy} activation (reason=${activationResult.reason})`,
        );
        return;
      }
      if (this.reflectionConfig.blockAfter && observationTokens >= this.reflectionConfig.blockAfter) {
        omDebug(
          `[OM:reflect] blockAfter exceeded (${observationTokens} >= ${this.reflectionConfig.blockAfter}), falling through to sync reflection`,
        );
      } else {
        const activationPoint = reflectThreshold * this.reflectionConfig.bufferActivation!;
        if (observationTokens < activationPoint) {
          omDebug(
            `[OM:reflect] skipping async reflection — observationTokens (${observationTokens}) below activation point (${activationPoint}), triggered by ${activationTriggeredBy}`,
          );
          return;
        }
        const bufferKey = this.buffering.getReflectionBufferKey(lockKey);
        if (
          this.buffering.isAsyncBufferingInProgress(bufferKey) ||
          BufferingCoordinator.lastBufferedBoundary.has(bufferKey)
        ) {
          omDebug(
            `[OM:reflect] skipping async reflection — reflection buffer already active or present for ${bufferKey}`,
          );
          return;
        }
        omDebug(
          `[OM:reflect] async activation failed, no blockAfter or below it (obsTokens=${observationTokens}, blockAfter=${this.reflectionConfig.blockAfter}) — starting background reflection`,
        );
        this.startAsyncBufferedReflection(
          record,
          observationTokens,
          lockKey,
          writer,
          requestContext,
          observabilityContext,
          reflectionHooks,
          priorExtractedValues,
          mainAgent,
          sendSignal,
          trigger,
          currentModel,
        );
        return;
      }
    }

    // ════════════════════════════════════════════════════════════
    // SYNC PATH: Do synchronous reflection (blocking)
    // ════════════════════════════════════════════════════════════
    // Suppress threshold-triggered sync reflection while the input is
    // unchanged from the last unproductive attempt: shouldReflect stays true
    // while observations remain over threshold, so without this every
    // activation blocks on re-running the full compression ladder against the
    // exact observations it just failed to compress. Any change to the
    // observation count makes the input different and lifts the suppression.
    // TTL and provider-change triggers are exempt — they reflect for
    // activation semantics, not to shrink observations.
    if (activationTriggeredBy === 'threshold') {
      const suppressedAtTokens = this.syncReflectionSuppression.get(lockKey);
      if (suppressedAtTokens !== undefined && observationTokens === suppressedAtTokens) {
        omDebug(
          `[OM:reflect] skipping sync reflection — observations unchanged at ${observationTokens} tokens since the last unproductive attempt; retrying once they change`,
        );
        return;
      }
    }

    await this.storage.setReflectingFlag(record.id, true);
    registerOp(record.id, 'reflecting');

    const cycleId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const threadId = requestedThreadId ?? 'unknown';

    if (writer) {
      const startMarker = createObservationStartMarker({
        cycleId,
        operationType: 'reflection',
        tokensToObserve: observationTokens,
        recordId: record.id,
        threadId,
        threadIds: [threadId],
        config: this.getObservationMarkerConfig(record),
      });
      // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
      await writer.custom({ ...startMarker, transient: true }).catch(() => {});
      await this.persistMarkerToStorage(startMarker, threadId, record.resourceId ?? undefined, abortSignal);
    }

    this.emitDebugEvent({
      type: 'reflection_triggered',
      timestamp: new Date(),
      threadId,
      resourceId: record.resourceId ?? '',
      inputTokens: observationTokens,
      activeObservationsLength: record.activeObservations?.length ?? 0,
    });

    const streamContext = writer
      ? {
          writer,
          cycleId,
          startedAt,
          recordId: record.id,
          threadId,
          resourceId: record.resourceId ?? undefined,
        }
      : undefined;

    let reflectionUsage: ObserveHookUsage | undefined;
    let reflectionProviderMetadata: ProviderMetadata | undefined;
    let reflectionError: Error | undefined;
    let lifecycleError: unknown;
    try {
      try {
        await reflectionHooks?.onReflectionStart?.();
      } catch (error) {
        lifecycleError = error;
        reflectionError = error instanceof Error ? error : new Error(String(error));
        throw error;
      }

      const compressionStartLevel = await this.getCompressionStartLevel(requestContext);
      const hookContext = {
        threadId: requestedThreadId ?? record.threadId ?? undefined,
        resourceId: record.resourceId ?? undefined,
        trigger,
      };
      const reflectResult = await this.call(
        await applyTextTransform(this.hooks, 'beforeReflection', record.activeObservations, hookContext),
        undefined,
        streamContext,
        reflectThreshold,
        abortSignal,
        undefined,
        compressionStartLevel,
        requestContext,
        priorExtractedValues,
        observabilityContext,
        undefined,
        mainAgent,
        sendSignal,
        currentModel,
      );
      reflectResult.observations = await applyTextTransform(
        this.hooks,
        'afterReflection',
        reflectResult.observations,
        hookContext,
      );
      abortSignal?.throwIfAborted();
      reflectionUsage = reflectResult.usage;
      reflectionProviderMetadata = reflectResult.providerMetadata;
      const reflectionTokenCount = this.tokenCounter.countObservations(reflectResult.observations);

      const newRecordId = crypto.randomUUID();
      const committedRecord = await runOMCommit(
        this.buffering.getLockKey(record.threadId, record.resourceId),
        () => {
          abortSignal?.throwIfAborted();
          return this.storage.createReflectionGeneration({
            currentRecord: withDurableObservationCursor(record),
            reflection: reflectResult.observations,
            tokenCount: reflectionTokenCount,
            newRecordId,
          });
        },
        { priority: 'reflection', abortSignal },
      );
      if (!isReflectionApplied(committedRecord, newRecordId, record.id)) {
        // Another reflection retired this record, or its observations were rewritten while the
        // Reflector ran. Nothing was committed: skip the commit side effects and close the
        // cycle as not applied. The next turn re-evaluates against the head.
        omDebug(`[OM:reflect] reflection of ${record.id} not applied (head is ${committedRecord.id})`);
        throw new ReflectionNotAppliedError(record.id, committedRecord.id);
      }
      abortSignal?.throwIfAborted();
      // Only an applied reflection's extracted values belong to the thread.
      await persistThreadExtractedValues(
        this.storage,
        this.reflectionConfig.extractors,
        record.threadId ?? undefined,
        reflectResult.extractedValues,
        abortSignal,
      );

      // Best-effort results still over threshold are committed (they usually
      // shrink observations somewhat), but shouldReflect remains true — record
      // the committed count so the next activation doesn't immediately block
      // on re-reflecting the identical observations. The committed reflection
      // becomes the new active observations, so its token count is the input
      // identity of any immediate retry.
      if (reflectionTokenCount >= reflectThreshold) {
        this.syncReflectionSuppression.set(lockKey, reflectionTokenCount);
      } else {
        this.syncReflectionSuppression.delete(lockKey);
      }
      if (writer && streamContext) {
        const endMarker = createObservationEndMarker({
          cycleId: streamContext.cycleId,
          operationType: 'reflection',
          startedAt: streamContext.startedAt,
          tokensObserved: observationTokens,
          observationTokens: reflectionTokenCount,
          observations: reflectResult.observations,
          extractedValues: reflectResult.extractedValues,
          extractionFailures: reflectResult.extractionFailures,
          recordId: record.id,
          threadId,
        });
        // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
        await writer.custom({ ...endMarker, transient: true }).catch(() => {});
        await this.persistMarkerToStorage(endMarker, threadId, record.resourceId ?? undefined, abortSignal);
      }

      this.emitDebugEvent({
        type: 'reflection_complete',
        timestamp: new Date(),
        threadId,
        resourceId: record.resourceId ?? '',
        inputTokens: observationTokens,
        outputTokens: reflectionTokenCount,
        observations: reflectResult.observations,
        usage: reflectResult.usage,
      });
    } catch (error) {
      reflectionError = error instanceof Error ? error : new Error(String(error));
      if (abortSignal?.aborted) throw error;
      const failedMarker = createObservationFailedMarker({
        cycleId: streamContext?.cycleId ?? cycleId,
        operationType: 'reflection',
        startedAt: streamContext?.startedAt ?? startedAt,
        tokensAttempted: observationTokens,
        error,
        failurePolicy: this.reflectionConfig.failurePolicy,
        recordId: record.id,
        threadId,
      });
      if (writer) {
        // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
        await writer.custom({ ...failedMarker, transient: true }).catch(() => {});
      }
      // Reflection runs before the current assistant reply exists, so the marker
      // belongs to the live user input. Fall back to a storage scan when no
      // MessageList is available (e.g. async buffering activation).
      let persistedToList = false;
      try {
        persistedToList = await this.persistMarkerToMessage(
          failedMarker,
          messageList,
          threadId,
          record.resourceId ?? undefined,
          abortSignal,
        );
      } catch {
        persistedToList = false;
      }
      if (!persistedToList) {
        // Best-effort: a marker storage failure must not replace the reflector error.
        try {
          await this.persistMarkerToStorage(failedMarker, threadId, record.resourceId ?? undefined, abortSignal);
        } catch (markerError) {
          omError('[OM] Failed to persist reflection-failed marker', markerError);
        }
      }
      this.emitDebugEvent({
        type: 'reflection_failed',
        timestamp: new Date(),
        threadId,
        resourceId: record.resourceId ?? '',
        inputTokens: observationTokens,
        failurePolicy: this.reflectionConfig.failurePolicy,
        failureKind: failedMarker.data.failureKind,
        error: reflectionError.message,
      });
      // A reflection that lost to a newer head changed nothing; it is not a failure of the turn.
      if (error instanceof ReflectionNotAppliedError) return;
      if (
        lifecycleError !== undefined ||
        abortSignal?.aborted ||
        this.reflectionConfig.failurePolicy !== 'continue' ||
        !isOmModelExecutionError(error) ||
        error.failureKind !== 'reflector-model'
      ) {
        throw error;
      }
      this.syncReflectionSuppression.set(lockKey, observationTokens);
      omError('[OM] Reflection failed', error);
    } finally {
      try {
        await this.storage.setReflectingFlag(record.id, false);
      } finally {
        unregisterOp(record.id, 'reflecting');
      }

      let endHookError: unknown;
      try {
        await reflectionHooks?.onReflectionEnd?.({
          usage: reflectionUsage,
          error: reflectionError,
          ...(reflectionProviderMetadata ? { providerMetadata: reflectionProviderMetadata } : {}),
        });
      } catch (error) {
        endHookError = error;
      }

      if (endHookError !== undefined) {
        if (lifecycleError === undefined && !abortSignal?.aborted) throw endHookError;
        omDebug(
          `[OM:hooks] onReflectionEnd hook failed after cycle failure: ${endHookError instanceof Error ? endHookError.message : String(endHookError)}`,
        );
      }
    }
  }
}

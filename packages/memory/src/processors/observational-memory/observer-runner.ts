import { Agent } from '@mastra/core/agent';
import type { AgentMemoryOption, MastraDBMessage, ModelWithRetries } from '@mastra/core/agent';
import { classifyProviderError } from '@mastra/core/error';
import { modelSupportsAttachments } from '@mastra/core/llm';
import type { WidenedMastraModelConfig, WidenModelId } from '@mastra/core/llm';
import type { Mastra } from '@mastra/core/mastra';
import type { MastraMemory } from '@mastra/core/memory';
import type { AnySpan, ObservabilityContext } from '@mastra/core/observability';
import type { ProcessorContext } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { ProviderMetadata } from '@mastra/core/stream';

import type { Memory } from '../../index';
import { omDebug } from './debug';
import { formatOmError, OmModelExecutionError, recordModelFailure, rethrowModelTimeout } from './error';
import { getBuiltInExtractedValues, mergeExtractedValues, mergeExtractionFailures } from './extracted-values';
import { extractStructuredValues } from './extraction-runner';
import type { Extractor } from './extractor';
import { resolveExtractors, withoutRequiredSections } from './extractor';
import { geminiThinkingDefaultsProcessors } from './gemini-thinking-defaults';
import { withOmInternalThreadId } from './internal-request-context';
import type { ModelByInputTokens } from './model-by-input-tokens';
import type { ObserverAttachmentFilter } from './observer-agent';
import {
  buildObserverSystemPrompt,
  buildObserverRequestMessage,
  buildMultiThreadObserverRequestMessage,
  parseObserverOutput,
  parseMultiThreadObserverOutput,
  describeDegenerateOutput,
} from './observer-agent';
import { assertCompleteModelResponse, OmEmptyResponseError, RETRY_CONFIG, withRetry } from './retry';
import { splitObserverInput } from './split-observer-input';
import { createTemporaryOmMemoryContext } from './temporary-memory';
import type { TokenCounter } from './token-counter';
import { withOmTracingSpan } from './tracing';
import { applyBeforeObservation, applyTextTransform } from './transform-hooks';
import type {
  ObservationModelContext,
  ObserveTransformHooks,
  ObserveTrigger,
  ResolvedObservationConfig,
} from './types';

type ConcreteObservationModel = Exclude<ResolvedObservationConfig['model'], ModelByInputTokens | 'auto'>;

type ObservationModelResolver = (
  inputTokens: number,
  options?: {
    requestContext?: RequestContext;
    mainAgent?: ProcessorContext['agent'];
    currentModel?: ObservationModelContext;
  },
) => Promise<{
  model: ConcreteObservationModel;
  selectedThreshold?: number;
  routingStrategy?: 'model-by-input-tokens';
  routingThresholds?: string;
}>;

function joinObservations(...texts: Array<string | undefined>): string {
  return texts.filter(Boolean).join('\n\n');
}

type ObserverUsage = ObserverCallResult['usage'];

function addUsage(a?: ObserverUsage, b?: ObserverUsage): ObserverUsage | undefined {
  if (!a || !b) return a ?? b;
  return {
    inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
    outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
    totalTokens: (a.totalTokens ?? 0) + (b.totalTokens ?? 0),
  };
}

/** `newer` wins wherever both halves gave a value. */
function mergeObserverResults(
  older: MultiThreadObserverResult,
  newer: MultiThreadObserverResult,
): MultiThreadObserverResult {
  const extractedValues = mergeExtractedValues(older.extractedValues, newer.extractedValues);
  return {
    ...newer,
    currentTask: newer.currentTask ?? older.currentTask,
    suggestedContinuation: newer.suggestedContinuation ?? older.suggestedContinuation,
    threadTitle: newer.threadTitle ?? older.threadTitle,
    observations: joinObservations(older.observations, newer.observations),
    extractedValues,
    extractionFailures: mergeExtractionFailures(older.extractionFailures, newer.extractionFailures)?.filter(
      failure => extractedValues?.[failure.slug] === undefined,
    ),
  };
}

/**
 * Runs the Observer agent for extracting observations from messages.
 * Handles single-thread and multi-thread modes, degenerate detection, and retry logic.
 */
export interface ObserverExchange {
  systemPrompt: string;
  observerMessages: Array<{ role: string; content: unknown }>;
  rawOutput: string;
  parsedResult: {
    observations: string;
    currentTask?: string;
    suggestedContinuation?: string;
    threadTitle?: string;
    extractedValues?: Record<string, unknown>;
    extractionFailures?: Array<{ slug: string; error: string }>;
    degenerate?: boolean;
  };
  model: string;
  inputTokens: number;
  isMultiThread: boolean;
  retriedDueToDegenerate: boolean;
}

interface ObserverCallOptions {
  skipContinuationHints?: boolean;
  requestContext?: RequestContext;
  observabilityContext?: ObservabilityContext;
  priorCurrentTask?: string;
  priorSuggestedResponse?: string;
  priorThreadTitle?: string;
  priorExtractedValues?: Record<string, unknown>;
  wasTruncated?: boolean;
  model?: ConcreteObservationModel;
  threadId?: string;
  resourceId?: string;
  /** Which pipeline path initiated this cycle; passed to transform hooks. */
  trigger?: ObserveTrigger;
  mainAgent?: ProcessorContext['agent'];
  /** Zone the Observer sees message dates in: the record's `observedTimezone`. */
  timeZone?: string;
  currentModel?: ObservationModelContext;
}

interface ObserverCallResult {
  blankRound?: boolean;
  observations: string;
  currentTask?: string;
  suggestedContinuation?: string;
  threadTitle?: string;
  extractedValues?: Record<string, unknown>;
  extractionFailures?: Array<{ slug: string; error: string }>;
  extractors?: readonly Extractor<any>[];
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  providerMetadata?: ProviderMetadata;
}

interface MultiThreadObserverResult {
  blankRound?: boolean;
  observations: string;
  currentTask?: string;
  suggestedContinuation?: string;
  threadTitle?: string;
  extractedValues?: Record<string, unknown>;
  extractionFailures?: Array<{ slug: string; error: string }>;
  extractors?: readonly Extractor<any>[];
}

function filterObserverExtractors(
  extractors: ResolvedObservationConfig['extractors'] | undefined,
  skipContinuationHints?: boolean,
) {
  const configuredExtractors = extractors ?? [];
  if (!skipContinuationHints) {
    return configuredExtractors;
  }
  return configuredExtractors.filter(
    extractor => extractor.slug !== 'current-task' && extractor.slug !== 'suggested-response',
  );
}

export class ObserverRunner {
  private readonly observationConfig: ResolvedObservationConfig;
  private readonly observedMessageIds: Set<string>;
  private readonly resolveModel: ObservationModelResolver;
  private readonly tokenCounter: TokenCounter;
  private readonly memory?: Memory;
  private readonly hooks?: ObserveTransformHooks;
  private mastra?: Mastra;

  /** Captured prompt/response from the last observer call (for repro capture). */
  lastExchange?: ObserverExchange;

  constructor(opts: {
    observationConfig: ResolvedObservationConfig;
    observedMessageIds: Set<string>;
    resolveModel: ObservationModelResolver;
    tokenCounter: TokenCounter;
    mastra?: Mastra;
    memory?: Memory;
    hooks?: ObserveTransformHooks;
  }) {
    this.observationConfig = opts.observationConfig;
    this.observedMessageIds = opts.observedMessageIds;
    this.resolveModel = opts.resolveModel;
    this.tokenCounter = opts.tokenCounter;
    this.mastra = opts.mastra;
    this.memory = opts.memory;
    this.hooks = opts.hooks;
  }

  __registerMastra(mastra: Mastra): void {
    this.mastra = mastra;
  }

  private createAgent(
    model: ConcreteObservationModel,
    isMultiThread = false,
    memory?: MastraMemory,
    extractors = this.observationConfig.extractors ?? [],
  ): Agent {
    // Read the model into the widened type before branching on it so the
    // conditional does not force TypeScript to enumerate every model-id literal.
    let agentModel: WidenModelId<ConcreteObservationModel> = model;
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
      id: isMultiThread ? 'multi-thread-observer' : 'observational-memory-observer',
      name: isMultiThread ? 'multi-thread-observer' : 'Observer',
      maxRetries: 0,
      // withRetry owns retries and restarts each attempt from a clean prompt.
      // Processor retries would continue from the failed attempt instead.
      errorProcessorDefaults: false,
      instructions: buildObserverSystemPrompt(
        isMultiThread,
        this.observationConfig.instruction,
        this.observationConfig.threadTitle,
        extractors,
      ),
      model: agentModel,
      inputProcessors: [
        ...geminiThinkingDefaultsProcessors(this.observationConfig.providerOptions, 'observation'),
        ...(this.observationConfig.inputProcessors ?? []),
      ],
      ...(memory ? { memory } : {}),
      ...(this.mastra ? { mastra: this.mastra } : {}),
    });
    return agent;
  }

  /**
   * Extract a router-style model ID (`provider/model`) from a model config.
   * Handles strings, LanguageModel objects, and function-based models.
   */
  private extractModelRouterId(model: ConcreteObservationModel, requestContext?: RequestContext): string | undefined {
    if (typeof model === 'string') return model;

    // Function-based model — resolve it with requestContext to get the actual model
    if (typeof model === 'function') {
      if (!requestContext) return undefined;
      try {
        const resolved = model({ requestContext });
        // Recursion handles the resolved value (string or LanguageModel object)
        if (resolved instanceof Promise) return undefined; // can't await in sync context
        return this.extractModelRouterId(resolved as ConcreteObservationModel);
      } catch {
        return undefined;
      }
    }

    // LanguageModel object — check for provider/modelId properties
    const obj = model as Record<string, unknown>;
    if (typeof obj.provider === 'string' && typeof obj.modelId === 'string') {
      return `${obj.provider}/${obj.modelId}`;
    }

    return undefined;
  }

  /**
   * Resolve the attachment filter for a given model. When set to `'auto'`,
   * the provider capabilities registry is consulted to decide whether the
   * model accepts multimodal input.
   */
  private resolveAttachmentFilter(
    model: ConcreteObservationModel,
    requestContext?: RequestContext,
  ): ObserverAttachmentFilter {
    const raw = this.observationConfig.observeAttachments;
    if (raw !== 'auto') return raw;

    // A fallback list can hand the observation to any of its models, so all of them must take attachments.
    // A model that can't be identified counts as taking them.
    return this.candidateRouterIds(model, requestContext).every(
      routerId => !routerId || (modelSupportsAttachments(routerId) ?? true),
    );
  }

  /** The router ID of each model an observation can run on: one, or one per entry of a fallback list. */
  private candidateRouterIds(
    model: ConcreteObservationModel,
    requestContext?: RequestContext,
  ): Array<string | undefined> {
    if (Array.isArray(model)) {
      // A disabled entry never runs, so it has no say.
      return model
        .filter(entry => entry.enabled !== false)
        .flatMap(entry => this.candidateRouterIds(entry.model, requestContext));
    }
    if (typeof model !== 'function') return [this.extractModelRouterId(model)];
    if (!requestContext) return [undefined];
    try {
      const resolved = model({ requestContext });
      if (resolved instanceof Promise) {
        // Can't await in a sync check. Only its id is wanted here, so a rejection must not go unhandled.
        resolved.catch(() => undefined);
        return [undefined];
      }
      return this.candidateRouterIds(resolved, requestContext);
    } catch {
      return [undefined];
    }
  }

  private async withAbortCheck<T>(fn: () => Promise<T>, abortSignal?: AbortSignal): Promise<T> {
    if (abortSignal?.aborted) {
      throw new Error('The operation was aborted.');
    }
    const result = await fn();
    if (abortSignal?.aborted) {
      throw new Error('The operation was aborted.');
    }
    return result;
  }

  /**
   * Call the Observer agent for a single thread, running the config-level
   * `beforeObservation` / `afterObservation` transform hooks around it.
   */
  async call(
    existingObservations: string | undefined,
    messagesToObserve: MastraDBMessage[],
    abortSignal?: AbortSignal,
    options?: ObserverCallOptions,
  ): Promise<ObserverCallResult> {
    const context = {
      threadId: options?.threadId ?? messagesToObserve[0]?.threadId,
      resourceId: options?.resourceId,
      trigger: options?.trigger,
    };
    const messages = await applyBeforeObservation(this.hooks, messagesToObserve, context);
    if (messages.length === 0) {
      omDebug('[OM:callObserver] beforeObservation returned no messages, skipping observer call');
      return { observations: '' };
    }
    let result = await this.callObserver(existingObservations, messages, abortSignal, options);
    if (!result.observations.trim() && !options?.skipContinuationHints) {
      abortSignal?.throwIfAborted();
      const retry = await this.callObserver(existingObservations, messages, abortSignal, options);
      result = {
        ...mergeObserverResults(result, retry),
        usage: addUsage(result.usage, retry.usage),
        providerMetadata: retry.providerMetadata ?? result.providerMetadata,
        blankRound: !retry.observations.trim(),
      };
    }
    result.observations = await applyTextTransform(this.hooks, 'afterObservation', result.observations, context);
    // A hook can supply notes for blank Observer text; those notes count.
    if (result.blankRound && result.observations.trim()) result.blankRound = false;
    return result;
  }

  private async callObserver(
    existingObservations: string | undefined,
    messagesToObserve: MastraDBMessage[],
    abortSignal?: AbortSignal,
    options?: ObserverCallOptions,
  ): Promise<ObserverCallResult> {
    const inputTokens = this.tokenCounter.countMessages(messagesToObserve);
    let resolvedModel: Awaited<ReturnType<ObservationModelResolver>>;
    try {
      resolvedModel = options?.model
        ? { model: options.model }
        : await this.resolveModel(inputTokens, {
            requestContext: options?.requestContext,
            mainAgent: options?.mainAgent,
            currentModel: options?.currentModel,
          });
    } catch (error) {
      this.mastra?.getLogger?.().error('OM observer model resolution failed', {
        diagnostic: formatOmError(error),
        inputTokens,
        threadId: messagesToObserve[0]?.threadId,
        hasRequestContext: Boolean(options?.requestContext),
      });
      throw error;
    }
    const activeExtractors = await resolveExtractors(
      filterObserverExtractors(this.observationConfig.extractors, options?.skipContinuationHints),
      {
        source: 'observer',
        threadId: messagesToObserve[0]?.threadId,
        resourceId: options?.resourceId,
        mainAgent: options?.mainAgent,
        memory: this.memory,
        requestContext: options?.requestContext,
      },
    );
    const structuredExtractors = activeExtractors.filter(extractor => extractor.mode === 'structured');
    const temporaryMemory =
      structuredExtractors.length > 0 ? await createTemporaryOmMemoryContext('structured-observer') : undefined;
    const agent = temporaryMemory
      ? this.createAgent(resolvedModel.model, false, temporaryMemory.memory, activeExtractors)
      : this.createAgent(resolvedModel.model, false, undefined, activeExtractors);
    const internalRequestContext = withOmInternalThreadId(options?.requestContext, agent.id);
    let attemptMemory: AgentMemoryOption | undefined;

    const attachmentFilter = this.resolveAttachmentFilter(resolvedModel.model, options?.requestContext);

    const observerMessages = [
      buildObserverRequestMessage(
        existingObservations,
        messagesToObserve,
        {
          ...options,
          includeThreadTitle: this.observationConfig.threadTitle,
          extractors: activeExtractors,
        },
        { attachmentFilter, timeZone: options?.timeZone, includeReasoning: this.observationConfig.observeReasoning },
      ),
    ];

    const doGenerate = async () => {
      return withRetry(
        (attemptSignal, onActivity) =>
          withOmTracingSpan({
            phase: 'observer',
            model: resolvedModel.model,
            inputTokens,
            requestContext: options?.requestContext,
            observabilityContext: options?.observabilityContext,
            metadata: {
              omPreviousObserverTokens: this.observationConfig.previousObserverTokens,
              omThreadTitleEnabled: this.observationConfig.threadTitle,
              omSkipContinuationHints: options?.skipContinuationHints ?? false,
              omWasTruncated: options?.wasTruncated ?? false,
              ...(resolvedModel.selectedThreshold !== undefined
                ? { omSelectedThreshold: resolvedModel.selectedThreshold }
                : {}),
              ...(resolvedModel.routingStrategy ? { omRoutingStrategy: resolvedModel.routingStrategy } : {}),
              ...(resolvedModel.routingThresholds ? { omRoutingThresholds: resolvedModel.routingThresholds } : {}),
            },
            callback: childObservabilityContext =>
              this.withAbortCheck(async () => {
                attemptMemory = temporaryMemory?.newThread();
                const logFailure = (error: unknown) =>
                  this.mastra?.getLogger?.().error('OM observer provider call failed', {
                    diagnostic: formatOmError(error),
                    model:
                      typeof resolvedModel.model === 'function'
                        ? '(dynamic-model)'
                        : this.extractModelRouterId(resolvedModel.model, internalRequestContext),
                    inputTokens,
                    threadId: messagesToObserve[0]?.threadId,
                    observedMessageCount: messagesToObserve.length,
                    providerOptionProviders: Object.keys(this.observationConfig.providerOptions ?? {}),
                    hasRequestContext: Boolean(internalRequestContext),
                    aborted: abortSignal?.aborted ?? false,
                  });
                let output;
                const attempt = recordModelFailure();
                let replied = false;
                try {
                  const streamResult = await agent.stream(observerMessages, {
                    errorProcessors: attempt.errorProcessors,
                    maxProcessorRetries: 0,
                    // One prompt, one reply. Without this cap, a reply cut off with finishReason
                    // "other" or "unknown" makes the loop continue from the partial text, and
                    // assertCompleteModelResponse would only see the final step's "stop".
                    maxSteps: 1,
                    modelSettings: { ...this.observationConfig.modelSettings },
                    providerOptions: this.observationConfig.providerOptions as any,
                    ...(attemptMemory ? { memory: attemptMemory } : {}),
                    abortSignal: attemptSignal,
                    onChunk: onActivity,
                    ...(internalRequestContext ? { requestContext: internalRequestContext } : {}),
                    ...childObservabilityContext,
                  });
                  const fullOutput = await streamResult.getFullOutput();
                  replied = true;
                  output = assertCompleteModelResponse(fullOutput, 'OM observer');
                } catch (error) {
                  logFailure(error);
                  if (abortSignal?.aborted || (!attempt.failed() && !replied)) throw error;
                  throw new OmModelExecutionError(
                    'observer-model',
                    error,
                    childObservabilityContext.tracingContext?.currentSpan,
                  );
                }
                return assertRecognizedObserverOutput(
                  output,
                  'OM observer',
                  text => hasSingleThreadObserverContent(text, activeExtractors),
                  logFailure,
                  childObservabilityContext.tracingContext?.currentSpan,
                );
              }, abortSignal),
          }),
        {
          label: 'observer',
          abortSignal,
          idleTimeoutMs: RETRY_CONFIG.modelCallIdleTimeoutMs,
          maxRetries: this.observationConfig.maxRetries,
        },
      ).catch(error => rethrowModelTimeout(error, 'observer-model', abortSignal));
    };

    let result;
    try {
      result = await doGenerate();
    } catch (error) {
      if (abortSignal?.aborted || classifyProviderError(error) !== 'context_overflow') throw error;
      const halves = splitObserverInput(messagesToObserve);
      if (!halves) throw error;

      // Keep both calls inside the hooks and return one result for the strategy to commit.
      const older = await this.callObserver(existingObservations, halves[0], abortSignal, options);
      abortSignal?.throwIfAborted();
      const newer = await this.callObserver(
        joinObservations(existingObservations, older.observations),
        halves[1],
        abortSignal,
        {
          ...options,
          priorCurrentTask: older.currentTask ?? options?.priorCurrentTask,
          priorSuggestedResponse: older.suggestedContinuation ?? options?.priorSuggestedResponse,
          priorThreadTitle: older.threadTitle ?? options?.priorThreadTitle,
          priorExtractedValues: mergeExtractedValues(options?.priorExtractedValues, older.extractedValues),
        },
      );
      return {
        ...mergeObserverResults(older, newer),
        usage: addUsage(older.usage, newer.usage),
        providerMetadata: newer.providerMetadata ?? older.providerMetadata,
      };
    }
    let parsed = parseObserverOutput(result.text, activeExtractors);
    let retriedDueToDegenerate = false;

    if (parsed.degenerate) {
      omDebug(
        `[OM:callObserver] degenerate repetition detected, retrying once. ${describeDegenerateOutput(result.text, 2000)}`,
      );
      result = await doGenerate();
      parsed = parseObserverOutput(result.text, activeExtractors);
      retriedDueToDegenerate = true;
      if (parsed.degenerate) {
        omDebug(
          `[OM:callObserver] degenerate repetition on retry, failing. ${describeDegenerateOutput(result.text, 2000)}`,
        );
        throw new OmModelExecutionError(
          'observer-model',
          new Error(`Observer produced degenerate output after retry. ${describeDegenerateOutput(result.text)}`),
        );
      }
    }

    const structuredExtraction = await extractStructuredValues({
      agent,
      source: 'observer',
      extractors: activeExtractors,
      memory: attemptMemory,
      priorExtractedValues: options?.priorExtractedValues,
      requestContext: internalRequestContext,
      observabilityContext: options?.observabilityContext,
      abortSignal,
    });
    const extractedValues = mergeExtractedValues(parsed.extractedValues, structuredExtraction.values);
    const extractionFailures = mergeExtractionFailures(parsed.extractionFailures, structuredExtraction.failures);
    const failedSlugs = activeExtractors
      .filter(extractor => extractor.mode === 'inline' && extractor.required)
      .map(extractor => extractor.slug)
      .filter(slug => parsed.extractionFailures?.some(failure => failure.slug === slug));
    if (failedSlugs.length > 0) {
      this.mastra?.getLogger?.().warn('OM observer could not extract required sections', {
        failedSlugs,
        threadId: messagesToObserve[0]?.threadId,
      });
    }
    const builtIns = getBuiltInExtractedValues(extractedValues);

    const systemPrompt = buildObserverSystemPrompt(
      false,
      this.observationConfig.instruction,
      this.observationConfig.threadTitle,
      activeExtractors,
    );
    this.lastExchange = {
      systemPrompt,
      observerMessages,
      rawOutput: result.text,
      parsedResult: {
        observations: parsed.observations,
        currentTask: builtIns.currentTask ?? parsed.currentTask,
        suggestedContinuation: builtIns.suggestedContinuation ?? parsed.suggestedContinuation,
        threadTitle: builtIns.threadTitle ?? parsed.threadTitle,
        extractedValues,
        extractionFailures,
        degenerate: parsed.degenerate,
      },
      model: String(resolvedModel.model),
      inputTokens,
      isMultiThread: false,
      retriedDueToDegenerate,
    };

    const usage = result.totalUsage ?? result.usage;

    return {
      observations: parsed.observations,
      currentTask: builtIns.currentTask ?? parsed.currentTask,
      suggestedContinuation: builtIns.suggestedContinuation ?? parsed.suggestedContinuation,
      threadTitle: builtIns.threadTitle ?? parsed.threadTitle,
      extractedValues,
      extractionFailures,
      extractors: activeExtractors,
      usage: usage
        ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens }
        : undefined,
      providerMetadata: result.providerMetadata,
    };
  }

  /**
   * Call the Observer agent for multiple threads in a single batched request.
   */
  async callMultiThread(
    existingObservations: string | undefined,
    allMessagesByThread: Map<string, MastraDBMessage[]>,
    allThreadOrder: string[],
    abortSignal?: AbortSignal,
    requestContext?: RequestContext,
    priorMetadataByThread?: Map<
      string,
      { currentTask?: string; suggestedResponse?: string; threadTitle?: string; extracted?: Record<string, unknown> }
    >,
    observabilityContext?: ObservabilityContext,
    model?: ConcreteObservationModel,
    hookContext?: { resourceId?: string; trigger?: ObserveTrigger },
    timeZone?: string,
    mainAgent?: ProcessorContext['agent'],
    currentModel?: ObservationModelContext,
    wasTruncated?: boolean,
  ): Promise<{
    results: Map<string, MultiThreadObserverResult>;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    providerMetadata?: ProviderMetadata;
  }> {
    const contextFor = (threadId: string) => ({ threadId, ...hookContext });

    // Apply beforeObservation per thread; threads left with no messages are
    // excluded from the observer call but still get an empty result.
    const messagesByThread = new Map<string, MastraDBMessage[]>();
    for (const threadId of allThreadOrder) {
      const filtered = await applyBeforeObservation(
        this.hooks,
        allMessagesByThread.get(threadId) ?? [],
        contextFor(threadId),
      );
      if (filtered.length > 0) messagesByThread.set(threadId, filtered);
    }
    const threadOrder = allThreadOrder.filter(threadId => messagesByThread.has(threadId));

    const output = await this.callMultiThreadObserver(
      existingObservations,
      messagesByThread,
      threadOrder,
      abortSignal,
      requestContext,
      priorMetadataByThread,
      observabilityContext,
      model,
      timeZone,
      mainAgent,
      currentModel,
      wasTruncated,
    );

    const blanks = threadOrder.filter(id => output.results.get(id)?.observations.trim() === '');
    if (blanks.length) {
      abortSignal?.throwIfAborted();
      const retry = await this.callMultiThreadObserver(
        existingObservations,
        new Map(blanks.map(id => [id, messagesByThread.get(id)!])),
        blanks,
        abortSignal,
        requestContext,
        priorMetadataByThread,
        observabilityContext,
        model,
        timeZone,
        mainAgent,
        currentModel,
        wasTruncated,
      );
      output.usage = addUsage(output.usage, retry.usage);
      for (const id of blanks) {
        const second = retry.results.get(id);
        if (!second) {
          output.results.delete(id);
          continue;
        }
        output.results.set(id, {
          ...mergeObserverResults(output.results.get(id)!, second),
          blankRound: !second.observations.trim(),
        });
      }
    }
    for (const threadId of allThreadOrder) {
      const threadResult = output.results.get(threadId);
      if (!threadResult) {
        // A thread the reply left out keeps no result so it is observed in a later cycle.
        if (!messagesByThread.has(threadId)) output.results.set(threadId, { observations: '' });
        continue;
      }
      threadResult.observations = await applyTextTransform(
        this.hooks,
        'afterObservation',
        threadResult.observations,
        contextFor(threadId),
      );
      if (threadResult.blankRound && threadResult.observations.trim()) threadResult.blankRound = false;
    }

    // Mark IDs only once every split request and transform succeeded.
    for (const id of output.results.keys()) {
      if (output.results.get(id)?.blankRound) continue;
      for (const message of messagesByThread.get(id) ?? []) this.observedMessageIds.add(message.id);
    }
    return output;
  }

  private async callMultiThreadObserver(
    existingObservations: string | undefined,
    messagesByThread: Map<string, MastraDBMessage[]>,
    threadOrder: string[],
    abortSignal?: AbortSignal,
    requestContext?: RequestContext,
    priorMetadataByThread?: Map<
      string,
      { currentTask?: string; suggestedResponse?: string; threadTitle?: string; extracted?: Record<string, unknown> }
    >,
    observabilityContext?: ObservabilityContext,
    model?: ConcreteObservationModel,
    timeZone?: string,
    mainAgent?: ProcessorContext['agent'],
    currentModel?: ObservationModelContext,
    wasTruncated?: boolean,
  ): Promise<{
    results: Map<string, MultiThreadObserverResult>;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
    providerMetadata?: ProviderMetadata;
  }> {
    if (threadOrder.length === 0) {
      return { results: new Map() };
    }

    const inputTokens = Array.from(messagesByThread.values()).reduce(
      (total, messages) => total + this.tokenCounter.countMessages(messages),
      0,
    );
    let resolvedModel: Awaited<ReturnType<ObservationModelResolver>>;
    try {
      resolvedModel = model
        ? { model }
        : await this.resolveModel(inputTokens, { requestContext, mainAgent, currentModel });
    } catch (error) {
      this.mastra?.getLogger?.().error('OM multi-thread observer model resolution failed', {
        diagnostic: formatOmError(error),
        inputTokens,
        threadIds: {
          sample: threadOrder.slice(0, 10).map(threadId => threadId.slice(0, 128)),
          total: threadOrder.length,
        },
        hasRequestContext: Boolean(requestContext),
      });
      throw error;
    }
    const firstThreadMessages = messagesByThread.get(threadOrder[0] ?? '') ?? [];
    const activeExtractors = await resolveExtractors(this.observationConfig.extractors ?? [], {
      source: 'observer',
      threadId: threadOrder[0],
      resourceId: firstThreadMessages[0]?.resourceId,
      memory: this.memory,
      requestContext,
    });
    const structuredExtractors = activeExtractors.filter(extractor => extractor.mode === 'structured');

    if (structuredExtractors.length > 0) {
      const results = new Map<string, MultiThreadObserverResult>();
      let totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      for (const threadId of threadOrder) {
        const threadResult = await this.callObserver(
          existingObservations,
          messagesByThread.get(threadId) ?? [],
          abortSignal,
          {
            requestContext,
            observabilityContext,
            priorCurrentTask: priorMetadataByThread?.get(threadId)?.currentTask,
            priorSuggestedResponse: priorMetadataByThread?.get(threadId)?.suggestedResponse,
            priorThreadTitle: priorMetadataByThread?.get(threadId)?.threadTitle,
            priorExtractedValues: priorMetadataByThread?.get(threadId)?.extracted,
            model: resolvedModel.model,
            timeZone,
            wasTruncated,
          },
        );
        results.set(threadId, {
          observations: threadResult.observations,
          currentTask: threadResult.currentTask,
          suggestedContinuation: threadResult.suggestedContinuation,
          threadTitle: threadResult.threadTitle,
          extractedValues: threadResult.extractedValues,
          extractionFailures: threadResult.extractionFailures,
          extractors: threadResult.extractors,
        });
        if (threadResult.usage) {
          totalUsage.inputTokens += threadResult.usage.inputTokens ?? 0;
          totalUsage.outputTokens += threadResult.usage.outputTokens ?? 0;
          totalUsage.totalTokens += threadResult.usage.totalTokens ?? 0;
        }
      }
      return { results, usage: totalUsage };
    }

    const batchExtractors = withoutRequiredSections(activeExtractors);
    const agent = this.createAgent(resolvedModel.model, true, undefined, batchExtractors);
    const internalRequestContext = withOmInternalThreadId(requestContext, agent.id);

    const multiThreadAttachmentFilter = this.resolveAttachmentFilter(resolvedModel.model, requestContext);

    const observerMessages = [
      buildMultiThreadObserverRequestMessage(
        existingObservations,
        messagesByThread,
        threadOrder,
        priorMetadataByThread,
        wasTruncated,
        this.observationConfig.threadTitle,
        batchExtractors,
        {
          attachmentFilter: multiThreadAttachmentFilter,
          timeZone,
          includeReasoning: this.observationConfig.observeReasoning,
        },
      ),
    ];

    const doGenerate = async () => {
      return withRetry(
        (attemptSignal, onActivity) =>
          withOmTracingSpan({
            phase: 'observer-multi-thread',
            model: resolvedModel.model,
            inputTokens,
            requestContext,
            observabilityContext,
            metadata: {
              omThreadCount: threadOrder.length,
              omPreviousObserverTokens: this.observationConfig.previousObserverTokens,
              omWasTruncated: wasTruncated ?? false,
              omThreadTitleEnabled: this.observationConfig.threadTitle,
              ...(resolvedModel.selectedThreshold !== undefined
                ? { omSelectedThreshold: resolvedModel.selectedThreshold }
                : {}),
              ...(resolvedModel.routingStrategy ? { omRoutingStrategy: resolvedModel.routingStrategy } : {}),
              ...(resolvedModel.routingThresholds ? { omRoutingThresholds: resolvedModel.routingThresholds } : {}),
            },
            callback: childObservabilityContext =>
              this.withAbortCheck(async () => {
                const logFailure = (error: unknown) =>
                  this.mastra?.getLogger?.().error('OM multi-thread observer provider call failed', {
                    diagnostic: formatOmError(error),
                    model:
                      typeof resolvedModel.model === 'function'
                        ? '(dynamic-model)'
                        : this.extractModelRouterId(resolvedModel.model, internalRequestContext),
                    inputTokens,
                    threadIds: {
                      sample: threadOrder.slice(0, 10).map(threadId => threadId.slice(0, 128)),
                      total: threadOrder.length,
                    },
                    providerOptionProviders: Object.keys(this.observationConfig.providerOptions ?? {}),
                    hasRequestContext: Boolean(internalRequestContext),
                    aborted: abortSignal?.aborted ?? false,
                  });
                let output;
                const attempt = recordModelFailure();
                let replied = false;
                try {
                  const streamResult = await agent.stream(observerMessages, {
                    errorProcessors: attempt.errorProcessors,
                    maxProcessorRetries: 0,
                    // One prompt, one reply. Without this cap, a reply cut off with finishReason
                    // "other" or "unknown" makes the loop continue from the partial text, and
                    // assertCompleteModelResponse would only see the final step's "stop".
                    maxSteps: 1,
                    modelSettings: { ...this.observationConfig.modelSettings },
                    providerOptions: this.observationConfig.providerOptions as any,
                    abortSignal: attemptSignal,
                    onChunk: onActivity,
                    ...(internalRequestContext ? { requestContext: internalRequestContext } : {}),
                    ...childObservabilityContext,
                  });
                  const fullOutput = await streamResult.getFullOutput();
                  replied = true;
                  output = assertCompleteModelResponse(fullOutput, 'OM multi-thread observer');
                } catch (error) {
                  logFailure(error);
                  if (abortSignal?.aborted || (!attempt.failed() && !replied)) throw error;
                  throw new OmModelExecutionError(
                    'observer-model',
                    error,
                    childObservabilityContext.tracingContext?.currentSpan,
                  );
                }
                return assertRecognizedObserverOutput(
                  output,
                  'OM multi-thread observer',
                  text =>
                    /^\s*<observations>\s*<\/observations>\s*$/i.test(text) ||
                    hasMultiThreadObserverContent(text, activeExtractors, threadOrder),
                  logFailure,
                  childObservabilityContext.tracingContext?.currentSpan,
                );
              }, abortSignal),
          }),
        {
          label: 'observer-multi-thread',
          abortSignal,
          idleTimeoutMs: RETRY_CONFIG.modelCallIdleTimeoutMs,
          maxRetries: this.observationConfig.maxRetries,
        },
      ).catch(error => rethrowModelTimeout(error, 'observer-model', abortSignal));
    };

    let result;
    try {
      result = await doGenerate();
    } catch (error) {
      if (abortSignal?.aborted || classifyProviderError(error) !== 'context_overflow') throw error;
      const observe = (
        ids: string[],
        batch: Map<string, MastraDBMessage[]>,
        context = existingObservations,
        prior = priorMetadataByThread,
      ) =>
        this.callMultiThreadObserver(
          context,
          batch,
          ids,
          abortSignal,
          requestContext,
          prior,
          observabilityContext,
          model,
          timeZone,
          mainAgent,
          currentModel,
          wasTruncated,
        );
      if (threadOrder.length > 1) {
        const group = (ids: string[]) => observe(ids, new Map(ids.map(id => [id, messagesByThread.get(id)!])));
        const middle = Math.ceil(threadOrder.length / 2);
        const first = await group(threadOrder.slice(0, middle));
        abortSignal?.throwIfAborted();
        const second = await group(threadOrder.slice(middle));
        return {
          results: new Map([...first.results, ...second.results]),
          usage: addUsage(first.usage, second.usage),
          providerMetadata: second.providerMetadata ?? first.providerMetadata,
        };
      }

      // Only carry observations and hints across halves of the same thread.
      const id = threadOrder[0]!;
      const halves = splitObserverInput(messagesByThread.get(id)!);
      if (!halves) throw error;
      const first = await observe(threadOrder, new Map([[id, halves[0]]]));
      abortSignal?.throwIfAborted();
      const older = first.results.get(id);
      if (!older) return first;
      const prior = priorMetadataByThread?.get(id);
      const second = await observe(
        threadOrder,
        new Map([[id, halves[1]]]),
        joinObservations(existingObservations, older.observations),
        new Map([
          [
            id,
            {
              currentTask: older.currentTask ?? prior?.currentTask,
              suggestedResponse: older.suggestedContinuation ?? prior?.suggestedResponse,
              threadTitle: older.threadTitle ?? prior?.threadTitle,
              extracted: mergeExtractedValues(prior?.extracted, older.extractedValues),
            },
          ],
        ]),
      );
      const newer = second.results.get(id);
      // If either reply omitted this thread, leave it eligible for a later observation.
      return {
        results: newer ? new Map([[id, mergeObserverResults(older, newer)]]) : new Map(),
        usage: addUsage(first.usage, second.usage),
        providerMetadata: second.providerMetadata ?? first.providerMetadata,
      };
    }
    let parsed = parseMultiThreadObserverOutput(result.text, batchExtractors);
    let retriedDueToDegenerate = false;

    if (parsed.degenerate) {
      omDebug(
        `[OM:callMultiThreadObserver] degenerate repetition detected, retrying once. ${describeDegenerateOutput(result.text, 2000)}`,
      );
      result = await doGenerate();
      parsed = parseMultiThreadObserverOutput(result.text, batchExtractors);
      retriedDueToDegenerate = true;
      if (parsed.degenerate) {
        omDebug(
          `[OM:callMultiThreadObserver] degenerate repetition on retry, failing. ${describeDegenerateOutput(result.text, 2000)}`,
        );
        throw new OmModelExecutionError(
          'observer-model',
          new Error(
            `Multi-thread observer produced degenerate output after retry. ${describeDegenerateOutput(result.text)}`,
          ),
        );
      }
    }

    // Checked after the repetition retry, whose reply can be blank too.
    if (!result.text.trim() || /^\s*<observations>\s*<\/observations>\s*$/i.test(result.text)) {
      return {
        results: new Map(threadOrder.map(id => [id, { observations: '' }])),
        usage: result.totalUsage ?? result.usage,
        providerMetadata: result.providerMetadata,
      };
    }

    const structuredExtractionByThread = new Map<string, Awaited<ReturnType<typeof extractStructuredValues>>>();

    const aggregatedExtractedValues = mergeExtractedValues(
      ...Array.from(parsed.threads, ([threadId, threadResult]) =>
        mergeExtractedValues(threadResult.extractedValues, structuredExtractionByThread.get(threadId)?.values),
      ),
    );
    const aggregatedExtractionFailures = mergeExtractionFailures(
      ...Array.from(parsed.threads, ([threadId, threadResult]) =>
        mergeExtractionFailures(threadResult.extractionFailures, structuredExtractionByThread.get(threadId)?.failures),
      ),
    );
    const aggregatedBuiltIns = getBuiltInExtractedValues(aggregatedExtractedValues);
    const systemPrompt = buildObserverSystemPrompt(
      true,
      this.observationConfig.instruction,
      this.observationConfig.threadTitle,
      batchExtractors,
    );
    this.lastExchange = {
      systemPrompt,
      observerMessages,
      rawOutput: result.text,
      parsedResult: {
        observations: Array.from(parsed.threads.values())
          .map(t => t.observations)
          .join('\n'),
        currentTask: aggregatedBuiltIns.currentTask,
        suggestedContinuation: aggregatedBuiltIns.suggestedContinuation,
        threadTitle:
          aggregatedBuiltIns.threadTitle ??
          Array.from(parsed.threads.values())
            .map(t => t.threadTitle)
            .filter(Boolean)
            .join(', '),
        extractedValues: aggregatedExtractedValues,
        extractionFailures: aggregatedExtractionFailures,
        degenerate: parsed.degenerate,
      },
      model: String(resolvedModel.model),
      inputTokens,
      isMultiThread: true,
      retriedDueToDegenerate,
    };

    const results = new Map<string, MultiThreadObserverResult>();
    for (const [threadId, threadResult] of parsed.threads) {
      const structuredExtraction = structuredExtractionByThread.get(threadId);
      const extractedValues = mergeExtractedValues(threadResult.extractedValues, structuredExtraction?.values);
      const extractionFailures = mergeExtractionFailures(
        threadResult.extractionFailures,
        structuredExtraction?.failures,
      );
      const builtIns = getBuiltInExtractedValues(extractedValues);
      results.set(threadId, {
        observations: threadResult.observations,
        currentTask: builtIns.currentTask ?? threadResult.currentTask,
        suggestedContinuation: builtIns.suggestedContinuation ?? threadResult.suggestedContinuation,
        threadTitle: builtIns.threadTitle ?? threadResult.threadTitle,
        extractedValues,
        extractionFailures,
        extractors: batchExtractors,
      });
    }

    const usage = result.totalUsage ?? result.usage;

    return {
      results,
      usage: usage
        ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens }
        : undefined,
      providerMetadata: result.providerMetadata,
    };
  }
}

/**
 * A reply with text but nothing the parser recognises (e.g. a refusal like
 * "I can't help with that") parses to zero observations. Committing it would drop
 * the observed messages the same way an empty reply does, so it gets the same retry.
 * Degenerate replies pass through; the degenerate retry handles them.
 */
function assertRecognizedObserverOutput<T extends { text: string }>(
  output: T,
  label: string,
  isRecognized: (text: string) => boolean,
  logFailure: (error: unknown) => void,
  span?: AnySpan,
): T {
  if (output.text.trim() && !isRecognized(output.text)) {
    const error = new OmEmptyResponseError(label, 'no observations');
    logFailure(error);
    throw new OmModelExecutionError('observer-model', error, span);
  }
  return output;
}

function hasSingleThreadObserverContent(text: string, extractors: readonly Extractor<any>[]): boolean {
  if (/^[ \t]*<observations>/im.test(text)) return true;
  const parsed = parseObserverOutput(text, extractors);
  // Every reply without a required section records a failure for it, so a refusal would
  // otherwise count as content and skip the retry.
  const requiredSlugs = new Set(
    extractors.filter(extractor => extractor.mode === 'inline' && extractor.required).map(extractor => extractor.slug),
  );
  return Boolean(
    parsed.degenerate ||
    parsed.observations ||
    parsed.currentTask ||
    parsed.suggestedContinuation ||
    parsed.threadTitle ||
    Object.keys(parsed.extractedValues ?? {}).length ||
    parsed.extractionFailures?.some(failure => !requiredSlugs.has(failure.slug)),
  );
}

/**
 * Multi-thread replies carry every recognised section inside `<thread>` blocks, so a reply
 * with no block for any requested thread has nothing to record.
 */
function hasMultiThreadObserverContent(
  text: string,
  extractors: readonly Extractor<any>[],
  threadOrder: readonly string[],
): boolean {
  if (/^\s*<observations>\s*<\/observations>\s*$/i.test(text)) return true;
  const parsed = parseMultiThreadObserverOutput(text, extractors);
  return Boolean(parsed.degenerate || threadOrder.some(threadId => parsed.threads.has(threadId)));
}

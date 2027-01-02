import { APICallError } from '@internal/ai-sdk-v5';
import { MastraFGAPermissions } from '../../../auth/ee';
import type { MastraFGAPermissionInput } from '../../../auth/ee';
import { MastraError, ErrorDomain, ErrorCategory } from '../../../error';
import { providerErrorLogArgs, providerModelId, singleLineLogText } from '../../../error/provider-error';
import { getModelMethodFromAgentMethod } from '../../../llm/model/model-method-from-agent';
import type { ModelLoopStreamArgs, ModelMethodType } from '../../../llm/model/model.loop.types';
import {
  CONTINUATION_STOP_CAUSE_KEY,
  DELEGATION_FAILURE_KEY,
  FAILED_STEP_USAGE_KEY,
  UPSTREAM_ERROR_MODEL_KEY,
} from '../../../loop/run-scope-keys';
import { agentLoopTermination, executionFailureTermination } from '../../../loop/shared/execution-outcome';
import type { MastraMemory } from '../../../memory/memory';
import { isObservationalMemoryEnabled, parseMemoryRequestContext } from '../../../memory/types';
import type { MemoryConfigInternal } from '../../../memory/types';
import { createObservabilityContext } from '../../../observability';
import type { Span, SpanType } from '../../../observability';
import { compactStopReasonContext } from '../../../observability/outcome-schema';
import { StructuredOutputProcessor } from '../../../processors';
import type { RequestContext } from '../../../request-context';
import type { StepTripwireData, MastraOnFinishCallbackContext } from '../../../stream/types';
import type { Step } from '../../../workflows/step';
import type { InnerAgentExecutionOptions } from '../../agent.types';
import type { MastraDBMessage, MessageList } from '../../message-list';
import {
  addRunHookUsage,
  fireRunHooks,
  runHookError,
  runHookEventId,
  runHookLevels,
  runHookToolCalls,
  runHookToolResults,
  runHookUsage,
} from '../../run-hooks';
import type { RunHookEvent, RunHookUsage } from '../../run-hooks';
import type { SaveQueueManager } from '../../save-queue';
import { undoSavedResponseMessages } from '../../save-queue/undo-saved-response-messages';
import type { StoredPlainRun } from '../../thread-hold/stored-plain-run';
import { agentThreadStreamRuntime } from '../../thread-stream-runtime';
import { getModelOutputForTripwire } from '../../trip-wire';
import type { AgentMethodType } from '../../types';
import { isSupportedLanguageModel } from '../../utils';
import { applyClientToolModelOutput, fireClientToolOutputHooks } from './client-tool-output-hooks';
import type { PrepareStreamRunScope } from './run-scope';
import {
  CONVERTED_TOOLS_KEY,
  INITIAL_SIGNAL_ECHOES_KEY,
  LOOP_OPTIONS_KEY,
  MESSAGE_LIST_KEY,
  PROCESSOR_STATES_KEY,
} from './run-scope-keys';
import type { AgentCapabilities, PrepareMemoryStepOutput, PrepareToolsStepOutput } from './schema';

interface MapResultsStepOptions<OUTPUT = undefined> {
  capabilities: AgentCapabilities;
  options: InnerAgentExecutionOptions<OUTPUT>;
  resourceId?: string;
  threadId?: string;
  runId: string;
  requestContext: RequestContext;
  memory?: MastraMemory;
  memoryConfig?: MemoryConfigInternal;
  agentSpan?: Span<SpanType.AGENT_RUN>;
  agentId: string;
  agentVersionId?: string;
  resolvedScopes?: string[];
  methodType: AgentMethodType;
  saveQueueManager?: SaveQueueManager;
  authorizeMemory: (permission: MastraFGAPermissionInput, threadId: string) => Promise<void>;
  storedRun?: StoredPlainRun;
  sharesRunId?: boolean;
  runScope: PrepareStreamRunScope<OUTPUT>;
  /** The usage a resumed run had counted before it suspended, from its saved stream state. */
  resumedUsage?: RunHookUsage;
}

export function createMapResultsStep<OUTPUT = undefined>({
  capabilities,
  options,
  resourceId,
  threadId: threadIdFromArgs,
  runId,
  requestContext,
  memory,
  memoryConfig,
  agentSpan,
  agentId,
  agentVersionId,
  resolvedScopes,
  methodType,
  saveQueueManager,
  authorizeMemory,
  storedRun,
  sharesRunId,
  runScope,
  resumedUsage,
}: MapResultsStepOptions<OUTPUT>): Step<
  string,
  unknown,
  {
    'prepare-tools-step': PrepareToolsStepOutput;
    'prepare-memory-step': PrepareMemoryStepOutput;
  },
  ModelLoopStreamArgs<any, OUTPUT>
>['execute'] {
  return async ({ inputData, bail }) => {
    const memoryData = inputData['prepare-memory-step'];

    // Class instances written to runScope by upstream steps. These never travel
    // through inputData because the evented engine JSON-serializes step outputs.
    const messageList = runScope.getOrThrow(MESSAGE_LIST_KEY);
    const convertedTools = runScope.get(CONVERTED_TOOLS_KEY);

    let threadCreatedByStep = false;

    // Output only ever merges into the latest message, so that is the only earlier-turn message
    // snapshotted for undoSavedResponseMessages, after client tool output mapping has enriched it.
    let earlierTurnSnapshot: MastraDBMessage | undefined;
    let onErrorReported = false;

    const ensureThreadExists = async () => {
      if (!memoryData.threadExists && !threadCreatedByStep && memory && memoryData.thread) {
        await memory.createThread({
          threadId: memoryData.thread?.id,
          title: memoryData.thread?.title,
          metadata: memoryData.thread?.metadata,
          resourceId: memoryData.thread?.resourceId,
          memoryConfig,
        });

        threadCreatedByStep = true;
      }
    };

    // Run hooks fire where the per-call callbacks do; this engine runs every step in this process.
    const runHooks = runHookLevels(capabilities.mastra, capabilities.agent, requestContext);
    const runHookEvent = (kind: string): RunHookEvent => ({
      eventId: runHookEventId(runId, kind, globalThis.crypto.randomUUID()),
      mastra: capabilities.mastra,
      agentId,
      runId,
      threadId: memoryData.thread?.id ?? threadIdFromArgs,
      resourceId,
      requestContext,
    });
    // Undefined until a step is counted.
    let runUsage: RunHookUsage | undefined = resumedUsage;
    let errorReported = false;
    let abortReported = false;
    let abortReport: Promise<void> | undefined;
    const reportAbort = async () => {
      // A run that failed at its deadline ended there; a caller abort after that doesn't end it again.
      if (abortReported || errorReported) return;
      abortReported = true;
      const event = { ...runHookEvent('abort'), eventId: runHookEventId(runId, 'abort') };
      await fireRunHooks(runHooks, 'onAbort', event, capabilities.logger);
    };
    const reportError = async (error: unknown) => {
      // A run the caller aborted ended there; a deadline its own onAbort outlasted doesn't fail it again.
      if (errorReported || abortReported) return;
      errorReported = true;
      // The failed step's usage is added to runUsage only after onError returns. A step that
      // reported no usage adds nothing; it must not leave earlier totals unknown.
      const failedStepUsage = runHookUsage(runScope.get(FAILED_STEP_USAGE_KEY));
      const totalUsage = Object.keys(failedStepUsage).length
        ? addRunHookUsage(runUsage, failedStepUsage)
        : (runUsage ?? {});
      await fireRunHooks(
        runHooks,
        'onError',
        {
          ...runHookEvent('error'),
          error: runHookError(error),
          ...(Object.keys(failedStepUsage).length ? { usage: failedStepUsage } : {}),
          totalUsage,
        },
        capabilities.logger,
      );
    };

    const result = {
      ...options,
      agentId,
      agentVersionId,
      resolvedScopes,
      tools: convertedTools,
      runId,
      temperature: options.modelSettings?.temperature,
      toolChoice: options.toolChoice,
      thread: memoryData.thread,
      threadId: memoryData.thread?.id ?? threadIdFromArgs,
      resourceId,
      requestContext,
      messageList,
      onStepFinish: async (props: any) => {
        // When OM is enabled saving per step corrupts things because OM handles its own saving
        // A call-level OM opt-in counts only if it is still on after merging with the Memory instance's config.
        const shouldSavePerStep =
          options.savePerStep &&
          !(
            isObservationalMemoryEnabled(memoryConfig?.observationalMemory) &&
            isObservationalMemoryEnabled(
              (memory ? memory.getMergedThreadConfig(memoryConfig) : memoryConfig)?.observationalMemory,
            )
          );
        if (shouldSavePerStep && !memoryConfig?.readOnly) {
          if (memoryData.thread?.id) {
            await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE, memoryData.thread.id);
          }
          await ensureThreadExists();

          if (saveQueueManager && memoryData.thread?.id) {
            await saveQueueManager.flushMessages(messageList, memoryData.thread.id, memoryConfig);
          }
        }

        const usage = runHookUsage(props.usage);
        runUsage = addRunHookUsage(runUsage, usage);
        // A failed step is reported by onError, which has already fired.
        if (props.finishReason !== 'error') {
          await fireRunHooks(
            runHooks,
            'onStepFinish',
            {
              ...runHookEvent('step-finish'),
              finishReason: props.finishReason ?? 'unknown',
              text: props.text ?? '',
              toolCalls: runHookToolCalls(props.toolCalls),
              toolResults: runHookToolResults(props.toolResults),
              usage,
              totalUsage: { ...runUsage },
              ...(props.model && { model: { provider: props.model.provider, modelId: props.model.modelId } }),
            },
            capabilities.logger,
          );
        }

        return options.onStepFinish?.({ ...props, runId });
      },
      ...(memoryData.tripwire && {
        tripwire: memoryData.tripwire,
      }),
    };

    // Check for tripwire and return early if triggered
    if (result.tripwire) {
      try {
        const agentModel = await capabilities.getModel({ requestContext: result.requestContext! });

        if (!isSupportedLanguageModel(agentModel)) {
          throw new MastraError({
            id: 'MAP_RESULTS_STEP_UNSUPPORTED_MODEL',
            domain: ErrorDomain.AGENT,
            category: ErrorCategory.USER,
            text: 'Tripwire handling requires a v2/v3 model',
          });
        }

        const modelOutput = await getModelOutputForTripwire<OUTPUT>({
          tripwire: memoryData.tripwire!,
          runId,
          ...createObservabilityContext({ currentSpan: agentSpan }),
          options: options,
          model: agentModel,
          messageList,
        });

        // End the whole tree with tripwire information; descendants close
        // without inheriting the terminal output
        agentSpan?.end({
          ...agentLoopTermination({ tripwire: memoryData.tripwire }),
          endTree: true,
          output: { tripwire: memoryData.tripwire },
          attributes: {
            tripwireAbort: {
              reason: memoryData.tripwire?.reason,
              processorId: memoryData.tripwire?.processorId,
              retry: memoryData.tripwire?.retry,
              metadata: memoryData.tripwire?.metadata,
            },
          },
        });

        return bail(modelOutput);
      } catch (error) {
        // Record the error with tripwire context so failures aren't masked,
        // then end the whole span tree. Rejections are not guaranteed to be
        // Error instances; MastraError extracts a usable message from any
        // cause shape.
        const spanError =
          error instanceof Error
            ? error
            : new MastraError(
                {
                  id: 'AGENT_TRIPWIRE_FALLBACK_FAILED',
                  domain: ErrorDomain.AGENT,
                  category: ErrorCategory.SYSTEM,
                  details: { runId },
                },
                error,
              );
        agentSpan?.error({
          ...executionFailureTermination(spanError),
          error: spanError,
          endTree: true,
          attributes: {
            tripwireAbort: {
              reason: memoryData.tripwire?.reason,
              processorId: memoryData.tripwire?.processorId,
              retry: memoryData.tripwire?.retry,
              metadata: memoryData.tripwire?.metadata,
            },
          },
        });
        throw error;
      }
    }

    // Client-executed tool results arrive as trailing tool-role input messages on
    // a follow-up request (the browser ran the tool and re-invoked the agent).
    // The tool already resolved on the client, so fire `onOutput` for matching
    // execute-less tools. This runs after the tripwire check on purpose: a
    // request rejected by input processors must not trigger hook side effects.
    await fireClientToolOutputHooks({
      messages: options.messages,
      tools: convertedTools,
      abortSignal: options.abortSignal,
      logger: capabilities.logger,
    });

    // Apply server-defined toModelOutput to those same client-executed results.
    // This enriches the ingested MessageList parts (not options.messages — the
    // list converted its own copies in prepare-memory) so prompt conversion
    // restores the mapped output.
    await applyClientToolModelOutput({
      messageList,
      tools: convertedTools,
      logger: capabilities.logger,
    });

    const latestMessage = messageList.get.all.db().at(-1);
    earlierTurnSnapshot = latestMessage?.role === 'assistant' ? structuredClone(latestMessage) : undefined;

    // Resolve output processors - overrides replace user-configured but auto-derived (memory) are kept
    let effectiveOutputProcessors = capabilities.outputProcessors
      ? typeof capabilities.outputProcessors === 'function'
        ? await capabilities.outputProcessors({
            requestContext: result.requestContext!,
            overrides: options.outputProcessors,
          })
        : options.outputProcessors || capabilities.outputProcessors
      : options.outputProcessors || [];

    // Handle structuredOutput option by creating an StructuredOutputProcessor
    // Only create the processor if a model is explicitly provided
    if (options.structuredOutput?.model) {
      const structuredProcessor = new StructuredOutputProcessor({
        ...options.structuredOutput,
        logger: capabilities.logger,
      });
      if (capabilities.mastra) {
        structuredProcessor.__registerMastra(capabilities.mastra);
      }
      if (options.structuredOutput.useAgent) {
        structuredProcessor.setAgent(capabilities.agent);
      }
      effectiveOutputProcessors = effectiveOutputProcessors
        ? [...effectiveOutputProcessors, structuredProcessor]
        : [structuredProcessor];
    }

    // Resolve input processors - overrides replace user-configured but auto-derived (memory, skills) are kept
    const effectiveInputProcessors = capabilities.inputProcessors
      ? typeof capabilities.inputProcessors === 'function'
        ? await capabilities.inputProcessors({
            requestContext: result.requestContext!,
            overrides: options.inputProcessors,
          })
        : options.inputProcessors || capabilities.inputProcessors
      : options.inputProcessors || [];

    // Resolve error processors once per run. The request lane below reuses this list, so a
    // dynamic resolver runs a single time and both lanes share the same instances.
    // `hasConfiguredErrorProcessors` reports whether the caller configured error processors
    // themselves (constructor or call-time), excluding the framework's default stability
    // processors. It gates the implicit retry-cap warning in resolveMaxProcessorRetries — the
    // defaults self-limit, so warning about them is noise on every bare agent.
    const { errorProcessors: effectiveErrorProcessors, hasConfiguredErrorProcessors } = capabilities.errorProcessors
      ? typeof capabilities.errorProcessors === 'function'
        ? await capabilities.errorProcessors({
            requestContext: result.requestContext!,
            overrides: options.errorProcessors,
          })
        : {
            errorProcessors: options.errorProcessors || capabilities.errorProcessors,
            hasConfiguredErrorProcessors: (options.errorProcessors || capabilities.errorProcessors).length > 0,
          }
      : {
          errorProcessors: options.errorProcessors || [],
          hasConfiguredErrorProcessors: !!options.errorProcessors?.length,
        };

    const effectiveLLMRequestInputProcessors = capabilities.llmRequestInputProcessors
      ? typeof capabilities.llmRequestInputProcessors === 'function'
        ? await capabilities.llmRequestInputProcessors({
            requestContext: result.requestContext!,
            overrides: options.inputProcessors,
            errorOverrides: effectiveErrorProcessors,
          })
        : options.inputProcessors || capabilities.llmRequestInputProcessors
      : effectiveInputProcessors;

    const modelMethodType: ModelMethodType = getModelMethodFromAgentMethod(methodType);

    const loopOptions = {
      tracingScope: runScope,
      methodType: modelMethodType,
      agentId,
      agentVersionId,
      resolvedScopes,
      requestContext: result.requestContext!,
      actor: options.actor,
      mcp: options.mcp,
      ...createObservabilityContext({ currentSpan: agentSpan }),
      agentRunSpan: agentSpan,
      onTracingTerminalError: (error: Error) => {
        agentSpan?.error({ error, ...executionFailureTermination(error), endTree: true });
      },
      onTracingTripwire: (tripwire: StepTripwireData, text: string) => {
        agentSpan?.end({ ...agentLoopTermination({ tripwire }), output: { text }, endTree: true });
      },
      runId,
      toolChoice: result.toolChoice,
      tools: result.tools,
      resourceId: result.resourceId,
      threadId: result.threadId,
      stopWhen: result.stopWhen,
      maxSteps: result.maxSteps,
      providerOptions: result.providerOptions,
      includeRawChunks: options.includeRawChunks,
      experimentalTransform: options.experimentalTransform,
      hideSignals: options.hideSignals,
      options: {
        ...(options.prepareStep && { prepareStep: options.prepareStep }),
        // The deadline pass saves the turn through MessageHistory, so it needs write access. Check the
        // thread MessageHistory will write to: it reads the request context first, and can save
        // without a Memory instance or a thread option.
        beforeDeadlineSave: async () => {
          // Called in the same tick in which the output copies the transcript.
          storedRun?.fixTranscript();
          const memoryContext = parseMemoryRequestContext(requestContext);
          // A read-only run saves nothing at the deadline. MessageHistory only reads the request
          // context's config, so a per-run readOnly has to stop the pass here.
          if (memoryConfig?.readOnly || memoryContext?.memoryConfig?.readOnly) return false;
          // MessageHistory creates the request context's thread, but the saved rows keep the thread
          // they were added under, so check every thread the pass can write. This is strict on purpose:
          // a denial on any of them skips the whole save, even if another thread would have been allowed.
          const threadIds = new Set(
            [memoryContext?.thread?.id, memoryData.thread?.id, result.threadId].filter((id): id is string => !!id),
          );
          for (const threadId of threadIds) {
            await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE, threadId);
          }
        },
        // Like the finish path, a tripwire at the deadline removes what was already saved. Undo from the
        // deadline turn: it holds the streamed text a processor before the tripwire may have saved.
        onDeadlineTripwire: (turn: MessageList) =>
          undoSavedResponseMessages({
            memory,
            threadId: memoryData.thread?.id ?? threadIdFromArgs,
            memoryConfig,
            messageList: turn,
            saveQueueManager,
            earlierTurnSnapshot,
            logger: capabilities.logger,
            runId,
          }),
        onFinish: async (payload: any, context?: MastraOnFinishCallbackContext) => {
          if (payload.finishReason === 'error') {
            const provider = payload.model?.provider;
            const modelId = payload.model?.modelId;
            const error =
              payload.error instanceof Error
                ? payload.error
                : new MastraError(
                    {
                      id: 'AGENT_STREAM_ERROR',
                      text:
                        payload.error == null
                          ? 'Agent stream finished with finishReason "error" but no error payload was provided'
                          : undefined,
                      domain: ErrorDomain.AGENT,
                      category: ErrorCategory.SYSTEM,
                      details: {
                        runId,
                        ...(provider && { provider }),
                        ...(modelId && { modelId }),
                      },
                    },
                    payload.error,
                  );
            const isUpstreamError = APICallError.isInstance(error);

            if (isUpstreamError) {
              // The finish payload can still name the configured model after a step override.
              const upstreamModel = runScope.get(UPSTREAM_ERROR_MODEL_KEY);
              const failedModel = upstreamModel?.error === error ? upstreamModel : payload.model;
              const providerInfo = failedModel?.provider ? ` from ${singleLineLogText(failedModel.provider, 100)}` : '';
              const requestedModelId = providerModelId(error) ?? failedModel?.modelId;
              const modelInfo = requestedModelId ? ` (model: ${singleLineLogText(requestedModelId, 100)})` : '';
              capabilities.logger.error(
                ...providerErrorLogArgs(`Upstream LLM API error${providerInfo}${modelInfo}`, error, runId),
              );
              capabilities.logger.debug('Upstream LLM API error details', { error, runId });
            } else {
              capabilities.logger.error('Error in agent stream', {
                error,
                runId,
                ...(provider && { provider }),
                ...(modelId && { modelId }),
              });
            }

            // Record the error, then end the whole span tree. Ending only the
            // root would orphan still-open descendants, and exporters that wait
            // for every span to finish (e.g. Datadog) retain the trace forever.
            agentSpan?.error({ error, ...executionFailureTermination(error), endTree: true });
            await reportError(error);
            // Failures after the model finished, like a memory save in an output processor, only arrive
            // here. Report them to the caller unless onError already saw this run fail.
            if (!onErrorReported) {
              onErrorReported = true;
              // A throwing caller callback must not replace the run's own failure.
              try {
                await options.onError?.({ error });
              } catch (callbackError) {
                capabilities.logger.error('onError callback threw', { error: callbackError });
              }
            }
            return;
          }

          if (payload.finishReason === 'suspended') {
            capabilities.onRunSuspended?.();
            agentSpan?.end({
              outcome: 'suspend',
              stopReason: payload.suspendReason === 'tool-call-approval' ? 'approval_required' : null,
              stopReasonContext:
                payload.suspendReason === 'tool-call-approval'
                  ? compactStopReasonContext('approval_required', {
                      toolName: payload.toolName,
                      toolCallId: payload.toolCallId,
                    })
                  : null,
              // The tool that requested suspension can still be executing. Its owner
              // must record completion or a later error instead of generic tree cleanup.
              output: {
                status: 'suspended',
                reason: payload.suspendReason,
                toolName: payload.toolName,
                toolCallId: payload.toolCallId,
              },
            });
            await fireRunHooks(
              runHooks,
              'onSuspend',
              {
                ...runHookEvent('suspend'),
                toolCallId: payload.toolCallId,
                toolName: payload.toolName,
                kind: payload.suspendReason === 'tool-call-approval' ? 'approval' : 'suspend',
              },
              capabilities.logger,
            );
            return;
          }

          const isStopped = options.abortSignal?.aborted === true && !storedRun?.claimLost.aborted;
          const aborted = payload.finishReason === 'aborted' || isStopped;

          if (aborted) {
            if (payload.finishReason === 'aborted') {
              agentSpan?.end({
                outcome: 'abort',
                stopReason: 'caller_cancelled',
                endTree: true,
                output: { status: 'aborted', reason: 'abort' },
              });
              // The aborted finish payload is synthetic; the caller already received onAbort.
              // The run's stream ends here, past its deadline's reach, so it waits for the abort report.
              await abortReport;
              return;
            }

            agentSpan?.end({ outcome: 'abort', stopReason: 'caller_cancelled', endTree: true });
            // Aborted after its last step: no loop iteration is left to report it.
            await reportAbort();
          } else {
            if (context?.outputResultTripwire) {
              await undoSavedResponseMessages({
                memory,
                threadId: memoryData.thread?.id ?? threadIdFromArgs,
                memoryConfig,
                messageList,
                saveQueueManager,
                earlierTurnSnapshot,
                logger: capabilities.logger,
                runId,
              });
            }

            try {
              const outputText =
                options.structuredOutput?.schema && payload.object != null
                  ? JSON.stringify(payload.object)
                  : payload.text || '';

              if (!memoryConfig?.readOnly && result.threadId) {
                await authorizeMemory(MastraFGAPermissions.MEMORY_WRITE, result.threadId);
              }
              await capabilities.executeOnFinish({
                termination: agentLoopTermination({
                  stopCause: runScope.get(CONTINUATION_STOP_CAUSE_KEY),
                  delegationFailure: runScope.get(DELEGATION_FAILURE_KEY),
                  finishReason: payload.finishReason,
                  tripwire: context?.outputResultTripwire ?? payload.tripwire,
                  maxSteps: options.maxSteps,
                }),
                result: payload,
                outputText,
                thread: result.thread,
                threadId: result.threadId,
                readOnlyMemory: memoryConfig?.readOnly,
                resourceId,
                memoryConfig,
                requestContext,
                agentSpan: agentSpan,
                runId,
                messageList,
                threadExists: memoryData.threadExists || threadCreatedByStep,
                structuredOutput: !!options.structuredOutput?.schema,
                overrideScorers: options.scorers,
                // Only streaming runs can deliver a `data-thread-title` chunk; `generate()` returns JSON.
                writer: modelMethodType === 'stream' ? context?.writer : undefined,
                abortSignal: options.abortSignal,
                onTitleGenerated: async (title: string) => {
                  const threadId = result.threadId;
                  if (threadId) {
                    await fireRunHooks(
                      runHooks,
                      'onTitleGenerated',
                      { ...runHookEvent('title'), threadId, title },
                      capabilities.logger,
                    );
                  }
                  await options.memory?.onTitleGenerated?.(title);
                },
                waitUntil: options.serverless?.waitUntil,
              });
            } catch (e) {
              capabilities.logger.error('Error saving memory on finish', {
                error: e,
                runId,
              });

              const spanError =
                e instanceof Error
                  ? e
                  : new MastraError(
                      {
                        id: 'AGENT_ON_FINISH_ERROR',
                        domain: ErrorDomain.AGENT,
                        category: ErrorCategory.SYSTEM,
                        details: { runId },
                      },
                      e,
                    );

              agentSpan?.error({ error: spanError, ...executionFailureTermination(spanError), endTree: true });
            }

            // The reply is saved. The next message must not wait for the caller's callbacks.
            await storedRun?.release('ended');
            await fireRunHooks(
              runHooks,
              'onFinish',
              {
                ...runHookEvent('finish'),
                finishReason: payload.finishReason ?? 'unknown',
                text: payload.text ?? '',
                totalUsage: payload.totalUsage ? runHookUsage(payload.totalUsage) : (runUsage ?? {}),
              },
              capabilities.logger,
            );
          }

          await options?.onFinish?.({
            ...payload,
            runId,
            messages: messageList.get.response.aiV5.model(),
            usage: payload.usage,
            totalUsage: payload.totalUsage,
          });
        },
        onStepFinish: result.onStepFinish,
        onChunk: options.onChunk,
        onError: async ({ error }: { error: Error | string }) => {
          onErrorReported = true;
          const spanError = error instanceof Error ? error : new Error(String(error));
          // Record the failure without preempting model usage/output finalization.
          // The stream owner notifies tracing separately if no finish will follow.
          agentSpan?.error({
            error: spanError,
            ...executionFailureTermination(error),
            endSpan: false,
          });
          await reportError(error);
          await options.onError?.({ error });
        },
        onAbort: async (event: { steps: any[]; text?: string }) => {
          // Nobody stopped the run, and onError reports it.
          if (storedRun?.claimLost.aborted) return;
          // The loop also calls onAbort when the run's deadline passes; that run failed, and onError reports it.
          // The run's deadline still runs while onAbort does, so a slow hook must not hold the run up.
          if (options.abortSignal?.aborted) abortReport = reportAbort();
          await options.onAbort?.(event);
        },
        abortSignal: options.abortSignal,
        stepOwner: options.stepOwner,
        whileSavingReply: <T>(save: () => Promise<T>) =>
          agentThreadStreamRuntime.whileSavingReply(options.stepOwner as AbortSignal | undefined, () =>
            storedRun ? storedRun.whileSavingReply(save) : save(),
          ),
        sharesRunId,
        ...(storedRun && {
          releaseThread: (outcome: 'ended' | 'parked') => storedRun.release(outcome),
          consumedSignalIds: () => storedRun.consumedSignalIds,
          claimLost: storedRun.claimLost,
        }),
      },
      activeTools: options.activeTools,
      structuredOutput: options.structuredOutput,
      inputProcessors: effectiveInputProcessors,
      llmRequestInputProcessors: effectiveLLMRequestInputProcessors,
      outputProcessors: effectiveOutputProcessors,
      errorProcessors: effectiveErrorProcessors,
      hasConfiguredErrorProcessors,
      modelSettings: {
        ...(options.modelSettings || {}),
      },
      messageList,
      initialSignalEchoes: runScope.get(INITIAL_SIGNAL_ECHOES_KEY),
      maxProcessorRetries: options.maxProcessorRetries,
      // IsTaskComplete scoring for supervisor patterns
      isTaskComplete: options.isTaskComplete,
      // Native goal config (agent-level): the in-loop goal step judges the
      // thread's active objective each qualifying iteration.
      goal: capabilities.agent.__getGoalConfig(),
      // Iteration hook for supervisor patterns
      onIterationComplete: options.onIterationComplete,
      processorStates: runScope.get(PROCESSOR_STATES_KEY),
      agent: capabilities.agent,
    };

    // Park the assembled (class-instance- and closure-laden) options on the
    // factory closure's runScope. stream-step reads from here; the workflow
    // engine never sees these non-JSON-safe refs in step inputs/outputs.
    runScope.set(LOOP_OPTIONS_KEY, loopOptions as ModelLoopStreamArgs<any, unknown>);

    return loopOptions;
  };
}

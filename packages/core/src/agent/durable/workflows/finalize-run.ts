import { isRestoredWorkerControllerContext } from '../../../agent-controller/worker-run-binding';
import { MastraFGAPermissions } from '../../../auth/ee';
import type { IMastraLogger } from '../../../logger';
import { noopLogger } from '../../../logger/noop-logger';
import { commitToolResult } from '../../../loop/shared/steps/tool-result-commit-core';
import { TOOL_ABORT_NOTICE } from '../../../loop/shared/tool-abort-grace';
import type { Mastra } from '../../../mastra';
import type { MastraMemory } from '../../../memory/memory';
import { createObservabilityContext } from '../../../observability';
import type { TracingContext } from '../../../observability';
import type { OutputResult } from '../../../processors';
import { StructuredOutputProcessor } from '../../../processors/processors/structured-output';
import { ProcessorRunner } from '../../../processors/runner';
import { RequestContext, withoutLiveRequestKeys } from '../../../request-context';
import { toStandardSchema } from '../../../schema';
import {
  clearStepPartIndexes,
  findIterationOffsetInParts,
  isFeedbackContinuation,
  findStepPartBoundaries,
  persistProcessorDataChunk,
  reconcileBufferedStepTexts,
  resolveMessageText,
  resolveOutputMessageSkippingCompletionChecks,
  resolveProcessorWriterMessageId,
} from '../../../stream/base/output';
import { createOutputHandler } from '../../../stream/base/output-format-handlers';
import type { ChunkType, StepTripwireData } from '../../../stream/types';
import type { Agent } from '../../agent';
import { convertMessages, coreContentToString, MessageList } from '../../message-list';
import type { SerializedMessageListState } from '../../message-list/state';
import { isTerminalToolInvocationState } from '../../message-list/utils/tool-invocation-state';
import { persistPartialTurn } from '../../save-queue/persist-partial-turn';
import { undoSavedResponseMessages } from '../../save-queue/undo-saved-response-messages';
import { restoreRunAgentScopes } from '../../scopes';
import { TripWire } from '../../trip-wire';
import type { StructuredOutputOptions } from '../../types';
import { isDurableAgentLike } from '../../types';
import { assertExecutionOwned, isExecutionFenceError } from '../execution-fence';
import { authorizeDurableMemory, getDurableMemoryAuthorizationChecks } from '../memory-fga';
import { getLiveRunRequestContext, getRunRegistryEntry } from '../run-registry';
import { toLiveStructuredOutputSchema } from '../structured-output-null-transform';
import type { AgentFinishEventData, DurableAgenticWorkflowInput, RunRegistryEntry } from '../types';
import { leavesOutputProcessorsToCaller } from '../utils/call-output-processors';
import { installOutputProcessors } from '../utils/output-pipeline';
import { resolveRuntimeDependencies } from '../utils/resolve-runtime';
import { foldBackgroundResults } from './shared/background-results';
import { hydrateMessageListState } from './shared/message-list-state';

type GenerateThreadTitleArgs = Parameters<NonNullable<RunRegistryEntry['generateThreadTitle']>>[0];
type AnyAgent = Agent<any, any, any, any>;

export interface DurableFinishSideEffectsOptions {
  runId: string;
  initData: DurableAgenticWorkflowInput;
  messageListState: SerializedMessageListState;
  mastra?: Mastra;
  requestContext?: RequestContext;
  tracingContext?: TracingContext;
  logger?: IMastraLogger;
  outputResult?: OutputResult;
  /**
   * The current response message id. Signals, goals and isTaskComplete rotate it during
   * the run, so `initData.messageId` can name an earlier reply. Defaults to that id.
   */
  messageId?: string;
  /**
   * Set when a chunk hook (`processToolResult` or `processOutputStream`) aborted the run mid-stream.
   * Its tripwire chunk was already published, so unlike the `tripwire` this function returns it is
   * not emitted again. It carries the hook's `persist`, which decides here whether the turn is
   * rolled back or kept.
   */
  chunkTripwire?: StepTripwireData;
}

export interface DurableFinishSideEffectsResult {
  messageListState: SerializedMessageListState;
  finishMessages?: AgentFinishEventData['messages'];
  rewrittenStepTexts?: string[];
  outputText: string;
  /**
   * True when processOutputResult changed `outputText`, including emptying it. Only then should
   * callers apply `outputText` to the run's last step: otherwise the step's own text stands,
   * e.g. the narration of a final tool step whose last message has no text.
   */
  outputTextChanged: boolean;
  titleGeneration?: Promise<void>;
  /**
   * Set when this stream() run should emit a `data-thread-title` chunk (`generateTitle.emitEvent`).
   * Resolves with the saved title, or undefined when none was generated. Callers await it
   * before FINISH so the chunk lands first, matching the in-process loop.
   */
  titleForStream?: Promise<string | undefined>;
  /** Chunks from the `structuredOutput.model` structuring pass, to publish before FINISH. */
  structuredOutputChunks?: ChunkType[];
  /** The validated `structuredOutput` object, when the run asked for one. */
  object?: unknown;
  /**
   * Chunks output processors wrote with `writer.custom()` in processOutputResult. Publish them
   * marked output-processed, after `structuredOutputChunks` and before the tripwire or FINISH,
   * matching the in-process loop.
   */
  outputResultChunks?: ChunkType[];
  /**
   * Set when an output processor aborted in `processOutputResult`. The aborted reply is rolled back
   * unless the processor passed `persist: 'partial'`, which keeps what the run already saved.
   */
  tripwire?: {
    reason: string;
    processorId?: string;
    retry?: boolean;
    metadata?: unknown;
    persist?: 'none' | 'partial';
  };
}

function mergeRequestContextForFinalization(
  entries: Record<string, unknown> | undefined,
  fallback: RequestContext | undefined,
  liveRunContext: RequestContext | undefined,
  scopeGrant: unknown,
): RequestContext {
  if (liveRunContext) {
    restoreRunAgentScopes(liveRunContext, scopeGrant, true);
    return liveRunContext;
  }

  const restored = new RequestContext<unknown>(fallback?.entries());
  // The snapshot's token and signed-in user belong to whoever started the run;
  // the live ones in `fallback` are kept.
  const controller = fallback?.get('controller');
  for (const [key, value] of Object.entries(withoutLiveRequestKeys(entries ?? {}))) {
    if (key === 'controller' && isRestoredWorkerControllerContext(controller)) continue;
    restored.set(key, value);
  }
  restoreRunAgentScopes(restored, scopeGrant);
  return restored;
}

function resolveOutputText(messageList: MessageList): string {
  const responseMessages = messageList.get.response.db();
  const hasCompletionCheckMessages = responseMessages.some(message => message.content?.metadata?.completionResult);
  if (hasCompletionCheckMessages) {
    const lastRealMessage = responseMessages.findLast(message => !message.content?.metadata?.completionResult);
    const converted = lastRealMessage ? convertMessages([lastRealMessage]).to('AIV4.Core') : [];
    const lastConverted = converted.at(-1);
    return lastConverted ? coreContentToString(lastConverted.content) : '';
  }

  const converted = messageList.get.response.aiV4.core();
  const lastResponseMessage = converted.at(-1);
  return lastResponseMessage ? coreContentToString(lastResponseMessage.content) : '';
}

/**
 * Run the side effects that happen after the durable agentic loop reaches its
 * terminal state. Every durable engine calls this before emitting its finish
 * event so remote workers provide the same behavior as the built-in engine.
 *
 * The returned state is the SAME MessageList that output processors mutated
 * and memory persistence flushed. Callers must use it in their final output;
 * rebuilding from the pre-processor state would discard redactions and other
 * processOutputResult changes.
 */
export async function runDurableFinishSideEffects({
  runId,
  initData,
  messageListState,
  mastra,
  requestContext,
  tracingContext,
  logger,
  outputResult,
  chunkTripwire,
  messageId = initData.messageId,
}: DurableFinishSideEffectsOptions): Promise<DurableFinishSideEffectsResult> {
  const effectiveLogger = logger ?? mastra?.getLogger?.() ?? noopLogger;
  const durableState = initData.state;

  // A connect() worker has a separate process-local registry. Rebuild the
  // agent's runtime dependencies when the terminal step cannot see the
  // processor pipeline or the memory save queue prepared by stream().
  let registryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
  // resolveRuntimeDependencies only writes its rebuild back into the registry when it
  // rehydrated from Mastra, so an already-hydrated entry that was seeded without a save
  // queue would still be missing one afterwards. Keep what it returns and prefer that.
  let rebuiltSaveQueueManager: RunRegistryEntry['saveQueueManager'] | undefined;
  let rebuiltMemory: MastraMemory | undefined;
  // A call that passed its own outputProcessors holds them only in the process that prepared the run.
  // Elsewhere finalize runs no output processors, not even the agent's own, which the call replaced.
  const leavesOutputToCaller = leavesOutputProcessorsToCaller(initData.options, registryEntry, requestContext, runId);
  const needsProcessorRebuild = !leavesOutputToCaller && registryEntry?.outputProcessors === undefined;
  const needsMemoryRebuild = !!durableState?.threadId && !registryEntry?.saveQueueManager;
  if ((needsProcessorRebuild || needsMemoryRebuild) && mastra) {
    try {
      const resolved = await resolveRuntimeDependencies({
        mastra,
        runId,
        agentId: initData.agentId,
        // initData read back from a snapshot may keep saved messages as refs.
        input: { ...initData, messageListState },
        requestContext,
        logger: effectiveLogger,
      });
      rebuiltSaveQueueManager = resolved.saveQueueManager;
      rebuiltMemory = resolved.memory;
      registryEntry = getRunRegistryEntry(runId, mastra as Mastra | undefined);
    } catch (error) {
      // The full rebuild also lists what finalization never uses (input processors, tools), so its
      // failure alone does not fail a run whose answer is already computed; the output side is
      // rebuilt on its own below.
      effectiveLogger.error('[DurableAgent] Failed to rebuild finish-time dependencies', {
        agentId: initData.agentId,
        runId,
        error,
      });
    }
  }
  if (needsProcessorRebuild && mastra && registryEntry?.outputProcessors === undefined) {
    // Running on without the processors would skip processOutputResult and send its chunks
    // unprocessed, so a failure to list them (DurableProcessorRebuildError) fails the run instead.
    registryEntry =
      (await installOutputProcessors({ mastra, runId, input: initData, requestContext })) ?? registryEntry;
  }

  const effectiveRequestContext = mergeRequestContextForFinalization(
    initData.requestContextEntries,
    requestContext,
    getLiveRunRequestContext(registryEntry, runId, requestContext),
    durableState?.scopeGrant,
  );
  // Snapshots drop MastraMemory (it holds a live instance), but memory processors read
  // memoryConfig (e.g. readOnly) from it. Restore it from durable state when it's missing.
  if (!effectiveRequestContext.has('MastraMemory') && durableState?.threadId) {
    effectiveRequestContext.set('MastraMemory', {
      thread: { id: durableState.threadId },
      resourceId: durableState.resourceId,
      memoryConfig: durableState.memoryConfig,
    });
  }
  // Deserialize into the run's existing MessageList when there is one. MastraModelOutput
  // holds that instance and reads it during final processing, so swapping in a new one
  // would leave the stream reporting pre-processor messages.
  const messageList = (
    registryEntry?.messageList ??
    new MessageList({
      threadId: durableState?.threadId,
      resourceId: durableState?.resourceId,
    })
  ).deserialize(messageListState);
  if (registryEntry) {
    registryEntry.messageList = messageList;
  }
  // A background result that landed after the last background check is still a placeholder here.
  await foldBackgroundResults(registryEntry, messageList);

  // The caller-side MastraModelOutput only sees the finish event after this step has
  // persisted messages, and remote/recovered runs have no caller at all. Attach the
  // validated object here so the saved assistant message matches plain Agent output.
  // Like Agent, this runs before output processors so processors that persist the turn
  // themselves (observational memory) save the object too.
  // This mirrors StructuredOutputAccumulator's finalize, which the LLM step ran to publish the
  // object-result: truncated finishes never validate, and failures follow errorStrategy, so the
  // saved value matches that object-result, including its `metadata.fallback`. When the step built
  // it, a 'strict' failure already failed the step. Prefer the live config (keeps Zod refinements/transforms
  // and non-JSON fallback values). Remote and recovered runs only have the persisted config,
  // which is what cross-process observers use too.
  const structuredOutput = initData.options?.structuredOutput;
  const structuredOutputText = resolveOutputText(messageList);
  const liveStructuredOutput = registryEntry?.structuredOutput;
  const structuredOutputSchema =
    liveStructuredOutput?.schema ??
    (structuredOutput?.schema
      ? toLiveStructuredOutputSchema(structuredOutput.schema, structuredOutput.nullToUndefined)
      : undefined);
  let structuredOutputChunks: ChunkType[] | undefined;
  let object: unknown;
  // The structuring model reads tool calls and results too, so a tool-only answer still qualifies.
  const structuringParts = structuredOutput?.hasStructuringModel ? responseStreamParts(messageList) : undefined;
  if (structuredOutputSchema && (structuredOutputText.trim() || structuringParts?.length)) {
    const finishReason = outputResult?.finishReason;
    const truncated = finishReason === 'length' || finishReason === 'content-filter';
    const failed = finishReason === 'abort' || finishReason === 'error';
    const errorStrategy = liveStructuredOutput ? liveStructuredOutput.errorStrategy : structuredOutput?.errorStrategy;
    const fallbackValue = liveStructuredOutput ? liveStructuredOutput.fallbackValue : structuredOutput?.fallbackValue;
    let value: unknown;
    if (structuredOutput?.hasStructuringModel) {
      // Like Agent's StructuredOutputProcessor: the main model answered in text, so a
      // separate structuring model turns that answer into the object.
      const structuringModel = liveStructuredOutput?.model ?? structuredOutput.structuringModelConfig?.originalConfig;
      // Never structure partial text from an aborted or failed turn.
      if (structuringModel && !truncated && !failed) {
        structuredOutputChunks = await runStructuringPass({
          options: {
            ...(liveStructuredOutput ?? {}),
            schema: liveStructuredOutput?.schema ?? toStandardSchema(structuredOutput.schema!),
            model: structuringModel as any,
            instructions: liveStructuredOutput?.instructions ?? structuredOutput.instructions,
            jsonPromptInjection: liveStructuredOutput?.jsonPromptInjection ?? structuredOutput.jsonPromptInjection,
            errorStrategy,
            fallbackValue,
          } as StructuredOutputOptions<any>,
          mastra,
          agentId: initData.agentId,
          messageList,
          streamParts: structuringParts!,
          requestContext: effectiveRequestContext,
          logger: effectiveLogger,
        });
        const objectChunk = structuredOutputChunks.findLast(chunk => chunk.type === 'object-result');
        value = objectChunk?.type === 'object-result' ? objectChunk.object : undefined;
      } else if (!structuringModel) {
        effectiveLogger.warn('[DurableAgent] structuredOutput.model is not available on this worker', { runId });
      }
    } else {
      const result = truncated
        ? undefined
        : await createOutputHandler({ schema: structuredOutputSchema }).validateAndTransformFinal(structuredOutputText);
      value = result?.success ? result.value : errorStrategy === 'fallback' ? fallbackValue : undefined;
    }
    const lastAssistantMessage = messageList.get.response
      .db()
      .findLast(message => message.role === 'assistant' && !message.content?.metadata?.completionResult);
    // The caller of a failed or aborted run gets no object.
    object = failed ? undefined : value;
    // A structured-output failure ends the run with reason 'error' (D1), so the finish reason no longer
    // says the text was truncated or invalid. Like plain, a failed run saves no object.
    if (value !== undefined && lastAssistantMessage && finishReason !== 'error') {
      lastAssistantMessage.content.metadata = {
        ...lastAssistantMessage.content.metadata,
        structuredOutput: value,
      };
    }
  }

  // Output processors persist messages too (MessageHistory saves the response
  // in processOutputResult), so a superseded execution must stop here, before
  // either memory write path, and never reach the finish event (#23734). This
  // check uses the live `requestContext`: the snapshot entries never carry the
  // execution id.
  const assertOwned = () => assertExecutionOwned({ runId, agentId: initData.agentId, requestContext, mastra });
  await assertOwned();

  // A signal drained on the last allowed step rotates the id, then the loop stops before any
  // reply uses it. Attach data to the final reply instead of saving it as its own message.
  // Resolved before processors run so their own writes can't become the fallback.
  const responses = messageList.get.response.db();
  const replyMessageId = responses.some(message => message.id === messageId)
    ? messageId
    : (resolveOutputMessageSkippingCompletionChecks(messageList)?.id ?? messageId);

  // This step has no pubsub (remote engines call it too), so chunks are buffered for the
  // caller. Non-transient ones go into the MessageList now so the flush below saves them.
  const outputResultChunks: ChunkType[] = [];
  const outputResultWriter = {
    custom: async (
      data: { type: string; data?: unknown; transient?: boolean },
      writerOptions?: { messageId?: string },
    ) => {
      persistProcessorDataChunk(messageList, writerOptions?.messageId ?? replyMessageId, data);
      outputResultChunks.push(data as ChunkType);
    },
  };

  const outputTextBeforeProcessing = resolveOutputText(messageList);

  let rewrittenStepTexts: string[] | undefined;
  // Keep this MessageList for every later phase. ProcessorRunner applies
  // returned message arrays back onto it, including removals and replacements.
  if (!leavesOutputToCaller && registryEntry?.outputProcessors?.length) {
    try {
      let agent: AnyAgent | undefined = registryEntry.agent;
      if (!agent && mastra) {
        try {
          const registered = mastra.getAgentById(initData.agentId);
          agent = isDurableAgentLike(registered) && registered.agent !== registered ? registered.agent : registered;
        } catch {
          agent = undefined;
        }
      }

      const runner = new ProcessorRunner({
        inputProcessors: registryEntry.inputProcessors ?? [],
        outputProcessors: registryEntry.outputProcessors,
        errorProcessors: registryEntry.errorProcessors ?? [],
        logger: effectiveLogger,
        agentName: initData.agentName ?? initData.agentId,
        agent,
        processorStates: registryEntry.processorStates,
      });
      const steps = outputResult?.steps;
      const lastStep = steps?.at(-1);
      const feedbackContinuation = isFeedbackContinuation(messageList, steps);
      const reply = feedbackContinuation ? resolveOutputMessageSkippingCompletionChecks(messageList) : undefined;
      const parts = reply?.content.parts;
      const offset = parts ? findIterationOffsetInParts(parts, lastStep?.text) : undefined;
      const split =
        reply && offset !== undefined ? messageList.splitResponseMessageAtPartOffset(reply.id, offset) : undefined;
      const earlierSteps = split ? steps?.slice(0, -1).map(step => ({ ...step })) : undefined;
      const earlierReply = split
        ? messageList.get.response.db().find(msg => msg.id === split.earlierMessageId)
        : undefined;
      const earlierText = earlierReply ? resolveMessageText(earlierReply) : undefined;
      const earlierBoundaries = earlierSteps ? findStepPartBoundaries(earlierReply, earlierSteps) : undefined;
      try {
        await runner.runOutputProcessors(
          messageList,
          createObservabilityContext(tracingContext),
          effectiveRequestContext,
          0,
          outputResultWriter,
          outputResult,
        );
        if (split && earlierSteps && lastStep) {
          const processed = messageList.get.response.db();
          const earlier = processed.find(msg => msg.id === split.earlierMessageId);
          const resolved = resolveOutputMessageSkippingCompletionChecks(messageList);
          const current =
            resolved && resolved.id !== split.earlierMessageId
              ? resolved
              : processed.find(msg => msg.id === split.currentMessageId);
          reconcileBufferedStepTexts(
            earlierSteps,
            earlier ? resolveMessageText(earlier) : '',
            earlier,
            earlierBoundaries,
            earlierText,
          );
          const stepTexts = [...earlierSteps.map(step => step.text), current ? resolveMessageText(current) : ''];
          if (stepTexts.some((text, index) => text !== steps?.[index]?.text)) rewrittenStepTexts = stepTexts;
        }
      } finally {
        if (split) {
          clearStepPartIndexes(messageList.get.response.db());
          messageList.coalesceSplitResponseMessages(split.earlierMessageId, split.currentMessageId);
        }
      }
    } catch (error) {
      if (error instanceof TripWire) {
        const tripwireMemory = registryEntry?.memory ?? rebuiltMemory;
        const tripwireSaveQueueManager = registryEntry?.saveQueueManager ?? rebuiltSaveQueueManager;
        if (error.options?.persist === 'partial') {
          // The aborter asked to keep the run's messages instead of rolling them back. Check write
          // access first: this is a memory write like the save below, which insists on both ids.
          const keepResourceId =
            durableState?.resourceId ??
            (effectiveRequestContext.get('MastraMemory') as { resourceId?: string } | undefined)?.resourceId;
          if (!durableState?.threadId || !keepResourceId) {
            effectiveLogger.warn(
              '[DurableAgent] The blocked turn is not kept: no thread or resource id to authorize the save',
              { runId, threadId: durableState?.threadId },
            );
          } else {
            const keepThreadId = durableState.threadId;
            await persistPartialTurn({
              memory: tripwireMemory,
              threadId: keepThreadId,
              memoryConfig: durableState.memoryConfig,
              messageList,
              saveQueueManager: tripwireSaveQueueManager,
              authorize: async () => {
                await authorizeDurableMemory(getDurableMemoryAuthorizationChecks(registryEntry), {
                  mastra,
                  user: effectiveRequestContext.get('user'),
                  threadId: keepThreadId,
                  resourceId: keepResourceId,
                  agentId: initData.agentId,
                  requestContext: effectiveRequestContext,
                  permission: MastraFGAPermissions.MEMORY_WRITE,
                  actor: initData.options?.actor,
                });
                if (!durableState.threadExists) {
                  await tripwireMemory?.createThread?.({
                    threadId: keepThreadId,
                    resourceId: keepResourceId,
                    memoryConfig: durableState.memoryConfig,
                  });
                }
              },
              // The same fence the save below passes: a superseded execution must not write the
              // kept turn either (#23734), and losing the fence has to end the run here rather
              // than be logged — the normal save rethrows it for the same reason.
              beforePersist: assertOwned,
              rethrow: isExecutionFenceError,
              logger: effectiveLogger,
              runId,
            });
          }
        } else {
          // Match Agent: a tripwire rejects the answer, so skip persistence and title generation,
          // and remove any response messages this run already saved.
          await undoSavedResponseMessages({
            memory: tripwireMemory,
            threadId: durableState?.threadId,
            memoryConfig: durableState?.memoryConfig,
            messageList,
            saveQueueManager: tripwireSaveQueueManager,
            logger: effectiveLogger,
            runId,
          });
        }
        const outputText = resolveOutputText(messageList);
        return {
          messageListState: messageList.serialize(),
          outputText,
          outputTextChanged: outputText !== outputTextBeforeProcessing,
          outputResultChunks,
          tripwire: {
            reason: error.message,
            processorId: error.processorId,
            retry: error.options?.retry,
            metadata: error.options?.metadata,
            persist: error.options?.persist,
          },
        };
      }
      effectiveLogger.warn('[DurableAgent] Error running output processors', { runId, error });
      // Ordinary history can retry through the strict queue flush below. OM owns
      // its final write and skips that flush, so its failure must propagate here.
      if (durableState?.observationalMemory) throw error;
    }
  }

  // A chunk hook (`processToolResult` or `processOutputStream`) aborted the run mid-stream. The turn
  // is whole at this point, so apply the hook's policy the way the `processOutputResult` branch above
  // does: anything but `'partial'` removes the response messages the run already saved, including
  // rows earlier steps saved.
  if (chunkTripwire && chunkTripwire.persist !== 'partial') {
    await undoSavedResponseMessages({
      memory: registryEntry?.memory ?? rebuiltMemory,
      threadId: durableState?.threadId,
      memoryConfig: durableState?.memoryConfig,
      messageList,
      saveQueueManager: registryEntry?.saveQueueManager ?? rebuiltSaveQueueManager,
      logger: effectiveLogger,
      runId,
    });
    // Return before the save below, which would write the rolled-back reply straight back — the
    // same reason the `processOutputResult` branch above returns instead of falling through. Only
    // memory drops the turn; the text the caller already streamed is unchanged.
    const rolledBackText = resolveOutputText(messageList);
    return {
      messageListState: messageList.serialize(),
      outputText: rolledBackText,
      outputTextChanged: rolledBackText !== outputTextBeforeProcessing,
      outputResultChunks,
    };
  }

  // SaveQueueManager may reclassify flushed response messages as persisted
  // memory, so resolve the final response text before persistence runs.
  const outputText = resolveOutputText(messageList);
  const outputTextChanged = outputText !== outputTextBeforeProcessing;
  const finishMessages = {
    all: messageList.get.all.aiV5.model(),
    user: messageList.get.input.aiV5.model(),
    nonUser: messageList.get.response.aiV5.model(),
  };

  const saveQueueManager = registryEntry?.saveQueueManager ?? rebuiltSaveQueueManager;
  const memory = registryEntry?.memory ?? rebuiltMemory;
  const authorizeMemory =
    durableState?.threadId && durableState.resourceId
      ? (permission: Parameters<typeof authorizeDurableMemory>[1]['permission']) =>
          authorizeDurableMemory(getDurableMemoryAuthorizationChecks(registryEntry), {
            mastra,
            user: effectiveRequestContext.get('user'),
            threadId: durableState.threadId!,
            resourceId: durableState.resourceId!,
            agentId: initData.agentId,
            requestContext: effectiveRequestContext,
            permission,
            actor: initData.options?.actor,
          })
      : undefined;

  if (
    saveQueueManager &&
    memory &&
    durableState?.threadId &&
    durableState?.resourceId &&
    !durableState.observationalMemory &&
    !durableState.memoryConfig?.readOnly
  ) {
    await authorizeMemory!(MastraFGAPermissions.MEMORY_WRITE);
    if (!durableState.threadExists) await authorizeMemory!(MastraFGAPermissions.MEMORY_READ);
    try {
      if (!durableState.threadExists) {
        await memory.createThread?.({
          threadId: durableState.threadId,
          resourceId: durableState.resourceId,
          memoryConfig: durableState.memoryConfig,
        });
      }

      await saveQueueManager.flushMessages(messageList, durableState.threadId, durableState.memoryConfig, {
        beforePersist: assertOwned,
        throwOnError: true,
      });
    } catch (error) {
      if (isExecutionFenceError(error)) throw error;
      effectiveLogger.error('[DurableAgent] Error persisting messages', {
        runId,
        threadId: durableState.threadId,
        error,
      });
      throw error;
    }
  }

  let titleGeneration: Promise<void> | undefined;
  let titleForStream: Promise<string | undefined> | undefined;

  // Observational-memory runs are titled too, as with the regular Agent: the OM processor persists
  // the turn itself. The title write is update-only, so a thread deleted meanwhile stays deleted.
  if (durableState?.threadId && durableState?.resourceId && !durableState.memoryConfig?.readOnly) {
    const titleArgs: GenerateThreadTitleArgs = {
      threadId: durableState.threadId,
      resourceId: durableState.resourceId,
      memoryConfig: durableState.memoryConfig,
      messageListState: messageList.serialize(),
      requestContext: effectiveRequestContext,
      tracingContext,
    };

    const generateThreadTitle = registryEntry?.generateThreadTitle;
    const authorizeTitle = async () => {
      await authorizeMemory!(MastraFGAPermissions.MEMORY_READ);
      await authorizeMemory!(MastraFGAPermissions.MEMORY_WRITE);
    };
    // A denial fails a regular run's finalization, as its message save does. An OM run's turn is
    // already persisted, so a denied title is skipped rather than failing the completed turn.
    if (!durableState.observationalMemory) await authorizeTitle();
    const savedTitle = (async (): Promise<string | undefined> => {
      if (durableState.observationalMemory) await authorizeTitle();
      if (generateThreadTitle) {
        return generateThreadTitle(titleArgs);
      } else if (mastra) {
        const agent = mastra.getAgentById(initData.agentId);
        const titleMemory = memory ?? (await agent.getMemory({ requestContext: effectiveRequestContext }));
        if (titleMemory) {
          return generateDurableThreadTitle({ agent, memory: titleMemory, ...titleArgs });
        }
      }
      return undefined;
    })().catch(error => {
      effectiveLogger.warn('[DurableAgent] Error generating thread title', { runId, error });
      return undefined;
    });

    if (registryEntry?.streamThreadTitle) titleForStream = savedTitle;

    // The user callback runs after the title is saved but never holds FINISH.
    const onTitleGenerated = registryEntry?.onTitleGenerated;
    titleGeneration = savedTitle
      .then(async title => {
        if (title && onTitleGenerated) await onTitleGenerated(title);
      })
      .catch(error => {
        effectiveLogger.error('[DurableAgent] Error in onTitleGenerated callback', { runId, error });
      });
  }

  return {
    messageListState: messageList.serialize(),
    outputText,
    outputTextChanged,
    finishMessages,
    rewrittenStepTexts,
    titleGeneration,
    titleForStream,
    structuredOutputChunks,
    object,
    outputResultChunks,
  };
}

/**
 * What a total deadline saves: the steps that completed in time, plus the step in flight. A step cut off
 * mid-stream contributes the text it already streamed, which never reached the step processors. A step cut off
 * while its tools ran is kept whole, with the tool results that came back in time or during the deadline's grace
 * window and any call still running saved as aborted.
 */
export function deadlineMessageListState(
  entry: RunRegistryEntry,
  fallback: SerializedMessageListState,
): { messageListState: SerializedMessageListState; cutOffText?: string } {
  if (entry.streamedStepText) {
    return { messageListState: entry.completedStepsState ?? fallback, cutOffText: entry.streamedStepText.join('') };
  }
  const settled = entry.settledToolResults;
  if (settled?.length && entry.messageList) {
    // JSON round-trip: the live list keeps mutating, and its metadata can hold functions.
    const inFlight = new MessageList().deserialize(JSON.parse(JSON.stringify(entry.messageList.serialize())));
    for (const result of settled) {
      commitToolResult({
        messageList: inFlight,
        outcome: result.outcome,
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        toolArgs: result.args,
        approval: result.approval,
        providerMetadata: result.providerMetadata,
      });
    }
    // A sibling call still running past the grace window is saved as aborted, so the results
    // that did come back are not dropped with it.
    const unsettled = inFlight.get.response
      .db()
      .flatMap(message => message.content.parts ?? [])
      .filter(part => part.type === 'tool-invocation' && !isTerminalToolInvocationState(part.toolInvocation.state));
    for (const part of unsettled) {
      if (part.type !== 'tool-invocation') continue;
      commitToolResult({
        messageList: inFlight,
        outcome: { kind: 'result', result: TOOL_ABORT_NOTICE },
        toolCallId: part.toolInvocation.toolCallId,
        toolName: part.toolInvocation.toolName,
        toolArgs: part.toolInvocation.args,
      });
    }
    return { messageListState: inFlight.serialize() };
  }
  return { messageListState: entry.completedStepsState ?? fallback };
}

/**
 * The ids of the signals a transcript holds: a signal's message id is its signal id. A total deadline closes a run
 * that stores its signals with the ids of the transcript it saves, so exactly the signals that reach memory are
 * deleted and the run's other rows are left to the thread's next run.
 */
export function transcriptSignalIds(messageListState: SerializedMessageListState): string[] {
  return new MessageList()
    .deserialize(messageListState)
    .get.all.db()
    .filter(message => message.role === 'signal')
    .map(message => message.id);
}

/**
 * Give the output processors (and with them memory) their one pass when a total deadline ends a
 * durable run. The run never reaches its finish step, so this runs over what the deadline saves
 * (see `deadlineMessageListState`), as the default loop's deadline pass does.
 */
export async function runDurableDeadlineOutputPass({
  runId,
  initData,
  messageListState,
  cutOffText,
  entry,
  executionId,
  mastra,
  tracingContext,
  logger,
}: {
  runId: string;
  initData: Pick<
    DurableAgenticWorkflowInput,
    'runId' | 'agentId' | 'agentName' | 'messageId' | 'state' | 'options' | 'requestContextEntries'
  >;
  messageListState: SerializedMessageListState;
  cutOffText?: string;
  entry: RunRegistryEntry;
  executionId: string;
  mastra?: Mastra;
  /** The run's agent span, so the deadline pass shows in the run's trace as the finish pass does. */
  tracingContext?: TracingContext;
  logger: IMastraLogger;
}): Promise<void> {
  const durableState = initData.state;
  const requestContext = mergeRequestContextForFinalization(
    initData.requestContextEntries,
    undefined,
    getLiveRunRequestContext(entry, runId, undefined, executionId),
    durableState?.scopeGrant,
  );
  if (!requestContext.has('MastraMemory') && durableState?.threadId) {
    requestContext.set('MastraMemory', {
      thread: { id: durableState.threadId },
      resourceId: durableState.resourceId,
      memoryConfig: durableState.memoryConfig,
    });
  }
  const memoryContext = requestContext.get('MastraMemory') as
    | { thread?: { id?: string }; resourceId?: string; memoryConfig?: { readOnly?: boolean } }
    | undefined;
  // A read-only run writes nothing to memory, at the deadline either.
  if (durableState?.memoryConfig?.readOnly || memoryContext?.memoryConfig?.readOnly) return;

  // The output processors save the turn (MessageHistory) to the thread the run or its request context
  // names, so the caller needs write access to each first. A denial skips the whole save.
  const resourceId = durableState?.resourceId ?? memoryContext?.resourceId;
  if (entry.memory && resourceId) {
    const threadIds = new Set([durableState?.threadId, memoryContext?.thread?.id].filter(Boolean) as string[]);
    try {
      for (const threadId of threadIds) {
        // The run's cached grant covers only its own thread; a thread the request context points at is checked anew.
        const checks = threadId === durableState?.threadId ? getDurableMemoryAuthorizationChecks(entry) : new Map();
        await authorizeDurableMemory(checks, {
          mastra,
          user: requestContext.get('user'),
          threadId,
          resourceId,
          agentId: initData.agentId,
          requestContext,
          permission: MastraFGAPermissions.MEMORY_WRITE,
          actor: initData.options?.actor,
        });
      }
    } catch (authError) {
      logger.warn('[DurableAgent] Memory write denied at the total deadline, the turn is not saved', {
        runId,
        error: authError,
      });
      return;
    }
  }

  const messageList = new MessageList({
    threadId: durableState?.threadId,
    resourceId: durableState?.resourceId,
  }).deserialize(
    // A resumed run's persisted input keeps messages memory already stores as refs (a recovered run's
    // crash-time transcript is hydrated already). Defensive: refs only reach here when a resumed run's
    // deadline fires before its first step snapshot with no settled tool results, which no test drives.
    await hydrateMessageListState({ getInitData: () => initData, mastra, requestContext }, messageListState),
  );
  // Untargeted processor data lands on the reply, as at finish; resolved before the cut-off text is added.
  const replyMessageId = resolveOutputMessageSkippingCompletionChecks(messageList)?.id ?? initData.messageId;
  let inFlightMessageId: string | undefined;
  if (cutOffText?.trim()) {
    messageList.add({ role: 'assistant', content: [{ type: 'text', text: cutOffText }] }, 'response', {
      merge: false,
    });
    inFlightMessageId = messageList.get.response.db().at(-1)!.id;
  }

  // A call that replaced the output processors keeps them in the preparing process only; none run elsewhere.
  if (
    !leavesOutputProcessorsToCaller(initData.options, entry, requestContext, runId) &&
    entry.outputProcessors?.length
  ) {
    const runner = new ProcessorRunner({
      inputProcessors: entry.inputProcessors ?? [],
      outputProcessors: entry.outputProcessors,
      errorProcessors: entry.errorProcessors ?? [],
      logger,
      agentName: initData.agentName ?? initData.agentId,
      agent: entry.agent,
      processorStates: entry.processorStates,
    });
    // Data parts a step processor writes for the cut-off text, whether it names that message or not, are
    // held until the message is written back: the write-back replaces it, and would drop parts merged into it.
    let heldDataChunks:
      | { data: { type: string; data?: unknown; transient?: boolean }; messageId?: string }[]
      | undefined;
    const writer = {
      custom: async (
        data: { type: string; data?: unknown; transient?: boolean },
        writerOptions?: { messageId?: string },
      ) => {
        if (heldDataChunks && (!writerOptions?.messageId || writerOptions.messageId === inFlightMessageId)) {
          heldDataChunks.push({ data, messageId: writerOptions?.messageId });
        } else {
          persistProcessorDataChunk(
            messageList,
            resolveProcessorWriterMessageId(messageList, replyMessageId, writerOptions?.messageId),
            data,
          );
        }
      },
    };
    if (inFlightMessageId) {
      heldDataChunks = [];
      // The cut-off text never reached the step processors (redaction, refusal handling...).
      // Run them over that message alone: the rest of the turn already went through them.
      try {
        const stepList = messageList.clone();
        stepList.removeByIds(
          stepList.get.all
            .db()
            .map(message => message.id)
            .filter(id => id !== inFlightMessageId),
        );
        await runner.runProcessOutputStep({
          steps: [],
          messages: stepList.get.all.db(),
          messageList: stepList,
          stepNumber: 0,
          finishReason: 'error',
          text: cutOffText,
          ...createObservabilityContext(tracingContext),
          requestContext,
          writer,
        });
        messageList.removeByIds([inFlightMessageId]);
        for (const message of stepList.get.all.db()) messageList.add(message, 'response', { merge: false });
      } catch (stepError) {
        // Fail closed: keep the completed steps rather than save unprocessed text. The result processors
        // then read the text of the completed steps only.
        messageList.removeByIds([inFlightMessageId]);
        logger.warn('[DurableAgent] Output step processors failed on the text cut off at the total deadline', {
          runId,
          error: stepError,
        });
      }
      for (const { data, messageId } of heldDataChunks) {
        // A part aimed at the cut-off message lands on it if it survived the write-back,
        // otherwise on the message an untargeted write would reach.
        const target =
          messageId && messageList.get.all.db().some(message => message.id === messageId)
            ? messageId
            : resolveProcessorWriterMessageId(messageList, replyMessageId);
        persistProcessorDataChunk(messageList, target, data);
      }
      heldDataChunks = undefined;
    }
    try {
      await runner.runOutputProcessors(
        messageList,
        createObservabilityContext(tracingContext),
        requestContext,
        0,
        writer,
        {
          text: resolveOutputText(messageList),
          usage: { inputTokens: undefined, outputTokens: undefined, totalTokens: undefined },
          finishReason: 'error',
          steps: [],
        },
      );
    } catch (processorError) {
      // A tripwire rejects the turn, as it does at finish: remove response messages already saved,
      // or keep them when the aborter opted in.
      if (processorError instanceof TripWire) {
        if (processorError.options?.persist === 'partial') {
          // The keep is a memory write, so it needs the same write access as any other save here.
          // The pre-pass above only checked when both ids were present, so fail closed on the rest.
          const keepThreadId = durableState?.threadId;
          if (!keepThreadId || !resourceId) {
            logger.warn(
              '[DurableAgent] The turn cut off at the total deadline is not kept: no thread or resource id to authorize the save',
              { runId, threadId: keepThreadId },
            );
          } else {
            await persistPartialTurn({
              memory: entry.memory,
              threadId: keepThreadId,
              memoryConfig: durableState.memoryConfig,
              messageList,
              saveQueueManager: entry.saveQueueManager,
              authorize: async () => {
                // Same threads and same per-thread grant as the pre-pass: the run's cached check
                // covers its own thread, a thread the request context points at is checked anew.
                const threadIds = new Set([keepThreadId, memoryContext?.thread?.id].filter(Boolean) as string[]);
                for (const threadId of threadIds) {
                  const checks = threadId === keepThreadId ? getDurableMemoryAuthorizationChecks(entry) : new Map();
                  await authorizeDurableMemory(checks, {
                    mastra,
                    user: requestContext.get('user'),
                    threadId,
                    resourceId,
                    agentId: initData.agentId,
                    requestContext,
                    permission: MastraFGAPermissions.MEMORY_WRITE,
                    actor: initData.options?.actor,
                  });
                }
              },
              logger,
              runId,
            });
          }
          return;
        }
        await undoSavedResponseMessages({
          memory: entry.memory,
          threadId: durableState?.threadId,
          memoryConfig: durableState?.memoryConfig,
          messageList,
          saveQueueManager: entry.saveQueueManager,
          logger,
          runId,
        });
        return;
      }
      logger.warn('[DurableAgent] Error running output processors at the total deadline', {
        runId,
        error: processorError,
      });
      if (durableState?.observationalMemory) return;
    }
  }

  if (
    !entry.saveQueueManager ||
    !entry.memory ||
    !durableState?.threadId ||
    !durableState.resourceId ||
    durableState.observationalMemory
  ) {
    return;
  }
  await entry.saveQueueManager.flushMessages(messageList, durableState.threadId, durableState.memoryConfig, {
    throwOnError: true,
  });
}

class StructuringPassError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'StructuringPassError';
  }
}

/**
 * Rebuild the chunks the structuring prompt reads (text, tool calls and results) from the
 * run's response messages; the durable finish step has no in-memory chunk history.
 */
function responseStreamParts(messageList: MessageList): ChunkType[] {
  const parts: ChunkType[] = [];
  for (const message of messageList.get.response.db()) {
    if (message.role !== 'assistant' || message.content?.metadata?.completionResult) continue;
    for (const part of message.content?.parts ?? []) {
      if (part.type === 'text') {
        parts.push({ type: 'text-delta', payload: { id: '', text: part.text } } as ChunkType);
      } else if (part.type === 'tool-invocation') {
        const { toolCallId, toolName, args } = part.toolInvocation;
        parts.push({ type: 'tool-call', payload: { toolCallId, toolName, args } } as ChunkType);
        if (part.toolInvocation.state === 'result') {
          parts.push({
            type: 'tool-result',
            payload: { toolCallId, toolName, result: part.toolInvocation.result },
          } as ChunkType);
        }
      }
    }
  }
  return parts;
}

/**
 * Run Agent's StructuredOutputProcessor once against the finished turn and collect the
 * chunks it would have streamed (object deltas and the final `object-result`).
 */
async function runStructuringPass({
  options,
  mastra,
  agentId,
  messageList,
  streamParts,
  requestContext,
  logger,
}: {
  options: StructuredOutputOptions<any>;
  mastra?: Mastra;
  agentId: string;
  messageList: MessageList;
  streamParts: ChunkType[];
  requestContext: RequestContext;
  logger: IMastraLogger;
}): Promise<ChunkType[]> {
  const chunks: ChunkType[] = [];
  try {
    const processor = new StructuredOutputProcessor({ ...options, logger });
    if (mastra) {
      processor.__registerMastra(mastra);
      if (options.useAgent) {
        try {
          processor.setAgent(mastra.getAgentById(agentId) as AnyAgent);
        } catch {
          // Fall back to the processor's internal structuring agent.
        }
      }
    }
    const state: Record<string, unknown> = { controller: { enqueue: (chunk: ChunkType) => chunks.push(chunk) } };
    await processor.processOutputStream({
      part: { type: 'finish' } as ChunkType,
      state,
      streamParts,
      messageList,
      requestContext,
      abort: (() => {
        throw new Error('abort is not supported in the durable structuring pass');
      }) as any,
      retryCount: 0,
    } as any);
    // Under errorStrategy 'strict' the processor records the failure and aborts in
    // processOutputStep (Agent retries there). The finish step cannot retry, so fail the run.
    processor.processOutputStep({
      state,
      messages: [],
      abort: ((reason: string, opts?: { metadata?: { error?: unknown } }) => {
        throw new StructuringPassError(reason, opts?.metadata?.error);
      }) as any,
    } as any);
  } catch (error) {
    if (error instanceof StructuringPassError || (options.errorStrategy ?? 'strict') === 'strict') throw error;
    logger.error('[DurableAgent] Structured output structuring pass failed', { error });
  }
  return chunks;
}

/**
 * Generate a durable thread title from messages belonging to that thread.
 * This is standalone so a remote worker can call it with the agent and memory
 * it rebuilt from its own Mastra instance.
 */
export async function generateDurableThreadTitle({
  agent,
  memory,
  threadId,
  memoryConfig,
  messageListState,
  requestContext,
  tracingContext,
}: GenerateThreadTitleArgs & { agent: AnyAgent; memory: MastraMemory }): Promise<string | undefined> {
  const thread = await memory.getThreadById({ threadId });
  const mergedConfig = memory.getMergedThreadConfig(memoryConfig);
  const { shouldGenerate, model, instructions, minMessages } = agent.resolveTitleGenerationConfig(
    mergedConfig.generateTitle,
  );
  if (!shouldGenerate || thread?.title) return undefined;

  const titleMessageList = new MessageList().deserialize(messageListState);
  const uiMessages = agent.filterUiMessagesByThread(titleMessageList, threadId, titleMessageList.get.all.ui());
  if (uiMessages.length < (minMessages ?? 1)) return undefined;

  const userMessage = agent.getMostRecentUserMessage(uiMessages);
  if (!userMessage) return undefined;

  const title = await agent.genTitle(
    userMessage,
    requestContext ?? new RequestContext(),
    createObservabilityContext(tracingContext),
    model,
    instructions,
    uiMessages,
  );
  if (!title) return undefined;

  // Update-only write, as with the regular Agent (#25203): preparation created the thread, so a
  // missing row means it was deleted while the title was generating, and an upsert would resurrect
  // it. Omitting metadata keeps whatever other writers (e.g. the OM cursor) stored meanwhile.
  if (!thread && !(await memory.getThreadById({ threadId }))) {
    agent.__getLogger().debug('Skipping generated title save: thread was deleted', { threadId });
    return undefined;
  }
  try {
    await memory.updateThread({ id: threadId, title, memoryConfig });
  } catch (error) {
    // A delete can still land between the check and the update; only swallow that case.
    if (!(await memory.getThreadById({ threadId }))) return undefined;
    throw error;
  }
  return title;
}

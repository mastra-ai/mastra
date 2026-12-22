import { MastraError, ErrorDomain, ErrorCategory } from '../../error';
import { withAck } from '../../events/acking-callback';
import { RequestContext } from '../../request-context';
import type { ChunkType, MastraOnFinishCallback } from '../../stream';
import type { MastraStreamTransformOptions } from '../../stream/types';
import type { WorkflowRunState } from '../../workflows/types';
import type { Agent } from '../agent';
import { MessageList } from '../message-list';
import { AGENT_STREAM_TOPIC } from '../streams/constants';
import type { ResponseMessagesReplay } from '../streams/response-messages';
import { replayResponseMessages, withRebuiltResponseMessages } from '../streams/response-messages';
import type { AgentStreamStepFinishPayload } from '../streams/wire';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { isDurableAgentLike } from '../types';
import { AgentStreamEventTypes, DurableStepIds } from './constants';
import { detachFullStreamOnEnd } from './observe-full-stream';
import { createRunCleanup } from './run-cleanup';
import { getRunRegistryEntry, deleteRunRegistryEntry } from './run-registry';
import type { DurableRunStart } from './run-start';
import { createDurableAgentStream, createRunGenerationFilter } from './stream-adapter';
import { toLiveStructuredOutputSchema } from './structured-output-null-transform';
import type {
  DurableAgentStreamResult,
  AgentSuspendedEventData,
  AgentAbortEventData,
  AgentChunkEventData,
  AgentStreamEvent,
  DurableAgentStepFinishResult,
  DurableAgenticWorkflowInput,
} from './types';
import { readRunThread, restoreRunMemoryContext } from './utils/run-thread';
import { hydrateMessageListState, latestMessageListState } from './workflows/shared/message-list-state';

/** What an observer of a durable run can ask for. See {@link Agent.observe}. */
export interface DurableRunObserveOptions<OUTPUT> {
  /**
   * Inclusive, zero-based PubSub event index. It counts all cached run-topic events, including
   * lifecycle events, not chunks. Each chunk carries its event's index as `chunk.index`: to resume
   * after a dropped connection, pass the `index + 1` of the last chunk that has an index. Omit it to replay all available cached events. Transports
   * without numeric offsets live-tail instead. Skipping earlier text deltas produces partial text
   * and may make structured output fail to parse; beyond retained history, an offset also skips
   * lower-index live events on numeric-offset transports. See
   * https://mastra.ai/reference/agents/durable-agent#observerunid-options.
   */
  offset?: number;
  idleTimeoutMs?: number;
  isAlive?: () => boolean | Promise<boolean>;
  closeOnSuspend?: boolean;
  onChunk?: (chunk: ChunkType<OUTPUT>) => void | Promise<void>;
  experimentalTransform?: MastraStreamTransformOptions<OUTPUT>;
  onStepFinish?: (result: DurableAgentStepFinishResult) => void | Promise<void>;
  onFinish?: MastraOnFinishCallback<OUTPUT>;
  onError?: ({ error }: { error: Error | string }) => void | Promise<void>;
  onAbort?: (data: AgentAbortEventData) => void | Promise<void>;
  onSuspended?: (data: AgentSuspendedEventData) => void | Promise<void>;
}

export async function observeDurableRun<OUTPUT>(
  run: DurableRunStart,
  runId: string,
  options?: DurableRunObserveOptions<OUTPUT>,
): Promise<Omit<DurableAgentStreamResult<OUTPUT>, 'runId'> & { runId: string; detach: () => void }> {
  const { runtime, host, engine } = run;
  const { agent, hooks } = host;
  const pubsub = host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub;
  let memoryInfo = runtime.registry.getMemoryInfo(runId);

  let terminalCompleted = false;
  let abortPending = false;
  let cleanupRequested = false;
  let streamCleanup: (() => void) | undefined;

  const localEntry = runtime.registry.get(runId);
  const observedEntry = localEntry ?? getRunRegistryEntry(runId, host.getMastra());
  const observedFence = observedEntry?.executionFence;
  const runCleanup = createRunCleanup({
    scheduleTimer: cleanup =>
      observedFence ? runtime.scheduleReaderCleanup(observedFence, cleanup) : host.streamBus().scheduleCleanup(cleanup),
    release: () => {
      streamCleanup?.();
      if (
        observedFence &&
        (runtime.isReaderUnverified(observedFence) ||
          !observedFence.ownsRunTopics() ||
          getRunRegistryEntry(runId, host.getMastra())?.executionFence !== observedFence ||
          (localEntry && (runtime.registry.get(runId) !== localEntry || localEntry.executionFence !== observedFence)))
      ) {
        return;
      }
      runtime.registry.cleanup(runId);
      deleteRunRegistryEntry(runId, host.getMastra());
      runtime.clearPubsubTopic(runId, observedEntry);
    },
  });
  const performCleanup = runCleanup.run;
  const scheduleAutoCleanup = runCleanup.schedule;

  const completeTerminalLifecycle = () => {
    terminalCompleted = true;
    abortPending = false;
    if (cleanupRequested) {
      performCleanup();
    } else {
      scheduleAutoCleanup();
    }
  };

  const observedAgentSpan = observedEntry?.resumeAgentSpan ?? observedEntry?.agentSpan;
  let structuredOutput = observedEntry?.structuredOutput;
  let outputProcessors = observedEntry?.outputProcessors;
  const processorStates = observedEntry?.processorStates;
  let streamAgent: Agent<any, any, any, any> = observedEntry?.agent ?? hooks.agentForExecution();
  let returnScorerData = observedEntry?.returnScorerData;
  let requestContext = observedEntry?.requestContext;
  let messageList = observedEntry?.messageList ?? runtime.registry.getMessageList(runId);
  // Worker entries can carry runtime dependencies without the caller's live transcript.
  const liveEntry = messageList ? observedEntry : undefined;
  if (liveEntry?.agentId !== undefined && liveEntry.agentId !== agent.id) {
    throw new MastraError({
      id: 'DURABLE_AGENT_OBSERVE_AGENT_MISMATCH',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: `DurableAgent "${agent.name}" observe(${runId}): live run belongs to agent "${liveEntry.agentId}", not "${agent.id}".`,
      details: { agentName: agent.name, runId, ownerAgentId: liveEntry.agentId },
    });
  }
  let workflowInput: DurableAgenticWorkflowInput | undefined;
  let loopSnapshot: WorkflowRunState | undefined;
  let workflowInputSnapshot: WorkflowRunState | undefined;
  const workflowsStore = !liveEntry ? await host.getMastra()?.getStorage()?.getStore('workflows') : undefined;

  if (!structuredOutput || !liveEntry) {
    const snapshotStore = workflowsStore ?? (await host.getMastra()?.getStorage()?.getStore('workflows'));

    for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
      const persisted = await snapshotStore?.getWorkflowRunById({ runId, workflowName });
      if (!persisted) continue;

      const snapshot =
        typeof persisted.snapshot === 'string'
          ? (JSON.parse(persisted.snapshot) as WorkflowRunState)
          : persisted.snapshot;
      if (workflowName === DurableStepIds.AGENTIC_LOOP) loopSnapshot = snapshot;
      const persistedInput = snapshot?.context?.input as DurableAgenticWorkflowInput | undefined;
      if (persistedInput?.__workflowKind !== 'durable-agent') continue;

      workflowInput = persistedInput;
      workflowInputSnapshot = snapshot;
      break;
    }
  }

  if (!liveEntry && workflowInput && workflowInput.agentId !== agent.id) {
    throw new MastraError({
      id: 'DURABLE_AGENT_OBSERVE_AGENT_MISMATCH',
      domain: ErrorDomain.AGENT,
      category: ErrorCategory.USER,
      text: `DurableAgent "${agent.name}" observe(${runId}): persisted run belongs to agent "${workflowInput.agentId}", not "${agent.id}".`,
      details: { agentName: agent.name, runId, ownerAgentId: workflowInput.agentId },
    });
  }

  if (!structuredOutput && workflowInput) {
    const persistedStructuredOutput = workflowInput.options?.structuredOutput;
    if (persistedStructuredOutput?.schema) {
      const { errorStrategy, fallbackValue, ...rest } = persistedStructuredOutput;
      const schema = toLiveStructuredOutputSchema<{}>(
        persistedStructuredOutput.schema,
        persistedStructuredOutput.nullToUndefined,
      );
      // A non-JSON-safe fallbackValue is not persisted; keep the default strategy then.
      structuredOutput =
        errorStrategy === 'fallback'
          ? fallbackValue === undefined
            ? { ...rest, schema }
            : { ...rest, schema, errorStrategy, fallbackValue: fallbackValue as {} }
          : { ...rest, schema, errorStrategy };
    }
  }

  if (!liveEntry && workflowInput) {
    requestContext = workflowInput.requestContextEntries
      ? new RequestContext(Object.entries(workflowInput.requestContextEntries))
      : new RequestContext();

    const { threadId, resourceId } = readRunThread(workflowInput);
    memoryInfo = threadId && resourceId ? { threadId, resourceId } : undefined;
    restoreRunMemoryContext(requestContext, workflowInput, { threadId, resourceId });

    messageList = new MessageList({ threadId, resourceId });
    try {
      const snapshot = workflowInputSnapshot ?? loopSnapshot;
      const storedState = workflowInput.messageListState ?? (snapshot ? latestMessageListState(snapshot) : undefined);
      if (storedState) {
        const initialState = await hydrateMessageListState(
          { getInitData: () => workflowInput!, mastra: host.getMastra() },
          storedState,
        );
        messageList.deserialize(initialState);
      }

      if (workflowsStore && snapshot) {
        const inputMessages = messageList.get.input.db();
        const latestState = await runtime.loadLatestMessageListState(workflowsStore, runId, snapshot);
        if (latestState) {
          messageList.deserialize(latestState);
          if (messageList.get.input.db().length === 0 && inputMessages.length > 0) {
            messageList.add(inputMessages, 'input');
          }
        }
      }
    } catch (error) {
      host
        .getMastra()
        ?.getLogger?.()
        ?.warn?.(`[DurableAgent] observe(${runId}) messageList deserialize skipped: ${error}`);
    }

    const pinnedAgent = await hooks.resolvePinnedVersion(workflowInput.agentVersionId, runId, 'observe');
    const processorAgent = (pinnedAgent ?? hooks.agentForExecution()) as Agent<any, any, OUTPUT>;

    // Hooks get the agent the output processors come from, not an entry's agent
    // (which is the current version). A pinned version is a DurableAgent fork; unwrap it.
    streamAgent =
      isDurableAgentLike(processorAgent) && processorAgent.agent !== processorAgent
        ? processorAgent.agent
        : processorAgent;
    try {
      outputProcessors = (await processorAgent.listOutputProcessors(requestContext)) ?? [];
    } catch (error) {
      outputProcessors = [];
      host.getMastra()?.getLogger?.()?.warn?.(`[DurableAgent] observe(${runId}) processor resolution failed: ${error}`);
    }
    returnScorerData = workflowInput.options?.returnScorerData;
  }

  const replayFloor = await runtime.readReplayFloor(runId, options?.offset, options?.closeOnSuspend);

  const stream = createDurableAgentStream<OUTPUT>({
    pubsub: pubsub,
    runId,
    messageId: crypto.randomUUID(),
    model: {
      modelId: undefined,
      provider: undefined,
      version: 'v3',
    },
    threadId: memoryInfo?.threadId,
    resourceId: memoryInfo?.resourceId,
    offset: options?.offset,
    replayResponseMessagesBeforeOffset: true,
    ...replayFloor,
    idleTimeoutMs: options?.idleTimeoutMs,
    isAlive: options?.isAlive,
    closeOnSuspend: options?.closeOnSuspend,
    onChunk: options?.onChunk,
    experimentalTransform: options?.experimentalTransform,
    onStepFinish: options?.onStepFinish,
    onFinish: options?.onFinish,
    onStreamFinished: completeTerminalLifecycle,
    onError: async ({ error, runDead }) => {
      try {
        await options?.onError?.({ error });
      } finally {
        // A bare idle timeout (runDead === false) only means this observer
        // stopped hearing from the run — it may still be alive elsewhere, so
        // don't tear down its registry entry or replay history.
        if (runDead !== false) completeTerminalLifecycle();
      }
    },
    onAbort: async data => {
      try {
        await options?.onAbort?.(data);
      } finally {
        completeTerminalLifecycle();
      }
    },
    onSuspended: options?.onSuspended,
    structuredOutput: structuredOutput as any,
    agent: streamAgent,
    outputProcessors,
    processorStates,
    returnScorerData,
    requestContext,
    tracingContext: observedAgentSpan ? { currentSpan: observedAgentSpan } : undefined,
    messageList,
    // A list loaded from storage has the conversation up to attach; the stream brings each
    // step's response messages from there.
    messageListFollowsStream: () => !liveEntry || !engine.executesStepsLocally,
  });
  const { output, ready, detach } = stream;
  streamCleanup = stream.cleanup;

  // This output belongs to this observer alone, so a consumer that stops
  // reading fullStream (break/return/throw out of `for await`) should detach
  // the observer. MastraModelOutput fans out to several readers and only drops
  // the cancelled reader's listeners, so the cancel never reaches the pubsub
  // subscription — pass it through here.
  detachFullStreamOnEnd(output, detach);

  // Wait for subscription to be ready
  try {
    await ready;
    await replayFloor.refreshReplayFilter?.();
    await stream.waitForEventDelivery();
    const reconciledVersion = stream.activityVersion;
    if ((await runtime.isObservationComplete(runId)) && stream.activityVersion === reconciledVersion) detach();
  } catch (error) {
    detach();
    throw error;
  }

  const cleanup = () => {
    if (abortPending) {
      cleanupRequested = true;
      scheduleAutoCleanup();
      return;
    }
    performCleanup();
  };

  // observe() doesn't own the run's lifecycle, but the returned `abort` can
  // still stop it. Flip the in-process controller if one happens to be
  // installed here, then cancel the workflow run so the abort also reaches
  // the process actually executing it — the common case for observe(), which
  // exists precisely to watch runs this process did not start.
  const abort = async (reason?: unknown) => {
    abortPending = !terminalCompleted;
    const controller = (getRunRegistryEntry(runId, host.getMastra()) ?? runtime.registry.get(runId))?.abortController;
    if (controller && !controller.signal.aborted) {
      controller.abort(reason);
    }
    await hooks.requestRemoteAbort(runId);
    // A run parked on a suspension has no steps left to stop; release it so
    // it is no longer listed as suspended, as the stream abort does.
    if (agentThreadStreamRuntime.isRunParked(runId, agent.getPubSub())) agent.abortRunStream(runId);
  };

  return {
    output,
    get fullStream() {
      return output.fullStream as ReadableStream<any>;
    },
    runId,
    threadId: memoryInfo?.threadId,
    resourceId: memoryInfo?.resourceId,
    traceId: output.traceId,
    spanId: output.spanId,
    cleanup,
    detach,
    abort,
  };
}

/** Subscribes to a run's raw stream events. See {@link Agent.__subscribeToRunStream}. */
export async function subscribeToDurableRunStream(
  run: DurableRunStart,
  runId: string,
  options: { offset?: number; onComplete?: () => void },
  onEvent: (event: AgentStreamEvent) => void,
): Promise<() => Promise<void>> {
  const { runtime, host } = run;
  const { agent } = host;
  const pubsub = host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub;
  const replayFloor = await runtime.readReplayFloor(runId, options.offset);
  const keepGeneration = createRunGenerationFilter(replayFloor);
  const topic = AGENT_STREAM_TOPIC(runId);
  let subscribed = true;
  let activityVersion = 0;
  let bufferingReplay = true;
  const bufferedEvents: Array<() => Promise<void>> = [];

  // Step-finish events carry only the response messages that changed; rebuild the full list so
  // the frames match what the run's own stream reports. A reader starting at an offset first
  // rebuilds it from the events it skips.
  let responseMessages: ResponseMessagesReplay = { messages: [] };
  const offset = options.offset;
  if (offset !== undefined && offset > 0 && pubsub.supportsOffsets) {
    try {
      const skipped = (await pubsub.getHistory(topic, 0)).filter(
        event => typeof event.index === 'number' && event.index < offset,
      );
      responseMessages = replayResponseMessages(skipped);
    } catch (error) {
      host.logger().warn(`[DurableAgent] Couldn't read run ${runId}'s history before offset ${offset}`, { error });
    }
  }

  const deliver = (event: AgentStreamEvent) => {
    activityVersion++;
    if (
      !subscribed ||
      event.type === AgentStreamEventTypes.OWNERSHIP_CLAIMED ||
      event.type === AgentStreamEventTypes.ITERATION_START
    )
      return;
    const chunk = event.type === AgentStreamEventTypes.CHUNK ? (event.data as AgentChunkEventData) : undefined;
    if (chunk?.type === 'step-finish' && chunk.payload) {
      event = {
        ...event,
        data: {
          ...chunk,
          payload: withRebuiltResponseMessages(
            responseMessages,
            chunk.payload as unknown as AgentStreamStepFinishPayload,
          ),
        },
      };
    }
    // Keep `index`: the observe route forwards it on each frame so clients can resume at index + 1.
    onEvent(event);
  };
  const filterEvent = (streamEvent: AgentStreamEvent) => {
    const filterGeneration = () => {
      const keep = keepGeneration(streamEvent);
      if (typeof keep === 'boolean') {
        if (keep) deliver(streamEvent);
        return;
      }
      return keep.then(kept => {
        if (kept) deliver(streamEvent);
      });
    };
    const keepReplay = replayFloor.keepReplayEvent?.(streamEvent);
    if (keepReplay === undefined || keepReplay === true) return filterGeneration();
    if (keepReplay === false) return;
    return keepReplay.then(keep => {
      if (keep) return filterGeneration();
    });
  };
  // Replayed frames are held until attachment finishes and the claim history
  // is refreshed; a claim can arrive partway through replay. Acknowledge only
  // after filtering and delivery, including frames that are dropped.
  const acknowledge = withAck(event => filterEvent(event as AgentStreamEvent));
  const callback: ReturnType<typeof withAck> = (event, ...args) => {
    if (!subscribed) return args[0]?.() ?? Promise.resolve();
    activityVersion++;
    if (bufferingReplay) {
      bufferedEvents.push(async () => {
        await acknowledge(event, ...args);
      });
      return Promise.resolve();
    }
    return acknowledge(event, ...args);
  };
  const unsubscribe = async () => {
    if (!subscribed) return;
    subscribed = false;
    await pubsub.unsubscribe(topic, callback);
  };

  try {
    await (options.offset !== undefined
      ? pubsub.subscribeFromOffset(topic, options.offset, callback)
      : pubsub.subscribeWithReplay(topic, callback));
    await replayFloor.refreshReplayFilter?.();
    // Index cursor keeps the drain linear; live frames can still append while draining.
    for (let i = 0; i < bufferedEvents.length; i++) {
      await bufferedEvents[i]!();
    }
    bufferedEvents.length = 0;
    bufferingReplay = false;

    const reconciledVersion = activityVersion;
    if (options.onComplete && (await runtime.isObservationComplete(runId)) && activityVersion === reconciledVersion) {
      options.onComplete();
    }
    return unsubscribe;
  } catch (error) {
    await unsubscribe();
    throw error;
  }
}

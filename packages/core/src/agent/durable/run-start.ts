import { controllerRunRequestContext } from '../../agent-controller/worker-run-binding';
import { LOCAL_MODEL_REQUEST_KEY } from '../../loop/run-scope-keys';
import type { Mastra } from '../../mastra';
import { createRunScope } from '../../mastra/run-scope';
import { RequestContext } from '../../request-context';
import { ChunkFrom } from '../../stream';
import type { Agent } from '../agent';
import type { AgentExecutionOptions, AgentExecutionOptionsBase } from '../agent.types';
import { beginGoalActivity, stopGoalActivity } from '../goal';
import type { MessageListInput } from '../message-list';
import type { AgentRunRequest, RunRuntimeHost } from '../run-runtime';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import type { DefaultAgentExecutionEngine } from './execution-engine';
import { fencePubSub, setExecutionClaim } from './execution-fence';
import { prepareForDurableExecution } from './preparation';
import type { PreparationResult } from './preparation';
import { createRunAbortController } from './run-abort';
import { createRunCleanup } from './run-cleanup';
import { deleteRunRegistryEntry, getRunRegistryEntry, setRunRegistryEntry } from './run-registry';
import type { DurableRunRuntime } from './run-runtime';
import { createDurableAgentStream, emitChunkEvent } from './stream-adapter';
import type { DurableAgentStreamOptions, DurableAgentStreamResult, RunRegistryEntry } from './types';

/** What starting or resuming a durable run reads: its runtime, the agent that hosts it, and the engine it runs on. */
export interface DurableRunStart {
  runtime: DurableRunRuntime;
  host: RunRuntimeHost;
  engine: DefaultAgentExecutionEngine;
}

function createLocalRequestReader(runId: string, entry: RunRegistryEntry, mastra: Mastra | undefined) {
  const scope = (entry.runScope ??= createRunScope());
  scope.delete(LOCAL_MODEL_REQUEST_KEY);
  const fence = entry.executionFence;
  return () => {
    const current = getRunRegistryEntry(runId, mastra);
    if (current?.runScope !== scope || current.executionFence !== fence || fence?.isLost()) return undefined;
    return scope.get(LOCAL_MODEL_REQUEST_KEY);
  };
}

export async function startDurableRun<OUTPUT>(
  run: DurableRunStart,
  { method: methodType, messages, options: requestOptions, defaultOptions }: AgentRunRequest<OUTPUT>,
): Promise<DurableAgentStreamResult<OUTPUT>> {
  const { hooks } = run.host;
  let options = requestOptions as DurableAgentStreamOptions<OUTPUT>;
  // Enforce agent-level FGA (agents:execute) before durable execution. The
  // base Agent enforces this in its stream()/generate(); durable execution
  // runs a workflow instead and would otherwise skip the gate. This also
  // covers evented subclasses, which inherit stream()/generate().
  await hooks.requireExecutionFGA({
    requestContext: options?.requestContext,
    memory: options?.memory,
    runId: options?.runId,
    actor: options?.actor,
  });

  const runId = hooks.resolveRunId(options?.runId);
  // A run started from another run's context reads its own model and pins, not that run's.
  const requestContext = controllerRunRequestContext(options?.requestContext ?? new RequestContext(), runId);
  if (options?.requestContext && requestContext !== options.requestContext) {
    options = { ...options, requestContext: requestContext as typeof options.requestContext };
  }
  return hooks.onReservedThread(runId, options, ({ holdsThread }) =>
    prepareAndStartDurableRun(run, messages, options, defaultOptions, methodType, runId, requestContext, holdsThread),
  );
}

async function prepareAndStartDurableRun<OUTPUT>(
  { runtime, host, engine }: DurableRunStart,
  messages: MessageListInput,
  options: DurableAgentStreamOptions<OUTPUT>,
  defaultOptions: AgentExecutionOptionsBase<any>,
  methodType: 'stream' | 'generate',
  runId: string,
  requestContext: RequestContext,
  holdsThread: boolean,
): Promise<DurableAgentStreamResult<OUTPUT>> {
  const { agent, hooks } = host;
  // 1. Claim the run before preparing it, so a run that is already executing
  // fails before any span or memory write is made for this call.
  const executionFence = await runtime.claimExecution(runId, 'acquire', requestContext);

  // 1a. Prepare for durable execution (non-durable phase)
  let preparation: PreparationResult<OUTPUT>;
  try {
    preparation = await prepareForDurableExecution<OUTPUT>({
      agent: hooks.agentForExecution() as Agent<string, any, OUTPUT>,
      messages,
      options: options as AgentExecutionOptions<OUTPUT>,
      runId,
      requestContext,
      optionsAreResolved: true,
      resolvedDefaultOptions: defaultOptions as AgentExecutionOptions<OUTPUT>,
      scopesResolved: true,
      onRequestContextEntryOmitted: hooks.omittedRequestContextEntryWarning(),
      mastra: host.getMastra(),
      methodType,
      durableAgentId: agent.id,
      // A run that holds no thread runs beside the thread's run and leaves its signals to it.
      signalsStored: holdsThread && agent.__usesSharedRunLog(),
      durableAgentName: agent.name,
    });
  } catch (error) {
    // The run never started: drop its owner record rather than leave it behind.
    await executionFence.settle(async () => {});
    throw error;
  }

  const { messageId, workflowInput, registryEntry, messageList, threadId, resourceId } = preparation;
  // Set after preparation so request-context schema validation never sees it.
  setExecutionClaim(requestContext, runId, executionFence.claim);
  registryEntry.executionFence = executionFence;
  runtime.trackRunInput(executionFence, workflowInput);

  // 1b. Install the abort controller for this run. The controller is owned
  // by this DurableAgent instance; the result's abort() method flips it,
  // and the durable LLM-execution step reads `abortSignal` off the registry
  // to thread it into the model call + abort short-circuits. If the caller
  // also supplied an external signal, forward its abort to the internal
  // controller so either source can cancel the run.
  const { controller: abortController, detach: detachExternalAbort } = createRunAbortController(options?.abortSignal);
  // Until the workflow promise owns the listener, this method's own exit path must detach it.
  let workflowExecutionOwnsDetach = false;
  try {
    if (agentThreadStreamRuntime.isRunAborted(runId, agent.getPubSub())) {
      abortController.abort();
    }
    runtime.installAbortWithTotalTimeout(registryEntry, abortController, executionFence, detachExternalAbort);

    // Share the scope before either registry copies the entry.
    const readLocalRequest = createLocalRequestReader(runId, registryEntry, host.getMastra());

    // 2. Register non-serializable state (both local and global registries)
    registryEntry.agentId = agent.id;
    runtime.registry.registerWithMessageList(runId, registryEntry, messageList, {
      threadId,
      resourceId,
    });
    const globalRegistryEntry = { ...registryEntry, messageList };
    setRunRegistryEntry(runId, globalRegistryEntry, host.getMastra());
    await runtime.attachStreamPublisher(runId, { threadId, resourceId });
    const segment = methodType === 'stream' ? runtime.beginSegment(runId) : undefined;

    // Assigned once the stream is created below. Declared here so the shared
    // performCleanup() closure can unsubscribe the pubsub reader (via
    // streamCleanup) from both the auto-cleanup timer and the explicit
    // cleanup() path — mirroring observe().
    let streamCleanup: (() => void) | undefined;

    // Stream segments and generate registry entries have distinct release guards.
    // Neither may tear down state registered by a newer execution.
    const releaseRunState = () => {
      host.hooks.forgetRunRelease(runId, runCleanup.run);
      if (segment !== undefined) {
        if (!runtime.releaseSegment(runId, segment, registryEntry)) return;
      } else if (runtime.registry.get(runId) === registryEntry) {
        runtime.registry.cleanup(runId);
      }
      if (getRunRegistryEntry(runId, host.getMastra()) === globalRegistryEntry) {
        deleteRunRegistryEntry(runId, host.getMastra());
        if (
          !runtime.isReaderUnverified(executionFence) &&
          (globalRegistryEntry.executionFence?.ownsRunTopics() ?? true)
        )
          runtime.clearPubsubTopic(runId, globalRegistryEntry);
      }
    };

    const releaseReader = () => {
      agentThreadStreamRuntime.closeRunContinuation(output, agent.getPubSub());
      streamCleanup?.();
    };
    const runCleanup = createRunCleanup({
      scheduleTimer: cleanup => runtime.scheduleReaderCleanup(executionFence, cleanup),
      release: () => {
        releaseReader();
        releaseRunState();
      },
      // Generate's timer releases state without disposing its draining reader.
      ...(methodType === 'generate' ? { releaseOnTimer: releaseRunState } : {}),
    });
    const performCleanup = runCleanup.run;
    // Schedule automatic registry cleanup after stream ends
    const scheduleAutoCleanup = runCleanup.schedule;

    // Generate closes at suspension; stream defaults to staying open for a
    // same-reader resume. The same value gates stream's continuation.
    const closeOnSuspend = methodType === 'generate' || (options?.closeOnSuspend ?? false);
    const closeOnPersistedSuspend = methodType === 'stream' && closeOnSuspend && engine.suspendPersistedOnReturn;

    // 3. Create the durable agent stream (subscribes to pubsub)
    const {
      output,
      cleanup: createdStreamCleanup,
      detach: detachStream,
      waitForEventDelivery,
      ready,
    } = createDurableAgentStream<OUTPUT>({
      pubsub: host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub,
      runId,
      minGeneration: executionFence.generation,
      onTerminalEvent: runtime.owningReaderTerminal(runId, executionFence),
      readLocalRequest,
      messageId,
      model: {
        modelId: workflowInput.modelConfig.modelId,
        provider: workflowInput.modelConfig.provider,
        version: 'v3',
      },
      threadId,
      resourceId,
      onChunk: options?.onChunk,
      experimentalTransform: options?.experimentalTransform,
      onStepFinish: options?.onStepFinish,
      onFinish: options?.onFinish,
      onStreamFinished: scheduleAutoCleanup,
      onError: async error => {
        await options?.onError?.(error);
        scheduleAutoCleanup();
      },
      onSuspended: options?.onSuspended,
      onAbort: async data => {
        try {
          await (options?.onAbort as ((event: any) => void | Promise<void>) | undefined)?.(data);
        } finally {
          scheduleAutoCleanup();
        }
      },
      // onIterationComplete is NOT forwarded here — the dowhile predicate
      // now calls it in-process from globalRunRegistry and honors its return
      // value ({ continue, feedback }). The pubsub ITERATION_COMPLETE event
      // still fires for external observability subscribers.
      // When the engine reports the persisted suspension, the stream is closed
      // after executeWorkflow() returns (below) rather than on the SUSPENDED
      // event, which is published before the snapshot is saved.
      closeOnSuspend: closeOnSuspend && !closeOnPersistedSuspend,
      ...(methodType === 'stream' ? { hideSignals: options?.hideSignals } : {}),
      structuredOutput: registryEntry.structuredOutput as any,
      outputProcessors: registryEntry.outputProcessors,
      processorStates: registryEntry.processorStates,
      agent: registryEntry.agent,
      requestContext: registryEntry.requestContext,
      returnScorerData: workflowInput.options.returnScorerData,
      tracingContext: registryEntry.agentSpan ? { currentSpan: registryEntry.agentSpan } : undefined,
      messageList,
      messageListFollowsStream: () => !engine.executesStepsLocally,
    });
    streamCleanup = createdStreamCleanup;
    // A terminal event during setup can release the segment before it is registered here.
    if (!runCleanup.done) host.hooks.rememberRunRelease(runId, performCleanup);

    const producedThreadStream = runtime.producesThreadStream(workflowInput.options?.callOutputProcessors === true);
    // Install thread controls and lease renewal before shared dispatch can hand renewal to a worker.
    const threadRegistration = agentThreadStreamRuntime.registerRun(
      agent,
      output,
      options as AgentExecutionOptions<OUTPUT>,
      agent.getPubSub(),
      {
        continuation: methodType === 'stream' && !closeOnSuspend ? 'across-suspension' : undefined,
        generation: executionFence.generation,
        // An owned deadline is lost but still owns the run. Only a takeover does not.
        ownershipLost: () => !executionFence.ownsRunTopics(),
        stepOwner: () => getRunRegistryEntry(runId, host.getMastra()),
        signalsStore: registryEntry.pendingSignalsStore,
        produced: producedThreadStream,
      },
    );

    // Wait for the stream subscription to prevent publishing before it is ready.
    const workflowExecution = executionFence.run(() =>
      Promise.all([ready, threadRegistration])
        .then(async ([, registered]) => {
          runtime.setClaimThreadStream(requestContext, runId, executionFence, registered, producedThreadStream);
          if (await runtime.redeliverDeadlineError(registryEntry, executionFence)) return;
          // Emit 'start' chunk before the workflow begins (matches regular agent's stream.ts).
          // Only initial generate()/stream() emits 'start'; resume() does not.
          const startChunk = {
            type: 'start' as const,
            runId,
            from: ChunkFrom.AGENT,
            payload: { id: workflowInput.agentId, messageId },
          };
          // Published outside the producer queue, so the thread part is written here, first, as the queue would.
          await runtime.publishProducedStart(requestContext, runId, executionFence, startChunk);
          await emitChunkEvent(
            fencePubSub(host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub, executionFence),
            runId,
            startChunk,
          );
          if (agent.__getGoalConfig()) {
            await beginGoalActivity({
              mastra: host.getMastra(),
              agentId: workflowInput.agentId,
              threadId,
              runId,
              requestContext: getRunRegistryEntry(runId, host.getMastra())?.requestContext,
            });
          }
          let result: { status?: string } | void;
          try {
            // The run's registration moved the signals sent while it was only reserved into its store. Once those
            // inserts committed, the run's first model request claims them.
            const signalsStore = registryEntry.pendingSignalsStore;
            const moved = signalsStore
              ? agentThreadStreamRuntime.storedSignalWritesSettled(signalsStore, agent.getPubSub())
              : undefined;
            if (moved) await moved;
            await runtime.persistInitialInput(runId, workflowInput);
            result = await hooks.executeWorkflow(runId, workflowInput);
          } catch (error) {
            await runtime.discardRestartableStart(runId, workflowInput.agentId);
            throw error;
          } finally {
            // Past this point the workflow owns the row; a later failure must not delete it.
            runtime.releaseRestartableStart(runId);
            await stopGoalActivity({ agentId: workflowInput.agentId, runId });
          }
          if (closeOnPersistedSuspend && result?.status === 'suspended') {
            // The workflow result is the persisted suspension boundary. Deliver
            // buffered events (including onSuspended) before closing the stream.
            await host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub.flush();
            await waitForEventDelivery();
            detachStream();
          }
          if (methodType === 'generate') return result;
        })
        .catch(error =>
          hooks.settleExecution(runId, executionFence, {
            error: engine.workflowExecutionError(error, 'Workflow execution failed'),
          }),
        )
        .finally(detachExternalAbort),
    );
    workflowExecutionOwnsDetach = true;
    const trackedEntry = getRunRegistryEntry(runId, host.getMastra());
    if (trackedEntry) {
      trackedEntry.workflowExecution = workflowExecution;
    }

    await threadRegistration;

    // 5. Cleanup function — routes through the shared performCleanup() so the
    // explicit call and the auto-cleanup timer release the same resources.
    // A cleanup() that arrives before the output settles waits for the run's
    // terminal event, including an error event still being published in the
    // background. Tearing down the reader first would drop it, leaving the
    // output unsettled and the thread busy forever (#25974).
    const cleanup = () => {
      // generate() has read its answer, but the run log stays until the cleanup timer, so a caller whose
      // request dropped can still read the answer by run ID. Without a timer it is released now.
      if (methodType === 'generate') {
        runCleanup.schedule();
        if (!runCleanup.scheduled) return performCleanup();
        return releaseReader();
      }
      if (runCleanup.done || output.status !== 'running') return performCleanup();
      void Promise.race([workflowExecution, executionFence.whenSettled])
        .then(() => host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub.flush())
        .then(() => waitForEventDelivery())
        .catch(() => {})
        .finally(performCleanup);
    };

    const abort = async (reason?: unknown) => {
      if (!abortController.signal.aborted) {
        abortController.abort(reason);
      }
      // A run parked on a suspension has no steps left to stop; release it so
      // it is no longer listed as suspended. Released before the remote stop is
      // awaited, so a resume made once abort() returns finds the run released.
      if (agentThreadStreamRuntime.isRunParked(runId, agent.getPubSub())) agent.abortRunStream(runId);
      // Also stop the run wherever it is actually executing — see
      // `requestRemoteAbort`. The local controller above only reaches steps
      // running in this process.
      await hooks.requestRemoteAbort(runId);
    };

    return {
      output,
      get fullStream() {
        return output.fullStream as ReadableStream<any>;
      },
      runId,
      threadId,
      resourceId,
      traceId: output.traceId,
      spanId: output.spanId,
      cleanup,
      abort,
    };
  } finally {
    if (!workflowExecutionOwnsDetach) detachExternalAbort();
  }
}

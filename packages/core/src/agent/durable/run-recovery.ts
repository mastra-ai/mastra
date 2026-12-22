import { DEFAULT_RESTART_CONCURRENCY, runWithConcurrency } from '../../mastra/run-with-concurrency';
import type { AIModelGenerationSpan, ExportedSpan, Span } from '../../observability';
import { SpanType, createObservabilityContext, getResumeTracingContext } from '../../observability';
import { RequestContext } from '../../request-context';
import type { ChunkType } from '../../stream';
import { ChunkFrom } from '../../stream';
import type { MastraModelOutput } from '../../stream/base/output';
import type { CoreTool } from '../../tools/types';
import type { WorkflowRunState } from '../../workflows/types';
import type { Agent } from '../agent';
import type { AgentExecutionOptions, PublicAgentExecutionOptions } from '../agent.types';
import { recoverySkip, TRANSIENT_RECOVERY_RETRY_DELAY_MS } from '../helpers';
import { MessageList } from '../message-list';
import { modelSpanAttributes } from '../model-span-attributes';
import { openAgentRunSpan } from '../run-span';
import { SaveQueueManager } from '../save-queue';
import type { DurableRunScopeGrant } from '../scopes';
import { restoreRunAgentScopes } from '../scopes';
import type { PendingSignalListener, AgentSignalInput } from '../signals';
import type { AgentThreadRunRegistration } from '../thread-stream-runtime';
import { agentThreadStreamRuntime, AgentThreadLeaseConflictError } from '../thread-stream-runtime';
import type { ToolsInput, AgentModelManagerConfig } from '../types';
import { releaseRemoteAbortListener } from './abort-transport';
import {
  AgentStreamEventTypes,
  RECOVER_SHUTDOWN_ERROR_ID,
  RECOVER_SNAPSHOT_NOT_FOUND_ERROR_ID,
  RECOVER_CHECKPOINT_NOT_AVAILABLE_ERROR_ID,
  RECOVER_RUN_SUSPENDED_ERROR_ID,
} from './constants';
import type { DefaultAgentExecutionEngine } from './execution-engine';
import type { ExecutionFence } from './execution-fence';
import { EXECUTION_ABANDONED_ERROR_ID, setExecutionClaim } from './execution-fence';
import { createRunAbortController } from './run-abort';
import { createRunCleanup } from './run-cleanup';
import { recordRunSavedMessages } from './run-message-refs';
import { getRunRegistryEntry, deleteRunRegistryEntry, setRunRegistryEntry } from './run-registry';
import type { DurableRunStart } from './run-start';
import { carrySegmentSpans, openedSegment } from './segment-spans';
import { durableRunSignalsStore } from './stored-signal-drain';
import type { DurableStreamAdapterResult } from './stream-adapter';
import { createDurableAgentStream, emitFinishEvent, emitOwnershipClaimedEvent } from './stream-adapter';
import { toLiveStructuredOutputSchema } from './structured-output-null-transform';
import type {
  DurableAgentRecoveredRun,
  DurableAgentRecoverActiveRunsOptions,
  DurableAgentRecoverActiveRunsResult,
  DurableAgentRecoverOptions,
  DurableAgentStreamResult,
  DurableAgenticWorkflowInput,
  RegistryModelListEntry,
  RunRegistryEntry,
  SerializableModelListEntry,
} from './types';
import { DurableProcessorRebuildError } from './utils/resolve-runtime';
import { restoreCompletionPolicy } from './utils/restore-completion';
import { readRunThread, restoreRunMemoryContext } from './utils/run-thread';
import { hydrateMessageListState } from './workflows/shared/message-list-state';

interface RehydratedRecoveryState {
  requestContext: RequestContext;
  /** The agent's defaults, read once for the recovered turn. */
  defaultOptions: PublicAgentExecutionOptions<any> | undefined;
  threadId?: string;
  resourceId?: string;
  messageList: MessageList;
  recoverAgentSpan?: Span<SpanType.AGENT_RUN>;
  recoverModelSpan?: AIModelGenerationSpan;
  registryEntry: any;
}

/**
 * Bind live fallback model instances to the persisted ids that llm-execution
 * looks them up by (#22594).
 *
 * Identity first: explicit ids are stable across resolutions, so an exact-id
 * match is definitive regardless of resolver ordering. Position is only
 * trusted among the leftover entries on both sides — regenerated-uuid ids,
 * which can never match a persisted id — and only when those residues line up
 * 1:1. Anything still unbound degrades to config-based resolution in the
 * llm-execution step. (A renamed explicit id is indistinguishable from a
 * fresh uuid and lands in the positional residue — an inherent limit of the
 * persisted contract.)
 */
interface RebindModelListResult {
  modelList: RegistryModelListEntry[] | undefined;
  boundById: number;
  boundByPosition: number;
  unbound: number;
}

function rebindRecoveredModelList(
  persisted: SerializableModelListEntry[],
  enabledLive: AgentModelManagerConfig[],
): RebindModelListResult {
  // Phase 1: bind by identity. Explicit ids are stable across resolutions, so
  // an exact match is definitive regardless of resolver order. Each live entry
  // binds at most once (first unused occurrence wins for duplicate ids).
  const pool = [...enabledLive];
  const bound = persisted.map(entry => {
    const i = pool.findIndex(live => live.id === entry.id);
    return i === -1 ? undefined : pool.splice(i, 1)[0];
  });
  const boundById = bound.filter(Boolean).length;

  // Phase 2: the leftovers on both sides carry regenerated uuids that can
  // never match, so position is the only signal left. Zip them — but only
  // when they pair 1:1; anything else risks mis-binding and stays unbound.
  if (persisted.length - boundById === pool.length) {
    for (let i = 0; i < bound.length; i++) {
      bound[i] ??= pool.shift();
    }
  }

  // Emit in persisted order: the persisted id wins (llm-execution looks live
  // models up by it), everything else comes from the bound live entry — same
  // field mapping as preparation.ts.
  const modelList: RegistryModelListEntry[] = [];
  persisted.forEach((entry, i) => {
    const live = bound[i];
    if (live) {
      modelList.push({
        id: entry.id,
        model: live.model,
        maxRetries: live.maxRetries ?? 0,
        enabled: true,
        headers: live.headers,
      });
    }
  });

  return {
    modelList: modelList.length ? modelList : undefined,
    boundById,
    boundByPosition: modelList.length - boundById,
    unbound: persisted.length - modelList.length,
  };
}

/** Recovers one orphaned durable run. See {@link Agent.recover}. */
export async function recoverDurableRun<OUTPUT>(
  run: DurableRunStart,
  runId: string,
  options?: DurableAgentRecoverOptions<OUTPUT>,
): Promise<DurableAgentStreamResult<OUTPUT>> {
  const { runtime, host, engine } = run;
  const { agent, hooks } = host;
  const workflowsStore = await engine.recoveryStore(runId, agent.name, host.guardrailLogger());

  // 1. Validate the persisted durable-agent input before claiming ownership
  //    so obvious caller errors fail fast.
  let { workflowInput } = await engine.loadRecoverableSnapshot(workflowsStore, runId, agent);
  engine.assertRecoveryActive();

  // A crashed run that was executing a stored version must recover on
  // *that* version. Resolution happens BEFORE lease acquisition so we never
  // delegate to a fork while holding the lease; reading the pin from the
  // pre-claim snapshot is safe because `agentVersionId` is stamped once at
  // preparation and never mutated. Unlike resume(), recover options carry
  // no call-site version selector, so the pin always wins here — recovery
  // is unattended and has no operator escape hatch.
  const pinnedAgent = await hooks.resolvePinnedVersion(workflowInput.agentVersionId, runId, 'recovery');
  if (pinnedAgent) {
    return (pinnedAgent as unknown as Agent<string, any, OUTPUT>).recover(runId, options);
  }

  // 2. Claim the run before resolving any live dependencies so a concurrent
  //    caller cannot finish first and leave this attempt using a stale
  //    snapshot.
  engine.assertRecoveryActive();
  const releaseLocalRecovery = engine.claimLocalRecovery(agent.id, agent.name, runId);
  const { controller: abortController, detach: detachExternalAbort } = createRunAbortController(options?.abortSignal);
  // Every exit from a recovery attempt releases the local claim and the
  // forwarding listener installed on the caller's signal, on success and on
  // setup errors alike, so the caller's composite signal does not accumulate
  // listeners. Idempotent: the ownership guard below and the recovered
  // workflow promise can both reach it.
  let recoveryReleased = false;
  const releaseRecovery = () => {
    if (recoveryReleased) return;
    recoveryReleased = true;
    detachExternalAbort();
    releaseLocalRecovery();
  };

  let executionFence: ExecutionFence | undefined;
  let recoveryState: RehydratedRecoveryState;
  let finishPublishedBeforeCrash: boolean;
  let claimedSnapshot: WorkflowRunState;
  // Until the recovered workflow promise owns the release, every error on the
  // path to it must still free the caller's listener and the local claim.
  let recoveryHandedOff = false;
  try {
    // Claim the run only while no execution is live, or take it over from
    // the live one under `force`, before reading its state: from here on any
    // other execution can no longer write (#23734).
    executionFence = await engine.claimExecution(
      runId,
      options?.force ? 'takeover' : 'recover',
      host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub,
      host.logger(),
      runtime.untrackedRunLiveness(runId, workflowInput),
    );
    engine.assertRecoveryActive();
    // An earlier owner may have completed while this one claimed. Re-read
    // after the claim and recover from that authoritative snapshot, never
    // from the pre-claim copy.
    const loaded = await engine.loadRecoverableSnapshot(workflowsStore, runId, agent);
    workflowInput = loaded.workflowInput;
    claimedSnapshot = loaded.snapshot;
    // map-final-output publishes FINISH before saving its result. Restart skips
    // that saved success, so recovery must publish FINISH for the new subscriber.
    finishPublishedBeforeCrash = loaded.finishPublishedBeforeCrash;
    // Before anything is registered, so a failed load leaves only the claim to release.
    await runtime.loadRecalledMessages(runId, loaded.snapshot);
    executionFence.throwIfLost();
    recoveryState = await rehydrateRecoveryState(run, {
      runId,
      workflowInput,
      abortController,
      onTerminalDeadline: detachExternalAbort,
      executionFence,
      originalSpansEnded: loaded.originalSpansEnded,
      openStepsOf: loaded.openStepsOf,
      latestMessageListState: await runtime.loadLatestMessageListState(workflowsStore, runId, loaded.snapshot),
      checkpointScopeGrant: await engine.loadCheckpointScopeGrant(workflowsStore, loaded.snapshot),
    });
    // Memory is resolved from the rehydrated context; rehydration does not write to it.
    await runtime.coverMemory(executionFence, recoveryState.requestContext, true);
    runtime.trackRecoveredEntry(executionFence, recoveryState.registryEntry as unknown as RunRegistryEntry);
    engine.assertRecoveryActive();
  } catch (error) {
    try {
      const settlement = await executionFence?.settle(async () => {});
      if (executionFence && settlement !== 'superseded' && engine.shouldReportRecoveryFailure(error)) {
        await reportRecoveryFailure(run, runId, error, executionFence.generation);
      }
    } finally {
      // The report itself can throw — a logger that fails must not skip the
      // release of the caller's listener and the local claim.
      releaseRecovery();
    }
    throw error;
  }

  try {
    const { requestContext, threadId, resourceId, messageList, recoverAgentSpan, recoverModelSpan, registryEntry } =
      recoveryState;
    if (executionFence.generation !== undefined) {
      // Record the earliest event from the step the persisted snapshot will re-execute.
      // A replay can then omit the abandoned tail without losing completed iterations.
      const supersededFrom = await engine.recoverySupersededFrom(
        workflowsStore,
        runId,
        claimedSnapshot,
        () => host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub,
        () => host.logger(),
      );
      await emitOwnershipClaimedEvent(
        host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub,
        runId,
        executionFence.generation,
        supersededFrom,
      ).catch(error => {
        host.logger().warn(`[DurableAgent] recover(${runId}) failed to announce its claim on the run stream`, {
          runId,
          error,
        });
      });
    }
    setExecutionClaim(requestContext, runId, executionFence.claim);
    registryEntry.executionFence = executionFence;

    // 3. Cleanup plumbing (mirrors stream()/resume()).
    // Assigned once the recovered stream is created below so the shared
    // performCleanup() closure can unsubscribe the pubsub reader (via
    // streamCleanup) from both the auto-cleanup timer and the explicit
    // cleanup() path — mirroring observe().
    let streamCleanup: (() => void) | undefined;
    const cleanupOwnedRegistryState = () => {
      // A warm resume reuses the registry entry but replaces its execution fence.
      if (registryEntry.executionFence !== executionFence) return;
      if (runtime.registry.get(runId) === registryEntry) {
        runtime.registry.cleanup(runId);
      }
      if (getRunRegistryEntry(runId, host.getMastra()) === registryEntry) {
        deleteRunRegistryEntry(runId, host.getMastra());
        // The topic stays when the run's latest execution here (this one or a
        // later resume()) lost the run: whoever took it over writes to it.
        if (!runtime.isReaderUnverified(executionFence) && (registryEntry.executionFence?.ownsRunTopics() ?? true))
          runtime.clearPubsubTopic(runId, registryEntry);
      }
    };
    // A recovered stream whose *setup* fails (e.g. its pubsub subscription
    // rejects) never reaches the destructure below, but onError still arms the
    // auto-cleanup timer from inside that failure. Track the recovered output
    // separately so the release closure can skip revoking a continuation that
    // was never created — same guard #setupRecoveredStream uses for the
    // partially-built stream it discards.
    let cleanupOutput: MastraModelOutput<OUTPUT> | undefined;
    // Single cleanup path for the auto-cleanup timer, the explicit cleanup(),
    // and the recovery error paths. Revokes continuation before unsubscribing
    // the pubsub reader, then tears down the owned registry entries. Runs at
    // most once.
    const runCleanup = createRunCleanup({
      scheduleTimer: cleanup => runtime.scheduleReaderCleanup(executionFence, cleanup),
      release: () => {
        hooks.forgetRunRelease(runId, runCleanup.run);
        if (cleanupOutput) {
          agentThreadStreamRuntime.closeRunContinuation(cleanupOutput, agent.getPubSub());
        }
        streamCleanup?.();
        cleanupOwnedRegistryState();
      },
    });
    const performCleanup = runCleanup.run;
    const scheduleAutoCleanup = runCleanup.schedule;

    let workflow: ReturnType<DefaultAgentExecutionEngine['getWorkflow']>;
    try {
      engine.assertRecoveryActive();
      workflow = host.workflow();
    } catch (error) {
      const settlement = await executionFence.settle(async () => {});
      if (settlement !== 'superseded' && engine.shouldReportRecoveryFailure(error)) {
        await reportRecoveryFailure(run, runId, error, executionFence.generation);
      }
      releaseRecovery();
      throw error;
    }

    // 4. Register the reconstructed state and recovered stream only after
    //    claiming the run.
    const { stream, threadRegistration } = await setupRecoveredStream(run, {
      runId,
      workflowInput,
      requestContext,
      defaultOptions: recoveryState.defaultOptions,
      threadId,
      resourceId,
      messageList,
      registryEntry,
      options,
      scheduleAutoCleanup,
      executionFence,
    }).catch(error => {
      releaseRecovery();
      throw error;
    });
    const { output, cleanup: createdStreamCleanup, ready } = stream;
    streamCleanup = createdStreamCleanup;
    // A terminal event during setup can release the segment before it is registered here.
    if (!runCleanup.done) hooks.rememberRunRelease(runId, performCleanup);
    // Now that the recovered output exists, let the cleanup closure above
    // revoke its continuation.
    cleanupOutput = output;
    // The recovery's strict registration has resolved, so the claim can name its stream before restartRun
    // dispatches the workflow.
    // The same decision #setupRecoveredStream registered the stream with: the run's own marker alone.
    const producedRecovery =
      threadRegistration !== undefined &&
      runtime.producesThreadStream(workflowInput.options?.callOutputProcessors === true);
    runtime.setClaimThreadStream(requestContext, runId, executionFence, threadRegistration, producedRecovery);
    if (producedRecovery) runtime.detachProducedRunOnShutdown(registryEntry, executionFence);
    if (producedRecovery) {
      // A recovered stream is new to followers and has no `start` of its own; the relay used to open a resumed
      // stream with a synthetic one, and a produced one gets it from here, before any worker writes to it.
      await runtime.publishProducedStart(requestContext, runId, executionFence, {
        type: 'start',
        runId,
        from: ChunkFrom.AGENT,
        payload: { messageId: output.messageId },
      } as ChunkType<any>);
    }
    const recoveryPubsub = hooks.fenceRunPubSub(executionFence, abortController);

    // 5. Re-drive the workflow from the persisted snapshot in the background
    //     and delete snapshot rows on non-suspended terminals (same contract
    //     as start()/resume()). Errors are also broadcast via `emitError` so
    //     observers on the pubsub topic see the failure. Callers who await
    //     the returned `workflowExecution` (e.g. `recoverActiveRuns()`) see
    //     the raw rejection so they can classify the run as failed.
    // Races the claim's loss so a recovery that lost the run settles promptly
    // even if the workflow ignores the abort.
    const workflowExecution = executionFence.run(() =>
      engine
        .raceFenceLoss(ready, executionFence)
        .then(async () => {
          const result = await runtime.withSuspensionAfterPersist(runId, () =>
            engine.restartRun(
              workflow,
              executionFence,
              recoveryPubsub,
              host.logger(),
              resourceId,
              requestContext,
              createObservabilityContext({ currentSpan: recoverAgentSpan }),
            ),
          );
          if (finishPublishedBeforeCrash && result?.status === 'success') {
            // The run's result is map-final-output's saved output, passed through
            // execute-scorers unchanged: the same payload the lost FINISH carried.
            const { output: finalOutput, stepResult, tracingTermination, stopCause } = result.result;
            // map-final-output, which ends the recovered spans, did not re-run. It saved the outcome
            // it ended the run's spans with, so the recovered pair ends the same way.
            recoverModelSpan?.end({ ...tracingTermination });
            recoverAgentSpan?.end({ ...tracingTermination, output: { text: finalOutput?.text } });
            const finishData = { output: finalOutput, stepResult, ...(stopCause && { stopCause }) };
            // The run ended before the crash and nothing settles it again, so a produced stream ends here.
            await runtime.publishTerminal(
              runId,
              { type: AgentStreamEventTypes.FINISH, runId, data: finishData },
              () => emitFinishEvent(recoveryPubsub, runId, finishData),
              { status: 'success' },
            );
          }
          if (result?.status === 'suspended' && options?.closeOnSuspend) {
            // Same contract as resume(): close on the persisted suspension,
            // after flushing and delivering already-published events.
            await host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub.flush();
            await stream.waitForEventDelivery();
            executionFence.throwIfLost();
            stream.detach();
          }
          // Snapshot cleanup runs for every non-suspended terminal (success or
          // failed) so storage stays bounded — mirrors the start()/resume()
          // contract — but only while this recovery still owns the run.
          const finished = !!result?.status && result.status !== 'suspended';
          await executionFence.settle(async () => {
            if (finished && !engine.keepsFinishedRunHistory) await hooks.deleteRunSnapshots(runId);
            if (finished) await releaseRemoteAbortListener(runId, host.getMastra());
          });
          if (result?.status === 'failed') {
            throw engine.workflowFailureError((result as any).error, 'Workflow recover failed');
          }
        })
        .catch(async error => {
          if (error?.id === RECOVER_SHUTDOWN_ERROR_ID) {
            await executionFence.abandon();
          }
          const executionError = engine.workflowExecutionError(error, 'Workflow recover failed');
          // Settles a recovery that failed before the run finished; otherwise
          // returns the settlement reached above.
          const settlement = await executionFence.settle(async () => {});
          if (settlement === 'superseded') {
            // Nothing is reported for a superseded recovery, so nothing else
            // ends the recovered spans; stores only persist span ends.
            const output = { status: 'interrupted' as const, reason: 'recovery superseded' };
            recoverModelSpan?.end({ output, outcome: 'interrupted', stopReason: null, stopReasonContext: null });
            recoverAgentSpan?.end({ output, outcome: 'interrupted', stopReason: null, stopReasonContext: null });
            // The execution that took the run over holds the thread lease under
            // the same runId and owns the run's topic: leave both to it.
            await threadRegistration?.rollback({ releaseLease: false });
            performCleanup();
          } else if (
            !runtime.isTimedOut(executionFence) &&
            !(await reportRecoveryFailure(run, runId, executionError, executionFence.generation))
          ) {
            await threadRegistration?.rollback();
            performCleanup();
          }
          throw executionError;
        })
        .finally(releaseRecovery),
    );
    recoveryHandedOff = true;
    const trackedRecoverEntry = getRunRegistryEntry(runId, host.getMastra());
    if (trackedRecoverEntry) {
      trackedRecoverEntry.workflowExecution = workflowExecution;
    }
    // Guard against unhandled rejection warnings for callers who don't await
    // `workflowExecution` (single-run `recover()` returns a stream, not the
    // workflow promise). Errors are already surfaced through `emitError` /
    // the stream's `onError` callback.
    workflowExecution.catch(() => {});

    // Route the explicit cleanup through the shared performCleanup() so it, the
    // auto-cleanup timer, and the recovery error paths release the same resources.
    const cleanup = performCleanup;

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
    if (!recoveryHandedOff) releaseRecovery();
  }
}

/** Recovers every orphaned run of the agent, or the one `options.runId` names. See {@link Agent.recoverActiveRuns}. */
export async function recoverActiveDurableRuns(
  run: DurableRunStart,
  options: DurableAgentRecoverActiveRunsOptions,
): Promise<DurableAgentRecoverActiveRunsResult> {
  const { runtime, host, engine } = run;
  const { agent } = host;
  if (host.getMastra()?.__shuttingDown) return { recovered: [], succeeded: 0, failed: 0 };
  const { runId, ...discoveryOptions } = options;

  // Without fencing in the workflows store nothing is fenced, memory included.
  const storage = host.getMastra()?.getStorage();
  if (!(await engine.warnIfUnfenced(await storage?.getStore('workflows'), 'workflows', host.guardrailLogger()))) {
    await engine.warnIfUnfenced(await storage?.getStore('memory'), 'memory', host.guardrailLogger());
  }

  let targetRunIds: string[];
  if (runId) {
    // Like discovery, an explicit run is only recovered while its snapshot is
    // `running`: a finished run has nothing to recover, and a suspended one
    // waits for resume().
    targetRunIds = (await engine.isRunningSnapshot(runId)) ? [runId] : [];
  } else {
    const { runs } = await agent.listActiveRuns(discoveryOptions);
    targetRunIds = runs.map(r => r.runId);
  }

  const outcomes: (DurableAgentRecoveredRun | undefined)[] = new Array(targetRunIds.length);
  const timeoutOutcome = (targetRunId: string): DurableAgentRecoveredRun => ({
    runId: targetRunId,
    status: 'skipped',
    reason: 'recovery-timeout',
    retryAt: Date.now() + TRANSIENT_RECOVERY_RETRY_DELAY_MS,
  });

  await runWithConcurrency(
    targetRunIds.map((targetRunId, index) => ({ targetRunId, index })),
    DEFAULT_RESTART_CONCURRENCY,
    async ({ targetRunId, index }) => {
      if (host.getMastra()?.__shuttingDown) return;
      if (runtime.hasRecoveryAttempt(targetRunId)) {
        outcomes[index] = timeoutOutcome(targetRunId);
        return;
      }
      const attempt = runtime.startRecoveryAttempt(
        targetRunId,
        async (): Promise<DurableAgentRecoveredRun | undefined> => {
          if (host.getMastra()?.__shuttingDown) return;
          let runError: Error | undefined;
          let started = false;
          try {
            // Delegate to the single-run streamable recover path so each run
            // benefits from the rebuilt registry entry (message list, memory,
            // saveQueueManager, request context, agent span) and the pubsub
            // stream / terminal snapshot-cleanup contract stays identical to
            // `recover()`. We don't surface the per-run stream here — bulk
            // callers only care about counts — so we just await the workflow
            // execution promise that `recover()` parks on the registry entry,
            // capture any failure it surfaces via `onError`, and drop the
            // stream. `recover()` cleans up on its own after FINISH/ERROR and keeps
            // suspended runs registered, so thread subscribers still see the
            // terminal event and a later approval can resume the run (#25891).
            // With auto-cleanup disabled nothing else releases a finished run, and
            // bulk callers never get the cleanup handle. Release it once the
            // terminal event has been delivered; suspended runs never get here.
            let releaseAfterTerminal: (() => void) | undefined;
            const onTerminal = () => {
              if (agent.__getStreamBus()?.cleanupTimeoutMs === 0) setTimeout(() => releaseAfterTerminal?.(), 0);
            };
            const { cleanup } = await agent.recover(targetRunId, {
              onError: ({ error }) => {
                runError = error instanceof Error ? error : new Error(String(error));
                onTerminal();
              },
              onFinish: onTerminal,
              onAbort: onTerminal,
            });
            started = true;
            releaseAfterTerminal = cleanup;
            try {
              const workflowExecution = getRunRegistryEntry(targetRunId, host.getMastra())?.workflowExecution;
              if (workflowExecution) {
                await workflowExecution;
              }
            } catch (error) {
              cleanup();
              throw error;
            }
            if (runError) throw runError;
            return { runId: targetRunId, status: 'success' };
          } catch (error) {
            const errorId = (error as { id?: unknown })?.id;
            if (!runError && (errorId === RECOVER_SHUTDOWN_ERROR_ID || errorId === EXECUTION_ABANDONED_ERROR_ID)) {
              return { runId: targetRunId, status: 'skipped' };
            }
            if (!started) {
              // The checkpoint disappeared or the run suspended between discovery and recovery.
              if (
                errorId === RECOVER_SNAPSHOT_NOT_FOUND_ERROR_ID ||
                errorId === RECOVER_CHECKPOINT_NOT_AVAILABLE_ERROR_ID ||
                errorId === RECOVER_RUN_SUSPENDED_ERROR_ID
              )
                return;
              const skipped = recoverySkip(error);
              if (skipped) {
                if (skipped.reason === 'transient-error') {
                  host
                    .getMastra()
                    ?.getLogger()
                    ?.warn(`[DurableAgent] Deferring recovery of run ${targetRunId} after a transient error`, {
                      error,
                      retryAt: skipped.retryAt,
                    });
                }
                return { runId: targetRunId, status: 'skipped', ...skipped };
              }
            }
            const err = runError ?? (error instanceof Error ? error : new Error(String(error)));
            host
              .getMastra()
              ?.getLogger?.()
              ?.error?.(`[DurableAgent] Failed to recover run ${targetRunId}: ${err.message}`, { error: err });
            return { runId: targetRunId, status: 'failed', error: err };
          }
        },
      );
      const mastra = host.getMastra();
      const bounded = mastra
        ? await mastra.__awaitDurableRecoveryAttempt(attempt, `durable agent ${agent.id} run ${targetRunId}`)
        : { value: await attempt };
      outcomes[index] = bounded ? bounded.value : timeoutOutcome(targetRunId);
    },
  );

  const recovered = outcomes.filter((outcome): outcome is DurableAgentRecoveredRun => outcome !== undefined);
  const succeeded = recovered.filter(outcome => outcome.status === 'success').length;
  const failed = recovered.filter(outcome => outcome.status === 'failed').length;
  return { recovered, succeeded, failed };
}

/**
 * Rebuild and register the stream for a claimed recovery attempt. Rolls back
 * every partial registration and releases the claim if setup fails.
 */
async function setupRecoveredStream<OUTPUT>(
  run: DurableRunStart,
  {
    runId,
    workflowInput,
    requestContext,
    defaultOptions,
    threadId,
    resourceId,
    messageList,
    registryEntry,
    options,
    scheduleAutoCleanup,
    executionFence,
  }: {
    runId: string;
    workflowInput: DurableAgenticWorkflowInput;
    requestContext: RequestContext;
    defaultOptions: PublicAgentExecutionOptions<any> | undefined;
    threadId?: string;
    resourceId?: string;
    messageList: MessageList;
    registryEntry: any;
    options?: DurableAgentRecoverOptions<OUTPUT>;
    scheduleAutoCleanup: () => void;
    executionFence: ExecutionFence;
  },
): Promise<{
  stream: DurableStreamAdapterResult<OUTPUT>;
  threadRegistration?: AgentThreadRunRegistration;
}> {
  const { runtime, host, engine } = run;
  const { agent } = host;
  let streamCleanup: (() => void) | undefined;
  let streamOutput: MastraModelOutput<OUTPUT> | undefined;
  let threadRegistration: AgentThreadRunRegistration | undefined;
  try {
    engine.assertRecoveryActive();
    executionFence.throwIfLost();
    registryEntry.messageList = messageList;
    registryEntry.agentId = agent.id;
    runtime.registry.registerWithMessageList(runId, registryEntry, messageList, {
      threadId,
      resourceId,
    });
    setRunRegistryEntry(runId, registryEntry, host.getMastra());
    await runtime.attachStreamPublisher(runId, { threadId, resourceId });

    // Recovered runs run the agent's default lifecycle callbacks like stream() does, then the
    // caller's. Both run (rather than the caller replacing the default) because
    // recoverActiveRuns() and automatic recovery always pass their own bookkeeping callbacks.
    const onFinish = async (result: any) => {
      await defaultOptions?.onFinish?.(result);
      await options?.onFinish?.(result);
    };
    const onErrorCallback = async (error: any) => {
      await defaultOptions?.onError?.(error);
      await options?.onError?.(error);
    };
    const onAbortCallback = async (data: any) => {
      await defaultOptions?.onAbort?.(data);
      await options?.onAbort?.(data);
    };

    // Persistent backends may retain chunks from the pre-crash segment.
    const recoverOffset = await engine.getPubsubOffset(
      host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub,
      runId,
    );
    engine.assertRecoveryActive();
    executionFence.throwIfLost();
    const stream = createDurableAgentStream<OUTPUT>({
      pubsub: host.streamBus().forRun(agent.__usesSharedRunLog()).pubsub,
      runId,
      minGeneration: executionFence.generation,
      onTerminalEvent: runtime.owningReaderTerminal(runId, executionFence),
      messageId: workflowInput.messageId ?? crypto.randomUUID(),
      model: {
        modelId: workflowInput.modelConfig?.modelId,
        provider: workflowInput.modelConfig?.provider,
        version: 'v3',
      },
      threadId,
      resourceId,
      offset: recoverOffset,
      onChunk: options?.onChunk,
      experimentalTransform: options?.experimentalTransform,
      onStepFinish: options?.onStepFinish,
      onFinish,
      onStreamFinished: scheduleAutoCleanup,
      onError: async error => {
        await onErrorCallback(error);
        scheduleAutoCleanup();
      },
      onAbort: async data => {
        try {
          await onAbortCallback(data);
        } finally {
          scheduleAutoCleanup();
        }
      },
      onSuspended: options?.onSuspended,
      // Close (when requested) on the persisted workflow result in recover(),
      // not on the SUSPENDED event, which can precede a resumable snapshot.
      closeOnSuspend: false,
      messageList,
      messageListFollowsStream: () => !engine.executesStepsLocally,
      structuredOutput: registryEntry.structuredOutput,
      requestContext: registryEntry.requestContext,
      tracingContext: registryEntry.agentSpan ? { currentSpan: registryEntry.agentSpan } : undefined,
      returnScorerData: workflowInput.options?.returnScorerData,
    });
    streamCleanup = stream.cleanup;
    streamOutput = stream.output;
    await engine.raceFenceLoss(stream.ready, executionFence).catch(error => {
      if (runtime.isTimedOut(executionFence)) return stream.ready;
      throw error;
    });
    if ((await runtime.redeliverDeadlineError(registryEntry, executionFence)) || runtime.isTimedOut(executionFence)) {
      return { stream, threadRegistration };
    }
    engine.assertRecoveryActive();

    const recoverStreamOptions: AgentExecutionOptions<OUTPUT> = {
      runId,
      requestContext,
      ...(threadId
        ? {
            memory: {
              thread: threadId,
              ...(resourceId ? { resource: resourceId } : {}),
            },
          }
        : {}),
    } as AgentExecutionOptions<OUTPUT>;
    executionFence.throwIfLost();
    threadRegistration = await agentThreadStreamRuntime.registerRun(
      agent,
      stream.output,
      recoverStreamOptions,
      agent.getPubSub(),
      {
        strict: true,
        ...(options?.closeOnSuspend ? {} : { continuation: 'across-suspension' as const }),
        validate: () => {
          engine.assertRecoveryActive();
          executionFence.throwIfLost();
        },
        generation: executionFence.generation,
        // An owned deadline is lost but still owns the run. Only a takeover does not.
        ownershipLost: () => !executionFence.ownsRunTopics(),
        stepOwner: () => getRunRegistryEntry(runId, host.getMastra()),
        signalsStore: workflowInput.signalsStored
          ? await durableRunSignalsStore({ mastra: host.getMastra(), runId, input: workflowInput, requestContext })
          : undefined,
        resolveSignalsStore: workflowInput.signalsStored
          ? () => durableRunSignalsStore({ mastra: host.getMastra(), runId, input: workflowInput, requestContext })
          : undefined,
        // The recovering process holds no call-time processors, so only the run's own marker decides.
        ...(runtime.producesThreadStream(workflowInput.options?.callOutputProcessors === true)
          ? // Local subscribers get the recovered stream's start from the local copy, as for a produced resume.
            { produced: true, resumes: true }
          : {}),
      },
    );
    engine.assertRecoveryActive();
    executionFence.throwIfLost();
    return { stream, threadRegistration };
  } catch (error) {
    const settlement = await executionFence.settle(async () => {});
    try {
      // A superseded execution leaves the thread lease to the new owner,
      // which holds it under the same runId.
      await threadRegistration?.rollback({ releaseLease: settlement !== 'superseded' });
    } catch (rollbackError) {
      host
        .getMastra()
        ?.getLogger?.()
        ?.warn?.(`[DurableAgent] recover(${runId}) failed to roll back thread registration: ${rollbackError}`);
    }
    if (streamOutput) {
      agentThreadStreamRuntime.closeRunContinuation(streamOutput, agent.getPubSub());
    }
    streamCleanup?.();
    if (runtime.registry.get(runId) === registryEntry) {
      runtime.registry.cleanup(runId);
    }
    if (getRunRegistryEntry(runId, host.getMastra()) === registryEntry) {
      deleteRunRegistryEntry(runId, host.getMastra());
    }
    if (settlement !== 'superseded') {
      await reportRecoveryFailure(run, runId, error, executionFence.generation);
    }
    throw error;
  }
}

async function reportRecoveryFailure(
  run: DurableRunStart,
  runId: string,
  error: unknown,
  generation: number | undefined,
): Promise<boolean> {
  const { host, engine } = run;
  const { hooks } = host;
  // Late setup can fail after pubsub teardown; preserve the failure outcome without publishing.
  if (host.getMastra()?.__shuttingDown || !engine.shouldReportRecoveryFailure(error)) return false;
  const normalizedError = error instanceof Error ? error : new Error(String(error));
  if (normalizedError instanceof AgentThreadLeaseConflictError) {
    return false;
  }

  try {
    await hooks.emitError(runId, normalizedError, generation);
    return true;
  } catch (reportingError) {
    host
      .getMastra()
      ?.getLogger?.()
      ?.warn?.(`[DurableAgent] recover(${runId}) failed to publish terminal error: ${reportingError}`);
    return false;
  }
}

/** Rebuilds process-local recovery state from the persisted durable workflow input. */
async function rehydrateRecoveryState(
  run: DurableRunStart,
  {
    runId,
    workflowInput,
    abortController,
    onTerminalDeadline,
    executionFence,
    originalSpansEnded,
    openStepsOf,
    latestMessageListState,
    checkpointScopeGrant,
  }: {
    runId: string;
    workflowInput: DurableAgenticWorkflowInput;
    abortController: AbortController;
    // Forwarded to `installAbortWithTotalTimeout` so the caller's listener goes at the deadline too.
    onTerminalDeadline?: () => void;
    executionFence: ExecutionFence;
    originalSpansEnded: boolean;
    /** The generations whose MODEL_STEP the crash left open, when the snapshot names them. */
    openStepsOf?: string[];
    /** The transcript as of the crash; `workflowInput` only has the one the run started with. */
    latestMessageListState?: unknown;
    checkpointScopeGrant: DurableRunScopeGrant;
  },
): Promise<RehydratedRecoveryState> {
  const { runtime, host } = run;
  const { agent, hooks } = host;
  const requestContext: RequestContext = workflowInput.requestContextEntries
    ? new RequestContext(Object.entries(workflowInput.requestContextEntries) as Iterable<readonly [string, unknown]>)
    : new RequestContext();
  restoreRunAgentScopes(requestContext, checkpointScopeGrant);

  const { threadId, resourceId } = readRunThread(workflowInput);
  restoreRunMemoryContext(requestContext, workflowInput, { threadId, resourceId });

  const messageList = new MessageList({ threadId, resourceId });
  try {
    // The persisted input keeps messages memory already stores as refs.
    messageList.deserialize(
      await hydrateMessageListState(
        { getInitData: () => workflowInput, mastra: host.getMastra() },
        workflowInput.messageListState,
      ),
    );
  } catch (error) {
    host
      .getMastra()
      ?.getLogger?.()
      ?.warn?.(`[DurableAgent] recover(${runId}) messageList deserialize skipped: ${error}`);
  }

  const wrapped = hooks.agentForExecution();
  let model;
  try {
    model = await wrapped.getModel({ requestContext });
  } catch (error) {
    host
      .getMastra()
      ?.getLogger?.()
      ?.warn?.(`[DurableAgent] Failed to resolve model during recover(${runId}): ${error}`);
  }
  // A per-call `model` is a live instance and cannot be persisted, so recovery
  // resolves the agent's own model instead. Say so rather than switching silently.
  const persistedModelId = workflowInput.modelConfig?.modelId;
  if (model && persistedModelId && model.modelId !== persistedModelId) {
    host
      .getMastra()
      ?.getLogger?.()
      ?.warn?.(
        `[DurableAgent] recover(${runId}) continues with the agent's model '${model.modelId}'; the run started with '${persistedModelId}', which cannot be restored.`,
      );
  }
  executionFence.throwIfLost();

  // Restore the live fallback model list the run was prepared with (#22594).
  // The persisted (enabled-only, ordered) list is the source of truth for
  // the run's shape; the live resolution is the only source of real model
  // instances. Ids regenerate on every resolution (`toFallbackEntry` assigns
  // `mdl.id ?? randomUUID()`), so live entries must be rebound to the
  // persisted ids that llm-execution looks models up by — identity first,
  // position only for the unidentifiable residue (see
  // rebindRecoveredModelList).
  let modelList: RegistryModelListEntry[] | undefined;
  const persistedModelList = workflowInput.modelList;
  if (persistedModelList?.length) {
    try {
      const liveModelList = await wrapped.getModelList(requestContext);
      const enabledLive = (liveModelList ?? []).filter(entry => entry.enabled !== false);
      const rebound = rebindRecoveredModelList(persistedModelList, enabledLive);
      modelList = rebound.modelList;
      if (rebound.unbound > 0) {
        host
          .getMastra()
          ?.getLogger?.()
          ?.warn?.(
            `[DurableAgent] recover(${runId}) model list drifted (persisted ${persistedModelList.length} enabled entries, resolved ${enabledLive.length}); ` +
              `bound ${rebound.boundById} by id, ${rebound.boundByPosition} by position; ${rebound.unbound} will resolve from serialized config`,
          );
      }
    } catch (error) {
      host
        .getMastra()
        ?.getLogger?.()
        ?.warn?.(`[DurableAgent] Failed to resolve model list during recover(${runId}): ${error}`);
    }
  }
  executionFence.throwIfLost();

  // Like step-level rehydration, fail recovery rather than run the recovered
  // turn without memory (nothing it produces would be persisted).
  let memory;
  try {
    memory = await wrapped.getMemory({ requestContext });
  } catch (error) {
    host
      .getMastra()
      ?.getLogger?.()
      ?.error?.(`[DurableAgent] Failed to resolve memory during recover(${runId}): ${error}`);
    throw new DurableProcessorRebuildError(agent.id, error);
  }
  executionFence.throwIfLost();

  const defaultOptions = await wrapped.getDefaultOptions({ requestContext });

  // The entry below carries a live model, so resolveRuntimeDependencies trusts
  // it as fully hydrated and never rebuilds tools — they must be restored here.
  let tools: Record<string, CoreTool> = {};
  let workspace;
  try {
    tools = await wrapped.getToolsForExecution({
      runId,
      threadId,
      resourceId,
      requestContext,
      resolvedDefaultOptions: defaultOptions,
      memoryConfig: workflowInput.state?.memoryConfig,
      autoResumeSuspendedTools: workflowInput.options?.autoResumeSuspendedTools,
      clientTools: workflowInput.options?.clientTools as ToolsInput | undefined,
      // Tools a processor (ToolSearch) loaded mid-run are only recorded in the run's transcript (#26437).
      runMessages: latestMessageListState
        ? new MessageList({ threadId, resourceId })
            .deserialize(latestMessageListState as Parameters<MessageList['deserialize']>[0])
            .get.all.db()
        : undefined,
    });
    workspace = await wrapped.getWorkspace({ requestContext });
  } catch (error) {
    host.getMastra()?.getLogger?.()?.warn?.(`[DurableAgent] recover(${runId}) tool resolution failed: ${error}`);
  }
  executionFence.throwIfLost();

  const saveQueueManager = memory
    ? new SaveQueueManager({
        logger: host.getMastra()?.getLogger?.() as any,
        memory,
        onSaved: recordRunSavedMessages(runId, host.getMastra()),
      })
    : undefined;
  const backgroundTasksConfig = agent.getBackgroundTasksConfig?.();
  const backgroundTaskManager = host.getMastra()?.backgroundTaskManager;

  let inputProcessors: any[] = [];
  let llmRequestInputProcessors: any[] = [];
  let outputProcessors: any[] = [];
  let errorProcessors: any[] = [];
  try {
    inputProcessors = (await (wrapped as any).listInputProcessors?.(requestContext)) ?? [];
    llmRequestInputProcessors = (await (wrapped as any).__listLLMRequestProcessors?.(requestContext)) ?? [];
    outputProcessors = (await (wrapped as any).listOutputProcessors?.(requestContext)) ?? [];
    errorProcessors = (await (wrapped as any).listErrorProcessors?.(requestContext)) ?? [];
  } catch (error) {
    // Running the recovered turn without its processors would silently skip guardrails.
    host.getMastra()?.getLogger?.()?.error?.(`[DurableAgent] recover(${runId}) processor resolution failed: ${error}`);
    throw new DurableProcessorRebuildError(agent.id, error);
  }
  executionFence.throwIfLost();

  const processorStates = new Map<string, any>();
  const origAgentSpanData = workflowInput.agentSpanData as ExportedSpan<SpanType.AGENT_RUN> | undefined;
  const origModelSpanData = workflowInput.modelSpanData as ExportedSpan<SpanType.MODEL_GENERATION> | undefined;
  let recoverAgentSpan: Span<SpanType.AGENT_RUN> | undefined;
  let recoverModelSpan: AIModelGenerationSpan | undefined;
  const observabilityEntrypoint = host.getMastra()?.observability;
  if (observabilityEntrypoint) {
    // The crashed process never ended the original spans, and stores persist
    // only span-end events, so end them here — otherwise the recovered span
    // below is parented under a root that never lands (or stays RUNNING).
    // Skip when they were already ended: as `suspended` before a resume, or
    // by map-final-output before the crash.
    if (!originalSpansEnded) {
      try {
        const observability = observabilityEntrypoint.getSelectedInstance({ requestContext });
        const output = { status: 'interrupted' as const, reason: 'run recovered after its process stopped' };
        if (origModelSpanData)
          observability
            ?.rebuildSpan(origModelSpanData)
            ?.end({ output, outcome: 'interrupted', stopReason: null, stopReasonContext: null });
        if (origAgentSpanData)
          observability
            ?.rebuildSpan(origAgentSpanData)
            ?.end({ output, outcome: 'interrupted', stopReason: null, stopReasonContext: null });
      } catch (error) {
        host.getMastra()?.getLogger?.()?.warn?.(`[DurableAgent] Failed to end interrupted spans: ${error}`);
      }
    }
    try {
      const persistedHead = persistedModelList?.find(entry => entry.enabled);
      const agentTracingPolicy =
        typeof wrapped.getTracingPolicy === 'function' ? wrapped.getTracingPolicy() : undefined;
      recoverAgentSpan = openAgentRunSpan({
        agent: wrapped,
        entity: wrapped,
        runId,
        kind: 'recovered',
        tracingPolicy: agentTracingPolicy,
        // The persisted list is the run's shape: the recovered step tries its
        // first enabled entry first, as the live model rebound to that id, or
        // rebuilt from the serialized config when the resolver no longer returns it.
        attributes: modelSpanAttributes(
          modelList?.find(entry => entry.id === persistedHead?.id)?.model ?? persistedHead?.config ?? model,
        ),
        metadata: {
          recovered: true,
          ...(origAgentSpanData?.id ? { recoveredFromSpanId: origAgentSpanData.id } : {}),
        },
        resumeFrom: getResumeTracingContext(origAgentSpanData),
        requestContext,
        mastra: host.getMastra(),
      });
      recoverModelSpan = recoverAgentSpan?.createChildSpan({
        type: SpanType.MODEL_GENERATION,
        outcome: null,
        name: `llm: '${model?.modelId ?? ''}'`,
        attributes: { model: model?.modelId, provider: model?.provider, streaming: true },
        tracingPolicy: agentTracingPolicy,
        metadata: { runId, recovered: true },
        requestContext,
      });
    } catch (error) {
      host.getMastra()?.getLogger?.()?.warn?.(`[DurableAgent] Failed to open recover span: ${error}`);
    }
  }
  // Every worker's steps report under the recovered pair and finish the MODEL_STEP the crashed
  // execution left open. The originals' own steps stay as a suspension ended them.
  carrySegmentSpans(
    requestContext,
    runId,
    recoverAgentSpan
      ? {
          ...openedSegment(recoverAgentSpan, recoverModelSpan),
          adoptsOpenSteps: true,
          ...(openStepsOf
            ? { openStepsOf }
            : originalSpansEnded && origModelSpanData?.id
              ? { endedStepsOf: origModelSpanData.id }
              : {}),
        }
      : null,
  );
  executionFence.throwIfLost();

  const restoredCompletion = await restoreCompletionPolicy({
    agent: wrapped,
    persisted: workflowInput.options?.isTaskComplete,
    requestContext,
    runId,
    logger: host.getMastra()?.getLogger?.(),
  });

  const registryEntry = {
    isTaskComplete: restoredCompletion,
    // Call-time toolset tools died with the original process. Mark the entry
    // as a placeholder so the first step rebuilds tools and fails loudly
    // (DURABLE_AGENT_TOOLSETS_UNAVAILABLE) instead of running without them.
    isPlaceholder: (workflowInput.options?.toolsetToolNames?.length ?? 0) > 0,
    // Restore the original run's flag from the persisted snapshot so a
    // warm resume after recovery keeps returning scoringData without the
    // caller re-passing the option.
    returnScorerData: workflowInput.options?.returnScorerData,
    mastra: host.getMastra(),
    // The live model below makes resolveRuntimeDependencies skip its rebuild,
    // so processor hooks only get the agent if it is stored here.
    agent: wrapped,
    model,
    modelList,
    tools,
    workspace,
    memory,
    saveQueueManager,
    requestContext,
    agentSpan: recoverAgentSpan,
    // Same live handles resume() installs: terminal end()/error() in this process target the
    // recovered spans instead of the persisted originals ended above.
    resumeAgentSpan: recoverAgentSpan,
    resumeModelSpan: recoverModelSpan,
    // abortController/abortSignal are installed by
    // installAbortWithTotalTimeout below, with the run-level budget
    // composed in.
    // Restore the run-level execution budget from the persisted snapshot so
    // a recovered session is bounded like the original one (#21724).
    timeoutTotalMs: workflowInput.options?.modelSettings?.timeout?.totalMs,
    // Rebuild the live structured output config from the persisted JSON Schema
    // so the recovered stream still emits `object-result` chunks.
    structuredOutput: workflowInput.options?.structuredOutput?.schema
      ? {
          ...workflowInput.options.structuredOutput,
          schema: toLiveStructuredOutputSchema(
            workflowInput.options.structuredOutput.schema,
            workflowInput.options.structuredOutput.nullToUndefined,
          ),
        }
      : undefined,
    backgroundTaskManager,
    backgroundTasksConfig,
    inputProcessors,
    llmRequestInputProcessors,
    outputProcessors,
    errorProcessors,
    processorStates,
    // A run that keeps its signals in storage reads them there from any process.
    ...(workflowInput.signalsStored
      ? {}
      : {
          drainPendingSignals: (scope?: 'pending' | 'pre-run') => wrapped.__getDrainPendingSignals()(runId, scope),
          enqueuePendingSignal: (signalInput: AgentSignalInput) =>
            wrapped.__getEnqueuePendingSignal()({ runId, resourceId, threadId }, signalInput),
        }),
    subscribePendingSignals: (listener: PendingSignalListener) =>
      wrapped.__getSubscribePendingSignals()(runId, listener),
    cleanup: () => {},
  };
  runtime.installAbortWithTotalTimeout(
    registryEntry as unknown as RunRegistryEntry,
    abortController,
    executionFence,
    onTerminalDeadline,
  );
  // The recovered run's deadline saves the turn as of the crash, until its first step snapshots it.
  runtime.trackRunInput(executionFence, {
    ...workflowInput,
    state: { ...workflowInput.state, scopeGrant: checkpointScopeGrant },
    messageListState:
      (latestMessageListState as DurableAgenticWorkflowInput['messageListState'] | undefined) ??
      workflowInput.messageListState,
  });

  return {
    requestContext,
    defaultOptions,
    threadId,
    resourceId,
    messageList,
    recoverAgentSpan,
    recoverModelSpan,
    registryEntry,
  };
}

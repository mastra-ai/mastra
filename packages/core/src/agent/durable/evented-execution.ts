import { getErrorFromUnknown, MastraError } from '../../error';
import type { Event } from '../../events/types';
import type { Mastra } from '../../mastra';
import { createRunScopeKey } from '../../mastra/run-scope';
import { unwrapMastraTracingProxy } from '../../observability/context';
import { RequestContext } from '../../request-context';
import { matchesRunFence } from '../../storage/run-fencing';
import { isWorkflowStepConflictError } from '../../storage/workflow-step-guard';
import type { Agent } from '../agent';
import { AgentStreamEventTypes } from '../streams/constants';
import { errorEventFieldsOf } from '../streams/events';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import { DURABLE_STOP_WHEN_ERROR_ID, DurableStepIds } from './constants';
import {
  DURABLE_PARTICIPANT_FENCES,
  assertExecutionOwned,
  ExecutionFence,
  getExecutionClaim,
  isExecutionFenceError,
  getExecutionClaimScope,
  producedThreadStream,
} from './execution-fence';
import type { DurableExecutionClaim } from './execution-fence';
import { boundedThreadWrite, producedThreadWrite, writeProducedThreadParts } from './execution-stream-publisher';
import { runInRunFenceScope } from './run-fence-scope';
import { getRunRegistryEntry } from './run-registry';
import {
  carrySegmentSpans,
  claimSegmentEnd,
  endFailedSegmentSpans,
  segmentEndedBySuspension,
  segmentSpanData,
} from './segment-spans';
import { closeStoredSignalRun } from './stored-signal-drain';
import { emitErrorEvent } from './stream-adapter';
import { threadPartsOfEvent } from './stream-parts';
import type { DurableAgenticWorkflowInput } from './types';
import { fireDurableErrorHooks } from './utils/fire-run-hooks';

type Participant = { fence: Promise<ExecutionFence | undefined>; stop: (interrupt?: boolean) => Promise<void> };
const PARTICIPANTS = createRunScopeKey<Map<string, Participant>>('durable-evented-execution-participants');
const participantStops = new WeakMap<Mastra, Set<Participant['stop']>>();

function isRootTerminal(event: Event): boolean {
  return (
    event.data?.workflowId === DurableStepIds.AGENTIC_LOOP &&
    !event.data?.parentWorkflow &&
    !event.data?.perStep &&
    ['workflow.end', 'workflow.fail', 'workflow.suspend'].includes(event.type)
  );
}

/** Stop local renewal without changing the shared claim or broadcasting workflow cancellation. */
export async function stopDurableExecutionParticipants(mastra: Mastra): Promise<void> {
  await Promise.allSettled([...(participantStops.get(unwrapMastraTracingProxy(mastra)) ?? [])].map(stop => stop(true)));
}

/** Keep the original claim alive across deliveries until its root settles or ownership is lost. */
export async function participateInDurableExecution<T>(
  mastra: Mastra,
  event: Event,
  execute: () => Promise<T>,
): Promise<T> {
  const context = new RequestContext<unknown>(Object.entries(event.data?.requestContext ?? {}));
  const execution = getExecutionClaimScope(context, event.runId, event.data?.parentWorkflow);
  if (!execution?.claim.agentId) return execute();
  const { runId, claim, nestedRunIds } = execution;
  if (
    (event.type === 'workflow.cancel' ||
      (event.type === 'workflow.end' && event.data?.prevResult?.status === 'canceled')) &&
    event.data?.workflowId === DurableStepIds.AGENTIC_LOOP &&
    !event.data?.parentWorkflow &&
    !event.data?.perStep &&
    claim.generation !== undefined
  ) {
    const store = await mastra.getStorage()?.getStore('workflows');
    const fence = { runId, ownerId: claim.executionId, generation: claim.generation };
    const record = await store?.getRunOwnership({ runId });
    if (record?.leaseExpiresAt === null && matchesRunFence(record, fence)) {
      // Cancellation may finalize a suspended run, but must not renew it or write over a successor.
      return runInRunFenceScope(
        {
          fenceFor: (target, targetRunId) => (target === store && targetRunId === runId ? fence : undefined),
          generationFor: targetRunId => (targetRunId === runId ? claim.generation : undefined),
        },
        execute,
      );
    }
  }
  const scope = mastra.__createRunScope(runId);
  try {
    let participants = scope.get(PARTICIPANTS);
    if (!participants) scope.set(PARTICIPANTS, (participants = new Map()));
    let participant = participants.get(claim.executionId);
    if (!participant) {
      // Hold a reference across broker handoff gaps, not just while an invocation is active.
      mastra.__createRunScope(runId);
      const owner = unwrapMastraTracingProxy(mastra);
      let stops = participantStops.get(owner);
      if (!stops) participantStops.set(owner, (stops = new Set()));
      let stopped = false;
      let unsubscribeLoss: (() => void) | undefined;
      const current: Participant = {
        fence: Promise.resolve(undefined),
        stop: async (interrupt = false) => {
          if (stopped) return;
          stopped = true;
          unsubscribeLoss?.();
          stops.delete(current.stop);
          if (participants.get(claim.executionId) === current) participants.delete(claim.executionId);
          void current.fence.then(
            fence => {
              scope.get(DURABLE_PARTICIPANT_FENCES)?.delete(claim.executionId);
              if (interrupt) fence?.interruptParticipant();
              else fence?.stopHeartbeat();
            },
            () => {},
          );
          mastra.__releaseRunScope(runId);
        },
      };
      current.fence = (async () => {
        try {
          const fence = await ExecutionFence.follow(mastra, runId, claim);
          if (fence) {
            let fences = scope.get(DURABLE_PARTICIPANT_FENCES);
            if (!fences) scope.set(DURABLE_PARTICIPANT_FENCES, (fences = new Map()));
            fences.set(claim.executionId, fence);
            unsubscribeLoss = fence.onLost(() => {
              void current
                .stop()
                .catch(error => mastra.getLogger()?.warn('Failed to detach durable participant', { runId, error }));
            });
          }
          return fence;
        } catch (error) {
          await current.stop();
          throw error;
        }
      })();
      stops.add(current.stop);
      participants.set(claim.executionId, current);
      participant = current;
    }
    const fence = await participant.fence;
    if (!fence) return await execute();
    await fence.verify();
    await carryEndedSegment(mastra, event);
    let parentRunId = runId;
    for (const nestedRunId of nestedRunIds) {
      fence.coverNestedRun(parentRunId, nestedRunId);
      parentRunId = nestedRunId;
    }
    return await fence.run(execute);
  } finally {
    mastra.__releaseRunScope(runId);
  }
}

/**
 * Stop renewing the claim of a root terminal delivery the processor abandoned, so another worker can recover the run.
 * `published` is whether the processor published a compensating terminal for it; that delivery settles the run.
 */
export async function stopAbandonedDurableExecution(mastra: Mastra, event: Event, published: boolean): Promise<void> {
  if (!isRootTerminal(event)) return;
  const context = new RequestContext<unknown>(Object.entries(event.data?.requestContext ?? {}));
  const claim = getExecutionClaim(context, event.runId);
  if (!claim) return;
  await mastra.__getRunScope(event.runId)?.get(PARTICIPANTS)?.get(claim.executionId)?.stop();
  if (published) return;
  // Nothing is left to settle the run, and no run-stream terminal goes out for it: followers of a produced stream get
  // the run's end from here, as failed, since its outcome never reached storage.
  await publishProducedRunEnd(mastra, event, { status: 'failed' });
  // Nothing is left to settle the run. Release the captured claim and thread lease so the coordinator sees the
  // loss and the thread can take a new run. Both releases are fenced to this execution, never a successor's.
  await ExecutionFence.releaseSharedClaim(mastra, event.runId, claim, 'abandoned');
  if (claim.threadId) {
    await agentThreadStreamRuntime.abandonDurableThreadLease(
      mastra.pubsub,
      event.runId,
      claim.threadId,
      claim.resourceId,
      claim.generation,
      claim.executionId,
    );
  }
}

/** Retry only conditional cleanup after a terminal delivery released its claim before broker acknowledgement. */
export async function retrySettledDurableExecution(mastra: Mastra, event: Event): Promise<boolean> {
  if (!isRootTerminal(event)) return false;
  // Cancellation of a suspended run must still deliver its terminal notification.
  if (event.type === 'workflow.end' && event.data?.prevResult?.status === 'canceled') return false;
  const context = new RequestContext<unknown>(Object.entries(event.data?.requestContext ?? {}));
  const claim = getExecutionClaim(context, event.runId);
  if (claim?.generation === undefined) return false;
  const record = await (await mastra.getStorage()?.getStore('workflows'))?.getRunOwnership({ runId: event.runId });
  if (
    !record ||
    record.leaseExpiresAt !== null ||
    !matchesRunFence(record, {
      runId: event.runId,
      ownerId: claim.executionId,
      generation: claim.generation,
    })
  )
    return false;
  await settleEventedDurableExecution(mastra, event);
  return true;
}

/**
 * When a suspension beside the failed tool call ends the segment's spans, tell this failure and the run's own, through
 * the request context they inherit. Called before the delivery passes that context on.
 */
export async function carryEndedSegment(mastra: Mastra, event: Event): Promise<void> {
  const { workflowId, stepResults, requestContext } = event.data ?? {};
  const state = stepResults?.input;
  const calls = stepResults?.[DurableStepIds.TOOL_CALL];
  if (event.type !== 'workflow.fail' || workflowId !== DurableStepIds.AGENTIC_EXECUTION || !state?.runId) return;
  if (calls?.status !== 'failed' || (Array.isArray(calls.payload) && !calls.payload[0]?.sideBySide)) return;
  const context = new RequestContext<unknown>(Object.entries(requestContext ?? {}));
  const segment = segmentSpanData(context, state.runId, state);
  if (segment.carried) return;
  const { runId, iterationCount } = state;
  const claimed = await claimSegmentEnd({ mastra, requestContext: context, runId, iterationCount, outcome: 'fail' });
  // Without a claim, the failed iteration shows a suspension that was stored before it.
  if (claimed ?? !segmentEndedBySuspension(segment, stepResults)) return;
  event.data.requestContext = { ...requestContext };
  carrySegmentSpans(event.data.requestContext, runId, null);
}

function endFailedSpans(mastra: Mastra, event: Event): void {
  const { stepResults, prevResult, requestContext } = event.data ?? {};
  const runId = stepResults?.input?.runId;
  // An execution that lost the run leaves its spans to the owner that took it over.
  if (!runId || isExecutionFenceError(prevResult?.error)) return;
  endFailedSegmentSpans({
    mastra,
    requestContext: new RequestContext<unknown>(Object.entries(requestContext ?? {})),
    runId,
    state: stepResults.input,
    steps: stepResults,
    error: getErrorFromUnknown(prevResult?.error ?? 'Workflow execution failed'),
    live: getRunRegistryEntry(runId, mastra),
    // The process that resumes or recovers a run settles that segment itself.
    firstPairOnly: true,
  });
}

/**
 * End the MODEL_STEP of a failed iteration. Only the iteration's own failure has its step results; on storage v2, only
 * as its dispatch read them from the stored run, which the processor passes here.
 */
export function endFailedIteration(mastra: Mastra, event: Event): void {
  if (event.type !== 'workflow.fail' || event.data?.workflowId !== DurableStepIds.AGENTIC_EXECUTION) return;
  // A late step of a run that already failed: the failure itself ends the spans.
  if (isWorkflowStepConflictError(event.data.prevResult?.error)) return;
  endFailedSpans(mastra, event);
}

/** How a run ended, as its thread stream's `run-completed` reports it. */
export type DurableRunExecutionEndStatus = 'success' | 'failed' | 'canceled' | 'tripwire';

/**
 * How the run a root terminal event ends finished. A model error, an abort, a total timeout and a tripwire end the loop
 * like an answer does, as `workflow.end`, and only the final step result tells them apart. A cancel also arrives as
 * `workflow.end`, marked by the workflow's status, with whatever result came in, so that status is read first.
 */
export function executionEndStatus(event: Event): DurableRunExecutionEndStatus {
  const data = event.data ?? {};
  const result = data.prevResult;
  const reason = result?.output?.stepResult?.reason;
  if (data.workflowStatus === 'canceled') return 'canceled';
  if (event.type === 'workflow.fail' || data.workflowStatus === 'failed' || result?.status === 'failed')
    return 'failed';
  if (reason === 'error') return 'failed';
  if (result?.status === 'canceled' || reason === 'abort') return 'canceled';
  return reason === 'tripwire' ? 'tripwire' : 'success';
}

/**
 * End a produced stream for its followers once the worker handled the run's root terminal event, so they learn how the
 * run ended whether or not the process that started it is alive. Called from both branches of the workflow event
 * processor that execute a run elsewhere: from settle on a store with run fencing, before it releases the thread lease,
 * and right after the event was handled on one without, where no settle runs. Takes the thread from the event's claim,
 * never from the fence, so it does not depend on the run execution lease.
 *
 * Without settle nothing in the worker publishes the run's failure, so `writeFailure` writes its error part first.
 * Each thread write waits at most 5 s (`boundedThreadWrite`), the error part and the end apart, so an error part that
 * fails or stalls still leaves the stream its end; past that, and on a failed publish, it only logs, and the caller
 * goes on to release the lease. A redelivered terminal event can end the stream twice; followers keep the first
 * status.
 * @param options.unlessCanceled - For a failure: end nothing when the run's stored status is `canceled`, as for a
 *   failure the dispatch dropped because the run was canceled; the cancellation is the stream's end. Read only for a
 *   produced stream, within the same bound.
 */
export async function publishProducedRunEnd(
  mastra: Mastra,
  event: Event,
  options: { writeFailure?: boolean; status?: DurableRunExecutionEndStatus; unlessCanceled?: boolean } = {},
): Promise<void> {
  if (!isRootTerminal(event) || event.type === 'workflow.suspend') return;
  const context = new RequestContext<unknown>(Object.entries(event.data?.requestContext ?? {}));
  const claim = getExecutionClaim(context, event.runId);
  const stream = producedThreadStream(claim);
  if (!claim || !stream) return;
  const failure = event.data?.prevResult?.error;
  // An execution that lost the run ends nothing; the one that took it over does.
  if (isExecutionFenceError(failure)) return;
  const logFailure = (error: unknown) =>
    mastra.getLogger()?.warn('Failed to end the thread stream of a durable run', { runId: event.runId, error });
  if (options.unlessCanceled && event.type === 'workflow.fail') {
    let canceled = false;
    await boundedThreadWrite(async () => {
      canceled = (await loadRunStatus(mastra, event)) === 'canceled';
    }, logFailure);
    if (canceled) return;
  }
  const status = options.status ?? executionEndStatus(event);
  // Resolved inside each bound: it looks the owner agent up, which must not hold the lease release either.
  const resolveWrite = () =>
    claim.agentId ? producedThreadWrite({ runId: event.runId, agentId: claim.agentId, mastra, claim }) : undefined;
  const errorPart = event.type === 'workflow.fail' ? failurePartOf(event.runId, failure, claim.generation) : undefined;
  if (options.writeFailure && errorPart) {
    // Bound on its own: an error part that fails or stalls must not cost the stream its end, which carries the failure
    // too, as on the settle path.
    await boundedThreadWrite(
      async () => {
        const write = resolveWrite();
        if (write) await writeProducedThreadParts(write, errorPart);
      },
      error =>
        mastra.getLogger()?.warn('Failed to write the failure of a durable run to its thread', {
          runId: event.runId,
          error,
        }),
    );
  }
  await boundedThreadWrite(async () => {
    const write = resolveWrite();
    if (!write) return;
    let agent: Pick<Agent<any, any, any, any>, 'getMemory'> | undefined;
    try {
      agent = mastra.getAgentById(claim.agentId!);
    } catch {
      // Without the agent the trim waits for the unsaved-run delay instead of reading its memory.
    }
    await agentThreadStreamRuntime.publishProducedEnd(write.bus, stream, {
      runId: event.runId,
      streamId: stream.streamId,
      status,
      ...(errorPart ? { failure: threadPartsOfEvent(errorPart)[0] } : {}),
      agent,
      requestContext: context,
    });
  }, logFailure);
}

/** The stored status of the event's run, read from the workflow the event names. */
async function loadRunStatus(mastra: Mastra, event: Event): Promise<string | null | undefined> {
  const workflowName = (event.data as { workflowId?: string } | undefined)?.workflowId;
  if (!workflowName) return undefined;
  const store = await mastra.getStorage()?.getStore('workflows');
  return store?.loadWorkflowRunStatus({ workflowName, runId: event.runId });
}

/**
 * Write the error part of the `ERROR` settle publishes for a failed produced run, before that event. Bounded and
 * logged, so a thread bus that fails or hangs never keeps settle from publishing the run-stream `ERROR`, deleting
 * the snapshots and releasing the claim and the lease.
 */
async function writeSettleFailurePart(mastra: Mastra, event: Event, claim: DurableExecutionClaim, failure: unknown) {
  if (!producedThreadStream(claim) || !claim.agentId) return;
  await boundedThreadWrite(
    async () => {
      const write = producedThreadWrite({ runId: event.runId, agentId: claim.agentId!, mastra, claim });
      if (write) await writeProducedThreadParts(write, failurePartOf(event.runId, failure, claim.generation));
    },
    error =>
      mastra.getLogger()?.warn('Failed to write the failure of a durable run to its thread', {
        runId: event.runId,
        error,
      }),
  );
}

/** The `ERROR` event settle publishes for a failed run, or `undefined` when its delivery rejects the caller's stream. */
function failurePartOf(runId: string, failure: unknown, generation: number | undefined) {
  const error = getErrorFromUnknown(failure ?? 'Workflow execution failed');
  const reject =
    (failure as { code?: string; id?: string } | undefined)?.code === DURABLE_STOP_WHEN_ERROR_ID ||
    (failure as { code?: string; id?: string } | undefined)?.id === DURABLE_STOP_WHEN_ERROR_ID;
  return {
    type: AgentStreamEventTypes.ERROR,
    runId,
    data: {
      error: errorEventFieldsOf(error),
      ...(reject ? { delivery: 'reject' as const } : {}),
    },
    ...(generation === undefined ? {} : { generation }),
  };
}

/** `AgentThreadStreamRuntime.announceThreadAvailable`, from the worker that saved the suspension. */
async function announceThreadAvailableFromWorker(
  mastra: Mastra,
  event: Event,
  claim: DurableExecutionClaim,
): Promise<void> {
  const input = event.data?.stepResults?.input;
  if (!input?.holdsThreadInStorage) return;

  const { agentId } = claim;
  const streamId = claim.threadStream?.streamId;
  const { threadId, resourceId } = input.state ?? {};
  if (!agentId || !streamId || !threadId) return;

  const { runId } = event;
  const announce = async () => {
    const pubsub = mastra.getAgentById(agentId).getPubSub() ?? mastra.pubsub;
    await agentThreadStreamRuntime.publishProducedRunSuspended(pubsub, { threadId, resourceId }, { runId, streamId });
  };
  await boundedThreadWrite(announce, error => {
    mastra.getLogger()?.warn('Failed to announce that a parked durable run gave up its claim', { runId, error });
  });
}

/** Called only after the root terminal handler has persisted and published its outcome. */
export async function settleEventedDurableExecution(mastra: Mastra, event: Event): Promise<void> {
  if (!isRootTerminal(event)) return;
  const context = new RequestContext<unknown>(Object.entries(event.data?.requestContext ?? {}));
  const claim = getExecutionClaim(context, event.runId);
  if (!claim) return;
  const failure = event.data?.prevResult?.error;
  if (isExecutionFenceError(failure)) return;
  const store = await mastra.getStorage()?.getStore('workflows');
  const fence =
    claim.generation === undefined
      ? undefined
      : {
          runId: event.runId,
          ownerId: claim.executionId,
          generation: claim.generation,
        };
  let released = false;
  if (fence) {
    const record = await store?.getRunOwnership({ runId: event.runId });
    if (!record || !matchesRunFence(record, fence)) return;
    released = record.leaseExpiresAt === null;
  } else if (claim.agentId) {
    await assertExecutionOwned({ mastra, runId: event.runId, agentId: claim.agentId, requestContext: context });
  }
  if (event.type !== 'workflow.suspend') {
    // Before the terminal event and the snapshot delete, with the consumed ids of the run's final state, read in the
    // order the failure handler resolves it: a failure published for a delivery that ran out carries it only in
    // `stepResults.__state`. On storage v2 such a failure carries neither the run's input nor its state, so the
    // processor passes the event as its dispatch filled it in from the stored run, before the handler deleted it.
    const data = event.data ?? {};
    // The fence stops a late close from freeing a thread that a newer run holds.
    const closeFence = claim.memoryFenced ? fence : undefined;
    const closing = closeStoredSignalRun({
      mastra,
      runId: event.runId,
      input: data.stepResults?.input,
      requestContext: context,
      state: data.stepResults?.__state ?? data.state,
      fence: closeFence,
    });
    if (closing) await closing;
  }
  if (event.type === 'workflow.fail' && !released) {
    const error = getErrorFromUnknown(failure ?? 'Workflow execution failed');
    const delivery =
      failure?.code === DURABLE_STOP_WHEN_ERROR_ID || failure?.id === DURABLE_STOP_WHEN_ERROR_ID ? 'reject' : undefined;
    // Published outside any producer queue, so its thread part is written here, first, as the queue would.
    await writeSettleFailurePart(mastra, event, claim, failure);
    // Before the ERROR event reports the failure to the caller, as on the regular loop.
    const input = event.data?.stepResults?.input as Partial<DurableAgenticWorkflowInput> | undefined;
    const agentId = claim.agentId ?? input?.agentId;
    if (agentId) {
      await fireDurableErrorHooks(
        {
          mastra,
          agentId,
          runId: event.runId,
          threadId: claim.threadId ?? input?.state?.threadId,
          resourceId: claim.resourceId ?? input?.state?.resourceId,
          requestContext: context,
        },
        { agentVersionId: input?.agentVersionId, logger: mastra.getLogger?.(), options: input?.options },
        error,
        getRunRegistryEntry(event.runId, mastra)?.completedStepsUsage,
      );
    }
    await emitErrorEvent(mastra.pubsub, event.runId, error, claim.generation, delivery);
  }
  // Storage-backed deletes are fenced; lease-only stores retain their existing best-effort write guarantees.
  if (event.type !== 'workflow.suspend') {
    for (const workflowName of [DurableStepIds.AGENTIC_LOOP, DurableStepIds.AGENTIC_EXECUTION]) {
      await store?.deleteWorkflowRunById({ runId: event.runId, workflowName, fence });
    }
  }
  // Keep the released generation as the retry barrier before dropping the thread token.
  await ExecutionFence.releaseSharedClaim(mastra, event.runId, claim, 'settled');
  // After that barrier, so a retry of this delivery cannot end the run's spans twice.
  if (event.type === 'workflow.fail' && !released) endFailedSpans(mastra, event);
  // After the run's last run-stream event (finalize's FINISH went out inside its step, a failure's ERROR above) and
  // before the lease release, so a follower never sees the thread free while the run still looks live.
  await publishProducedRunEnd(mastra, event);
  if (event.type === 'workflow.suspend') await announceThreadAvailableFromWorker(mastra, event, claim);
  if (claim.threadId && event.type !== 'workflow.suspend') {
    await agentThreadStreamRuntime.releaseDurableThreadLease(
      mastra.pubsub,
      event.runId,
      claim.threadId,
      claim.resourceId,
      claim.generation,
      claim.executionId,
    );
  }
  if (claim.memoryFenced && fence) await (await mastra.getStorage()?.getStore('memory'))?.retireRunFence(fence);
  await mastra.__getRunScope(event.runId)?.get(PARTICIPANTS)?.get(claim.executionId)?.stop();
}

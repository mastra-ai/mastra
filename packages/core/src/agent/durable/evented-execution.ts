import { getErrorFromUnknown } from '../../error';
import type { Event } from '../../events/types';
import type { Mastra } from '../../mastra';
import { createRunScopeKey } from '../../mastra/run-scope';
import { unwrapMastraTracingProxy } from '../../observability/context';
import { RequestContext } from '../../request-context';
import { matchesRunFence } from '../../storage/run-fencing';
import { isWorkflowStepConflictError } from '../../storage/workflow-step-guard';
import { agentThreadStreamRuntime } from '../thread-stream-runtime';
import type { DurableRunExecutionEndStatus } from '../thread-stream-runtime';
import { DURABLE_STOP_WHEN_ERROR_ID, DurableStepIds } from './constants';
import {
  DURABLE_PARTICIPANT_FENCES,
  assertExecutionOwned,
  ExecutionFence,
  getExecutionClaim,
  isExecutionFenceError,
  getExecutionClaimScope,
} from './execution-fence';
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

/** End the MODEL_STEP of a failed iteration. Only the iteration's own event still carries it. */
export function endFailedIteration(mastra: Mastra, event: Event): void {
  if (event.type !== 'workflow.fail' || event.data?.workflowId !== DurableStepIds.AGENTIC_EXECUTION) return;
  // A late step of a run that already failed: the failure itself ends the spans.
  if (isWorkflowStepConflictError(event.data.prevResult?.error)) return;
  endFailedSpans(mastra, event);
}

/** A model error, an abort and a tripwire end the loop like an answer does; only the final step result tells them apart. */
function executionEndStatus(event: Event): DurableRunExecutionEndStatus {
  const result = event.data?.prevResult;
  const reason = result?.output?.stepResult?.reason;
  if (event.type === 'workflow.fail' || result?.status === 'failed' || reason === 'error') return 'failed';
  if (result?.status === 'canceled' || reason === 'abort') return 'canceled';
  return reason === 'tripwire' ? 'tripwire' : 'success';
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
    // Before the terminal event and the snapshot delete, with the consumed ids of the state the event carries, read
    // in the order the failure handler resolves the run's final state: a failure published for a delivery that ran
    // out carries it only in `stepResults.__state`. A failure event that carries neither (one for a storage v2 step
    // message, whose state travels as a patch) returns the signals the run consumed but never saved as pending.
    // The close takes no run fence: one that races a takeover of this run id comes from a run that lost its thread,
    // which the thread lease and the step guards stop, and storage leaves a second live run on a thread unguarded.
    const data = event.data ?? {};
    const closing = closeStoredSignalRun({
      mastra,
      runId: event.runId,
      input: data.stepResults?.input,
      requestContext: context,
      state: data.stepResults?.__state ?? data.state,
    });
    if (closing) await closing;
  }
  if (event.type === 'workflow.fail' && !released) {
    const error = getErrorFromUnknown(failure ?? 'Workflow execution failed');
    const delivery =
      failure?.code === DURABLE_STOP_WHEN_ERROR_ID || failure?.id === DURABLE_STOP_WHEN_ERROR_ID ? 'reject' : undefined;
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
  // A resumed execution's claim names no thread: the process that resumed it holds the thread itself. The run's
  // input still names it.
  const state = event.data?.stepResults?.input?.state as { threadId?: string; resourceId?: string } | undefined;
  const threadId = claim.threadId ?? state?.threadId;
  const resourceId = claim.threadId ? claim.resourceId : state?.resourceId;
  if (threadId && event.type !== 'workflow.suspend') {
    // Followers learn how the run ended even when the process relaying its output to the thread is gone. A lost
    // announcement leaves them the lease check, so it must not stop the release.
    await agentThreadStreamRuntime
      .publishDurableRunExecutionEnded(
        mastra.pubsub,
        event.runId,
        executionEndStatus(event),
        threadId,
        resourceId,
        claim.generation,
      )
      .catch(error =>
        mastra.getLogger()?.warn('Failed to announce the end of a durable run on its thread', {
          runId: event.runId,
          error,
        }),
      );
  }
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

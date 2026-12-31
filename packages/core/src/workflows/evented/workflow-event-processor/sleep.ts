import { RequestContext } from '../../../di';
import type { PubSub } from '../../../events';
import type { StepFlowEntry, WorkflowRunState } from '../../index';
import type { RunStorage } from '../../run-storage';
import { setLongTimeout } from '../../utils';
import { withoutAuthToken } from '../helpers';
import type { StepExecutor } from '../step-executor';
import { hasRunEnded, UNENDED_RUN_STATUSES } from './run-status';
import { getStepId } from './utils';
import type { ProcessorArgs } from './index';

/**
 * Records the sleep as the run's active step. Returns false when the run ended after the sleep
 * was dispatched: the write is refused, so the ended run is not reopened, and the sleep stops.
 */
async function markSleepRunning(
  runStorage: RunStorage,
  executionPath: number[],
  activeStepsPath: Record<string, number[]>,
): Promise<boolean> {
  const updated = await runStorage.updateHeader({
    status: 'running',
    activePaths: executionPath,
    activeStepsPath,
    expectedStatus: UNENDED_RUN_STATUSES,
  });
  return !!updated || !hasRunEnded(await runStorage.loadHeader());
}

export async function processWorkflowWaitForEvent(
  workflowData: ProcessorArgs,
  {
    pubsub,
    eventName,
    currentState,
  }: {
    pubsub: PubSub;
    eventName: string;
    currentState: WorkflowRunState;
  },
) {
  const executionPath = currentState?.waitingPaths[eventName];
  if (!executionPath) {
    return;
  }

  const currentStepId = getStepId(workflowData.workflow, executionPath);
  const prevResult = {
    status: 'success',
    output: currentState?.context[currentStepId ?? 'input']?.payload,
  };

  await pubsub.publish('workflows', {
    type: 'workflow.step.run',
    runId: workflowData.runId,
    data: {
      workflowId: workflowData.workflowId,
      runId: workflowData.runId,
      executionPath,
      resumeSteps: [],
      resumeData: workflowData.resumeData,
      parentWorkflow: workflowData.parentWorkflow,
      stepResults: currentState?.context,
      prevResult,
      activeStepsPath: {},
      requestContext: withoutAuthToken(currentState?.requestContext),
      // Known gap (deliberately deferred — PR #24569 review, Superagent P2):
      // the actor signal is not persisted in the workflow snapshot, so a run
      // continued from a waitForEvent only keeps the actor if the resuming
      // event carried one. requestContext survives via the snapshot; actor
      // does not. Consequence: an FGA-gated tool with `requireActor` fails
      // closed after the wait even though the originating caller was
      // authorized, and permissive paths run unattributed. Intended fix:
      // persist the ActorSignal (a plain identity claim, no secret material)
      // in the snapshot alongside requestContext and restore it here with an
      // event-carried actor taking precedence: `workflowData.actor ?? snapshot`.
      actor: workflowData.actor,
      perStep: workflowData.perStep,
    },
  });
}

const SLEEP_COMPLETION_PUBLISH_ATTEMPTS = 3;

/** Publishes a sleep's completion, retrying transient failures before reporting the last error. */
export async function publishSleepCompletion(
  pubsub: PubSub,
  onPublishError: (error: unknown) => void,
  event: Parameters<PubSub['publish']>[1],
  retryDelayMs = 100,
) {
  let lastError: unknown;
  for (let attempt = 0; attempt < SLEEP_COMPLETION_PUBLISH_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, retryDelayMs * 2 ** (attempt - 1)));
    try {
      await pubsub.publish('workflows', event);
      return;
    } catch (error) {
      lastError = error;
    }
  }
  onPublishError(lastError);
}

export async function processWorkflowSleep(
  {
    workflow,
    workflowId,
    runId,
    executionPath,
    stepResults,
    activeStepsPath,
    resumeSteps,
    timeTravel,
    restart,
    prevResult,
    resumeData,
    parentWorkflow,
    requestContext,
    actor,
    perStep,
    state,
    outputOptions,
    guardedOnlySnapshotId,
  }: ProcessorArgs,
  {
    pubsub,
    stepExecutor,
    runStorage,
    step,
    onPublishError,
  }: {
    pubsub: PubSub;
    stepExecutor: StepExecutor;
    runStorage: RunStorage;
    onPublishError: (error: unknown) => void;
    step: Extract<StepFlowEntry, { type: 'sleep' }>;
  },
) {
  // Step-lifecycle watch events honor `emitStepEvents: false` (#21529); the
  // `workflows` routing publishes below are never gated — they drive execution.
  const emitStepEvents = workflow.options.emitStepEvents !== false;
  const startedAt = Date.now();
  if (emitStepEvents) {
    await pubsub.publish(`workflow.events.v2.${runId}`, {
      type: 'watch',
      runId,
      data: {
        type: 'workflow-step-waiting',
        payload: {
          id: step.id,
          status: 'waiting',
          payload: prevResult.status === 'success' ? prevResult.output : undefined,
          startedAt,
        },
      },
    });
  }

  await runStorage.writeStepResult({
    stepId: step.id,
    result: {
      status: 'waiting',
      payload: prevResult.status === 'success' ? prevResult.output : undefined,
      startedAt,
    },
    requestContext: withoutAuthToken(requestContext ?? {}),
  });
  if (!(await markSleepRunning(runStorage, executionPath, { ...activeStepsPath, [step.id]: executionPath }))) {
    return;
  }

  // Create a proper RequestContext from the plain object passed in ProcessorArgs
  const reqContext = new RequestContext(Object.entries(requestContext ?? {}) as any);

  const duration = await stepExecutor.resolveSleep({
    workflowId,
    step,
    runId,
    stepResults,
    requestContext: reqContext,
    input: prevResult?.status === 'success' ? prevResult.output : undefined,
    resumeData,
    actor,
  });

  setLongTimeout(() => {
    const output = prevResult.status === 'success' ? prevResult.output : undefined;
    void publishSleepCompletion(pubsub, onPublishError, {
      type: 'workflow.step.end',
      runId,
      data: {
        workflowId,
        runId,
        executionPath,
        resumeSteps,
        timeTravel,
        restart,
        stepResults,
        prevResult: { status: 'success', payload: output, output, startedAt, endedAt: Date.now() },
        resumeData,
        parentWorkflow,
        activeStepsPath,
        requestContext,
        actor,
        perStep,
        state,
        outputOptions,
        guardedOnlySnapshotId,
      },
    });
  }, duration);
}

export async function processWorkflowSleepUntil(
  {
    workflow,
    workflowId,
    runId,
    executionPath,
    stepResults,
    activeStepsPath,
    resumeSteps,
    timeTravel,
    restart,
    prevResult,
    resumeData,
    parentWorkflow,
    requestContext,
    actor,
    perStep,
    state,
    outputOptions,
    guardedOnlySnapshotId,
  }: ProcessorArgs,
  {
    pubsub,
    stepExecutor,
    runStorage,
    step,
    onPublishError,
  }: {
    pubsub: PubSub;
    stepExecutor: StepExecutor;
    runStorage: RunStorage;
    onPublishError: (error: unknown) => void;
    step: Extract<StepFlowEntry, { type: 'sleepUntil' }>;
  },
) {
  // Step-lifecycle watch events honor `emitStepEvents: false` (#21529); the
  // `workflows` routing publish below is never gated — it drives execution.
  const emitStepEvents = workflow.options.emitStepEvents !== false;
  const startedAt = Date.now();

  await runStorage.writeStepResult({
    stepId: step.id,
    result: {
      status: 'waiting',
      payload: prevResult.status === 'success' ? prevResult.output : undefined,
      startedAt,
    },
    requestContext: withoutAuthToken(requestContext ?? {}),
  });
  if (!(await markSleepRunning(runStorage, executionPath, { ...activeStepsPath, [step.id]: executionPath }))) {
    return;
  }

  // Create a proper RequestContext from the plain object passed in ProcessorArgs
  const reqContext = new RequestContext(Object.entries(requestContext ?? {}) as any);

  const duration = await stepExecutor.resolveSleepUntil({
    workflowId,
    step,
    runId,
    stepResults,
    requestContext: reqContext,
    input: prevResult?.status === 'success' ? prevResult.output : undefined,
    resumeData,
    actor,
  });

  if (emitStepEvents) {
    await pubsub.publish(`workflow.events.v2.${runId}`, {
      type: 'watch',
      runId,
      data: {
        type: 'workflow-step-waiting',
        payload: {
          id: step.id,
          status: 'waiting',
          payload: prevResult.status === 'success' ? prevResult.output : undefined,
          startedAt,
        },
      },
    });
  }

  setLongTimeout(() => {
    const output = prevResult.status === 'success' ? prevResult.output : undefined;
    void publishSleepCompletion(pubsub, onPublishError, {
      type: 'workflow.step.end',
      runId,
      data: {
        workflowId,
        runId,
        executionPath,
        resumeSteps,
        timeTravel,
        restart,
        stepResults,
        prevResult: { status: 'success', payload: output, output, startedAt, endedAt: Date.now() },
        resumeData,
        parentWorkflow,
        activeStepsPath,
        requestContext,
        actor,
        perStep,
        state,
        outputOptions,
        guardedOnlySnapshotId,
      },
    });
  }, duration);
}

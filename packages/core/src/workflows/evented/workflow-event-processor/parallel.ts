import { RequestContext } from '../../../di';
import type { PubSub } from '../../../events';
import type { SingleStepEntry, StepFlowEntry } from '../../index';
import { getSingleStepEntryId } from '../../utils';
import { resolveCurrentState } from '../helpers';
import type { StepExecutor } from '../step-executor';
import { BRANCH_SETTLED_STATUSES } from './finished-occurrence';
import type { ProcessorArgs } from './index';

export async function processWorkflowParallel(
  {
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
    step,
  }: {
    pubsub: PubSub;
    step: Extract<StepFlowEntry, { type: 'parallel' }>;
  },
) {
  const pathsToRun: Record<string, boolean> = {};
  const isRestartedEntry = restart?.activePaths[0] === executionPath[0];
  const branchPath = (idx: number) =>
    (isRestartedEntry && !restart?.isPreFirstStepRestart ? executionPath.slice(0, -1) : executionPath).concat([idx]);
  // Get current state from stepResults or passed state
  const currentState = resolveCurrentState({ stepResults, state });
  for (let i = 0; i < step.steps.length; i++) {
    const nestedStep = step.steps[i];
    if (nestedStep) {
      const nestedStepId = getSingleStepEntryId(nestedStep);
      // Only filter branches while routing the entry captured by the restart snapshot.
      if (isRestartedEntry) {
        pathsToRun[nestedStepId] = !!restart?.activeStepsPath[nestedStepId];
      } else {
        pathsToRun[nestedStepId] = true;
      }
      if (perStep) {
        break;
      }
    }
  }

  await Promise.all(
    // Iterate the full steps array and guard inside so `idx` stays the branch's
    // real index. Filtering first and using the post-filter index would route a
    // restart to the wrong branch when the active branches are not a zero-based
    // contiguous prefix (mirrors `processWorkflowConditional` below).
    step.steps?.map(async (child, idx) => {
      if (!pathsToRun[getSingleStepEntryId(child)]) {
        return;
      }
      return pubsub.publish('workflows', {
        type: 'workflow.step.run',
        runId,
        data: {
          workflowId,
          runId,
          executionPath: branchPath(idx),
          resumeSteps,
          stepResults,
          prevResult,
          resumeData,
          timeTravel,
          restart: restart ? { ...restart, isParallelOrConditionalRestarted: true } : undefined,
          parentWorkflow,
          activeStepsPath,
          requestContext,
          actor,
          perStep,
          state: currentState,
          outputOptions,
          guardedOnlySnapshotId,
        },
      });
    }),
  );
}

export async function processWorkflowConditional(
  {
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
    step,
  }: {
    pubsub: PubSub;
    stepExecutor: StepExecutor;
    step: Extract<StepFlowEntry, { type: 'conditional' }>;
  },
) {
  // Get current state from stepResults or passed state
  const currentState = resolveCurrentState({ stepResults, state });

  // On an in-flight restart of this entry, executionPath includes the persisted branch index, so replace it.
  const isRestartedEntry = restart?.activePaths[0] === executionPath[0];
  const branchPath = (idx: number) =>
    (isRestartedEntry && !restart?.isPreFirstStepRestart ? executionPath.slice(0, -1) : executionPath).concat([idx]);

  // Create a proper RequestContext from the plain object passed in ProcessorArgs
  const reqContext = new RequestContext(Object.entries(requestContext ?? {}) as any);

  const savedRoute = step.steps
    .map(child => stepResults[getSingleStepEntryId(child)]?.metadata?.__restartConditional)
    .find(route => route?.index === executionPath[0]);
  const idxs: number[] =
    savedRoute?.branches ??
    (await stepExecutor.evaluateConditions({
      workflowId,
      step,
      runId,
      stepResults,
      state: currentState,
      requestContext: reqContext,
      actor,
      input: prevResult?.status === 'success' ? prevResult.output : undefined,
      resumeData,
    }));

  const truthyIdxs: Record<number, boolean> = {};
  for (let i = 0; i < idxs.length; i++) {
    truthyIdxs[idxs[i]!] = true;
  }

  // A restart of this entry dispatches only the branches that have not settled: a suspended branch
  // dispatched again runs until it suspends again, which can suspend the run after it was resumed.
  // When all settled, one delivery still has to aggregate the entry: a finished or skipped branch,
  // else the first suspended one.
  let dispatchIdxs = idxs;
  if (isRestartedEntry && restart && !perStep) {
    const status = (idx: number) => restart.stepResults?.[getSingleStepEntryId(step.steps[idx]!)]?.status as string;
    const unsettled = idxs.filter(idx => !BRANCH_SETTLED_STATUSES.has(status(idx)));
    const finished = idxs.find(idx => status(idx) !== 'suspended');
    dispatchIdxs = unsettled.length || !idxs.length ? unsettled : [finished ?? idxs[0]!];
  }

  let onlyStepToRun: SingleStepEntry | undefined;

  if (perStep) {
    const stepsToRun = step.steps.filter((_, idx) => truthyIdxs[idx]);
    onlyStepToRun = stepsToRun[0];
  }

  if (onlyStepToRun) {
    const onlyStepToRunId = getSingleStepEntryId(onlyStepToRun);
    const stepIndex = step.steps.findIndex(child => getSingleStepEntryId(child) === onlyStepToRunId);
    activeStepsPath[onlyStepToRunId] = branchPath(stepIndex);
    await pubsub.publish('workflows', {
      type: 'workflow.step.run',
      runId,
      data: {
        workflowId,
        runId,
        executionPath: branchPath(stepIndex),
        resumeSteps,
        stepResults,
        timeTravel,
        restart,
        prevResult,
        resumeData,
        parentWorkflow,
        activeStepsPath,
        requestContext,
        actor,
        perStep,
        state: currentState,
        outputOptions,
        guardedOnlySnapshotId,
      },
    });
  } else {
    await Promise.all(
      step.steps.map(async (child, idx) => {
        if (truthyIdxs[idx]) {
          if (child) {
            activeStepsPath[getSingleStepEntryId(child)] = branchPath(idx);
          }
          if (!dispatchIdxs.includes(idx)) {
            return;
          }
          return pubsub.publish('workflows', {
            type: 'workflow.step.run',
            runId,
            data: {
              workflowId,
              runId,
              executionPath: branchPath(idx),
              resumeSteps,
              stepResults,
              timeTravel,
              restart: restart ? { ...restart, isParallelOrConditionalRestarted: true } : undefined,
              prevResult,
              resumeData,
              parentWorkflow,
              activeStepsPath,
              requestContext,
              actor,
              perStep,
              state: currentState,
              outputOptions,
              guardedOnlySnapshotId,
            },
          });
        }
        return pubsub.publish('workflows', {
          type: 'workflow.step.end',
          runId,
          data: {
            workflowId,
            runId,
            executionPath: branchPath(idx),
            resumeSteps,
            stepResults,
            prevResult: { status: 'skipped' },
            resumeData,
            parentWorkflow,
            activeStepsPath,
            requestContext,
            actor,
            perStep,
            state: currentState,
            outputOptions,
            guardedOnlySnapshotId,
          },
        });
      }),
    );
  }
}

// NOTE: This mirrors packages/core/src/storage/workflow-snapshot.ts. The Convex
// server runtime can't import @mastra/core, so keep both copies in sync.
const PENDING_MARKER_KEY = '__mastra_pending__';

function isPendingMarker(val: unknown): boolean {
  return (
    val !== null &&
    typeof val === 'object' &&
    Object.prototype.hasOwnProperty.call(val, PENDING_MARKER_KEY) &&
    (val as Record<string, unknown>)[PENDING_MARKER_KEY] === true &&
    Object.keys(val).length === 1
  );
}

// The evented foreach marks an iteration that finished with null/undefined output, since a plain
// null slot means "still running".
const FOREACH_COMPLETED_NULL_KEY = '__mastra_foreach_completed_null__';

function unwrapForeachIterationOutput(val: unknown): unknown {
  if (
    val === null ||
    typeof val !== 'object' ||
    Array.isArray(val) ||
    Object.keys(val).length !== 1 ||
    !['null', 'undefined'].includes((val as Record<string, unknown>)[FOREACH_COMPLETED_NULL_KEY] as string)
  ) {
    return val;
  }
  return (val as Record<string, unknown>)[FOREACH_COMPLETED_NULL_KEY] === 'undefined' ? undefined : null;
}

// Suspended forEach iteration results may come from multiple engines. Treat
// StepResult-shaped suspended entries as resettable without relying only on
// evented __workflow_meta, but avoid matching plain user outputs with only
// status/payload fields.
function isSuspendedStepResult(val: unknown): boolean {
  const result = val as Record<string, unknown> | null;

  return (
    val !== null &&
    typeof val === 'object' &&
    'status' in val &&
    result?.status === 'suspended' &&
    ('suspendPayload' in val || 'suspendedAt' in val)
  );
}

function canResetWithPendingMarker(val: unknown): boolean {
  if (val == null || isPendingMarker(val)) {
    return true;
  }

  return (
    isSuspendedStepResult(val) ||
    (typeof val === 'object' && '__mastra_foreach_queued__' in val && val.__mastra_foreach_queued__ === true)
  );
}

export function createEmptyWorkflowSnapshot(runId: string): Record<string, any> {
  return {
    context: {},
    activePaths: [],
    activeStepsPath: {},
    timestamp: Date.now(),
    suspendedPaths: {},
    resumeLabels: {},
    serializedStepGraph: [],
    value: {},
    waitingPaths: {},
    status: 'pending',
    runId,
  };
}

export function mergeWorkflowStepResult({
  snapshot,
  stepId,
  result,
  requestContext,
  state,
}: {
  snapshot: Record<string, any>;
  stepId: string;
  result: Record<string, any>;
  requestContext: Record<string, any>;
  state?: Record<string, any>;
}): Record<string, any> {
  if (!snapshot?.context) {
    throw new Error(`Snapshot context not found for runId ${snapshot?.runId}`);
  }

  const existingResult = snapshot.context[stepId];
  if (
    existingResult &&
    'output' in existingResult &&
    Array.isArray(existingResult.output) &&
    result &&
    typeof result === 'object' &&
    'output' in result &&
    Array.isArray(result.output)
  ) {
    const existingOutput = existingResult.output as unknown[];
    const newOutput = result.output as unknown[];
    const mergedOutput = [...existingOutput];
    const hasPendingMarker = newOutput.some(isPendingMarker);
    for (let i = 0; i < Math.max(existingOutput.length, newOutput.length); i++) {
      if (i < newOutput.length) {
        const newVal = newOutput[i];
        if (isPendingMarker(newVal)) {
          if (i >= existingOutput.length || canResetWithPendingMarker(existingOutput[i])) {
            mergedOutput[i] = null;
          }
        } else if (newVal !== null && newVal !== undefined && !hasPendingMarker) {
          mergedOutput[i] = newVal;
        } else if (i >= existingOutput.length) {
          mergedOutput[i] = null;
        }
      }
    }
    snapshot.context[stepId] = {
      ...existingResult,
      // Pending-marker writes are reset commands built from an earlier snapshot,
      // so keep existing step-level fields and ignore sibling values they carry.
      ...(hasPendingMarker ? {} : result),
      output: mergedOutput,
    };
    // A failed foreach stays failed with its first failure. Siblings settling from a read taken
    // before the failure landed would otherwise flip it back to running, and a later failure
    // would replace the error (and the failed index) the run fails with.
    if (existingResult.status === 'failed') {
      const failedIndex = existingResult.metadata?.foreachFailedIndex;
      snapshot.context[stepId] = {
        ...snapshot.context[stepId],
        status: 'failed',
        error: existingResult.error,
        endedAt: existingResult.endedAt,
        ...(failedIndex !== undefined
          ? { metadata: { ...snapshot.context[stepId].metadata, foreachFailedIndex: failedIndex } }
          : {}),
      };
    }
    // Only a running or suspended foreach needs the completed-null markers (to tell finished slots
    // from pending ones); a finished foreach stores the public output shape.
    const merged = snapshot.context[stepId];
    if (merged.status === 'success' || merged.status === 'failed') {
      snapshot.context[stepId] = { ...merged, output: merged.output.map(unwrapForeachIterationOutput) };
    }
  } else {
    snapshot.context[stepId] = result;
  }

  // Concurrent child starts and completions carry partial/stale foreach metadata.
  // Preserve the durable identity of every sibling, not just the last writer's child.
  if (existingResult?.metadata?.foreachNestedRunIds || result.metadata?.foreachNestedRunIds) {
    snapshot.context[stepId].metadata = {
      ...snapshot.context[stepId].metadata,
      foreachNestedRunIds: {
        ...existingResult?.metadata?.foreachNestedRunIds,
        ...snapshot.context[stepId].metadata?.foreachNestedRunIds,
      },
    };
  }

  if (state !== undefined) {
    snapshot.context.__state = state;
  }

  snapshot.requestContext = { ...snapshot.requestContext, ...requestContext };
  return snapshot.context;
}

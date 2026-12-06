import type { FactoryDecisionSummary } from '@mastra/client-js';
import { useQueries } from '@tanstack/react-query';

import { useFactory } from './context';
import { workItemRunStateQueryOptions } from './use-work-items';

export function useInterruptedPhases(
  factoryProjectId: string,
  itemIds: readonly string[],
): ReadonlyMap<string, string> {
  const factory = useFactory(factoryProjectId);
  return useQueries({
    queries: itemIds.map(id => workItemRunStateQueryOptions(factory, id)),
    combine: results => {
      const phases = new Map<string, string>();
      itemIds.forEach((id, index) => {
        const state = results[index]?.data;
        if (state?.state === 'needs_attention' && state.failure === 'run_failed' && state.phase !== undefined) {
          phases.set(id, state.phase);
        }
      });
      return phases;
    },
  });
}

const NO_REASONS: ReadonlyMap<string, string> = new Map();

/** The cards whose phase run failed: only a failed phase run is the card's run's to explain (a failed move or sync is not). */
export function failedRunDecisions(
  effectByItem: ReadonlyMap<string, FactoryDecisionSummary>,
): { workItemId: string; decision: FactoryDecisionSummary }[] {
  return [...effectByItem.values()].flatMap(decision =>
    decision.status === 'failed' && decision.type === 'invokeSkill' && decision.workItemId
      ? [{ workItemId: decision.workItemId, decision }]
      : [],
  );
}

/**
 * Why each card whose phase run failed needs attention, as its board run records it. Only those cards
 * are read. A reason counts only once the run records the failure the card shows: until then, the card
 * keeps its generic label rather than a reason left over from an earlier failure.
 */
export function useAttentionReasons(
  factoryProjectId: string | undefined,
  effectByItem: ReadonlyMap<string, FactoryDecisionSummary>,
): ReadonlyMap<string, string> {
  const factory = useFactory(factoryProjectId);
  const failed = failedRunDecisions(effectByItem);
  return useQueries({
    queries: failed.map(({ workItemId }) => workItemRunStateQueryOptions(factory, workItemId)),
    combine: results => {
      if (failed.length === 0) return NO_REASONS;
      const reasons = new Map<string, string>();
      failed.forEach(({ workItemId, decision }, index) => {
        const runState = results[index]?.data;
        if (runState?.state !== 'needs_attention' || !runState.reason) return;
        if (runState.attempts !== decision.attempts) return;
        // A board rule's refusal is recorded on the decision as a dispatch failure it can't name.
        if (runState.failure !== decision.failureCode && decision.failureCode !== 'unknown') return;
        reasons.set(workItemId, runState.reason);
      });
      return reasons;
    },
  });
}

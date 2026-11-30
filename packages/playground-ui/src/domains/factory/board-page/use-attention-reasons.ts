import type { FactoryDecisionSummary } from '@mastra/client-js';
import { useFactory, workItemRunStateQueryOptions } from '@mastra/react/hooks/factory';
import { useQueries } from '@tanstack/react-query';

const NO_REASONS: ReadonlyMap<string, string> = new Map();

/**
 * Why each card whose phase run failed needs attention, as its board run records it. Only a failed
 * phase run is the card's run's to explain (a failed move or sync is not), so only those cards are
 * read. A reason counts only once the run records the failure the card shows: until then, the card
 * keeps its generic label rather than a reason left over from an earlier failure.
 */
export function useAttentionReasons(
  factoryProjectId: string,
  effectByItem: ReadonlyMap<string, FactoryDecisionSummary>,
): ReadonlyMap<string, string> {
  const factory = useFactory(factoryProjectId);
  const failed = [...effectByItem.values()].flatMap(decision =>
    decision.status === 'failed' && decision.type === 'invokeSkill' && decision.workItemId
      ? [{ workItemId: decision.workItemId, decision }]
      : [],
  );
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

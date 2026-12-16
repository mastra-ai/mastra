import type { GetMetricBreakdownResponse } from '@mastra/core/storage';
import { useQueries } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';
import type { ExperimentRef } from '../datasets/use-dataset-experiments';
import { useCombineByIds } from '../shared/combine-by-ids';
import type { ExperimentQueriesResult } from '../shared/combine-by-ids';
import { getOrCreate } from '../shared/map';
import {
  INPUT_TOKEN_METRIC,
  OUTPUT_TOKEN_METRIC,
  accumulate,
  createAccumulator,
  isJudgeGroup,
  tokenFieldOf,
  toUsage,
} from './usage-accumulator';
import type { ExperimentItemUsage, UsageAccumulator } from './usage-accumulator';

export type { ExperimentItemUsage } from './usage-accumulator';

const POLL_INTERVAL_MS = 2000;

/** Usage of one experiment: its totals, its LLM judges' totals, and each item's usage keyed by the trace id of its run. */
export interface ExperimentUsage {
  /** Totals across every item, without the judges. The cost sums priced groups only. */
  summary: ExperimentItemUsage;
  /** Totals of the scorers' LLM judge calls across every item. */
  judge: ExperimentItemUsage;
  traces: Record<string, ExperimentItemUsage>;
}

/** Builds the experiment totals, the judge totals and the per-trace usage in a single pass over the groups. */
function toExperimentUsage(response: GetMetricBreakdownResponse): ExperimentUsage {
  const summary = createAccumulator();
  const judge = createAccumulator();
  const accumulators = new Map<string, UsageAccumulator>();

  for (const group of response.groups) {
    const tokenField = tokenFieldOf(group);
    if (!tokenField) continue;

    if (isJudgeGroup(group)) {
      accumulate(judge, tokenField, group);
      continue;
    }

    accumulate(summary, tokenField, group);

    const traceId = group.dimensions.traceId;
    if (traceId) accumulate(getOrCreate(accumulators, traceId, createAccumulator), tokenField, group);
  }

  const traces: Record<string, ExperimentItemUsage> = {};
  for (const [traceId, accumulator] of accumulators) {
    traces[traceId] = toUsage(accumulator);
  }
  return { summary: toUsage(summary), judge: toUsage(judge), traces };
}

/** How many breakdowns to fetch after completion while the exporter may still be flushing metrics. */
const MAX_EMPTY_ATTEMPTS = 5;

/**
 * How long after completion metrics may still be flushing. Wide enough for a browser clock that is
 * a little off the server's.
 */
const FLUSH_WINDOW_MS = 60_000;

// Without a completion time, assume the experiment just finished.
const mayStillFlush = (completedAt?: Date | string) =>
  !completedAt || Date.now() - new Date(completedAt).getTime() < FLUSH_WINDOW_MS;

const hasNoTokens = (usage: ExperimentItemUsage) => usage.inputTokens === undefined && usage.outputTokens === undefined;

// The judges score after the target runs, so their metrics land last. A run without an LLM judge
// retries until the attempts run out or the flush window closes.
const isIncompleteUsage = (usage: ExperimentUsage | undefined) =>
  !usage || (Object.keys(usage.traces).length === 0 && hasNoTokens(usage.summary)) || hasNoTokens(usage.judge);

/**
 * Token and cost usage of several experiments, keyed by experiment id: each entry holds the
 * experiment totals (`summary`), the LLM judge totals (`judge`) and every item's usage keyed by trace id (`traces`).
 * Sends one metric breakdown request per experiment, filtered by its id rather than by trace ids,
 * so it does not wait for the experiment results. Usage is only fetched once an experiment has
 * finished; while the breakdown is still empty or holds no judge usage yet (metrics flushing), it retries
 * every 2 seconds up to 5 attempts, and only within a minute of the experiment's `completedAt`.
 * No request is made when the observability store cannot serve metrics.
 */
export const useExperimentsItemUsage = ({
  experiments,
  supportsMetrics,
}: {
  /** `completedAt` bounds how long usage is re-polled after an experiment finishes. */
  experiments: (ExperimentRef & { completedAt?: Date | string })[];
  supportsMetrics: boolean;
}): ExperimentQueriesResult<ExperimentUsage> => {
  const client = useMastraClient();
  const combine = useCombineByIds<ExperimentUsage>(experiments.map(experiment => experiment.id));

  return useQueries({
    queries: experiments.map(({ id, status, completedAt }) => {
      const finished = status !== 'running' && status !== 'pending';
      return {
        queryKey: ['experiment-item-usage', id, finished],
        queryFn: async () =>
          toExperimentUsage(
            await client.getMetricBreakdown({
              name: [INPUT_TOKEN_METRIC, OUTPUT_TOKEN_METRIC],
              aggregation: 'sum',
              groupBy: ['traceId', 'name', 'rootEntityType'],
              filters: { experimentId: id },
            }),
          ),
        enabled: supportsMetrics && finished,
        refetchInterval: (query: Query<ExperimentUsage>) =>
          isIncompleteUsage(query.state.data) &&
          query.state.dataUpdateCount < MAX_EMPTY_ATTEMPTS &&
          mayStillFlush(completedAt)
            ? POLL_INTERVAL_MS
            : false,
      };
    }),
    combine,
  });
};

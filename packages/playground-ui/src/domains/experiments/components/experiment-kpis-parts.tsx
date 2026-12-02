import type { ClientScoreRowData, DatasetExperiment } from '@mastra/client-js';
import type { ExperimentItemUsage } from '@mastra/react/hooks/experiments';
import type { ReactNode } from 'react';
import { formatCostValue, formatTokenCount, totalTokens } from './comparison/comparison-metric-format';
import { KpiCard } from '@/domains/metrics/components';
import { Metadata } from '@/ds/components/Metadata';
import { MetricsCardGroup } from '@/ds/components/MetricsCardGroup';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconStopwatch } from '@/ds/icons/central/IconStopwatch';
import { formatDate } from '@/utils/date-format';
import { formatDuration } from '@/utils/duration';

/** Headline numbers for a run, shown above its results like the Metrics page KPIs: one card per figure. */
export function ExperimentKpisRoot({ children }: { children: ReactNode }) {
  return <MetricsCardGroup>{children}</MetricsCardGroup>;
}

/** The run's estimated cost, from its usage totals. */
export function ExperimentKpisCost({ usage }: { usage: ExperimentItemUsage }) {
  return (
    <KpiCard
      label="Total cost"
      icon={IconCoins}
      value={usage.estimatedCost === undefined ? '—' : formatCostValue(usage.estimatedCost, usage.costUnit)}
      detail="estimated"
    />
  );
}

/** The cost card while the host waits for the run's usage (the run still runs, or its usage loads). */
export function ExperimentKpisCostSkeleton() {
  return <KpiCard label="Total cost" icon={IconCoins} value="—" isLoading />;
}

export interface ExperimentKpisRunDurationProps {
  experiment: Pick<DatasetExperiment, 'startedAt' | 'completedAt' | 'createdAt'>;
  /** The average time an item took, when the host has the run's metrics. */
  avgItemDurationMs?: number;
}

/** How long the run took, with the average per item when known (else when it started). */
export function ExperimentKpisRunDuration({ experiment, avgItemDurationMs }: ExperimentKpisRunDurationProps) {
  const startedAt = experiment.startedAt ?? experiment.createdAt;
  const durationMs =
    experiment.startedAt && experiment.completedAt
      ? new Date(experiment.completedAt).getTime() - new Date(experiment.startedAt).getTime()
      : undefined;
  const formattedAvg = avgItemDurationMs === undefined ? undefined : formatDuration(Math.round(avgItemDurationMs));
  const startedDetail = startedAt ? `started ${formatDate(new Date(startedAt), 'date-time')}` : 'not started';

  return (
    <KpiCard
      label="Run duration"
      icon={IconStopwatch}
      value={durationMs === undefined ? '—' : (formatDuration(durationMs) ?? '—')}
      detail={formattedAvg ? `${formattedAvg} avg per item` : startedDetail}
    />
  );
}

/** The run's tokens, split into input and output. */
export function ExperimentKpisTokens({ usage }: { usage: ExperimentItemUsage }) {
  const tokens = totalTokens(usage);
  const detail =
    usage.inputTokens === undefined && usage.outputTokens === undefined ? (
      'input + output'
    ) : (
      <Metadata singleLine>
        <Metadata.Item>{formatTokenCount(usage.inputTokens ?? 0)} in</Metadata.Item>
        <Metadata.Item>{formatTokenCount(usage.outputTokens ?? 0)} out</Metadata.Item>
      </Metadata>
    );
  return (
    <KpiCard
      label="Total tokens"
      icon={IconHashtag}
      value={tokens === undefined ? '—' : formatTokenCount(tokens)}
      detail={detail}
    />
  );
}

/** The tokens card while the host waits for the run's usage. */
export function ExperimentKpisTokensSkeleton() {
  return <KpiCard label="Total tokens" icon={IconHashtag} value="—" isLoading />;
}

/** The average of every score of the run, across all scorers. */
export function ExperimentKpisAvgScore({
  scoresByItemId,
}: {
  scoresByItemId: Record<string, Array<Pick<ClientScoreRowData, 'score'>>>;
}) {
  const scores = Object.values(scoresByItemId).flat();
  const average = scores.length === 0 ? undefined : scores.reduce((sum, score) => sum + score.score, 0) / scores.length;
  return (
    <KpiCard
      label="Avg score"
      icon={IconGauge}
      value={average === undefined ? '—' : average.toFixed(3)}
      detail={average === undefined ? 'no scores' : 'across all scorers'}
    />
  );
}

/** The average score card while the host loads the scores. */
export function ExperimentKpisAvgScoreSkeleton() {
  return <KpiCard label="Avg score" icon={IconGauge} value="—" isLoading />;
}

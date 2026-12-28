'use client';

import type { DatasetExperiment } from '@mastra/client-js';
import type { ComparisonMetric } from './comparison-metric-list';
import { ComparisonMetricList } from './comparison-metric-list';
import { ComparisonSection } from './comparison-section';
import type { ScorerSummary, ComparisonSideMetrics } from './comparison-side-metrics';
import { ScorerLabel } from './scorer-label';
import type { ComparisonRole } from '@/domains/experiments/components/comparison/build-comparison-rows';
import { ComparisonDatasetVersion } from '@/domains/experiments/components/comparison/comparison-dataset-version';
import {
  costDeltaFormatter,
  diff,
  formatCostLabel,
  formatCostValue,
  formatDurationDelta,
  formatScore,
  formatTokenCount,
} from '@/domains/experiments/components/comparison/comparison-metric-format';
import { useCompareMetricPreferences } from '@/domains/experiments/components/comparison/use-compare-metric-preferences';
import { AgentIcon } from '@/ds/icons/AgentIcon';
import { IconCalendar1 } from '@/ds/icons/central/IconCalendar1';
import { IconClock } from '@/ds/icons/central/IconClock';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconExclamationCircle } from '@/ds/icons/central/IconExclamationCircle';
import { IconGauge } from '@/ds/icons/central/IconGauge';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { IconTarget } from '@/ds/icons/central/IconTarget';
import { ScorersIcon } from '@/ds/icons/ScorersIcon';
import { useLinkComponent } from '@/lib/framework';
import { formatDate } from '@/utils/date-format';
import { formatDuration } from '@/utils/duration';

export interface ComparisonSideSummaryProps {
  role: ComparisonRole;
  experiment?: DatasetExperiment;
  /** Per-scorer averages across every item. Contenders also render their delta against the baseline. */
  summary?: ScorerSummary[];
  metrics?: ComparisonSideMetrics;
  /** Baseline figures, so a contender can show its trend against them. */
  baselineMetrics?: ComparisonSideMetrics;
  /** Highlights the dataset version when this experiment disagrees with the baseline on it. */
  versionMismatch?: boolean;
  /** Shows the cost, judge cost and tokens lines. False when the observability storage cannot serve metrics. */
  showUsage?: boolean;
}

/** Run-level figures of one comparison side. */

export function ComparisonSideSummary({
  role,
  experiment,
  summary,
  metrics,
  baselineMetrics,
  versionMismatch,
  showUsage = false,
}: ComparisonSideSummaryProps) {
  const { Link, paths } = useLinkComponent();
  const { isMetricVisible } = useCompareMetricPreferences();

  const createdAt = experiment?.createdAt ? new Date(experiment.createdAt) : null;

  const isContender = role === 'contender';
  const trend = (value: number | null | undefined, baseline: number | null | undefined) =>
    isContender ? diff(value, baseline) : null;

  const details: ComparisonMetric[] = experiment
    ? [
        ...(experiment.targetId
          ? [
              {
                id: 'target',
                icon: experiment.targetType === 'agent' ? <AgentIcon /> : <IconTarget />,
                label: experiment.targetType === 'agent' ? 'Agent' : 'Target',
                value:
                  experiment.targetType === 'agent' ? (
                    <Link href={paths.agentLink(experiment.targetId)} className="min-w-0 truncate hover:underline">
                      {experiment.targetId}
                    </Link>
                  ) : (
                    <span className="min-w-0 truncate">{experiment.targetId}</span>
                  ),
                delta: null,
              },
            ]
          : []),
        ...(experiment.datasetId && experiment.datasetVersion != null
          ? [
              {
                id: 'dataset-version',
                icon: <IconHistory />,
                label: 'Dataset version',
                value: (
                  <ComparisonDatasetVersion
                    datasetId={experiment.datasetId}
                    version={experiment.datasetVersion}
                    differsFromBaseline={versionMismatch}
                  />
                ),
                delta: null,
              },
            ]
          : []),
        ...(createdAt
          ? [
              {
                id: 'created-at',
                icon: <IconCalendar1 />,
                label: 'Created',
                value: formatDate(createdAt, 'date'),
                delta: null,
              },
            ]
          : []),
      ]
    : [];

  const usage = showUsage ? metrics : undefined;

  const summaryMetrics: ComparisonMetric[] = [
    ...(usage
      ? [
          {
            id: 'total-cost',
            icon: <IconCoins />,
            label: formatCostLabel(experiment?.targetType ?? undefined),
            value: formatCostValue(usage.cost, usage.costUnit),
            rawValue: usage.cost,
            delta: usage.costUnit === baselineMetrics?.costUnit ? trend(usage.cost, baselineMetrics?.cost) : null,
            formatDelta: costDeltaFormatter(usage.costUnit),
            higherIsBetter: false,
            emphasis: true,
          },
          {
            id: 'judge-cost',
            icon: <ScorersIcon />,
            label: 'Judge cost',
            value: formatCostValue(usage.judgeCost, usage.judgeCostUnit),
            rawValue: usage.judgeCost,
            delta:
              usage.judgeCostUnit === baselineMetrics?.judgeCostUnit
                ? trend(usage.judgeCost, baselineMetrics?.judgeCost)
                : null,
            formatDelta: costDeltaFormatter(usage.judgeCostUnit),
            higherIsBetter: false,
          },
        ]
      : []),
    ...(metrics
      ? [
          {
            id: 'avg-duration',
            icon: <IconClock />,
            label: 'Avg duration',
            value: formatDuration(metrics.averageDurationMs) ?? '-',
            rawValue: metrics.averageDurationMs,
            delta: trend(metrics.averageDurationMs, baselineMetrics?.averageDurationMs),
            formatDelta: formatDurationDelta,
            higherIsBetter: false,
            emphasis: true,
          },
        ]
      : []),
    // Every column lists the same scorers, so hiding it when there are none keeps the columns aligned.
    ...(metrics && summary && summary.length > 0
      ? [
          {
            id: 'avg-score',
            icon: <IconGauge />,
            label: 'Avg score',
            value: formatScore(metrics.averageScore),
            rawValue: metrics.averageScore,
            delta: trend(metrics.averageScore, baselineMetrics?.averageScore),
            emphasis: true,
          },
        ]
      : []),
    ...(usage
      ? [
          {
            id: 'total-tokens',
            icon: <IconHashtag />,
            label: 'Total tokens',
            value: formatTokenCount(usage.tokens),
            rawValue: usage.tokens,
            delta: trend(usage.tokens, baselineMetrics?.tokens),
            formatDelta: formatTokenCount,
            higherIsBetter: false,
          },
        ]
      : []),
    ...details,
    ...(metrics
      ? [
          {
            id: 'errors',
            icon: <IconExclamationCircle />,
            label: 'Errors',
            value: String(metrics.errorCount),
            delta: trend(metrics.errorCount, baselineMetrics?.errorCount),
            formatDelta: String,
            higherIsBetter: false,
          },
        ]
      : []),
    ...(summary ?? []).map(({ scorerId, scorerName, average, delta }) => ({
      id: `scorer:${scorerId}`,
      icon: <ScorersIcon />,
      label: <ScorerLabel scorerId={scorerId} scorerName={scorerName} />,
      value: formatScore(average),
      rawValue: average,
      delta: isContender ? delta : null,
    })),
  ];

  const visibleMetrics = summaryMetrics.filter(metric => isMetricVisible(metric.id));
  if (visibleMetrics.length === 0) return null;

  return (
    <ComparisonSection title="Summary" collapsible={false}>
      <ComparisonMetricList metrics={visibleMetrics} />
    </ComparisonSection>
  );
}

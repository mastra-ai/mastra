import type { MetricsActivityData, MetricsLatencyData, TraceVolumeData } from '@mastra/react/hooks/metrics';
import { activityBuckets } from './activity-buckets';
import { formatCount, formatDuration, formatPercent, formatUsd } from './chart-format';
import { latencyBuckets } from './latency-buckets';
import type { SpendRow } from './spend-rows';

// Each card's headline number, from the data its host loaded. While that loads, the host passes
// `<ChartCardTotalSkeleton />` as the card's total instead.

/** Token Usage: tokens (input, cache reads, output) or model cost over the range. */
export function tokenUsageTotal(activity: MetricsActivityData, view: 'tokens' | 'cost'): string {
  const data = activityBuckets(activity);
  if (view === 'tokens') return formatCount(data.reduce((sum, b) => sum + b.input + b.cacheRead + b.output, 0));
  return formatUsd(data.reduce((sum, b) => sum + b.cost, 0));
}

/** Agent Runs: completed and failed runs over the range. */
export function agentRunsTotal(activity: MetricsActivityData): string {
  return formatCount(activityBuckets(activity).reduce((sum, b) => sum + b.completed + b.failed, 0));
}

/** Failure Rate: the share of runs that failed over the range. */
export function failureRateTotal(activity: MetricsActivityData): string {
  const data = activityBuckets(activity);
  const runs = data.reduce((sum, b) => sum + b.completed + b.failed, 0);
  const failed = data.reduce((sum, b) => sum + b.failed, 0);
  return formatPercent(runs > 0 ? failed / runs : 0);
}

/** Latency: the peak P95 over the range. */
export function latencyTotal(latency: MetricsLatencyData): string {
  return formatDuration(Math.max(0, ...latencyBuckets(latency).map(b => b.p95 ?? 0)));
}

/** Trace Volume: runs of the open entity over the range. */
export function traceVolumeTotal(volume: TraceVolumeData, entity: 'agents' | 'workflows' | 'tools'): string {
  const byEntity = { agents: volume.agentData, workflows: volume.workflowData, tools: volume.toolData };
  return formatCount(byEntity[entity].reduce((sum, r) => sum + r.completed + r.errors, 0));
}

/** Usage: the open view's cost over the range. */
export function usageTotal(rows: SpendRow[]): string {
  return formatUsd(rows.reduce((sum, r) => sum + r.cost, 0));
}

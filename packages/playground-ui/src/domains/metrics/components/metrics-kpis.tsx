import {
  useActiveThreadsKpiMetrics,
  useAgentRunsKpiMetrics,
  useModelCostKpiMetrics,
  useTotalTokensKpiMetrics,
} from '@mastra/react/hooks/metrics';
import { keepPreviousData } from '@tanstack/react-query';
import { useMetrics } from '../hooks/use-metrics';
import { useMetricsFilters } from '../hooks/use-metrics-filters';
import { formatCount, formatUsd } from '../lib/chart-format';
import { KpiCard } from './kpi-card';
import { MetricsCardGroup } from '@/ds/components/MetricsCardGroup';
import { IconChatBubbles } from '@/ds/icons/central/IconChatBubbles';
import { IconCoins } from '@/ds/icons/central/IconCoins';
import { IconHashtag } from '@/ds/icons/central/IconHashtag';
import { IconRobot } from '@/ds/icons/central/IconRobot';

const KEEP = { placeholderData: keepPreviousData };

// The API sends `null` for "no value": shown as a dash, or no change at all.
const count = (value: number | null | undefined) => (value == null ? '—' : formatCount(value));
const usd = (value: number | null | undefined) => (value == null ? '—' : formatUsd(value));
const change = (pct: number | null | undefined) => (pct == null || !Number.isFinite(pct) ? undefined : pct);
const previousCount = (value: number | null | undefined) => (value == null ? undefined : formatCount(value));
const previousUsd = (value: number | null | undefined) => (value == null ? undefined : formatUsd(value));

/**
 * Agent runs, model cost, tokens and threads for the range, each against the previous range: the
 * Metrics page's KPI group (`METRICS_DASHBOARD`'s `kpis` widget) for pages that compose the cards.
 */
export function MetricsKpis() {
  return (
    <MetricsCardGroup>
      <AgentRunsKpi />
      <ModelCostKpi />
      <TokensKpi />
      <ThreadsKpi />
    </MetricsCardGroup>
  );
}

function AgentRunsKpi() {
  const { comparisonLabel } = useMetrics();
  const { data, isLoading, isPlaceholderData, isError } = useAgentRunsKpiMetrics({
    ...useMetricsFilters(),
    queryOptions: KEEP,
  });
  return (
    <KpiCard
      label="Agent runs"
      icon={IconRobot}
      value={count(data?.value)}
      change={change(data?.changePercent)}
      detail="in this range"
      previous={previousCount(data?.previousValue)}
      comparison={comparisonLabel}
      isLoading={isLoading}
      isUpdating={isPlaceholderData}
      isError={isError}
    />
  );
}

function ModelCostKpi() {
  const { comparisonLabel } = useMetrics();
  const { data, isLoading, isPlaceholderData, isError } = useModelCostKpiMetrics({
    ...useMetricsFilters(),
    queryOptions: KEEP,
  });
  return (
    <KpiCard
      label="Model cost"
      icon={IconCoins}
      value={usd(data?.cost)}
      change={change(data?.costChangePercent)}
      lowerIsBetter
      detail="estimated"
      previous={previousUsd(data?.previousCost)}
      comparison={comparisonLabel}
      isLoading={isLoading}
      isUpdating={isPlaceholderData}
      isError={isError}
    />
  );
}

function TokensKpi() {
  const { comparisonLabel } = useMetrics();
  const { data, isLoading, isPlaceholderData, isError } = useTotalTokensKpiMetrics({
    ...useMetricsFilters(),
    queryOptions: KEEP,
  });
  return (
    <KpiCard
      label="Tokens"
      icon={IconHashtag}
      value={count(data?.value)}
      // With no tokens in this range there's nothing to compare, as on the dashboard's KPI widget.
      change={data?.value == null ? undefined : change(data.changePercent)}
      detail="input and output"
      previous={previousCount(data?.previousValue)}
      comparison={comparisonLabel}
      isLoading={isLoading}
      isUpdating={isPlaceholderData}
      isError={isError}
    />
  );
}

function ThreadsKpi() {
  const { comparisonLabel } = useMetrics();
  const { data, isLoading, isPlaceholderData, isError } = useActiveThreadsKpiMetrics({
    ...useMetricsFilters(),
    queryOptions: KEEP,
  });
  return (
    <KpiCard
      label="Threads"
      icon={IconChatBubbles}
      value={count(data?.value)}
      change={change(data?.changePercent)}
      detail="with agent runs"
      previous={previousCount(data?.previousValue)}
      comparison={comparisonLabel}
      isLoading={isLoading}
      isUpdating={isPlaceholderData}
      isError={isError}
    />
  );
}

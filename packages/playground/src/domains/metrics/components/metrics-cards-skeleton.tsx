import {
  AgentRunsCard,
  AgentRunsCardBodySkeleton,
} from '@mastra/playground-ui/domains/metrics/components/agent-runs-card';
import {
  BreakdownFrame,
  BreakdownTableSkeleton,
} from '@mastra/playground-ui/domains/metrics/components/breakdown-card';
import { ChartCardTotalSkeleton } from '@mastra/playground-ui/domains/metrics/components/chart-card';
import { DistinctIdsCardSkeleton } from '@mastra/playground-ui/domains/metrics/components/distinct-ids/distinct-ids-card';
import { LatencyCard, LatencyCardBodySkeleton } from '@mastra/playground-ui/domains/metrics/components/latency-card';
import { MetricsGrid } from '@mastra/playground-ui/domains/metrics/components/metrics-grid/metrics-grid';
import {
  TokenUsageCard,
  TokenUsageCardBodySkeleton,
} from '@mastra/playground-ui/domains/metrics/components/token-usage-card';
import { useBreakdownTableState } from '@mastra/playground-ui/domains/metrics/hooks/use-breakdown-table-state';
import { useMetricsFilters } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics-filters';
import { breakdownTabs } from '@mastra/playground-ui/domains/metrics/lib/breakdown-requests';

const noop = () => {};

/**
 * The dashboard while the page loads the store's capabilities: the cards it will show, each in its own
 * loading state, in the same places (the breakdown, then token usage, agent runs, latency and distinct ids).
 * Inert and hidden from assistive tech, which hears one status: the cards' menus work once they load.
 */
export function MetricsCardsSkeleton() {
  const { timestamp } = useMetricsFilters();
  const table = { tab: 'agents' as const, byProject: false, window: timestamp, ...useBreakdownTableState() };

  return (
    <div role="status" aria-label="Loading metrics">
      <div aria-hidden inert className="grid content-start gap-4 pb-6">
        <BreakdownFrame tab="agents" tabs={breakdownTabs(false)} onTabChange={noop}>
          <BreakdownTableSkeleton {...table} />
        </BreakdownFrame>
        <MetricsGrid columns={2}>
          <MetricsGrid.Item>
            <TokenUsageCard view="tokens" onViewChange={noop} onViewTraces={noop} total={<ChartCardTotalSkeleton />}>
              <TokenUsageCardBodySkeleton view="tokens" />
            </TokenUsageCard>
          </MetricsGrid.Item>
          <MetricsGrid.Item>
            <AgentRunsCard onViewChange={noop} total={<ChartCardTotalSkeleton />}>
              <AgentRunsCardBodySkeleton />
            </AgentRunsCard>
          </MetricsGrid.Item>
          <MetricsGrid.Item>
            <LatencyCard entity="agents" onEntityChange={noop} onViewTraces={noop} total={<ChartCardTotalSkeleton />}>
              <LatencyCardBodySkeleton />
            </LatencyCard>
          </MetricsGrid.Item>
          <MetricsGrid.Item>
            <DistinctIdsCardSkeleton />
          </MetricsGrid.Item>
        </MetricsGrid>
      </div>
    </div>
  );
}

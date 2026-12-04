import { CardUpdating } from '@mastra/playground-ui/domains/metrics/components/card-updating';
import { ChartCardTotalSkeleton } from '@mastra/playground-ui/domains/metrics/components/chart-card';
import { ChartCardError } from '@mastra/playground-ui/domains/metrics/components/chart-card-error';
import {
  UsageCard,
  UsageCardBody,
  UsageCardBodySkeleton,
} from '@mastra/playground-ui/domains/metrics/components/usage-card';
import type { UsageCardProps, UsageView } from '@mastra/playground-ui/domains/metrics/components/usage-card';
import { useMetricsFilters } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics-filters';
import { usageTotal } from '@mastra/playground-ui/domains/metrics/lib/card-totals';
import { agentSpendRows, spendRows } from '@mastra/playground-ui/domains/metrics/lib/spend-rows';
import type { SpendRow } from '@mastra/playground-ui/domains/metrics/lib/spend-rows';
import { useTokenSpend, useTokenUsageByAgentMetrics } from '@mastra/react/hooks/metrics';
import type { SpendDimension } from '@mastra/react/hooks/metrics';
import { keepPreviousData } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { useState } from 'react';

export type UsageProps = {
  /** Called from the "View in Traces" button. */
  onViewTraces: () => void;
  /** Called with the agent name of the clicked row in the Agents tab. */
  onAgentClick: (agentName: string) => void;
  /** Called with the model of the clicked row in the Models tab. */
  onModelClick: (model: string) => void;
  /** Called with the thread ID of the clicked row in the Threads tab. */
  onThreadClick: (threadId: string) => void;
};

/** Who is spending: agents, models or threads ranked by cost share. Only the open tab loads. */
export function Usage({ onViewTraces, onAgentClick, onModelClick, onThreadClick }: UsageProps) {
  const [view, setView] = useState<UsageView>('agents');
  const card = { view, onViewChange: setView, onViewTraces };
  // Keyed by dimension: a newly opened view loads on its own instead of showing the previous view's rows.
  if (view === 'models') return <SpendUsage key="model" card={card} dimension="model" onRowClick={onModelClick} />;
  if (view === 'threads') {
    return <SpendUsage key="threadId" card={card} dimension="threadId" onRowClick={onThreadClick} />;
  }
  return <AgentsUsage card={card} onRowClick={onAgentClick} />;
}

type ViewProps = {
  card: Omit<UsageCardProps, 'total' | 'children'>;
  onRowClick: (key: string) => void;
};

const KEEP = { placeholderData: keepPreviousData };

function AgentsUsage({ card, onRowClick }: ViewProps) {
  const agents = useTokenUsageByAgentMetrics({ ...useMetricsFilters(), queryOptions: KEEP });
  return (
    <CardUpdating updating={agents.isPlaceholderData}>
      <UsageState card={card} usage={agents} rowsOf={agentSpendRows} onRowClick={onRowClick} />
    </CardUpdating>
  );
}

function SpendUsage({ card, dimension, onRowClick }: ViewProps & { dimension: SpendDimension }) {
  const spend = useTokenSpend(useMetricsFilters(), dimension);
  return (
    <CardUpdating updating={spend.isPlaceholderData}>
      <UsageState card={card} usage={spend} rowsOf={data => spendRows(data, dimension)} onRowClick={onRowClick} />
    </CardUpdating>
  );
}

type StateProps<T> = ViewProps & {
  usage: UseQueryResult<T>;
  /** The open view's rows, from its answer. */
  rowsOf: (data: T) => SpendRow[];
};

/** The one card in every state of the open view's usage, so its view menu stays open while it loads. */
function UsageState<T>({ card, usage, rowsOf, onRowClick }: StateProps<T>) {
  if (usage.isPending) {
    return (
      <UsageCard {...card} total={<ChartCardTotalSkeleton />}>
        <UsageCardBodySkeleton />
      </UsageCard>
    );
  }
  if (usage.isError) {
    return (
      <UsageCard {...card}>
        <ChartCardError />
      </UsageCard>
    );
  }
  const rows = rowsOf(usage.data);
  return (
    <UsageCard {...card} total={usageTotal(rows)}>
      <UsageCardBody rows={rows} onRowClick={onRowClick} />
    </UsageCard>
  );
}

import type { ReactNode } from 'react';
import { CHART_COLORS } from '../lib/chart-colors';
import { formatCount, formatUsd } from '../lib/chart-format';
import type { SpendRow } from '../lib/spend-rows';
import { OpenInTracesButton } from './card-action-buttons';
import { ChartArea } from './chart-area';
import { ChartCard } from './chart-card';
import type { ChartCardProps } from './chart-card';
import { ShareBar } from '@/ds/components/ShareBar';
import type { ShareBarRow } from '@/ds/components/ShareBar';

/** Who is spending: agents (`useTokenUsageByAgentMetrics`), models or threads (`useTokenSpend`). */
export type UsageView = 'agents' | 'models' | 'threads';

const TITLE: Record<UsageView, string> = {
  agents: 'Usage by agent',
  models: 'Usage by model',
  threads: 'Usage by thread',
};

const VIEWS = [
  { value: 'agents', label: TITLE.agents },
  { value: 'models', label: TITLE.models },
  { value: 'threads', label: TITLE.threads },
] as const;

const COLUMNS = [{ label: 'Tokens' }];

export type UsageCardProps = {
  view: UsageView;
  onViewChange: (view: UsageView) => void;
  /** Called from the "View in Traces" button. */
  onViewTraces?: () => void;
  /** `usageTotal(rows)` once the open view's usage has loaded; `<ChartCardTotalSkeleton />` while it loads. */
  total?: ChartCardProps['total'];
  /** `UsageCardBody` once the open view's usage has loaded, `UsageCardBodySkeleton` while it loads, a `ChartCardError` on failure. */
  children: ReactNode;
};

/**
 * Agents, models or threads ranked by cost share, with tokens. The host renders this one card in every
 * state, so its view menu and button stay put while the usage loads, and fills its body; while a new
 * range loads over it, it wraps the card in `CardUpdating`.
 */
export function UsageCard({ view, onViewChange, onViewTraces, total, children }: UsageCardProps) {
  return (
    <ChartCard
      title={TITLE[view]}
      titleMenu={{ value: view, onValueChange: onViewChange, options: VIEWS }}
      actions={onViewTraces && <OpenInTracesButton onClick={onViewTraces} />}
      total={total}
    >
      {children}
    </ChartCard>
  );
}

export type UsageCardBodyProps = {
  /** The open view's rows: `agentSpendRows` for agents, `spendRows` for models and threads. */
  rows: SpendRow[];
  /** Called with the clicked row's key: the agent name, model or thread ID. */
  onRowClick?: (key: string) => void;
};

/** The ranked rows once the open view's usage has loaded. */
export function UsageCardBody({ rows, onRowClick }: UsageCardBodyProps) {
  const tokensOf = new Map(rows.map(r => [r.key, r.tokens]));
  const shareRows: ShareBarRow[] = rows.map(r => ({
    key: r.key,
    label: r.key,
    share: r.cost,
    value: formatUsd(r.cost),
    cells: [formatCount(r.tokens)],
    onClick: onRowClick && (() => onRowClick(r.key)),
  }));

  return (
    <ChartArea>
      <ShareBar
        rows={shareRows}
        columns={COLUMNS}
        valueLabel="Cost"
        color={CHART_COLORS.green}
        other={rest => ({
          value: formatUsd(rest.reduce((sum, r) => sum + r.share, 0)),
          cells: [formatCount(rest.reduce((sum, r) => sum + (tokensOf.get(r.key) ?? 0), 0))],
        })}
        emptyState="No model usage in this range."
      />
    </ChartArea>
  );
}

/** The ranked rows while the host loads the open view's usage. */
export function UsageCardBodySkeleton() {
  return (
    <ChartArea>
      <ShareBar rows={[]} columns={COLUMNS} valueLabel="Cost" color={CHART_COLORS.green} isLoading />
    </ChartArea>
  );
}

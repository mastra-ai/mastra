import { BREAKDOWN_TITLE, BreakdownFrame } from './breakdown/breakdown-frame';
import type { BreakdownFrameProps } from './breakdown/breakdown-frame';
import { BreakdownTable, BreakdownTableSkeleton } from './breakdown/breakdown-table';
import { ChartCard } from './chart-card';
import { MetricsCard } from '@/ds/components/MetricsCard';

const FILTER_NAMES: Record<string, string> = {
  serviceName: 'service',
  requestId: 'request ID',
  experimentId: 'experiment',
  tags: 'tags',
  provider: 'provider',
  model: 'model',
};

/**
 * The card while the host loads the server's capabilities, which decide whether it shows (it needs
 * trace and span aggregates) and which filters its tabs can apply.
 */
export function BreakdownCardSkeleton() {
  return (
    <ChartCard title={BREAKDOWN_TITLE} bodyHeight="fit">
      <MetricsCard.Loading kind="table" />
    </ChartCard>
  );
}

export type BreakdownUnsupportedFilterProps = {
  /** The page filters the tab's aggregate has no equivalent for. */
  unsupportedFields: string[];
};

/** In `BreakdownFrame`, a tab whose aggregate can't apply a page filter: a note, rather than numbers that ignore the filter. */
export function BreakdownUnsupportedFilter({ unsupportedFields }: BreakdownUnsupportedFilterProps) {
  return (
    <MetricsCard.NoData
      message={`Not available with a ${unsupportedFields.map(f => FILTER_NAMES[f] ?? f).join(' or ')} filter.`}
    />
  );
}

/**
 * The Breakdown card: one table for "where is the volume, the failures, the latency and the spend":
 * per project (organization pages only), agent, workflow, tool, model, thread or environment. Columns
 * sort; the strip and the Share column always show the share of runs or traces, whatever the sort.
 *
 * The host loads each tab and renders `BreakdownFrame` around its state: `BreakdownTable` once its
 * answers arrive, `BreakdownTableSkeleton` while they load, a `ChartCardError` with Retry on failure,
 * and `BreakdownUnsupportedFilter` when a page filter doesn't apply.
 */
export { BreakdownFrame, BreakdownTable, BreakdownTableSkeleton };
export type { BreakdownTableProps, BreakdownTableStateProps } from './breakdown/breakdown-table';
export type { BreakdownFrameProps };

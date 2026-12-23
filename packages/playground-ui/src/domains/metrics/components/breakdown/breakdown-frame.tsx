import type { ReactNode } from 'react';
import type { BreakdownTab } from '../../lib/breakdown';
import { ChartCard } from '../chart-card';

export const BREAKDOWN_TITLE = 'Breakdown';

const TAB_TITLE: Record<BreakdownTab, string> = {
  projects: 'Breakdown by project',
  agents: 'Breakdown by agent',
  workflows: 'Breakdown by workflow',
  tools: 'Breakdown by tool',
  models: 'Breakdown by model',
  threads: 'Breakdown by thread',
  environments: 'Breakdown by environment',
};

/** The open tab, picked from the title among `tabs` (`breakdownTabs`). */
export type BreakdownFrameProps = {
  tab: BreakdownTab;
  tabs: BreakdownTab[];
  onTabChange: (tab: BreakdownTab) => void;
};

/**
 * The Breakdown card around the open tab. The host renders this one frame in every state of the tab,
 * so its tab menu stays put while the tab loads, and fills it: `BreakdownTable` once the tab's answers
 * arrive, `BreakdownTableSkeleton` while they load, a `ChartCardError` with Retry on failure, and
 * `BreakdownUnsupportedFilter` when a page filter doesn't apply.
 */
export function BreakdownFrame({ tab, tabs, onTabChange, children }: BreakdownFrameProps & { children: ReactNode }) {
  return (
    <ChartCard
      title={TAB_TITLE[tab]}
      titleMenu={
        tabs.length > 1
          ? {
              value: tab,
              onValueChange: onTabChange,
              options: tabs.map(t => ({ value: t, label: TAB_TITLE[t] })),
            }
          : undefined
      }
      bodyHeight="fit"
    >
      {children}
    </ChartCard>
  );
}

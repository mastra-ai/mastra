import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useMetricsTraceAggregate } from '@mastra/react/hooks/metrics';
import { useState } from 'react';
import {
  BreakdownCardSkeleton,
  BreakdownFrame,
  BreakdownUnsupportedFilter,
} from '../../../../components/breakdown-card';
import type { BreakdownFrameProps } from '../../../../components/breakdown-card';
import type { DrilldownScope } from '../../../../drilldown';
import { useMetricsFilters } from '../../../../hooks/use-metrics-filters';
import { useMetricsScope } from '../../../../hooks/use-metrics-scope';
import { spanAggregateGate, traceAggregateGate } from '../../../../lib/aggregate-gates';
import type { AggregateGate, SpanAggregateScope, TraceAggregateScope } from '../../../../lib/aggregate-gates';
import { isEntityTab, projectsAggregateRequest } from '../../../../lib/breakdown';
import type { BreakdownTab } from '../../../../lib/breakdown';
import { breakdownOpeningTab, breakdownTabs } from '../../../../lib/breakdown-requests';
import { BreakdownModelsTab, BreakdownSpansTab, BreakdownTracesTab } from './breakdown-tabs';

export type BreakdownProps = {
  /** Called with the clicked row as a drilldown scope. */
  onRowClick?: (scope: DrilldownScope) => void;
};

/** A gate that let the card show: ready, or a note about a filter the tab's aggregate can't apply. */
type ShownGate<Scope> = Exclude<AggregateGate<Scope>, { status: 'unavailable' }>;

type BodyProps = Omit<BreakdownFrameProps, 'tab'> &
  Pick<BreakdownProps, 'onRowClick'> & {
    byProject: boolean;
    traceGate: ShownGate<TraceAggregateScope>;
    spanGate: ShownGate<SpanAggregateScope>;
  };

/**
 * The Breakdown card: per project (organization pages only), agent, workflow, tool, model, thread or
 * environment. Hidden on a server without trace and span aggregates, which it waits on.
 */
export function Breakdown({ onRowClick }: BreakdownProps) {
  const capabilities = useObservabilityCapabilities();
  if (capabilities.isPending) return <BreakdownCardSkeleton />;
  return <GatedBreakdown capabilities={capabilities.data} onRowClick={onRowClick} />;
}

/** The card once the capabilities are known (`undefined` when they failed to load: hidden). */
function GatedBreakdown({
  capabilities,
  onRowClick,
}: BreakdownProps & { capabilities: GetObservabilityCapabilitiesResponse | undefined }) {
  const filters = useMetricsFilters();
  const byProject = useMetricsScope().projectLabel !== undefined;
  const [chosen, setChosen] = useState<BreakdownTab>();
  const traceGate = traceAggregateGate(capabilities, filters);
  const spanGate = spanAggregateGate(capabilities, filters);

  if (traceGate.status === 'unavailable' || spanGate.status === 'unavailable') return null;

  const body = { tabs: breakdownTabs(byProject), onTabChange: setChosen, onRowClick, byProject, traceGate, spanGate };
  if (byProject && traceGate.status === 'ready') {
    return <BreakdownProjectsFirst {...body} chosen={chosen} traceScope={traceGate.scope} />;
  }
  return <BreakdownBody {...body} tab={chosen ?? 'agents'} />;
}

/**
 * An organization page asks for projects first, and opens on them only when there are at least two
 * to compare. The request is the Projects tab's own, so opening it costs nothing more.
 */
function BreakdownProjectsFirst({
  chosen,
  traceScope,
  ...body
}: BodyProps & { chosen?: BreakdownTab; traceScope: TraceAggregateScope }) {
  const projects = useMetricsTraceAggregate(projectsAggregateRequest(traceScope));
  return <BreakdownBody {...body} tab={chosen ?? breakdownOpeningTab(projects.data)} />;
}

/** The open tab, on whichever aggregate answers it; a filter it can't apply says so. */
function BreakdownBody({ tab, traceGate, spanGate, ...props }: BodyProps & { tab: BreakdownTab }) {
  const { tabs, onTabChange } = props;
  // Metrics answer every page filter.
  if (tab === 'models') return <BreakdownModelsTab key={tab} {...props} />;
  const gate = isEntityTab(tab) ? spanGate : traceGate;
  if (gate.status === 'unsupported-filter') {
    return (
      <BreakdownFrame tab={tab} tabs={tabs} onTabChange={onTabChange}>
        <BreakdownUnsupportedFilter unsupportedFields={gate.unsupportedFields} />
      </BreakdownFrame>
    );
  }
  if (isEntityTab(tab)) {
    return spanGate.status === 'ready' && <BreakdownSpansTab key={tab} {...props} tab={tab} scope={spanGate.scope} />;
  }
  return traceGate.status === 'ready' && <BreakdownTracesTab key={tab} {...props} tab={tab} scope={traceGate.scope} />;
}

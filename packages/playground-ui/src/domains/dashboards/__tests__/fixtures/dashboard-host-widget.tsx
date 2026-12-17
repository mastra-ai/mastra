import { useDashboardResults } from '@mastra/react/hooks/dashboards';
import { useState } from 'react';
import type { DashboardWidgetSlotProps } from '../../components/dashboard-renderer';
import { StatelessWidget } from '../../components/stateless-widget';
import { useDashboardEnvironment } from '../../hooks/use-dashboard-environment';
import { needsAggregates } from '../../lib/gate';
import type { DashboardEnvironment } from '../../lib/gate';
import { plannedQueries, planWidget } from '../../lib/plan-widget';
import type { WidgetState } from '../../widget-kind';
import { useAggregateDashboardEnvironment } from './use-aggregate-dashboard-environment';
import { SessionExpired } from '@/domains/auth/components/session-expired';

type HeldProps = DashboardWidgetSlotProps & { state: WidgetState; onStateChange: (next: WidgetState) => void };

/** `StatelessWidget` with its requests sent through React Query. */
function Connected({ env, ...props }: HeldProps & { env: DashboardEnvironment }) {
  const first = planWidget(props.prepared, env, props.state);
  const discovered = useDashboardResults(first.status === 'ready' ? first.discover : []);
  // Planned again with the discover answers so far; both lists go out in the same render.
  const plan = planWidget(props.prepared, env, props.state, discovered.results);
  const sent = useDashboardResults(plan.status === 'ready' ? plan.requests : []);
  return (
    <StatelessWidget
      sessionExpired={<SessionExpired />}
      {...props}
      env={env}
      discovered={discovered.results}
      results={sent.results}
      onRetry={() => {
        discovered.retry();
        sent.retry();
      }}
    />
  );
}

function WithAggregates(props: HeldProps) {
  return <Connected {...props} env={useAggregateDashboardEnvironment()} />;
}

function MetricsOnly(props: HeldProps) {
  return <Connected {...props} env={useDashboardEnvironment()} />;
}

/**
 * The widget a host gives `DashboardRenderer` (Platform's, in tests and stories): only one whose
 * shown queries include trace or span aggregates loads the server's capabilities, which those
 * aggregates wait on. Its picks are held here, above that choice, so picking a view that switches
 * it keeps the pick.
 */
export function DashboardHostWidget(props: DashboardWidgetSlotProps) {
  const [state, setState] = useState<WidgetState>({});
  const held = { ...props, state, onStateChange: setState };
  if (needsAggregates(plannedQueries(props.prepared, state))) return <WithAggregates {...held} />;
  return <MetricsOnly {...held} />;
}

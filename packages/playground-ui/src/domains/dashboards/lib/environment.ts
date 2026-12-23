import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { MetricsQueryFilters } from '@mastra/react/hooks/metrics';
import { spanAggregateGate, traceAggregateGate } from '../../metrics/lib/aggregate-gates';
import type { SpanAggregateGate, TraceAggregateGate } from '../../metrics/lib/aggregate-gates';
import type { DashboardEnvironment } from './gate';

/** The page's trace and span aggregate gates, as `DashboardEnvironment` carries them. */
export type DashboardGates = DashboardEnvironment['gates'];

const traceInput = (gate: TraceAggregateGate): DashboardGates['trace'] =>
  gate.status === 'ready' ? { status: 'ready', where: gate.scope.where } : gate;
const spanInput = (gate: SpanAggregateGate): DashboardGates['span'] =>
  gate.status === 'ready' ? { status: 'ready', where: gate.scope.where } : gate;

/**
 * The page's aggregate gates from the store's `capabilities` (`undefined` when they failed to load:
 * widgets with trace or span aggregates hide). While the host loads them, it passes
 * `LOADING_DASHBOARD_GATES` instead.
 */
export function dashboardGates(
  capabilities: GetObservabilityCapabilitiesResponse | undefined,
  filters: Pick<MetricsQueryFilters, 'timestamp' | 'dimensionalFilter'>,
): DashboardGates {
  return {
    trace: traceInput(traceAggregateGate(capabilities, filters)),
    span: spanInput(spanAggregateGate(capabilities, filters)),
  };
}

/** The gates while the host loads the store's capabilities: widgets with trace or span aggregates wait. */
export const LOADING_DASHBOARD_GATES: DashboardGates = { trace: { status: 'loading' }, span: { status: 'loading' } };

/** Never read: `widgetGate` consults the gates only for widgets with trace or span aggregates. */
export const NO_DASHBOARD_GATES: DashboardGates = { trace: { status: 'unavailable' }, span: { status: 'unavailable' } };

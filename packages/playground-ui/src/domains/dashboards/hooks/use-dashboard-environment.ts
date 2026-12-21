import { useMetrics } from '../../metrics/hooks/use-metrics';
import { useMetricsFilters } from '../../metrics/hooks/use-metrics-filters';
import { NO_DASHBOARD_GATES } from '../lib/environment';
import type { DashboardGates } from '../lib/environment';
import type { DashboardEnvironment } from '../lib/gate';

/**
 * The page's window and filters inside `MetricsProvider`, as plain data, with the aggregate `gates`
 * the host worked out from the server's capabilities (`dashboardGates`, or `LOADING_DASHBOARD_GATES`
 * while they load). A widget without trace or span aggregates never reads the gates, so its host
 * passes none and doesn't load the capabilities.
 */
export function useDashboardEnvironment(gates: DashboardGates = NO_DASHBOARD_GATES): DashboardEnvironment {
  const { filters, timestamp } = useMetricsFilters();
  const { comparisonLabel, scope } = useMetrics();
  return { window: timestamp, filters, comparisonLabel, projectLabel: scope.projectLabel, gates };
}

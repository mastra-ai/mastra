import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useMetricsFilters } from '../../../metrics/hooks/use-metrics-filters';
import { useDashboardEnvironment } from '../../hooks/use-dashboard-environment';
import { dashboardGates, LOADING_DASHBOARD_GATES } from '../../lib/environment';
import type { DashboardEnvironment } from '../../lib/gate';

/** The page with its aggregate gates, from the server's capabilities, as a host builds it. */
export function useAggregateDashboardEnvironment(): DashboardEnvironment {
  const capabilities = useObservabilityCapabilities();
  const filters = useMetricsFilters();
  const gates = capabilities.isLoading ? LOADING_DASHBOARD_GATES : dashboardGates(capabilities.data, filters);
  return useDashboardEnvironment(gates);
}

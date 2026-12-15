import { Button } from '@mastra/playground-ui/components/Button';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { EmptyStateArt } from '@mastra/playground-ui/components/EmptyStateArt';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { Txt } from '@mastra/playground-ui/components/Txt';
import { createMetricsFilterBarFields } from '@mastra/playground-ui/domains/metrics/metrics-filters';
import { IconSquareArrowTopRight } from '@mastra/playground-ui/icons/central/IconSquareArrowTopRight';
import type { ReactNode } from 'react';
import { metricsCrumbs } from '../metrics-crumbs';
import { MetricsPageLayout } from './metrics-page-layout';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import { useObservabilityStorageCapabilities } from '@/domains/configuration/hooks/use-observability-storage-capabilities';

const filterFieldsWithoutDiscovery = createMetricsFilterBarFields({
  availableTags: [],
  availableEntityNames: [],
  availableServiceNames: [],
  availableEnvironments: [],
});

/** Keep dashboard queries unmounted until the observability store supports them. */
export function MetricsStorageGate({ children }: { children: ReactNode }) {
  const { supportsMetrics, isLoading, error, refetch, isRefetching } = useObservabilityStorageCapabilities();

  if (isLoading) {
    return (
      <MetricsPageLayout filterFields={filterFieldsWithoutDiscovery}>
        <div className="flex h-full items-center justify-center gap-2">
          <Spinner aria-label="Loading storage capabilities" />
          <Txt as="span" variant="caption" tone="muted">
            Loading storage capabilities
          </Txt>
        </div>
      </MetricsPageLayout>
    );
  }
  if (error) {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={metricsCrumbs} />}>
        <h1 className="sr-only">Metrics</h1>
        <StudioLoadErrorState
          title="Failed to load storage capabilities"
          error={error}
          resource="metrics"
          onRetry={() => void refetch()}
          retrying={isRefetching}
        />
      </PageLayout>
    );
  }
  if (supportsMetrics) return children;

  return (
    <MetricsPageLayout filterFields={filterFieldsWithoutDiscovery}>
      <EmptyState
        variant="fill"
        layout="split"
        iconSlot={<EmptyStateArt name="databases" />}
        titleSlot="Metrics are not available with your current storage"
        descriptionSlot="Metrics require ClickHouse, DuckDB, Postgres v-next, Spanner, or in-memory storage for observability. Other relational databases (LibSQL, MSSQL) and document stores (MongoDB) do not support metrics collection. To enable metrics on an existing project, switch the observability storage in the Mastra configuration."
        actionSlot={
          <Button
            render={
              <a
                href="https://mastra.ai/docs/observability/metrics/overview"
                target="_blank"
                rel="noopener noreferrer"
              />
            }
            icon={<IconSquareArrowTopRight />}
          >
            Metrics documentation
          </Button>
        }
      />
    </MetricsPageLayout>
  );
}

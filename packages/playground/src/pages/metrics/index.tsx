import { EntityType } from '@mastra/core/observability';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { Notice } from '@mastra/playground-ui/components/Notice';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import type { PropertyFilterToken } from '@mastra/playground-ui/components/PropertyFilter';
import { PermissionDenied } from '@mastra/playground-ui/domains/auth/components/permission-denied';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { MetricsGrid } from '@mastra/playground-ui/domains/metrics/components/metrics-grid/metrics-grid';
import { MetricsProvider, isValidPreset } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics';
import type { DatePreset, DateRange } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics';
import { useMetricsFilters } from '@mastra/playground-ui/domains/metrics/hooks/use-metrics-filters';
import { metricsLayout } from '@mastra/playground-ui/domains/metrics/lib/aggregate-gates';
import {
  applyMetricsPropertyFilterTokens,
  createMetricsFilterBarFields,
  getMetricsPropertyFilterTokens,
  hasAnyMetricsFilterParams,
  loadMetricsFiltersFromStorage,
  saveMetricsFiltersToStorage,
} from '@mastra/playground-ui/domains/metrics/metrics-filters';
import { is401UnauthorizedError, is403ForbiddenError } from '@mastra/playground-ui/utils/errors';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import { useAgentRunsKpiMetrics } from '@mastra/react/hooks/metrics';
import { useEntityNames, useEnvironments, useServiceNames, useTags } from '@mastra/react/hooks/traces';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { useObservabilityStorageCapabilities } from '@/domains/configuration/hooks/use-observability-storage-capabilities';
import { AgentRuns } from '@/domains/metrics/components/cards/agent-runs';
import { Breakdown } from '@/domains/metrics/components/cards/breakdown';
import { DistinctIds } from '@/domains/metrics/components/cards/distinct-ids';
import { Latency } from '@/domains/metrics/components/cards/latency';
import { Scores } from '@/domains/metrics/components/cards/scores';
import { TokenUsage } from '@/domains/metrics/components/cards/token-usage';
import { TraceVolume } from '@/domains/metrics/components/cards/trace-volume';
import { Usage } from '@/domains/metrics/components/cards/usage';
import { MetricsPageLayout } from '@/domains/metrics/components/metrics-page-layout';
import { MetricsStorageGate } from '@/domains/metrics/components/metrics-storage-gate';
import { useMetricsDrilldownNavigation } from '@/domains/metrics/hooks/use-metrics-drilldown-navigation';
import { metricsCrumbs } from '@/domains/metrics/metrics-crumbs';

const PERIOD_PARAM = 'period';
const DATE_FROM_PARAM = 'dateFrom';
const DATE_TO_PARAM = 'dateTo';

/** Keeps date and filter state in the URL and gates dashboard access on storage capabilities. */
export default function Metrics() {
  const [searchParams, setSearchParams] = useSearchParams();

  const urlPreset = searchParams.get(PERIOD_PARAM);
  const preset: DatePreset = isValidPreset(urlPreset) ? urlPreset : '24h';

  // Concrete from/to bounds only apply to the 'custom' preset; relative presets
  // derive their window from the preset alone.
  const customRange = useMemo<DateRange | undefined>(() => {
    if (preset !== 'custom') return undefined;
    const parseBound = (raw: string | null) => {
      if (!raw) return undefined;
      const date = new Date(raw);
      return Number.isNaN(date.getTime()) ? undefined : date;
    };
    const from = parseBound(searchParams.get(DATE_FROM_PARAM));
    const to = parseBound(searchParams.get(DATE_TO_PARAM));
    if (!from && !to) return undefined;
    return { from, to };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, searchParams.toString()]);

  // Derive tokens straight from the URL. Memoized on a stable digest so the
  // array identity only changes when the URL actually changes — this prevents
  // a feedback loop where `searchParams` is mutated and immediately parsed
  // back into a new tokens reference.
  const filterTokens = useMemo(
    () => getMetricsPropertyFilterTokens(searchParams),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [searchParams.toString()],
  );

  const handlePresetChange = useCallback(
    (next: DatePreset) => {
      setSearchParams(
        prev => {
          const params = new URLSearchParams(prev);
          if (next === '24h') {
            params.delete(PERIOD_PARAM);
          } else {
            params.set(PERIOD_PARAM, next);
          }
          if (next !== 'custom') {
            params.delete(DATE_FROM_PARAM);
            params.delete(DATE_TO_PARAM);
          }
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const handleCustomRangeChange = useCallback(
    (range: DateRange | undefined) => {
      setSearchParams(
        prev => {
          const params = new URLSearchParams(prev);
          if (range?.from) {
            params.set(DATE_FROM_PARAM, range.from.toISOString());
          } else {
            params.delete(DATE_FROM_PARAM);
          }
          if (range?.to) {
            params.set(DATE_TO_PARAM, range.to.toISOString());
          } else {
            params.delete(DATE_TO_PARAM);
          }
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const handleFilterTokensChange = useCallback(
    (nextTokens: PropertyFilterToken[]) => {
      setSearchParams(
        prev => {
          const params = new URLSearchParams(prev);
          applyMetricsPropertyFilterTokens(params, nextTokens);
          // Every filter change is remembered for the next visit, as on Traces.
          saveMetricsFiltersToStorage(params);
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  // Hydrate saved filters on first mount if URL is filter-clean.
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    if (hasAnyMetricsFilterParams(searchParams)) return;
    const saved = loadMetricsFiltersFromStorage();
    if (!saved) return;
    setSearchParams(
      prev => {
        const next = new URLSearchParams(prev);
        for (const [key, value] of saved) {
          next.append(key, value);
        }
        return next;
      },
      { replace: true },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <MetricsProvider
      preset={preset}
      filterTokens={filterTokens}
      onPresetChange={handlePresetChange}
      onFilterTokensChange={handleFilterTokensChange}
      customRange={customRange}
      onCustomRangeChange={handleCustomRangeChange}
    >
      <MetricsStorageGate>
        <MetricsContent />
      </MetricsStorageGate>
    </MetricsProvider>
  );
}

/** Fetches and renders dashboard data only after the storage gate confirms metrics support. */
function MetricsContent() {
  const { error } = useAgentRunsKpiMetrics(useMetricsFilters());

  const { isInMemory } = useObservabilityStorageCapabilities();

  const { data: tagsData } = useTags();
  const { data: entityNamesData } = useEntityNames();
  const { data: serviceNamesData } = useServiceNames();
  const { data: environmentsData } = useEnvironments();

  const filterFields = createMetricsFilterBarFields({
    availableTags: tagsData ?? [],
    availableEntityNames: entityNamesData ?? [],
    availableServiceNames: serviceNamesData ?? [],
    availableEnvironments: environmentsData ?? [],
  });

  if (error && is401UnauthorizedError(error)) {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={metricsCrumbs} />}>
        <h1 className="sr-only">Metrics</h1>
        <SessionExpired variant="fill" />
      </PageLayout>
    );
  }

  if (error && is403ForbiddenError(error)) {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={metricsCrumbs} />}>
        <h1 className="sr-only">Metrics</h1>
        <PermissionDenied variant="fill" resource="metrics" />
      </PageLayout>
    );
  }

  if (error) {
    return (
      <PageLayout variant="page" breadcrumbs={<PageBreadcrumbs crumbs={metricsCrumbs} />}>
        <h1 className="sr-only">Metrics</h1>
        <EmptyState tone="error" variant="fill" titleSlot="Failed to load metrics" descriptionSlot={error.message} />
      </PageLayout>
    );
  }

  return (
    <MetricsPageLayout filterFields={filterFields}>
      <div className="grid content-start gap-4">
        {isInMemory && (
          <Notice variant="info" title="Metrics are not persisted">
            <Notice.Message>
              This project uses in-memory storage for observability. Metrics will be lost on every server restart. For
              persistent metrics, switch the observability storage to ClickHouse, DuckDB, Postgres v-next, or Spanner.
            </Notice.Message>
          </Notice>
        )}

        <MetricsCards />
      </div>
    </MetricsPageLayout>
  );
}

function MetricsCards() {
  const { openTraces, openLogs } = useMetricsDrilldownNavigation();
  const agent = EntityType.AGENT;
  // While the capabilities load, or when they fail, the page keeps the cards from before trace and span aggregates.
  const { data: capabilities } = useObservabilityCapabilities();

  const agentRuns = (
    <AgentRuns
      onTimeRangeClick={range => openTraces({ rootEntityType: agent, window: range })}
      onViewErrors={() => openLogs({ rootEntityType: agent, status: 'error' })}
      onFailureTimeRangeClick={range => openTraces({ rootEntityType: agent, status: 'error', window: range })}
    />
  );
  const latency = (
    <Latency
      onViewTraces={rootEntityType => openTraces({ rootEntityType })}
      onTimeRangeClick={range => openTraces({ window: range })}
    />
  );
  // Older servers (no trace and span aggregates): the cards before the unified layout.
  const usage = (
    <Usage
      onViewTraces={() => openTraces()}
      onAgentClick={entityName => openTraces({ rootEntityType: agent, entityName })}
      onModelClick={model => openTraces({ model })}
      onThreadClick={threadId => openTraces({ threadId })}
    />
  );

  const tokenUsage = (
    <TokenUsage onViewTraces={() => openTraces()} onTimeRangeClick={range => openTraces({ window: range })} />
  );

  // The breakdown first, then four charts in two rows: who did what on top, usage and health below.
  if (capabilities && metricsLayout(capabilities) === 'unified') {
    return (
      <div className="grid content-start gap-4 pb-6">
        <Breakdown capabilities={capabilities} onRowClick={openTraces} />
        <MetricsGrid columns={2}>
          <MetricsGrid.Item>{tokenUsage}</MetricsGrid.Item>
          <MetricsGrid.Item>{agentRuns}</MetricsGrid.Item>
          <MetricsGrid.Item>{latency}</MetricsGrid.Item>
          <MetricsGrid.Item>
            <DistinctIds capabilities={capabilities} onTimeRangeClick={openTraces} />
          </MetricsGrid.Item>
        </MetricsGrid>
      </div>
    );
  }

  return (
    <div className="grid content-start gap-4 pb-6">
      {tokenUsage}
      <MetricsGrid columns={2}>
        <MetricsGrid.Item>{agentRuns}</MetricsGrid.Item>
        <MetricsGrid.Item>{latency}</MetricsGrid.Item>
      </MetricsGrid>
      <MetricsGrid columns={2}>
        <MetricsGrid.Item>
          <TraceVolume
            onViewTraces={rootEntityType => openTraces({ rootEntityType })}
            onViewErrors={rootEntityType => openLogs({ rootEntityType, status: 'error' })}
            onEntityClick={(rootEntityType, entityName) => openTraces({ rootEntityType, entityName })}
          />
        </MetricsGrid.Item>
        <MetricsGrid.Item>{usage}</MetricsGrid.Item>
      </MetricsGrid>
      <Scores />
    </div>
  );
}

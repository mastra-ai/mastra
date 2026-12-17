import type { GetObservabilityCapabilitiesResponse } from '@mastra/client-js';
import type { TraceQueryTrace } from '@mastra/core/storage';
import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { TRACE_COLUMN_CATALOGS } from '../../trace-list-columns';
import type { TraceColumnPreferences } from '../../trace-list-columns';
import type { FeedbackOptions } from '../feedback-options';
import { DEFAULT_TRACES_FILTERS } from './traces-explorer-actions';
import type { TracesExplorerState, TracesFilters, TracesSelection, TracesSort } from './traces-explorer-actions';
import { TracesColumnsProvider } from './traces-explorer-columns-provider';
import { TracesConfigProvider } from './traces-explorer-config-provider';
import { NO_TRACES_DISCOVERY } from './traces-explorer-data';
import type { TracesExplorerDiscovery } from './traces-explorer-data';
import { TracesFiltersProvider } from './traces-explorer-filters-provider';
import { TracesListProvider } from './traces-explorer-list-provider';
import { TracesSelectionProvider } from './traces-explorer-selection-provider';
import { resolveTracesSupport } from './traces-explorer-support';
import type {
  TracesExplorerFeatures,
  TracesExplorerScope,
  TracesMetricsSupport,
  TracesRootSource,
} from './traces-explorer-support';
import { useStableHandler } from './use-stable-handler';
import { useTracesStateUpdates } from './use-traces-state-updates';

export type TracesExplorerRootProps = {
  selection: TracesSelection;
  filters: TracesFilters;
  /** Receives the full next state once per user action, so a filter edit and the selection it clears land together. */
  onChange: (next: TracesExplorerState) => void;
  sort: TracesSort;
  onSortChange: (next: TracesSort) => void;
  /** The visible columns. The host owns them (and their persistence, e.g. `useTraceColumnPreferences`). */
  columns: TraceColumnPreferences;
  /** Receives the whole next column selection on every change. */
  onColumnsChange: (next: TraceColumnPreferences) => void;
  /**
   * What the store supports. The explorer never fetches: the host loads them (Studio:
   * `useObservabilityCapabilities`) and renders `TracesPageSkeleton` until they arrive.
   */
  capabilities: GetObservabilityCapabilitiesResponse;
  /**
   * The listed traces, loaded by the host for these filters and this sort (`useTracesListSource` from
   * `@mastra/react/hooks/traces` with `useTracesListRequest(…)`; pass its `data`). `undefined` until its first
   * page arrives: the host then fills the list's place with `TracesExplorer.ListSkeleton`, and the body holds
   * back its empty state.
   */
  traces?: TraceQueryTrace[];
  /**
   * The metadata fields observed in the window, for the filter bar and the columns menu
   * (`useTraceMetadataFilterFields` from `@mastra/react/hooks/traces` with `useTracesDiscoveryRequest(…)`).
   * Ignored when the store can't discover fields.
   */
  discovery?: TracesExplorerDiscovery;
  /** Pins the explorer to one entity: its fields stay in the filters but never surface as chips. */
  scope?: TracesExplorerScope;
  /** Resolved by the host, which may know better than the storage capabilities (e.g. hosted deployments). */
  metricsSupport: TracesMetricsSupport;
  /** Host switches combined with the server capabilities; a feature runs only when both allow it. */
  features?: TracesExplorerFeatures;
  /** Host-selected root projection. Hosts should offer aggregated roots only when the server advertises support. */
  rootSource?: TracesRootSource;
  /**
   * Write context and action support for feedback in trace, span and thread panels. The panel hands it to
   * its feedback and thread views (`renderFeedback`, `renderSpanFeedback`, `renderThread`).
   */
  feedbackOptions?: FeedbackOptions;
  /** The host's default filters. Filters matching them don't count as applied (e.g. in empty states). */
  initialFilters?: TracesFilters;
  children: ReactNode;
};

const SCOPED_FIELD_IDS: ReadonlySet<string> = new Set(['rootEntityType', 'entityId']);
const NO_FIELD_IDS: ReadonlySet<string> = new Set();

/**
 * The explorer's state, from the host: what it can do (config), its filters, its selection, its columns and
 * its listed traces, each in its own provider. Every change goes back to the host whole, through `onChange`,
 * `onSortChange` and `onColumnsChange`.
 */
export function TracesExplorerRoot({
  selection,
  filters,
  onChange,
  sort,
  onSortChange,
  columns,
  onColumnsChange,
  capabilities,
  traces,
  discovery = NO_TRACES_DISCOVERY,
  scope,
  metricsSupport,
  features,
  rootSource,
  feedbackOptions,
  initialFilters = DEFAULT_TRACES_FILTERS,
  children,
}: TracesExplorerRootProps) {
  // Keyed on the switches, so a host handing a fresh features object each render keeps the same support.
  const { traceQuery, feedback, spanQuery, threadQuery } = features ?? {};
  const support = useMemo(
    () => resolveTracesSupport(capabilities, { traceQuery, feedback, spanQuery, threadQuery }),
    [capabilities, traceQuery, feedback, spanQuery, threadQuery],
  );
  const scopedFieldIds = scope ? SCOPED_FIELD_IDS : NO_FIELD_IDS;
  const updates = useTracesStateUpdates(selection, filters, onChange);
  const setSort = useStableHandler(onSortChange);
  const setColumns = useStableHandler(onColumnsChange);

  return (
    <TracesConfigProvider
      support={support}
      scope={scope}
      scopedFieldIds={scopedFieldIds}
      rootSource={rootSource}
      feedbackOptions={feedbackOptions}
      metricsSupport={metricsSupport}
      discovery={support.withDiscovery ? discovery : NO_TRACES_DISCOVERY}
    >
      <TracesFiltersProvider
        filters={filters}
        support={support}
        scopedFieldIds={scopedFieldIds}
        initialFilters={initialFilters}
        updates={updates}
      >
        <TracesSelectionProvider selection={selection} updates={updates}>
          <TracesColumnsProvider
            preferences={columns}
            setPreferences={setColumns}
            defaults={TRACE_COLUMN_CATALOGS.traces.defaults}
          >
            <TracesListProvider traces={traces} sort={sort} onSortChange={setSort}>
              {children}
            </TracesListProvider>
          </TracesColumnsProvider>
        </TracesSelectionProvider>
      </TracesFiltersProvider>
    </TracesConfigProvider>
  );
}

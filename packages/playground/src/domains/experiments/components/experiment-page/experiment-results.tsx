import type { DatasetExperiment, DatasetExperimentResult } from '@mastra/client-js';
import { LoadingMore } from '@mastra/playground-ui/components/LoadingMore';
import {
  ExperimentResultsList,
  costColumn,
  durationColumn,
  inputColumn,
  itemIdColumn,
  outputAndErrorColumns,
  scorerColumns,
  tokensColumn,
  useExperimentItemPanel,
} from '@mastra/playground-ui/domains/experiments';
import type { ExperimentResultsListColumn } from '@mastra/playground-ui/domains/experiments';
import type { useDatasetExperimentResults } from '@mastra/react/hooks/datasets';
import { useScoresByExperimentId } from '@mastra/react/hooks/datasets';
import { useExperimentsItemUsage } from '@mastra/react/hooks/experiments';
import { useObservabilityStorageCapabilities } from '@/domains/configuration/hooks/use-observability-storage-capabilities';
import type { useExperimentResultsSelection } from '@/domains/experiments/hooks/use-experiment-results-selection';

/** The Cost and Tokens columns: skeleton cells until the run's usage record arrives, then each result's usage. */
function useUsageColumns(experiment: DatasetExperiment, supportsMetrics: boolean): ExperimentResultsListColumn[] {
  const usage = useExperimentsItemUsage({
    experiments: [{ id: experiment.id, status: experiment.status }],
    supportsMetrics,
  });
  if (!supportsMetrics) return [];
  const runUsage = usage.data[experiment.id];
  // The query only starts once metrics are known to be served, so no record (and no error) means still loading.
  if (!runUsage && !usage.error) {
    return [
      costColumn(() => <ExperimentResultsList.UsageCellSkeleton />),
      tokensColumn(() => <ExperimentResultsList.UsageCellSkeleton />),
    ];
  }
  const usageOf = (traceId: string | null | undefined) => (traceId ? runUsage?.traces[traceId] : undefined);
  return [
    costColumn(result => <ExperimentResultsList.CostCell resultId={result.id} usage={usageOf(result.traceId)} />),
    tokensColumn(result => <ExperimentResultsList.TokensCell resultId={result.id} usage={usageOf(result.traceId)} />),
  ];
}

export interface ExperimentResultsProps {
  experiment: DatasetExperiment;
  results: ReturnType<typeof useDatasetExperimentResults<DatasetExperimentResult[]>>;
  selection: ReturnType<typeof useExperimentResultsSelection>;
}

/** The run's results with their usage and scores. Clicking a row opens its item, or closes it when it is open. */
export function ExperimentResults({ experiment, results, selection }: ExperimentResultsProps) {
  const { supportsMetrics } = useObservabilityStorageCapabilities();
  const { data: scoresByItemId } = useScoresByExperimentId({
    experimentId: experiment.id,
    experimentStatus: experiment.status,
  });
  const usageColumns = useUsageColumns(experiment, supportsMetrics);
  const { currentItemId, openItem, close } = useExperimentItemPanel();

  if (results.isPending) {
    return (
      <ExperimentResultsList.Skeleton
        columns={[itemIdColumn(), inputColumn(), ...usageColumns, durationColumn()]}
        selectable
      />
    );
  }
  // Only a failed first page: a later page that fails keeps the rows already loaded.
  if (results.error && !results.data) return <ExperimentResultsList.Error onRetry={() => void results.refetch()} />;
  if (!results.data) return null;

  const loaded = results.data;

  const columns = [
    itemIdColumn(),
    inputColumn(),
    ...outputAndErrorColumns(loaded),
    ...usageColumns,
    durationColumn(),
    ...scorerColumns(scoresByItemId ?? {}),
  ];
  const featuredResultId = currentItemId ? loaded.find(result => result.itemId === currentItemId)?.id : undefined;

  return (
    <div className="h-full min-h-0 min-w-0 overflow-y-auto">
      <ExperimentResultsList
        results={loaded}
        columns={columns}
        selection={{
          selectedIds: selection.selectedIds,
          onToggle: selection.toggleSelect,
          onToggleAll: selection.toggleSelectAll,
        }}
      >
        <ExperimentResultsList.Header />
        {loaded.length === 0 ? (
          <ExperimentResultsList.Empty />
        ) : (
          <ExperimentResultsList.Rows
            featuredResultId={featuredResultId}
            onResultClick={result => (result.itemId === currentItemId ? close() : openItem(result.itemId))}
          />
        )}
        <LoadingMore loading={results.isFetchingNextPage} label="Loading more results" />
        {results.hasNextPage && !results.isFetchingNextPage && (
          <ExperimentResultsList.NextPage setEndOfListElement={results.setEndOfListElement} />
        )}
      </ExperimentResultsList>
    </div>
  );
}

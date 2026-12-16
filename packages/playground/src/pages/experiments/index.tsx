import type { DatasetExperiment, DatasetRecord } from '@mastra/client-js';
import { Button } from '@mastra/playground-ui/components/Button';
import { LoadingMore } from '@mastra/playground-ui/components/LoadingMore';
import {
  ExperimentsList,
  ExperimentsPageError,
  ExperimentsPageLayout,
  ExperimentsToolbar,
  filterExperiments,
  getExperimentDatasetOptions,
  newestFirst,
  NoExperimentsInfo,
} from '@mastra/playground-ui/domains/experiments';
import type { ExperimentsFilters, ExperimentsSortKey } from '@mastra/playground-ui/domains/experiments';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import type { ListSort } from '@mastra/playground-ui/sort/sort-by';
import { useUrlSort } from '@mastra/playground-ui/sort/use-url-sort';
import { useDatasetMutations, useAllDatasets } from '@mastra/react/hooks/datasets';
import { useInfiniteExperiments } from '@mastra/react/hooks/experiments';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
import { useObservabilityStorageCapabilities } from '@/domains/configuration/hooks/use-observability-storage-capabilities';
import { ExperimentTriggerDialog } from '@/domains/datasets/components/experiment-trigger/experiment-trigger-dialog';
import { ExperimentReviewCell } from '@/domains/experiments/components/experiments-list/experiment-review-cell';
import { ExperimentUsageCells } from '@/domains/experiments/components/experiments-list/experiment-usage-cells';
import { useExperimentDatasetNames } from '@/domains/experiments/hooks/use-experiment-dataset-names';
import {
  compareDisabledReason,
  comparePath,
  useExperimentsComparisonSelection,
} from '@/domains/experiments/hooks/use-experiments-comparison-selection';
import { useExperimentsFilters } from '@/domains/experiments/hooks/use-experiments-filters';
import { useTargetRegistries } from '@/domains/experiments/hooks/use-target-registries';
import { navCrumb } from '@/domains/navigation/crumbs';
import { useTargetFilterFields } from '@/domains/shared/hooks/use-target-filter-fields';

const crumbs = [navCrumb('/experiments')];
const EXPERIMENTS_SORT_KEYS = ['createdAt', 'status'] as const;

const toOrderBy = (sort: ListSort<ExperimentsSortKey> | undefined) =>
  sort && { field: sort.key, direction: sort.direction === 'asc' ? ('ASC' as const) : ('DESC' as const) };

type InfiniteExperiments = ReturnType<typeof useInfiniteExperiments>;

interface ExperimentsListBodyProps {
  experiments: DatasetExperiment[];
  datasetNames: ReadonlyMap<string, string>;
  filters: ExperimentsFilters;
  sort?: ListSort<ExperimentsSortKey>;
  onSortChange: (direction: 'asc' | 'desc', key: ExperimentsSortKey) => void;
  selection: ReturnType<typeof useExperimentsComparisonSelection>;
  paging: Pick<InfiniteExperiments, 'hasNextPage' | 'isFetchingNextPage' | 'setEndOfListElement'>;
}

/** The loaded experiments, narrowed by the filters, with the cells each row loads on its own. */
function ExperimentsListBody({
  experiments,
  datasetNames,
  filters,
  sort,
  onSortChange,
  selection,
  paging,
}: ExperimentsListBodyProps) {
  const { supportsMetrics } = useObservabilityStorageCapabilities();
  const targetRegistries = useTargetRegistries();
  const { deleteExperiment } = useDatasetMutations();
  // A server-side sort keeps the server order; otherwise the newest experiments come first.
  const ordered = sort ? experiments : newestFirst(experiments);
  const shown = filterExperiments(ordered, filters, datasetNames);

  return (
    <ExperimentsList
      experiments={shown}
      showUsage={supportsMetrics}
      sort={sort}
      onSortChange={onSortChange}
      selection={{
        selectedExperimentIds: selection.selected.map(experiment => experiment.id),
        onToggleSelection: selection.toggle,
        onToggleAll: selection.toggleAll,
        comparableDatasetId: selection.selected[0]?.datasetId ?? undefined,
      }}
    >
      <ExperimentsList.Header />
      <ExperimentsList.Rows
        datasetNames={datasetNames}
        targetRegistries={targetRegistries}
        usage={experiment => <ExperimentUsageCells experiment={experiment} experiments={experiments} />}
        review={experiment => <ExperimentReviewCell experiment={experiment} />}
        onDeleteExperiment={async experimentId => {
          await deleteExperiment.mutateAsync(experimentId);
        }}
      />
      {shown.length === 0 && !paging.hasNextPage && <ExperimentsList.NoMatch />}
      <LoadingMore loading={paging.isFetchingNextPage} label="Loading more experiments" />
      {paging.hasNextPage && !paging.isFetchingNextPage && (
        <ExperimentsList.NextPage setEndOfListElement={paging.setEndOfListElement} />
      )}
    </ExperimentsList>
  );
}

interface ExperimentsPageToolbarProps {
  filters: ExperimentsFilters;
  onFiltersChange: (next: ExperimentsFilters) => void;
  datasets: DatasetRecord[];
  datasetNames: ReadonlyMap<string, string>;
  selection: ReturnType<typeof useExperimentsComparisonSelection>;
}

/** The filters, and the picks to compare or delete. */
function ExperimentsPageToolbar({
  filters,
  onFiltersChange,
  datasets,
  datasetNames,
  selection,
}: ExperimentsPageToolbarProps) {
  const navigate = useNavigate();
  const targetFields = useTargetFilterFields(filters.targetType);
  const { deleteExperiment } = useDatasetMutations();
  const comparableDatasetId = selection.selected[0]?.datasetId ?? undefined;
  const path = comparePath(selection.selected);

  return (
    <ExperimentsToolbar
      {...filters}
      datasetOptions={getExperimentDatasetOptions(datasets)}
      targetFields={targetFields}
      onFiltersChange={onFiltersChange}
      selection={{
        selectedIds: selection.selected.map(experiment => experiment.id),
        onClearSelection: selection.clear,
        onCompare: () => {
          if (path) void navigate(path);
        },
        compareDisabledReason: compareDisabledReason(selection.selected),
        onDeleteExperiment: async experimentId => {
          await deleteExperiment.mutateAsync(experimentId);
        },
      }}
      comparableDataset={
        comparableDatasetId
          ? { id: comparableDatasetId, name: datasetNames.get(comparableDatasetId) ?? comparableDatasetId }
          : undefined
      }
    />
  );
}

/** The experiments page: it loads the experiments and the datasets, and picks what the layout shows for each state. */
function ExperimentsPageContent({ onRunExperiment }: { onRunExperiment: () => void }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { sort, onSortChange } = useUrlSort({ searchParams, setSearchParams, allowedKeys: EXPERIMENTS_SORT_KEYS });
  const { filters, onFiltersChange } = useExperimentsFilters();
  const experiments = useInfiniteExperiments({
    datasetId: filters.datasetFilter === 'all' ? undefined : filters.datasetFilter,
    target: { targetType: filters.targetType, targetId: filters.targetId },
    orderBy: toOrderBy(sort),
  });
  const datasets = useAllDatasets();
  const { supportsMetrics } = useObservabilityStorageCapabilities();
  const loadedExperiments = experiments.data ?? [];
  const loadedDatasets = datasets.data ?? [];
  const datasetNames = useExperimentDatasetNames(loadedDatasets, loadedExperiments);
  const selection = useExperimentsComparisonSelection(loadedExperiments);

  const breadcrumbs = <PageBreadcrumbs crumbs={crumbs} />;
  const runButton = (
    <Button variant="primary" size="sm" icon={<IconPlusMedium />} onClick={onRunExperiment}>
      New experiment
    </Button>
  );
  const toolbar = (
    <ExperimentsPageToolbar
      filters={filters}
      onFiltersChange={onFiltersChange}
      datasets={loadedDatasets}
      datasetNames={datasetNames}
      selection={selection}
    />
  );

  if (experiments.isPending || datasets.isPending) {
    return (
      <ExperimentsPageLayout breadcrumbs={breadcrumbs} headerActions={runButton} toolbar={toolbar}>
        <ExperimentsList.Skeleton showUsage={supportsMetrics} />
      </ExperimentsPageLayout>
    );
  }
  if (experiments.error && !experiments.data) {
    return (
      <ExperimentsPageLayout breadcrumbs={breadcrumbs}>
        <ExperimentsPageError error={experiments.error} sessionExpired={<StudioSessionExpired variant="fill" />} />
      </ExperimentsPageLayout>
    );
  }
  if (datasets.error && !datasets.data) {
    return (
      <ExperimentsPageLayout breadcrumbs={breadcrumbs}>
        <ExperimentsPageError
          error={datasets.error}
          resource="datasets"
          sessionExpired={<StudioSessionExpired variant="fill" />}
        />
      </ExperimentsPageLayout>
    );
  }
  if (!experiments.data) return null;
  // With a dataset or target filter active, keep the toolbar so the user can remove it.
  if (experiments.data.length === 0 && filters.datasetFilter === 'all' && !filters.targetType) {
    return (
      <ExperimentsPageLayout breadcrumbs={breadcrumbs}>
        <NoExperimentsInfo onRunExperiment={onRunExperiment} />
      </ExperimentsPageLayout>
    );
  }

  return (
    <ExperimentsPageLayout breadcrumbs={breadcrumbs} headerActions={runButton} toolbar={toolbar}>
      <ExperimentsListBody
        experiments={experiments.data}
        datasetNames={datasetNames}
        filters={filters}
        sort={sort}
        onSortChange={onSortChange}
        selection={selection}
        paging={experiments}
      />
    </ExperimentsPageLayout>
  );
}

export default function Experiments() {
  const [runDialogOpen, setRunDialogOpen] = useState(false);
  const navigate = useNavigate();

  return (
    <>
      <ExperimentsPageContent onRunExperiment={() => setRunDialogOpen(true)} />
      <ExperimentTriggerDialog
        open={runDialogOpen}
        onOpenChange={setRunDialogOpen}
        onSuccess={experimentId => void navigate(`/experiments/${experimentId}`)}
      />
    </>
  );
}

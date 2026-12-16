import { CreateButton } from '@mastra/playground-ui/components/Button';
import { LoadingMore } from '@mastra/playground-ui/components/LoadingMore';
import {
  CreateDatasetDialog,
  DatasetsList,
  DatasetsPageError,
  DatasetsPageLayout,
  DatasetsToolbar,
  filterByExperiments,
  filterDatasets,
  getDatasetTagOptions,
  NoDatasetsInfo,
} from '@mastra/playground-ui/domains/datasets';
import type { ListSort } from '@mastra/playground-ui/sort/sort-by';
import { useUrlSort } from '@mastra/playground-ui/sort/use-url-sort';
import { useAllExperiments, useDatasetMutations, useInfiniteDatasets } from '@mastra/react/hooks/datasets';
import type { DatasetsOrderBy } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';
import { DatasetExperimentsCell } from '@/domains/datasets/components/datasets-list/dataset-experiments-cell';
import { useDatasetsFilters } from '@/domains/datasets/hooks/use-datasets-filters';
import { navCrumb } from '@/domains/navigation/crumbs';
import { useTargetFilterFields } from '@/domains/shared/hooks/use-target-filter-fields';

const crumbs = [navCrumb('/datasets')];

const DATASETS_SORT_KEYS = ['name', 'updatedAt'] as const;

const toOrderBy = (sort: ListSort<(typeof DATASETS_SORT_KEYS)[number]> | undefined): DatasetsOrderBy | undefined =>
  sort && { field: sort.key, direction: sort.direction === 'asc' ? 'ASC' : 'DESC' };

/** The datasets page: it loads the datasets and the experiments, and picks what the layout shows for each state. */
function DatasetsPageContent({ onCreateClick }: { onCreateClick: () => void }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { sort, onSortChange } = useUrlSort({ searchParams, setSearchParams, allowedKeys: DATASETS_SORT_KEYS });
  const { filters, onFiltersChange } = useDatasetsFilters();
  const datasets = useInfiniteDatasets({
    filter: { targetType: filters.targetType, targetId: filters.targetId },
    orderBy: toOrderBy(sort),
  });
  const experiments = useAllExperiments();
  const targetFields = useTargetFilterFields(filters.targetType);

  const breadcrumbs = <PageBreadcrumbs crumbs={crumbs} />;
  const createButton = (
    <CreateButton onClick={onCreateClick} tooltip="Create a dataset" variant="ghost" size="sm">
      New dataset
    </CreateButton>
  );
  const toolbar = (
    <DatasetsToolbar
      filters={filters}
      onFiltersChange={onFiltersChange}
      tagOptions={getDatasetTagOptions(datasets.data ?? [])}
      targetFields={targetFields}
    />
  );
  // The experiments only gate the page when a filter counts them; otherwise each row waits for its own summary.
  // The filter waits for every page of experiments: on a part of them, a dataset whose experiments are on a
  // later page would show as "Without experiments".
  const filtersOnExperiments = filters.experimentFilter !== 'all';
  const experimentsComplete = experiments.data !== undefined && !experiments.hasNextPage;
  const pagingExperiments = filtersOnExperiments && !experimentsComplete && !experiments.error;

  if (datasets.isPending || pagingExperiments) {
    return (
      <DatasetsPageLayout breadcrumbs={breadcrumbs} headerActions={createButton} toolbar={toolbar}>
        <DatasetsList.Skeleton />
      </DatasetsPageLayout>
    );
  }
  if (datasets.error && !datasets.data) {
    return (
      <DatasetsPageLayout breadcrumbs={breadcrumbs}>
        <DatasetsPageError
          error={datasets.error}
          sessionExpired={<StudioSessionExpired variant="fill" />}
          onRetry={() => void datasets.refetch()}
        />
      </DatasetsPageLayout>
    );
  }
  if (filtersOnExperiments && experiments.error && !experimentsComplete) {
    // Keep the filters: without the experiment filter, the datasets show without experiment data.
    return (
      <DatasetsPageLayout breadcrumbs={breadcrumbs} headerActions={createButton} toolbar={toolbar}>
        <DatasetsPageError
          error={experiments.error}
          sessionExpired={<StudioSessionExpired variant="fill" />}
          onRetry={() => void experiments.refetch()}
        />
      </DatasetsPageLayout>
    );
  }
  if (!datasets.data) return null;
  // With a target filter active, keep the toolbar so the user can remove it.
  if (datasets.data.length === 0 && !filters.targetType) {
    return (
      <DatasetsPageLayout breadcrumbs={breadcrumbs}>
        <NoDatasetsInfo onCreateClick={onCreateClick} />
      </DatasetsPageLayout>
    );
  }

  const matching = filterDatasets(datasets.data, filters);
  const shown = experiments.data ? filterByExperiments(matching, filters.experimentFilter, experiments.data) : matching;

  return (
    <DatasetsPageLayout breadcrumbs={breadcrumbs} headerActions={createButton} toolbar={toolbar}>
      <DatasetsList datasets={shown} sort={sort} onSortChange={onSortChange}>
        <DatasetsList.Header />
        <DatasetsList.Rows summary={dataset => <DatasetExperimentsCell dataset={dataset} />} />
        {shown.length === 0 && !datasets.hasNextPage && <DatasetsList.NoMatch />}
        <LoadingMore loading={datasets.isFetchingNextPage} label="Loading more datasets" />
        {datasets.hasNextPage && !datasets.isFetchingNextPage && (
          <DatasetsList.NextPage setEndOfListElement={datasets.setEndOfListElement} />
        )}
      </DatasetsList>
    </DatasetsPageLayout>
  );
}

export default function Datasets() {
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const { createDataset } = useDatasetMutations();

  return (
    <>
      <DatasetsPageContent onCreateClick={() => setIsCreateOpen(true)} />
      <CreateDatasetDialog
        open={isCreateOpen}
        onOpenChange={setIsCreateOpen}
        onCreate={name => createDataset.mutateAsync({ name })}
      />
    </>
  );
}

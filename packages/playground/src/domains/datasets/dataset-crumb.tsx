import { CrumbSkeleton, crumbSwitcherTriggerProps } from '@mastra/playground-ui/components/Breadcrumb';
import {
  DatasetCombobox,
  DatasetComboboxError,
  DatasetComboboxSkeleton,
  DatasetVersions,
  DatasetVersionsError,
  DatasetVersionsSkeleton,
  useAllDatasetVersions,
  useDatasetItemsUrlState,
} from '@mastra/playground-ui/domains/datasets';
import { useDataset, useDatasets } from '@mastra/react/hooks/datasets';
import { useParams, useSearchParams } from 'react-router';

export function DatasetCrumb() {
  const { datasetId } = useParams<{ datasetId: string }>();
  // Fetch the dataset itself: the paginated list may not contain it.
  const { data: dataset, isLoading } = useDataset({
    datasetId: datasetId ?? '',
    queryOptions: { enabled: Boolean(datasetId) },
  });

  if (!datasetId) return null;
  if (isLoading) return <CrumbSkeleton />;

  return dataset?.name ?? datasetId;
}

/** Switches to another dataset. It lists the datasets and picks the switcher's state. */
export function DatasetSwitcher() {
  const { datasetId } = useParams<{ datasetId: string }>();
  const { data, isLoading, error } = useDatasets();
  const trigger = { ...crumbSwitcherTriggerProps, 'aria-label': 'Switch dataset' };

  if (!datasetId) return null;
  if (isLoading) return <DatasetComboboxSkeleton {...trigger} />;
  if (error || !data) return <DatasetComboboxError {...trigger} />;
  return <DatasetCombobox {...trigger} datasets={data.datasets} value={datasetId} />;
}

export function DatasetVersionCrumb() {
  const { datasetId } = useParams<{ datasetId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { activeVersion } = useDatasetItemsUrlState(searchParams, setSearchParams);
  const { data: dataset, isLoading } = useDataset({
    datasetId: datasetId ?? '',
    queryOptions: { enabled: Boolean(datasetId) },
  });

  if (isLoading) return <CrumbSkeleton />;
  if (!dataset) return null;

  const latestVersion = dataset.version;
  return activeVersion == null || activeVersion === latestVersion ? `Latest (v${latestVersion})` : `v${activeVersion}`;
}

function LoadedDatasetVersionSwitcher({ datasetId }: { datasetId: string }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { activeVersion, handleVersionChange } = useDatasetItemsUrlState(searchParams, setSearchParams);
  const { data: dataset } = useDataset({ datasetId });
  const versions = useAllDatasetVersions({ datasetId });
  const trigger = { ...crumbSwitcherTriggerProps, 'aria-label': 'Switch dataset version' };

  if (versions.isLoading) return <DatasetVersionsSkeleton {...trigger} />;
  if (versions.error) return <DatasetVersionsError {...trigger} />;
  if (!versions.data) return null;
  return (
    <DatasetVersions
      {...trigger}
      versions={versions.data}
      // The URL state keeps `null` for "latest".
      value={activeVersion ?? undefined}
      onValueChange={version => handleVersionChange(version ?? null)}
      currentVersion={dataset?.version}
      datasetCreatedAt={dataset?.createdAt}
    />
  );
}

/** Switches to another version of the dataset. It loads the versions and picks the switcher's state. */
export function DatasetVersionSwitcher() {
  const { datasetId } = useParams<{ datasetId: string }>();
  if (!datasetId) return null;
  return <LoadedDatasetVersionSwitcher datasetId={datasetId} />;
}

import {
  DatasetCompareVersionToolbar,
  DatasetCompareVersionToolbarError,
  DatasetCompareVersionToolbarSkeleton,
  DatasetCompareVersionsList,
  DatasetCompareVersionsListSkeleton,
  DatasetVersionsPageLayout,
} from '@mastra/playground-ui/domains/datasets';
import { useAllDatasetVersions, useDataset, useDatasetItems } from '@mastra/react/hooks/datasets';
import { useParams, useSearchParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import { datasetCrumb, navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/datasets'), datasetCrumb, { id: 'dataset-versions', label: 'Versions' }];

/** The version numbers of `?ids=a,b`, ignoring anything that isn't a version. */
const parseVersionIds = (value: string | null) =>
  value
    ?.split(',')
    .map(Number)
    .filter(n => !isNaN(n) && n > 0) ?? [];

/** The header: it loads the dataset to name it. */
function VersionsHeader({ datasetId, versionCount }: { datasetId: string; versionCount: number }) {
  const { data: dataset, isPending } = useDataset({ datasetId });
  const datasetHref = `/datasets/${datasetId}`;
  if (isPending) return <DatasetVersionsPageLayout.HeaderSkeleton datasetHref={datasetHref} />;
  return (
    <DatasetVersionsPageLayout.Header
      datasetName={dataset?.name || datasetId.slice(0, 8)}
      versionCount={versionCount}
      datasetHref={datasetHref}
    />
  );
}

/** The version pickers: they load the dataset's versions. */
function VersionsToolbar({ datasetId, versionA, versionB }: { datasetId: string; versionA: number; versionB: number }) {
  const [, setSearchParams] = useSearchParams();
  const { data: versions, isPending, error, refetch } = useAllDatasetVersions({ datasetId });
  if (isPending) return <DatasetCompareVersionToolbarSkeleton />;
  // A later page that fails keeps the versions loaded before it.
  if (error && !versions) return <DatasetCompareVersionToolbarError onRetry={() => void refetch()} />;
  if (!versions) return null;
  return (
    <DatasetCompareVersionToolbar
      versions={versions}
      versionA={String(versionA)}
      versionB={String(versionB)}
      onVersionChange={(nextA, nextB) =>
        setSearchParams(
          prev => {
            const params = new URLSearchParams(prev);
            params.set('ids', `${nextA},${nextB}`);
            return params;
          },
          { replace: true },
        )
      }
    />
  );
}

/** The compared items: it loads both versions' items and picks the list's state. */
function VersionsList({ datasetId, versionA, versionB }: { datasetId: string; versionA: number; versionB: number }) {
  const itemsA = useDatasetItems({ datasetId, version: versionA });
  const itemsB = useDatasetItems({ datasetId, version: versionB });

  if (itemsA.isPending || itemsB.isPending) return <DatasetCompareVersionsListSkeleton />;
  // Only a failed first page: once loaded, the items stay through a failed refetch.
  if (itemsA.isLoadingError || itemsB.isLoadingError) {
    const retry = () => {
      if (itemsA.isLoadingError) void itemsA.refetch();
      if (itemsB.isLoadingError) void itemsB.refetch();
    };
    return (
      <StudioLoadErrorState
        title="Failed to load items"
        error={itemsA.isLoadingError ? itemsA.error : itemsB.error}
        resource="datasets"
        art="datasets"
        onRetry={retry}
        retrying={itemsA.isRefetching || itemsB.isRefetching}
      />
    );
  }
  return (
    <DatasetCompareVersionsList versionA={versionA} versionB={versionB} itemsA={itemsA.data} itemsB={itemsB.data} />
  );
}

function DatasetVersionsRoute({ datasetId }: { datasetId: string }) {
  const [searchParams] = useSearchParams();
  const breadcrumbs = <PageBreadcrumbs crumbs={crumbs} />;
  const versionNumbers = parseVersionIds(searchParams.get('ids'));
  const [versionA, versionB] = versionNumbers;

  if (versionA === undefined || versionB === undefined) {
    return (
      <DatasetVersionsPageLayout breadcrumbs={breadcrumbs}>
        <DatasetVersionsPageLayout.PickTwo />
      </DatasetVersionsPageLayout>
    );
  }
  return (
    <DatasetVersionsPageLayout
      breadcrumbs={breadcrumbs}
      header={<VersionsHeader datasetId={datasetId} versionCount={versionNumbers.length} />}
      toolbar={<VersionsToolbar datasetId={datasetId} versionA={versionA} versionB={versionB} />}
    >
      <VersionsList datasetId={datasetId} versionA={versionA} versionB={versionB} />
    </DatasetVersionsPageLayout>
  );
}

function DatasetCompareVersionsPage() {
  const { datasetId } = useParams<{ datasetId: string }>();
  if (!datasetId) return null;
  return <DatasetVersionsRoute datasetId={datasetId} />;
}

export { DatasetCompareVersionsPage };
export default DatasetCompareVersionsPage;

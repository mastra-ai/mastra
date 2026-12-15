import {
  DatasetItemDetails,
  DatasetItemVersionsPageLayout,
  itemVersionAsItem,
} from '@mastra/playground-ui/domains/datasets';
import type { DatasetItemDetailsProps } from '@mastra/playground-ui/domains/datasets';
import type { DatasetItemVersion } from '@mastra/react/hooks/datasets';
import { useDataset, useDatasetItemVersion, useDatasetItemVersions } from '@mastra/react/hooks/datasets';
import type { ReactNode } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { StudioLoadErrorState } from '@/domains/auth/components/studio-load-error-state';
import type { CrumbDef } from '@/domains/navigation/crumbs';
import { datasetCrumb, navCrumb } from '@/domains/navigation/crumbs';

type VersionParam = 'version' | 'compare' | 'view';

function parseVersionParam(value: string | null): number | undefined {
  const n = Number(value);
  return value != null && Number.isFinite(n) && n > 0 ? n : undefined;
}

const truncateId = (id: string) => (id.length > 8 ? `${id.slice(0, 8)}...` : id);

/** The whole view lives in the URL so a link reproduces it: `?version=3` left, `?compare=2` right, `?view=diff`. */
function useItemVersionsUrlState() {
  const [searchParams, setSearchParams] = useSearchParams();
  const setParam = (key: VersionParam, value: string | number | undefined) =>
    setSearchParams(
      prev => {
        const params = new URLSearchParams(prev);
        if (value === undefined) params.delete(key);
        else params.set(key, String(value));
        return params;
      },
      { replace: true },
    );
  return {
    selectedVersion: parseVersionParam(searchParams.get('version')),
    compareVersion: parseVersionParam(searchParams.get('compare')),
    isDiffView: searchParams.get('view') === 'diff',
    setParam,
  };
}

interface ColumnsProps {
  datasetId: string;
  breadcrumbs: ReactNode;
  versions: DatasetItemVersion[];
  /** The left column's version: the one in the URL, else the latest. */
  leftVersion?: DatasetItemVersion;
}

/** The left column: its picker over its version's details, diffed against `against` when given. */
function LeftColumn({
  datasetId,
  versions,
  leftVersion,
  rightNumber,
  diff,
}: Omit<ColumnsProps, 'breadcrumbs'> & { rightNumber?: number; diff?: DatasetItemDetailsProps['diff'] }) {
  const { setParam } = useItemVersionsUrlState();
  return (
    <DatasetItemVersionsPageLayout.Side
      select={
        <DatasetItemVersionsPageLayout.VersionSelect
          label="Version"
          versions={versions}
          value={leftVersion?.datasetVersion}
          disabledVersion={rightNumber}
          onValueChange={version => setParam('version', version)}
        />
      }
    >
      {leftVersion ? (
        <DatasetItemDetails item={itemVersionAsItem(leftVersion, datasetId)} diff={diff} />
      ) : (
        <DatasetItemVersionsPageLayout.Note>Item data not available</DatasetItemVersionsPageLayout.Note>
      )}
    </DatasetItemVersionsPageLayout.Side>
  );
}

function CompareSelect({
  versions,
  value,
  leftVersion,
}: Pick<ColumnsProps, 'versions' | 'leftVersion'> & { value?: number }) {
  const { setParam } = useItemVersionsUrlState();
  return (
    <DatasetItemVersionsPageLayout.VersionSelect
      label="Compare version"
      versions={versions}
      value={value}
      disabledVersion={leftVersion?.datasetVersion}
      placeholder="Select a version to compare"
      onValueChange={version => setParam('compare', version)}
    />
  );
}

/** One version, before the user picks another to compare it with. */
function SingleVersionView({ datasetId, breadcrumbs, versions, leftVersion }: ColumnsProps) {
  return (
    <DatasetItemVersionsPageLayout
      breadcrumbs={breadcrumbs}
      left={<LeftColumn datasetId={datasetId} versions={versions} leftVersion={leftVersion} />}
      right={
        <DatasetItemVersionsPageLayout.Side select={<CompareSelect versions={versions} leftVersion={leftVersion} />}>
          <DatasetItemVersionsPageLayout.NotPicked />
        </DatasetItemVersionsPageLayout.Side>
      }
    />
  );
}

/** Two versions side by side: it loads the compared version and picks what both columns show. */
function ComparedVersionsView({
  datasetId,
  itemId,
  breadcrumbs,
  versions,
  leftVersion,
  rightNumber,
}: ColumnsProps & { itemId: string; rightNumber: number }) {
  const { isDiffView, setParam } = useItemVersionsUrlState();
  const { data: dataset } = useDataset({ datasetId });
  const right = useDatasetItemVersion({
    datasetId,
    itemId,
    datasetVersion: rightNumber,
    latestVersion: dataset?.version,
  });
  const columns = { datasetId, versions, leftVersion, rightNumber };
  const rightSelect = <CompareSelect versions={versions} value={rightNumber} leftVersion={leftVersion} />;

  if (right.isPending) {
    return (
      <DatasetItemVersionsPageLayout
        breadcrumbs={breadcrumbs}
        left={<LeftColumn {...columns} />}
        right={
          <DatasetItemVersionsPageLayout.Side select={rightSelect}>
            <DatasetItemVersionsPageLayout.Loading />
          </DatasetItemVersionsPageLayout.Side>
        }
      />
    );
  }
  if (!right.data || !leftVersion) {
    return (
      <DatasetItemVersionsPageLayout
        breadcrumbs={breadcrumbs}
        left={<LeftColumn {...columns} />}
        right={
          <DatasetItemVersionsPageLayout.Side select={rightSelect}>
            <DatasetItemVersionsPageLayout.Note>Version {rightNumber} not found</DatasetItemVersionsPageLayout.Note>
          </DatasetItemVersionsPageLayout.Side>
        }
      />
    );
  }

  const leftItem = itemVersionAsItem(leftVersion, datasetId);
  const rightItem = itemVersionAsItem(right.data, datasetId);
  // Red/green follows chronology, not column position: the older version shows removals, the newer one additions.
  const leftIsOlder = leftVersion.datasetVersion < right.data.datasetVersion;
  return (
    <DatasetItemVersionsPageLayout
      breadcrumbs={breadcrumbs}
      headerActions={
        <DatasetItemVersionsPageLayout.DiffToggle
          isDiffView={isDiffView}
          onToggle={() => setParam('view', isDiffView ? undefined : 'diff')}
        />
      }
      left={
        <LeftColumn
          {...columns}
          diff={isDiffView ? { against: rightItem, side: leftIsOlder ? 'a' : 'b' } : undefined}
        />
      }
      right={
        <DatasetItemVersionsPageLayout.Side select={rightSelect}>
          <DatasetItemDetails
            item={rightItem}
            diff={isDiffView ? { against: leftItem, side: leftIsOlder ? 'b' : 'a' } : undefined}
          />
        </DatasetItemVersionsPageLayout.Side>
      }
    />
  );
}

/** Loads the item's versions and picks the view. */
function ItemVersionsRoute({ datasetId, itemId }: { datasetId: string; itemId: string }) {
  const { selectedVersion, compareVersion } = useItemVersionsUrlState();
  const versions = useDatasetItemVersions({ datasetId, itemId });
  const crumbs: CrumbDef[] = [
    navCrumb('/datasets'),
    datasetCrumb,
    { id: 'dataset-item', label: truncateId(itemId), to: `/datasets/${datasetId}/items/${itemId}` },
    { id: 'item-versions', label: 'Item Version History' },
  ];
  const breadcrumbs = <PageBreadcrumbs crumbs={crumbs} />;

  if (versions.isPending) {
    const loadingSide = (label: string) => (
      <DatasetItemVersionsPageLayout.Side
        select={<DatasetItemVersionsPageLayout.VersionSelectSkeleton label={label} />}
      >
        <DatasetItemVersionsPageLayout.Loading />
      </DatasetItemVersionsPageLayout.Side>
    );
    return (
      <DatasetItemVersionsPageLayout
        breadcrumbs={breadcrumbs}
        left={loadingSide('Version')}
        right={loadingSide('Compare version')}
      />
    );
  }
  if (versions.error && !versions.data) {
    return (
      <DatasetItemVersionsPageLayout
        breadcrumbs={breadcrumbs}
        left={
          <StudioLoadErrorState
            title="Failed to load item versions"
            error={versions.error}
            resource="datasets"
            art="datasets"
            onRetry={() => void versions.refetch()}
            retrying={versions.isRefetching}
          />
        }
        right={null}
      />
    );
  }
  if (!versions.data) return null;

  // The URL is the source of truth; fall back to the latest when it names no known version.
  const leftVersion = versions.data.find(version => version.datasetVersion === selectedVersion) ?? versions.data[0];
  const rightNumber = compareVersion !== leftVersion?.datasetVersion ? compareVersion : undefined;
  const columns = { datasetId, breadcrumbs, versions: versions.data, leftVersion };

  if (rightNumber === undefined) return <SingleVersionView {...columns} />;
  return <ComparedVersionsView {...columns} itemId={itemId} rightNumber={rightNumber} />;
}

function DatasetItemVersionsComparePage() {
  const { datasetId, itemId } = useParams<{ datasetId: string; itemId: string }>();
  if (!datasetId || !itemId) return null;
  return <ItemVersionsRoute datasetId={datasetId} itemId={itemId} />;
}

export { DatasetItemVersionsComparePage };
export default DatasetItemVersionsComparePage;

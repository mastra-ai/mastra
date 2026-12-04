import type { DatasetRecord } from '@mastra/client-js';
import { Button } from '@mastra/playground-ui/components/Button';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import {
  DatasetHeaderActions,
  DatasetHeaderActionsSkeleton,
  DatasetItemPanelProvider,
  DatasetItems,
  DatasetItemsLayout,
  DatasetPageError,
  DatasetPageLayout,
  DatasetSchemaDialog,
  DeleteDatasetDialog,
  DatasetTagsEditorSkeleton,
  DuplicateDatasetDialog,
  useDatasetItemsUrlState,
} from '@mastra/playground-ui/domains/datasets';
import { IconPlusMedium } from '@mastra/playground-ui/icons/central/IconPlusMedium';
import { ExperimentsIcon } from '@mastra/playground-ui/icons/ExperimentsIcon';
import { useUrlSort } from '@mastra/playground-ui/sort/use-url-sort';
import { useDataset, useDatasetItems, useDatasetMutations } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import { Link, useMatch, useNavigate, useParams, useSearchParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import { ExperimentTriggerDialog } from '@/domains/datasets';
import { StudioAddDatasetItemDialog } from '@/domains/datasets/components/add-dataset-item/studio-add-dataset-item-dialog';
import { DatasetItemsSection } from '@/domains/datasets/components/dataset-page/dataset-items-section';
import { DatasetTagsField } from '@/domains/datasets/components/dataset-page/dataset-tags-field';
import { DatasetItemSidePanel } from '@/domains/datasets/components/items/dataset-item-side-panel';
import { useDatasetItemsCopy } from '@/domains/datasets/hooks/use-dataset-items-copy';
import { datasetCrumb, datasetVersionCrumb, navCrumb } from '@/domains/navigation/crumbs';

const crumbs = [navCrumb('/datasets'), datasetCrumb, datasetVersionCrumb];
const DATASET_ITEMS_SORT_KEYS = ['createdAt'] as const;

type OpenDialog = 'add-item' | 'duplicate' | 'schema' | 'delete' | 'experiment';

/** The page once the dataset has loaded: its items, its actions and their dialogs. */
function LoadedDatasetPage({ dataset }: { dataset: DatasetRecord }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const currentItemId = useMatch('/datasets/:datasetId/items/:itemId')?.params.itemId;
  const { activeVersion } = useDatasetItemsUrlState(searchParams, setSearchParams);
  // The version's items in their stored order: the item panel steps through them, and they gate the actions.
  const items = useDatasetItems({ datasetId: dataset.id, version: activeVersion });
  const { updateDataset, deleteDataset } = useDatasetMutations();
  const { duplicate } = useDatasetItemsCopy();
  const [openDialog, setOpenDialog] = useState<OpenDialog>();
  const dialogProps = (dialog: OpenDialog) => ({
    open: openDialog === dialog,
    onOpenChange: (open: boolean) => setOpenDialog(open ? dialog : undefined),
  });

  const hasItems = (items.data?.length ?? 0) > 0;
  // A dataset that has been edited keeps versions (and possibly experiments) even once emptied.
  const showDataActions = hasItems || dataset.version > 0;
  // While the items load, the tags editor keeps its place: most datasets have items.
  const showTags = items.isPending || hasItems || (dataset.tags?.length ?? 0) > 0;

  const headerActions = items.isPending ? (
    <DatasetHeaderActionsSkeleton>
      <ExperimentActionsSkeleton />
    </DatasetHeaderActionsSkeleton>
  ) : (
    <DatasetHeaderActions
      onOpenSchema={() => setOpenDialog('schema')}
      onEdit={() => void navigate(`/datasets/${dataset.id}/edit`)}
      onDuplicate={() => setOpenDialog('duplicate')}
      onDelete={() => setOpenDialog('delete')}
    >
      {hasItems && (
        <Button variant="ghost" size="sm" onClick={() => setOpenDialog('experiment')} icon={<IconPlusMedium />}>
          New experiment
        </Button>
      )}
      {showDataActions && (
        <Button
          variant="ghost"
          size="sm"
          render={<Link to={`/experiments?dataset=${dataset.id}`} />}
          icon={<ExperimentsIcon />}
        >
          Experiments
        </Button>
      )}
    </DatasetHeaderActions>
  );

  return (
    <DatasetItemPanelProvider datasetId={dataset.id} currentItemId={currentItemId} items={items.data ?? []}>
      <DatasetPageLayout
        title={dataset.name}
        breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}
        headerActions={headerActions}
        itemPanel={<DatasetItemSidePanel />}
      >
        <DatasetItemsSection
          dataset={dataset}
          onAddItem={() => setOpenDialog('add-item')}
          toolbarActions={showTags && <DatasetTagsField dataset={dataset} />}
        />
      </DatasetPageLayout>

      <StudioAddDatasetItemDialog datasetId={dataset.id} {...dialogProps('add-item')} />
      <DuplicateDatasetDialog
        {...dialogProps('duplicate')}
        source={dataset}
        onDuplicate={(fields, onProgress) => duplicate(dataset, fields, onProgress)}
        onSuccess={id => void navigate(`/datasets/${id}`)}
      />
      <DatasetSchemaDialog
        {...dialogProps('schema')}
        dataset={dataset}
        onSave={async schemas => {
          await updateDataset.mutateAsync({ datasetId: dataset.id, ...schemas });
        }}
      />
      <DeleteDatasetDialog
        {...dialogProps('delete')}
        datasetName={dataset.name}
        onDelete={async () => {
          await deleteDataset.mutateAsync(dataset.id);
        }}
        onSuccess={() => void navigate('/datasets')}
      />
      <ExperimentTriggerDialog
        key={`${dataset.id}:${activeVersion ?? 'latest'}`}
        initialDatasetId={dataset.id}
        initialDatasetVersion={activeVersion ?? undefined}
        {...dialogProps('experiment')}
        onSuccess={experimentId => void navigate(`/experiments/${experimentId}`)}
      />
    </DatasetItemPanelProvider>
  );
}

/** The experiment actions while the items load: in place, disabled. Most datasets have items, so both show. */
function ExperimentActionsSkeleton() {
  return (
    <>
      <Button variant="ghost" size="sm" disabled icon={<IconPlusMedium />}>
        New experiment
      </Button>
      <Button variant="ghost" size="sm" disabled icon={<ExperimentsIcon />}>
        Experiments
      </Button>
    </>
  );
}

/** Loads the dataset and picks what the page shows for each state. */
function DatasetRoute({ datasetId }: { datasetId: string }) {
  const { data: dataset, isPending, error } = useDataset({ datasetId });
  // The skeleton's Created header already sorts (through the URL, which the loaded list reads).
  const [searchParams, setSearchParams] = useSearchParams();
  const { sort, onSortChange } = useUrlSort({ searchParams, setSearchParams, allowedKeys: DATASET_ITEMS_SORT_KEYS });
  const breadcrumbs = <PageBreadcrumbs crumbs={crumbs} />;

  if (isPending) {
    return (
      <DatasetPageLayout
        title="Dataset"
        breadcrumbs={breadcrumbs}
        headerActions={
          <DatasetHeaderActionsSkeleton>
            <ExperimentActionsSkeleton />
          </DatasetHeaderActionsSkeleton>
        }
      >
        <DatasetItemsLayout
          toolbar={
            <DatasetItems.Toolbar
              start={<DatasetItems.SearchSkeleton />}
              end={
                <>
                  <DatasetTagsEditorSkeleton tags={[]} />
                  <DatasetItems.NewItemMenuSkeleton />
                </>
              }
            />
          }
          list={<DatasetItems.ListSkeleton sort={sort} onSortChange={onSortChange} />}
        />
      </DatasetPageLayout>
    );
  }
  if (error && !dataset) {
    return (
      <DatasetPageLayout title="Dataset" breadcrumbs={breadcrumbs}>
        <DatasetPageError
          error={error}
          datasetId={datasetId}
          datasetsHref="/datasets"
          sessionExpired={<SessionExpired />}
        />
      </DatasetPageLayout>
    );
  }
  if (!dataset) return null;
  return <LoadedDatasetPage dataset={dataset} />;
}

function DatasetPage() {
  const { datasetId } = useParams<{ datasetId: string }>();
  if (!datasetId) return null;
  return <DatasetRoute datasetId={datasetId} />;
}

export { DatasetPage };
export default DatasetPage;

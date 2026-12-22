import type { DatasetItem, DatasetRecord } from '@mastra/client-js';
import {
  AddItemsToDatasetDialog,
  AddItemsToDatasetDialogError,
  AddItemsToDatasetDialogSkeleton,
  CSVImportDialog,
  CreateDatasetFromItemsDialog,
  DatasetPickerIncomplete,
  JSONImportDialog,
  useItemSelection,
} from '@mastra/playground-ui/domains/datasets';
import { useDatasetMutations, useAllDatasets } from '@mastra/react/hooks/datasets';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useDatasetItemsCopy } from '../../hooks/use-dataset-items-copy';
import { DatasetItemsBody } from './dataset-items-body';

/** Copies items to another dataset: it lists the datasets the items can go to and adds the copies. */
function CopyItemsDialog({
  datasetId,
  items,
  onClose,
}: {
  datasetId: string;
  items: DatasetItem[];
  onClose: () => void;
}) {
  const datasets = useAllDatasets();
  const { copyItems } = useDatasetItemsCopy();
  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };

  if (datasets.isPending) return <AddItemsToDatasetDialogSkeleton open onOpenChange={onOpenChange} />;
  if (datasets.error && !datasets.data) {
    return <AddItemsToDatasetDialogError open onOpenChange={onOpenChange} onRetry={() => void datasets.refetch()} />;
  }
  if (!datasets.data) return null;
  return (
    <AddItemsToDatasetDialog
      open
      onOpenChange={onOpenChange}
      itemCount={items.length}
      datasets={datasets.data.filter(dataset => dataset.id !== datasetId)}
      targetNotice={datasets.error && <DatasetPickerIncomplete onRetry={() => void datasets.refetch()} />}
      onAdd={(targetId, onProgress) => copyItems(targetId, items, onProgress)}
    />
  );
}

export interface DatasetItemsSectionProps {
  dataset: DatasetRecord;
  /** Opens the add-item dialog. */
  onAddItem: () => void;
  /** Page-level actions shown in the toolbar (the tags editor). */
  toolbarActions?: ReactNode;
}

/** The dataset's items with the dialogs acting on them: imports, and the actions on the checked items. */
export function DatasetItemsSection({ dataset, onAddItem, toolbarActions }: DatasetItemsSectionProps) {
  const [importing, setImporting] = useState<'csv' | 'json'>();
  const [creatingFrom, setCreatingFrom] = useState<DatasetItem[]>();
  const [copying, setCopying] = useState<DatasetItem[]>();
  const selection = useItemSelection();
  const { batchInsertItems, deleteItems } = useDatasetMutations();
  const { createFromItems } = useDatasetItemsCopy();

  const importItems = async (items: Parameters<typeof batchInsertItems.mutateAsync>[0]['items']) => {
    await batchInsertItems.mutateAsync({ datasetId: dataset.id, items });
  };
  const doneWithChecked = () => {
    setCreatingFrom(undefined);
    setCopying(undefined);
    selection.clearSelection();
  };

  return (
    <>
      <DatasetItemsBody
        dataset={dataset}
        selection={selection}
        addActions={{
          onAdd: onAddItem,
          onImportCsv: () => setImporting('csv'),
          onImportJson: () => setImporting('json'),
        }}
        menu={{
          onCreateDataset: setCreatingFrom,
          onCopyToDataset: setCopying,
          onDeleteItems: async itemIds => {
            await deleteItems.mutateAsync({ datasetId: dataset.id, itemIds });
          },
        }}
        toolbarActions={toolbarActions}
      />

      <CSVImportDialog
        dataset={dataset}
        onImport={importItems}
        open={importing === 'csv'}
        onOpenChange={open => setImporting(open ? 'csv' : undefined)}
      />
      <JSONImportDialog
        datasetName={dataset.name}
        onImport={importItems}
        open={importing === 'json'}
        onOpenChange={open => setImporting(open ? 'json' : undefined)}
      />
      {creatingFrom && (
        <CreateDatasetFromItemsDialog
          open
          onOpenChange={open => {
            if (!open) doneWithChecked();
          }}
          itemCount={creatingFrom.length}
          onCreate={(fields, onProgress) => createFromItems(fields, creatingFrom, onProgress)}
        />
      )}
      {copying && <CopyItemsDialog datasetId={dataset.id} items={copying} onClose={doneWithChecked} />}
    </>
  );
}

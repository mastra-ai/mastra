'use client';

import type { DatasetItem } from '@mastra/client-js';
import { useState } from 'react';
import { exportItemsToCSV } from '../../utils/csv-export';
import { exportItemsToJSON } from '../../utils/json-export';
import { checkedItems, useDatasetItemsContext } from './dataset-items-context';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { Notice } from '@/ds/components/Notice';
import { IconArrowInbox } from '@/ds/icons/central/IconArrowInbox';
import { IconChevronDownMedium } from '@/ds/icons/central/IconChevronDownMedium';
import { IconFolderAddRight } from '@/ds/icons/central/IconFolderAddRight';
import { IconMoveFolder } from '@/ds/icons/central/IconMoveFolder';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { usePendingAction } from '@/hooks/use-pending-action';
import { toast } from '@/utils/toast';

export interface DatasetItemsSelectionMenuProps {
  /** Opens the host's "create dataset from items" dialog for the checked items. Hidden without it. */
  onCreateDataset?: (items: DatasetItem[]) => void;
  /** Opens the host's "copy items to dataset" dialog for the checked items. Hidden without it. */
  onCopyToDataset?: (items: DatasetItem[]) => void;
  /**
   * Deletes the checked items once confirmed, including those the search hides; the menu tracks it and clears the
   * selection after. Hidden without it.
   */
  onDeleteItems?: (itemIds: string[]) => Promise<void>;
}

const plural = (count: number) => `${count} item${count === 1 ? '' : 's'}`;

function DeleteItemsDialog({
  count,
  onDelete,
  onClose,
}: {
  count: number;
  onDelete: () => Promise<void>;
  onClose: () => void;
}) {
  const [failure, setFailure] = useState<string>();
  const deletion = usePendingAction(onDelete, {
    onError: error => setFailure(error instanceof Error ? error.message : 'Unknown error'),
  });

  return (
    <AlertDialog
      open
      onOpenChange={open => {
        if (!open && !deletion.isRunning) onClose();
      }}
    >
      <AlertDialog.Content>
        <AlertDialog.Header>
          <AlertDialog.Title>Delete Items</AlertDialog.Title>
          <AlertDialog.Description>
            Are you sure you want to delete {plural(count)}? This action cannot be undone.
          </AlertDialog.Description>
        </AlertDialog.Header>
        {deletion.failed && failure && (
          <Notice variant="destructive" role="alert">
            <Notice.Message>Could not delete the items: {failure}</Notice.Message>
          </Notice>
        )}
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={deletion.isRunning}>Cancel</AlertDialog.Cancel>
          <Button
            icon={<TrashIcon />}
            variant="primary"
            loading={deletion.isRunning}
            onClick={async () => {
              if (await deletion.run()) onClose();
            }}
          >
            Delete
          </Button>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
}

/** "{n} selected": the actions on the checked items. Renders nothing until an item is checked. */
export function DatasetItemsSelectionMenu({
  onCreateDataset,
  onCopyToDataset,
  onDeleteItems,
}: DatasetItemsSelectionMenuProps) {
  const context = useDatasetItemsContext();
  const { selection, datasetName } = context;
  // The ids to delete, taken when the confirmation opens: every checked item, even those the search hides.
  const [idsToDelete, setIdsToDelete] = useState<string[]>();

  const fileName = (extension: string) => `${datasetName || 'dataset'}-items.${extension}`;

  const exportAs = (format: 'CSV' | 'JSON') => {
    try {
      if (format === 'CSV') exportItemsToCSV(checkedItems(context), fileName('csv'));
      else exportItemsToJSON(checkedItems(context), fileName('json'));
      toast.success(`Exported ${selection.selectedCount} items to ${format}`);
      selection.clearSelection();
    } catch (error) {
      toast.error(`Failed to export items to ${format}`);
      console.error(`${format} export error:`, error);
    }
  };

  const deleteItems = async (itemIds: string[]) => {
    if (!onDeleteItems) return;
    await onDeleteItems(itemIds);
    toast.success(`Deleted ${itemIds.length} items`);
    selection.clearSelection();
  };

  return (
    <>
      {selection.selectedCount > 0 && (
        <DropdownMenu>
          <DropdownMenu.Trigger asChild>
            <Button iconEnd={<IconChevronDownMedium />}>{selection.selectedCount} selected</Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content align="end" className="w-72">
            <DropdownMenu.Item onSelect={() => exportAs('CSV')}>
              <IconArrowInbox /> Export CSV
            </DropdownMenu.Item>
            <DropdownMenu.Item onSelect={() => exportAs('JSON')}>
              <IconArrowInbox /> Export JSON
            </DropdownMenu.Item>
            {onCreateDataset && (
              <DropdownMenu.Item onSelect={() => onCreateDataset(checkedItems(context))}>
                <IconFolderAddRight />
                <span>Create dataset from items</span>
              </DropdownMenu.Item>
            )}
            {onCopyToDataset && (
              <DropdownMenu.Item onSelect={() => onCopyToDataset(checkedItems(context))}>
                <IconMoveFolder />
                <span>Copy items to dataset</span>
              </DropdownMenu.Item>
            )}
            {onDeleteItems && (
              <>
                <DropdownMenu.Separator />
                <DropdownMenu.Item
                  onSelect={() => setIdsToDelete(Array.from(selection.selectedIds))}
                  variant="destructive"
                >
                  <TrashIcon /> Delete items
                </DropdownMenu.Item>
              </>
            )}
          </DropdownMenu.Content>
        </DropdownMenu>
      )}
      {idsToDelete && (
        <DeleteItemsDialog
          count={idsToDelete.length}
          onDelete={() => deleteItems(idsToDelete)}
          onClose={() => setIdsToDelete(undefined)}
        />
      )}
    </>
  );
}

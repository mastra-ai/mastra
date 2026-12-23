'use client';

import type { DatasetItem } from '@mastra/client-js';
import { useState } from 'react';
import { DatasetItemEditForm } from '../dataset-detail/dataset-item-form';
import type { DatasetItemChanges } from '../dataset-detail/dataset-item-form';
import { DatasetItemDetails } from './dataset-item-details';
import { DatasetItemPanelHeader } from './dataset-item-panel-header';
import { DeleteItemDialog } from './delete-item-dialog';
import { Button } from '@/ds/components/Button';
import { DataPanel } from '@/ds/components/DataPanel';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconDotGrid1x3Vertical } from '@/ds/icons/central/IconDotGrid1x3Vertical';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { useLinkComponent } from '@/lib/framework';

export interface DatasetItemPanelItemProps {
  item: DatasetItem;
  /** Moves to the previous item; leave it out at the start of the list. */
  onPrevious?: () => void;
  /** Moves to the next item; leave it out at the end of the list. */
  onNext?: () => void;
  /** Saves an edit of the item. The form shows its progress and the schema errors of a rejection. */
  onUpdate: (changes: DatasetItemChanges) => Promise<void>;
  /** Deletes the item once confirmed; the panel closes after. */
  onDelete: () => Promise<void>;
}

/**
 * The item's details, with its actions: its versions, edit and delete. Key it by the item id so an edit in
 * progress never carries over to another item.
 */
export function DatasetItemPanelItem({ item, onPrevious, onNext, onUpdate, onDelete }: DatasetItemPanelItemProps) {
  const { navigate, paths } = useLinkComponent();
  const [isEditing, setIsEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const actions = !isEditing && (
    <DropdownMenu>
      <DropdownMenu.Trigger asChild>
        <Button size="icon-sm" variant="ghost" tooltip="Open actions menu" aria-label="Open actions menu">
          <IconDotGrid1x3Vertical />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" className="w-48">
        <DropdownMenu.Item
          onSelect={() =>
            navigate(`${paths.datasetItemLink(item.datasetId, item.id)}/versions?version=${item.datasetVersion}`)
          }
        >
          <IconHistory />
          Item versions
        </DropdownMenu.Item>
        <DropdownMenu.Item onSelect={() => setIsEditing(true)}>
          <IconPencil />
          Edit
        </DropdownMenu.Item>
        <DropdownMenu.Item onSelect={() => setConfirmingDelete(true)} variant="destructive">
          <TrashIcon />
          Delete item
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  );

  return (
    <>
      <DatasetItemPanelHeader
        actions={
          <>
            {actions}
            <DataPanel.NextPrevNav
              onPrevious={onPrevious}
              onNext={onNext}
              previousLabel="Go to previous item"
              nextLabel="Go to next item"
            />
          </>
        }
      />

      <DataPanel.Content>
        {isEditing ? (
          <DatasetItemEditForm item={item} onSave={onUpdate} onDone={() => setIsEditing(false)} />
        ) : (
          <DatasetItemDetails item={item} />
        )}
      </DataPanel.Content>

      {/* Uses a portal, so it renders above the panel. */}
      {confirmingDelete && <DeleteItemDialog onDelete={onDelete} onClose={() => setConfirmingDelete(false)} />}
    </>
  );
}

'use client';

import type { DatasetItem } from '@mastra/client-js';
import { createContext, useContext, useState } from 'react';
import type { ReactNode } from 'react';
import { DatasetItemEditForm } from '../dataset-detail/dataset-item-form';
import type { DatasetItemChanges } from '../dataset-detail/dataset-item-form';
import { LoadRetryNotice } from '../load-retry-notice';
import { DatasetItemDetails } from './dataset-item-details';
import { AlertDialog } from '@/ds/components/AlertDialog';
import { Button } from '@/ds/components/Button';
import { DataPanel } from '@/ds/components/DataPanel';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconDotGrid1x3Vertical } from '@/ds/icons/central/IconDotGrid1x3Vertical';
import { IconHistory } from '@/ds/icons/central/IconHistory';
import { IconPencil } from '@/ds/icons/central/IconPencil';
import { TrashIcon } from '@/ds/icons/TrashIcon';
import { usePendingAction } from '@/hooks/use-pending-action';
import { useLinkComponent } from '@/lib/framework';
import { toast } from '@/utils/toast';

const DatasetItemPanelContext = createContext<{ onClose: () => void } | undefined>(undefined);

function usePanelClose() {
  const context = useContext(DatasetItemPanelContext);
  if (!context) throw new Error('DatasetItemPanel parts must be rendered inside <DatasetItemPanel>.');
  return context.onClose;
}

export interface DatasetItemPanelProps {
  /** The item the panel is open for. Keep the drawer mounted and pass `undefined` to close it, so it animates out. */
  itemId?: string;
  onClose: () => void;
  /**
   * `drawer` (default) portals the panel over the app. `inline` renders it in the document flow
   * (e.g. inside the route side panel) and renders nothing while no item is open.
   */
  variant?: 'drawer' | 'inline';
  /** `DatasetItemPanel.Item` once the host has the item; `DatasetItemPanel.Loading` or `NotFound` until then. */
  children?: ReactNode;
}

/** A dataset item's details, as a drawer or an inline card. The host picks the body for each state. */
export function DatasetItemPanelRoot({ itemId, onClose, variant = 'drawer', children }: DatasetItemPanelProps) {
  const title = `Dataset item ${itemId ?? ''}`;
  const body = itemId ? (
    <DatasetItemPanelContext.Provider value={{ onClose }}>{children}</DatasetItemPanelContext.Provider>
  ) : null;

  if (variant === 'inline') {
    if (!body) return null;
    return (
      <DataPanel variant="inline" title={title}>
        {body}
      </DataPanel>
    );
  }

  return (
    <DataPanel open={Boolean(itemId)} onClose={onClose} title={title}>
      {body}
    </DataPanel>
  );
}

function PanelHeader({ actions }: { actions?: ReactNode }) {
  const onClose = usePanelClose();
  return (
    <DataPanel.Header>
      <DataPanel.Heading>Dataset item</DataPanel.Heading>
      <DataPanel.HeaderActions>
        {actions}
        <DataPanel.CloseButton icon="x" onClick={onClose} tooltip="Close detail panel" />
      </DataPanel.HeaderActions>
    </DataPanel.Header>
  );
}

/** The panel while the host loads the item. */
export function DatasetItemPanelLoading() {
  return (
    <>
      <PanelHeader />
      <DataPanel.LoadingData />
    </>
  );
}

/** The panel when the host has no such item; the host says why (e.g. `Dataset item "x" not found.`). */
export function DatasetItemPanelNotFound({ children }: { children: ReactNode }) {
  return (
    <>
      <PanelHeader />
      <DataPanel.NoData>{children}</DataPanel.NoData>
    </>
  );
}

/** The panel when the host could not load the item (a failed request, not a missing item): why, and a retry. */
export function DatasetItemPanelError({ onRetry }: { onRetry: () => void }) {
  return (
    <>
      <PanelHeader />
      <DataPanel.NoData>
        <LoadRetryNotice message="Could not load the item." onRetry={onRetry} />
      </DataPanel.NoData>
    </>
  );
}

function DeleteItemDialog({ onDelete, onClose }: { onDelete: () => Promise<void>; onClose: () => void }) {
  const closePanel = usePanelClose();
  const deletion = usePendingAction(onDelete, {
    onError: error => toast.error(`Failed to delete item: ${error instanceof Error ? error.message : 'Unknown error'}`),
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
          <AlertDialog.Title>Delete Item</AlertDialog.Title>
          <AlertDialog.Description>
            Are you sure you want to delete this item? This action cannot be undone.
          </AlertDialog.Description>
        </AlertDialog.Header>
        <AlertDialog.Footer>
          <AlertDialog.Cancel disabled={deletion.isRunning}>Cancel</AlertDialog.Cancel>
          <Button
            icon={<TrashIcon />}
            variant="primary"
            loading={deletion.isRunning}
            onClick={async () => {
              if (!(await deletion.run())) return;
              toast.success('Item deleted successfully');
              onClose();
              closePanel();
            }}
          >
            Yes, delete
          </Button>
        </AlertDialog.Footer>
      </AlertDialog.Content>
    </AlertDialog>
  );
}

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
      <PanelHeader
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

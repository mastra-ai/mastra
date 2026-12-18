'use client';

import type { SaveAsDatasetItemDialogProps } from './save-as-dataset-item-dialog-types';
import { SaveAsDatasetItemForm } from './save-as-dataset-item-form';
import { DataPanel } from '@/ds/components/DataPanel';
import { Drawer, DrawerContent } from '@/ds/components/Drawer';

/** Saves data (a score, a trace…) as an item of the dataset the host picks. It never fetches. */
export function SaveAsDatasetItemDialogRoot({
  initialValues,
  breadcrumb,
  isOpen,
  onClose,
  depth = 2,
  source,
  picker,
  datasetId,
  onAdd,
  children,
}: SaveAsDatasetItemDialogProps) {
  return (
    <Drawer
      side="right"
      open={isOpen}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DrawerContent aria-label="Save as dataset item" showCloseButton={false} depth={depth}>
        <DataPanel.Header>
          <DataPanel.Heading>
            Save as dataset item
            <b className="whitespace-nowrap">{breadcrumb}</b>
          </DataPanel.Heading>
          <DataPanel.HeaderActions>
            <DataPanel.CloseButton onClick={onClose} label="Close save as dataset item" tooltip="Close" />
          </DataPanel.HeaderActions>
        </DataPanel.Header>

        <DataPanel.Content>
          {isOpen && (
            <SaveAsDatasetItemForm
              initialValues={initialValues}
              source={source}
              picker={picker}
              onClose={onClose}
              datasetId={datasetId}
              onAdd={onAdd}
            />
          )}
        </DataPanel.Content>

        {/* Rendered inside the drawer so a dialog nests in its focus scope instead of dismissing it. */}
        {children}
      </DrawerContent>
    </Drawer>
  );
}

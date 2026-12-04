import { useState } from 'react';
import type { AddDatasetItemDialogProps } from './add-dataset-item-dialog-types';
import { AddDatasetItemForm } from './add-dataset-item-form';
import { AddDatasetItemPendingContext } from './add-dataset-item-pending';
import { Dialog, DialogContent } from '@/ds/components/Dialog';

/**
 * Add an item to a dataset in three steps: the input and its expected answer, tool mocks, then the request
 * context and expected trajectory. Only the first step is required; the others can be left empty.
 */
export function AddDatasetItemDialogRoot({ open, onOpenChange, children, ...props }: AddDatasetItemDialogProps) {
  const [isAdding, setIsAdding] = useState(false);

  return (
    <Dialog open={open} onOpenChange={onOpenChange} pending={isAdding}>
      <DialogContent size="xl">
        <AddDatasetItemPendingContext.Provider value={isAdding}>
          {/* The form unmounts on close, so every open starts fresh from the initial values. */}
          <AddDatasetItemForm {...props} onOpenChange={onOpenChange} onPendingChange={setIsAdding} />
        </AddDatasetItemPendingContext.Provider>
        {/* Rendered inside the dialog so a nested dialog stays in its focus scope instead of dismissing it. */}
        {children}
      </DialogContent>
    </Dialog>
  );
}

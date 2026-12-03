import type { ReactNode } from 'react';
import { DatasetSaveDialogContext } from './dataset-save-dialog-context';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ds/components/Dialog';

export interface DatasetSaveDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The host is saving the item: the form shows it and the dialog stays open until it settles. */
  pending?: boolean;
  /**
   * The part the host picks from its datasets query: `DatasetSaveDialog.Skeleton` while it loads,
   * `DatasetSaveDialog.Error` when it failed, `DatasetSaveDialog.Empty` when there are none, then
   * `DatasetSaveDialog.Form`. Parts mount when the dialog opens, so a query inside them waits for it.
   */
  children: ReactNode;
}

/** "Save to Dataset": the dialog frame and its heading around the part the host picks. */
export function DatasetSaveDialogRoot({ open, onOpenChange, pending = false, children }: DatasetSaveDialogProps) {
  return (
    <DatasetSaveDialogContext.Provider value={{ close: () => onOpenChange(false), pending }}>
      <Dialog open={open} onOpenChange={onOpenChange} pending={pending}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Save to Dataset</DialogTitle>
            <DialogDescription>Save as a dataset item for evaluation.</DialogDescription>
          </DialogHeader>
          {children}
        </DialogContent>
      </Dialog>
    </DatasetSaveDialogContext.Provider>
  );
}

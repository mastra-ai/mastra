'use client';

import type { ReactNode } from 'react';
import type { AddItemsToDatasetDialogProps } from './add-items-to-dataset-dialog';
import {
  Dialog,
  DialogAction,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ds/components/Dialog';
import { Field, FieldLabel } from '@/ds/components/Field';

/** The copy dialog before the host has the datasets: the target field it is given, and no way to add yet. */
export function AddItemsPendingTargetDialog({
  open,
  onOpenChange,
  targetField,
}: Pick<AddItemsToDatasetDialogProps, 'open' | 'onOpenChange'> & { targetField: ReactNode }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add Items to Dataset</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <Field>
            <FieldLabel required>Target Dataset</FieldLabel>
            {targetField}
          </Field>
        </DialogBody>
        <DialogFooter>
          <DialogCancel>Cancel</DialogCancel>
          <DialogAction type="submit" disabled>
            Add items
          </DialogAction>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

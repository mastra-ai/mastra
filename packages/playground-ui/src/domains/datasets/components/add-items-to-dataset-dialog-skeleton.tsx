'use client';

import { AddItemsPendingTargetDialog } from './add-items-pending-target-dialog';
import type { AddItemsToDatasetDialogProps } from './add-items-to-dataset-dialog';
import { Select, SelectTrigger, SelectValue } from '@/ds/components/Select';

/** The copy dialog while the host loads the datasets the items can go to. */
export function AddItemsToDatasetDialogSkeleton(props: Pick<AddItemsToDatasetDialogProps, 'open' | 'onOpenChange'>) {
  return (
    <AddItemsPendingTargetDialog
      {...props}
      targetField={
        <Select disabled>
          <SelectTrigger>
            <SelectValue placeholder="Loading datasets..." />
          </SelectTrigger>
        </Select>
      }
    />
  );
}

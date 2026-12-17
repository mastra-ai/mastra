'use client';

import { AddItemsPendingTargetDialog } from './add-items-pending-target-dialog';
import type { AddItemsToDatasetDialogProps } from './add-items-to-dataset-dialog';
import { LoadRetryNotice } from './load-retry-notice';

/** The copy dialog when the host failed to load the datasets the items can go to: it offers to try again. */
export function AddItemsToDatasetDialogError({
  onRetry,
  ...props
}: Pick<AddItemsToDatasetDialogProps, 'open' | 'onOpenChange'> & { onRetry: () => void }) {
  return (
    <AddItemsPendingTargetDialog
      {...props}
      targetField={<LoadRetryNotice message="Could not load the datasets." onRetry={onRetry} />}
    />
  );
}

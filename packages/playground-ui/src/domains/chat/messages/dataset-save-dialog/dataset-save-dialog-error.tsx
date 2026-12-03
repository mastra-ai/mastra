import { DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Notice } from '@/ds/components/Notice';

export interface DatasetSaveDialogErrorProps {
  /** Asks for the datasets again (e.g. the datasets query's `refetch`); offers "Try again" when given. */
  onRetry?: () => void;
  /** The datasets are being asked for again. */
  retrying?: boolean;
}

/** In place of the form when the host could not load its datasets. */
export function DatasetSaveDialogError({ onRetry, retrying }: DatasetSaveDialogErrorProps) {
  return (
    <>
      <DialogBody>
        <Notice variant="destructive" role="alert">
          <Notice.Message>Could not load datasets.</Notice.Message>
          {onRetry && (
            <Notice.Button onClick={onRetry} loading={retrying}>
              Try again
            </Notice.Button>
          )}
        </Notice>
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
      </DialogFooter>
    </>
  );
}

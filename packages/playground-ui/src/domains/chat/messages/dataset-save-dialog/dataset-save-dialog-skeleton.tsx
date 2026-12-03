import { DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Skeleton } from '@/ds/components/Skeleton';

/** In place of the form while the host loads its datasets. */
export function DatasetSaveDialogSkeleton() {
  return (
    <>
      <DialogBody>
        <div role="status" aria-label="Loading datasets" className="flex flex-col gap-4">
          {['h-9', 'h-30', 'h-20'].map(height => (
            <div key={height} className="flex flex-col gap-2">
              <Skeleton className="h-3 w-24" />
              <Skeleton className={height} />
            </div>
          ))}
        </div>
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
      </DialogFooter>
    </>
  );
}

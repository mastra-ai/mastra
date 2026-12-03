import { DialogBody, DialogCancel, DialogFooter } from '@/ds/components/Dialog';
import { Txt } from '@/ds/components/Txt';

/** In place of the form when the host has no datasets to save to. */
export function DatasetSaveDialogEmpty() {
  return (
    <>
      <DialogBody>
        <Txt as="p" variant="body" tone="muted">
          No datasets available. Create a dataset to save items to it.
        </Txt>
      </DialogBody>
      <DialogFooter>
        <DialogCancel>Cancel</DialogCancel>
      </DialogFooter>
    </>
  );
}

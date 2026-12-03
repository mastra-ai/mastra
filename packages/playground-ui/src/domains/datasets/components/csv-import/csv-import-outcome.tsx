import { CsvImportStepFrame } from './csv-import-step-frame';
import { DialogAction } from '@/ds/components/Dialog';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';

const items = (count: number) => `${count} item${count === 1 ? '' : 's'}`;

/** While the host adds the valid rows: the dialog holds still until it settles. */
export function CsvImportProgress({ total }: { total: number }) {
  return (
    <CsvImportStepFrame title="Importing">
      <div className="flex flex-col items-center gap-4 py-5">
        <Spinner />
        <Txt as="p" variant="heading" tone="faint">
          Importing {items(total)}...
        </Txt>
      </div>
    </CsvImportStepFrame>
  );
}

export interface CsvImportCompleteProps {
  imported: number;
  onDone: () => void;
}

/** Step 5: how many items made it. */
export function CsvImportComplete({ imported, onDone }: CsvImportCompleteProps) {
  return (
    <CsvImportStepFrame title="Import Complete" footer={<DialogAction onConfirm={onDone}>Done</DialogAction>}>
      <div className="flex flex-col items-center gap-4 py-5">
        <Txt as="p" variant="display">
          ✓
        </Txt>
        <div className="text-center">
          <Txt as="p" variant="heading" tone="faint">
            Import Complete
          </Txt>
          <Txt as="p" variant="body" tone="muted" className="mt-1">
            {items(imported)} imported
          </Txt>
        </div>
      </div>
    </CsvImportStepFrame>
  );
}

export interface CsvImportFailedProps {
  /** How many items the import tried to add. */
  count: number;
  /** Why the host could not add them. */
  reason: string;
  onClose: () => void;
}

/** Step 5 when the host could not add the items: nothing was imported, and why. */
export function CsvImportFailed({ count, reason, onClose }: CsvImportFailedProps) {
  return (
    <CsvImportStepFrame title="Import Failed" footer={<DialogAction onConfirm={onClose}>Done</DialogAction>}>
      <div role="alert" className="flex flex-col items-center gap-4 py-5">
        <Txt as="p" variant="display">
          ⚠
        </Txt>
        <div className="text-center">
          <Txt as="p" variant="heading" tone="faint">
            None of the {items(count)} were imported
          </Txt>
          <Txt as="p" variant="body" className="mt-1 text-destructive-foreground">
            {reason}
          </Txt>
        </div>
      </div>
    </CsvImportStepFrame>
  );
}

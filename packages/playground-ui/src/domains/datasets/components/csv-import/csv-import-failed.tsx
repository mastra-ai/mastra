import { CsvImportStepFrame } from './csv-import-step-frame';
import { DialogAction } from '@/ds/components/Dialog';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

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
            None of the {pluralize(count, 'item')} were imported
          </Txt>
          <Txt as="p" variant="body" className="mt-1 text-destructive-foreground">
            {reason}
          </Txt>
        </div>
      </div>
    </CsvImportStepFrame>
  );
}

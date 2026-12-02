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
  failed: number;
  onDone: () => void;
}

/** Step 5: how many items made it, and how many the host failed to add. */
export function CsvImportComplete({ imported, failed, onDone }: CsvImportCompleteProps) {
  return (
    <CsvImportStepFrame title="Import Complete" footer={<DialogAction onConfirm={onDone}>Done</DialogAction>}>
      <div className="flex flex-col items-center gap-4 py-5">
        <Txt as="p" variant="display">
          {failed === 0 ? '✓' : '⚠'}
        </Txt>
        <div className="text-center">
          <Txt as="p" variant="heading" tone="faint">
            Import Complete
          </Txt>
          <Txt as="p" variant="body" tone="muted" className="mt-1">
            {items(imported)} imported
            {failed > 0 && (
              <span className="text-destructive-foreground">
                {' '}
                ({failed} error{failed === 1 ? '' : 's'})
              </span>
            )}
          </Txt>
        </div>
      </div>
    </CsvImportStepFrame>
  );
}

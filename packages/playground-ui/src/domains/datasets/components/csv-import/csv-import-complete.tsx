import { CsvImportStepFrame } from './csv-import-step-frame';
import { DialogAction } from '@/ds/components/Dialog';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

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
            {pluralize(imported, 'item')} imported
          </Txt>
        </div>
      </div>
    </CsvImportStepFrame>
  );
}

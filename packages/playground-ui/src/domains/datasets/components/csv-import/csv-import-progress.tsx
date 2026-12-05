import { CsvImportStepFrame } from './csv-import-step-frame';
import { Spinner } from '@/ds/components/Spinner';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

/** While the host adds the valid rows: the dialog holds still until it settles. */
export function CsvImportProgress({ total }: { total: number }) {
  return (
    <CsvImportStepFrame title="Importing">
      <div className="flex flex-col items-center gap-4 py-5">
        <Spinner />
        <Txt as="p" variant="heading" tone="faint">
          Importing {pluralize(total, 'item')}...
        </Txt>
      </div>
    </CsvImportStepFrame>
  );
}

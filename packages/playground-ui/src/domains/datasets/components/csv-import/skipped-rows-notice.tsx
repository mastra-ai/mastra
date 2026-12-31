import type { CsvValidationResult } from '../../utils/csv-validation';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

export function SkippedRowsNotice({ validation }: { validation: CsvValidationResult }) {
  return (
    <div className="rounded-md border border-warning-edge bg-warning-subtle p-3">
      <div className="flex items-center gap-2 text-warning-subtle-foreground">
        <Txt as="span" variant="heading">
          ⚠
        </Txt>
        <Txt as="span" variant="label" className="block">
          {pluralize(validation.invalidCount, 'row')} will be skipped
        </Txt>
      </div>
      <Txt tone="muted" className="mt-1">
        {validation.validCount} of {validation.totalRows} rows will be imported
      </Txt>
    </div>
  );
}

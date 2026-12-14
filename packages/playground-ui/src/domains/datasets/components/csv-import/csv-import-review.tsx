import type { CsvValidationResult } from '../../utils/csv-validation';
import { AllRowsValidNotice } from './all-rows-valid-notice';
import { CsvImportStepFrame } from './csv-import-step-frame';
import { SkippedRowsNotice } from './skipped-rows-notice';
import { ValidationReport } from './validation-report';
import { Button } from '@/ds/components/Button';
import { DialogAction } from '@/ds/components/Dialog';
import { Txt } from '@/ds/components/Txt';
import { pluralize } from '@/lib/string';

/** What the import button adds: every row, or only the valid ones when some fail the schemas. */
function importLabel({ invalidCount, validCount, totalRows }: CsvValidationResult): string {
  if (invalidCount > 0) return `Import ${validCount} valid ${validCount === 1 ? 'row' : 'rows'}`;
  return `Import ${pluralize(totalRows, 'row')}`;
}

export interface CsvImportReviewProps {
  validation: CsvValidationResult;
  /** Whether the rows were checked against the dataset's schemas. */
  hasSchemas: boolean;
  onBack: () => void;
  onImport: () => void;
}

/** Step 4: how many rows pass the schemas, why the others fail, then the import of the valid ones. */
export function CsvImportReview({ validation, hasSchemas, onBack, onImport }: CsvImportReviewProps) {
  const hasSkippedRows = validation.invalidCount > 0;
  return (
    <CsvImportStepFrame
      title="Review Validation"
      footer={
        <>
          <Button onClick={onBack}>Back</Button>
          <DialogAction onConfirm={onImport}>{importLabel(validation)}</DialogAction>
        </>
      }
    >
      <Txt as="p" variant="body" tone="muted">
        {hasSchemas
          ? 'Rows have been validated against the dataset schema.'
          : 'Ready to import. No schema validation required.'}
      </Txt>
      {hasSkippedRows ? (
        <SkippedRowsNotice validation={validation} />
      ) : (
        <AllRowsValidNotice totalRows={validation.totalRows} />
      )}
      {hasSkippedRows && <ValidationReport result={validation} />}
    </CsvImportStepFrame>
  );
}

import type { CsvValidationResult } from '../../utils/csv-validation';
import { CsvImportStepFrame } from './csv-import-step-frame';
import { ValidationReport } from './validation-report';
import { Button } from '@/ds/components/Button';
import { DialogAction } from '@/ds/components/Dialog';
import { Txt } from '@/ds/components/Txt';

const rows = (count: number) => `${count} row${count === 1 ? '' : 's'}`;

function SkippedRowsNotice({ validation }: { validation: CsvValidationResult }) {
  return (
    <div className="rounded-md border border-warning-edge bg-warning-subtle p-3">
      <div className="flex items-center gap-2 text-warning-subtle-foreground">
        <Txt as="span" variant="heading">
          ⚠
        </Txt>
        <Txt as="span" variant="label" className="block">
          {rows(validation.invalidCount)} will be skipped
        </Txt>
      </div>
      <Txt tone="muted" className="mt-1">
        {validation.validCount} of {validation.totalRows} rows will be imported
      </Txt>
    </div>
  );
}

function AllRowsValidNotice({ totalRows }: { totalRows: number }) {
  return (
    <div className="rounded-md border border-success-edge bg-success-subtle p-3">
      <div className="flex items-center gap-2 text-success-subtle-foreground">
        <Txt as="span" variant="heading">
          ✓
        </Txt>
        <Txt as="span" variant="label" className="block">
          All {totalRows} row{totalRows === 1 ? ' is' : 's are'} valid
        </Txt>
      </div>
    </div>
  );
}

/** What the import button adds: every row, or only the valid ones when some fail the schemas. */
function importLabel({ invalidCount, validCount, totalRows }: CsvValidationResult): string {
  if (invalidCount > 0) return `Import ${validCount} valid ${validCount === 1 ? 'row' : 'rows'}`;
  return `Import ${rows(totalRows)}`;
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

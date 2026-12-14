import type { DatasetRecord } from '@mastra/client-js';
import { useState } from 'react';
import type { ParsedCSV } from '../../hooks/use-csv-parser';
import { csvRowsToItems } from '../../utils/csv-import';
import type { CsvImportItem } from '../../utils/csv-import';
import { validateCsvRows, validateMappedData } from '../../utils/csv-validation';
import type { ColumnMapping, CsvValidationResult, ValidationError } from '../../utils/csv-validation';
import { ColumnMappingStep } from './column-mapping-step';
import { CsvImportStepFrame } from './csv-import-step-frame';
import { CSVPreviewTable } from './csv-preview-table';
import { ValidationSummary } from './validation-summary';
import { Button } from '@/ds/components/Button';
import { DialogAction } from '@/ds/components/Dialog';
import { Txt } from '@/ds/components/Txt';

type Schemas = Pick<DatasetRecord, 'inputSchema' | 'groundTruthSchema'>;

const ignoreEveryColumn = (headers: string[]): ColumnMapping =>
  Object.fromEntries(headers.map(header => [header, 'ignore' as const]));

const NO_VALID_ROW: ValidationError = {
  row: 0,
  column: '',
  message: 'All rows failed schema validation. Please check your data.',
};

export interface CsvImportMappingProps {
  csv: ParsedCSV;
  /** The dataset's schemas: the mapped rows are validated against them. */
  schemas: Schemas;
  /** The mapping picked before, when coming back to this step. */
  initialMapping?: ColumnMapping;
  /** Goes back to the preview with the columns as assigned so far, to restore them on the way back in. */
  onBack: (mapping: ColumnMapping) => void;
  /** The mapping is complete and at least one row passed the schemas. */
  onMapped: (mapping: ColumnMapping, items: CsvImportItem[], validation: CsvValidationResult) => void;
}

/** Step 3: assign each column to the input, the ground truth, the metadata, or nothing. */
export function CsvImportMapping({ csv, schemas, initialMapping, onBack, onMapped }: CsvImportMappingProps) {
  const [mapping, setMapping] = useState<ColumnMapping>(() => initialMapping ?? ignoreEveryColumn(csv.headers));
  const [errors, setErrors] = useState<ValidationError[]>([]);
  const hasSchemas = Boolean(schemas.inputSchema || schemas.groundTruthSchema);
  const isInputMapped = Object.values(mapping).includes('input');

  const validate = () => {
    const mappingErrors = validateMappedData(csv.data, mapping).errors;
    if (mappingErrors.length > 0) return setErrors(mappingErrors);
    const items = csvRowsToItems(csv, mapping);
    const validation = validateCsvRows(items, schemas.inputSchema, schemas.groundTruthSchema, 10);
    if (validation.validCount === 0) return setErrors([NO_VALID_ROW]);
    onMapped(mapping, items, validation);
  };

  return (
    <CsvImportStepFrame
      title="Map Columns"
      footer={
        <>
          <Button onClick={() => onBack(mapping)}>Back</Button>
          <DialogAction onConfirm={validate} disabled={!isInputMapped}>
            {hasSchemas ? 'Validate' : 'Next'}
          </DialogAction>
        </>
      }
    >
      <ColumnMappingStep
        headers={csv.headers}
        mapping={mapping}
        onMappingChange={(column, field) => {
          setMapping(current => ({ ...current, [column]: field }));
          setErrors([]);
        }}
      />
      {errors.length > 0 && <ValidationSummary errors={errors} />}
      <div className="border-t border-border pt-4">
        <Txt as="p" variant="caption" tone="muted" className="mb-2">
          Data Preview
        </Txt>
        <CSVPreviewTable headers={csv.headers} data={csv.data} maxRows={3} />
      </div>
    </CsvImportStepFrame>
  );
}

import type { ParsedCSV } from '../../hooks/use-csv-parser';
import { CsvImportStepFrame } from './csv-import-step-frame';
import { CSVPreviewTable } from './csv-preview-table';
import { Button } from '@/ds/components/Button';
import { DialogAction } from '@/ds/components/Dialog';
import { Txt } from '@/ds/components/Txt';

export interface CsvImportPreviewProps {
  csv: ParsedCSV;
  onBack: () => void;
  onNext: () => void;
}

/** Step 2: the first rows of the file, before mapping its columns. */
export function CsvImportPreview({ csv, onBack, onNext }: CsvImportPreviewProps) {
  return (
    <CsvImportStepFrame
      title="Preview Data"
      footer={
        <>
          <Button onClick={onBack}>Back</Button>
          <DialogAction onConfirm={onNext}>Next</DialogAction>
        </>
      }
    >
      <Txt as="p" variant="body" tone="muted">
        Preview of your CSV data. Click Next to map columns.
      </Txt>
      <CSVPreviewTable headers={csv.headers} data={csv.data} maxRows={5} />
    </CsvImportStepFrame>
  );
}

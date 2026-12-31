import type { ParsedCSV } from '../../hooks/use-csv-parser';
import { useCSVParser } from '../../hooks/use-csv-parser';
import { CsvImportStepFrame } from './csv-import-step-frame';
import { CSVUploadStep } from './csv-upload-step';
import { DialogCancel } from '@/ds/components/Dialog';

/** Step 1: pick a CSV file; it is parsed in the browser. */
export function CsvImportUpload({ onParsed }: { onParsed: (csv: ParsedCSV) => void }) {
  const { parseFile, isParsing, error } = useCSVParser();
  return (
    <CsvImportStepFrame title="Import CSV" footer={<DialogCancel>Cancel</DialogCancel>}>
      <CSVUploadStep
        onFileSelect={async file => {
          // A file that fails to parse stays on this step, which shows why.
          const csv = await parseFile(file).catch(() => undefined);
          if (csv) onParsed(csv);
        }}
        isParsing={isParsing}
        parseError={error?.message}
      />
    </CsvImportStepFrame>
  );
}

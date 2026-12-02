import { useState } from 'react';
import type { ParsedCSV } from '../../hooks/use-csv-parser';
import type { CsvImportItem } from '../../utils/csv-import';
import type { ColumnMapping, CsvValidationResult } from '../../utils/csv-validation';

/** Where the import stands, with what each step was handed. */
export type CsvImportState =
  | { step: 'upload' }
  | { step: 'preview'; csv: ParsedCSV }
  /** `mapping` is the one picked before, when coming back from the review. */
  | { step: 'mapping'; csv: ParsedCSV; mapping?: ColumnMapping }
  | { step: 'review'; csv: ParsedCSV; mapping: ColumnMapping; items: CsvImportItem[]; validation: CsvValidationResult }
  | { step: 'importing'; total: number }
  | { step: 'complete'; imported: number; failed: number; skipped: number };

/** The steps of a CSV import and the moves between them. */
export function useCsvImportWizard() {
  const [state, setState] = useState<CsvImportState>({ step: 'upload' });
  return {
    state,
    goTo: setState,
    reset: () => setState({ step: 'upload' }),
  };
}

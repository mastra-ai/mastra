import { useState } from 'react';
import type { ParsedCSV } from '../../hooks/use-csv-parser';
import type { CsvImportItem } from '../../utils/csv-import';
import type { ColumnMapping, CsvValidationResult } from '../../utils/csv-validation';

/** Where the import stands, with what each step was handed. */
export type CsvImportState =
  | { step: 'upload' }
  /** `mapping` is the one picked before, kept for when the user goes on to the mapping again. */
  | { step: 'preview'; csv: ParsedCSV; mapping?: ColumnMapping }
  /** `mapping` is the one picked before, when coming back to this step. */
  | { step: 'mapping'; csv: ParsedCSV; mapping?: ColumnMapping }
  | { step: 'review'; csv: ParsedCSV; mapping: ColumnMapping; items: CsvImportItem[]; validation: CsvValidationResult }
  | { step: 'importing'; total: number }
  | { step: 'complete'; imported: number; skipped: number }
  /** The host could not add the items: none of the `count` items made it, and `reason` says why. */
  | { step: 'failed'; count: number; reason: string };

/** The steps of a CSV import and the moves between them. */
export function useCsvImportWizard() {
  const [state, setState] = useState<CsvImportState>({ step: 'upload' });
  return {
    state,
    goTo: setState,
    reset: () => setState({ step: 'upload' }),
  };
}

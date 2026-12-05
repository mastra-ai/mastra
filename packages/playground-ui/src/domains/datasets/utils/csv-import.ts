import type { ColumnMapping, CsvValidationResult } from './csv-validation';

/** A parsed CSV: its column names, in order, and its rows keyed by column. */
export interface CsvTable {
  headers: string[];
  data: Record<string, unknown>[];
}

/** A dataset item built from one CSV row. */
export interface CsvImportItem {
  /** The row's line in the file: the first data row is line 2, after the header. */
  rowNumber: number;
  input: unknown;
  groundTruth?: unknown;
  metadata?: Record<string, unknown>;
}

const pick = (row: Record<string, unknown>, columns: string[]) =>
  Object.fromEntries(columns.map(column => [column, row[column]]));

/** One column gives its value as it is; several give an object keyed by column. */
function combine(row: Record<string, unknown>, columns: string[]): unknown {
  const [only] = columns;
  if (columns.length === 1 && only) return row[only];
  return pick(row, columns);
}

/** The dataset items the mapped columns make of each row, in file order. */
export function csvRowsToItems({ headers, data }: CsvTable, mapping: ColumnMapping): CsvImportItem[] {
  const columnsOf = (field: ColumnMapping[string]) => headers.filter(header => mapping[header] === field);
  const inputColumns = columnsOf('input');
  const groundTruthColumns = columnsOf('groundTruth');
  const metadataColumns = columnsOf('metadata');

  return data.map((row, index) => {
    const item: CsvImportItem = { rowNumber: index + 2, input: combine(row, inputColumns) };
    if (groundTruthColumns.length > 0) item.groundTruth = combine(row, groundTruthColumns);
    if (metadataColumns.length > 0) item.metadata = pick(row, metadataColumns);
    return item;
  });
}

/** The items whose row passed the schema validation. */
export function keepValidItems(items: CsvImportItem[], validation: CsvValidationResult): CsvImportItem[] {
  const validRows = new Set(validation.validRows.map(row => row.rowNumber));
  return items.filter(item => validRows.has(item.rowNumber));
}

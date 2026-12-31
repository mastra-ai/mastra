import type { TraceColumnPreferences, TraceOptionalColumn } from '../../trace-list-columns';
import {
  customColumn,
  durationColumn,
  endTimeColumn,
  environmentColumn,
  estimatedCostColumn,
  inputColumn,
  inputTokensColumn,
  metadataColumn,
  modelColumn,
  nameColumn,
  outcomeColumn,
  outputColumn,
  outputTokensColumn,
  providerColumn,
  startColumn,
  statusColumn,
  stopReasonColumn,
  timeToFirstChunkColumn,
  timeToFirstTokenColumn,
  totalTokensColumn,
  traceCountColumn,
  typeColumn,
} from './trace-list-column-defs';
import type { TracesListColumn } from './traces-list-column';

/** The optional columns after the status, in display order. */
const TRAILING_COLUMNS: ReadonlyArray<[TraceOptionalColumn, TracesListColumn]> = [
  ['duration', durationColumn],
  ['traceCount', traceCountColumn],
  ['timeToFirstChunk', timeToFirstChunkColumn],
  ['timeToFirstToken', timeToFirstTokenColumn],
  ['endTime', endTimeColumn],
  ['environment', environmentColumn],
  ['model', modelColumn],
  ['provider', providerColumn],
  ['inputTokens', inputTokensColumn],
  ['outputTokens', outputTokensColumn],
  ['totalTokens', totalTokensColumn],
  ['estimatedCost', estimatedCostColumn],
];

function leadingColumns(preferences: TraceColumnPreferences, levelTooltip: boolean): TracesListColumn[] {
  const visible = new Set(preferences.visibleColumns);
  const columns = [startColumn];
  if (visible.has('type')) columns.push(typeColumn);
  columns.push(nameColumn({ bounded: visible.has('input') || visible.has('output'), levelTooltip }));
  if (visible.has('input')) columns.push(inputColumn);
  if (visible.has('output')) columns.push(outputColumn);
  return columns;
}

function trailingColumns(preferences: TraceColumnPreferences): TracesListColumn[] {
  const visible = new Set(preferences.visibleColumns);
  return [
    ...TRAILING_COLUMNS.filter(([key]) => visible.has(key)).map(([, column]) => column),
    ...preferences.customColumns.map(customColumn),
    ...preferences.metadataKeys.map(metadataColumn),
  ];
}

/** A traces list's columns, from the reader's preferences: Outcome and Stop reason in the status place. */
export function traceListColumns(preferences: TraceColumnPreferences): TracesListColumn[] {
  return [...leadingColumns(preferences, false), outcomeColumn, stopReasonColumn, ...trailingColumns(preferences)];
}

/** A spans list's columns: a traces list's, with the Name column saying which rows are nested spans. */
export function spanListColumns(preferences: TraceColumnPreferences): TracesListColumn[] {
  return [...leadingColumns(preferences, true), outcomeColumn, stopReasonColumn, ...trailingColumns(preferences)];
}

/** A threads list's columns: Status in place of Outcome and Stop reason, which threads don't record. */
export function threadListColumns(preferences: TraceColumnPreferences): TracesListColumn[] {
  return [...leadingColumns(preferences, false), statusColumn, ...trailingColumns(preferences)];
}

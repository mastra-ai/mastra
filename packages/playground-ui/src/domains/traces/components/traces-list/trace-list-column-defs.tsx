import { formatTraceMetadataValue } from '../../trace-list-columns';
import type { TraceCustomColumn } from '../../trace-list-columns';
import { getInputPreview, getSpanDurationMs } from '../../utils/span-utils';
import { AbbreviatedLabel } from './abbreviated-label';
import type { TracesListColumn } from './traces-list-column';
import { TracesListCustomHeaderCell } from './traces-list-custom-header-cell';
import { customColumnValue } from './traces-list-helpers';
import { TracesListOutputCell } from './traces-list-output-cell';
import { TracesListSortableHeaderCell } from './traces-list-sortable-header-cell';
import { TracesListUsageCell } from './traces-list-usage-cell';
import type { TracesListUsageMetric } from './traces-list-usage-cell';
import { DataList, TracesDataList } from '@/ds/components/DataList';
import { formatCompactNumber } from '@/lib/cost';
import { formatDuration } from '@/utils/duration';

/*
 * The list's columns, one definition each: key, grid track, header and cell. The builders in
 * `trace-list-column-sets` pick and order them from the reader's column preferences.
 */

const FLEX = 'minmax(8rem,1fr)';
const BOUNDED = 'minmax(8rem,14rem)';

export const startColumn: TracesListColumn = {
  key: 'startTime',
  width: '11rem',
  header: (
    <TracesListSortableHeaderCell field="startedAt" fallback={<TracesDataList.TopCell>Start</TracesDataList.TopCell>}>
      Start
    </TracesListSortableHeaderCell>
  ),
  cell: row => <TracesDataList.CreatedCell timestamp={row.startedAt ?? row.createdAt} preset="day-time-seconds" />,
};

export const typeColumn: TracesListColumn = {
  key: 'type',
  width: '7rem',
  header: <TracesDataList.TopCell>Primitive type</TracesDataList.TopCell>,
  cell: row => <TracesDataList.TypeCell entityType={row.entityType} />,
};

export type NameColumnOptions = {
  /** Bounded when Input or Output take the free space; otherwise Name is the flexible track. */
  bounded: boolean;
  /** The rows mix roots and nested spans: the level icon says which is which on hover. */
  levelTooltip?: boolean;
};

export function nameColumn({ bounded, levelTooltip }: NameColumnOptions): TracesListColumn {
  return {
    key: 'name',
    width: bounded ? '14rem' : FLEX,
    header: <TracesDataList.TopCell>Primitive name</TracesDataList.TopCell>,
    cell: row => (
      <TracesDataList.NameCell
        name={row.entityName || row.name}
        parentSpanId={row.parentSpanId}
        showLevelTooltip={levelTooltip}
      />
    ),
  };
}

export const inputColumn: TracesListColumn = {
  key: 'input',
  width: FLEX,
  header: <TracesDataList.TopCell>Input</TracesDataList.TopCell>,
  cell: row => <TracesDataList.InputCell input={row.inputPreview ?? getInputPreview(row.input)} />,
};

export const outputColumn: TracesListColumn = {
  key: 'output',
  width: FLEX,
  header: <TracesDataList.TopCell>Output</TracesDataList.TopCell>,
  cell: row => <TracesListOutputCell row={row} />,
};

/** How the row ended; keyed `status` so it keeps the place a reader gave the Status column. */
export const outcomeColumn: TracesListColumn = {
  key: 'status',
  width: '7rem',
  header: <TracesDataList.TopCell>Outcome</TracesDataList.TopCell>,
  cell: row => <TracesDataList.OutcomeCell outcome={row.outcome} status={row.status} />,
};

export const stopReasonColumn: TracesListColumn = {
  key: 'stopReason',
  width: '9rem',
  header: <TracesDataList.TopCell>Stop reason</TracesDataList.TopCell>,
  cell: row => <TracesDataList.StopReasonCell stopReason={row.stopReason} stopReasonContext={row.stopReasonContext} />,
};

/** Success or error, for rows that record no outcome (threads). */
export const statusColumn: TracesListColumn = {
  key: 'status',
  width: '6rem',
  header: <TracesDataList.TopCell>Status</TracesDataList.TopCell>,
  cell: row => <TracesDataList.StatusCell status={row.status} />,
};

export const durationColumn: TracesListColumn = {
  key: 'duration',
  width: '7rem',
  header: <TracesDataList.TopCell className="justify-end text-right">Duration</TracesDataList.TopCell>,
  cell: row => (
    <DataList.NumberCell font="mono">
      {formatDuration(getSpanDurationMs(row.startedAt, row.endedAt))}
    </DataList.NumberCell>
  ),
};

export const traceCountColumn: TracesListColumn = {
  key: 'traceCount',
  width: '6rem',
  header: (
    <TracesDataList.TopCellWithTooltip
      tooltip="Messages sent in this thread, counting the whole thread, not just the selected time range"
      className="justify-end text-right"
    >
      Messages
    </TracesDataList.TopCellWithTooltip>
  ),
  cell: row => (
    <DataList.NumberCell>
      {row.traceCount === undefined ? undefined : formatCompactNumber(row.traceCount)}
    </DataList.NumberCell>
  ),
};

export const timeToFirstChunkColumn: TracesListColumn = {
  key: 'timeToFirstChunk',
  width: '7rem',
  header: (
    <TracesListSortableHeaderCell
      field="timeToFirstChunkMs"
      label="Time to first chunk"
      align="end"
      fallback={
        <TracesDataList.TopCellWithTooltip tooltip="Time to first chunk" className="justify-end text-right">
          TTFC
        </TracesDataList.TopCellWithTooltip>
      }
    >
      <AbbreviatedLabel abbreviation="TTFC" title="Time to first chunk" />
    </TracesListSortableHeaderCell>
  ),
  cell: row => <DataList.NumberCell font="mono">{formatDuration(row.timeToFirstChunkMs)}</DataList.NumberCell>,
};

export const timeToFirstTokenColumn: TracesListColumn = {
  key: 'timeToFirstToken',
  width: '7rem',
  header: (
    <TracesListSortableHeaderCell
      field="timeToFirstTokenMs"
      label="Time to first token"
      align="end"
      fallback={
        <TracesDataList.TopCellWithTooltip tooltip="Time to first token" className="justify-end text-right">
          TTFT
        </TracesDataList.TopCellWithTooltip>
      }
    >
      <AbbreviatedLabel abbreviation="TTFT" title="Time to first token" />
    </TracesListSortableHeaderCell>
  ),
  cell: row => <DataList.NumberCell font="mono">{formatDuration(row.timeToFirstTokenMs)}</DataList.NumberCell>,
};

export const endTimeColumn: TracesListColumn = {
  key: 'endTime',
  width: '11rem',
  header: <TracesDataList.TopCell>End</TracesDataList.TopCell>,
  cell: row => <TracesDataList.CreatedCell timestamp={row.endedAt ?? ''} preset="day-time-seconds" />,
};

function textColumn(key: 'environment' | 'model' | 'provider', label: string, width: string): TracesListColumn {
  return {
    key,
    width,
    header: <TracesDataList.TopCell>{label}</TracesDataList.TopCell>,
    cell: row => <DataList.TextCell>{row[key] || '—'}</DataList.TextCell>,
  };
}

export const environmentColumn = textColumn('environment', 'Environment', '8rem');
export const modelColumn = textColumn('model', 'Model', '10rem');
export const providerColumn = textColumn('provider', 'Provider', '8rem');

function usageColumn(metric: TracesListUsageMetric, label: string): TracesListColumn {
  return {
    key: metric,
    width: '8rem',
    header: <TracesDataList.TopCell className="justify-end text-right">{label}</TracesDataList.TopCell>,
    cell: row => <TracesListUsageCell row={row} metric={metric} />,
  };
}

export const inputTokensColumn = usageColumn('inputTokens', 'Input tokens');
export const outputTokensColumn = usageColumn('outputTokens', 'Output tokens');
export const totalTokensColumn = usageColumn('totalTokens', 'Total tokens');
export const estimatedCostColumn = usageColumn('estimatedCost', 'Est. cost');

/** A row field picked by the reader (trace, thread, resource or entity id), filterable from its header. */
export function customColumn(field: TraceCustomColumn): TracesListColumn {
  return {
    key: `custom:${field}`,
    width: BOUNDED,
    header: <TracesListCustomHeaderCell field={field} />,
    cell: row => <DataList.TextCell font="mono">{customColumnValue(row, field) ?? undefined}</DataList.TextCell>,
  };
}

/** A metadata key picked by the reader. */
export function metadataColumn(key: string): TracesListColumn {
  return {
    key: `metadata:${key}`,
    width: BOUNDED,
    header: <TracesDataList.TopCellWithTooltip tooltip={key}>{key}</TracesDataList.TopCellWithTooltip>,
    cell: row => <DataList.TextCell font="mono">{formatTraceMetadataValue(row.metadata, key)}</DataList.TextCell>,
  };
}

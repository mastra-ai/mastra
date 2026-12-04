import { TraceErrorCell } from '../trace-error-cell';
import { isFailedTrace } from './traces-list-helpers';
import { useTracesListRows } from './traces-list-rows-context';
import type { TracesListViewTrace } from './traces-list-types';
import { TracesDataList } from '@/ds/components/DataList';

/** A row's output, or for a failed row its error, whose full text the rows' `errorDetails` draws on hover. */
export function TracesListOutputCell({ row }: { row: TracesListViewTrace }) {
  const { errorDetails } = useTracesListRows();
  if (!isFailedTrace(row)) {
    return <TracesDataList.OutputCell output={row.outputPreview} error={row.errorPreview} status={row.status} />;
  }
  return (
    <TraceErrorCell
      errorPreview={row.errorPreview}
      details={errorDetails?.({ traceId: row.traceId, spanId: row.spanId, errorPreview: row.errorPreview })}
    />
  );
}

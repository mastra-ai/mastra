import {
  TracesExplorer,
  useTraceUsageColumns,
  useTracesList,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list';
import { useTraceUsage } from '@mastra/react/hooks/traces';
import { StudioTraceErrorDetails } from '@/domains/traces/components/studio-trace-error-details';

/** A failed row's full error, loaded on hover. */
const renderErrorDetails = (row: TracesListErrorRow) => <StudioTraceErrorDetails {...row} />;

/** The listed traces with Studio's token and cost usage for them, and each failed row's full error on hover. */
export function TracesListRows() {
  const { rows } = useTracesList();
  // Loaded only while a usage column shows and the store reports metrics; the cells wait for it.
  const { usageEnabled } = useTraceUsageColumns();
  const { data: usage } = useTraceUsage({
    traceIds: (rows ?? []).map(row => row.traceId),
    enabled: usageEnabled && !!rows,
    // Refreshes with the list's polling.
    autoRefetch: true,
  });
  return <TracesExplorer.ListRows usage={usage} errorDetails={renderErrorDetails} />;
}

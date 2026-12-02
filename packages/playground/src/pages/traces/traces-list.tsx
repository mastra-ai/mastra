import {
  TracesExplorer,
  useTraceUsageColumns,
  useTracesList,
} from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list-view';
import { useTracesUsageQuery } from '@mastra/playground-ui/domains/traces/hooks/use-traces-usage-query';
import type { ReactNode } from 'react';
import { StudioTraceErrorDetails } from '@/domains/traces/components/studio-trace-error-details';

/** A failed row's full error, loaded on hover. */
const renderErrorDetails = (row: TracesListErrorRow) => <StudioTraceErrorDetails {...row} />;

/** The listed traces with Studio's token and cost usage for them, and the page's paging `footer`. */
export function TracesList({ footer }: { footer: ReactNode }) {
  const { rows } = useTracesList();
  // Loaded only while a usage column shows and the store reports metrics; the cells wait for it.
  const { usageEnabled } = useTraceUsageColumns();
  const usage = useTracesUsageQuery({
    traceIds: (rows ?? []).map(row => row.traceId),
    enabled: usageEnabled && !!rows,
  });
  return <TracesExplorer.List usage={usage} footer={footer} errorDetails={renderErrorDetails} />;
}

import {
  TraceErrorDetails,
  TraceErrorDetailsError,
  TraceErrorDetailsSkeleton,
  TraceErrorPreview,
} from '@mastra/playground-ui/domains/traces/components/trace-error-details';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list-view';
import { useSpanDetail } from '@mastra/react/hooks/traces';

/**
 * The full error of a failed row, in its hover card. Mounted only while the card is open, so the span loads
 * on first hover (and stays cached for the trace drawer).
 */
export function StudioTraceErrorDetails({ traceId, spanId, errorPreview }: TracesListErrorRow) {
  const { data, isLoading, error } = useSpanDetail({ traceId, spanId });
  if (isLoading) return <TraceErrorDetailsSkeleton errorPreview={errorPreview} />;
  if (error) return <TraceErrorDetailsError errorPreview={errorPreview} />;
  if (!data) return <TraceErrorPreview errorPreview={errorPreview} />;
  return <TraceErrorDetails span={data.span} errorPreview={errorPreview} />;
}

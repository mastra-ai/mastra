import {
  TraceErrorDetails,
  TraceErrorDetailsError,
  TraceErrorPreview,
} from '@mastra/playground-ui/domains/traces/components/trace-error-details';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list-view';
import { useSpanDetail } from '@mastra/react/hooks/traces';

/**
 * The full error of a failed row, in its hover card. Mounted only while the card is open, so the span loads
 * on first hover (and stays cached for the trace drawer); the stored preview shows until it arrives.
 */
export function StudioTraceErrorDetails({ traceId, spanId, errorPreview }: TracesListErrorRow) {
  const { data, isError } = useSpanDetail({ traceId, spanId });
  if (isError) return <TraceErrorDetailsError errorPreview={errorPreview} />;
  if (!data) return <TraceErrorPreview errorPreview={errorPreview} />;
  return <TraceErrorDetails span={data.span} errorPreview={errorPreview} />;
}

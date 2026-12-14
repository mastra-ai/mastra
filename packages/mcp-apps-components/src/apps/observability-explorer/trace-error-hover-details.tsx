import {
  TraceErrorDetails,
  TraceErrorDetailsError,
  TraceErrorDetailsSkeleton,
  TraceErrorPreview,
} from '@mastra/playground-ui/domains/traces/components/trace-error-details';
import type { TracesListErrorRow } from '@mastra/playground-ui/domains/traces/components/traces-list';
import { useSpanDetail } from '@mastra/react/hooks/traces';

/** A failed row's full error in its hover card, read through `get_span` once the card opens. */
export function TraceErrorHoverDetails({ traceId, spanId, errorPreview }: TracesListErrorRow) {
  const { data, isLoading, error } = useSpanDetail({ traceId, spanId });
  if (isLoading) return <TraceErrorDetailsSkeleton errorPreview={errorPreview} />;
  if (error) return <TraceErrorDetailsError errorPreview={errorPreview} />;
  if (!data) return <TraceErrorPreview errorPreview={errorPreview} />;
  return <TraceErrorDetails span={data.span} errorPreview={errorPreview} />;
}

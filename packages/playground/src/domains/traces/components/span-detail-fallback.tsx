import {
  SpanDataPanelError,
  SpanDataPanelNotFound,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { is404NotFoundError } from '@mastra/react/hooks/query';

export interface SpanDetailFallbackProps {
  /** The span record request's error, if it failed. */
  error: unknown;
  isLoading: boolean;
}

/** What stands in for a span panel's tabs while its record is missing: loading, failed, or not found. */
export function SpanDetailFallback({ error, isLoading }: SpanDetailFallbackProps) {
  if (error && !is404NotFoundError(error)) return <SpanDataPanelError error={error} />;
  if (isLoading) return <SpanDataPanelSkeleton />;
  return <SpanDataPanelNotFound />;
}

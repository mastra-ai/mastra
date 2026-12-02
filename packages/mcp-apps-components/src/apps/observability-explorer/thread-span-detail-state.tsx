import {
  SpanDataPanelError,
  SpanDataPanelNotFound,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { useThreadSpanDetail } from './use-thread-span-detail';

/** Where the open span's tabs go before its record lands: loading, failed, or not found. */
export function ThreadSpanDetailState() {
  const { isLoading, error } = useThreadSpanDetail();
  if (isLoading) return <SpanDataPanelSkeleton />;
  if (error) return <SpanDataPanelError error={error} />;
  return <SpanDataPanelNotFound />;
}

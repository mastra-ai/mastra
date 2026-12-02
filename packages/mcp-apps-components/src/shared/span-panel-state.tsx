import {
  SpanDataPanelError,
  SpanDataPanelNotFound,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useMcpSpan } from './use-mcp-span';

/** Where the span's tabs go before its record lands: loading, the tool's error, or not found. */
export function SpanPanelState({ app, traceId, spanId }: { app: App; traceId: string; spanId: string }) {
  const { isLoading, error } = useMcpSpan(app, traceId, spanId);
  if (isLoading) return <SpanDataPanelSkeleton />;
  if (error) return <SpanDataPanelError error={error} />;
  return <SpanDataPanelNotFound />;
}

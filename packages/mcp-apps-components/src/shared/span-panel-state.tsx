import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import {
  SpanDataPanelError,
  SpanDataPanelNotFound,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useMcpSpan } from './use-mcp-span';

/** Where the span's tabs go before its record lands: loading, the tool's error, or not found. */
export function SpanPanelState({
  app,
  traceId,
  spanId,
  deliveryId,
}: {
  app: App;
  traceId: string;
  spanId: string;
  deliveryId: number;
}) {
  const { isLoading, error } = useMcpSpan(app, traceId, spanId, deliveryId);
  if (isLoading) return <SpanDataPanelSkeleton />;
  if (error) return <SpanDataPanelError sessionExpired={<SessionExpired />} error={error} />;
  return <SpanDataPanelNotFound />;
}

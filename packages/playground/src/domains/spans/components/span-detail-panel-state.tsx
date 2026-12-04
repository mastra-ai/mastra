import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import type { SpanSelection } from '@mastra/playground-ui/domains/spans/span-selection';
import {
  SpanDataPanelError,
  SpanDataPanelNotFound,
  SpanDataPanelSkeleton,
} from '@mastra/playground-ui/domains/traces/components/span-data-panel';
import { is404NotFoundError } from '@mastra/react/hooks/query';
import { useSpanDetail } from '@mastra/react/hooks/traces';

/** Where the selected span's tabs go before its record lands: loading, failed, or unknown to the store. */
export function SpanDetailPanelState({ selection }: { selection: SpanSelection }) {
  const { isLoading, error } = useSpanDetail({ traceId: selection.traceId, spanId: selection.spanId });
  if (isLoading) return <SpanDataPanelSkeleton />;
  if (error && !is404NotFoundError(error))
    return <SpanDataPanelError sessionExpired={<SessionExpired />} error={error} />;
  return <SpanDataPanelNotFound />;
}

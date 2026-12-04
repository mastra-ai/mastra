import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useTraceSpans } from '@mastra/react/hooks/traces';
import { renderRecordedToolCall } from '../../shared/recorded-tool-call';

/** A turn's messages, from the turn's spans. */
export function TurnMessages({ traceId }: { traceId: string }) {
  const { data, isLoading, error } = useTraceSpans({ traceId, passive: true });
  if (isLoading) return <ThreadTrace.TurnMessagesSkeleton />;
  if (error) return <ThreadTrace.TurnMessagesError sessionExpired={<SessionExpired />} error={error} />;
  if (!data) return null;
  return <ThreadTrace.TurnMessages spans={data.spans} renderToolCall={renderRecordedToolCall} />;
}

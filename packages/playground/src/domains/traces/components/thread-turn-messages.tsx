import { ThreadTrace } from '@mastra/playground-ui/domains/traces/components/thread-trace';
import { useTraceSpans } from '@mastra/react/hooks/traces';
import { LiveTurnMessages } from './live-parts';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';

/** A turn's messages with the chat's live tool cards, from the turn's spans the thread already loads. */
export function ThreadTurnMessages({ traceId }: { traceId: string }) {
  const { data, isLoading, error } = useTraceSpans({ traceId, passive: true });
  if (isLoading) return <ThreadTrace.TurnMessagesSkeleton />;
  if (error) return <ThreadTrace.TurnMessagesError sessionExpired={<StudioSessionExpired />} error={error} />;
  if (!data) return null;
  return <LiveTurnMessages spans={data.spans} />;
}

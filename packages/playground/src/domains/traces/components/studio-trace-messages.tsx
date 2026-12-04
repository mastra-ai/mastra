import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useFullTrace } from '../hooks/use-full-trace';
import { LiveTraceMessages } from './live-parts';

/** The Messages view: the agent turn the trace recorded, with the chat's live tool cards. */
export function StudioTraceMessages({ onHighlightSpans }: { onHighlightSpans?: (spanIds: string[]) => void }) {
  const { data, isLoading, error } = useFullTrace();
  if (isLoading) return <TracePanel.MessagesSkeleton />;
  if (error) return <TracePanel.MessagesError sessionExpired={<SessionExpired />} error={error} />;
  if (!data) return null;
  return <LiveTraceMessages spans={data.spans} onHighlightSpans={onHighlightSpans} />;
}

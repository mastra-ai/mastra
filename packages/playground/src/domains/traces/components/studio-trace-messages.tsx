import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { ReactNode } from 'react';
import { useFullTrace } from '../hooks/use-full-trace';
import { LiveTraceMessages } from './live-parts';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';

/** The Messages view: the agent turn the trace recorded, with the chat's live tool cards. */
export function StudioTraceMessages({
  onHighlightSpans,
  leading,
}: {
  onHighlightSpans?: (spanIds: string[]) => void;
  /** Centred above the first message, e.g. "Open full thread". */
  leading?: ReactNode;
}) {
  const { data, isLoading, error } = useFullTrace();
  if (isLoading) return <TracePanel.MessagesSkeleton />;
  if (error) return <TracePanel.MessagesError sessionExpired={<StudioSessionExpired />} error={error} />;
  if (!data) return null;
  return <LiveTraceMessages spans={data.spans} onHighlightSpans={onHighlightSpans} leading={leading} />;
}

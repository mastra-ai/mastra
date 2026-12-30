import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { useFullTrace } from '../hooks/use-full-trace';
import { StudioSessionExpired } from '@/domains/auth/components/studio-session-expired';

/** The span tree, labelled with the signals that started the spans; its skeleton until the trace lands. */
export function StudioTraceSpans() {
  const { data, isLoading, error } = useFullTrace();
  if (isLoading) return <TracePanel.SpansSkeleton />;
  if (error) return <TracePanel.SpansError sessionExpired={<StudioSessionExpired />} error={error} />;
  return <TracePanel.Spans traceSpans={data?.spans} />;
}

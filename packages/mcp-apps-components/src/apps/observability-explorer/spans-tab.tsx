import { TracesPageSkeleton } from '@mastra/playground-ui/domains/traces/components/traces-page-skeleton';
import { useObservabilityCapabilities } from '@mastra/react/hooks/capabilities';
import type { App } from '@modelcontextprotocol/ext-apps';
import { useState } from 'react';
import { TraceView } from '../../shared/trace-view';
import { SpansList } from './spans-list';

/** The Spans tab: the span list, or the trace of the span the user opened from it. */
export function SpansTab({ app }: { app: App }) {
  const { data: capabilities, isLoading } = useObservabilityCapabilities();
  const [open, setOpen] = useState<{ traceId: string; spanId: string }>();
  if (open)
    return <TraceView app={app} traceId={open.traceId} spanId={open.spanId} onBack={() => setOpen(undefined)} />;
  if (isLoading) return <TracesPageSkeleton />;
  // The tab shows only for a store that reports span queries.
  if (!capabilities) return null;
  return (
    <SpansList
      capabilities={capabilities}
      onOpen={selection => selection && setOpen({ traceId: selection.traceId, spanId: selection.spanId })}
    />
  );
}

import { Spinner } from '@mastra/playground-ui/components/Spinner';
import { Txt } from '@mastra/playground-ui/components/Txt';
import type { App } from '@modelcontextprotocol/ext-apps';
import { OpenedTrace } from './opened-trace';
import { useMcpTrace } from './use-mcp-trace';

/** Loads a trace through `get_trace` and draws it, with `spanId` open when given. */
export function TraceById({ app, traceId, spanId }: { app: App; traceId: string; spanId?: string }) {
  const { data, dataUpdatedAt, isPending, error } = useMcpTrace(app, traceId);
  if (isPending) {
    return (
      <div className="flex min-h-25 items-center justify-center">
        <Spinner size="sm" aria-label="Loading the trace" />
      </div>
    );
  }
  // A failed refresh keeps the trace on screen: only a trace that never loaded shows the error.
  if (data === undefined) {
    return (
      <Txt variant="body-sm" tone="muted" className="p-4">
        {error?.message}
      </Txt>
    );
  }
  return <OpenedTrace key={data.traceId} app={app} trace={data} deliveryId={dataUpdatedAt} spanId={spanId} />;
}

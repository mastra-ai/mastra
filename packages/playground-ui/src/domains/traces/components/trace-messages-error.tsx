import { TracesErrorContent } from './traces-error-content';

export interface TraceMessagesErrorProps {
  /** The error the host's request for the trace's spans failed with. */
  error: unknown;
}

/** Stands in for `TraceThreadItemView` when the trace's spans failed to load. */
export function TraceMessagesError({ error }: TraceMessagesErrorProps) {
  return (
    <div className="flex h-full items-center justify-center p-4">
      <TracesErrorContent error={error} resource="trace" errorTitle="Failed to load partial thread" />
    </div>
  );
}

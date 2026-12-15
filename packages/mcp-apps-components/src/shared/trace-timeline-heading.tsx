import { DataPanel } from '@mastra/playground-ui/components/DataPanel';
import { useTracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import { TraceSummaryDescription } from '@mastra/playground-ui/domains/traces/components/trace-summary-description';

/** The opened trace's heading: "Trace Timeline", and what its root span ran. */
export function TraceTimelineHeading() {
  const { rootSpan } = useTracePanel();
  return (
    <DataPanel.HeaderContent>
      <DataPanel.Heading>Trace Timeline</DataPanel.Heading>
      {rootSpan && <TraceSummaryDescription rootSpan={rootSpan} />}
    </DataPanel.HeaderContent>
  );
}

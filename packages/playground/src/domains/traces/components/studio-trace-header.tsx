import { TracePanel } from '@mastra/playground-ui/domains/traces/components/trace-panel';
import type { TraceUsageSummary } from '@mastra/playground-ui/domains/traces/trace-list-columns';
import type { ReactNode } from 'react';
import { StudioTraceMeta } from './studio-trace-meta';

export interface StudioTraceHeaderProps {
  /** Before the trace id, e.g. the list's previous/next buttons. */
  navigation?: ReactNode;
  /** Token and estimated-cost totals of the trace, shown with its stats. */
  usage?: TraceUsageSummary;
}

/** The open trace's header as Studio draws it in every trace drawer: its id, what ran, how it ended, and the close button. */
export function StudioTraceHeader({ navigation, usage }: StudioTraceHeaderProps) {
  return (
    <TracePanel.Header
      navigation={navigation}
      title={<TracePanel.TraceId />}
      meta={<StudioTraceMeta usage={usage} />}
      actions={<TracePanel.CloseButton />}
    />
  );
}

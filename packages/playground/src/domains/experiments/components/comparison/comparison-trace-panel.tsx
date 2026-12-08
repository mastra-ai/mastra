import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useState } from 'react';
import { OpenSpanFeedback } from '@/domains/traces/components/open-span-feedback';
import { OpenTraceFeedback } from '@/domains/traces/components/open-trace-feedback';
import { OpenTraceScores } from '@/domains/traces/components/open-trace-scores';
import { StudioTraceSide } from '@/domains/traces/components/studio-trace-side';
import { TraceSpanPanel } from '@/domains/traces/components/trace-span-panel';
import { traceScoreLink } from '@/lib/app-routing';

export interface ComparisonTracePanelProps {
  /** Trace to show. The panel stays closed while undefined. */
  traceId: string | undefined;
  onClose: () => void;
  /** Shows the Feedback tabs and fetches their feedback. */
  withFeedback: boolean;
}

/** Trace drawer of one comparison cell, with the same tabs as the experiment result's trace drawer. */
export function ComparisonTracePanel({ traceId, onClose, withFeedback }: ComparisonTracePanelProps) {
  const { navigate } = useLinkComponent();
  const [selectedSpanId, setSelectedSpanId] = useState<string | undefined>();

  const close = () => {
    setSelectedSpanId(undefined);
    onClose();
  };

  return (
    <TraceSpanPanel
      size="wide"
      traceId={traceId}
      selectedSpanId={selectedSpanId ?? null}
      onClose={close}
      onSpanSelect={setSelectedSpanId}
      traceHref={traceId ? `/traces?traceId=${encodeURIComponent(traceId)}` : undefined}
      side={
        <StudioTraceSide
          feedback={withFeedback && <OpenTraceFeedback />}
          scores={
            <OpenTraceScores
              onScoreSelect={scoreId => {
                if (traceId) navigate(traceScoreLink(traceId, scoreId));
              }}
            />
          }
        />
      }
      spanFeedback={withFeedback && <OpenSpanFeedback />}
    />
  );
}

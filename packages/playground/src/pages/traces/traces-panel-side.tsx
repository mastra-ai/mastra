import { useTracesConfig, useTracesSelection } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { TracesOpenFullThreadButton } from './traces-open-full-thread-button';
import { OpenTraceFeedback } from '@/domains/traces/components/open-trace-feedback';
import { OpenTraceScores } from '@/domains/traces/components/open-trace-scores';
import { StudioTraceMessages } from '@/domains/traces/components/studio-trace-messages';
import { StudioTraceSide } from '@/domains/traces/components/studio-trace-side';

/** Messages, feedback and scores next to the spans; a message's spans highlight in the tree. */
export function TracesPanelSide() {
  const { highlightSpans, selectScore } = useTracesSelection();
  const { withFeedback, feedbackOptions } = useTracesConfig();
  return (
    <StudioTraceSide
      messages={<StudioTraceMessages onHighlightSpans={highlightSpans} />}
      feedback={withFeedback && <OpenTraceFeedback feedbackOptions={feedbackOptions} />}
      scores={<OpenTraceScores onScoreSelect={selectScore} />}
      actions={<TracesOpenFullThreadButton />}
    />
  );
}

import { useTracesSelection } from '@mastra/playground-ui/domains/traces/components/traces-explorer';
import { TracesOpenFullThreadButton } from './traces-open-full-thread-button';
import { StudioTraceSide } from '@/domains/traces/components/studio-trace-side';

/** Messages, feedback and scores next to the spans; a message's spans highlight in the tree. */
export function TracesPanelSide({ withFeedback }: { withFeedback: boolean }) {
  const { highlightSpans, selectScore } = useTracesSelection();
  return (
    <StudioTraceSide
      withMessages
      onHighlightSpans={highlightSpans}
      withFeedback={withFeedback}
      onScoreSelect={selectScore}
      actions={<TracesOpenFullThreadButton />}
    />
  );
}
